import fs from "node:fs";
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
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface SessionRadarOptions {
  /** Override directories to scan instead of default ~/.claude/projects and ~/.codex/sessions. */
  scanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  /** Ignore session files older than maxAgeMs (default 7 days). */
  maxAgeMs?: number;
  nowMs?: number;
  routerOptions?: RouterOptions;
}

function collectJsonlFiles(
  rootDir: string,
  maxAgeMs: number,
  nowMs: number,
  maxFiles: number,
): Array<{ filePath: string; mtimeMs: number }> {
  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  const stack = [rootDir];

  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop();
    if (!dir) break;

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const fstat = fs.lstatSync(fullPath);
          if (!fstat.isSymbolicLink() && nowMs - fstat.mtimeMs <= maxAgeMs) {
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
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size === 0) return "";
    const bytesToRead = Math.min(stat.size, MAX_TAIL_BYTES);
    const offset = stat.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    fs.readSync(fd, buf, 0, bytesToRead, offset);
    let text = buf.toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Inspects ONLY structural stop signals and workspace metadata from a bounded
 * JSONL session tail — never copies secrets, tokens, or raw private prompts.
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

  // Inspect only the last ~25 structured records to determine why the session stopped.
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
      typeof (parsed.payload as { cwd?: unknown }).cwd === "string"
    ) {
      cwd = (parsed.payload as { cwd: string }).cwd;
    }

    const serialized = JSON.stringify(parsed).toLowerCase();

    if (
      serialized.includes("weekly limit") ||
      serialized.includes("seven_day") ||
      serialized.includes("spend_limit") ||
      serialized.includes("usage_limit_reached")
    ) {
      stopReason = "rate_limit_weekly";
      detail = "Stopped on weekly/plan usage limit.";
    } else if (
      serialized.includes("rate_limit") ||
      serialized.includes("usage limit") ||
      serialized.includes("hit your limit") ||
      serialized.includes("429") ||
      serialized.includes("too many requests")
    ) {
      stopReason = "rate_limit_burst";
      detail = "Stopped on rolling burst rate limit.";
    } else if (
      serialized.includes("invalid_grant") ||
      serialized.includes("authentication_error") ||
      serialized.includes("please log in") ||
      serialized.includes("session expired") ||
      serialized.includes("unauthorized")
    ) {
      stopReason = "auth_expired";
      detail = "Stopped on expired authentication / sign-in required.";
    } else if (
      serialized.includes("needs_human") ||
      serialized.includes("approval_required") ||
      serialized.includes("waiting for approval")
    ) {
      stopReason = "needs_human";
      detail = "Paused awaiting human approval or input.";
    }

    if (typeof parsed.resetsAt === "string") {
      lastResetHint = parsed.resetsAt;
    } else if (typeof parsed.resets_at === "string") {
      lastResetHint = parsed.resets_at;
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
            record.handoffCommand = `headrace route "Resume ${root.tool} session ${sessionId}" --preset drain_first`;
          }
          stalled.push(record);
        }
      } catch {
        // Skip unreadable or symlinked session files cleanly.
      }
    }
  }

  stalled.sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));

  return {
    scannedAt: new Date(nowMs).toISOString(),
    scannedFiles,
    stalledSessions: stalled,
  };
}
