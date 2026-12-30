import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compactTextToCharBudget, estimateContextTokens } from "./contextCompiler.js";
import {
  type HiveMemoryStore,
  assertSafeWorkspaceId,
  redactPotentialSecrets,
  resolveWorkspaceId,
  sanitizeRelativeRepoPath,
} from "./hiveMemory.js";
import type { HandoffCapsule } from "./hiveTypes.js";
import { type RouterOptions, routeTask } from "./router.js";
import { classifySessionTail } from "./sessionRadar.js";
import { assertNotSymlink } from "./store.js";
import type { AccountRecord, StalledStopReason, TrustTier } from "./types.js";

export { redactPotentialSecrets };

export class HandoffSessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Session '${sessionId}' not found in Session Radar roots.`);
    this.name = "HandoffSessionNotFoundError";
  }
}

const MAX_CAPSULE_TAIL_BYTES = 256 * 1024; // 256 KiB bounded transcript tail
const DEFAULT_CAPSULE_TOKEN_BUDGET = 2_000;
const MIN_CAPSULE_TOKEN_BUDGET = 400;
const MAX_CAPSULE_TOKEN_BUDGET = 6_000;

function readBoundedTailSafe(filePath: string, maxBytes = MAX_CAPSULE_TAIL_BYTES): string {
  assertNotSymlink(filePath);
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return "";
    const bytesToRead = Math.min(stat.size, maxBytes);
    const offset = stat.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const n = fs.readSync(fd, buf, totalRead, bytesToRead - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    let text = buf.subarray(0, totalRead).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

export interface TranscriptDigest {
  cwd?: string;
  goal: string;
  touchedFiles: string[];
  recentErrors: string[];
  completedSteps: string[];
  stopReason: StalledStopReason;
  resetsAt?: string;
  stopDetail: string;
}

function extractTextFromMessageContent(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  const chunks: string[] = [];
  for (const part of raw) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (typeof p.text === "string") chunks.push(p.text);
    else if (typeof p.content === "string") chunks.push(p.content);
  }
  return chunks.join("\n");
}

function extractUserPromptTextFromMessageContent(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  const chunks: string[] = [];
  for (const part of raw) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    // Claude Code stores tool outputs inside `role: "user"` entries as `type: "tool_result"` blocks.
    if (typeof p.type === "string" && p.type.toLowerCase() === "tool_result") continue;
    if (typeof p.text === "string") chunks.push(p.text);
    else if (typeof p.content === "string") chunks.push(p.content);
  }
  return chunks.join("\n");
}

const CLI_WRAPPER_TAG_NAMES = [
  "system-reminder",
  "command-message",
  "command-name",
  "command-args",
  "local-command-stdout",
  "local-command-stderr",
  "local-command-caveat",
  "additional_metadata",
] as const;

const ORPHAN_WRAPPER_CLOSING_TAG_REGEX =
  /<\/(?:system-reminder|command-message|command-name|command-args|local-command-stdout|local-command-stderr|local-command-caveat|additional_metadata)\s*>/gi;

const MAX_GOAL_SANITIZE_CHARS = 65_536;

/**
 * Pure linear-time sanitizer that strips Claude Code / CLI XML wrapper metadata blocks
 * (`<system-reminder>`, `<command-*>`, `<local-command-*>`, `<ADDITIONAL_METADATA>`, and
 * unclosed leading/standalone `<system-reminder>` blocks) before extracting a human goal.
 */
export function stripCliWrapperTags(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  const bounded =
    raw.length > MAX_GOAL_SANITIZE_CHARS ? raw.slice(0, MAX_GOAL_SANITIZE_CHARS) : raw;
  const lower = bounded.toLowerCase();

  // Cached next-index cursor per tag guarantees strictly O(N) forward scanning even on adversarial input.
  const nextTagPos = new Array<number>(CLI_WRAPPER_TAG_NAMES.length).fill(0);
  const chunks: string[] = [];
  let hasSubstantiveText = false;
  let pos = 0;

  while (pos < bounded.length) {
    let bestStart = -1;
    let bestOpenEnd = -1;
    let bestTag = "";
    let bestIsTruncatedOpenTag = false;

    for (let t = 0; t < CLI_WRAPPER_TAG_NAMES.length; t += 1) {
      const tag = CLI_WRAPPER_TAG_NAMES[t];
      if (!tag) continue;
      let cursor = Math.max(pos, nextTagPos[t] ?? 0);
      if (cursor >= bounded.length) continue;

      const needle = `<${tag}`;
      let foundStart = -1;
      let foundOpenEnd = -1;
      let truncatedOpen = false;

      while (cursor < lower.length) {
        const idx = lower.indexOf(needle, cursor);
        if (idx === -1) {
          nextTagPos[t] = bounded.length;
          break;
        }
        const afterNameIdx = idx + needle.length;
        const nextCh = lower[afterNameIdx];
        if (
          nextCh === undefined ||
          nextCh === ">" ||
          nextCh === " " ||
          nextCh === "\t" ||
          nextCh === "\n" ||
          nextCh === "\r" ||
          nextCh === "/"
        ) {
          const gtIdx = lower.indexOf(">", afterNameIdx);
          if (gtIdx !== -1) {
            foundStart = idx;
            foundOpenEnd = gtIdx + 1;
            nextTagPos[t] = idx;
            break;
          }
          if (tag === "system-reminder") {
            foundStart = idx;
            foundOpenEnd = bounded.length;
            truncatedOpen = true;
            nextTagPos[t] = idx;
            break;
          }
          nextTagPos[t] = bounded.length;
          break;
        }
        cursor = idx + 1;
      }

      if (foundStart !== -1 && (bestStart === -1 || foundStart < bestStart)) {
        bestStart = foundStart;
        bestOpenEnd = foundOpenEnd;
        bestTag = tag;
        bestIsTruncatedOpenTag = truncatedOpen;
        if (bestStart === pos) break;
      }
    }

    if (bestStart === -1) {
      const rest = bounded.slice(pos);
      if (rest) {
        chunks.push(rest);
        if (rest.trim().length > 0) hasSubstantiveText = true;
      }
      break;
    }

    if (bestStart > pos) {
      const before = bounded.slice(pos, bestStart);
      chunks.push(before);
      if (before.trim().length > 0) hasSubstantiveText = true;
    }

    if (bestIsTruncatedOpenTag) {
      if (!hasSubstantiveText) {
        pos = bounded.length;
        break;
      }
      chunks.push(bounded.slice(bestStart, bestOpenEnd));
      pos = bestOpenEnd;
      continue;
    }

    // Self-closing wrapper tag (e.g. `<command-args/>`).
    if (bounded[bestOpenEnd - 2] === "/") {
      pos = bestOpenEnd;
      continue;
    }

    // Search for matching closing tag `</tag>`.
    const closeNeedle = `</${bestTag}`;
    let closeSearch = bestOpenEnd;
    let closeEnd = -1;
    while (closeSearch < lower.length) {
      const cIdx = lower.indexOf(closeNeedle, closeSearch);
      if (cIdx === -1) break;
      const afterClose = cIdx + closeNeedle.length;
      const ch = lower[afterClose];
      if (ch === ">" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        const gtIdx = lower.indexOf(">", afterClose);
        if (gtIdx !== -1) {
          closeEnd = gtIdx + 1;
          break;
        }
      }
      closeSearch = cIdx + 1;
    }

    if (closeEnd !== -1) {
      pos = closeEnd;
      continue;
    }

    // Unclosed tag handling:
    // Strip unclosed leading `<system-reminder>` (or standalone line `<system-reminder>\n...`)
    // to EOF so truncated reminder payloads never become the extracted goal, while preserving
    // mid-sentence literal references like "Strip <system-reminder> tags from transcripts".
    const atLineStart =
      bestStart === 0 || bounded[bestStart - 1] === "\n" || bounded[bestStart - 1] === "\r";
    const followedByLineEnd =
      bestOpenEnd >= bounded.length ||
      bounded[bestOpenEnd] === "\n" ||
      bounded[bestOpenEnd] === "\r";
    if (
      bestTag === "system-reminder" &&
      (!hasSubstantiveText || (atLineStart && followedByLineEnd))
    ) {
      pos = bounded.length;
      break;
    }

    chunks.push(bounded.slice(bestStart, bestOpenEnd));
    hasSubstantiveText = true;
    pos = bestOpenEnd;
  }

  return chunks.join("").replace(ORPHAN_WRAPPER_CLOSING_TAG_REGEX, "").trim();
}

function stripDirectoryPrefix(candidate: string, cwd?: string): string {
  if (!cwd) return candidate;
  const prefix = `${cwd.replace(/\/+$/, "")}/`;
  return candidate.startsWith(prefix) ? candidate.slice(prefix.length) : candidate;
}

const ABSOLUTE_HOST_PATH_REGEX =
  /(?:\/private)?\/(?:Users|home|var\/folders|tmp)\/[^\s"'`:,;<>()[\]{}]+|\b[A-Za-z]:\\Users\\[^\s"'`:,;<>()[\]{}]+/g;
const USER_HOME_ROOT_REGEX = /^(?:(?:\/private)?\/(?:Users|home)\/[^/]+|[A-Za-z]:\/Users\/[^/]+)$/;
const VALID_BASENAME_EXT_REGEX = /^[a-zA-Z0-9._-]+?\.[a-zA-Z0-9]{1,10}$/;
const STANDALONE_PATH_BOUNDARY = "(?=$|[\\s\"'`:,;<>()[\\]{}]|[.!?]+(?=$|[\\s\"'`:,;<>()[\\]{}]))";

function escapePathLiteralForRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatRedactedHostPath(matchedPath: string, normalizedHome?: string): string {
  const trailingMatch = /([.!?]+)$/.exec(matchedPath);
  const trailingPunct = trailingMatch?.[1] ?? "";
  const corePath = trailingPunct ? matchedPath.slice(0, -trailingPunct.length) : matchedPath;
  const normalized = corePath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (
    !normalized ||
    (normalizedHome && normalized === normalizedHome) ||
    USER_HOME_ROOT_REGEX.test(normalized)
  ) {
    return `<redacted-path>${trailingPunct}`;
  }
  const base = path.posix.basename(normalized);
  return base && VALID_BASENAME_EXT_REGEX.test(base)
    ? `<redacted-path>/${base}${trailingPunct}`
    : `<redacted-path>${trailingPunct}`;
}

/**
 * Scrubs absolute host filesystem prefixes (`cwd`, `os.homedir()`, and user/temp directory trees)
 * from free-form digest strings using uniform `<redacted-path>` markers and strict path-segment
 * boundaries so Handoff Capsules never leak `os.homedir()`, dotted usernames, or sibling directory
 * names over HTTP/MCP (even when followed by sentence punctuation `.`, `!`, or `?`).
 */
function scrubHostFilesystemPaths(text: string, cwd?: string): string {
  if (!text) return text;
  let out = text;
  const cleanCwd = cwd?.trim().replace(/\/+$/, "");
  if (cleanCwd && cleanCwd.length >= 4 && path.isAbsolute(cleanCwd)) {
    const escapedCwd = escapePathLiteralForRegex(cleanCwd);
    out = out.replace(new RegExp(`${escapedCwd}/`, "g"), "");
    out = out.replace(new RegExp(`${escapedCwd}${STANDALONE_PATH_BOUNDARY}`, "g"), "<workspace>");
  }
  const home = os.homedir().replace(/\\/g, "/").replace(/\/+$/, "");
  if (home && home.length >= 4) {
    const escapedHome = escapePathLiteralForRegex(os.homedir().replace(/\/+$/, ""));
    out = out.replace(
      new RegExp(
        `${escapedHome}(?:[\\\\/][^\\s"'\`:,;<>()[\\]{}]+|${STANDALONE_PATH_BOUNDARY})`,
        "g",
      ),
      (matched) => formatRedactedHostPath(matched, home),
    );
  }
  out = out.replace(ABSOLUTE_HOST_PATH_REGEX, (matched) => formatRedactedHostPath(matched, home));
  return out;
}

const FILE_EXT_ANCHOR_REGEX = /\.[a-zA-Z0-9]{1,10}(?::\d+(?:-\d+)?)?$/;

/**
 * Linear O(N) non-backtracking relative file extractor over bounded message slices.
 */
function extractRelativeFilesFromText(text: string, out: Set<string>, cwd?: string): void {
  if (!text || out.size >= 24) return;
  const bounded = text.length > 16_384 ? text.slice(0, 16_384) : text;
  const tokens = bounded.split(/[\s"'`()[\]{}<>,;]+/);
  for (const rawToken of tokens) {
    if (!rawToken || rawToken.length < 4 || rawToken.length > 260 || !rawToken.includes("/")) {
      continue;
    }
    const trimmedPunct = rawToken.replace(/[.,!?:]+$/, "");
    if (!trimmedPunct.includes("/")) continue;
    const rel = stripDirectoryPrefix(trimmedPunct, cwd);
    if (!FILE_EXT_ANCHOR_REGEX.test(rel)) continue;
    const clean = sanitizeRelativeRepoPath(rel);
    if (clean && !clean.startsWith("http") && !clean.includes("node_modules/")) {
      out.add(clean);
      if (out.size >= 24) return;
    }
  }
}

/**
 * Extracts a structured digest (goal, touched files, recent errors, completed steps,
 * and stop reason) from a Claude Code or Codex JSONL session tail without mutating source logs.
 */
export function extractTranscriptDigest(
  tool: "claude" | "codex",
  sessionId: string,
  tailText: string,
  mtimeMs = Date.now(),
): TranscriptDigest {
  const classified = classifySessionTail(tool, sessionId, tailText, mtimeMs);
  const lines = tailText.split("\n").filter((l) => l.trim().length > 0);
  const touchedFiles = new Set<string>();
  const recentErrors: string[] = [];
  const completedSteps: string[] = [];
  let goal = "";
  let cwd = classified.cwd;

  const recentLines = lines.slice(-120);
  for (const rawLine of recentLines) {
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(rawLine);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      parsed = obj as Record<string, unknown>;
    } catch {
      continue;
    }

    if (!cwd && typeof parsed.cwd === "string" && parsed.cwd.trim()) {
      cwd = parsed.cwd.trim();
    }

    const type = typeof parsed.type === "string" ? parsed.type.toLowerCase() : "";
    const role =
      typeof parsed.role === "string"
        ? parsed.role.toLowerCase()
        : parsed.message && typeof parsed.message === "object"
          ? String((parsed.message as { role?: unknown }).role ?? "").toLowerCase()
          : "";

    const rawUserMsgContent =
      parsed.message && typeof parsed.message === "object"
        ? extractUserPromptTextFromMessageContent((parsed.message as { content?: unknown }).content)
        : typeof parsed.content === "string"
          ? parsed.content
          : parsed.item && typeof parsed.item === "object"
            ? String((parsed.item as { text?: unknown }).text ?? "")
            : "";

    const msgContent =
      parsed.message && typeof parsed.message === "object"
        ? extractTextFromMessageContent((parsed.message as { content?: unknown }).content)
        : typeof parsed.content === "string"
          ? parsed.content
          : parsed.item && typeof parsed.item === "object"
            ? String((parsed.item as { text?: unknown }).text ?? "")
            : typeof parsed.result === "string"
              ? parsed.result
              : "";

    const boundedMsgContent = msgContent.length > 8_192 ? msgContent.slice(0, 8_192) : msgContent;
    const safeText = redactPotentialSecrets(boundedMsgContent).trim();
    if (safeText) {
      extractRelativeFilesFromText(safeText, touchedFiles, cwd);
    }

    // Tool input file path hints
    const inputObj =
      parsed.input && typeof parsed.input === "object"
        ? (parsed.input as Record<string, unknown>)
        : parsed.item &&
            typeof parsed.item === "object" &&
            (parsed.item as { input?: unknown }).input &&
            typeof (parsed.item as { input?: unknown }).input === "object"
          ? (parsed.item as { input: Record<string, unknown> }).input
          : undefined;
    if (inputObj) {
      for (const key of ["path", "file_path", "filePath", "Path"]) {
        const rawPath = inputObj[key];
        if (typeof rawPath === "string") {
          const stripped = stripDirectoryPrefix(rawPath, cwd);
          const clean = sanitizeRelativeRepoPath(stripped);
          if (clean) touchedFiles.add(clean);
        }
      }
    }

    if (!goal && (role === "user" || type === "user") && rawUserMsgContent.trim().length > 0) {
      const strippedUserText = stripCliWrapperTags(rawUserMsgContent);
      const boundedGoalText =
        strippedUserText.length > 8_192 ? strippedUserText.slice(0, 8_192) : strippedUserText;
      const safeGoalText = redactPotentialSecrets(boundedGoalText).trim();
      if (safeGoalText.length >= 8) {
        const nonEmptyLines = safeGoalText
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length > 0);
        const candidateLine =
          nonEmptyLines.find((l) => l.length >= 8) ?? nonEmptyLines.join(" ").trim();
        const cleanedGoal = scrubHostFilesystemPaths(candidateLine.slice(0, 320), cwd)
          .trim()
          .slice(0, 260);
        if (cleanedGoal.length >= 8) {
          goal = cleanedGoal;
        }
      }
    }

    if (
      (role === "assistant" || type === "assistant" || type === "item.completed") &&
      safeText.length >= 12
    ) {
      const oneLine = scrubHostFilesystemPaths(safeText.replace(/\s+/g, " ").slice(0, 300), cwd)
        .trim()
        .slice(0, 220);
      if (oneLine && completedSteps[completedSteps.length - 1] !== oneLine) {
        completedSteps.push(oneLine);
      }
    }

    if (
      parsed.is_error === true ||
      type.includes("error") ||
      type.includes("rate_limit") ||
      parsed.error !== undefined
    ) {
      const errRaw =
        typeof parsed.error === "string"
          ? parsed.error
          : parsed.error && typeof parsed.error === "object"
            ? String(
                (parsed.error as { message?: unknown }).message ?? JSON.stringify(parsed.error),
              )
            : safeText || classified.detail;
      const boundedErr = errRaw.length > 2_048 ? errRaw.slice(0, 2_048) : errRaw;
      const cleanErr = scrubHostFilesystemPaths(
        redactPotentialSecrets(boundedErr).replace(/\s+/g, " ").trim(),
        cwd,
      ).slice(0, 220);
      if (cleanErr && !recentErrors.includes(cleanErr)) {
        recentErrors.push(cleanErr);
      }
    }
  }

  return {
    cwd,
    goal: scrubHostFilesystemPaths(goal || `Resume ${tool} session ${sessionId}`, cwd),
    touchedFiles: [...touchedFiles].sort().slice(0, 20),
    recentErrors: recentErrors.slice(-6),
    completedSteps: completedSteps.slice(-6),
    stopReason: classified.stopReason,
    resetsAt: classified.resetsAt,
    stopDetail: scrubHostFilesystemPaths(classified.detail, cwd),
  };
}

function inspectGitWorkspaceReadOnly(repoDir?: string): {
  branch?: string;
  headSha?: string;
  dirtyFiles: string[];
} {
  if (!repoDir) return { dirtyFiles: [] };
  const resolved = path.resolve(repoDir);
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) return { dirtyFiles: [] };
  } catch {
    return { dirtyFiles: [] };
  }

  let branch: string | undefined;
  let headSha: string | undefined;
  const dirtyFiles: string[] = [];

  try {
    const rawBranch = execFileSync("git", ["-C", resolved, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (rawBranch && rawBranch.length <= 120) branch = rawBranch;
  } catch {
    return { dirtyFiles: [] };
  }

  try {
    const rawSha = execFileSync("git", ["-C", resolved, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[a-f0-9]{7,40}$/i.test(rawSha)) headSha = rawSha.toLowerCase();
  } catch {
    // Ignore unborn HEAD.
  }

  try {
    const status = execFileSync(
      "git",
      ["--no-optional-locks", "-C", resolved, "status", "--porcelain=v1", "-z", "-uall"],
      {
        encoding: "utf8",
        timeout: 2_000,
        maxBuffer: 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const tokens = status.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const primaryPath = entry.slice(3);
      const rel = sanitizeRelativeRepoPath(primaryPath);
      if (rel && !dirtyFiles.includes(rel)) {
        dirtyFiles.push(rel);
        if (dirtyFiles.length >= 25) break;
      }
      if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
        i += 1;
      }
    }
  } catch {
    // Ignore status errors.
  }

  return { branch, headSha, dirtyFiles };
}

function findSessionFileInRoots(
  sessionId: string,
  roots: Array<{ tool: "claude" | "codex"; dir: string }>,
): { tool: "claude" | "codex"; filePath: string; mtimeMs: number } | null {
  const safeNeedle = sessionId.trim();
  if (
    !safeNeedle ||
    safeNeedle.includes("/") ||
    safeNeedle.includes("\\") ||
    safeNeedle.includes("\0")
  ) {
    return null;
  }

  for (const root of roots) {
    const stack: Array<{ dir: string; depth: number }> = [{ dir: root.dir, depth: 0 }];
    let visited = 0;
    while (stack.length > 0 && visited < 500) {
      const next = stack.pop();
      if (!next || next.depth > 8) continue;
      visited += 1;
      let entries: fs.Dirent[];
      try {
        const st = fs.lstatSync(next.dir);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        entries = fs.readdirSync(next.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(next.dir, entry.name);
        if (entry.isDirectory()) {
          if (next.depth + 1 <= 8) stack.push({ dir: full, depth: next.depth + 1 });
        } else if (entry.isFile() && entry.name === `${safeNeedle}.jsonl`) {
          try {
            const st = fs.lstatSync(full);
            if (!st.isSymbolicLink() && st.isFile()) {
              return { tool: root.tool, filePath: full, mtimeMs: st.mtimeMs };
            }
          } catch {
            // Skip inaccessible file.
          }
        }
      }
    }
  }
  return null;
}

export interface BuildHandoffCapsuleOptions {
  workspaceId?: string;
  cwd?: string;
  sessionId?: string;
  /** Direct raw transcript JSONL text (for tests or explicit transcript handoffs). */
  transcriptText?: string;
  fromTool?: "claude" | "codex" | "antigravity" | "dag" | "manual";
  goalOverride?: string;
  pool?: AccountRecord[];
  hiveStore?: HiveMemoryStore;
  maxTrustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  tokenBudget?: number;
  scanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  routerOptions?: RouterOptions;
  /** When true and `hiveStore` is supplied, also posts a `handoff_note` on the blackboard. */
  recordOnBlackboard?: boolean;
  /** Require `sessionId` to resolve to an existing session file when `transcriptText` is absent. */
  requireSession?: boolean;
  /**
   * Allow inspecting the local git directory named inside `transcriptText`'s `cwd` field.
   * Defaults to false for untrusted inline `transcriptText` so remote/HTTP callers cannot
   * probe arbitrary host git directories; true for on-disk Session Radar files or explicit `options.cwd`.
   */
  allowTranscriptCwd?: boolean;
  nowMs?: number;
}

/**
 * Compiles a structured, token-budgeted Failover Handoff Capsule combining:
 *  - Stalled Claude/Codex transcript digest (goal, touched files, errors, progress),
 *  - Read-only git working-tree metadata (branch, HEAD, dirty files),
 *  - Relevant trust-scoped Hive Blackboard & Consolidated Memory entries,
 *  - Recommended replacement account/model via `routeTask(..., preset: "drain_first")`.
 */
export async function buildHandoffCapsule(
  options: BuildHandoffCapsuleOptions,
): Promise<HandoffCapsule> {
  const nowMs = options.nowMs ?? Date.now();
  const tokenBudget = Math.max(
    MIN_CAPSULE_TOKEN_BUDGET,
    Math.min(
      Math.floor(options.tokenBudget ?? DEFAULT_CAPSULE_TOKEN_BUDGET),
      MAX_CAPSULE_TOKEN_BUDGET,
    ),
  );
  const maxTrustTier: TrustTier = options.maxTrustTier ?? "private";
  const requireZeroDataRetention =
    options.requireZeroDataRetention === true || maxTrustTier === "regulated";

  let fromTool: HandoffCapsule["fromTool"] = options.fromTool ?? "manual";
  let digest: TranscriptDigest | null = null;
  let trustedRadarCwd = false;

  if (options.transcriptText !== undefined) {
    const tool = fromTool === "claude" || fromTool === "codex" ? fromTool : "codex";
    digest = extractTranscriptDigest(
      tool,
      options.sessionId ?? "inline",
      options.transcriptText,
      nowMs,
    );
    trustedRadarCwd = options.allowTranscriptCwd === true;
  } else if (options.sessionId) {
    const home = os.homedir();
    const roots = options.scanRoots ?? [
      { tool: "claude", dir: path.join(home, ".claude", "projects") },
      { tool: "codex", dir: path.join(home, ".codex", "sessions") },
    ];
    const found = findSessionFileInRoots(options.sessionId, roots);
    if (found) {
      fromTool = found.tool;
      const tail = readBoundedTailSafe(found.filePath);
      digest = extractTranscriptDigest(found.tool, options.sessionId, tail, found.mtimeMs);
      trustedRadarCwd = options.allowTranscriptCwd !== false;
    } else if (options.requireSession) {
      throw new HandoffSessionNotFoundError(options.sessionId);
    }
  }

  const effectiveCwd = options.cwd ?? (trustedRadarCwd ? digest?.cwd : undefined);
  const workspaceId =
    options.workspaceId !== undefined
      ? assertSafeWorkspaceId(options.workspaceId)
      : effectiveCwd
        ? resolveWorkspaceId(effectiveCwd)
        : "default-workspace";

  const gitInfo = inspectGitWorkspaceReadOnly(effectiveCwd);
  const touchedFiles = [...new Set([...gitInfo.dirtyFiles, ...(digest?.touchedFiles ?? [])])]
    .sort()
    .slice(0, 24);

  const rawGoal = options.goalOverride?.trim() || digest?.goal || `Continue work in ${workspaceId}`;
  const goal = scrubHostFilesystemPaths(
    redactPotentialSecrets(rawGoal.slice(0, 1_000)).trim(),
    effectiveCwd ?? digest?.cwd,
  ).slice(0, 300);
  const stopReason: StalledStopReason = digest?.stopReason ?? "normal";
  const recentErrors = digest?.recentErrors ?? [];
  const completedSteps = digest?.completedSteps ?? [];

  // Pull relevant Hive Blackboard & Consolidated Memory for this workspace (quarantined excluded).
  const verifiedFacts: string[] = [];
  const failedAttempts: string[] = [];
  const hiveRecordIds: string[] = [];

  let effectiveRequireZdr = requireZeroDataRetention;
  if (options.hiveStore) {
    const hits = options.hiveStore.query({
      workspaceId,
      query: `${goal} ${recentErrors.join(" ")}`,
      focusFiles: touchedFiles,
      maxTrustTier,
      allowZeroDataRetention: requireZeroDataRetention,
      includeStale: true,
      includeQuarantined: false,
      limit: 10,
      nowMs,
    });
    for (const hit of hits) {
      hiveRecordIds.push(hit.record.id);
      if (hit.record.requireZeroDataRetention || hit.record.trustTier === "regulated") {
        effectiveRequireZdr = true;
      }
      const line = `[${hit.record.kind}] ${hit.record.title}: ${hit.record.summary.slice(0, 220)}`;
      if (hit.record.kind === "failed_attempt" || hit.record.kind === "known_pitfall") {
        failedAttempts.push(line);
      } else {
        verifiedFacts.push(line);
      }
    }
  }

  // Recommend optimal replacement account from live pool prioritizing expiring spillover surplus.
  let recommendedAccountId: string | undefined;
  let recommendedModelId: string | undefined;
  if (options.pool && options.pool.length > 0) {
    const decision = routeTask(
      options.pool,
      {
        promptSummary: goal,
        taskClass: "backend_implementation",
        weight: "medium",
        preset: "drain_first",
        trustTier: maxTrustTier,
        requireZeroDataRetention: effectiveRequireZdr,
      },
      { nowMs, ...options.routerOptions },
    );
    if (decision.selected) {
      recommendedAccountId = decision.selected.accountId;
      recommendedModelId = decision.selected.modelId;
    }
  }

  const nextStep =
    recentErrors.length > 0
      ? `Resolve the blocking issue (${recentErrors[recentErrors.length - 1]}) without repeating already-recorded failed attempts, then verify tests/lint.`
      : touchedFiles.length > 0
        ? `Inspect modified files (${touchedFiles.slice(0, 4).join(", ")}) and continue implementing '${goal}'.`
        : `Continue working on '${goal}' using the shared hive context above.`;

  const promptParts = [
    `# Headrace Failover Handoff Capsule (${workspaceId})`,
    `- **Goal:** ${goal}`,
    `- **Origin:** ${fromTool}${options.sessionId ? ` (session ${options.sessionId})` : ""} · stop reason: \`${stopReason}\``,
    gitInfo.branch
      ? `- **Git State:** branch \`${gitInfo.branch}\`${gitInfo.headSha ? ` @ \`${gitInfo.headSha}\`` : ""}`
      : "",
    recommendedAccountId
      ? `- **Recommended Replacement:** \`${recommendedAccountId}\` / \`${recommendedModelId}\``
      : "",
    touchedFiles.length > 0
      ? `\n## Touched Files\n${touchedFiles.map((f) => `- ${f}`).join("\n")}`
      : "",
    completedSteps.length > 0
      ? `\n## Recent Progress\n${completedSteps.map((s) => `- ${s}`).join("\n")}`
      : "",
    recentErrors.length > 0
      ? `\n## Blocking Errors / Stall Signals\n${recentErrors.map((e) => `- ${e}`).join("\n")}`
      : "",
    failedAttempts.length > 0
      ? `\n## Known Failed Attempts & Pitfalls (Do Not Repeat)\n${failedAttempts.map((f) => `- ${f}`).join("\n")}`
      : "",
    verifiedFacts.length > 0
      ? `\n## Shared Hive Context\n${verifiedFacts.map((v) => `- ${v}`).join("\n")}`
      : "",
    `\n## Immediate Next Step\n${nextStep}`,
  ].filter(Boolean);

  const rawPrompt = promptParts.join("\n");
  const { text: resumePrompt } = compactTextToCharBudget(
    rawPrompt,
    Math.floor(tokenBudget * 3.8),
    `handoff:${workspaceId}`,
  );

  const capsule: HandoffCapsule = {
    schemaVersion: 1,
    capsuleId: `cap_${randomBytes(6).toString("hex")}`,
    createdAt: new Date(nowMs).toISOString(),
    workspaceId,
    fromTool,
    sessionId: options.sessionId,
    stopReason,
    resetsAt: digest?.resetsAt,
    recommendedAccountId,
    recommendedModelId,
    goal,
    branch: gitInfo.branch,
    headSha: gitInfo.headSha,
    touchedFiles,
    recentErrors,
    completedSteps,
    verifiedFacts,
    failedAttempts,
    nextStep,
    hiveRecordIds,
    estimatedTokens: estimateContextTokens(resumePrompt),
    tokenBudget,
    resumePrompt,
  };

  if (options.recordOnBlackboard && options.hiveStore) {
    await options.hiveStore.post(
      {
        workspaceId,
        scope: "blackboard",
        kind: "handoff_note",
        title: `Handoff from ${fromTool} (${stopReason})`.slice(0, 120),
        summary: `${goal} — ${nextStep}`.slice(0, 1000),
        relatedFiles: touchedFiles,
        tags: ["handoff", fromTool, stopReason],
        trustTier: maxTrustTier,
        requireZeroDataRetention: effectiveRequireZdr,
        verificationStatus: "unverified",
        provenance: {
          origin: "radar",
          agentId: options.sessionId ?? fromTool,
          accountId: recommendedAccountId,
          modelId: recommendedModelId,
          commitSha: gitInfo.headSha,
        },
      },
      nowMs,
    );
  }

  return capsule;
}
