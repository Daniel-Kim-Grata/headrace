import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type QuotaSnapshot,
  type QuotaWindow,
  type QuotaWindowKind,
  assertSafeConfigDir,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import {
  assertSafeModelId,
  buildScrubbedCliEnv,
  ensureIsolatedAccountHome,
  formatMessagesAsPrompt,
  isolatedXdgEnv,
  spawnCliProcess,
  withEphemeralEmptyCwd,
} from "./cliShared.js";
import { parseCliQuotaPayload } from "./parsers.js";
import type {
  AdapterExecutionResult,
  CompletionRequest,
  ProviderAdapter,
  QuotaProbeResult,
} from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CLAUDE_JSONL_TAIL_BYTES = 512 * 1024; // 512 KiB
const MAX_CLAUDE_JSONL_DIRS = 300;
const MAX_CLAUDE_JSONL_FILES = 80;

export interface ClaudeCliAdapterOptions {
  binary?: string;
  headraceHome?: string;
  timeoutMs?: number;
}

function parseTimestampIsoSafe(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw < 1e14) {
    const ms = raw >= 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d{9,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return new Date(n >= 1e12 ? n : n * 1000).toISOString();
      }
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return undefined;
}

function parseTimestampMsSafe(raw: unknown): number | undefined {
  const iso = parseTimestampIsoSafe(raw);
  return iso ? Date.parse(iso) : undefined;
}

function safeRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

async function safeRealpathAsync(targetPath: string): Promise<string | null> {
  try {
    return await fsp.realpath(targetPath);
  } catch {
    return null;
  }
}

function isPathWithinRoot(targetReal: string, rootReal: string | null): boolean {
  if (!rootReal) return false;
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isClaudeProjectsRealpathAllowed(
  realProjects: string,
  realClaudeDir: string | null,
  realHome: string | null,
  allowHomeRoot: boolean,
): boolean {
  if (isPathWithinRoot(realProjects, realClaudeDir)) return true;
  if (allowHomeRoot && isPathWithinRoot(realProjects, realHome)) return true;
  return false;
}

function statRegularFileNoFollow(filePath: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return st;
  } catch {
    return null;
  }
}

async function statRegularFileNoFollowAsync(filePath: string): Promise<fs.Stats | null> {
  try {
    const st = await fsp.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return st;
  } catch {
    return null;
  }
}

async function readBoundedTailUtf8Async(
  filePath: string,
  maxBytes: number,
): Promise<{ text: string; mtimeMs: number } | null> {
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(filePath, flags);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    if (stat.size === 0) return { text: "", mtimeMs: stat.mtimeMs };
    const bytesToRead = Math.min(stat.size, maxBytes);
    const offset = stat.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buf, 0, bytesToRead, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return { text, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

function parseClaudeQuotaLimitsFromTail(
  tailText: string,
  fileMtimeMs: number,
  nowMs: number,
  bestByKind: Map<QuotaWindowKind, { capturedMs: number; window: QuotaWindow }>,
  latestLimit: { ms: number; value?: string },
): void {
  for (const line of tailText.split("\n")) {
    if (!line.includes("quotaLimits")) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const qlSource =
      obj.quotaLimits ??
      (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>).quotaLimits
        : undefined) ??
      (obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
        ? (obj.error as Record<string, unknown>).quotaLimits
        : undefined);
    if (!qlSource || typeof qlSource !== "object" || Array.isArray(qlSource)) continue;

    const rowTsMs = parseTimestampMsSafe(obj.timestamp ?? obj.startTime) ?? fileMtimeMs;
    const rowTsIso = new Date(rowTsMs).toISOString();
    const parsedQuota = parseCliQuotaPayload("anthropic", { quotaLimits: qlSource }, nowMs);
    for (const win of parsedQuota.windows) {
      const resetMs = Date.parse(win.resetsAt);
      if (!Number.isFinite(resetMs) || resetMs <= nowMs) continue;
      const tagged: QuotaWindow = { ...win, capturedAt: rowTsIso };
      const prev = bestByKind.get(win.kind);
      if (!prev || rowTsMs >= prev.capturedMs) {
        bestByKind.set(win.kind, { capturedMs: rowTsMs, window: tagged });
      }
    }
    if (parsedQuota.limitReached && rowTsMs >= latestLimit.ms) {
      latestLimit.ms = rowTsMs;
      latestLimit.value = parsedQuota.limitReached;
    }
  }
}

function readBoundedTailUtf8(
  filePath: string,
  maxBytes: number,
): { text: string; mtimeMs: number } | null {
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size === 0) return { text: "", mtimeMs: stat.mtimeMs };
    const bytesToRead = Math.min(stat.size, maxBytes);
    const offset = stat.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return { text, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close failure.
    }
  }
}

/**
 * Scans `<claudeDir>/projects` (confined via `isPathWithinRoot` against `realpath(claudeDir)`
 * and, for host profiles, `realpath(homeDir)`, deduplicated via `realpath`, skipping symlinks
 * and bounding tail reads to 512 KiB) for active unexpired Claude Code 429 `quotaLimits`
 * windows. Never reads credential/session `.key` files or stores any PII.
 */
export function readClaudeLocalQuotaLimits(
  claudeDir: string,
  nowMs = Date.now(),
  seenProjectRealPaths?: Set<string>,
  options?: { homeDir?: string; allowHomeRoot?: boolean },
): { windows: QuotaWindow[]; limitReached?: string } {
  const realClaudeDir = safeRealpath(claudeDir);
  if (!realClaudeDir) return { windows: [] };
  const hostHome = options?.homeDir ?? process.env.HOME ?? os.homedir();
  const realHome = safeRealpath(hostHome);
  const allowHomeRoot = options?.allowHomeRoot ?? isPathWithinRoot(realClaudeDir, realHome);

  try {
    const claudeStat = fs.lstatSync(claudeDir);
    if (claudeStat.isSymbolicLink() && !isPathWithinRoot(realClaudeDir, realHome)) {
      return { windows: [] };
    }
  } catch {
    return { windows: [] };
  }

  const projectsDir = path.join(claudeDir, "projects");
  const realProjects = safeRealpath(projectsDir);
  if (
    !realProjects ||
    !isClaudeProjectsRealpathAllowed(realProjects, realClaudeDir, realHome, allowHomeRoot)
  ) {
    return { windows: [] };
  }
  if (seenProjectRealPaths) {
    if (seenProjectRealPaths.has(realProjects)) return { windows: [] };
    seenProjectRealPaths.add(realProjects);
  }

  const maxAgeMs = 7 * DAY_MS;
  const files: Array<{ filePath: string; mtimeMs: number }> = [];
  const seenFileRealPaths = new Set<string>();
  const stack: Array<{ dir: string; depth: number }> = [{ dir: realProjects, depth: 0 }];
  let visitedDirs = 0;

  while (stack.length > 0 && visitedDirs < MAX_CLAUDE_JSONL_DIRS) {
    const next = stack.pop();
    if (!next || next.depth > 6) continue;
    visitedDirs += 1;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(next.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(next.dir, entry.name);
      if (entry.isDirectory()) {
        if (next.depth + 1 <= 6) {
          stack.push({ dir: fullPath, depth: next.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const fstat = statRegularFileNoFollow(fullPath);
        if (!fstat) continue;
        const ageVsNow = nowMs - fstat.mtimeMs;
        const ageVsWall = Date.now() - fstat.mtimeMs;
        if (ageVsNow > maxAgeMs && ageVsWall > maxAgeMs) continue;
        const realFile = safeRealpath(fullPath);
        if (!realFile || !isPathWithinRoot(realFile, realProjects)) continue;
        if (seenFileRealPaths.has(realFile)) continue;
        seenFileRealPaths.add(realFile);
        files.push({ filePath: fullPath, mtimeMs: fstat.mtimeMs });
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const bestByKind = new Map<QuotaWindowKind, { capturedMs: number; window: QuotaWindow }>();
  const latestLimit: { ms: number; value?: string } = { ms: Number.NEGATIVE_INFINITY };

  for (const file of files.slice(0, MAX_CLAUDE_JSONL_FILES)) {
    const tail = readBoundedTailUtf8(file.filePath, MAX_CLAUDE_JSONL_TAIL_BYTES);
    if (!tail || !tail.text) continue;
    parseClaudeQuotaLimitsFromTail(tail.text, file.mtimeMs, nowMs, bestByKind, latestLimit);
  }

  return {
    windows: [...bestByKind.values()].map((v) => v.window),
    ...(latestLimit.value ? { limitReached: latestLimit.value } : {}),
  };
}

/**
 * Non-blocking async variant of `readClaudeLocalQuotaLimits` used inside `probeQuota()`
 * with identical symlink confinement (`isPathWithinRoot`) and 512 KiB tail bounds.
 */
export async function readClaudeLocalQuotaLimitsAsync(
  claudeDir: string,
  nowMs = Date.now(),
  seenProjectRealPaths?: Set<string>,
  options?: { homeDir?: string; allowHomeRoot?: boolean },
): Promise<{ windows: QuotaWindow[]; limitReached?: string }> {
  const realClaudeDir = await safeRealpathAsync(claudeDir);
  if (!realClaudeDir) return { windows: [] };
  const hostHome = options?.homeDir ?? process.env.HOME ?? os.homedir();
  const realHome = await safeRealpathAsync(hostHome);
  const allowHomeRoot = options?.allowHomeRoot ?? isPathWithinRoot(realClaudeDir, realHome);

  try {
    const claudeStat = await fsp.lstat(claudeDir);
    if (claudeStat.isSymbolicLink() && !isPathWithinRoot(realClaudeDir, realHome)) {
      return { windows: [] };
    }
  } catch {
    return { windows: [] };
  }

  const projectsDir = path.join(claudeDir, "projects");
  const realProjects = await safeRealpathAsync(projectsDir);
  if (
    !realProjects ||
    !isClaudeProjectsRealpathAllowed(realProjects, realClaudeDir, realHome, allowHomeRoot)
  ) {
    return { windows: [] };
  }
  if (seenProjectRealPaths) {
    if (seenProjectRealPaths.has(realProjects)) return { windows: [] };
    seenProjectRealPaths.add(realProjects);
  }

  const maxAgeMs = 7 * DAY_MS;
  const files: Array<{ filePath: string; mtimeMs: number }> = [];
  const seenFileRealPaths = new Set<string>();
  const stack: Array<{ dir: string; depth: number }> = [{ dir: realProjects, depth: 0 }];
  let visitedDirs = 0;

  while (stack.length > 0 && visitedDirs < MAX_CLAUDE_JSONL_DIRS) {
    const next = stack.pop();
    if (!next || next.depth > 6) continue;
    visitedDirs += 1;

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(next.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(next.dir, entry.name);
      if (entry.isDirectory()) {
        if (next.depth + 1 <= 6) {
          stack.push({ dir: fullPath, depth: next.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const fstat = await statRegularFileNoFollowAsync(fullPath);
        if (!fstat) continue;
        const ageVsNow = nowMs - fstat.mtimeMs;
        const ageVsWall = Date.now() - fstat.mtimeMs;
        if (ageVsNow > maxAgeMs && ageVsWall > maxAgeMs) continue;
        const realFile = await safeRealpathAsync(fullPath);
        if (!realFile || !isPathWithinRoot(realFile, realProjects)) continue;
        if (seenFileRealPaths.has(realFile)) continue;
        seenFileRealPaths.add(realFile);
        files.push({ filePath: fullPath, mtimeMs: fstat.mtimeMs });
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topFiles = files.slice(0, MAX_CLAUDE_JSONL_FILES);
  const bestByKind = new Map<QuotaWindowKind, { capturedMs: number; window: QuotaWindow }>();
  const latestLimit: { ms: number; value?: string } = { ms: Number.NEGATIVE_INFINITY };

  const concurrency = 8;
  let cursor = 0;
  const tails = new Array<{ text: string; mtimeMs: number } | null>(topFiles.length).fill(null);
  const worker = async (): Promise<void> => {
    while (cursor < topFiles.length) {
      const idx = cursor;
      cursor += 1;
      const file = topFiles[idx];
      if (!file) break;
      tails[idx] = await readBoundedTailUtf8Async(file.filePath, MAX_CLAUDE_JSONL_TAIL_BYTES);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, topFiles.length)) }, () => worker()),
  );

  for (let i = 0; i < topFiles.length; i += 1) {
    const file = topFiles[i];
    const tail = tails[i];
    if (!file || !tail || !tail.text) continue;
    parseClaudeQuotaLimitsFromTail(tail.text, file.mtimeMs, nowMs, bestByKind, latestLimit);
  }

  return {
    windows: [...bestByKind.values()].map((v) => v.window),
    ...(latestLimit.value ? { limitReached: latestLimit.value } : {}),
  };
}

export function parseClaudeJsonOutput(stdout: string): {
  content: string;
  promptTokens: number;
  completionTokens: number;
  isError: boolean;
  errorText?: string;
  quota?: QuotaSnapshot;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { content: "", promptTokens: 0, completionTokens: 0, isError: false };
  }

  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(trimmed);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return { content: trimmed, promptTokens: 0, completionTokens: 0, isError: false };
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    return { content: trimmed, promptTokens: 0, completionTokens: 0, isError: false };
  }

  const isError = parsed.is_error === true;
  const resultText = typeof parsed.result === "string" ? parsed.result : "";
  const usage =
    parsed.usage && typeof parsed.usage === "object"
      ? (parsed.usage as { input_tokens?: unknown; output_tokens?: unknown })
      : undefined;
  const promptTokens = typeof usage?.input_tokens === "number" ? usage.input_tokens : 0;
  const completionTokens = typeof usage?.output_tokens === "number" ? usage.output_tokens : 0;

  let quota: QuotaSnapshot | undefined;
  if (parsed.five_hour || parsed.seven_day) {
    const snap = parseCliQuotaPayload("anthropic", parsed);
    if (snap.windows.length > 0) quota = snap;
  }

  return {
    content: isError ? "" : resultText,
    promptTokens,
    completionTokens,
    isError,
    errorText: isError ? resultText || "Claude CLI reported an error." : undefined,
    quota,
  };
}

/**
 * Isolated-vault adapter for the official Anthropic Claude Code CLI (`claude`).
 * Runs each account under its own 0700 `CLAUDE_CONFIG_DIR` inside `$HEADRACE_HOME/vault`,
 * inside an ephemeral empty `0700` cwd with built-in tools and MCP servers disabled
 * for pure completion proxy calls.
 */
export class ClaudeCliAdapter implements ProviderAdapter {
  readonly name = "claude-cli";
  private readonly binary: string;
  private readonly headraceHome?: string;
  private readonly timeoutMs: number;

  constructor(options: ClaudeCliAdapterOptions = {}) {
    this.binary = options.binary ?? process.env.HEADRACE_CLAUDE_BIN ?? "claude";
    this.headraceHome = options.headraceHome;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  supports(account: AccountRecord): boolean {
    return account.adapterKind === "claude_cli";
  }

  private resolveClaudeConfigAndEnv(account: AccountRecord): {
    configDir: string;
    env: NodeJS.ProcessEnv;
  } {
    const hostHome = process.env.HOME ?? os.homedir();
    const defaultHostClaudeDir = path.resolve(hostHome, ".claude");

    if (account.useHostHome === true || account.configDir) {
      const claudeDir = account.configDir
        ? assertSafeConfigDir(account.configDir, hostHome)
        : defaultHostClaudeDir;
      // Leave CLAUDE_CONFIG_DIR unset whenever targeting the default host ~/.claude profile so
      // Claude Code matches its un-hashed default macOS Keychain entry; set it for secondary profiles.
      const extra: Record<string, string> =
        path.resolve(claudeDir) === defaultHostClaudeDir ? {} : { CLAUDE_CONFIG_DIR: claudeDir };
      return {
        configDir: claudeDir,
        env: buildScrubbedCliEnv(extra),
      };
    }

    // Standard isolated-vault mode: strictly enforces vaultDir traversal & symlink guards.
    const configDir = ensureIsolatedAccountHome(account, "claude", this.headraceHome);
    return {
      configDir,
      env: buildScrubbedCliEnv({
        ...isolatedXdgEnv(configDir),
        CLAUDE_CONFIG_DIR: configDir,
      }),
    };
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    let safeModel: string;
    try {
      safeModel = assertSafeModelId(request.model);
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 400,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    let claudeEnv: NodeJS.ProcessEnv;
    try {
      const resolved = this.resolveClaudeConfigAndEnv(account);
      claudeEnv = resolved.env;
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 401,
          localCode: "account_misconfigured",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    const prompt = formatMessagesAsPrompt(request.messages);
    const args = [
      "-p",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--tools",
      "",
      "--strict-mcp-config",
      "--model",
      safeModel,
    ];

    try {
      const proc = await withEphemeralEmptyCwd((emptyCwd) =>
        spawnCliProcess({
          binary: this.binary,
          args,
          cwd: emptyCwd,
          env: claudeEnv,
          stdinText: prompt,
          timeoutMs: this.timeoutMs,
          signal,
        }),
      );

      if (proc.aborted) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: safeModel,
            aborted: true,
            message: "Claude CLI invocation aborted by caller.",
          },
        };
      }

      if (proc.timedOut) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 504,
            modelId: safeModel,
            message: `Claude CLI timed out after ${this.timeoutMs}ms.`,
          },
        };
      }

      if (proc.stdoutTruncated) {
        // Output hit the capture cap; a cut-off response must never be returned as success.
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            modelId: safeModel,
            message:
              "Claude CLI output was truncated (capture limit reached or still streaming after the CLI exited).",
          },
        };
      }

      if (proc.exitCode === 0 && proc.stdout.trim() === "") {
        // A clean exit with no payload is not an answer; fail so the gateway can reroute.
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            localCode: "empty_response",
            modelId: safeModel,
            message: "Claude CLI exited without producing a response.",
          },
        };
      }

      const parsed = parseClaudeJsonOutput(proc.stdout);
      if (proc.exitCode !== 0 || parsed.isError) {
        const errMsg =
          parsed.errorText ??
          (proc.stderr.trim() || `Claude CLI exited with code ${proc.exitCode}`);
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: safeModel,
            message: redactPotentialSecrets(errMsg).slice(0, 400),
          },
        };
      }

      const content = parsed.content;
      if (content.trim() === "") {
        // No assistant text (e.g. only lifecycle events): not an answer; fail so the gateway reroutes.
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            localCode: "empty_response",
            modelId: safeModel,
            message: "Claude CLI produced no assistant response.",
          },
        };
      }
      const promptTokens = parsed.promptTokens || Math.ceil(prompt.length / 4);
      const completionTokens = parsed.completionTokens || Math.ceil(content.length / 4);

      return {
        ok: true,
        response: {
          id: `chatcmpl_claude_${randomUUID().slice(0, 10)}`,
          model: safeModel,
          content,
          finishReason: "stop",
          usage: {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
          },
          updatedQuota: parsed.quota,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          modelId: safeModel,
          message: `Failed to spawn Claude CLI '${this.binary}': ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }

  /**
   * Zero-burn auth & usage probe via `claude auth status --json`.
   * Strictly whitelists `loggedIn`, `loginExpiresAt` (-> `tokenExpiresAt`), and quota
   * window fields (never reading/storing email, orgId, accountUuid, or tokens), and
   * enriches with realpath-deduped local JSONL 429 `quotaLimits` windows when missing.
   */
  async probeQuota(account: AccountRecord, timeoutMs = 10_000): Promise<QuotaProbeResult> {
    let configDir: string;
    let probeEnv: NodeJS.ProcessEnv;
    try {
      const resolved = this.resolveClaudeConfigAndEnv(account);
      configDir = resolved.configDir;
      probeEnv = resolved.env;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    try {
      const spawnCwd = fs.existsSync(configDir) ? configDir : os.tmpdir();
      const proc = await spawnCliProcess({
        binary: this.binary,
        args: ["auth", "status", "--json"],
        cwd: spawnCwd,
        env: probeEnv,
        timeoutMs,
      });

      if (proc.aborted) {
        return { ok: false, error: "Claude auth status probe aborted." };
      }
      if (proc.timedOut) {
        return { ok: false, error: `Claude auth status probe timed out after ${timeoutMs}ms.` };
      }
      if (proc.stdoutTruncated) {
        return { ok: false, error: "Claude auth status probe output was truncated." };
      }

      const trimmedStdout = proc.stdout.trim();
      let parsed: Record<string, unknown> | null = null;
      if (trimmedStdout) {
        try {
          const obj = JSON.parse(trimmedStdout);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          // Non-JSON stdout is handled below based on exit code.
        }
      }

      // Real `claude auth status --json` exits with code 1 while emitting `{"loggedIn": false}` on stdout.
      if (parsed && parsed.loggedIn === false) {
        return { ok: false, error: "Claude account is signed out; run login for this vault." };
      }

      if (proc.exitCode !== 0) {
        const stderrMsg = scrubSensitiveTelemetryText(
          redactPotentialSecrets(proc.stderr.trim()),
        ).slice(0, 400);
        return {
          ok: false,
          error: stderrMsg || `Claude auth status exited with code ${proc.exitCode}`,
        };
      }

      if (!parsed) {
        return {
          ok: false,
          error: "Claude auth status returned empty or non-object JSON.",
        };
      }

      // STRICT WHITELIST ONLY — extract token expiry & quota fields; NEVER store PII/tokens!
      const tokenExpiresAt = parseTimestampIsoSafe(parsed.loginExpiresAt);
      const authQuota = parseCliQuotaPayload("anthropic", parsed);
      const localLimits = await readClaudeLocalQuotaLimitsAsync(configDir, Date.now(), undefined, {
        allowHomeRoot: account.useHostHome === true || Boolean(account.configDir),
      });

      const mergedWindows: QuotaWindow[] = [...authQuota.windows];
      const existingKinds = new Set(mergedWindows.map((w) => w.kind));
      for (const localWin of localLimits.windows) {
        if (!existingKinds.has(localWin.kind)) {
          existingKinds.add(localWin.kind);
          mergedWindows.push(localWin);
        }
      }

      const quota: QuotaSnapshot = {
        ...authQuota,
        windows: mergedWindows,
        ...((authQuota.limitReached ?? localLimits.limitReached)
          ? { limitReached: authQuota.limitReached ?? localLimits.limitReached }
          : {}),
      };

      return {
        ok: true,
        quota,
        ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        error: scrubSensitiveTelemetryText(
          redactPotentialSecrets(err instanceof Error ? err.message : String(err)),
        ),
      };
    }
  }
}
