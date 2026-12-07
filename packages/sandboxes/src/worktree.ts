import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildScrubbedCliEnv, spawnCliProcess } from "@headrace/adapters";
import type { SandboxExecutionResult } from "./container.js";
import { type VerificationVerdict, writeEvidencePack } from "./evidencePack.js";
import { resolveSandboxTimeoutMs } from "./timeouts.js";

export interface WorktreeCheckOptions {
  /** Working directory (checkout or isolated git worktree). */
  cwd: string;
  /** Command executable and arguments (never shell-interpolated). */
  command: string[];
  commitSha?: string;
  headraceHome?: string;
  timeoutSec?: number;
  /** Optional explicit safe environment overrides (never copies host secrets). */
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * Executes a Tier 0 verification check in a checkout or git worktree with a
 * scrubbed host environment (no ambient API keys, cloud creds, or gateway tokens)
 * and emits a SHA-256-indexed (unsigned) QA Evidence Pack.
 */
export async function runWorktreeCheck(
  options: WorktreeCheckOptions,
): Promise<SandboxExecutionResult> {
  // Validate before any work so a bad timeout throws consistently across all runners.
  const timeoutMs300 = resolveSandboxTimeoutMs(options.timeoutSec, 300);
  if (!Array.isArray(options.command) || options.command.length === 0) {
    throw new Error("Worktree check requires a non-empty command array.");
  }

  const resolvedCwd = path.resolve(options.cwd);
  const stat = fs.lstatSync(resolvedCwd);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Worktree cwd must be a non-symlink directory: ${resolvedCwd}`);
  }

  const [binary, ...args] = options.command;
  if (!binary) {
    throw new Error("Missing executable binary in worktree check command.");
  }

  // Private temporary HOME inside os.tmpdir so `~`-relative tooling does not pick up the real
  // ~/.ssh or ~/.codex. This is NOT a sandbox: absolute paths on the host stay readable and
  // writable, and the network is unrestricted. Tier 0 is for trusted commands only.
  const privateHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-t0-home-"));
  const startedAt = Date.now();

  let exitCode: number | null = null;
  let stdout = "";
  let stderr = "";
  let verdict: VerificationVerdict = "infra_error";

  try {
    const env = buildScrubbedCliEnv({
      HOME: privateHome,
      ...(options.extraEnv ?? {}),
    });

    const proc = await spawnCliProcess({
      binary,
      args,
      cwd: resolvedCwd,
      env,
      timeoutMs: timeoutMs300,
      signal: options.signal,
    });

    exitCode = proc.exitCode;
    stdout = proc.stdout;
    stderr = proc.stderr;

    if (proc.timedOut) {
      verdict = "timed_out";
    } else if (proc.aborted) {
      verdict = "infra_error";
    } else if (proc.exitCode === 0) {
      verdict = "passed";
    } else {
      verdict = "failed";
    }
  } catch (err) {
    stderr = err instanceof Error ? err.message : String(err);
    verdict = "infra_error";
  } finally {
    fs.rmSync(privateHome, { recursive: true, force: true });
  }

  const durationMs = Date.now() - startedAt;
  const pack = writeEvidencePack({
    headraceHome: options.headraceHome,
    commitSha: options.commitSha,
    sandboxTier: "tier0_worktree",
    driver: "git_worktree",
    verdict,
    exitCode,
    durationMs,
    command: options.command,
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
