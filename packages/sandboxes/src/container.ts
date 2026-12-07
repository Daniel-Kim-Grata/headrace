import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnCliProcess } from "@headrace/adapters";
import { buildSandboxLaunchSpec, resolveHeadraceHome } from "@headrace/core";
import {
  type QaEvidenceManifest,
  type VerificationVerdict,
  writeEvidencePack,
} from "./evidencePack.js";
import { resolveSandboxTimeoutMs } from "./timeouts.js";

export interface ContainerRunOptions {
  /** Container runtime binary (default "docker", supports "podman"). */
  runtimeBinary?: string;
  /** Container image reference (e.g. "node:22-alpine"). */
  image: string;
  /** Host checkout directory mounted read-only at /workspace. */
  checkoutDir: string;
  /** Optional held-out assertions directory mounted read-only at /heldout. */
  heldOutDir?: string;
  /** Command argv executed inside the container (never shell-interpolated). */
  command: string[];
  commitSha?: string;
  headraceHome?: string;
  timeoutSec?: number;
  memoryLimitMb?: number;
  cpuLimitCores?: number;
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

  args.push(image, ...options.command);
  return args;
}

/**
 * Executes a candidate verification command inside a hermetic Tier 1 OCI container
 * and writes a SHA-256-indexed (unsigned) QA Evidence Pack.
 */
export async function runContainerVerification(
  options: ContainerRunOptions,
): Promise<SandboxExecutionResult> {
  const binary = options.runtimeBinary ?? "docker";
  const timeoutMs = resolveSandboxTimeoutMs(options.timeoutSec, 600);
  const containerName = `headrace-t1-${randomUUID()}`;
  const args = buildContainerArgs(options, containerName);
  const startedAt = Date.now();

  let exitCode: number | null = null;
  let stdout = "";
  let stderr = "";
  let verdict: VerificationVerdict = "infra_error";

  try {
    const proc = await spawnCliProcess({
      binary,
      args,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: process.env.HOME ?? os.homedir(),
        TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
        ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
      },
      timeoutMs,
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
          env: {
            PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
            HOME: process.env.HOME ?? os.homedir(),
            TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
            ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
          },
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

  const durationMs = Date.now() - startedAt;
  const pack = writeEvidencePack({
    headraceHome: options.headraceHome,
    commitSha: options.commitSha,
    sandboxTier: "tier1_container",
    driver: "oci_rootless_container",
    verdict,
    exitCode,
    durationMs,
    command: [binary, ...args],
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
