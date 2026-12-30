import os from "node:os";
import path from "node:path";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { normalizePlanGroup } from "./poolOps.js";
import { normalizePoolId, resolveModelQuotaPool } from "./quotaWindow.js";
import {
  UNKNOWN_REPO_NAME,
  extractSafeRepoName,
  parseSafeRepoFilter,
  sanitizeSafeRepoName,
} from "./repoAttribution.js";
import { type RouterOptions, routeTask } from "./router.js";
import {
  type RecoverableStalledSession,
  computePlanGroupFailoverExclusions,
} from "./sessionHandoff.js";
import type {
  AccountRecord,
  ActiveSessionRecord,
  ActiveSessionStatus,
  LocalProviderTelemetry,
  LocalTelemetrySnapshot,
  ProviderKind,
  RepoUsageBreakdown,
  RoutingPreset,
  StalledSessionRecord,
  StalledStopReason,
} from "./types.js";

export type UnifiedSessionTool = "claude" | "codex" | "antigravity" | "gemini";
export type UnifiedSessionState = "active" | "stalled";
export type UnifiedSessionStatusFilter = "all" | "active" | "stalled";

export const VALID_UNIFIED_SESSION_TOOLS: ReadonlySet<UnifiedSessionTool> = new Set([
  "claude",
  "codex",
  "antigravity",
  "gemini",
]);
export const VALID_UNIFIED_SESSION_STATUSES: ReadonlySet<UnifiedSessionStatusFilter> = new Set([
  "all",
  "active",
  "stalled",
]);

const VALID_PROVIDER_KINDS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);
const VALID_UNIFIED_SESSION_STATES: ReadonlySet<UnifiedSessionState> = new Set([
  "active",
  "stalled",
]);
const VALID_ACTIVE_SESSION_STATUSES: ReadonlySet<ActiveSessionStatus> = new Set([
  "active",
  "idle",
  "running",
  "waiting",
  "stalled",
]);
const VALID_STALLED_STOP_REASONS: ReadonlySet<StalledStopReason> = new Set([
  "rate_limit_burst",
  "rate_limit_weekly",
  "auth_expired",
  "needs_human",
  "normal",
]);

export class SessionsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionsValidationError";
  }
}

export interface UnifiedSessionHandoffTarget {
  accountId: string;
  accountLabel: string;
  provider: ProviderKind;
  modelId: string;
  poolId?: string;
  planGroup?: string;
  reason: string;
}

export interface UnifiedSessionUsageEstimate {
  totalTokens: number;
  estimatedCostUsd: number;
  scope: "session" | "repo_shared";
}

export interface UnifiedSessionRecord {
  sessionId: string;
  tool: UnifiedSessionTool;
  provider: ProviderKind;
  state: UnifiedSessionState;
  activityState: ActiveSessionStatus;
  idle: boolean;
  ageMs: number;
  ageHuman: string;
  repo: string;
  accountLabel: string;
  profileLabel?: string;
  model?: string;
  startedAt?: string;
  lastActivityAt: string;
  stopReason?: StalledStopReason;
  resetsAt?: string;
  stallDetail?: string;
  usage?: UnifiedSessionUsageEstimate;
  sourceAccountId?: string;
  sourcePlanGroup?: string;
  handoffTarget?: UnifiedSessionHandoffTarget;
  handoffCommand?: string;
}

export interface UnifiedSessionsFilter {
  status?: UnifiedSessionStatusFilter;
  tool?: UnifiedSessionTool;
  repo?: string;
}

export interface UnifiedSessionsSummary {
  total: number;
  active: number;
  idle: number;
  stalled: number;
  byTool: Record<UnifiedSessionTool, number>;
  repos: string[];
}

export interface UnifiedSessionsReport {
  schemaVersion: 1;
  capturedAt: string;
  filter: Required<Pick<UnifiedSessionsFilter, "status">> & Omit<UnifiedSessionsFilter, "status">;
  sessions: UnifiedSessionRecord[];
  summary: UnifiedSessionsSummary;
}

export interface BuildUnifiedSessionsInput {
  telemetry?: LocalTelemetrySnapshot;
  accounts: readonly AccountRecord[];
  recoverableStalled?: readonly RecoverableStalledSession[];
  filter?: UnifiedSessionsFilter;
  nowMs?: number;
  homeDir?: string;
  preset?: RoutingPreset;
  routerOptions?: RouterOptions;
}

const IDLE_THRESHOLD_MS = 10 * 60_000;
const SAFE_SESSION_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SAFE_MODEL_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,120}$/;
const FORBIDDEN_KEYS = new Set([".", "..", "__proto__", "constructor", "prototype"]);

// 7-bit and 8-bit ANSI escape sequences (CSI, OSC, DCS/SOS/PM/APC, 2-byte ESC).
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_7BIT_OSC_REGEX = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
const ANSI_7BIT_ST_REGEX = new RegExp(`${ESC}[PX^_][^${ESC}]*${ESC}\\\\`, "g");
const ANSI_7BIT_CSI_REGEX = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");
const ANSI_7BIT_ESC_REGEX = new RegExp(`${ESC}[@-Z\\\\-_]`, "g");
const ANSI_8BIT_OSC_REGEX = new RegExp(`\u009d[^${BEL}\u009c]*(?:${BEL}|\u009c)`, "g");
const ANSI_8BIT_ST_REGEX = /[\u0090\u0098\u009e\u009f][^\u009c]*\u009c/g;
const ANSI_8BIT_CSI_REGEX = /\u009b[0-?]*[ -/]*[@-~]/g;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function replaceControlCharsWithSpace(value: string): string {
  if (!hasControlChar(value)) return value;
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? " " : (value[i] ?? "");
  }
  return out;
}

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^/\s"'`<>|;:,)]+/g;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>|;:,)]+/gi;
const TEMP_OR_PRIVATE_PATH_REGEX = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>()[\]{}]+/g;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_CHECK_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const HEADRACE_TOKEN_REGEX = /(?<![A-Za-z0-9])(?:hr|hrgw)_[A-Za-z0-9._-]{6,}(?![A-Za-z0-9])/gi;
const SHORT_SK_TOKEN_REGEX =
  /(?<![A-Za-z0-9])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/g;
const SHORT_GH_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})(?![A-Za-z0-9])/g;
const SHORT_GOOGLE_KEY_REGEX = /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{8,}(?![A-Za-z0-9])/g;
const GLPAT_TOKEN_REGEX = /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/g;
const HEX_TOKEN_REGEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/gi;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:(?:acct|org|cus|usr)_[A-Za-z0-9_-]{4,}|(?:account|user|sub|proj|workspace)_[A-Za-z0-9_-]{4,})(?![A-Za-z0-9])/gi;
const OPAQUE_ID_CHECK_REGEX =
  /(?<![A-Za-z0-9])(?:(?:acct|org|cus|usr)_[A-Za-z0-9_-]{4,}|(?:account|user|sub|proj|workspace)_[A-Za-z0-9_-]{4,})(?![A-Za-z0-9])/i;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

// Unanchored segment-safe secret/opaque prefix check so colon- or separator-prefixed tokens
// (e.g. `codex:hr_secret12345678`, `claude:sk-ant-...`) are rejected everywhere.
const SECRET_ID_SEGMENT_REGEX =
  /(?<![A-Za-z0-9])(?:hr_|hrgw_|sk-|sk_live_|sk_test_|rk_live_|rk_test_|gh[pousr]_|github_pat_|AIza|AKIA|ASIA|xox[baprs]-|glpat-|ya29\.|xai-|gsk_|hf_|eyJ[A-Za-z0-9_-]{8,}\.|acct_|org_|cus_|usr_|user_)/i;
const HEX_TOKEN_CHECK_REGEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/i;

const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;
const RESERVED_SESSION_USERNAME_WORDS = new Set([
  "antigravity",
  "claude",
  "codex",
  "gemini",
  "headrace",
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "local",
  "custom",
  "active",
  "stalled",
  "idle",
  "running",
  "waiting",
  "session",
  "account",
  "unknown",
  "shared",
  "redacted",
  "handoff",
]);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractUsernameFromHomeDir(dir: string | undefined): string | undefined {
  if (typeof dir !== "string" || !dir.trim()) return undefined;
  const normalized = dir.trim().replace(/[\\/]+$/, "");
  const posixMatch = /^(?:\/private)?\/(?:Users|home)\/([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (posixMatch?.[1]) return posixMatch[1].trim();
  const winMatch = /^[A-Za-z]:[\\/]Users[\\/]([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (winMatch?.[1]) return winMatch[1].trim();
  return undefined;
}

function resolveHostOsUsernames(homeDir: string): string[] {
  const candidates = new Set<string>();
  let osUser: string | undefined;
  try {
    const u = os.userInfo().username?.trim();
    if (u && u.length >= 3) {
      osUser = u;
      candidates.add(u);
    }
  } catch {
    // Container/sandbox environments without /etc/passwd entries may throw.
  }
  const homeUser = extractUsernameFromHomeDir(homeDir);
  if (homeUser && homeUser.length >= 3) {
    candidates.add(homeUser);
  }
  if (!osUser) {
    const processHomeUser = extractUsernameFromHomeDir(os.homedir());
    if (processHomeUser && processHomeUser.length >= 3) {
      candidates.add(processHomeUser);
    }
  }
  return [...candidates]
    .filter((u) => u.length >= 3 && !RESERVED_SESSION_USERNAME_WORDS.has(u.toLowerCase()))
    .sort((a, b) => b.length - a.length);
}

function replaceOutsideRedactionPlaceholders(
  text: string,
  replacer: (segment: string) => string,
): string {
  let out = "";
  let lastIndex = 0;
  for (const match of text.matchAll(REDACTION_PLACEHOLDER_REGEX)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out += replacer(text.slice(lastIndex, idx));
    }
    out += match[0];
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) {
    out += replacer(text.slice(lastIndex));
  }
  return out;
}

function containsHostOsUsername(value: string, homeDir: string): boolean {
  if (!value) return false;
  for (const username of resolveHostOsUsernames(homeDir)) {
    const boundaryUserRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegex(username)}(?![A-Za-z0-9])`,
      "i",
    );
    if (boundaryUserRegex.test(value)) {
      return true;
    }
  }
  return false;
}

function hasSensitiveIdentifierContent(value: string, homeDir: string): boolean {
  if (!value) return false;
  if (value.includes("@") || EMAIL_CHECK_REGEX.test(value)) return true;
  if (looksLikeHostPath(value)) return true;
  if (SECRET_ID_SEGMENT_REGEX.test(value)) return true;
  if (HEX_TOKEN_CHECK_REGEX.test(value)) return true;
  if (UUID_CHECK_REGEX.test(value)) return true;
  if (OPAQUE_ID_CHECK_REGEX.test(value)) return true;
  if (redactPotentialSecrets(value) !== value) return true;
  if (containsHostOsUsername(value, homeDir)) return true;
  return false;
}

function sanitizeSafePlanGroup(raw: unknown, homeDir: string): string | undefined {
  const normalized = normalizePlanGroup(raw);
  if (!normalized) return undefined;
  if (hasControlChar(normalized) || hasSensitiveIdentifierContent(normalized, homeDir)) {
    return undefined;
  }
  return normalized;
}

function sanitizeSafePoolId(raw: unknown, homeDir: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = normalizePoolId(raw);
  if (!normalized) return undefined;
  if (hasControlChar(normalized) || hasSensitiveIdentifierContent(normalized, homeDir)) {
    return undefined;
  }
  return normalized;
}

function sanitizeSafeAccountId(raw: unknown, homeDir: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripAnsiAndControlChars(raw).trim();
  if (!cleaned || hasSensitiveIdentifierContent(cleaned, homeDir)) {
    return undefined;
  }
  const scrubbed = sanitizeSingleLineSessionText(cleaned, homeDir);
  if (!scrubbed || scrubbed !== cleaned) {
    return undefined;
  }
  return scrubbed;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function nonNegFloat(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function stripAnsiAndControlChars(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  const withoutAnsi = raw
    .replace(ANSI_7BIT_OSC_REGEX, "")
    .replace(ANSI_7BIT_ST_REGEX, "")
    .replace(ANSI_7BIT_CSI_REGEX, "")
    .replace(ANSI_7BIT_ESC_REGEX, "")
    .replace(ANSI_8BIT_OSC_REGEX, "")
    .replace(ANSI_8BIT_ST_REGEX, "")
    .replace(ANSI_8BIT_CSI_REGEX, "");
  return replaceControlCharsWithSpace(withoutAnsi);
}

function sanitizeSingleLineSessionText(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripAnsiAndControlChars(raw);

  // Strip file:// URIs before home path replacement so encoded paths never slip through.
  out = out.replace(FILE_URI_REGEX, "<redacted-path>");

  const resolvedHome = path.resolve(homeDir);
  const processHome = path.resolve(os.homedir());
  for (const h of new Set([resolvedHome, homeDir, processHome])) {
    if (h && h !== "/" && h.length > 1) {
      out = out.replace(new RegExp(escapeRegex(h), "g"), "~");
    }
  }

  out = out
    .replace(POSIX_HOME_PATH_REGEX, "~")
    .replace(WINDOWS_HOME_PATH_REGEX, "~")
    .replace(TEMP_OR_PRIVATE_PATH_REGEX, "<redacted-path>");

  out = redactPotentialSecrets(out)
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(SHORT_SK_TOKEN_REGEX, "[REDACTED]")
    .replace(SHORT_GH_TOKEN_REGEX, "[REDACTED]")
    .replace(SHORT_GOOGLE_KEY_REGEX, "[REDACTED]")
    .replace(GLPAT_TOKEN_REGEX, "[REDACTED]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(HEX_TOKEN_REGEX, "[REDACTED]");

  for (const username of resolveHostOsUsernames(homeDir)) {
    const boundaryUserRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegex(username)}(?![A-Za-z0-9])`,
      "gi",
    );
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(boundaryUserRegex, "[redacted-user]"),
    );
  }

  return out.replace(/\s+/g, " ").trim();
}

function sanitizeSafeModelSlug(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripAnsiAndControlChars(raw).trim();
  if (!cleaned || cleaned.includes("@") || UUID_CHECK_REGEX.test(cleaned)) {
    return undefined;
  }
  if (HEX_TOKEN_CHECK_REGEX.test(cleaned) || SECRET_ID_SEGMENT_REGEX.test(cleaned)) {
    return undefined;
  }
  if (redactPotentialSecrets(cleaned) !== cleaned) return undefined;
  if (!SAFE_MODEL_SLUG_REGEX.test(cleaned)) return undefined;
  return cleaned;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) return undefined;
    if (/^\d{9,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n < 1_000_000_000_000 ? n * 1000 : n;
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function formatAgeHuman(ageMs: number): string {
  const safeMs = Number.isFinite(ageMs) && ageMs > 0 ? ageMs : 0;
  const totalSeconds = Math.floor(safeMs / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(safeMs / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function toolToProvider(tool: UnifiedSessionTool): ProviderKind {
  switch (tool) {
    case "claude":
      return "anthropic";
    case "codex":
      return "openai";
    case "antigravity":
      return "antigravity";
    case "gemini":
      return "google";
  }
}

function defaultAccountLabelForTool(tool: UnifiedSessionTool): string {
  switch (tool) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    case "gemini":
      return "Gemini CLI";
  }
}

function inferToolFromActiveSession(session: ActiveSessionRecord): UnifiedSessionTool | null {
  const source = typeof session.source === "string" ? session.source.toLowerCase() : "";
  if (source.includes("claude")) return "claude";
  if (source.includes("codex")) return "codex";
  if (source.includes("antigravity") || source.includes("agy")) return "antigravity";
  if (source.includes("gemini")) return "gemini";

  switch (session.provider) {
    case "anthropic":
      return "claude";
    case "openai":
      return "codex";
    case "antigravity":
      return "antigravity";
    case "google":
      return "gemini";
    default:
      return null;
  }
}

function normalizeDirComparable(rawDir: string | undefined): string | null {
  if (!rawDir || typeof rawDir !== "string" || !rawDir.trim()) return null;
  return path.resolve(rawDir.trim());
}

function looksLikeHostPath(value: string): boolean {
  return (
    value.includes("/") || value.includes("\\") || /^file:/i.test(value) || /^[A-Za-z]:/.test(value)
  );
}

/**
 * Strictly validates a unified session filter (`status`, `tool`, `repo`), rejecting
 * prototype pollution keys, host paths, emails, secrets, ANSI controls, and unknown enum values.
 */
export function assertSafeSessionFilter(raw: {
  status?: unknown;
  tool?: unknown;
  repo?: unknown;
}): UnifiedSessionsFilter {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SessionsValidationError("Session filter must be a plain object.");
  }

  let status: UnifiedSessionStatusFilter = "all";
  if (raw.status !== undefined) {
    if (typeof raw.status !== "string") {
      throw new SessionsValidationError("Filter 'status' must be a string.");
    }
    const trimmed = raw.status.trim();
    if (
      FORBIDDEN_KEYS.has(trimmed) ||
      !VALID_UNIFIED_SESSION_STATUSES.has(trimmed as UnifiedSessionStatusFilter)
    ) {
      throw new SessionsValidationError(
        `Invalid filter 'status': expected one of [${[...VALID_UNIFIED_SESSION_STATUSES].join(", ")}].`,
      );
    }
    status = trimmed as UnifiedSessionStatusFilter;
  }

  let tool: UnifiedSessionTool | undefined;
  if (raw.tool !== undefined) {
    if (typeof raw.tool !== "string") {
      throw new SessionsValidationError("Filter 'tool' must be a string.");
    }
    const trimmed = raw.tool.trim();
    if (
      FORBIDDEN_KEYS.has(trimmed) ||
      !VALID_UNIFIED_SESSION_TOOLS.has(trimmed as UnifiedSessionTool)
    ) {
      throw new SessionsValidationError(
        `Invalid filter 'tool': expected one of [${[...VALID_UNIFIED_SESSION_TOOLS].join(", ")}].`,
      );
    }
    tool = trimmed as UnifiedSessionTool;
  }

  let repo: string | undefined;
  if (raw.repo !== undefined) {
    if (typeof raw.repo !== "string") {
      throw new SessionsValidationError("Filter 'repo' must be a string.");
    }
    if (hasControlChar(raw.repo)) {
      throw new SessionsValidationError("Filter 'repo' contains invalid control characters.");
    }
    const trimmed = raw.repo.trim();
    if (
      !trimmed ||
      FORBIDDEN_KEYS.has(trimmed) ||
      FORBIDDEN_KEYS.has(trimmed.toLowerCase()) ||
      looksLikeHostPath(trimmed) ||
      SECRET_ID_SEGMENT_REGEX.test(trimmed) ||
      HEX_TOKEN_CHECK_REGEX.test(trimmed)
    ) {
      throw new SessionsValidationError(
        "Invalid filter 'repo': expected a safe repository basename (no host paths, prototype keys, or secrets).",
      );
    }
    try {
      repo = parseSafeRepoFilter(trimmed);
    } catch (err) {
      throw new SessionsValidationError(
        err instanceof Error ? err.message : "Invalid filter 'repo'.",
      );
    }
  }

  return {
    status,
    ...(tool ? { tool } : {}),
    ...(repo ? { repo } : {}),
  };
}

/**
 * Strictly validates a unified session ID matching `^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$`,
 * rejecting `.`, `..`, prototype keys, host paths, emails, secrets, and control characters.
 */
export function assertSafeUnifiedSessionId(raw: string): string {
  if (typeof raw !== "string") {
    throw new SessionsValidationError("Session ID must be a non-empty string.");
  }
  if (hasControlChar(raw)) {
    throw new SessionsValidationError("Session ID contains invalid control characters.");
  }

  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    FORBIDDEN_KEYS.has(trimmed) ||
    FORBIDDEN_KEYS.has(trimmed.toLowerCase()) ||
    trimmed.includes("..") ||
    trimmed.includes("@") ||
    looksLikeHostPath(trimmed) ||
    !SAFE_SESSION_ID_REGEX.test(trimmed) ||
    SECRET_ID_SEGMENT_REGEX.test(trimmed) ||
    HEX_TOKEN_CHECK_REGEX.test(trimmed) ||
    redactPotentialSecrets(trimmed) !== trimmed
  ) {
    throw new SessionsValidationError(
      "Invalid session ID: must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$ and cannot contain paths, emails, prototype keys, or secrets.",
    );
  }
  return trimmed;
}

function sanitizeStoredSessionId(raw: unknown, fallbackIndex: number): string {
  if (typeof raw === "string") {
    try {
      return assertSafeUnifiedSessionId(raw);
    } catch {
      // Fall through to safe fallback.
    }
  }
  return `session-${fallbackIndex}`;
}

interface WorkingSession {
  sessionId: string;
  tool: UnifiedSessionTool;
  provider: ProviderKind;
  state: UnifiedSessionState;
  activityState: ActiveSessionStatus;
  repo: string;
  rawAccountLabel?: string;
  profileLabel?: string;
  model?: string;
  startedAt?: string;
  lastActivityMs: number;
  stopReason?: StalledStopReason;
  resetsAt?: string;
  stallDetail?: string;
  sourceAccountId?: string;
  sourcePlanGroup?: string;
  sourceConfigDir?: string;
  fallbackHandoffTarget?: UnifiedSessionHandoffTarget;
}

function sanitizeSafeSessionRepo(raw: unknown, homeDir: string): string {
  if (typeof raw !== "string" || !raw.trim()) return UNKNOWN_REPO_NAME;
  const trimmed = raw.trim();
  const base =
    trimmed.includes("/") || trimmed.includes("\\") || /^file:/i.test(trimmed)
      ? extractSafeRepoName(trimmed, homeDir)
      : sanitizeSafeRepoName(trimmed);
  if (
    base === UNKNOWN_REPO_NAME ||
    SECRET_ID_SEGMENT_REGEX.test(base) ||
    HEX_TOKEN_CHECK_REGEX.test(base)
  ) {
    return UNKNOWN_REPO_NAME;
  }
  return base;
}

function resolveBestRepoName(candidates: Array<string | undefined>, homeDir: string): string {
  for (const raw of candidates) {
    if (!raw || typeof raw !== "string" || !raw.trim()) continue;
    const trimmed = raw.trim();
    if (trimmed === "default-workspace") continue;
    const extracted = sanitizeSafeSessionRepo(trimmed, homeDir);
    if (extracted !== UNKNOWN_REPO_NAME) {
      return extracted;
    }
  }
  return UNKNOWN_REPO_NAME;
}

function findTelemetryProviderForSession(
  providers: readonly LocalProviderTelemetry[],
  tool: UnifiedSessionTool,
  sessionId: string,
  accountLabel?: string,
): LocalProviderTelemetry | undefined {
  const provider = toolToProvider(tool);
  const matchingProviderEntries = providers.filter((p) => p.provider === provider);
  if (matchingProviderEntries.length === 0) return undefined;

  const bySession = matchingProviderEntries.find((p) =>
    p.activeSessions?.some((s) => s.sessionId === sessionId),
  );
  if (bySession) return bySession;

  if (accountLabel) {
    const targetLower = accountLabel.trim().toLowerCase();
    const byLabel = matchingProviderEntries.find(
      (p) => p.label.trim().toLowerCase() === targetLower,
    );
    if (byLabel) return byLabel;
  }

  return matchingProviderEntries.length === 1 ? matchingProviderEntries[0] : undefined;
}

function matchSourceAccount(
  session: WorkingSession,
  accounts: readonly AccountRecord[],
  homeDir: string,
): AccountRecord | undefined {
  if (accounts.length === 0) return undefined;

  if (session.sourceAccountId) {
    const byId = accounts.find((a) => a.id === session.sourceAccountId);
    if (byId) return byId;
  }

  const sameProvider = accounts.filter((a) => a.provider === session.provider);
  if (sameProvider.length === 0) return undefined;

  const normSourceDir = normalizeDirComparable(session.sourceConfigDir);
  if (normSourceDir) {
    const exactDir = sameProvider.find(
      (a) => normalizeDirComparable(a.configDir) === normSourceDir,
    );
    if (exactDir) return exactDir;

    const defaultDir =
      session.tool === "claude"
        ? normalizeDirComparable(path.join(homeDir, ".claude"))
        : session.tool === "codex"
          ? normalizeDirComparable(path.join(homeDir, ".codex"))
          : session.tool === "gemini"
            ? normalizeDirComparable(path.join(homeDir, ".gemini"))
            : null;
    if (defaultDir && normSourceDir === defaultDir) {
      const hostMatch = sameProvider.find((a) => a.useHostHome === true && !a.configDir);
      if (hostMatch) return hostMatch;
    }
  }

  if (session.rawAccountLabel) {
    const rawLower = session.rawAccountLabel.trim().toLowerCase();
    const scrubbedLower = sanitizeSingleLineSessionText(session.rawAccountLabel, homeDir)
      .trim()
      .toLowerCase();
    const byLabel = sameProvider.find((a) => {
      const aRaw = a.label.trim().toLowerCase();
      const aScrub = sanitizeSingleLineSessionText(a.label, homeDir).trim().toLowerCase();
      return aRaw === rawLower || (scrubbedLower.length > 0 && aScrub === scrubbedLower);
    });
    if (byLabel) return byLabel;
  }

  if (session.sourcePlanGroup) {
    const targetPg = session.sourcePlanGroup.toLowerCase();
    const byPg = sameProvider.find(
      (a) => normalizePlanGroup(a.planGroup)?.toLowerCase() === targetPg,
    );
    if (byPg) return byPg;
  }

  if (session.state === "stalled" && session.stopReason) {
    const byHealth = sameProvider.find((a) => {
      if (session.stopReason === "auth_expired") return a.health === "auth_expired";
      if (session.stopReason === "rate_limit_weekly") return a.health === "throttled_weekly";
      if (session.stopReason === "rate_limit_burst") {
        return a.health === "throttled_burst" || a.health === "throttled_weekly";
      }
      return false;
    });
    if (byHealth) return byHealth;
  }

  const expectedAdapter =
    session.tool === "claude"
      ? "claude_cli"
      : session.tool === "codex"
        ? "codex_cli"
        : session.tool === "antigravity"
          ? "agy_cli"
          : "gemini_cli";
  const hostCli = sameProvider.find(
    (a) => a.adapterKind === expectedAdapter && (a.useHostHome === true || !a.configDir),
  );
  if (hostCli) return hostCli;

  const subAccount = sameProvider.find((a) => a.billingKind === "subscription");
  return subAccount ?? sameProvider[0];
}

function computeAlternatePlanGroupHandoffTarget(params: {
  session: WorkingSession;
  sourceAccount: AccountRecord | undefined;
  sourcePlanGroup: string | undefined;
  accounts: readonly AccountRecord[];
  preset: RoutingPreset;
  nowMs: number;
  homeDir: string;
  routerOptions?: RouterOptions;
}): UnifiedSessionHandoffTarget | undefined {
  const { session, sourceAccount, sourcePlanGroup, accounts, preset, nowMs, homeDir } = params;

  if (accounts.length === 0) {
    if (
      session.fallbackHandoffTarget &&
      (!sourcePlanGroup ||
        session.fallbackHandoffTarget.planGroup?.toLowerCase() !== sourcePlanGroup.toLowerCase())
    ) {
      return session.fallbackHandoffTarget;
    }
    return undefined;
  }

  const effectiveStopReason: StalledStopReason =
    session.state === "stalled" ? (session.stopReason ?? "rate_limit_burst") : "normal";
  const baseExclusions = computePlanGroupFailoverExclusions(
    sourceAccount,
    accounts,
    effectiveStopReason,
  );
  const excludedIds = new Set<string>(baseExclusions.excludeAccountIds);
  if (sourceAccount) {
    excludedIds.add(sourceAccount.id);
  }
  if (session.sourceAccountId) {
    excludedIds.add(session.sourceAccountId);
  }

  // Strictly exclude EVERY account sharing the normalized source planGroup across the pool.
  if (sourcePlanGroup) {
    const sourcePgLower = sourcePlanGroup.toLowerCase();
    for (const acc of accounts) {
      const accPg = normalizePlanGroup(acc.planGroup);
      if (accPg && accPg.toLowerCase() === sourcePgLower) {
        excludedIds.add(acc.id);
      }
    }
  }

  const decision = routeTask(
    [...accounts],
    {
      promptSummary:
        session.state === "stalled"
          ? `Resume stalled ${session.tool} session ${session.sessionId} in ${session.repo}`
          : `Handoff active ${session.tool} session ${session.sessionId} in ${session.repo}`,
      taskClass: "backend_implementation",
      weight: "medium",
      preset,
      excludeAccountIds: [...excludedIds].sort(),
    },
    { nowMs, ...params.routerOptions },
  );

  const selected = decision.selected;
  if (!selected) return undefined;
  if (excludedIds.has(selected.accountId)) return undefined;

  const selectedAccount = accounts.find((a) => a.id === selected.accountId);
  const selectedPlanGroup = normalizePlanGroup(selectedAccount?.planGroup);
  if (
    sourcePlanGroup &&
    selectedPlanGroup &&
    selectedPlanGroup.toLowerCase() === sourcePlanGroup.toLowerCase()
  ) {
    return undefined;
  }

  const rawPoolId =
    selected.poolId ??
    (selectedAccount ? resolveModelQuotaPool(selectedAccount, selected.modelId) : undefined);
  const selectedPoolId = rawPoolId ? normalizePoolId(rawPoolId) : undefined;

  const excludedNote = sourceAccount
    ? sourcePlanGroup
      ? `Excluded ${sourceAccount.label} and planGroup ${sourcePlanGroup}`
      : `Excluded ${sourceAccount.label}`
    : sourcePlanGroup
      ? `Excluded planGroup ${sourcePlanGroup}`
      : "Alternate pool handoff";
  const reason = sanitizeSingleLineSessionText(
    `${excludedNote}; selected ${selected.accountLabel} / ${selected.modelId}${selectedPoolId ? ` (${selectedPoolId} pool)` : ""}`,
    homeDir,
  );

  const safeSelectedAccountId = sanitizeSafeAccountId(selected.accountId, homeDir) ?? "account";
  return {
    accountId: safeSelectedAccountId,
    accountLabel:
      sanitizeSingleLineSessionText(selected.accountLabel, homeDir) || safeSelectedAccountId,
    provider: selected.provider,
    modelId: selected.modelId,
    ...(selectedPoolId ? { poolId: selectedPoolId } : {}),
    ...(selectedPlanGroup ? { planGroup: selectedPlanGroup } : {}),
    reason,
  };
}

function resolveSessionUsageFromRepo(params: {
  repo: string;
  provider: ProviderKind;
  usageByRepo: readonly RepoUsageBreakdown[];
  repoTotalSessionCount: number;
  repoProviderSessionCount: number;
}): UnifiedSessionUsageEstimate | undefined {
  const { repo, provider, usageByRepo, repoTotalSessionCount, repoProviderSessionCount } = params;
  if (!repo || repo === UNKNOWN_REPO_NAME || usageByRepo.length === 0) {
    return undefined;
  }

  const row = usageByRepo.find((r) => sanitizeSafeRepoName(r.repo) === repo);
  if (!row) return undefined;

  const shares = Array.isArray(row.byProvider) ? row.byProvider : [];
  const matchingShares = shares.filter((s) => s && s.provider === provider);

  let totalTokens = 0;
  let estimatedCostUsd = 0;
  let isSingleProviderRow = false;

  if (matchingShares.length > 0) {
    for (const share of matchingShares) {
      totalTokens += nonNegInt(share.totalTokens);
      estimatedCostUsd += nonNegFloat(share.estimatedCostUsd);
    }
    const distinctShareProviders = new Set(shares.map((s) => s.provider));
    isSingleProviderRow = distinctShareProviders.size === 1;
  } else if (
    shares.length === 0 &&
    (row.providers.length === 0 || row.providers.includes(provider))
  ) {
    totalTokens = nonNegInt(row.totalTokens);
    estimatedCostUsd = nonNegFloat(row.estimatedCostUsd);
    isSingleProviderRow = row.providers.length <= 1;
  } else {
    return undefined;
  }

  estimatedCostUsd = round4(estimatedCostUsd);
  if (totalTokens <= 0 && estimatedCostUsd <= 0) {
    return undefined;
  }

  const observedRowSessions = nonNegInt(row.sessions);
  const scope: "session" | "repo_shared" =
    isSingleProviderRow &&
    observedRowSessions === 1 &&
    repoTotalSessionCount === 1 &&
    repoProviderSessionCount === 1
      ? "session"
      : "repo_shared";

  return {
    totalTokens,
    estimatedCostUsd,
    scope,
  };
}

/**
 * Unifies active sessions (Claude Code multi-profile, Codex CLI, Antigravity Brain, Gemini CLI)
 * and stalled/recoverable sessions into a single zero-PII, planGroup-aware `UnifiedSessionsReport`.
 */
export function buildUnifiedSessionsReport(
  input: BuildUnifiedSessionsInput,
): UnifiedSessionsReport {
  const nowMs = input.nowMs ?? Date.now();
  const homeDir = input.homeDir ?? os.homedir();
  const preset: RoutingPreset = input.preset ?? "drain_first";
  const filter = assertSafeSessionFilter(input.filter ?? {});
  const accounts = input.accounts ?? [];
  const telemetry = input.telemetry;
  const providers = telemetry?.providers ?? [];

  const mergedByKey = new Map<string, WorkingSession>();
  let fallbackCounter = 0;

  // 1. Collect active sessions from telemetry.activeSessions + telemetry.providers[].activeSessions.
  const activeInputs: Array<{
    session: ActiveSessionRecord;
    providerEntry?: LocalProviderTelemetry;
  }> = [];

  for (const p of providers) {
    for (const s of p.activeSessions ?? []) {
      activeInputs.push({ session: s, providerEntry: p });
    }
  }
  for (const s of telemetry?.activeSessions ?? []) {
    activeInputs.push({
      session: s,
      providerEntry: findTelemetryProviderForSession(
        providers,
        inferToolFromActiveSession(s) ?? "claude",
        s.sessionId,
        s.accountLabel,
      ),
    });
  }

  for (const { session, providerEntry } of activeInputs) {
    if (!session || typeof session !== "object") continue;
    const tool = inferToolFromActiveSession(session);
    if (!tool) continue;

    fallbackCounter += 1;
    const safeSessionId = sanitizeStoredSessionId(session.sessionId, fallbackCounter);
    const key = `${tool}:${safeSessionId}`;
    const provider = toolToProvider(tool);
    const lastActivityMs = parseTimestampMs(session.updatedAt) ?? nowMs;
    const startedMs = parseTimestampMs(session.startedAt);
    const repo = resolveBestRepoName([session.cwd], homeDir);
    const model = sanitizeSafeModelSlug(session.model);
    const isStalledActive = session.status === "stalled";
    const profileLabel =
      providerEntry?.label ||
      (tool === "claude" && session.accountLabel ? session.accountLabel : undefined);
    const existing = mergedByKey.get(key);

    if (!existing) {
      mergedByKey.set(key, {
        sessionId: safeSessionId,
        tool,
        provider,
        state: isStalledActive ? "stalled" : "active",
        activityState: isStalledActive ? "stalled" : (session.status ?? "active"),
        repo,
        rawAccountLabel: session.accountLabel || providerEntry?.label,
        ...(profileLabel ? { profileLabel } : {}),
        ...(model ? { model } : {}),
        ...(startedMs !== undefined ? { startedAt: new Date(startedMs).toISOString() } : {}),
        lastActivityMs,
        ...(providerEntry?.accountId ? { sourceAccountId: providerEntry.accountId } : {}),
        ...(providerEntry?.planGroup
          ? { sourcePlanGroup: normalizePlanGroup(providerEntry.planGroup) }
          : {}),
        ...(providerEntry?.configDir ? { sourceConfigDir: providerEntry.configDir } : {}),
      });
    } else {
      if (existing.repo === UNKNOWN_REPO_NAME && repo !== UNKNOWN_REPO_NAME) {
        existing.repo = repo;
      }
      if (!existing.model && model) existing.model = model;
      if (!existing.profileLabel && profileLabel) existing.profileLabel = profileLabel;
      if (!existing.rawAccountLabel && (session.accountLabel || providerEntry?.label)) {
        existing.rawAccountLabel = session.accountLabel || providerEntry?.label;
      }
      if (!existing.startedAt && startedMs !== undefined) {
        existing.startedAt = new Date(startedMs).toISOString();
      }
      if (!existing.sourceAccountId && providerEntry?.accountId) {
        existing.sourceAccountId = providerEntry.accountId;
      }
      if (!existing.sourcePlanGroup && providerEntry?.planGroup) {
        existing.sourcePlanGroup = normalizePlanGroup(providerEntry.planGroup);
      }
      if (!existing.sourceConfigDir && providerEntry?.configDir) {
        existing.sourceConfigDir = providerEntry.configDir;
      }
      if (lastActivityMs > existing.lastActivityMs) {
        existing.lastActivityMs = lastActivityMs;
      }
      if (isStalledActive) {
        existing.state = "stalled";
        existing.activityState = "stalled";
      }
    }
  }

  // 2. Merge stalled sessions from telemetry.stalledSessions and recoverableStalled (favoring state: "stalled").
  const mergeStalledEntry = (entry: {
    sessionId: string;
    tool: UnifiedSessionTool;
    stopReason: StalledStopReason;
    lastActivityAt: string;
    resetsAt?: string;
    detail?: string;
    cwd?: string;
    workspaceDisplayPath?: string;
    workspaceId?: string;
    sourceAccountId?: string;
    sourceAccountLabel?: string;
    sourcePlanGroup?: string;
    fallbackHandoffTarget?: UnifiedSessionHandoffTarget;
  }): void => {
    if (entry.stopReason === "normal") return;
    fallbackCounter += 1;
    const safeSessionId = sanitizeStoredSessionId(entry.sessionId, fallbackCounter);
    const key = `${entry.tool}:${safeSessionId}`;
    const provider = toolToProvider(entry.tool);
    const lastActivityMs = parseTimestampMs(entry.lastActivityAt) ?? nowMs;
    const resetsMs = parseTimestampMs(entry.resetsAt);
    const resetsAt = resetsMs !== undefined ? new Date(resetsMs).toISOString() : undefined;
    const repo = resolveBestRepoName(
      [entry.cwd, entry.workspaceDisplayPath, entry.workspaceId],
      homeDir,
    );
    const providerEntry = findTelemetryProviderForSession(
      providers,
      entry.tool,
      safeSessionId,
      entry.sourceAccountLabel,
    );
    const existing = mergedByKey.get(key);

    if (!existing) {
      mergedByKey.set(key, {
        sessionId: safeSessionId,
        tool: entry.tool,
        provider,
        state: "stalled",
        activityState: "stalled",
        repo,
        rawAccountLabel: entry.sourceAccountLabel || providerEntry?.label,
        ...(providerEntry?.label
          ? { profileLabel: providerEntry.label }
          : entry.tool === "claude" && entry.sourceAccountLabel
            ? { profileLabel: entry.sourceAccountLabel }
            : {}),
        lastActivityMs,
        stopReason: entry.stopReason,
        ...(resetsAt ? { resetsAt } : {}),
        ...(entry.detail ? { stallDetail: entry.detail } : {}),
        sourceAccountId: entry.sourceAccountId ?? providerEntry?.accountId,
        sourcePlanGroup: normalizePlanGroup(entry.sourcePlanGroup ?? providerEntry?.planGroup),
        ...(providerEntry?.configDir ? { sourceConfigDir: providerEntry.configDir } : {}),
        ...(entry.fallbackHandoffTarget
          ? { fallbackHandoffTarget: entry.fallbackHandoffTarget }
          : {}),
      });
      return;
    }

    // Favor state: "stalled" while preserving active model/repo/profile/startedAt metadata!
    existing.state = "stalled";
    existing.activityState = "stalled";
    existing.stopReason = entry.stopReason;
    if (resetsAt) existing.resetsAt = resetsAt;
    if (entry.detail && (!existing.stallDetail || entry.sourceAccountId)) {
      existing.stallDetail = entry.detail;
    }
    if (existing.repo === UNKNOWN_REPO_NAME && repo !== UNKNOWN_REPO_NAME) {
      existing.repo = repo;
    }
    if (!existing.rawAccountLabel && (entry.sourceAccountLabel || providerEntry?.label)) {
      existing.rawAccountLabel = entry.sourceAccountLabel || providerEntry?.label;
    }
    if (!existing.profileLabel && providerEntry?.label) {
      existing.profileLabel = providerEntry.label;
    }
    if (entry.sourceAccountId) {
      existing.sourceAccountId = entry.sourceAccountId;
    } else if (!existing.sourceAccountId && providerEntry?.accountId) {
      existing.sourceAccountId = providerEntry.accountId;
    }
    const normalizedEntryPg = normalizePlanGroup(entry.sourcePlanGroup);
    if (normalizedEntryPg) {
      existing.sourcePlanGroup = normalizedEntryPg;
    } else if (!existing.sourcePlanGroup && providerEntry?.planGroup) {
      existing.sourcePlanGroup = normalizePlanGroup(providerEntry.planGroup);
    }
    if (!existing.sourceConfigDir && providerEntry?.configDir) {
      existing.sourceConfigDir = providerEntry.configDir;
    }
    if (entry.fallbackHandoffTarget && !existing.fallbackHandoffTarget) {
      existing.fallbackHandoffTarget = entry.fallbackHandoffTarget;
    }
    if (lastActivityMs > existing.lastActivityMs) {
      existing.lastActivityMs = lastActivityMs;
    }
  };

  for (const st of telemetry?.stalledSessions ?? []) {
    if (!st || typeof st !== "object") continue;
    if (!VALID_UNIFIED_SESSION_TOOLS.has(st.tool as UnifiedSessionTool)) continue;
    mergeStalledEntry({
      sessionId: st.sessionId,
      tool: st.tool as UnifiedSessionTool,
      stopReason: st.stopReason,
      lastActivityAt: st.lastActivityAt,
      resetsAt: st.resetsAt,
      detail: st.detail,
      cwd: st.cwd,
    });
  }

  for (const rec of input.recoverableStalled ?? []) {
    if (!rec || typeof rec !== "object") continue;
    if (!VALID_UNIFIED_SESSION_TOOLS.has(rec.tool as UnifiedSessionTool)) continue;
    const fallbackHandoffTarget: UnifiedSessionHandoffTarget | undefined =
      rec.recommendedAccountId && rec.recommendedProvider && rec.recommendedModelId
        ? {
            accountId: rec.recommendedAccountId,
            accountLabel: rec.recommendedAccountLabel ?? rec.recommendedAccountId,
            provider: rec.recommendedProvider,
            modelId: rec.recommendedModelId,
            ...(rec.recommendedPoolId ? { poolId: rec.recommendedPoolId } : {}),
            ...(rec.recommendedPlanGroup
              ? { planGroup: normalizePlanGroup(rec.recommendedPlanGroup) }
              : {}),
            reason: rec.failoverReason ?? "Recommended alternate failover target",
          }
        : undefined;
    mergeStalledEntry({
      sessionId: rec.sessionId,
      tool: rec.tool as UnifiedSessionTool,
      stopReason: rec.stopReason,
      lastActivityAt: rec.lastActivityAt,
      resetsAt: rec.resetsAt,
      detail: rec.detail,
      cwd: rec.cwd,
      workspaceDisplayPath: rec.workspaceDisplayPath,
      workspaceId: rec.workspaceId,
      sourceAccountId: rec.sourceAccountId,
      sourceAccountLabel: rec.sourceAccountLabel,
      sourcePlanGroup: rec.sourcePlanGroup,
      fallbackHandoffTarget,
    });
  }

  // Count unified sessions per repo & per (repo, provider) for truthful usage scope attribution.
  const repoTotalCounts = new Map<string, number>();
  const repoProviderCounts = new Map<string, number>();
  for (const ws of mergedByKey.values()) {
    repoTotalCounts.set(ws.repo, (repoTotalCounts.get(ws.repo) ?? 0) + 1);
    const rpKey = `${ws.repo}::${ws.provider}`;
    repoProviderCounts.set(rpKey, (repoProviderCounts.get(rpKey) ?? 0) + 1);
  }

  const usageByRepo = telemetry?.usageByRepo ?? [];
  const allRecords: UnifiedSessionRecord[] = [];

  for (const ws of mergedByKey.values()) {
    const sourceAccount = matchSourceAccount(ws, accounts, homeDir);
    const sourceAccountId = sourceAccount?.id ?? ws.sourceAccountId;
    const sourcePlanGroup = normalizePlanGroup(sourceAccount?.planGroup ?? ws.sourcePlanGroup);

    const ageMs = Math.max(0, nowMs - ws.lastActivityMs);
    const ageHuman = formatAgeHuman(ageMs);
    const idle =
      ws.state === "active" && (ws.activityState === "idle" || ageMs >= IDLE_THRESHOLD_MS);

    const usage = resolveSessionUsageFromRepo({
      repo: ws.repo,
      provider: ws.provider,
      usageByRepo,
      repoTotalSessionCount: repoTotalCounts.get(ws.repo) ?? 0,
      repoProviderSessionCount: repoProviderCounts.get(`${ws.repo}::${ws.provider}`) ?? 0,
    });

    const handoffTarget = computeAlternatePlanGroupHandoffTarget({
      session: ws,
      sourceAccount,
      sourcePlanGroup,
      accounts,
      preset,
      nowMs,
      homeDir,
      routerOptions: input.routerOptions,
    });

    const rawAccountLabel =
      ws.rawAccountLabel || sourceAccount?.label || defaultAccountLabelForTool(ws.tool);

    allRecords.push({
      sessionId: ws.sessionId,
      tool: ws.tool,
      provider: ws.provider,
      state: ws.state,
      activityState: ws.activityState,
      idle,
      ageMs,
      ageHuman,
      repo: ws.repo,
      accountLabel: rawAccountLabel,
      ...(ws.profileLabel ? { profileLabel: ws.profileLabel } : {}),
      ...(ws.model ? { model: ws.model } : {}),
      ...(ws.startedAt ? { startedAt: ws.startedAt } : {}),
      lastActivityAt: new Date(ws.lastActivityMs).toISOString(),
      ...(ws.state === "stalled" && ws.stopReason ? { stopReason: ws.stopReason } : {}),
      ...(ws.state === "stalled" && ws.resetsAt ? { resetsAt: ws.resetsAt } : {}),
      ...(ws.state === "stalled" && ws.stallDetail ? { stallDetail: ws.stallDetail } : {}),
      ...(usage ? { usage } : {}),
      ...(sourceAccountId ? { sourceAccountId } : {}),
      ...(sourcePlanGroup ? { sourcePlanGroup } : {}),
      ...(handoffTarget ? { handoffTarget } : {}),
      handoffCommand: `headrace handoff ${ws.sessionId}`,
    });
  }

  // Deterministic ordering: stalled first, then active non-idle, then active idle, then newest activity.
  allRecords.sort((a, b) => {
    const aRank = a.state === "stalled" ? 0 : a.idle ? 2 : 1;
    const bRank = b.state === "stalled" ? 0 : b.idle ? 2 : 1;
    if (aRank !== bRank) return aRank - bRank;
    const timeDiff = Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.tool.localeCompare(b.tool) || a.sessionId.localeCompare(b.sessionId);
  });

  // Apply validated filters.
  const filteredSessions = allRecords.filter((s) => {
    if (filter.status === "active" && s.state !== "active") return false;
    if (filter.status === "stalled" && s.state !== "stalled") return false;
    if (filter.tool && s.tool !== filter.tool) return false;
    if (filter.repo && s.repo !== filter.repo) return false;
    return true;
  });

  const byTool: Record<UnifiedSessionTool, number> = {
    claude: 0,
    codex: 0,
    antigravity: 0,
    gemini: 0,
  };
  let activeCount = 0;
  let idleCount = 0;
  let stalledCount = 0;
  const repoSet = new Set<string>();

  for (const s of filteredSessions) {
    byTool[s.tool] += 1;
    if (s.state === "stalled") stalledCount += 1;
    else {
      activeCount += 1;
      if (s.idle) idleCount += 1;
    }
    repoSet.add(s.repo);
  }

  const repos = [...repoSet].sort((a, b) => {
    if (a === UNKNOWN_REPO_NAME && b !== UNKNOWN_REPO_NAME) return 1;
    if (b === UNKNOWN_REPO_NAME && a !== UNKNOWN_REPO_NAME) return -1;
    return a.localeCompare(b);
  });

  const report: UnifiedSessionsReport = {
    schemaVersion: 1,
    capturedAt: new Date(nowMs).toISOString(),
    filter: {
      status: filter.status ?? "all",
      ...(filter.tool ? { tool: filter.tool } : {}),
      ...(filter.repo ? { repo: filter.repo } : {}),
    },
    sessions: filteredSessions,
    summary: {
      total: filteredSessions.length,
      active: activeCount,
      idle: idleCount,
      stalled: stalledCount,
      byTool,
      repos,
    },
  };

  return projectSafeUnifiedSessionsReport(report, homeDir);
}

function inferToolFromValidProvider(provider: ProviderKind): UnifiedSessionTool | undefined {
  switch (provider) {
    case "anthropic":
      return "claude";
    case "openai":
      return "codex";
    case "antigravity":
      return "antigravity";
    case "google":
      return "gemini";
    default:
      return undefined;
  }
}

function projectSafeSessionRecord(
  session: UnifiedSessionRecord,
  homeDir: string,
  index: number,
): UnifiedSessionRecord {
  const safeSessionId = sanitizeStoredSessionId(session.sessionId, index + 1);
  const safeRepo = sanitizeSafeSessionRepo(session.repo, homeDir);

  const hasValidTool =
    typeof session.tool === "string" &&
    VALID_UNIFIED_SESSION_TOOLS.has(session.tool as UnifiedSessionTool);
  const hasValidProvider =
    typeof session.provider === "string" &&
    VALID_PROVIDER_KINDS.has(session.provider as ProviderKind);
  const safeTool: UnifiedSessionTool = hasValidTool
    ? (session.tool as UnifiedSessionTool)
    : hasValidProvider
      ? (inferToolFromValidProvider(session.provider as ProviderKind) ?? "claude")
      : "claude";
  const safeProvider: ProviderKind = hasValidProvider
    ? (session.provider as ProviderKind)
    : hasValidTool
      ? toolToProvider(safeTool)
      : "custom";
  const safeState: UnifiedSessionState =
    typeof session.state === "string" &&
    VALID_UNIFIED_SESSION_STATES.has(session.state as UnifiedSessionState)
      ? (session.state as UnifiedSessionState)
      : "active";
  const safeActivityState: ActiveSessionStatus =
    typeof session.activityState === "string" &&
    VALID_ACTIVE_SESSION_STATUSES.has(session.activityState as ActiveSessionStatus)
      ? (session.activityState as ActiveSessionStatus)
      : safeState === "stalled"
        ? "stalled"
        : "active";
  const safeStopReason: StalledStopReason | undefined =
    typeof session.stopReason === "string" &&
    VALID_STALLED_STOP_REASONS.has(session.stopReason as StalledStopReason)
      ? (session.stopReason as StalledStopReason)
      : undefined;

  const safeAccountLabel =
    sanitizeSingleLineSessionText(session.accountLabel, homeDir) ||
    defaultAccountLabelForTool(safeTool);
  const safeProfileLabel = session.profileLabel
    ? sanitizeSingleLineSessionText(session.profileLabel, homeDir) || undefined
    : undefined;
  const safeModel = sanitizeSafeModelSlug(session.model);
  const safeStallDetail = session.stallDetail
    ? sanitizeSingleLineSessionText(session.stallDetail, homeDir) || undefined
    : undefined;

  const safeSourcePlanGroup = sanitizeSafePlanGroup(session.sourcePlanGroup, homeDir);
  const safeSourceAccountId = sanitizeSafeAccountId(session.sourceAccountId, homeDir);

  const safeStartedMs = parseTimestampMs(session.startedAt);
  const safeLastActivityMs = parseTimestampMs(session.lastActivityAt);
  const safeResetsMs = parseTimestampMs(session.resetsAt);
  const safeStartedAt =
    safeStartedMs !== undefined ? new Date(safeStartedMs).toISOString() : undefined;
  const safeLastActivityAt =
    safeLastActivityMs !== undefined
      ? new Date(safeLastActivityMs).toISOString()
      : new Date(0).toISOString();
  const safeResetsAt =
    safeResetsMs !== undefined ? new Date(safeResetsMs).toISOString() : undefined;

  let safeHandoffTarget: UnifiedSessionHandoffTarget | undefined;
  if (session.handoffTarget && typeof session.handoffTarget === "object") {
    const ht = session.handoffTarget;
    const safeTargetAccountId = sanitizeSafeAccountId(ht.accountId, homeDir);
    const safeTargetAccountLabel =
      sanitizeSingleLineSessionText(ht.accountLabel, homeDir) || safeTargetAccountId || "account";
    const safeTargetProvider: ProviderKind =
      typeof ht.provider === "string" && VALID_PROVIDER_KINDS.has(ht.provider as ProviderKind)
        ? (ht.provider as ProviderKind)
        : "custom";
    const safeTargetModel = sanitizeSafeModelSlug(ht.modelId) ?? "unknown";
    const safeTargetPlanGroup = sanitizeSafePlanGroup(ht.planGroup, homeDir);
    const safeTargetPoolId = sanitizeSafePoolId(ht.poolId, homeDir);
    safeHandoffTarget = {
      accountId: safeTargetAccountId ?? "account",
      accountLabel: safeTargetAccountLabel,
      provider: safeTargetProvider,
      modelId: safeTargetModel,
      ...(safeTargetPoolId ? { poolId: safeTargetPoolId } : {}),
      ...(safeTargetPlanGroup ? { planGroup: safeTargetPlanGroup } : {}),
      reason: sanitizeSingleLineSessionText(ht.reason, homeDir),
    };
  }

  let safeUsage: UnifiedSessionUsageEstimate | undefined;
  if (session.usage && typeof session.usage === "object") {
    const totalTokens = nonNegInt(session.usage.totalTokens);
    const estimatedCostUsd = round4(nonNegFloat(session.usage.estimatedCostUsd));
    if (totalTokens > 0 || estimatedCostUsd > 0) {
      safeUsage = {
        totalTokens,
        estimatedCostUsd,
        scope: session.usage.scope === "session" ? "session" : "repo_shared",
      };
    }
  }

  const safeAgeMs =
    typeof session.ageMs === "number" && Number.isFinite(session.ageMs) && session.ageMs >= 0
      ? Math.floor(session.ageMs)
      : 0;

  // Build strict whitelisted projection so `cwd`, `pid`, `diskPath`, or any stray host fields are stripped!
  return {
    sessionId: safeSessionId,
    tool: safeTool,
    provider: safeProvider,
    state: safeState,
    activityState: safeActivityState,
    idle: safeState === "active" && Boolean(session.idle),
    ageMs: safeAgeMs,
    ageHuman: sanitizeSingleLineSessionText(session.ageHuman, homeDir) || formatAgeHuman(safeAgeMs),
    repo: safeRepo,
    accountLabel: safeAccountLabel,
    ...(safeProfileLabel ? { profileLabel: safeProfileLabel } : {}),
    ...(safeModel ? { model: safeModel } : {}),
    ...(safeStartedAt ? { startedAt: safeStartedAt } : {}),
    lastActivityAt: safeLastActivityAt,
    ...(safeStopReason ? { stopReason: safeStopReason } : {}),
    ...(safeResetsAt ? { resetsAt: safeResetsAt } : {}),
    ...(safeStallDetail ? { stallDetail: safeStallDetail } : {}),
    ...(safeUsage ? { usage: safeUsage } : {}),
    ...(safeSourceAccountId ? { sourceAccountId: safeSourceAccountId } : {}),
    ...(safeSourcePlanGroup ? { sourcePlanGroup: safeSourcePlanGroup } : {}),
    ...(safeHandoffTarget ? { handoffTarget: safeHandoffTarget } : {}),
    handoffCommand: `headrace handoff ${safeSessionId}`,
  };
}

/**
 * Strips `cwd`, `pid`, `diskPath`, host paths (`file://`, `/Users/...`, `/home/...`, `C:\Users\...`),
 * emails, tokens (`hr_*`, `hrgw_*`, `sk-*`, JWTs, 32+/64-hex), UUIDs/opaque IDs in detail strings,
 * and 7-bit/8-bit ANSI control sequences from a `UnifiedSessionsReport`.
 */
export function projectSafeUnifiedSessionsReport(
  report: UnifiedSessionsReport,
  homeDir = os.homedir(),
): UnifiedSessionsReport {
  const safeSessions = (Array.isArray(report.sessions) ? report.sessions : []).map((s, idx) =>
    projectSafeSessionRecord(s, homeDir, idx),
  );

  const byTool: Record<UnifiedSessionTool, number> = {
    claude: 0,
    codex: 0,
    antigravity: 0,
    gemini: 0,
  };
  let active = 0;
  let idle = 0;
  let stalled = 0;
  const repoSet = new Set<string>();

  for (const s of safeSessions) {
    if (VALID_UNIFIED_SESSION_TOOLS.has(s.tool)) {
      byTool[s.tool] += 1;
    }
    if (s.state === "stalled") {
      stalled += 1;
    } else {
      active += 1;
      if (s.idle) idle += 1;
    }
    repoSet.add(s.repo);
  }

  const repos = [...repoSet].sort((a, b) => {
    if (a === UNKNOWN_REPO_NAME && b !== UNKNOWN_REPO_NAME) return 1;
    if (b === UNKNOWN_REPO_NAME && a !== UNKNOWN_REPO_NAME) return -1;
    return a.localeCompare(b);
  });

  const safeFilterRepo = report.filter?.repo
    ? sanitizeSafeSessionRepo(report.filter.repo, homeDir)
    : undefined;
  const safeCapturedMs = parseTimestampMs(report.capturedAt);
  const safeCapturedAt =
    safeCapturedMs !== undefined
      ? new Date(safeCapturedMs).toISOString()
      : new Date(0).toISOString();
  const safeFilterTool =
    report.filter?.tool && VALID_UNIFIED_SESSION_TOOLS.has(report.filter.tool)
      ? report.filter.tool
      : undefined;
  const safeFilterStatus =
    report.filter?.status && VALID_UNIFIED_SESSION_STATUSES.has(report.filter.status)
      ? report.filter.status
      : "all";

  return {
    schemaVersion: 1,
    capturedAt: safeCapturedAt,
    filter: {
      status: safeFilterStatus,
      ...(safeFilterTool ? { tool: safeFilterTool } : {}),
      ...(safeFilterRepo ? { repo: safeFilterRepo } : {}),
    },
    sessions: safeSessions,
    summary: {
      total: safeSessions.length,
      active,
      idle,
      stalled,
      byTool,
      repos,
    },
  };
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function padClip(raw: string, width: number): string {
  const clean = stripAnsiAndControlChars(raw).replace(/\s+/g, " ").trim();
  if (clean.length <= width) return clean.padEnd(width, " ");
  if (width <= 1) return clean.slice(0, width);
  return `${clean.slice(0, width - 1)}…`;
}

/**
 * Formats a zero-ANSI fixed-width CLI table summarizing unified active & stalled sessions.
 */
export function formatSessionsTable(report: UnifiedSessionsReport): string {
  const safe = projectSafeUnifiedSessionsReport(report);
  const filterParts = [`status=${safe.filter.status}`];
  if (safe.filter.tool) filterParts.push(`tool=${safe.filter.tool}`);
  if (safe.filter.repo) filterParts.push(`repo=${safe.filter.repo}`);

  if (safe.sessions.length === 0) {
    return `No sessions found (${filterParts.join(", ")}).\n`;
  }

  const lines: string[] = [
    `Sessions (${safe.summary.total} total: ${safe.summary.active} active, ${safe.summary.idle} idle, ${safe.summary.stalled} stalled · ${filterParts.join(", ")})`,
    `${padClip("STATE", 9)} ${padClip("TOOL", 11)} ${padClip("SESSION", 22)} ${padClip("REPO", 16)} ${padClip("MODEL", 22)} ${padClip("AGE", 8)} ${padClip("USAGE", 18)} HANDOFF`,
    "-".repeat(126),
  ];

  for (const s of safe.sessions) {
    const stateLabel = s.state === "stalled" ? "STALLED" : s.idle ? "IDLE" : "ACTIVE";
    const usageLabel = s.usage
      ? `${formatCompactTokens(s.usage.totalTokens)}/$${s.usage.estimatedCostUsd.toFixed(2)}${s.usage.scope === "repo_shared" ? " [repo]" : ""}`
      : "-";
    const handoffLabel = s.handoffTarget
      ? `${s.handoffTarget.accountLabel} / ${s.handoffTarget.modelId}`
      : "-";
    lines.push(
      `${padClip(stateLabel, 9)} ${padClip(s.tool, 11)} ${padClip(s.sessionId, 22)} ${padClip(s.repo, 16)} ${padClip(s.model ?? "-", 22)} ${padClip(s.ageHuman, 8)} ${padClip(usageLabel, 18)} ${stripAnsiAndControlChars(handoffLabel)}`,
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Formats a zero-ANSI multi-line detail view for a single `UnifiedSessionRecord` (`headrace sessions show <id>`).
 */
export function formatSessionDetail(session: UnifiedSessionRecord): string {
  const safe = projectSafeSessionRecord(session, os.homedir(), 0);
  const stateLabel =
    safe.state === "stalled"
      ? `stalled (${safe.stopReason ?? "unknown"})`
      : safe.idle
        ? `active (idle · ${safe.activityState})`
        : `active (${safe.activityState})`;

  const lines: string[] = [
    `Session:         ${safe.sessionId}`,
    `Tool / Provider: ${safe.tool} (${safe.provider})`,
    `State:           ${stateLabel}`,
    `Repo:            ${safe.repo}`,
    `Account:         ${safe.accountLabel}${safe.profileLabel && safe.profileLabel !== safe.accountLabel ? ` [profile: ${safe.profileLabel}]` : ""}`,
  ];
  if (safe.model) {
    lines.push(`Model:           ${safe.model}`);
  }
  lines.push(`Age:             ${safe.ageHuman} (last activity ${safe.lastActivityAt})`);
  if (safe.startedAt) {
    lines.push(`Started:         ${safe.startedAt}`);
  }
  if (safe.sourceAccountId || safe.sourcePlanGroup) {
    const srcParts = [
      safe.sourceAccountId ? `account=${safe.sourceAccountId}` : "",
      safe.sourcePlanGroup ? `planGroup=${safe.sourcePlanGroup}` : "",
    ].filter(Boolean);
    lines.push(`Source Pool:     ${srcParts.join(" · ")}`);
  }
  if (safe.resetsAt) {
    lines.push(`Resets At:       ${safe.resetsAt}`);
  }
  if (safe.stallDetail) {
    lines.push(`Stall Detail:    ${safe.stallDetail}`);
  }
  if (safe.usage) {
    lines.push(
      `Usage:           ${formatCompactTokens(safe.usage.totalTokens)} tokens · $${safe.usage.estimatedCostUsd.toFixed(4)} (${safe.usage.scope})`,
    );
  }
  if (safe.handoffTarget) {
    const ht = safe.handoffTarget;
    lines.push(
      `Handoff Target:  ${ht.accountLabel} (${ht.accountId}) · ${ht.provider} / ${ht.modelId}${ht.poolId ? ` [${ht.poolId}]` : ""}${ht.planGroup ? ` · planGroup=${ht.planGroup}` : ""}`,
    );
    lines.push(`Handoff Reason:  ${ht.reason}`);
  } else {
    lines.push("Handoff Target:  none available");
  }
  if (safe.handoffCommand) {
    lines.push(`Handoff Command: ${safe.handoffCommand}`);
  }

  return `${lines.join("\n")}\n`;
}
