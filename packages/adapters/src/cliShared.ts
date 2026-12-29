import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, resolveHeadraceHome } from "@headrace/core";
import type { CompletionMessage } from "./types.js";

const MAX_CLI_OUTPUT_BYTES = 4 * 1024 * 1024; // 4 MiB
/** After a normal exit, settle once stdout has been quiet this long even if `close` is held. */
const POST_EXIT_QUIET_MS = 500;
/** Upper bound on how long a normal exit may wait for stdout to drain before settling. */
const POST_EXIT_MAX_WAIT_MS = 3_000;
const SAFE_MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;

/**
 * Validates a model ID before passing it to CLI subprocess arguments so flag
 * injection (e.g. `--yolo` or `--dangerously-skip-permissions`) is impossible.
 */
export function assertSafeModelId(modelId: string): string {
  const trimmed = modelId.trim();
  if (!SAFE_MODEL_ID_REGEX.test(trimmed)) {
    throw new Error(`Invalid model identifier '${modelId}'.`);
  }
  return trimmed;
}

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
  subdir: "codex" | "claude" | "gemini" | "agy",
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
 * Creates a private empty 0700 temporary working directory for completion CLI
 * runs so prompt-injected requests cannot read files from the gateway's cwd.
 */
export async function withEphemeralEmptyCwd<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-cli-cwd-"));
  try {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore on filesystems without POSIX chmod.
    }
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function isolatedXdgEnv(accountHome: string): Record<string, string> {
  return {
    XDG_CONFIG_HOME: path.join(accountHome, ".config"),
    XDG_CACHE_HOME: path.join(accountHome, ".cache"),
    XDG_DATA_HOME: path.join(accountHome, ".local", "share"),
  };
}

/**
 * Creates (0700, no symlinks) and returns a private `HOME` inside an isolated tool home, so a
 * CLI never reads the host user's dotfiles (e.g. `~/.agents/skills`). The tool home itself
 * may still appear in prompts (see SECURITY.md, Known Limitations).
 */
export function ensurePrivateCliHome(toolHome: string): string {
  const home = path.join(toolHome, "home");
  try {
    const st = fs.lstatSync(home);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing non-directory or symlinked private CLI home: ${home}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    try {
      fs.mkdirSync(home, { mode: 0o700 });
    } catch (mkdirErr) {
      // Another process created it concurrently; accept it only if it is a real directory.
      if ((mkdirErr as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirErr;
      const st = fs.lstatSync(home);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing non-directory or symlinked private CLI home: ${home}`);
      }
    }
  }
  if (process.platform === "win32") {
    return home;
  }
  // Re-open without following links and verify/tighten through the descriptor, so a swap
  // between the checks above and this point can never redirect the chmod elsewhere.
  const dirFlags =
    fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(home, dirFlags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isDirectory()) {
      throw new Error(`Refusing non-directory private CLI home: ${home}`);
    }
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error(`Refusing private CLI home owned by another user: ${home}`);
    }
    try {
      fs.fchmodSync(fd, 0o700);
    } catch (chmodErr) {
      // Only filesystems without POSIX permissions are tolerated; a real permission
      // failure (EPERM/EACCES) must not leave a looser home in place silently.
      const code = (chmodErr as NodeJS.ErrnoException).code;
      if (code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "EINVAL" && code !== "ENOSYS") {
        throw chmodErr;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return home;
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
  // CLIs print reset times in this zone, and Headrace reads them in its own.
  if (process.env.TZ) env.TZ = process.env.TZ;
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
    const lines = msg.content || !msg.toolCalls?.length ? [msg.content] : [];
    // Earlier turns may have run on an account that could call tools. Keep them readable.
    if (msg.toolCallId) lines[0] = `[tool_result:${msg.toolCallId}] ${msg.content}`;
    for (const call of msg.toolCalls ?? []) {
      lines.push(`[tool_use:${call.name}] ${call.arguments}`);
    }
    sections.push(`[${tag}]\n${lines.join("\n")}`);
  }
  return sections.join("\n\n");
}

export interface SpawnCliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  /** True when stdout or stderr hit the capture cap. */
  truncated: boolean;
  /** True when stdout (the completion payload) hit the capture cap. */
  stdoutTruncated: boolean;
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Terminates every remaining member of a detached CLI process group and resolves only
 * once the group is gone (SIGTERM, bounded grace, then SIGKILL). Callers await this
 * before settling so request-scoped descendants never outlive the request, even when
 * the host is a short-lived CLI process that would otherwise exit before a timer fires.
 */
export async function reapProcessGroup(
  pgid: number | undefined,
  graceMs = 1_500,
  pollMs = 25,
): Promise<void> {
  if (process.platform === "win32" || !pgid || pgid <= 0) return;
  if (!isProcessGroupAlive(pgid)) return;
  try {
    process.kill(-pgid, "SIGTERM");
  } catch {
    // Group exited between the liveness check and the signal.
  }
  const deadline = Date.now() + Math.max(0, graceMs);
  while (isProcessGroupAlive(pgid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
  }
  if (isProcessGroupAlive(pgid)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Already gone.
    }
    // SIGKILL delivery and reaping of re-parented members is asynchronous; wait (bounded)
    // until the group is actually gone so callers settle on a clean process table.
    const killDeadline = Date.now() + 1_000;
    while (isProcessGroupAlive(pgid) && Date.now() < killDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

export async function spawnCliProcess(options: {
  binary: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  stdinText?: string;
  timeoutMs: number;
  postExitQuietMs?: number;
  postExitMaxWaitMs?: number;
  signal?: AbortSignal;
}): Promise<SpawnCliResult> {
  const postExitQuietMs = options.postExitQuietMs ?? POST_EXIT_QUIET_MS;
  const postExitMaxWaitMs = Math.max(
    postExitQuietMs,
    options.postExitMaxWaitMs ?? POST_EXIT_MAX_WAIT_MS,
  );
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      truncated: false,
      stdoutTruncated: false,
    };
  }

  return new Promise<SpawnCliResult>((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(options.binary, options.args, {
      cwd: options.cwd,
      env: options.env,
      detached: useProcessGroup,
      stdio: ["pipe", "pipe", "pipe"],
    });

    // Always swallow asynchronous stdin EPIPE / ERR_STREAM_DESTROYED errors so an
    // early child exit or ENOENT spawn never crashes the host Node.js process.
    child.stdin.on("error", () => {});

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let stdoutTruncated = false;
    let lastStdoutAt = Date.now();
    let exitedAt: number | null = null;
    let exitCodeAtExit: number | null = null;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let hardKillTimer: ReturnType<typeof setTimeout> | null = null;
    let closeGraceTimer: ReturnType<typeof setTimeout> | null = null;

    const destroyStreams = () => {
      if (!child.stdout.destroyed) child.stdout.destroy();
      if (!child.stderr.destroyed) child.stderr.destroy();
      if (!child.stdin.destroyed) child.stdin.destroy();
    };

    const signalTree = (sig: NodeJS.Signals) => {
      try {
        if (useProcessGroup && child.pid) {
          process.kill(-child.pid, sig);
        } else {
          child.kill(sig);
        }
      } catch {
        try {
          child.kill(sig);
        } catch {
          // Process already exited.
        }
      }
    };

    const killSafely = () => {
      signalTree("SIGTERM");
      if (!hardKillTimer) {
        hardKillTimer = setTimeout(() => {
          signalTree("SIGKILL");
          destroyStreams();
        }, 1500);
        hardKillTimer.unref();
      }
    };

    const timer = setTimeout(() => {
      if (exitedAt !== null && !aborted) {
        // The CLI already exited on its own; only descendants are holding the pipes open.
        // The post-exit wait (bounded by POST_EXIT_MAX_WAIT_MS) decides when to settle and
        // whether stdout was still streaming, so this is never reported as a timeout.
        return;
      }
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
      if (hardKillTimer) {
        clearTimeout(hardKillTimer);
        hardKillTimer = null;
      }
      if (closeGraceTimer) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const settleOk = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      const result: SpawnCliResult = {
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
        truncated,
        stdoutTruncated,
      };
      // Reap any surviving process-group members (e.g. SIGTERM-ignoring grandchildren or
      // background helpers that closed stdio) before settling.
      const pgid = useProcessGroup ? child.pid : undefined;
      void reapProcessGroup(pgid).then(
        () => resolve(result),
        () => resolve(result),
      );
    };

    child.stdout.on("data", (chunk: Buffer) => {
      lastStdoutAt = Date.now();
      if (stdoutBytes >= MAX_CLI_OUTPUT_BYTES) {
        truncated = true;
        stdoutTruncated = true;
        return;
      }
      const allowed = Math.min(chunk.length, MAX_CLI_OUTPUT_BYTES - stdoutBytes);
      stdoutChunks.push(chunk.subarray(0, allowed));
      stdoutBytes += allowed;
      if (allowed < chunk.length) {
        truncated = true;
        stdoutTruncated = true;
      }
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

    child.once("exit", (code) => {
      exitedAt = Date.now();
      exitCodeAtExit = code;
      // Do NOT clear hardKillTimer on primary child exit — grandchildren in the process
      // group may still hold stdout/stderr FDs open until close fires or SIGKILL runs.
      if (timedOut || aborted) {
        closeGraceTimer = setTimeout(() => {
          signalTree("SIGKILL");
          destroyStreams();
          settleOk(code);
        }, 150);
        closeGraceTimer.unref();
        return;
      }
      // Normal exit: `close` can be held back indefinitely by a background descendant that
      // inherited stdout/stderr. Settle with the real exit code (never a timeout) once stdout
      // has been quiet for POST_EXIT_QUIET_MS, or after POST_EXIT_MAX_WAIT_MS at most, so a
      // descendant that keeps logging cannot hold the request open; reapProcessGroup then
      // sweeps the rest of the group.
      const exitAt = exitedAt ?? Date.now();
      const waitForQuiet = () => {
        if (settled) return;
        const now = Date.now();
        const quietFor = now - lastStdoutAt;
        if (quietFor >= postExitQuietMs || now - exitAt >= postExitMaxWaitMs) {
          if (quietFor < postExitQuietMs) {
            // Hit the post-exit cap while stdout was still streaming: the payload is incomplete.
            truncated = true;
            stdoutTruncated = true;
          }
          destroyStreams();
          settleOk(code);
          return;
        }
        const untilQuiet = postExitQuietMs - quietFor;
        const untilCap = postExitMaxWaitMs - (now - exitAt);
        closeGraceTimer = setTimeout(waitForQuiet, Math.max(1, Math.min(untilQuiet, untilCap)));
      };
      closeGraceTimer = setTimeout(waitForQuiet, postExitQuietMs);
    });

    child.once("close", (code) => {
      settleOk(code);
    });

    if (options.stdinText !== undefined && child.stdin.writable) {
      child.stdin.write(options.stdinText, "utf8");
    }
    if (!child.stdin.destroyed) {
      child.stdin.end();
    }
  });
}
