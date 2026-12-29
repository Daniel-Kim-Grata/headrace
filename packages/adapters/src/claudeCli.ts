import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type EffortLevel,
  type QuotaSnapshot,
  type QuotaWindow,
  type QuotaWindowKind,
  assertSafeConfigDir,
  parseLimitRetryAfterMs,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import {
  assertSafeModelId,
  buildScrubbedCliEnv,
  ensureIsolatedAccountHome,
  formatMessagesAsPrompt,
  isolatedXdgEnv,
  reapProcessGroup,
  spawnCliProcess,
  withEphemeralEmptyCwd,
} from "./cliShared.js";
import { parseCliQuotaPayload } from "./parsers.js";
import type {
  AdapterErrorSignal,
  AdapterExecutionResult,
  CompletionRequest,
  CompletionResponse,
  CompletionStreamCallbacks,
  ProviderAdapter,
  QuotaProbeResult,
} from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CLAUDE_JSONL_TAIL_BYTES = 512 * 1024; // 512 KiB
const MAX_CLAUDE_JSONL_DIRS = 300;
const MAX_CLAUDE_JSONL_FILES = 80;
const MAX_CLI_STREAM_BYTES = 4 * 1024 * 1024; // 4 MiB
const POST_EXIT_QUIET_MS = 500;
const POST_EXIT_MAX_WAIT_MS = 3_000;

export type ClaudeEffortLevel = "low" | "medium" | "high" | "max";

const EFFORT_RANK: Readonly<Record<EffortLevel, number>> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

const CLAUDE_CONTEXT_SUFFIX_REGEX = /\[(?:\d+(?:\.\d+)?[km])\]$/i;
const CLAUDE_EFFORT_SUFFIX_REGEX = /^(claude-[a-z0-9._-]+)-(low|medium|high|xhigh|max)$/i;

export interface ClaudeCliAdapterOptions {
  binary?: string;
  headraceHome?: string;
  timeoutMs?: number;
  streamIdleTimeoutMs?: number;
  maxStreamDurationMs?: number;
}

/**
 * Clamps a requested reasoning effort and/or account `effortCap` to the valid
 * Claude Code CLI `--effort` range (`low | medium | high | max`).
 * Returns `undefined` when no effort is requested/capped or when effort is `"none"`.
 */
export function clampClaudeEffort(
  requested?: EffortLevel,
  cap?: EffortLevel,
): ClaudeEffortLevel | undefined {
  if (requested === "none" || cap === "none") {
    return undefined;
  }
  const reqRank = requested && Object.hasOwn(EFFORT_RANK, requested) ? EFFORT_RANK[requested] : -1;
  const capRank = cap && Object.hasOwn(EFFORT_RANK, cap) ? EFFORT_RANK[cap] : -1;

  let targetRank: number;
  if (reqRank >= 1 && capRank >= 1) {
    targetRank = Math.min(reqRank, capRank);
  } else if (reqRank >= 1) {
    targetRank = reqRank;
  } else if (capRank >= 1) {
    targetRank = capRank;
  } else {
    return undefined;
  }

  if (targetRank <= 1) return "low";
  if (targetRank === 2) return "medium";
  if (targetRank === 3 || targetRank === 4) return "high";
  return "max";
}

/**
 * Normalizes Claude model identifiers for `claude -p --model` (stripping optional
 * `anthropic/` prefix, `[1m]`/`[200k]` context suffixes, and Antigravity 3p effort
 * suffixes like `claude-opus-5-5-high` -> `claude-opus-5-5` + embedded effort)
 * while strictly validating the resulting ID through `assertSafeModelId`.
 */
export function resolveClaudeCliModel(rawModel: string): {
  model: string;
  embeddedEffort?: EffortLevel;
} {
  let working = rawModel.trim();
  if (/^anthropic\//i.test(working)) {
    working = working.replace(/^anthropic\//i, "");
  }
  if (/^claude-/i.test(working) && CLAUDE_CONTEXT_SUFFIX_REGEX.test(working)) {
    working = working.replace(CLAUDE_CONTEXT_SUFFIX_REGEX, "");
  }
  let embeddedEffort: EffortLevel | undefined;
  const effortMatch = CLAUDE_EFFORT_SUFFIX_REGEX.exec(working);
  if (effortMatch?.[1] && effortMatch[2]) {
    working = effortMatch[1];
    embeddedEffort = effortMatch[2].toLowerCase() as EffortLevel;
  }
  const safeModel = assertSafeModelId(working);
  return {
    model: safeModel,
    ...(embeddedEffort ? { embeddedEffort } : {}),
  };
}

export interface ParsedClaudeStreamEvent {
  kind: "start" | "delta" | "assistant_snapshot" | "done" | "error" | "ignore";
  id?: string;
  model?: string;
  delta?: string;
  response?: string;
  promptTokens?: number;
  completionTokens?: number;
  stopReason?: string;
  stopSequence?: string;
  errorText?: string;
  errorCode?: string;
  httpStatus?: number;
  quota?: QuotaSnapshot;
}

function asObjectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractClaudeUsage(raw: unknown): { promptTokens: number; completionTokens: number } {
  const usage = asObjectRecord(raw);
  if (!usage) return { promptTokens: 0, completionTokens: 0 };
  const promptTokens =
    typeof usage.input_tokens === "number" &&
    Number.isFinite(usage.input_tokens) &&
    usage.input_tokens > 0
      ? Math.floor(usage.input_tokens)
      : 0;
  const completionTokens =
    typeof usage.output_tokens === "number" &&
    Number.isFinite(usage.output_tokens) &&
    usage.output_tokens > 0
      ? Math.floor(usage.output_tokens)
      : 0;
  return { promptTokens, completionTokens };
}

function extractClaudeQuotaFromObj(obj: Record<string, unknown>): QuotaSnapshot | undefined {
  if (
    obj.five_hour ||
    obj.seven_day ||
    obj.quotaLimits ||
    obj.rateLimitType ||
    obj.rate_limit_type
  ) {
    const snap = parseCliQuotaPayload("anthropic", obj);
    if (snap.windows.length > 0 || snap.limitReached) return snap;
  }
  return undefined;
}

function extractAssistantTextFromBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    const block = asObjectRecord(item);
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

/**
 * Parses a single NDJSON line emitted by
 * `claude -p --output-format stream-json --verbose --include-partial-messages`.
 * Handles wrapped `stream_event` Anthropic SSE frames, unwrapped Anthropic SSE frames,
 * `system` init, `assistant` snapshots, `result` summaries, and error events.
 */
export function parseClaudeStreamJsonLine(line: string): ParsedClaudeStreamEvent {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "ignore" };

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return { kind: "ignore" };
  }
  const obj = asObjectRecord(raw);
  if (!obj) return { kind: "ignore" };

  const type = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
  const quota = extractClaudeQuotaFromObj(obj);

  // Wrapped partial Anthropic SSE event: { type: "stream_event", event: { ... } }
  if (type === "stream_event") {
    const inner = asObjectRecord(obj.event);
    if (!inner) return { kind: "ignore" };
    const innerType = typeof inner.type === "string" ? inner.type.trim().toLowerCase() : "";

    if (innerType === "message_start") {
      const msg = asObjectRecord(inner.message);
      const usage = extractClaudeUsage(msg?.usage);
      return {
        kind: "start",
        ...(typeof msg?.id === "string" && msg.id ? { id: msg.id } : {}),
        ...(typeof msg?.model === "string" && msg.model ? { model: msg.model } : {}),
        ...(usage.promptTokens > 0 ? { promptTokens: usage.promptTokens } : {}),
        ...(usage.completionTokens > 0 ? { completionTokens: usage.completionTokens } : {}),
      };
    }

    if (innerType === "content_block_delta") {
      const delta = asObjectRecord(inner.delta);
      if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
        return { kind: "delta", delta: delta.text };
      }
      return { kind: "ignore" };
    }

    if (innerType === "message_delta") {
      const delta = asObjectRecord(inner.delta);
      const usage = extractClaudeUsage(inner.usage);
      return {
        kind: "ignore",
        ...(usage.promptTokens > 0 ? { promptTokens: usage.promptTokens } : {}),
        ...(usage.completionTokens > 0 ? { completionTokens: usage.completionTokens } : {}),
        ...(typeof delta?.stop_reason === "string" ? { stopReason: delta.stop_reason } : {}),
        ...(typeof delta?.stop_sequence === "string" && delta.stop_sequence
          ? { stopSequence: delta.stop_sequence }
          : {}),
      };
    }

    if (innerType === "error") {
      const errObj = asObjectRecord(inner.error) ?? inner;
      const errCode =
        typeof errObj.type === "string"
          ? errObj.type
          : typeof errObj.code === "string"
            ? errObj.code
            : undefined;
      const errMsg =
        typeof errObj.message === "string" && errObj.message.trim()
          ? errObj.message.trim()
          : "Claude CLI stream emitted an error event.";
      return {
        kind: "error",
        errorText: errMsg,
        ...(errCode ? { errorCode: errCode } : {}),
        ...(errCode === "overloaded_error"
          ? { httpStatus: 529 }
          : errCode === "rate_limit_error"
            ? { httpStatus: 429 }
            : errCode === "authentication_error"
              ? { httpStatus: 401 }
              : {}),
      };
    }

    return { kind: "ignore" };
  }

  // Unwrapped content_block_delta / message_start / message_delta (defensive compatibility)
  if (type === "content_block_delta") {
    const delta = asObjectRecord(obj.delta);
    if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
      return { kind: "delta", delta: delta.text };
    }
    return { kind: "ignore" };
  }

  if (type === "message_start" || type === "system") {
    const msg = asObjectRecord(obj.message);
    const id =
      (typeof msg?.id === "string" && msg.id) ||
      (typeof obj.session_id === "string" && obj.session_id) ||
      (typeof obj.id === "string" && obj.id) ||
      undefined;
    const model =
      (typeof msg?.model === "string" && msg.model) ||
      (typeof obj.model === "string" && obj.model) ||
      undefined;
    const usage = extractClaudeUsage(msg?.usage ?? obj.usage);
    return {
      kind: "start",
      ...(id ? { id } : {}),
      ...(model ? { model } : {}),
      ...(usage.promptTokens > 0 ? { promptTokens: usage.promptTokens } : {}),
      ...(usage.completionTokens > 0 ? { completionTokens: usage.completionTokens } : {}),
      ...(quota ? { quota } : {}),
    };
  }

  if (type === "assistant") {
    const msg = asObjectRecord(obj.message);
    const text = extractAssistantTextFromBlocks(msg?.content ?? obj.content);
    const usage = extractClaudeUsage(msg?.usage ?? obj.usage);
    const errText =
      typeof obj.error === "string" && obj.error.trim()
        ? obj.error.trim()
        : typeof asObjectRecord(obj.error)?.message === "string"
          ? (asObjectRecord(obj.error)?.message as string).trim()
          : undefined;
    if (errText) {
      return {
        kind: "error",
        errorText: errText,
        ...(quota ? { quota } : {}),
      };
    }
    return {
      kind: "assistant_snapshot",
      ...(typeof msg?.id === "string" && msg.id ? { id: msg.id } : {}),
      ...(typeof msg?.model === "string" && msg.model ? { model: msg.model } : {}),
      ...(text ? { response: text } : {}),
      ...(usage.promptTokens > 0 ? { promptTokens: usage.promptTokens } : {}),
      ...(usage.completionTokens > 0 ? { completionTokens: usage.completionTokens } : {}),
      ...(quota ? { quota } : {}),
    };
  }

  if (type === "result") {
    const subtype = typeof obj.subtype === "string" ? obj.subtype.trim().toLowerCase() : "";
    const isError =
      obj.is_error === true ||
      subtype === "error" ||
      subtype.startsWith("error_") ||
      Boolean(obj.error);
    const usage = extractClaudeUsage(obj.usage);
    const resultText = typeof obj.result === "string" ? obj.result : "";
    if (isError) {
      const errObj = asObjectRecord(obj.error);
      const errText =
        resultText.trim() ||
        (typeof errObj?.message === "string" && errObj.message.trim()) ||
        (typeof obj.error === "string" && obj.error.trim()) ||
        "Claude CLI reported an execution error.";
      const errCode =
        typeof errObj?.type === "string"
          ? errObj.type
          : typeof errObj?.code === "string"
            ? errObj.code
            : undefined;
      return {
        kind: "error",
        errorText: errText,
        ...(errCode ? { errorCode: errCode } : {}),
        ...(quota ? { quota } : {}),
      };
    }
    return {
      kind: "done",
      ...(typeof obj.session_id === "string" && obj.session_id ? { id: obj.session_id } : {}),
      ...(typeof obj.model === "string" && obj.model ? { model: obj.model } : {}),
      response: resultText,
      ...(usage.promptTokens > 0 ? { promptTokens: usage.promptTokens } : {}),
      ...(usage.completionTokens > 0 ? { completionTokens: usage.completionTokens } : {}),
      ...(quota ? { quota } : {}),
    };
  }

  if (type === "error" || obj.is_error === true) {
    const errObj = asObjectRecord(obj.error) ?? obj;
    const errCode =
      typeof errObj.type === "string"
        ? errObj.type
        : typeof errObj.code === "string"
          ? errObj.code
          : undefined;
    const errText =
      (typeof errObj.message === "string" && errObj.message.trim()) ||
      (typeof obj.result === "string" && obj.result.trim()) ||
      "Claude CLI reported an error.";
    return {
      kind: "error",
      errorText: errText,
      ...(errCode ? { errorCode: errCode } : {}),
      ...(quota ? { quota } : {}),
    };
  }

  return quota ? { kind: "ignore", quota } : { kind: "ignore" };
}

function sanitizeClaudeErrorText(raw: string): string {
  return scrubSensitiveTelemetryText(redactPotentialSecrets(raw)).slice(0, 400);
}

function inferClaudeWindowKindFromText(text: string): QuotaWindowKind | undefined {
  const lower = text.toLowerCase();
  if (/\b(?:weekly|7d|7-day|seven_day|seven-day)\b/.test(lower)) return "weekly";
  if (/\b(?:5h|5-hour|five_hour|five-hour|burst_5h|session limit)\b/.test(lower)) {
    return "burst_5h";
  }
  if (/\b(?:daily|24h)\b/.test(lower)) return "daily";
  if (/\b(?:monthly|30d)\b/.test(lower)) return "monthly";
  return undefined;
}

function buildClaudeErrorSignal(
  account: AccountRecord,
  safeModel: string,
  details: {
    message: string;
    code?: string;
    httpStatus?: number;
    quota?: QuotaSnapshot;
  },
  nowMs = Date.now(),
): AdapterErrorSignal {
  const cleanMessage = sanitizeClaudeErrorText(details.message) || "Claude CLI failed.";
  const combinedLower = `${details.code ?? ""} ${details.message}`.toLowerCase();

  let httpStatus = details.httpStatus;
  let code = details.code;

  const isAuthErr =
    httpStatus === 401 ||
    /\b(?:failed to authenticate|oauth session expired|token expired|invalid_grant|not logged in|signed out|please run \/login|authentication_error|authentication required|invalid authentication credentials|unauthorized|api error:\s*401|login expired)\b/i.test(
      combinedLower,
    );
  const isNotUsageLimitOutage = combinedLower.includes("not your usage limit");
  const isOverloaded =
    httpStatus === 529 ||
    httpStatus === 503 ||
    isNotUsageLimitOutage ||
    /\b(?:overloaded_error|overloaded|api error:\s*529|529|service unavailable|api error:\s*503)\b/i.test(
      combinedLower,
    );
  const isQuotaErr =
    !isNotUsageLimitOutage &&
    (httpStatus === 429 ||
      /\b(?:429|rate_limit_error|rate[ _]limit|usage limit|hit your (?:[\w'-]+ ){0,4}limit|limit reached|out of extra usage|quota exceeded|too many requests|credit balance)\b/i.test(
        combinedLower,
      ));
  const isInvalidReq =
    httpStatus === 400 ||
    /\b(?:invalid_request_error|context_length_exceeded|prompt is too long|input is too long|invalid[ _]effort|unknown option|empty prompt)\b/i.test(
      combinedLower,
    );
  const isModelUnsupported =
    !isInvalidReq &&
    (httpStatus === 404 ||
      /\b(?:model_not_found|unsupported model|unknown model|invalid model|does not have access to model|model .* not found)\b/i.test(
        combinedLower,
      ));

  if (httpStatus === undefined) {
    if (isAuthErr) {
      httpStatus = 401;
      code = code ?? "auth_expired";
    } else if (isOverloaded) {
      httpStatus = combinedLower.includes("503") ? 503 : 529;
      code = code ?? "overloaded_error";
    } else if (isQuotaErr) {
      httpStatus = 429;
      code = code ?? "rate_limit_exceeded";
    } else if (isInvalidReq) {
      httpStatus = 400;
      code = code ?? "invalid_request";
    } else if (isModelUnsupported) {
      httpStatus = 404;
      code = code ?? "model_not_found";
    }
  }

  let windowKind = isQuotaErr ? inferClaudeWindowKindFromText(combinedLower) : undefined;
  let resetsAt: string | undefined;
  if (details.quota?.windows.length) {
    const firstWin = details.quota.windows[0];
    if (firstWin) {
      windowKind = windowKind ?? firstWin.kind;
      const ms = Date.parse(firstWin.resetsAt);
      if (Number.isFinite(ms) && ms > nowMs) {
        resetsAt = new Date(ms).toISOString();
      }
    }
  }
  const retryAfterMs = isQuotaErr ? parseLimitRetryAfterMs(details.message, nowMs) : undefined;

  return {
    accountId: account.id,
    provider: account.provider,
    modelId: safeModel,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(code ? { code: sanitizeClaudeErrorText(code).slice(0, 128) } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowKind ? { windowKind } : {}),
    message: cleanMessage,
  };
}

function resolveSafeUsername(): string | undefined {
  if (process.env.USER?.trim()) return process.env.USER.trim();
  if (process.env.LOGNAME?.trim()) return process.env.LOGNAME.trim();
  try {
    const info = os.userInfo();
    return info.username || undefined;
  } catch {
    return undefined;
  }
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

  const errObj = asObjectRecord(parsed.error);
  const isError =
    parsed.is_error === true ||
    parsed.type === "error" ||
    parsed.subtype === "error" ||
    (typeof parsed.subtype === "string" && parsed.subtype.startsWith("error_")) ||
    Boolean(errObj);
  const resultText = typeof parsed.result === "string" ? parsed.result : "";
  const fallbackErrMsg =
    resultText.trim() ||
    (typeof errObj?.message === "string" && errObj.message.trim()) ||
    (typeof parsed.error === "string" && parsed.error.trim()) ||
    (typeof parsed.message === "string" && parsed.message.trim()) ||
    "Claude CLI reported an error.";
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
    errorText: isError ? fallbackErrMsg : undefined,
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
  private readonly streamIdleTimeoutMs: number;
  private readonly maxStreamDurationMs: number;

  constructor(options: ClaudeCliAdapterOptions = {}) {
    this.binary = options.binary ?? process.env.HEADRACE_CLAUDE_BIN ?? "claude";
    this.headraceHome = options.headraceHome;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? options.timeoutMs ?? 120_000;
    this.maxStreamDurationMs = options.maxStreamDurationMs ?? 30 * 60_000;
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
      const normalizedDir = path.resolve(claudeDir);
      const isDefaultHostProfile = normalizedDir === defaultHostClaudeDir;
      const extra: Record<string, string> = {};
      // Leave CLAUDE_CONFIG_DIR unset whenever targeting the default host ~/.claude profile so
      // Claude Code matches its un-hashed default macOS Keychain entry; set exact normalized
      // path (without trailing slash) for secondary host profiles such as ~/.claude-account2.
      if (!isDefaultHostProfile) {
        extra.CLAUDE_CONFIG_DIR = normalizedDir;
      }
      // Guarantee USER/LOGNAME are populated even inside LaunchAgent / minimal daemon envs so
      // macOS Keychain lookups (`security find-generic-password -a $USER`) resolve reliably.
      const username = resolveSafeUsername();
      if (username) {
        extra.USER = username;
        extra.LOGNAME = process.env.LOGNAME?.trim() || username;
      }
      return {
        configDir: normalizedDir,
        env: buildScrubbedCliEnv(extra),
      };
    }

    // Standard isolated-vault mode: strictly enforces vaultDir traversal & symlink guards.
    const configDir = ensureIsolatedAccountHome(account, "claude", this.headraceHome);
    const username = resolveSafeUsername();
    return {
      configDir,
      env: buildScrubbedCliEnv({
        ...isolatedXdgEnv(configDir),
        CLAUDE_CONFIG_DIR: configDir,
        ...(username
          ? {
              USER: username,
              LOGNAME: process.env.LOGNAME?.trim() || username,
            }
          : {}),
      }),
    };
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    let safeModel: string;
    let embeddedEffort: EffortLevel | undefined;
    try {
      const resolvedModel = resolveClaudeCliModel(request.model);
      safeModel = resolvedModel.model;
      embeddedEffort = resolvedModel.embeddedEffort;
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
    const effort = clampClaudeEffort(request.effort ?? embeddedEffort, account.effortCap);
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
      ...(effort ? ["--effort", effort] : []),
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
          error: buildClaudeErrorSignal(account, safeModel, {
            message: errMsg,
            quota: parsed.quota,
          }),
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
          message: sanitizeClaudeErrorText(
            `Failed to spawn Claude CLI '${this.binary}': ${err instanceof Error ? err.message : String(err)}`,
          ),
        },
      };
    }
  }

  /**
   * Streams incremental NDJSON partial text deltas from
   * `claude -p --output-format stream-json --verbose --include-partial-messages`.
   * Defers `callbacks.onStart` until the first text delta arrives so 429/401/529 failures
   * prior to first token fail over cleanly to secondary Claude Max or Antigravity 3p accounts.
   */
  async completeStream(
    account: AccountRecord,
    request: CompletionRequest,
    callbacks: CompletionStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    if (signal?.aborted) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          modelId: request.model,
          aborted: true,
          message: "Claude CLI stream aborted by caller before dispatch.",
        },
      };
    }

    let safeModel: string;
    let embeddedEffort: EffortLevel | undefined;
    try {
      const resolvedModel = resolveClaudeCliModel(request.model);
      safeModel = resolvedModel.model;
      embeddedEffort = resolvedModel.embeddedEffort;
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
    const effort = clampClaudeEffort(request.effort ?? embeddedEffort, account.effortCap);
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--no-session-persistence",
      "--tools",
      "",
      "--strict-mcp-config",
      "--model",
      safeModel,
      ...(effort ? ["--effort", effort] : []),
    ];

    return withEphemeralEmptyCwd(
      (emptyCwd) =>
        new Promise<AdapterExecutionResult>((resolve) => {
          const useProcessGroup = process.platform !== "win32";
          const child = spawn(this.binary, args, {
            cwd: emptyCwd,
            env: claudeEnv,
            detached: useProcessGroup,
            stdio: ["pipe", "pipe", "pipe"],
          });

          child.stdin.on("error", () => {});

          let responseId = `chatcmpl_claude_${randomUUID().slice(0, 10)}`;
          let responseModel = safeModel;
          let started = false;
          let accumulated = "";
          let snapshotFallbackText: string | undefined;
          let doneFallbackText: string | undefined;
          let promptTokens = 0;
          let completionTokens = 0;
          let stopSequence: string | undefined;
          let finishReason: "stop" | "length" = "stop";
          let updatedQuota: QuotaSnapshot | undefined;
          let streamErr: ParsedClaudeStreamEvent | undefined;
          let stdoutBytes = 0;
          let stdoutTruncated = false;
          const stdoutDecoder = new TextDecoder("utf8");
          let lineBuf = "";
          let stderrText = "";
          let timedOut = false;
          let timeoutReason = "";
          let aborted = false;
          let settled = false;
          let lastStdoutAt = Date.now();
          let exitedAt: number | null = null;
          let hardKillTimer: ReturnType<typeof setTimeout> | null = null;
          let closeGraceTimer: ReturnType<typeof setTimeout> | null = null;
          let idleTimer: ReturnType<typeof setTimeout> | null = null;
          let maxDurationTimer: ReturnType<typeof setTimeout> | null = null;

          const ensureStarted = () => {
            if (started) return;
            started = true;
            callbacks.onStart?.({ id: responseId, model: responseModel });
          };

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
                // Already exited.
              }
            }
          };

          const killSafely = () => {
            signalTree("SIGTERM");
            if (!hardKillTimer) {
              hardKillTimer = setTimeout(() => {
                signalTree("SIGKILL");
                destroyStreams();
              }, 1_500);
              hardKillTimer.unref();
            }
          };

          const clearAllTimers = () => {
            if (idleTimer) {
              clearTimeout(idleTimer);
              idleTimer = null;
            }
            if (maxDurationTimer) {
              clearTimeout(maxDurationTimer);
              maxDurationTimer = null;
            }
            if (hardKillTimer) {
              clearTimeout(hardKillTimer);
              hardKillTimer = null;
            }
            if (closeGraceTimer) {
              clearTimeout(closeGraceTimer);
              closeGraceTimer = null;
            }
            signal?.removeEventListener("abort", onAbort);
          };

          const resetIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              if (exitedAt !== null && !aborted) return;
              timedOut = true;
              timeoutReason = `Claude CLI stream went idle after ${this.streamIdleTimeoutMs}ms.`;
              killSafely();
            }, this.streamIdleTimeoutMs);
          };

          maxDurationTimer = setTimeout(() => {
            if (exitedAt !== null && !aborted) return;
            timedOut = true;
            timeoutReason = `Claude CLI stream exceeded duration cap (${this.maxStreamDurationMs}ms).`;
            killSafely();
          }, this.maxStreamDurationMs);
          resetIdleTimer();

          const onAbort = () => {
            aborted = true;
            killSafely();
          };
          signal?.addEventListener("abort", onAbort, { once: true });

          const processLine = (line: string) => {
            const ev = parseClaudeStreamJsonLine(line);
            if (ev.id) responseId = ev.id;
            if (ev.model) responseModel = ev.model;
            if (ev.promptTokens && ev.promptTokens > promptTokens) {
              promptTokens = ev.promptTokens;
            }
            if (ev.completionTokens && ev.completionTokens > completionTokens) {
              completionTokens = ev.completionTokens;
            }
            if (ev.stopReason === "max_tokens") {
              finishReason = "length";
            }
            if (ev.stopSequence) {
              stopSequence = ev.stopSequence;
            }
            if (ev.quota) {
              updatedQuota = ev.quota;
            }

            if (ev.kind === "delta" && ev.delta) {
              ensureStarted();
              accumulated += ev.delta;
              callbacks.onDelta(ev.delta);
            } else if (ev.kind === "assistant_snapshot" && ev.response) {
              snapshotFallbackText = ev.response;
            } else if (ev.kind === "done" && ev.response) {
              doneFallbackText = ev.response;
            } else if (ev.kind === "error") {
              streamErr = ev;
            }
          };

          const settle = (result: AdapterExecutionResult) => {
            if (settled) return;
            settled = true;
            clearAllTimers();
            const pgid = useProcessGroup ? child.pid : undefined;
            void reapProcessGroup(pgid).then(
              () => resolve(result),
              () => resolve(result),
            );
          };

          const finalizeWithExit = (code: number | null) => {
            if (settled) return;
            lineBuf += stdoutDecoder.decode();
            if (lineBuf.trim()) {
              processLine(lineBuf);
              lineBuf = "";
            }

            if (aborted) {
              settle({
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  modelId: safeModel,
                  aborted: true,
                  message: "Claude CLI stream aborted by caller.",
                },
              });
              return;
            }

            if (timedOut) {
              settle({
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  httpStatus: 504,
                  modelId: safeModel,
                  message:
                    timeoutReason || `Claude CLI stream timed out after ${this.timeoutMs}ms.`,
                },
              });
              return;
            }

            if (stdoutTruncated) {
              settle({
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  httpStatus: 502,
                  modelId: safeModel,
                  message: "Claude CLI stream output exceeded capture limit.",
                },
              });
              return;
            }

            if (streamErr || code !== 0) {
              const errMsg =
                streamErr?.errorText ??
                (stderrText.trim() || `Claude CLI exited with code ${code}`);
              settle({
                ok: false,
                error: buildClaudeErrorSignal(account, safeModel, {
                  message: errMsg,
                  code: streamErr?.errorCode,
                  httpStatus: streamErr?.httpStatus,
                  quota: streamErr?.quota ?? updatedQuota,
                }),
              });
              return;
            }

            const fallbackText = doneFallbackText ?? snapshotFallbackText;
            if (!accumulated && fallbackText) {
              ensureStarted();
              accumulated = fallbackText;
              callbacks.onDelta(fallbackText);
            }

            if (accumulated.trim() === "") {
              settle({
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  httpStatus: 502,
                  localCode: "empty_response",
                  modelId: safeModel,
                  message: "Claude CLI stream produced no assistant response.",
                },
              });
              return;
            }

            const finalPromptTokens = promptTokens || Math.ceil(prompt.length / 4);
            const finalCompletionTokens = completionTokens || Math.ceil(accumulated.length / 4);
            const response: CompletionResponse = {
              id: responseId,
              model: responseModel,
              content: accumulated,
              finishReason,
              ...(stopSequence ? { stopSequence } : {}),
              usage: {
                promptTokens: finalPromptTokens,
                completionTokens: finalCompletionTokens,
                totalTokens: finalPromptTokens + finalCompletionTokens,
              },
              ...(updatedQuota ? { updatedQuota } : {}),
            };
            callbacks.onDone?.(response);
            settle({ ok: true, response });
          };

          child.stdout.on("data", (chunk: Buffer) => {
            lastStdoutAt = Date.now();
            resetIdleTimer();
            if (stdoutBytes >= MAX_CLI_STREAM_BYTES) {
              stdoutTruncated = true;
              return;
            }
            const allowed = Math.min(chunk.length, MAX_CLI_STREAM_BYTES - stdoutBytes);
            stdoutBytes += allowed;
            if (allowed < chunk.length) {
              stdoutTruncated = true;
            }
            lineBuf += stdoutDecoder.decode(chunk.subarray(0, allowed), { stream: true });
            const lines = lineBuf.split("\n");
            lineBuf = lines.pop() ?? "";
            for (const l of lines) {
              processLine(l);
            }
          });

          child.stderr.on("data", (chunk: Buffer) => {
            const text = chunk.toString("utf8");
            if (stderrText.length < 16_384) {
              stderrText += text.slice(0, 16_384 - stderrText.length);
            }
          });

          child.once("error", (err) => {
            settle({
              ok: false,
              error: {
                accountId: account.id,
                provider: account.provider,
                modelId: safeModel,
                message: sanitizeClaudeErrorText(
                  `Failed to spawn Claude CLI '${this.binary}': ${err.message}`,
                ),
              },
            });
          });

          child.once("exit", (code) => {
            exitedAt = Date.now();
            if (timedOut || aborted) {
              closeGraceTimer = setTimeout(() => {
                signalTree("SIGKILL");
                destroyStreams();
                finalizeWithExit(code);
              }, 150);
              closeGraceTimer.unref();
              return;
            }
            const exitAt = exitedAt;
            const waitForQuiet = () => {
              if (settled) return;
              const now = Date.now();
              const quietFor = now - lastStdoutAt;
              if (quietFor >= POST_EXIT_QUIET_MS || now - exitAt >= POST_EXIT_MAX_WAIT_MS) {
                if (quietFor < POST_EXIT_QUIET_MS) {
                  stdoutTruncated = true;
                }
                destroyStreams();
                finalizeWithExit(code);
                return;
              }
              const untilQuiet = POST_EXIT_QUIET_MS - quietFor;
              const untilCap = POST_EXIT_MAX_WAIT_MS - (now - exitAt);
              closeGraceTimer = setTimeout(
                waitForQuiet,
                Math.max(1, Math.min(untilQuiet, untilCap)),
              );
            };
            closeGraceTimer = setTimeout(waitForQuiet, POST_EXIT_QUIET_MS);
          });

          child.once("close", (code) => {
            finalizeWithExit(code);
          });

          if (child.stdin.writable) {
            child.stdin.write(prompt, "utf8");
          }
          if (!child.stdin.destroyed) {
            child.stdin.end();
          }
        }),
    );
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
