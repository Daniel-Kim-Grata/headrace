import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type RouterOptions, routeTask } from "./router.js";
import type {
  AccountRecord,
  RadarReport,
  StalledSessionRecord,
  StalledStopReason,
} from "./types.js";

const MAX_TAIL_BYTES = 64 * 1024;
const MAX_FILES_PER_ROOT = 200;
const MAX_DIRS_PER_ROOT = 500;
const MAX_SCAN_DEPTH = 8;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface SessionRadarOptions {
  /** Override directories to scan instead of default ~/.claude/projects and ~/.codex/sessions. */
  scanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  /** Ignore session files older than maxAgeMs (default 7 days). */
  maxAgeMs?: number;
  nowMs?: number;
  routerOptions?: RouterOptions;
}

function shellSafeSingleQuote(value: string): string {
  const clean = value.replace(/[\r\n\0]+/g, " ").slice(0, 120);
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

function parseSafeIsoHint(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

function collectJsonlFiles(
  rootDir: string,
  maxAgeMs: number,
  nowMs: number,
  maxFiles: number,
): Array<{ filePath: string; mtimeMs: number }> {
  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  let visitedDirs = 0;

  while (stack.length > 0 && results.length < maxFiles && visitedDirs < MAX_DIRS_PER_ROOT) {
    const next = stack.pop();
    if (!next || next.depth > MAX_SCAN_DEPTH) continue;
    visitedDirs += 1;

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next.dir);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(next.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(next.dir, entry.name);
      if (entry.isDirectory()) {
        if (next.depth + 1 <= MAX_SCAN_DEPTH) {
          stack.push({ dir: fullPath, depth: next.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const fstat = fs.lstatSync(fullPath);
          if (!fstat.isSymbolicLink() && fstat.isFile() && nowMs - fstat.mtimeMs <= maxAgeMs) {
            results.push({ filePath: fullPath, mtimeMs: fstat.mtimeMs });
          }
        } catch {
          // Ignore unreadable file.
        }
      }
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

function readBoundedTailUtf8(filePath: string): string {
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return "";
    const bytesToRead = Math.min(stat.size, MAX_TAIL_BYTES);
    const offset = stat.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

function extractStructuredErrorText(parsed: Record<string, unknown>): {
  eventType: string;
  statusCode?: number;
  errorText: string;
  isNormalCompletion: boolean;
} {
  const eventType = typeof parsed.type === "string" ? parsed.type.toLowerCase() : "";
  const stopReasonField =
    typeof parsed.stop_reason === "string" ? parsed.stop_reason.toLowerCase() : "";
  const statusCode =
    typeof parsed.status === "number"
      ? parsed.status
      : typeof parsed.statusCode === "number"
        ? parsed.statusCode
        : parsed.error && typeof (parsed.error as { status?: unknown }).status === "number"
          ? (parsed.error as { status: number }).status
          : undefined;

  const parts: string[] = [];
  if (eventType) parts.push(eventType);
  if (stopReasonField) parts.push(stopReasonField);
  if (typeof parsed.error === "string") {
    parts.push(parsed.error);
  } else if (parsed.error && typeof parsed.error === "object") {
    const errObj = parsed.error as { type?: unknown; code?: unknown; message?: unknown };
    if (typeof errObj.type === "string") parts.push(errObj.type);
    if (typeof errObj.code === "string") parts.push(errObj.code);
    if (typeof errObj.message === "string") parts.push(errObj.message);
  }
  if (
    eventType.includes("error") ||
    eventType.includes("rate_limit") ||
    eventType.includes("failed") ||
    eventType.includes("approval") ||
    parsed.is_error === true
  ) {
    if (typeof parsed.message === "string") parts.push(parsed.message);
    if (typeof parsed.reason === "string") parts.push(parsed.reason);
    if (typeof parsed.result === "string") parts.push(parsed.result);
  }

  const isNormalCompletion =
    parsed.is_error !== true &&
    !parsed.error &&
    (eventType === "assistant" ||
      eventType === "turn.completed" ||
      eventType === "result" ||
      stopReasonField === "end_turn");

  return {
    eventType,
    statusCode,
    errorText: parts.join(" ").toLowerCase(),
    isNormalCompletion,
  };
}

/**
 * Inspects ONLY structured stop/error signals and workspace metadata from a bounded
 * JSONL session tail — avoiding false positives on timestamps/UUIDs containing "429"
 * and clearing transient errors when subsequent completion events succeed.
 */
export function classifySessionTail(
  tool: "claude" | "codex",
  sessionId: string,
  tailText: string,
  mtimeMs: number,
): StalledSessionRecord {
  const lines = tailText.split("\n").filter((l) => l.trim().length > 0);
  let cwd: string | undefined;
  let lastResetHint: string | undefined;
  let stopReason: StalledStopReason = "normal";
  let detail = "Session ended normally.";

  const recent = lines.slice(-25);
  for (const rawLine of recent) {
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(rawLine);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      parsed = obj as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof parsed.cwd === "string" && parsed.cwd.trim()) {
      cwd = parsed.cwd.trim();
    } else if (
      parsed.payload &&
      typeof parsed.payload === "object" &&
      typeof (parsed.payload as { cwd?: unknown }).cwd === "string" &&
      (parsed.payload as { cwd: string }).cwd.trim()
    ) {
      cwd = (parsed.payload as { cwd: string }).cwd.trim();
    }

    const { statusCode, errorText, isNormalCompletion } = extractStructuredErrorText(parsed);

    if (
      errorText.includes("weekly limit") ||
      errorText.includes("seven_day") ||
      errorText.includes("spend_limit") ||
      errorText.includes("usage_limit_reached")
    ) {
      stopReason = "rate_limit_weekly";
      detail = "Stopped on weekly/plan usage limit.";
    } else if (
      statusCode === 429 ||
      errorText.includes("rate_limit") ||
      errorText.includes("usage limit") ||
      errorText.includes("hit your limit") ||
      errorText.includes("too many requests") ||
      /\b(?:http|status|code|error)\s*[:=]?\s*429\b/.test(errorText)
    ) {
      stopReason = "rate_limit_burst";
      detail = "Stopped on rolling burst rate limit.";
    } else if (
      statusCode === 401 ||
      errorText.includes("invalid_grant") ||
      errorText.includes("authentication_error") ||
      errorText.includes("please log in") ||
      errorText.includes("session expired") ||
      errorText.includes("unauthorized")
    ) {
      stopReason = "auth_expired";
      detail = "Stopped on expired authentication / sign-in required.";
    } else if (
      errorText.includes("needs_human") ||
      errorText.includes("approval_required") ||
      errorText.includes("waiting for approval")
    ) {
      stopReason = "needs_human";
      detail = "Paused awaiting human approval or input.";
    } else if (isNormalCompletion) {
      // Subsequent successful turn clears an earlier transient rate-limit/auth hiccup.
      stopReason = "normal";
      detail = "Session ended normally.";
      lastResetHint = undefined;
    }

    const resetCandidate = parseSafeIsoHint(parsed.resetsAt ?? parsed.resets_at);
    if (resetCandidate) {
      lastResetHint = resetCandidate;
    }
  }

  return {
    sessionId,
    tool,
    cwd,
    lastActivityAt: new Date(mtimeMs).toISOString(),
    stopReason,
    resetsAt: lastResetHint,
    detail,
  };
}

function compareStalledSessions(a: StalledSessionRecord, b: StalledSessionRecord): number {
  return (
    Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt) ||
    a.tool.localeCompare(b.tool) ||
    a.sessionId.localeCompare(b.sessionId)
  );
}

/**
 * Cross-Tool Session Radar: scans local Claude Code & Codex session directories
 * read-only to find stalled sessions (429 / auth_expired / needs_human) and
 * recommends an optimal replacement account from the live Headrace pool.
 */
export function scanStalledSessions(
  pool: AccountRecord[],
  options: SessionRadarOptions = {},
): RadarReport {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const home = os.homedir();
  const roots = options.scanRoots ?? [
    { tool: "claude", dir: path.join(home, ".claude", "projects") },
    { tool: "codex", dir: path.join(home, ".codex", "sessions") },
  ];

  let scannedFiles = 0;
  const stalled: StalledSessionRecord[] = [];

  for (const root of roots) {
    const files = collectJsonlFiles(root.dir, maxAgeMs, nowMs, MAX_FILES_PER_ROOT);
    for (const file of files) {
      scannedFiles += 1;
      try {
        const tail = readBoundedTailUtf8(file.filePath);
        const sessionId = path.basename(file.filePath, ".jsonl");
        const record = classifySessionTail(root.tool, sessionId, tail, file.mtimeMs);
        if (record.stopReason !== "normal") {
          const decision = routeTask(
            pool,
            {
              promptSummary: `Resume stalled ${root.tool} session ${sessionId}`,
              taskClass: "backend_implementation",
              weight: "medium",
              preset: "drain_first",
            },
            { nowMs, ...options.routerOptions },
          );
          if (decision.selected) {
            record.recommendedAccountId = decision.selected.accountId;
            record.recommendedModelId = decision.selected.modelId;
            record.handoffCommand = `headrace route ${shellSafeSingleQuote(`Resume ${root.tool} session ${sessionId}`)} --preset drain_first`;
          }
          stalled.push(record);
        }
      } catch {
        // Skip unreadable, non-regular, or symlinked session files cleanly.
      }
    }
  }

  stalled.sort(compareStalledSessions);

  return {
    scannedAt: new Date(nowMs).toISOString(),
    scannedFiles,
    stalledSessions: stalled,
  };
}

async function collectJsonlFilesAsync(
  rootDir: string,
  maxAgeMs: number,
  nowMs: number,
  maxFiles: number,
): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  let visitedDirs = 0;

  while (stack.length > 0 && results.length < maxFiles && visitedDirs < MAX_DIRS_PER_ROOT) {
    const next = stack.pop();
    if (!next || next.depth > MAX_SCAN_DEPTH) continue;
    visitedDirs += 1;

    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(next.dir);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(next.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(next.dir, entry.name);
      if (entry.isDirectory()) {
        if (next.depth + 1 <= MAX_SCAN_DEPTH) {
          stack.push({ dir: fullPath, depth: next.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const fstat = await fsp.lstat(fullPath);
          if (!fstat.isSymbolicLink() && fstat.isFile() && nowMs - fstat.mtimeMs <= maxAgeMs) {
            results.push({ filePath: fullPath, mtimeMs: fstat.mtimeMs });
          }
        } catch {
          // Ignore unreadable file.
        }
      }
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

async function readBoundedTailUtf8Async(filePath: string): Promise<string> {
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const handle = await fsp.open(filePath, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return "";
    const bytesToRead = Math.min(stat.size, MAX_TAIL_BYTES);
    const offset = stat.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buf, 0, bytesToRead, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } finally {
    await handle.close();
  }
}

/**
 * Non-blocking async variant of `scanStalledSessions` using `fs.promises` so
 * live HTTP/SSE gateways never stall the Node.js event loop while scanning session dirs.
 */
export async function scanStalledSessionsAsync(
  pool: AccountRecord[],
  options: SessionRadarOptions = {},
): Promise<RadarReport> {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const home = os.homedir();
  const roots = options.scanRoots ?? [
    { tool: "claude", dir: path.join(home, ".claude", "projects") },
    { tool: "codex", dir: path.join(home, ".codex", "sessions") },
  ];

  let scannedFiles = 0;
  const stalled: StalledSessionRecord[] = [];

  for (const root of roots) {
    const files = await collectJsonlFilesAsync(root.dir, maxAgeMs, nowMs, MAX_FILES_PER_ROOT);
    const concurrency = 12;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < files.length) {
        const idx = cursor;
        cursor += 1;
        const file = files[idx];
        if (!file) break;
        scannedFiles += 1;
        try {
          const tail = await readBoundedTailUtf8Async(file.filePath);
          const sessionId = path.basename(file.filePath, ".jsonl");
          const record = classifySessionTail(root.tool, sessionId, tail, file.mtimeMs);
          if (record.stopReason !== "normal") {
            const decision = routeTask(
              pool,
              {
                promptSummary: `Resume stalled ${root.tool} session ${sessionId}`,
                taskClass: "backend_implementation",
                weight: "medium",
                preset: "drain_first",
              },
              { nowMs, ...options.routerOptions },
            );
            if (decision.selected) {
              record.recommendedAccountId = decision.selected.accountId;
              record.recommendedModelId = decision.selected.modelId;
              record.handoffCommand = `headrace route ${shellSafeSingleQuote(`Resume ${root.tool} session ${sessionId}`)} --preset drain_first`;
            }
            stalled.push(record);
          }
        } catch {
          // Ignore unreadable/symlinked file safely.
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(1, files.length)) }, () => worker()),
    );
  }

  stalled.sort(compareStalledSessions);

  return {
    scannedAt: new Date(nowMs).toISOString(),
    scannedFiles,
    stalledSessions: stalled,
  };
}
