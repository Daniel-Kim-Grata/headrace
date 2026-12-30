import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compactTextToCharBudget, estimateContextTokens } from "./contextCompiler.js";
import {
  HandoffSessionNotFoundError,
  type TranscriptDigest,
  buildHandoffCapsule,
  extractTranscriptDigest,
} from "./handoffCapsule.js";
import {
  type HiveMemoryStore,
  redactPotentialSecrets,
  resolveWorkspaceId,
  sanitizeRelativeRepoPath,
} from "./hiveMemory.js";
import type { HandoffCapsule } from "./hiveTypes.js";
import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import { normalizePlanGroup } from "./poolOps.js";
import { normalizePoolId, resolveModelQuotaPool } from "./quotaWindow.js";
import { type RouterOptions, resolvePlanLimitScopeKey, routeTask } from "./router.js";
import { scanStalledSessionsAsync } from "./sessionRadar.js";
import { assertNotSymlink } from "./store.js";
import type {
  AccountRecord,
  LocalTelemetrySnapshot,
  ModelFamily,
  ProviderKind,
  RoutingPreset,
  StalledSessionRecord,
  StalledStopReason,
  TaskClass,
  TrustTier,
} from "./types.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_MAX_AGE_MS = 7 * DAY_MS;
const MAX_ANTIGRAVITY_TAIL_BYTES = 256 * 1024; // 256 KiB bounded tail
const MAX_ANTIGRAVITY_CONVS = 150;
const DEFAULT_TOKEN_BUDGET = 2_000;
const MIN_TOKEN_BUDGET = 400;
const MAX_TOKEN_BUDGET = 6_000;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const OPAQUE_ID_REGEX = /\b(?:org|acct|account|user)_[A-Za-z0-9_-]{6,}\b/gi;
const UUID_REGEX = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const TEMP_OR_PRIVATE_PATH_REGEX = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>()[\]{}]+/g;
const FILE_EXT_ANCHOR_REGEX = /\.[a-zA-Z0-9]{1,10}(?::\d+(?:-\d+)?)?$/;

export type RecoverableSessionTool = "claude" | "codex" | "antigravity";

export const VALID_RECOVERABLE_SESSION_TOOLS: ReadonlySet<RecoverableSessionTool> = new Set([
  "claude",
  "codex",
  "antigravity",
]);

export interface RecoverableStalledSession {
  sessionId: string;
  tool: RecoverableSessionTool;
  provider: ProviderKind;
  stopReason: StalledStopReason;
  lastActivityAt: string;
  resetsAt?: string;
  detail: string;
  workspaceId: string;
  workspaceDisplayPath?: string;
  cwd?: string;
  sourceAccountId?: string;
  sourceAccountLabel?: string;
  sourcePlanGroup?: string;
  recommendedAccountId?: string;
  recommendedAccountLabel?: string;
  recommendedProvider?: ProviderKind;
  recommendedModelId?: string;
  recommendedPoolId?: string;
  recommendedPlanGroup?: string;
  failoverReason?: string;
  handoffCommand?: string;
}

export interface SessionHandoffPlan {
  schemaVersion: 1;
  planId: string;
  createdAt: string;
  session: RecoverableStalledSession;
  capsule: HandoffCapsule;
  routing: {
    preset: RoutingPreset;
    taskClass: TaskClass;
    selectedAccountId?: string;
    selectedAccountLabel?: string;
    selectedProvider?: ProviderKind;
    selectedModelId?: string;
    selectedPoolId?: string;
    selectedPlanGroup?: string;
    excludedAccountIds: string[];
    excludedPlanGroup?: string;
    explanation: string;
    alternates: Array<{
      accountId: string;
      accountLabel: string;
      provider: ProviderKind;
      modelId: string;
      poolId?: string;
      score: number;
    }>;
  };
  continuation: {
    prompt: string;
    cliRunCommand: string;
    copyPasteCommand: string;
    wrapCommand?: string;
  };
}

export interface SessionHandoffExecutionResult {
  ok: boolean;
  executedAt: string;
  accountId?: string;
  accountLabel?: string;
  provider?: ProviderKind;
  modelId?: string;
  poolId?: string;
  attempts: number;
  durationMs: number;
  content?: string;
  error?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    avoidedPaygUsd: number;
    rescuedSpillover: boolean;
  };
}

export interface DiscoverStalledSessionsOptions {
  pool: AccountRecord[];
  telemetry?: LocalTelemetrySnapshot;
  homeDir?: string;
  scanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  antigravityBrainRoots?: string[];
  windowHours?: number;
  preset?: RoutingPreset;
  routerOptions?: RouterOptions;
  nowMs?: number;
}

export interface PlanSessionHandoffOptions extends DiscoverStalledSessionsOptions {
  sessionId?: string;
  tool?: RecoverableSessionTool;
  goalOverride?: string;
  taskClass?: TaskClass;
  preferredAccountId?: string;
  preferredModel?: string;
  excludeAccountIds?: string[];
  excludeFamilies?: ModelFamily[];
  tokenBudget?: number;
  maxTrustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  hiveStore?: HiveMemoryStore;
  recordOnBlackboard?: boolean;
  allowLocalCwd?: boolean;
}

interface ScannedAntigravityCandidate {
  convId: string;
  filePath: string;
  mtimeMs: number;
}

interface AntigravityTranscriptDigest extends TranscriptDigest {
  lastEventMs?: number;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shellSafeSingleQuote(value: string): string {
  const clean = value.replace(/[\r\n\0]+/g, " ").slice(0, 160);
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

function sanitizeSafeSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 180 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed.includes("..")
  ) {
    throw new HandoffSessionNotFoundError(raw);
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new HandoffSessionNotFoundError(raw);
    }
  }
  return trimmed;
}

function toolToProvider(tool: RecoverableSessionTool): ProviderKind {
  if (tool === "claude") return "anthropic";
  if (tool === "codex") return "openai";
  return "antigravity";
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) return undefined;
    if (/^\d{9,13}$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num < 1_000_000_000_000 ? num * 1000 : num;
      }
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

function parseSafeIsoTimestamp(raw: unknown): string | undefined {
  const ms = parseTimestampMs(raw);
  return ms !== undefined ? new Date(ms).toISOString() : undefined;
}

function isPathWithinRoot(targetReal: string, rootReal: string | null): boolean {
  if (!rootReal) return false;
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function isNonSymlinkDirAsync(dirPath: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

async function safeRealpathAsync(targetPath: string): Promise<string | null> {
  try {
    return await fsp.realpath(targetPath);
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

async function readBoundedTailSafeAsync(
  filePath: string,
  maxBytes = MAX_ANTIGRAVITY_TAIL_BYTES,
): Promise<{ text: string; size: number; mtimeMs: number } | null> {
  try {
    assertNotSymlink(filePath);
  } catch {
    return null;
  }
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    if (stat.size === 0) return { text: "", size: 0, mtimeMs: stat.mtimeMs };
    const bytesToRead = Math.min(stat.size, maxBytes);
    const offset = stat.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const { bytesRead } = await handle.read(
        buf,
        totalRead,
        bytesToRead - totalRead,
        offset + totalRead,
      );
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    let text = buf.subarray(0, totalRead).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return { text, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx] as T, idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/**
 * Rewrites absolute host/home/temp paths and scrubs secrets, emails, opaque IDs, and UUIDs
 * from single-line strings safe for HTTP/MCP/CLI emission.
 */
function sanitizeSingleLineHandoffText(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || !raw) return "";
  const withPaths = redactLocalPathsInTelemetryText(raw, homeDir).replace(
    TEMP_OR_PRIVATE_PATH_REGEX,
    "<redacted-path>",
  );
  return scrubSensitiveTelemetryText(withPaths);
}

/**
 * Same host-path, secret, email, opaque-ID, and UUID scrubbing as `sanitizeSingleLineHandoffText`,
 * while preserving line breaks for multi-line `resumePrompt` / `continuation.prompt`.
 */
function sanitizeMultilineHandoffText(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || !raw) return "";
  const resolvedHome = path.resolve(homeDir);
  const processHome = path.resolve(os.homedir());

  const scrubLine = (line: string): string => {
    let out = line;
    for (const h of [resolvedHome, homeDir, processHome]) {
      if (h && h !== "/" && h.length > 1) {
        out = out.replace(new RegExp(escapeRegex(h), "g"), "~");
      }
    }
    out = out
      .replace(/(?:\/private)?(?:\/Users|\/home)\/[^/\s"'`<>|;:,)]+/g, "~")
      .replace(/[A-Za-z]:\\Users\\[^\\\s"'`<>|;:,)]+/g, "~")
      .replace(TEMP_OR_PRIVATE_PATH_REGEX, "<redacted-path>");
    out = redactPotentialSecrets(out)
      .replace(EMAIL_REGEX, "[redacted-email]")
      .replace(OPAQUE_ID_REGEX, "[redacted-id]")
      .replace(UUID_REGEX, "[redacted-uuid]");
    return out;
  };

  return raw.replace(/\r\n?/g, "\n").split("\n").map(scrubLine).join("\n").trim();
}

function formatWorkspaceDisplayPath(
  rawCwd: string | undefined,
  homeDir: string,
): string | undefined {
  if (!rawCwd || !rawCwd.trim()) return undefined;
  const scrubbed = sanitizeSingleLineHandoffText(rawCwd.trim(), homeDir);
  return scrubbed || undefined;
}

function stripDirPrefix(candidate: string, cwd?: string): string {
  if (!cwd) return candidate;
  const prefix = `${cwd.replace(/\/+$/, "")}/`;
  return candidate.startsWith(prefix) ? candidate.slice(prefix.length) : candidate;
}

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
    const rel = stripDirPrefix(trimmedPunct, cwd);
    if (!FILE_EXT_ANCHOR_REGEX.test(rel)) continue;
    const clean = sanitizeRelativeRepoPath(rel);
    if (clean && !clean.startsWith("http") && !clean.includes("node_modules/")) {
      out.add(clean);
      if (out.size >= 24) return;
    }
  }
}

function extractTextField(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === "string") parts.push(obj.text);
        else if (typeof obj.content === "string") parts.push(obj.content);
      }
    }
    return parts.join("\n");
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.content === "string") return obj.content;
    if (typeof obj.message === "string") return obj.message;
  }
  return "";
}

function extractAntigravityErrorSignals(parsed: Record<string, unknown>): {
  eventType: string;
  statusCode?: number;
  errorText: string;
  isNormalPlannerResponse: boolean;
} {
  const rawType = typeof parsed.type === "string" ? parsed.type : "";
  const eventType = rawType.toLowerCase();
  const stopReasonField =
    typeof parsed.stop_reason === "string"
      ? parsed.stop_reason.toLowerCase()
      : typeof parsed.stopReason === "string"
        ? parsed.stopReason.toLowerCase()
        : typeof parsed.finish_reason === "string"
          ? parsed.finish_reason.toLowerCase()
          : typeof parsed.finishReason === "string"
            ? parsed.finishReason.toLowerCase()
            : "";

  const errObj =
    parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? (parsed.error as Record<string, unknown>)
      : undefined;

  const statusCode =
    typeof parsed.status === "number"
      ? parsed.status
      : typeof parsed.statusCode === "number"
        ? parsed.statusCode
        : typeof parsed.httpStatus === "number"
          ? parsed.httpStatus
          : typeof parsed.code === "number"
            ? parsed.code
            : typeof errObj?.status === "number"
              ? errObj.status
              : typeof errObj?.statusCode === "number"
                ? errObj.statusCode
                : typeof errObj?.code === "number"
                  ? errObj.code
                  : undefined;

  const parts: string[] = [];
  if (eventType) parts.push(eventType);
  if (stopReasonField) parts.push(stopReasonField);
  if (typeof parsed.code === "string") parts.push(parsed.code);
  if (typeof parsed.status === "string") parts.push(parsed.status);
  if (typeof parsed.error === "string") {
    parts.push(parsed.error);
  } else if (errObj) {
    if (typeof errObj.type === "string") parts.push(errObj.type);
    if (typeof errObj.code === "string") parts.push(errObj.code);
    if (typeof errObj.status === "string") parts.push(errObj.status);
    if (typeof errObj.message === "string") parts.push(errObj.message);
  }

  const looksLikeErrorEvent =
    parsed.is_error === true ||
    parsed.isError === true ||
    Boolean(parsed.error) ||
    statusCode === 429 ||
    statusCode === 401 ||
    eventType.includes("error") ||
    eventType.includes("rate_limit") ||
    eventType.includes("quota") ||
    eventType.includes("failed") ||
    eventType.includes("auth") ||
    eventType.includes("approval") ||
    eventType.includes("needs_human");

  if (looksLikeErrorEvent) {
    if (typeof parsed.message === "string") parts.push(parsed.message);
    if (typeof parsed.detail === "string") parts.push(parsed.detail);
    if (typeof parsed.reason === "string") parts.push(parsed.reason);
    if (typeof parsed.result === "string") parts.push(parsed.result);
  }

  const errorText = parts.join(" ").toLowerCase();

  const hasStallIndicator =
    statusCode === 429 ||
    statusCode === 401 ||
    Boolean(parsed.error) ||
    parsed.is_error === true ||
    parsed.isError === true ||
    errorText.includes("resource_exhausted") ||
    errorText.includes("rate_limit") ||
    errorText.includes("rate limit") ||
    errorText.includes("weekly limit") ||
    errorText.includes("seven_day") ||
    errorText.includes("usage_limit") ||
    errorText.includes("quota exceeded") ||
    errorText.includes("too many requests") ||
    errorText.includes("auth_expired") ||
    errorText.includes("unauthenticated") ||
    errorText.includes("invalid_grant") ||
    errorText.includes("unauthorized") ||
    errorText.includes("needs_human") ||
    errorText.includes("approval_required");

  const isNormalPlannerResponse = rawType === "PLANNER_RESPONSE" && !hasStallIndicator;

  return {
    eventType,
    statusCode,
    errorText,
    isNormalPlannerResponse,
  };
}

function classifyAndDigestAntigravityTail(
  sessionId: string,
  tailText: string,
  mtimeMs: number,
  homeDir: string,
): AntigravityTranscriptDigest {
  const lines = tailText.split("\n").filter((l) => l.trim().length > 0);
  const recentLines = lines.slice(-120);

  let cwd: string | undefined;
  let goal = "";
  let stopReason: StalledStopReason = "normal";
  let stopDetail = "Session ended normally.";
  let resetsAt: string | undefined;
  let lastEventMs: number | undefined;
  const touchedFiles = new Set<string>();
  const completedSteps: string[] = [];
  const recentErrors: string[] = [];

  for (const rawLine of recentLines) {
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(rawLine);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      parsed = obj as Record<string, unknown>;
    } catch {
      continue;
    }

    const tsMs = parseTimestampMs(
      parsed.created_at ?? parsed.createdAt ?? parsed.timestamp ?? parsed.updatedAt,
    );
    if (tsMs !== undefined && (lastEventMs === undefined || tsMs > lastEventMs)) {
      lastEventMs = tsMs;
    }

    const candidateCwd =
      (typeof parsed.cwd === "string" && parsed.cwd.trim()) ||
      (typeof parsed.workspacePath === "string" && parsed.workspacePath.trim()) ||
      (parsed.metadata &&
      typeof parsed.metadata === "object" &&
      typeof (parsed.metadata as { cwd?: unknown }).cwd === "string"
        ? (parsed.metadata as { cwd: string }).cwd.trim()
        : undefined);
    if (candidateCwd) {
      cwd = candidateCwd;
    }

    // Collect relative file hints from tool args or message payloads.
    const argsObj =
      parsed.args && typeof parsed.args === "object" && !Array.isArray(parsed.args)
        ? (parsed.args as Record<string, unknown>)
        : parsed.input && typeof parsed.input === "object" && !Array.isArray(parsed.input)
          ? (parsed.input as Record<string, unknown>)
          : undefined;
    if (argsObj) {
      for (const key of ["path", "file_path", "filePath", "Path", "TargetFile"]) {
        const rawPath = argsObj[key];
        if (typeof rawPath === "string") {
          const clean = sanitizeRelativeRepoPath(stripDirPrefix(rawPath, cwd));
          if (clean) touchedFiles.add(clean);
        }
      }
    }

    const rawType = typeof parsed.type === "string" ? parsed.type : "";
    const role = typeof parsed.role === "string" ? parsed.role.toLowerCase() : "";
    const contentText = extractTextField(
      parsed.content ?? parsed.text ?? parsed.prompt ?? parsed.response ?? parsed.message,
    );
    const boundedContent = contentText.length > 8_192 ? contentText.slice(0, 8_192) : contentText;
    if (boundedContent) {
      extractRelativeFilesFromText(boundedContent, touchedFiles, cwd);
    }

    if (
      (role === "user" ||
        rawType === "USER_INPUT" ||
        rawType === "USER_MESSAGE" ||
        rawType === "user") &&
      boundedContent.trim().length >= 6
    ) {
      const firstLine = boundedContent.trim().split("\n")[0]?.slice(0, 320) ?? "";
      const cleaned = sanitizeSingleLineHandoffText(firstLine, homeDir).slice(0, 260);
      if (cleaned) goal = cleaned;
    }

    const { statusCode, errorText, isNormalPlannerResponse } =
      extractAntigravityErrorSignals(parsed);

    if (
      errorText.includes("weekly limit") ||
      errorText.includes("weekly_limit") ||
      errorText.includes("weekly quota") ||
      errorText.includes("seven_day") ||
      errorText.includes("spend_limit") ||
      errorText.includes("usage_limit_reached")
    ) {
      stopReason = "rate_limit_weekly";
      stopDetail = "Stopped on weekly/plan usage limit.";
    } else if (
      statusCode === 429 ||
      errorText.includes("resource_exhausted") ||
      errorText.includes("rate_limit") ||
      errorText.includes("rate limit") ||
      errorText.includes("quota exceeded") ||
      errorText.includes("usage limit") ||
      errorText.includes("hit your limit") ||
      errorText.includes("too many requests") ||
      /\b(?:http|status|code|error)\s*[:=]?\s*429\b/.test(errorText)
    ) {
      stopReason = "rate_limit_burst";
      stopDetail = "Stopped on rolling burst / RESOURCE_EXHAUSTED rate limit.";
    } else if (
      statusCode === 401 ||
      errorText.includes("unauthenticated") ||
      errorText.includes("auth_expired") ||
      errorText.includes("invalid_grant") ||
      errorText.includes("authentication_error") ||
      errorText.includes("please log in") ||
      errorText.includes("session expired") ||
      errorText.includes("unauthorized") ||
      errorText.includes("not signed in")
    ) {
      stopReason = "auth_expired";
      stopDetail = "Stopped on expired authentication / sign-in required.";
    } else if (
      errorText.includes("needs_human") ||
      errorText.includes("approval_required") ||
      errorText.includes("waiting for approval")
    ) {
      stopReason = "needs_human";
      stopDetail = "Paused awaiting human approval or input.";
    } else if (isNormalPlannerResponse) {
      // Subsequent normal PLANNER_RESPONSE clears any prior transient stall!
      stopReason = "normal";
      stopDetail = "Session ended normally.";
      resetsAt = undefined;
    }

    if (isNormalPlannerResponse && boundedContent.trim().length >= 10) {
      const step = sanitizeSingleLineHandoffText(boundedContent.slice(0, 300), homeDir).slice(
        0,
        220,
      );
      if (step && completedSteps[completedSteps.length - 1] !== step) {
        completedSteps.push(step);
      }
    }

    if (
      parsed.is_error === true ||
      parsed.isError === true ||
      Boolean(parsed.error) ||
      statusCode === 429 ||
      statusCode === 401
    ) {
      const errObj =
        parsed.error && typeof parsed.error === "object"
          ? (parsed.error as Record<string, unknown>)
          : undefined;
      const errRaw =
        typeof parsed.error === "string"
          ? parsed.error
          : typeof errObj?.message === "string"
            ? errObj.message
            : typeof parsed.message === "string"
              ? parsed.message
              : stopDetail;
      const cleanErr = sanitizeSingleLineHandoffText(errRaw.slice(0, 512), homeDir).slice(0, 220);
      if (cleanErr && !recentErrors.includes(cleanErr)) {
        recentErrors.push(cleanErr);
      }
    }

    const errObj =
      parsed.error && typeof parsed.error === "object"
        ? (parsed.error as Record<string, unknown>)
        : undefined;
    const resetCandidate = parseSafeIsoTimestamp(
      parsed.resetsAt ??
        parsed.resets_at ??
        parsed.resetTime ??
        parsed.reset_time ??
        errObj?.resetsAt ??
        errObj?.resets_at,
    );
    if (resetCandidate && stopReason !== "normal") {
      resetsAt = resetCandidate;
    }
  }

  return {
    cwd,
    goal: goal || `Resume antigravity session ${sessionId}`,
    touchedFiles: [...touchedFiles].sort().slice(0, 20),
    recentErrors: recentErrors.slice(-6),
    completedSteps: completedSteps.slice(-6),
    stopReason,
    resetsAt,
    stopDetail,
    lastEventMs,
  };
}

async function resolveAntigravityBrainRoots(
  homeDir: string,
  explicitBrainRoots?: string[],
): Promise<Array<{ brainRoot: string; allowedRealRoot: string }>> {
  const results: Array<{ brainRoot: string; allowedRealRoot: string }> = [];

  if (explicitBrainRoots !== undefined) {
    for (const root of explicitBrainRoots) {
      if (!(await isNonSymlinkDirAsync(root))) continue;
      const realRoot = await safeRealpathAsync(root);
      if (!realRoot) continue;
      results.push({ brainRoot: root, allowedRealRoot: realRoot });
    }
    return results;
  }

  const realHome = await safeRealpathAsync(homeDir);
  if (!realHome) return results;

  const geminiDir = path.join(homeDir, ".gemini");
  if (!(await isNonSymlinkDirAsync(geminiDir))) return results;
  const realGemini = await safeRealpathAsync(geminiDir);
  if (!realGemini || !isPathWithinRoot(realGemini, realHome)) return results;

  const specs = [
    {
      parent: path.join(geminiDir, "antigravity"),
      brainRoot: path.join(geminiDir, "antigravity", "brain"),
    },
    {
      parent: path.join(geminiDir, "antigravity-cli"),
      brainRoot: path.join(geminiDir, "antigravity-cli", "brain"),
    },
  ];

  for (const { parent, brainRoot } of specs) {
    if (!(await isNonSymlinkDirAsync(parent))) continue;
    if (!(await isNonSymlinkDirAsync(brainRoot))) continue;
    const realBrain = await safeRealpathAsync(brainRoot);
    if (!realBrain || !isPathWithinRoot(realBrain, realHome)) continue;
    results.push({ brainRoot, allowedRealRoot: realBrain });
  }

  return results;
}

async function collectAntigravityTranscriptCandidates(options: {
  homeDir: string;
  brainRoots?: string[];
  maxAgeMs: number;
  nowMs: number;
}): Promise<ScannedAntigravityCandidate[]> {
  const roots = await resolveAntigravityBrainRoots(options.homeDir, options.brainRoots);
  const seenConvIds = new Set<string>();
  const seenRealPaths = new Set<string>();
  const candidates: ScannedAntigravityCandidate[] = [];

  for (const { brainRoot, allowedRealRoot } of roots) {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(brainRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    const dirEntries = entries.filter((e) => !e.isSymbolicLink() && e.isDirectory());
    const probed = await mapWithConcurrency(dirEntries, 24, async (entry) => {
      const convId = entry.name;
      const convDir = path.join(brainRoot, convId);
      if (!(await isNonSymlinkDirAsync(convDir))) return null;
      const sysGenDir = path.join(convDir, ".system_generated");
      const logsDir = path.join(sysGenDir, "logs");

      let fstat: fs.Stats | null = null;
      let chosenPath: string | null = null;

      if ((await isNonSymlinkDirAsync(sysGenDir)) && (await isNonSymlinkDirAsync(logsDir))) {
        const sysTranscriptPath = path.join(logsDir, "transcript.jsonl");
        fstat = await statRegularFileNoFollowAsync(sysTranscriptPath);
        if (fstat) chosenPath = sysTranscriptPath;
      }

      if (!fstat) {
        const directPath = path.join(convDir, "transcript.jsonl");
        fstat = await statRegularFileNoFollowAsync(directPath);
        if (fstat) chosenPath = directPath;
      }

      if (!fstat || !chosenPath) return null;
      if (options.nowMs - fstat.mtimeMs > options.maxAgeMs) return null;

      const realPath = await safeRealpathAsync(chosenPath);
      if (!realPath || !isPathWithinRoot(realPath, allowedRealRoot)) return null;
      return { convId, filePath: chosenPath, mtimeMs: fstat.mtimeMs, realPath };
    });

    for (const item of probed) {
      if (!item) continue;
      if (seenConvIds.has(item.convId) || seenRealPaths.has(item.realPath)) continue;
      seenConvIds.add(item.convId);
      seenRealPaths.add(item.realPath);
      candidates.push({
        convId: item.convId,
        filePath: item.filePath,
        mtimeMs: item.mtimeMs,
      });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.convId.localeCompare(b.convId));
  return candidates.slice(0, MAX_ANTIGRAVITY_CONVS);
}

/**
 * Safely scans Antigravity Brain conversation transcripts (`~/.gemini/antigravity/brain/<convId>`
 * and `~/.gemini/antigravity-cli/brain/<convId>`) with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`,
 * `isPathWithinRoot`, max 256 KiB tail, and max 150 conversations. Clears earlier stalls whenever
 * a subsequent normal `PLANNER_RESPONSE` followed.
 */
export async function scanAntigravityStalledSessions(options?: {
  homeDir?: string;
  brainRoots?: string[];
  maxAgeMs?: number;
  nowMs?: number;
}): Promise<RecoverableStalledSession[]> {
  const homeDir = options?.homeDir ?? os.homedir();
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;

  const candidates = await collectAntigravityTranscriptCandidates({
    homeDir,
    brainRoots: options?.brainRoots,
    maxAgeMs,
    nowMs,
  });

  const tails = await mapWithConcurrency(candidates, 12, (cand) =>
    readBoundedTailSafeAsync(cand.filePath, MAX_ANTIGRAVITY_TAIL_BYTES),
  );

  const stalled: RecoverableStalledSession[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    const tail = tails[i];
    if (!cand || !tail) continue;
    const digest = classifyAndDigestAntigravityTail(cand.convId, tail.text, cand.mtimeMs, homeDir);
    if (digest.stopReason === "normal") continue;

    const activityMs = digest.lastEventMs ?? cand.mtimeMs;
    const workspaceId = digest.cwd ? resolveWorkspaceId(digest.cwd) : "default-workspace";
    const workspaceDisplayPath = formatWorkspaceDisplayPath(digest.cwd, homeDir);

    stalled.push({
      sessionId: cand.convId,
      tool: "antigravity",
      provider: "antigravity",
      stopReason: digest.stopReason,
      lastActivityAt: new Date(activityMs).toISOString(),
      ...(digest.resetsAt ? { resetsAt: digest.resetsAt } : {}),
      detail: sanitizeSingleLineHandoffText(digest.stopDetail, homeDir),
      workspaceId,
      ...(workspaceDisplayPath ? { workspaceDisplayPath } : {}),
      ...(digest.cwd ? { cwd: digest.cwd } : {}),
    });
  }

  stalled.sort(
    (a, b) =>
      Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt) ||
      a.sessionId.localeCompare(b.sessionId),
  );
  return stalled;
}

/**
 * Computes failover exclusion account IDs for a stalled source account:
 * - Always excludes `sourceAccount.id` plus any caller-supplied `extraExcludeIds`.
 * - When `sourceAccount` has a normalized `planGroup`, excludes EVERY sibling account sharing the
 *   same provider + normalized `planGroup`, while keeping independent `planGroup`s (e.g.
 *   `Claude Max #2` vs `Claude Max #1`) and cross-provider pools (`Antigravity 3p`, `Codex`,
 *   `Gemini`, non-empty `Ollama`) eligible!
 * - When `sourceAccount` is ungrouped (`planGroup` unset) and stalled on `rate_limit_burst` or
 *   `rate_limit_weekly`, excludes sibling ungrouped subscription accounts sharing the same
 *   `resolvePlanLimitScopeKey(sourceAccount)` while leaving explicitly grouped subscriptions and
 *   cross-provider pools eligible.
 */
export function computePlanGroupFailoverExclusions(
  sourceAccount: AccountRecord | undefined,
  pool: readonly AccountRecord[],
  stopReason: StalledStopReason,
  extraExcludeIds?: readonly string[],
): { excludeAccountIds: string[]; excludedPlanGroup?: string } {
  const excluded = new Set<string>();
  if (extraExcludeIds) {
    for (const rawId of extraExcludeIds) {
      if (typeof rawId === "string" && rawId.trim()) {
        excluded.add(rawId.trim());
      }
    }
  }

  if (!sourceAccount) {
    return { excludeAccountIds: [...excluded].sort() };
  }

  excluded.add(sourceAccount.id);
  const sourcePlanGroup = normalizePlanGroup(sourceAccount.planGroup);

  if (sourcePlanGroup) {
    const sourceGroupLower = sourcePlanGroup.toLowerCase();
    for (const acc of pool) {
      if (acc.provider !== sourceAccount.provider) continue;
      const accGroup = normalizePlanGroup(acc.planGroup);
      if (accGroup && accGroup.toLowerCase() === sourceGroupLower) {
        excluded.add(acc.id);
      }
    }
    return {
      excludeAccountIds: [...excluded].sort(),
      excludedPlanGroup: sourcePlanGroup,
    };
  }

  const isRateLimit = stopReason === "rate_limit_burst" || stopReason === "rate_limit_weekly";
  if (
    isRateLimit &&
    sourceAccount.billingKind === "subscription" &&
    sourceAccount.provider !== "custom"
  ) {
    const sourceScope = resolvePlanLimitScopeKey(sourceAccount);
    for (const acc of pool) {
      if (acc.billingKind !== "subscription") continue;
      if (resolvePlanLimitScopeKey(acc) === sourceScope) {
        excluded.add(acc.id);
      }
    }
  }

  return { excludeAccountIds: [...excluded].sort() };
}

function normalizeDirComparable(rawDir: string | undefined): string | null {
  if (!rawDir || !rawDir.trim()) return null;
  const resolved = path.resolve(rawDir.trim());
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function matchSourceAccountForSession(
  tool: RecoverableSessionTool,
  stopReason: StalledStopReason,
  pool: readonly AccountRecord[],
  homeDir: string,
  sourceConfigDir?: string,
): AccountRecord | undefined {
  const targetProvider = toolToProvider(tool);
  const candidates = pool.filter((a) => a.provider === targetProvider);
  if (candidates.length === 0) return undefined;

  const normSourceDir = normalizeDirComparable(sourceConfigDir);
  if (normSourceDir) {
    const exactConfig = candidates.find(
      (a) => normalizeDirComparable(a.configDir) === normSourceDir,
    );
    if (exactConfig) return exactConfig;

    const defaultDir =
      tool === "claude"
        ? normalizeDirComparable(path.join(homeDir, ".claude"))
        : tool === "codex"
          ? normalizeDirComparable(path.join(homeDir, ".codex"))
          : null;
    if (defaultDir && normSourceDir === defaultDir) {
      const hostMatch = candidates.find((a) => a.useHostHome === true && !a.configDir);
      if (hostMatch) return hostMatch;
    }
  }

  // Prefer an account already marked throttled/expired matching the stall signal.
  const matchingHealth = candidates.find((a) => {
    if (stopReason === "auth_expired") return a.health === "auth_expired";
    if (stopReason === "rate_limit_weekly") return a.health === "throttled_weekly";
    if (stopReason === "rate_limit_burst") {
      return a.health === "throttled_burst" || a.health === "throttled_weekly";
    }
    return false;
  });
  if (matchingHealth) return matchingHealth;

  const expectedAdapter =
    tool === "claude" ? "claude_cli" : tool === "codex" ? "codex_cli" : "agy_cli";
  const hostCli = candidates.find(
    (a) => a.adapterKind === expectedAdapter && (a.useHostHome === true || !a.configDir),
  );
  if (hostCli) return hostCli;

  const subAccount = candidates.find((a) => a.billingKind === "subscription");
  return subAccount ?? candidates[0];
}

function buildDefaultRadarRoots(
  pool: readonly AccountRecord[],
  homeDir: string,
  telemetry?: LocalTelemetrySnapshot,
): Array<{ tool: "claude" | "codex"; dir: string; configDir: string }> {
  const roots: Array<{ tool: "claude" | "codex"; dir: string; configDir: string }> = [];
  const seen = new Set<string>();

  const pushRoot = (tool: "claude" | "codex", dir: string, configDir: string): void => {
    const key = `${tool}:${normalizeDirComparable(dir) ?? path.resolve(dir)}`;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ tool, dir, configDir });
  };

  if (telemetry) {
    for (const p of telemetry.providers) {
      if (p.provider === "anthropic" && p.configDir) {
        pushRoot("claude", path.join(p.configDir, "projects"), p.configDir);
      } else if (p.provider === "openai" && p.configDir) {
        pushRoot("codex", path.join(p.configDir, "sessions"), p.configDir);
      }
    }
  }

  for (const acc of pool) {
    if (acc.provider === "anthropic" && acc.configDir) {
      pushRoot("claude", path.join(acc.configDir, "projects"), acc.configDir);
    } else if (acc.provider === "openai" && acc.configDir) {
      pushRoot("codex", path.join(acc.configDir, "sessions"), acc.configDir);
    }
  }

  const defaultClaudeConfig = path.join(homeDir, ".claude");
  pushRoot("claude", path.join(defaultClaudeConfig, "projects"), defaultClaudeConfig);
  const defaultCodexConfig = path.join(homeDir, ".codex");
  pushRoot("codex", path.join(defaultCodexConfig, "sessions"), defaultCodexConfig);

  return roots;
}

async function findSessionConfigDirInRoots(
  tool: "claude" | "codex",
  sessionId: string,
  roots: ReadonlyArray<{ tool: "claude" | "codex"; dir: string; configDir: string }>,
): Promise<{ filePath: string; configDir: string; mtimeMs: number } | null> {
  const targetName = `${sessionId}.jsonl`;
  for (const root of roots) {
    if (root.tool !== tool) continue;
    const stack: Array<{ dir: string; depth: number }> = [{ dir: root.dir, depth: 0 }];
    let visited = 0;
    while (stack.length > 0 && visited < 400) {
      const next = stack.pop();
      if (!next || next.depth > 8) continue;
      visited += 1;
      if (!(await isNonSymlinkDirAsync(next.dir))) continue;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(next.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(next.dir, entry.name);
        if (entry.isDirectory()) {
          if (next.depth + 1 <= 8) stack.push({ dir: full, depth: next.depth + 1 });
        } else if (entry.isFile() && entry.name === targetName) {
          const st = await statRegularFileNoFollowAsync(full);
          if (st) {
            return { filePath: full, configDir: root.configDir, mtimeMs: st.mtimeMs };
          }
        }
      }
    }
  }
  return null;
}

function deriveConfigDirFromScanRoot(tool: "claude" | "codex", rootDir: string): string {
  const resolved = path.resolve(rootDir);
  const base = path.basename(resolved);
  if ((tool === "claude" && base === "projects") || (tool === "codex" && base === "sessions")) {
    return path.dirname(resolved);
  }
  return resolved;
}

function attachFailoverRecommendation(
  session: RecoverableStalledSession,
  pool: readonly AccountRecord[],
  homeDir: string,
  preset: RoutingPreset,
  nowMs: number,
  routerOptions?: RouterOptions,
  sourceConfigDir?: string,
): RecoverableStalledSession {
  const sourceAccount = matchSourceAccountForSession(
    session.tool,
    session.stopReason,
    pool,
    homeDir,
    sourceConfigDir,
  );
  const sourcePlanGroup = normalizePlanGroup(sourceAccount?.planGroup);
  const exclusions = computePlanGroupFailoverExclusions(sourceAccount, pool, session.stopReason);

  const decision = routeTask(
    [...pool],
    {
      promptSummary: `Resume stalled ${session.tool} session ${session.sessionId}`,
      taskClass: "backend_implementation",
      weight: "medium",
      preset,
      excludeAccountIds: exclusions.excludeAccountIds,
    },
    { nowMs, ...routerOptions },
  );

  const selected = decision.selected;
  const selectedAccount = selected ? pool.find((a) => a.id === selected.accountId) : undefined;
  const selectedPoolId =
    selected?.poolId ??
    (selectedAccount && selected
      ? resolveModelQuotaPool(selectedAccount, selected.modelId)
      : undefined);
  const selectedPlanGroup = normalizePlanGroup(selectedAccount?.planGroup);

  const excludedNote = sourceAccount
    ? exclusions.excludedPlanGroup
      ? `Excluded ${sourceAccount.label} and planGroup ${exclusions.excludedPlanGroup}`
      : `Excluded ${sourceAccount.label}`
    : "No source account excluded";
  const failoverReason = selected
    ? `${excludedNote}; selected ${selected.accountLabel} / ${selected.modelId}${selectedPoolId ? ` (${selectedPoolId} pool)` : ""}`
    : `${excludedNote}; ${decision.explanation}`;

  const handoffCommand = selected
    ? `headrace handoff ${shellSafeSingleQuote(session.sessionId)} --run --account ${shellSafeSingleQuote(selected.accountId)}`
    : `headrace handoff ${shellSafeSingleQuote(session.sessionId)}`;

  return {
    ...session,
    ...(sourceAccount
      ? {
          sourceAccountId: sourceAccount.id,
          sourceAccountLabel: sanitizeSingleLineHandoffText(sourceAccount.label, homeDir),
        }
      : {}),
    ...(sourcePlanGroup ? { sourcePlanGroup } : {}),
    ...(selected
      ? {
          recommendedAccountId: selected.accountId,
          recommendedAccountLabel: sanitizeSingleLineHandoffText(selected.accountLabel, homeDir),
          recommendedProvider: selected.provider,
          recommendedModelId: selected.modelId,
          ...(selectedPoolId ? { recommendedPoolId: selectedPoolId } : {}),
          ...(selectedPlanGroup ? { recommendedPlanGroup: selectedPlanGroup } : {}),
        }
      : {}),
    failoverReason: sanitizeSingleLineHandoffText(failoverReason, homeDir),
    handoffCommand,
  };
}

function compareRecoverableSessions(
  a: RecoverableStalledSession,
  b: RecoverableStalledSession,
): number {
  return (
    Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt) ||
    a.tool.localeCompare(b.tool) ||
    a.sessionId.localeCompare(b.sessionId)
  );
}

/**
 * Discovers recoverable stalled sessions across Claude Code, Codex CLI, and Antigravity Brain,
 * maps each to its originating subscription account, and computes `planGroup`-aware failover
 * recommendations prioritizing expiring surplus (`drain_first` by default).
 */
export async function discoverRecoverableStalledSessions(
  options: DiscoverStalledSessionsOptions,
): Promise<{ scannedAt: string; stalledSessions: RecoverableStalledSession[] }> {
  const nowMs = options.nowMs ?? Date.now();
  const homeDir = options.homeDir ?? os.homedir();
  const preset: RoutingPreset = options.preset ?? "drain_first";
  const maxAgeMs =
    typeof options.windowHours === "number" &&
    Number.isFinite(options.windowHours) &&
    options.windowHours > 0
      ? Math.min(30 * DAY_MS, options.windowHours * HOUR_MS)
      : DEFAULT_MAX_AGE_MS;

  const normalizedRoots: Array<{ tool: "claude" | "codex"; dir: string; configDir: string }> =
    options.scanRoots
      ? options.scanRoots.map((r) => ({
          tool: r.tool,
          dir: r.dir,
          configDir: deriveConfigDirFromScanRoot(r.tool, r.dir),
        }))
      : buildDefaultRadarRoots(options.pool, homeDir, options.telemetry);

  const rawByKey = new Map<
    string,
    { session: RecoverableStalledSession; sourceConfigDir?: string }
  >();

  // 1) Claude & Codex stalled sessions (from injected telemetry or live per-root radar scan).
  if (options.telemetry && !options.scanRoots) {
    const telemetrySessions = options.telemetry.stalledSessions ?? [];
    for (const rec of telemetrySessions) {
      if (rec.stopReason === "normal") continue;
      const tool: RecoverableSessionTool = rec.tool;
      const located =
        tool === "claude" || tool === "codex"
          ? await findSessionConfigDirInRoots(tool, rec.sessionId, normalizedRoots)
          : undefined;
      const workspaceId = rec.cwd ? resolveWorkspaceId(rec.cwd) : "default-workspace";
      const workspaceDisplayPath = formatWorkspaceDisplayPath(rec.cwd, homeDir);
      const key = `${tool}:${rec.sessionId}`;
      rawByKey.set(key, {
        sourceConfigDir: located?.configDir,
        session: {
          sessionId: rec.sessionId,
          tool,
          provider: toolToProvider(tool),
          stopReason: rec.stopReason,
          lastActivityAt: rec.lastActivityAt,
          ...(rec.resetsAt ? { resetsAt: rec.resetsAt } : {}),
          detail: sanitizeSingleLineHandoffText(rec.detail, homeDir),
          workspaceId,
          ...(workspaceDisplayPath ? { workspaceDisplayPath } : {}),
          ...(rec.cwd ? { cwd: rec.cwd } : {}),
        },
      });
    }
  } else {
    // Scan each root individually so we preserve exact `configDir` provenance for multi-account Claude!
    for (const root of normalizedRoots) {
      const report = await scanStalledSessionsAsync(options.pool, {
        scanRoots: [{ tool: root.tool, dir: root.dir }],
        maxAgeMs,
        nowMs,
        routerOptions: options.routerOptions,
      });
      for (const rec of report.stalledSessions) {
        if (rec.stopReason === "normal") continue;
        const key = `${rec.tool}:${rec.sessionId}`;
        if (rawByKey.has(key)) continue;
        const workspaceId = rec.cwd ? resolveWorkspaceId(rec.cwd) : "default-workspace";
        const workspaceDisplayPath = formatWorkspaceDisplayPath(rec.cwd, homeDir);
        rawByKey.set(key, {
          sourceConfigDir: root.configDir,
          session: {
            sessionId: rec.sessionId,
            tool: rec.tool,
            provider: toolToProvider(rec.tool),
            stopReason: rec.stopReason,
            lastActivityAt: rec.lastActivityAt,
            ...(rec.resetsAt ? { resetsAt: rec.resetsAt } : {}),
            detail: sanitizeSingleLineHandoffText(rec.detail, homeDir),
            workspaceId,
            ...(workspaceDisplayPath ? { workspaceDisplayPath } : {}),
            ...(rec.cwd ? { cwd: rec.cwd } : {}),
          },
        });
      }
    }
  }

  // 2) Antigravity Brain stalled sessions.
  const agyStalled = await scanAntigravityStalledSessions({
    homeDir,
    brainRoots: options.antigravityBrainRoots,
    maxAgeMs,
    nowMs,
  });
  for (const agy of agyStalled) {
    const key = `antigravity:${agy.sessionId}`;
    if (!rawByKey.has(key)) {
      rawByKey.set(key, { session: agy });
    }
  }

  const enriched: RecoverableStalledSession[] = [];
  for (const { session, sourceConfigDir } of rawByKey.values()) {
    enriched.push(
      attachFailoverRecommendation(
        session,
        options.pool,
        homeDir,
        preset,
        nowMs,
        options.routerOptions,
        sourceConfigDir,
      ),
    );
  }

  enriched.sort(compareRecoverableSessions);

  return {
    scannedAt: new Date(nowMs).toISOString(),
    stalledSessions: enriched,
  };
}

async function buildAntigravityCapsule(params: {
  session: RecoverableStalledSession;
  filePath?: string;
  goalOverride?: string;
  recommendedAccountId?: string;
  recommendedModelId?: string;
  hiveStore?: HiveMemoryStore;
  maxTrustTier: TrustTier;
  requireZeroDataRetention: boolean;
  tokenBudget: number;
  recordOnBlackboard: boolean;
  homeDir: string;
  nowMs: number;
}): Promise<{ capsule: HandoffCapsule; effectiveRequireZdr: boolean }> {
  const { session, homeDir, nowMs, tokenBudget, maxTrustTier } = params;
  let digest: AntigravityTranscriptDigest | null = null;
  if (params.filePath) {
    const tail = await readBoundedTailSafeAsync(params.filePath, MAX_ANTIGRAVITY_TAIL_BYTES);
    if (tail) {
      digest = classifyAndDigestAntigravityTail(
        session.sessionId,
        tail.text,
        tail.mtimeMs,
        homeDir,
      );
    }
  }

  const workspaceId = session.workspaceId || "default-workspace";
  const rawGoal =
    params.goalOverride?.trim() ||
    digest?.goal ||
    `Continue antigravity session ${session.sessionId}`;
  const goal = sanitizeSingleLineHandoffText(rawGoal.slice(0, 1_000), homeDir).slice(0, 300);
  const touchedFiles = (digest?.touchedFiles ?? []).slice(0, 24);
  const completedSteps = (digest?.completedSteps ?? []).slice(-6);
  const recentErrors =
    digest && digest.recentErrors.length > 0
      ? digest.recentErrors.slice(-6)
      : session.detail
        ? [sanitizeSingleLineHandoffText(session.detail, homeDir)]
        : [];
  const stopReason =
    digest && digest.stopReason !== "normal" ? digest.stopReason : session.stopReason;
  const resetsAt = digest?.resetsAt ?? session.resetsAt;

  const verifiedFacts: string[] = [];
  const failedAttempts: string[] = [];
  const hiveRecordIds: string[] = [];
  let effectiveRequireZdr =
    params.requireZeroDataRetention === true || maxTrustTier === "regulated";

  if (params.hiveStore) {
    const hits = params.hiveStore.query({
      workspaceId,
      query: `${goal} ${recentErrors.join(" ")}`,
      focusFiles: touchedFiles,
      maxTrustTier,
      allowZeroDataRetention: effectiveRequireZdr,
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
      const line = sanitizeSingleLineHandoffText(
        `[${hit.record.kind}] ${hit.record.title}: ${hit.record.summary.slice(0, 220)}`,
        homeDir,
      );
      if (hit.record.kind === "failed_attempt" || hit.record.kind === "known_pitfall") {
        failedAttempts.push(line);
      } else {
        verifiedFacts.push(line);
      }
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
    `- **Origin:** antigravity · stop reason: \`${stopReason}\``,
    params.recommendedAccountId
      ? `- **Recommended Replacement:** \`${params.recommendedAccountId}\` / \`${params.recommendedModelId}\``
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

  const rawPrompt = sanitizeMultilineHandoffText(promptParts.join("\n"), homeDir);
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
    fromTool: "antigravity",
    sessionId: session.sessionId,
    stopReason,
    ...(resetsAt ? { resetsAt } : {}),
    ...(params.recommendedAccountId ? { recommendedAccountId: params.recommendedAccountId } : {}),
    ...(params.recommendedModelId ? { recommendedModelId: params.recommendedModelId } : {}),
    goal,
    touchedFiles,
    recentErrors,
    completedSteps,
    verifiedFacts,
    failedAttempts,
    nextStep: sanitizeSingleLineHandoffText(nextStep, homeDir),
    hiveRecordIds,
    estimatedTokens: estimateContextTokens(resumePrompt),
    tokenBudget,
    resumePrompt,
  };

  if (params.recordOnBlackboard && params.hiveStore) {
    await params.hiveStore.post(
      {
        workspaceId,
        scope: "blackboard",
        kind: "handoff_note",
        title: `Handoff from antigravity (${stopReason})`.slice(0, 120),
        summary: `${goal} — ${capsule.nextStep}`.slice(0, 1000),
        relatedFiles: touchedFiles,
        tags: ["handoff", "antigravity", stopReason],
        trustTier: maxTrustTier,
        requireZeroDataRetention: effectiveRequireZdr,
        verificationStatus: "unverified",
        provenance: {
          origin: "radar",
          agentId: session.sessionId,
          accountId: params.recommendedAccountId,
          modelId: params.recommendedModelId,
        },
      },
      nowMs,
    );
  }

  return { capsule, effectiveRequireZdr };
}

/**
 * Strips host `cwd`, rewrites any remaining absolute local paths with `~` / `<redacted-path>`,
 * and scrubs secrets, emails, opaque IDs, and UUIDs from free-form text before HTTP/MCP emission.
 */
export function projectSafeRecoverableSession(
  session: RecoverableStalledSession,
  homeDir = os.homedir(),
): RecoverableStalledSession {
  const { cwd, ...rest } = session;
  const workspaceDisplayPath = formatWorkspaceDisplayPath(
    session.workspaceDisplayPath ?? cwd,
    homeDir,
  );
  return {
    ...rest,
    detail: sanitizeSingleLineHandoffText(session.detail, homeDir),
    ...(workspaceDisplayPath ? { workspaceDisplayPath } : {}),
    ...(session.sourceAccountLabel
      ? { sourceAccountLabel: sanitizeSingleLineHandoffText(session.sourceAccountLabel, homeDir) }
      : {}),
    ...(session.recommendedAccountLabel
      ? {
          recommendedAccountLabel: sanitizeSingleLineHandoffText(
            session.recommendedAccountLabel,
            homeDir,
          ),
        }
      : {}),
    ...(session.failoverReason
      ? { failoverReason: sanitizeSingleLineHandoffText(session.failoverReason, homeDir) }
      : {}),
    ...(session.handoffCommand
      ? { handoffCommand: redactPotentialSecrets(session.handoffCommand) }
      : {}),
  };
}

/**
 * Sanitizes a complete `SessionHandoffPlan` before returning over HTTP, MCP, or CLI JSON:
 * strips `session.cwd`, rewrites local paths, and scrubs secrets, emails, opaque IDs, and UUIDs
 * across all capsule and continuation strings.
 */
export function projectSafeSessionHandoffPlan(
  plan: SessionHandoffPlan,
  homeDir = os.homedir(),
): SessionHandoffPlan {
  const safeSession = projectSafeRecoverableSession(plan.session, homeDir);
  const safeResumePrompt = sanitizeMultilineHandoffText(plan.capsule.resumePrompt, homeDir);
  const safeContinuationPrompt = sanitizeMultilineHandoffText(plan.continuation.prompt, homeDir);

  const safeTouchedFiles = plan.capsule.touchedFiles
    .map((f) => sanitizeRelativeRepoPath(f) ?? "")
    .filter((f) => f.length > 0);

  const safeCapsule: HandoffCapsule = {
    ...plan.capsule,
    goal: sanitizeSingleLineHandoffText(plan.capsule.goal, homeDir),
    ...(plan.capsule.branch
      ? { branch: sanitizeSingleLineHandoffText(plan.capsule.branch, homeDir) }
      : {}),
    touchedFiles: [...new Set(safeTouchedFiles)],
    recentErrors: plan.capsule.recentErrors.map((e) => sanitizeSingleLineHandoffText(e, homeDir)),
    completedSteps: plan.capsule.completedSteps.map((s) =>
      sanitizeSingleLineHandoffText(s, homeDir),
    ),
    verifiedFacts: plan.capsule.verifiedFacts.map((v) => sanitizeSingleLineHandoffText(v, homeDir)),
    failedAttempts: plan.capsule.failedAttempts.map((f) =>
      sanitizeSingleLineHandoffText(f, homeDir),
    ),
    nextStep: sanitizeSingleLineHandoffText(plan.capsule.nextStep, homeDir),
    resumePrompt: safeResumePrompt,
    estimatedTokens: estimateContextTokens(safeResumePrompt),
  };

  return {
    ...plan,
    session: safeSession,
    capsule: safeCapsule,
    routing: {
      ...plan.routing,
      ...(plan.routing.selectedAccountLabel
        ? {
            selectedAccountLabel: sanitizeSingleLineHandoffText(
              plan.routing.selectedAccountLabel,
              homeDir,
            ),
          }
        : {}),
      explanation: sanitizeSingleLineHandoffText(plan.routing.explanation, homeDir),
      alternates: plan.routing.alternates.map((alt) => ({
        ...alt,
        accountLabel: sanitizeSingleLineHandoffText(alt.accountLabel, homeDir),
      })),
    },
    continuation: {
      prompt: safeContinuationPrompt,
      cliRunCommand: redactPotentialSecrets(plan.continuation.cliRunCommand),
      copyPasteCommand: redactPotentialSecrets(plan.continuation.copyPasteCommand),
      ...(plan.continuation.wrapCommand
        ? { wrapCommand: redactPotentialSecrets(plan.continuation.wrapCommand) }
        : {}),
    },
  };
}

/**
 * Resolves an explicit `sessionId` (or picks the newest stalled session when omitted), extracts a
 * bounded secret/PII-redacted transcript digest + Hive context capsule, computes `planGroup`-aware
 * failover routing, and emits shell-safe continuation commands.
 */
export async function planSessionHandoff(
  options: PlanSessionHandoffOptions,
): Promise<SessionHandoffPlan> {
  const nowMs = options.nowMs ?? Date.now();
  const homeDir = options.homeDir ?? os.homedir();
  const preset: RoutingPreset = options.preset ?? "drain_first";
  const taskClass: TaskClass = options.taskClass ?? "backend_implementation";
  const maxTrustTier: TrustTier = options.maxTrustTier ?? "private";
  const baseRequireZdr = options.requireZeroDataRetention === true || maxTrustTier === "regulated";
  const tokenBudget = Math.max(
    MIN_TOKEN_BUDGET,
    Math.min(Math.floor(options.tokenBudget ?? DEFAULT_TOKEN_BUDGET), MAX_TOKEN_BUDGET),
  );
  const maxAgeMs =
    typeof options.windowHours === "number" &&
    Number.isFinite(options.windowHours) &&
    options.windowHours > 0
      ? Math.min(30 * DAY_MS, options.windowHours * HOUR_MS)
      : DEFAULT_MAX_AGE_MS;

  const requestedSessionId =
    options.sessionId !== undefined ? sanitizeSafeSessionId(options.sessionId) : undefined;

  const normalizedRoots: Array<{ tool: "claude" | "codex"; dir: string; configDir: string }> =
    options.scanRoots
      ? options.scanRoots.map((r) => ({
          tool: r.tool,
          dir: r.dir,
          configDir: deriveConfigDirFromScanRoot(r.tool, r.dir),
        }))
      : buildDefaultRadarRoots(options.pool, homeDir, options.telemetry);

  const discovered = await discoverRecoverableStalledSessions({
    pool: options.pool,
    telemetry: options.telemetry,
    homeDir,
    scanRoots: options.scanRoots,
    antigravityBrainRoots: options.antigravityBrainRoots,
    windowHours: options.windowHours,
    preset,
    routerOptions: options.routerOptions,
    nowMs,
  });

  let targetSession: RecoverableStalledSession | undefined;
  let antigravityFilePath: string | undefined;

  if (requestedSessionId) {
    targetSession = discovered.stalledSessions.find(
      (s) => s.sessionId === requestedSessionId && (!options.tool || s.tool === options.tool),
    );

    if (!targetSession) {
      // Allow explicit handoff of a known on-disk session even if its latest row wasn't stalled.
      if (!options.tool || options.tool === "claude" || options.tool === "codex") {
        const toolsToCheck: Array<"claude" | "codex"> = options.tool
          ? [options.tool]
          : ["claude", "codex"];
        for (const t of toolsToCheck) {
          const located = await findSessionConfigDirInRoots(t, requestedSessionId, normalizedRoots);
          if (located) {
            const tail = await readBoundedTailSafeAsync(located.filePath);
            const digest = extractTranscriptDigest(
              t,
              requestedSessionId,
              tail?.text ?? "",
              located.mtimeMs,
            );
            const workspaceId = digest.cwd ? resolveWorkspaceId(digest.cwd) : "default-workspace";
            const workspaceDisplayPath = formatWorkspaceDisplayPath(digest.cwd, homeDir);
            targetSession = attachFailoverRecommendation(
              {
                sessionId: requestedSessionId,
                tool: t,
                provider: toolToProvider(t),
                stopReason: digest.stopReason,
                lastActivityAt: new Date(located.mtimeMs).toISOString(),
                ...(digest.resetsAt ? { resetsAt: digest.resetsAt } : {}),
                detail: sanitizeSingleLineHandoffText(digest.stopDetail, homeDir),
                workspaceId,
                ...(workspaceDisplayPath ? { workspaceDisplayPath } : {}),
                ...(digest.cwd ? { cwd: digest.cwd } : {}),
              },
              options.pool,
              homeDir,
              preset,
              nowMs,
              options.routerOptions,
              located.configDir,
            );
            break;
          }
        }
      }

      if (!targetSession && (!options.tool || options.tool === "antigravity")) {
        const agyCands = await collectAntigravityTranscriptCandidates({
          homeDir,
          brainRoots: options.antigravityBrainRoots,
          maxAgeMs: Math.max(maxAgeMs, 30 * DAY_MS),
          nowMs,
        });
        const match = agyCands.find((c) => c.convId === requestedSessionId);
        if (match) {
          antigravityFilePath = match.filePath;
          const tail = await readBoundedTailSafeAsync(match.filePath, MAX_ANTIGRAVITY_TAIL_BYTES);
          const digest = classifyAndDigestAntigravityTail(
            match.convId,
            tail?.text ?? "",
            match.mtimeMs,
            homeDir,
          );
          const workspaceId = digest.cwd ? resolveWorkspaceId(digest.cwd) : "default-workspace";
          const workspaceDisplayPath = formatWorkspaceDisplayPath(digest.cwd, homeDir);
          targetSession = attachFailoverRecommendation(
            {
              sessionId: match.convId,
              tool: "antigravity",
              provider: "antigravity",
              stopReason: digest.stopReason,
              lastActivityAt: new Date(digest.lastEventMs ?? match.mtimeMs).toISOString(),
              ...(digest.resetsAt ? { resetsAt: digest.resetsAt } : {}),
              detail: sanitizeSingleLineHandoffText(digest.stopDetail, homeDir),
              workspaceId,
              ...(workspaceDisplayPath ? { workspaceDisplayPath } : {}),
              ...(digest.cwd ? { cwd: digest.cwd } : {}),
            },
            options.pool,
            homeDir,
            preset,
            nowMs,
            options.routerOptions,
          );
        }
      }
    }

    if (!targetSession) {
      throw new HandoffSessionNotFoundError(requestedSessionId);
    }
  } else {
    const filtered = options.tool
      ? discovered.stalledSessions.filter((s) => s.tool === options.tool)
      : discovered.stalledSessions;
    targetSession = filtered[0];
    if (!targetSession) {
      const err = new HandoffSessionNotFoundError("latest");
      err.message = options.tool
        ? `No stalled '${options.tool}' sessions found to hand off.`
        : "No stalled sessions found to hand off.";
      throw err;
    }
  }

  // Locate Antigravity transcript path if targetSession is Antigravity.
  if (targetSession.tool === "antigravity" && !antigravityFilePath) {
    const agyCands = await collectAntigravityTranscriptCandidates({
      homeDir,
      brainRoots: options.antigravityBrainRoots,
      maxAgeMs: Math.max(maxAgeMs, 30 * DAY_MS),
      nowMs,
    });
    antigravityFilePath = agyCands.find((c) => c.convId === targetSession?.sessionId)?.filePath;
  }

  // Recompute exclusions with any caller-supplied extra exclusions.
  const sourceAccount = targetSession.sourceAccountId
    ? options.pool.find((a) => a.id === targetSession?.sourceAccountId)
    : matchSourceAccountForSession(
        targetSession.tool,
        targetSession.stopReason,
        options.pool,
        homeDir,
      );
  const exclusions = computePlanGroupFailoverExclusions(
    sourceAccount,
    options.pool,
    targetSession.stopReason,
    options.excludeAccountIds,
  );
  const excludedSet = new Set(exclusions.excludeAccountIds);

  // Run initial failover route so capsule prompt reflects the excluded-planGroup recommendation.
  const preDecision = routeTask(
    options.pool,
    {
      promptSummary:
        options.goalOverride?.trim() ||
        `Resume stalled ${targetSession.tool} session ${targetSession.sessionId}`,
      taskClass,
      weight: "medium",
      preset,
      preferredAccountId: options.preferredAccountId,
      preferredModel: options.preferredModel,
      excludeAccountIds: exclusions.excludeAccountIds,
      excludeFamilies: options.excludeFamilies,
      trustTier: maxTrustTier,
      requireZeroDataRetention: baseRequireZdr,
    },
    { nowMs, ...options.routerOptions },
  );

  let capsule: HandoffCapsule;
  let effectiveRequireZdr = baseRequireZdr;

  if (targetSession.tool === "antigravity") {
    const built = await buildAntigravityCapsule({
      session: targetSession,
      filePath: antigravityFilePath,
      goalOverride: options.goalOverride,
      recommendedAccountId: preDecision.selected?.accountId,
      recommendedModelId: preDecision.selected?.modelId,
      hiveStore: options.hiveStore,
      maxTrustTier,
      requireZeroDataRetention: baseRequireZdr,
      tokenBudget,
      recordOnBlackboard: options.recordOnBlackboard === true,
      homeDir,
      nowMs,
    });
    capsule = built.capsule;
    effectiveRequireZdr = built.effectiveRequireZdr;
  } else {
    const filteredPool = options.pool.filter((a) => !excludedSet.has(a.id));
    capsule = await buildHandoffCapsule({
      workspaceId: targetSession.workspaceId,
      cwd: options.allowLocalCwd ? targetSession.cwd : undefined,
      sessionId: targetSession.sessionId,
      fromTool: targetSession.tool,
      goalOverride: options.goalOverride,
      pool: filteredPool,
      hiveStore: options.hiveStore,
      maxTrustTier,
      requireZeroDataRetention: baseRequireZdr,
      tokenBudget,
      scanRoots: normalizedRoots.map((r) => ({ tool: r.tool, dir: r.dir })),
      routerOptions: options.routerOptions,
      recordOnBlackboard: options.recordOnBlackboard === true,
      requireSession: false,
      allowTranscriptCwd: options.allowLocalCwd === true,
      nowMs,
    });

    // Preserve discovered stalled metadata when session came from injected telemetry without an on-disk file.
    if (capsule.stopReason === "normal" && targetSession.stopReason !== "normal") {
      capsule.stopReason = targetSession.stopReason;
      if (!capsule.resetsAt && targetSession.resetsAt) {
        capsule.resetsAt = targetSession.resetsAt;
      }
      if (capsule.recentErrors.length === 0 && targetSession.detail) {
        capsule.recentErrors = [sanitizeSingleLineHandoffText(targetSession.detail, homeDir)];
      }
    }

    // Check if any included Hive records escalated ZDR taint.
    if (!effectiveRequireZdr && options.hiveStore && capsule.hiveRecordIds.length > 0) {
      const wsSnap = options.hiveStore.loadWorkspace(capsule.workspaceId);
      const idSet = new Set(capsule.hiveRecordIds);
      for (const rec of wsSnap.records) {
        if (idSet.has(rec.id) && (rec.requireZeroDataRetention || rec.trustTier === "regulated")) {
          effectiveRequireZdr = true;
          break;
        }
      }
    }
  }

  // Final failover route with complete goal & effective ZDR taint.
  const finalDecision = routeTask(
    options.pool,
    {
      promptSummary: capsule.goal,
      taskClass,
      weight: "medium",
      preset,
      preferredAccountId: options.preferredAccountId,
      preferredModel: options.preferredModel,
      excludeAccountIds: exclusions.excludeAccountIds,
      excludeFamilies: options.excludeFamilies,
      trustTier: maxTrustTier,
      requireZeroDataRetention: effectiveRequireZdr,
    },
    { nowMs, ...options.routerOptions },
  );

  const selected = finalDecision.selected;
  const selectedAccount = selected
    ? options.pool.find((a) => a.id === selected.accountId)
    : undefined;
  const selectedPoolId =
    selected?.poolId ??
    (selectedAccount && selected
      ? resolveModelQuotaPool(selectedAccount, selected.modelId)
      : undefined);
  const selectedPlanGroup = normalizePlanGroup(selectedAccount?.planGroup);

  capsule.recommendedAccountId = selected?.accountId;
  capsule.recommendedModelId = selected?.modelId;

  // Keep the Recommended Replacement line in `capsule.resumePrompt` 100% consistent with `finalDecision`.
  const replacementLine = selected
    ? `- **Recommended Replacement:** \`${selected.accountId}\` / \`${selected.modelId}\``
    : "";
  if (/^- \*\*Recommended Replacement:\*\* .*$/m.test(capsule.resumePrompt)) {
    capsule.resumePrompt = replacementLine
      ? capsule.resumePrompt.replace(/^- \*\*Recommended Replacement:\*\* .*$/m, replacementLine)
      : capsule.resumePrompt.replace(/^- \*\*Recommended Replacement:\*\* .*\n?/m, "");
  } else if (replacementLine) {
    capsule.resumePrompt = capsule.resumePrompt.replace(
      /^(- \*\*Origin:\*\* .*)$/m,
      `$1\n${replacementLine}`,
    );
  }

  const updatedSession: RecoverableStalledSession = {
    ...targetSession,
    ...(selected
      ? {
          recommendedAccountId: selected.accountId,
          recommendedAccountLabel: selected.accountLabel,
          recommendedProvider: selected.provider,
          recommendedModelId: selected.modelId,
          ...(selectedPoolId ? { recommendedPoolId: selectedPoolId } : {}),
          ...(selectedPlanGroup ? { recommendedPlanGroup: selectedPlanGroup } : {}),
        }
      : {
          recommendedAccountId: undefined,
          recommendedAccountLabel: undefined,
          recommendedProvider: undefined,
          recommendedModelId: undefined,
          recommendedPoolId: undefined,
          recommendedPlanGroup: undefined,
        }),
  };

  const alternates = finalDecision.rankedCandidates
    .filter(
      (c) => !selected || c.accountId !== selected.accountId || c.modelId !== selected.modelId,
    )
    .slice(0, 4)
    .map((c) => {
      const acc = options.pool.find((a) => a.id === c.accountId);
      const poolId = c.poolId ?? (acc ? resolveModelQuotaPool(acc, c.modelId) : undefined);
      return {
        accountId: c.accountId,
        accountLabel: c.accountLabel,
        provider: c.provider,
        modelId: c.modelId,
        ...(poolId ? { poolId: normalizePoolId(poolId) } : {}),
        score: c.breakdown.totalScore,
      };
    });

  const cliRunCommand = selected
    ? `headrace handoff ${shellSafeSingleQuote(targetSession.sessionId)} --run --account ${shellSafeSingleQuote(selected.accountId)} --preset ${preset}`
    : `headrace handoff ${shellSafeSingleQuote(targetSession.sessionId)} --run --preset ${preset}`;

  const shortGoal = sanitizeSingleLineHandoffText(capsule.goal, homeDir).slice(0, 140);
  const copyPasteCommand = selected
    ? `headrace ask --account ${shellSafeSingleQuote(selected.accountId)} --model ${shellSafeSingleQuote(selected.modelId)} ${shellSafeSingleQuote(`Continue ${targetSession.workspaceId}: ${shortGoal}`)}`
    : cliRunCommand;

  const wrapCommand =
    targetSession.tool === "codex" || selected?.provider === "openai"
      ? "headrace wrap codex"
      : targetSession.tool === "claude" || selected?.provider === "anthropic"
        ? "headrace wrap claude"
        : undefined;

  const rawPlan: SessionHandoffPlan = {
    schemaVersion: 1,
    planId: `hnd_${randomBytes(6).toString("hex")}`,
    createdAt: new Date(nowMs).toISOString(),
    session: updatedSession,
    capsule,
    routing: {
      preset,
      taskClass,
      ...(selected
        ? {
            selectedAccountId: selected.accountId,
            selectedAccountLabel: selected.accountLabel,
            selectedProvider: selected.provider,
            selectedModelId: selected.modelId,
            ...(selectedPoolId ? { selectedPoolId } : {}),
            ...(selectedPlanGroup ? { selectedPlanGroup } : {}),
          }
        : {}),
      excludedAccountIds: exclusions.excludeAccountIds,
      ...(exclusions.excludedPlanGroup ? { excludedPlanGroup: exclusions.excludedPlanGroup } : {}),
      explanation: finalDecision.explanation,
      alternates,
    },
    continuation: {
      prompt: capsule.resumePrompt,
      cliRunCommand,
      copyPasteCommand,
      ...(wrapCommand ? { wrapCommand } : {}),
    },
  };

  if (options.allowLocalCwd) {
    const projected = projectSafeSessionHandoffPlan(rawPlan, homeDir);
    if (targetSession.cwd) {
      projected.session.cwd = targetSession.cwd;
    }
    return projected;
  }

  return projectSafeSessionHandoffPlan(rawPlan, homeDir);
}

export type { StalledSessionRecord };
