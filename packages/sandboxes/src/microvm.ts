import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnCliProcess } from "@headrace/adapters";
import { buildSandboxLaunchSpec, resolveHeadraceHome } from "@headrace/core";
import {
  type SandboxExecutionResult,
  assertSafeContainerImage,
  assertSafeMountPath,
  clampDefaultContainerLimits,
  probeContainerDaemonLimits,
} from "./container.js";
import { type VerificationVerdict, writeEvidencePack } from "./evidencePack.js";
import { type HostHeadroomPolicy, withHostHeadroomGate } from "./headroomGate.js";
import { resolveSandboxTimeoutMs } from "./timeouts.js";

export type MicroVmRuntime = "gvisor" | "tart" | "firecracker";

export interface MicroVmRunOptions {
  /** MicroVM backend driver: "gvisor" (docker --runtime=runsc), "tart" (macOS Apple VZ), or "firecracker". */
  runtime: MicroVmRuntime;
  /** Override executable binary path (default "docker", "tart", or "firecracker"). */
  runtimeBinary?: string;
  /** Image or VM name (e.g. "node:22-alpine" for gvisor, "ubuntu-dev-base" for tart). */
  imageOrVm: string;
  /** Host checkout directory mounted read-only into the VM. */
  checkoutDir: string;
  /** Optional held-out assertions directory mounted read-only. */
  heldOutDir?: string;
  /** Optional 0600 Unix-socket broker proxy path mounted into the sandbox for zero-credential LLM calls. */
  brokerSocketPath?: string;
  /** Command argv executed inside the MicroVM (never shell-interpolated). */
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

function assertSafeVmName(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/.test(trimmed)
  ) {
    throw new Error(`Invalid MicroVM image/VM identifier: '${raw}'`);
  }
  return trimmed;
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
      if (parent === current) return resolved;
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

function normalizeForComparison(p: string): string {
  return process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p;
}

function assertSafeBrokerSocket(socketPath: string, headraceHome?: string): string {
  if (!socketPath || socketPath.includes("\0")) {
    throw new Error(`Invalid broker socket path: '${socketPath}'`);
  }
  const resolved = path.resolve(socketPath);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isSocket()) {
    throw new Error(`Broker socket must be a non-symlink Unix domain socket: ${resolved}`);
  }
  const real = fs.realpathSync.native(resolved);
  if (real.includes(":") || real.includes("\0")) {
    throw new Error(`Refusing broker socket path containing ':' or NUL characters: ${real}`);
  }

  // Only allow Headrace's own private run directory ($HEADRACE_HOME/run) so arbitrary
  // host control sockets (/var/run/docker.sock, $SSH_AUTH_SOCK, gpg-agent) can never be mounted.
  const allowedRunDir = realpathOrResolved(path.join(resolveHeadraceHome(headraceHome), "run"));
  const normAllowed = normalizeForComparison(allowedRunDir);
  const normReal = normalizeForComparison(real);
  const prefix = normAllowed.endsWith(path.sep) ? normAllowed : `${normAllowed}${path.sep}`;
  if (!normReal.startsWith(prefix)) {
    throw new Error(
      `Refusing to mount Unix socket outside Headrace run directory (${allowedRunDir}): ${real}`,
    );
  }
  return real;
}

/**
 * Compiles hardened Tier 2 MicroVM launch arguments for gVisor (`docker --runtime=runsc`),
 * macOS Apple Virtualization (`tart`), or Linux `firecracker` wrappers. Enforces
 * zero-credential mount validation, network isolation, and positive CPU/RAM limits.
 */
export function buildMicroVmArgs(
  options: MicroVmRunOptions,
  instanceName?: string,
): { binary: string; args: string[]; stopCommand?: { binary: string; args: string[] } } {
  if (!Array.isArray(options.command) || options.command.length === 0) {
    throw new Error("MicroVM verification requires a non-empty command array.");
  }

  const spec = buildSandboxLaunchSpec("tier2_microvm", {
    headraceHome: options.headraceHome,
    timeoutSec: options.timeoutSec,
  });
  const memMb = options.memoryLimitMb ?? spec.memoryLimitMb;
  const cpus = options.cpuLimitCores ?? spec.cpuLimitCores;

  if (!Number.isFinite(memMb) || memMb < 256) {
    throw new Error(`Invalid MicroVM memoryLimitMb: ${memMb} (must be >= 256).`);
  }
  if (!Number.isFinite(cpus) || cpus <= 0) {
    throw new Error(`Invalid MicroVM cpuLimitCores: ${cpus} (must be > 0).`);
  }

  const checkoutReal = assertSafeMountPath(options.checkoutDir, options.headraceHome);
  const heldOutReal = options.heldOutDir
    ? assertSafeMountPath(options.heldOutDir, options.headraceHome)
    : undefined;
  const brokerSocketReal = options.brokerSocketPath
    ? assertSafeBrokerSocket(options.brokerSocketPath, options.headraceHome)
    : undefined;

  if (instanceName !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(instanceName)) {
    throw new Error(`Invalid MicroVM instance name: '${instanceName}'`);
  }

  if (options.runtime === "gvisor") {
    const binary = options.runtimeBinary ?? "docker";
    const image = assertSafeContainerImage(options.imageOrVm);
    const args = [
      "run",
      "--rm",
      "--init",
      "--runtime=runsc",
      ...(instanceName ? ["--name", instanceName] : []),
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
      "/tmp:rw,noexec,nosuid,size=512m",
      "-v",
      `${checkoutReal}:/workspace:ro`,
      "-w",
      "/workspace",
    ];
    if (heldOutReal) {
      args.push("-v", `${heldOutReal}:/heldout:ro`);
    }
    if (brokerSocketReal) {
      args.push("-v", `${brokerSocketReal}:/run/headrace/broker.sock`);
    }
    args.push(image, ...options.command);
    return {
      binary,
      args,
      stopCommand: instanceName ? { binary, args: ["stop", "-t", "2", instanceName] } : undefined,
    };
  }

  if (options.runtime === "tart") {
    if (brokerSocketReal) {
      throw new Error(
        "Tier 2 'tart' runtime does not support direct Unix broker socket bind-mounts.",
      );
    }
    if (options.cpuLimitCores !== undefined || options.memoryLimitMb !== undefined) {
      throw new Error(
        "Tier 2 'tart' runtime does not support per-run --cpus or --memory flags; configure VM limits with 'tart set <vm> --cpu <n> --memory <mb>'.",
      );
    }
    const binary = options.runtimeBinary ?? "tart";
    const vmName = assertSafeVmName(options.imageOrVm);
    const args = [
      "run",
      "--no-graphics",
      "--no-clipboard",
      "--no-net",
      `--dir=workspace:${checkoutReal}:ro`,
    ];
    if (heldOutReal) {
      args.push(`--dir=heldout:${heldOutReal}:ro`);
    }
    args.push(vmName, "--", ...options.command);
    return {
      binary,
      args,
      stopCommand: { binary, args: ["stop", vmName] },
    };
  }

  // firecracker runner wrapper invocation (passes validated non-shell args)
  const binary = options.runtimeBinary ?? "firecracker";
  const image = assertSafeVmName(options.imageOrVm);
  const args = [
    ...(instanceName ? ["--instance-name", instanceName] : []),
    "--image",
    image,
    "--memory-mb",
    String(Math.floor(memMb)),
    "--vcpus",
    String(Math.max(1, Math.floor(cpus))),
    "--network",
    "none",
    "--mount-ro",
    `${checkoutReal}:/workspace`,
  ];
  if (heldOutReal) {
    args.push("--mount-ro", `${heldOutReal}:/heldout`);
  }
  if (brokerSocketReal) {
    args.push("--broker-socket", brokerSocketReal);
  }
  args.push("--", ...options.command);
  return {
    binary,
    args,
    stopCommand: instanceName ? { binary, args: ["stop", instanceName] } : undefined,
  };
}

/**
 * Executes a candidate verification command inside a Tier 2 MicroVM sandbox
 * (gVisor / Apple Virtualization `tart` / Firecracker) and emits a SHA-256
 * verified QA Evidence Pack (`sandboxTier: "tier2_microvm"`).
 */
export async function runMicroVmVerification(
  options: MicroVmRunOptions,
): Promise<SandboxExecutionResult> {
  // Validate before any work so a bad timeout throws consistently across all runners.
  resolveSandboxTimeoutMs(options.timeoutSec, 900);
  if (options.headroomGate) {
    return withHostHeadroomGate(
      { targetPath: options.checkoutDir, ...options.headroomGate },
      (ctx) => runMicroVmVerificationInner(options, ctx.envOverlay),
    );
  }
  return runMicroVmVerificationInner(options, {});
}

async function runMicroVmVerificationInner(
  options: MicroVmRunOptions,
  envOverlay: Record<string, string>,
): Promise<SandboxExecutionResult> {
  const timeoutMs900 = resolveSandboxTimeoutMs(options.timeoutSec, 900);
  const instanceName = `headrace-vm-${randomUUID().slice(0, 12)}`;
  let compiled = buildMicroVmArgs(options, instanceName);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? os.homedir(),
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    ...envOverlay,
  };

  const startedAt = Date.now();

  if (
    !options.signal?.aborted &&
    options.runtime === "gvisor" &&
    (options.cpuLimitCores === undefined || options.memoryLimitMb === undefined)
  ) {
    const probeTimeoutMs = Math.min(2500, Math.max(0, timeoutMs900 - (Date.now() - startedAt)));
    const daemonLimits = await probeContainerDaemonLimits(
      compiled.binary,
      env,
      options.signal,
      probeTimeoutMs,
    );
    if (daemonLimits) {
      const spec = buildSandboxLaunchSpec("tier2_microvm", {
        headraceHome: options.headraceHome,
        timeoutSec: options.timeoutSec,
      });
      const clamped = clampDefaultContainerLimits(spec, options, daemonLimits, 256);
      if (clamped.cpuLimitCores !== undefined || clamped.memoryLimitMb !== undefined) {
        compiled = buildMicroVmArgs({ ...options, ...clamped }, instanceName);
      }
    }
  }

  let exitCode: number | null = null;
  let stdout = "";
  let stderr = "";
  let verdict: VerificationVerdict = "infra_error";

  const remainingMs = timeoutMs900 - (Date.now() - startedAt);
  if (options.signal?.aborted) {
    verdict = "infra_error";
  } else if (remainingMs <= 0) {
    verdict = "timed_out";
  } else {
    try {
      const proc = await spawnCliProcess({
        binary: compiled.binary,
        args: compiled.args,
        env,
        timeoutMs: remainingMs,
        signal: options.signal,
      });

      if ((proc.timedOut || proc.aborted) && compiled.stopCommand) {
        await spawnCliProcess({
          binary: compiled.stopCommand.binary,
          args: compiled.stopCommand.args,
          env,
          timeoutMs: 10_000,
        }).catch(() => {});
      }

      exitCode = proc.exitCode;
      stdout = proc.stdout;
      stderr = proc.stderr;
      const lowerErr = stderr.toLowerCase();

      if (proc.timedOut) {
        verdict = "timed_out";
      } else if (proc.aborted) {
        verdict = "infra_error";
      } else if (proc.exitCode === 0) {
        verdict = "passed";
      } else if (
        proc.exitCode === 125 ||
        lowerErr.includes("unknown runtime") ||
        lowerErr.includes("cannot connect to the docker daemon") ||
        lowerErr.includes("kvm") ||
        lowerErr.includes("no such vm") ||
        lowerErr.includes("enoent")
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

  const durationMs = Date.now() - startedAt;
  const pack = writeEvidencePack({
    headraceHome: options.headraceHome,
    commitSha: options.commitSha,
    sandboxTier: "tier2_microvm",
    driver: "microvm_snapshot",
    verdict,
    exitCode,
    durationMs,
    command: [compiled.binary, ...compiled.args],
    stdout,
    stderr,
  });

  return {
    verdict,
    exitCode,
    durationMs,
    stdout,
    stderr,
    ...pack,
  };
}
