import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnCliProcess } from "@headrace/adapters";
import { buildSandboxLaunchSpec, resolveHeadraceHome } from "@headrace/core";
import { type SandboxBrokerProxyOptions, startSandboxBrokerProxy } from "./brokerProxy.js";
import {
  type QaEvidenceManifest,
  type VerificationVerdict,
  writeEvidencePack,
} from "./evidencePack.js";
import { type HostHeadroomPolicy, withHostHeadroomGate } from "./headroomGate.js";
import { resolveSandboxTimeoutMs } from "./timeouts.js";

export interface ContainerBrokerMount {
  /** Host path to a private 0600 Unix domain socket created by `startSandboxBrokerProxy`. */
  socketPath: string;
  /** Short-lived random sandbox bearer token passed via env (redacted from evidence manifests). */
  sandboxToken: string;
}

export interface ContainerRunOptions {
  /** Container runtime binary (default "docker", supports "podman"). */
  runtimeBinary?: string;
  /** Container image reference (e.g. "node:22-alpine"). */
  image: string;
  /** Host checkout directory mounted read-only at /workspace. */
  checkoutDir: string;
  /** Optional held-out assertions directory mounted read-only at /heldout. */
  heldOutDir?: string;
  /** Optional zero-credential Unix-domain-socket broker mount while keeping --network=none. */
  brokerProxy?: ContainerBrokerMount;
  /** Command argv executed inside the container (never shell-interpolated). */
  command: string[];
  commitSha?: string;
  headraceHome?: string;
  timeoutSec?: number;
  memoryLimitMb?: number;
  cpuLimitCores?: number;
  /** Optional host headroom admission policy & cross-process heavy-job lock. */
  headroomGate?: HostHeadroomPolicy;
  signal?: AbortSignal;
}

export interface SandboxExecutionResult {
  verdict: VerificationVerdict;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  packDir: string;
  manifestPath: string;
  manifest: QaEvidenceManifest;
}

function realpathOrResolved(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const canonical = fs.realpathSync.native(current);
      return trailing.length > 0 ? path.join(canonical, ...trailing.reverse()) : canonical;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

function normalizeForComparison(p: string): string {
  return process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p;
}

function pathContainsOrEquals(ancestor: string, target: string): boolean {
  const normAncestor = normalizeForComparison(ancestor);
  const normTarget = normalizeForComparison(target);
  if (normAncestor === normTarget) return true;
  const prefix = normAncestor.endsWith(path.sep) ? normAncestor : `${normAncestor}${path.sep}`;
  return normTarget.startsWith(prefix);
}

export function assertSafeMountPath(rawPath: string, headraceHome?: string): string {
  if (!rawPath || rawPath.includes("\0")) {
    throw new Error("Mount path cannot be empty or contain NUL bytes.");
  }
  const resolved = path.resolve(rawPath);
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Mount path must be a non-symlink directory: ${resolved}`);
  }

  const real = fs.realpathSync.native(resolved);
  if (real === path.parse(real).root) {
    throw new Error(`Refusing to mount filesystem root into sandbox: ${real}`);
  }
  if (real.includes(":") || real.includes("\0")) {
    throw new Error(`Refusing mount path containing ':' or NUL characters: ${real}`);
  }

  const home = realpathOrResolved(os.homedir());
  const configuredVault = realpathOrResolved(path.join(resolveHeadraceHome(headraceHome), "vault"));
  const defaultVault = realpathOrResolved(path.join(home, ".headrace", "vault"));
  const forbiddenRoots = [
    configuredVault,
    defaultVault,
    realpathOrResolved(path.join(home, ".ssh")),
    realpathOrResolved(path.join(home, ".aws")),
    realpathOrResolved(path.join(home, ".claude")),
    realpathOrResolved(path.join(home, ".codex")),
    realpathOrResolved(path.join(home, ".gemini")),
    realpathOrResolved(path.join(home, ".gnupg")),
  ];

  for (const forbidden of forbiddenRoots) {
    if (pathContainsOrEquals(forbidden, real) || pathContainsOrEquals(real, forbidden)) {
      throw new Error(`Refusing to mount sensitive credential directory into sandbox: ${real}`);
    }
  }
  return real;
}

export function assertSafeContainerImage(image: string): string {
  const trimmed = image.trim();
  if (!trimmed || trimmed.startsWith("-") || /\s/.test(trimmed)) {
    throw new Error(`Invalid container image reference: '${image}'`);
  }
  return trimmed;
}

export function assertSafeBrokerSocketPath(rawSocketPath: string, headraceHome?: string): string {
  if (!rawSocketPath || rawSocketPath.includes("\0") || rawSocketPath.includes(":")) {
    throw new Error("Broker socket path cannot be empty or contain ':' or NUL bytes.");
  }
  const resolved = path.resolve(rawSocketPath);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isSocket()) {
    throw new Error(`Broker socket path must be a non-symlink Unix domain socket: ${resolved}`);
  }
  if (
    process.platform !== "win32" &&
    typeof process.getuid === "function" &&
    st.uid !== process.getuid()
  ) {
    throw new Error(`Broker socket '${resolved}' must be owned by the current user.`);
  }
  const real = fs.realpathSync.native(resolved);
  if (real.includes(":") || real.includes("\0")) {
    throw new Error(`Refusing broker socket path containing ':' or NUL characters: ${real}`);
  }
  const parentReal = assertSafeMountPath(path.dirname(real), headraceHome);
  if (process.platform !== "win32") {
    const parentStat = fs.lstatSync(parentReal);
    const ownedByUs = typeof process.getuid !== "function" || parentStat.uid === process.getuid();
    if (!ownedByUs || (parentStat.mode & 0o022) !== 0) {
      throw new Error(
        `Broker socket directory '${parentReal}' must be owned by current user and not group/other-writable.`,
      );
    }
  }
  // Verify $HEADRACE_HOME and $HEADRACE_HOME/run are non-symlink directories and require
  // the socket to reside directly inside $HEADRACE_HOME/run (blocking arbitrary host sockets
  // like /var/run/docker.sock or $SSH_AUTH_SOCK and symlinked home/run redirections).
  const homeResolved = path.resolve(resolveHeadraceHome(headraceHome));
  const homeStat = fs.lstatSync(homeResolved);
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
    throw new Error(`Headrace home directory must be a non-symlink directory: ${homeResolved}`);
  }
  const runDirPath = path.join(homeResolved, "run");
  let runDirStat: fs.Stats;
  try {
    runDirStat = fs.lstatSync(runDirPath);
  } catch {
    throw new Error(
      `Refusing to mount Unix socket outside Headrace run directory (${runDirPath}): ${real}`,
    );
  }
  if (runDirStat.isSymbolicLink() || !runDirStat.isDirectory()) {
    throw new Error(`Headrace run directory must be a non-symlink directory: ${runDirPath}`);
  }
  const allowedRunDir = fs.realpathSync.native(runDirPath);
  if (normalizeForComparison(parentReal) !== normalizeForComparison(allowedRunDir)) {
    throw new Error(
      `Refusing to mount Unix socket outside Headrace run directory (${allowedRunDir}): ${real}`,
    );
  }
  return real;
}

function scrubSandboxToken(text: string, token: string | undefined): string {
  if (!text || !token) return text;
  const cleanTok = token.trim();
  if (!cleanTok) return text;
  return text.split(cleanTok).join("[REDACTED_BROKER_TOKEN]");
}

function redactCommandSecrets(argv: string[]): string[] {
  return argv.map((arg) =>
    arg.startsWith("HEADRACE_BROKER_TOKEN=") ? "HEADRACE_BROKER_TOKEN=[REDACTED]" : arg,
  );
}

/**
 * Compiles hardened Tier 1 rootless OCI container flags enforcing:
 * - --network=none
 * - --read-only rootfs with bounded noexec/nosuid /tmp
 * - --cap-drop=ALL and --security-opt=no-new-privileges
 * - unprivileged UID/GID 65534:65534
 * - validated positive PID, memory, and CPU cgroup limits
 * - read-only workspace and optional read-only held-out assertions mount
 */
export function buildContainerArgs(options: ContainerRunOptions, containerName?: string): string[] {
  if (!Array.isArray(options.command) || options.command.length === 0) {
    throw new Error("Container verification requires a non-empty command array.");
  }

  const spec = buildSandboxLaunchSpec("tier1_container", {
    headraceHome: options.headraceHome,
    timeoutSec: options.timeoutSec,
  });

  const image = assertSafeContainerImage(options.image);
  const checkoutReal = assertSafeMountPath(options.checkoutDir, options.headraceHome);
  const memMb = options.memoryLimitMb ?? spec.memoryLimitMb;
  const cpus = options.cpuLimitCores ?? spec.cpuLimitCores;

  if (!Number.isFinite(memMb) || memMb < 64) {
    throw new Error(`Invalid container memoryLimitMb: ${memMb} (must be >= 64).`);
  }
  if (!Number.isFinite(cpus) || cpus <= 0) {
    throw new Error(`Invalid container cpuLimitCores: ${cpus} (must be > 0).`);
  }

  if (containerName !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(containerName)) {
    throw new Error(`Invalid container name: '${containerName}'`);
  }

  const args = [
    "run",
    "--rm",
    ...(containerName ? ["--name", containerName] : []),
    "--init",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--user",
    "65534:65534",
    "--pids-limit=256",
    `--memory=${Math.floor(memMb)}m`,
    `--cpus=${cpus}`,
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=256m",
    "-v",
    `${checkoutReal}:/workspace:ro`,
    "-w",
    "/workspace",
  ];

  if (options.heldOutDir) {
    const heldOutReal = assertSafeMountPath(options.heldOutDir, options.headraceHome);
    args.push("-v", `${heldOutReal}:/heldout:ro`);
  }

  if (options.brokerProxy) {
    const sockReal = assertSafeBrokerSocketPath(
      options.brokerProxy.socketPath,
      options.headraceHome,
    );
    const token = options.brokerProxy.sandboxToken.trim();
    if (!token || /[\r\n\0]/.test(token)) {
      throw new Error("Invalid brokerProxy.sandboxToken.");
    }
    // Pass key-only `-e HEADRACE_BROKER_TOKEN` so the secret is inherited from the spawned
    // runtime's private environment rather than exposed in host `ps` command-line argv.
    args.push(
      "-v",
      `${sockReal}:/run/headrace/broker.sock:rw`,
      "-e",
      "HEADRACE_BROKER_SOCKET=/run/headrace/broker.sock",
      "-e",
      "HEADRACE_BROKER_TOKEN",
    );
  }

  args.push(image, ...options.command);
  return args;
}

export interface ContainerDaemonLimits {
  cpuLimitCores?: number;
  memoryLimitMb?: number;
}

const DAEMON_LIMITS_REGEX = /^\s*(\d+(?:\.\d+)?)\s+(\d+)\s*$/;

/**
 * Parses `docker info --format '{{.NCPU}} {{.MemTotal}}'` (or Podman equivalent)
 * into positive CPU core and MiB memory limits. Fails closed on malformed output.
 */
export function parseContainerDaemonLimits(stdout: string): ContainerDaemonLimits | null {
  const match = DAEMON_LIMITS_REGEX.exec(stdout);
  if (!match) return null;
  const ncpu = Number(match[1]);
  const memBytes = Number(match[2]);
  const result: ContainerDaemonLimits = {};
  if (Number.isFinite(ncpu) && ncpu > 0) {
    result.cpuLimitCores = ncpu;
  }
  if (Number.isFinite(memBytes) && memBytes > 0) {
    const memMb = Math.floor(memBytes / (1024 * 1024));
    if (memMb > 0) {
      result.memoryLimitMb = memMb;
    }
  }
  return result.cpuLimitCores !== undefined || result.memoryLimitMb !== undefined ? result : null;
}

export function clampDefaultContainerLimits(
  defaults: { cpuLimitCores: number; memoryLimitMb: number },
  explicit: { cpuLimitCores?: number; memoryLimitMb?: number },
  daemon: ContainerDaemonLimits,
  minMemoryMb = 64,
): { cpuLimitCores?: number; memoryLimitMb?: number } {
  const overrides: { cpuLimitCores?: number; memoryLimitMb?: number } = {};
  if (
    explicit.cpuLimitCores === undefined &&
    daemon.cpuLimitCores !== undefined &&
    Number.isFinite(daemon.cpuLimitCores) &&
    daemon.cpuLimitCores > 0
  ) {
    const clampedCpu =
      Math.floor(Math.min(defaults.cpuLimitCores, daemon.cpuLimitCores) * 100) / 100;
    if (clampedCpu >= 0.01 && clampedCpu < defaults.cpuLimitCores) {
      overrides.cpuLimitCores = clampedCpu;
    }
  }
  if (
    explicit.memoryLimitMb === undefined &&
    daemon.memoryLimitMb !== undefined &&
    Number.isFinite(daemon.memoryLimitMb) &&
    daemon.memoryLimitMb > 0
  ) {
    const headroomMb = Math.floor(daemon.memoryLimitMb * 0.85);
    const clampedMem = Math.min(defaults.memoryLimitMb, Math.max(minMemoryMb, headroomMb));
    if (clampedMem < defaults.memoryLimitMb) {
      overrides.memoryLimitMb = clampedMem;
    }
  }
  return overrides;
}

function detectStandardContainerRuntime(binary: string): "docker" | "podman" | null {
  const base = path
    .basename(binary)
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (base === "docker") return "docker";
  if (base === "podman") return "podman";
  return null;
}

/**
 * Best-effort probe of a standard Docker/Podman daemon's available CPU and RAM so default
 * sandbox specs do not fail with exit 125 on smaller Colima / Docker Desktop VMs.
 * Skipped for custom test wrappers and whenever callers explicitly configure both limits.
 */
export async function probeContainerDaemonLimits(
  binary: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  timeoutMs = 2500,
): Promise<ContainerDaemonLimits | null> {
  const runtimeKind = detectStandardContainerRuntime(binary);
  if (!runtimeKind || signal?.aborted || timeoutMs <= 0) return null;
  const format =
    runtimeKind === "podman" ? "{{.Host.CPUs}} {{.Host.MemTotal}}" : "{{.NCPU}} {{.MemTotal}}";
  try {
    const proc = await spawnCliProcess({
      binary,
      args: ["info", "--format", format],
      env,
      timeoutMs,
      signal,
    });
    if (proc.exitCode !== 0 || proc.timedOut || proc.aborted) return null;
    return parseContainerDaemonLimits(proc.stdout);
  } catch {
    return null;
  }
}

/**
 * Executes a candidate verification command inside a hermetic Tier 1 OCI container
 * and writes a SHA-256-indexed (unsigned) QA Evidence Pack.
 */
export async function runContainerVerification(
  options: ContainerRunOptions,
): Promise<SandboxExecutionResult> {
  // Validate timeout before acquiring headroom locks so bad arguments fail consistently.
  resolveSandboxTimeoutMs(options.timeoutSec, 600);
  if (options.headroomGate) {
    return withHostHeadroomGate(
      { targetPath: options.checkoutDir, ...options.headroomGate },
      (ctx) => runContainerVerificationInner(options, ctx.envOverlay),
    );
  }
  return runContainerVerificationInner(options, {});
}

async function runContainerVerificationInner(
  options: ContainerRunOptions,
  envOverlay: Record<string, string>,
): Promise<SandboxExecutionResult> {
  const binary = options.runtimeBinary ?? "docker";
  const timeoutMs = resolveSandboxTimeoutMs(options.timeoutSec, 600);
  const containerName = `headrace-t1-${randomUUID()}`;
  let args = buildContainerArgs(options, containerName);
  const runtimeEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? os.homedir(),
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    ...envOverlay,
  };

  const startedAt = Date.now();

  if (
    !options.signal?.aborted &&
    (options.cpuLimitCores === undefined || options.memoryLimitMb === undefined)
  ) {
    const probeTimeoutMs = Math.min(2500, Math.max(0, timeoutMs - (Date.now() - startedAt)));
    const daemonLimits = await probeContainerDaemonLimits(
      binary,
      runtimeEnv,
      options.signal,
      probeTimeoutMs,
    );
    if (daemonLimits) {
      const spec = buildSandboxLaunchSpec("tier1_container", {
        headraceHome: options.headraceHome,
        timeoutSec: options.timeoutSec,
      });
      const clamped = clampDefaultContainerLimits(spec, options, daemonLimits, 64);
      if (clamped.cpuLimitCores !== undefined || clamped.memoryLimitMb !== undefined) {
        args = buildContainerArgs({ ...options, ...clamped }, containerName);
      }
    }
  }

  let exitCode: number | null = null;
  let stdout = "";
  let stderr = "";
  let verdict: VerificationVerdict = "infra_error";

  const containerRunEnv: NodeJS.ProcessEnv = options.brokerProxy
    ? { ...runtimeEnv, HEADRACE_BROKER_TOKEN: options.brokerProxy.sandboxToken.trim() }
    : runtimeEnv;

  const remainingMs = timeoutMs - (Date.now() - startedAt);
  if (options.signal?.aborted) {
    verdict = "infra_error";
  } else if (remainingMs <= 0) {
    verdict = "timed_out";
  } else {
    try {
      const proc = await spawnCliProcess({
        binary,
        args,
        env: containerRunEnv,
        timeoutMs: remainingMs,
        signal: options.signal,
      });

      exitCode = proc.exitCode;
      stdout = proc.stdout;
      stderr = proc.stderr;

      if (proc.timedOut || proc.aborted) {
        // Killing the `docker run` client does not stop a container whose process ignores the
        // forwarded SIGTERM; stop it explicitly (best effort, `--rm` then removes it).
        try {
          await spawnCliProcess({
            binary,
            args: ["kill", containerName],
            env: runtimeEnv,
            timeoutMs: 15_000,
          });
        } catch {
          // Runtime unavailable; nothing further to stop.
        }
      }

      if (proc.timedOut) {
        verdict = "timed_out";
      } else if (proc.aborted) {
        verdict = "infra_error";
      } else if (proc.exitCode === 0) {
        verdict = "passed";
      } else if (
        proc.exitCode === 125 ||
        proc.stderr.toLowerCase().includes("cannot connect to the docker daemon") ||
        proc.stderr.toLowerCase().includes("is the docker daemon running")
      ) {
        verdict = "infra_error";
      } else {
        verdict = "failed";
      }
    } catch (err) {
      stderr = err instanceof Error ? err.message : String(err);
      verdict = "infra_error";
    }
  }

  const safeStdout = scrubSandboxToken(stdout, options.brokerProxy?.sandboxToken);
  const safeStderr = scrubSandboxToken(stderr, options.brokerProxy?.sandboxToken);
  const durationMs = Date.now() - startedAt;
  const pack = writeEvidencePack({
    headraceHome: options.headraceHome,
    commitSha: options.commitSha,
    sandboxTier: "tier1_container",
    driver: "oci_rootless_container",
    verdict,
    exitCode,
    durationMs,
    command: redactCommandSecrets([binary, ...args]),
    stdout: safeStdout,
    stderr: safeStderr,
  });

  return {
    verdict,
    exitCode,
    durationMs,
    stdout: safeStdout,
    stderr: safeStderr,
    ...pack,
  };
}

/**
 * End-to-end Tier 1 container execution paired with a dedicated, zero-credential
 * Unix-domain-socket Auth Broker proxy. Guarantees deterministic broker teardown
 * even if the container fails, times out, or is aborted.
 */
export async function runContainerWithBroker(
  containerOptions: Omit<ContainerRunOptions, "brokerProxy">,
  brokerOptions: SandboxBrokerProxyOptions,
): Promise<SandboxExecutionResult & { brokerRequestsUsed: number }> {
  const resolvedHome = brokerOptions.headraceHome ?? containerOptions.headraceHome;
  const broker = await startSandboxBrokerProxy({
    ...brokerOptions,
    headraceHome: resolvedHome,
  });
  try {
    const result = await runContainerVerification({
      ...containerOptions,
      headraceHome: resolvedHome,
      brokerProxy: {
        socketPath: broker.socketPath,
        sandboxToken: broker.sandboxToken,
      },
    });
    return {
      ...result,
      brokerRequestsUsed: broker.getRequestsUsed(),
    };
  } finally {
    await broker.close();
  }
}
