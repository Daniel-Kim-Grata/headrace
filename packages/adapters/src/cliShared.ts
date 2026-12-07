import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, resolveHeadraceHome } from "@headrace/core";
import type { CompletionMessage } from "./types.js";

const MAX_CLI_OUTPUT_BYTES = 4 * 1024 * 1024; // 4 MiB

function assertSafeSegment(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    !/^[a-zA-Z0-9._-]+$/.test(trimmed)
  ) {
    throw new Error(`Unsafe ${label} identifier: '${raw}'`);
  }
  return trimmed;
}

function assertNotSymlink(targetPath: string): void {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to use symlinked vault path: ${targetPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

/**
 * Resolves and ensures an isolated 0700 per-account CLI home inside
 * `$HEADRACE_HOME/vault/accounts/<vaultDir>/<subdir>`, rejecting path traversal
 * and symlinks so host ~/.codex / ~/.claude / ~/.gemini configs are never touched.
 */
export function ensureIsolatedAccountHome(
  account: Pick<AccountRecord, "id" | "vaultDir">,
  subdir: "codex" | "claude" | "gemini",
  headraceHome?: string,
): string {
  const home = resolveHeadraceHome(headraceHome);
  const vaultRoot = path.resolve(home, "vault", "accounts");
  const segment = assertSafeSegment(account.vaultDir ?? account.id, "vaultDir");
  const accountDir = path.resolve(vaultRoot, segment);
  const targetDir = path.resolve(accountDir, subdir);

  if (!targetDir.startsWith(`${vaultRoot}${path.sep}`)) {
    throw new Error(`Resolved vault path escapes vault root: ${targetDir}`);
  }

  for (const dir of [home, path.join(home, "vault"), vaultRoot, accountDir, targetDir]) {
    assertNotSymlink(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertNotSymlink(dir);
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore on filesystems without POSIX chmod.
    }
  }
  return targetDir;
}

/**
 * Builds a minimal scrubbed environment for subscription CLI subprocesses so
 * ambient host API keys (OPENAI_API_KEY, ANTHROPIC_API_KEY, AWS_*, etc.) never
 * leak into subscription sessions or accidentally override OAuth billing.
 */
export function buildScrubbedCliEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: process.env.LANG ?? "en_US.UTF-8",
    TERM: "dumb",
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    HOME: process.env.HOME ?? os.homedir(),
  };
  if (process.env.USER) env.USER = process.env.USER;
  if (process.env.SHELL) env.SHELL = process.env.SHELL;
  for (const [k, v] of Object.entries(extra)) {
    env[k] = v;
  }
  return env;
}

export function formatMessagesAsPrompt(messages: CompletionMessage[]): string {
  const sections: string[] = [];
  for (const msg of messages) {
    const tag = msg.role.toUpperCase();
    sections.push(`[${tag}]\n${msg.content}`);
  }
  return sections.join("\n\n");
}

export interface SpawnCliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
}

export async function spawnCliProcess(options: {
  binary: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  stdinText?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<SpawnCliResult> {
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      truncated: false,
    };
  }

  return new Promise<SpawnCliResult>((resolve, reject) => {
    const child = spawn(options.binary, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const killSafely = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      const hardKill = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, 1500);
      hardKill.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killSafely();
    }, options.timeoutMs);

    const onAbort = () => {
      aborted = true;
      killSafely();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_CLI_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const allowed = Math.min(chunk.length, MAX_CLI_OUTPUT_BYTES - stdoutBytes);
      stdoutChunks.push(chunk.subarray(0, allowed));
      stdoutBytes += allowed;
      if (allowed < chunk.length) truncated = true;
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_CLI_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const allowed = Math.min(chunk.length, MAX_CLI_OUTPUT_BYTES - stderrBytes);
      stderrChunks.push(chunk.subarray(0, allowed));
      stderrBytes += allowed;
      if (allowed < chunk.length) truncated = true;
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
        truncated,
      });
    });

    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText, "utf8");
    }
    child.stdin.end();
  });
}
