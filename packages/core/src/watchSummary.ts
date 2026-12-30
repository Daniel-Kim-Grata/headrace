import os from "node:os";
import path from "node:path";
import type { AuthHealthSupervisorReport } from "./authHealth.js";
import type {
  AutopilotCalibrationOutcome,
  AutopilotConfig,
  AutopilotPersistedState,
  AutopilotStatusDisplayInput,
  AutopilotTickResult,
  QuotaResetTransition,
  ResetWindowRecommendation,
} from "./autopilot.js";
import type { EfficiencyReport } from "./efficiency.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import type { ScheduleRunStatus, ScheduledTaskKind, ScheduledTaskRecord } from "./types.js";

export type WatchAuthStatusLevel = "ok" | "expiring" | "alert";

export interface WatchAuthHealthSummary {
  capturedAt?: string;
  level: WatchAuthStatusLevel;
  badgeText: string;
  total: number;
  healthy: number;
  expiringSoon: number;
  authExpired: number;
  degraded: number;
  noModels: number;
  offline: number;
  actionRequiredCount: number;
  topAdvisory?: string;
}

export type WatchAutopilotWindowAction = "heavy_swarm_open" | "wait_for_reset" | "normal";

export interface WatchAutopilotSummary {
  autoCalibrateEnabled: boolean;
  resetAlertsEnabled: boolean;
  windowAction: WatchAutopilotWindowAction;
  headline: string;
  waitMinutes: number | null;
  heavyOpenCount: number;
  waitForResetCount: number;
  recentTransitionsCount: number;
  lastCalibrationOutcome?: AutopilotCalibrationOutcome;
  lastTickAt?: string | null;
}

export interface WatchScheduleItemSummary {
  id: string;
  kind: ScheduledTaskKind;
  enabled: boolean;
  cadence: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: ScheduleRunStatus | null;
  lastSkipReason?: string;
  runCount: number;
  recipeId?: string;
}

export interface WatchEfficiencySummary {
  hours: number;
  turns: number;
  totalPromptInputTokens: number;
  cacheReadTokens: number;
  cacheHitPct: number | null;
  netCacheSavingsUsd: number;
  cacheCreationOverheadUsd: number;
  estimatedUncachedWasteUsd: number;
  stickyHitRatePct: number | null;
  stickySwitches: number;
  hotspotsCount: number;
}

export interface WatchOperationsSnapshot {
  authHealth?: WatchAuthHealthSummary;
  autopilot?: WatchAutopilotSummary;
  schedules?: WatchScheduleItemSummary[];
  efficiency?: WatchEfficiencySummary;
}

export interface FormatWatchOperationsOptions {
  width?: number;
  color?: boolean;
  homeDir?: string;
}

export type WatchAutopilotSummaryInput =
  | AutopilotStatusDisplayInput
  | AutopilotTickResult
  | {
      config?: Partial<AutopilotConfig> | null;
      state?: Partial<AutopilotPersistedState> | null;
      recommendations?: readonly Partial<ResetWindowRecommendation>[] | null;
      resetTransitions?: readonly QuotaResetTransition[] | null;
    }
  | Record<string, unknown>;

const VALID_SCHEDULE_KINDS: ReadonlySet<ScheduledTaskKind> = new Set([
  "alerts_evaluate",
  "autopilot_tick",
  "diagnostic_snapshot",
  "recipe_dry_run",
  "recipe_live",
]);

const VALID_SCHEDULE_STATUSES: ReadonlySet<ScheduleRunStatus> = new Set([
  "ok",
  "skipped_headroom",
  "skipped_guardrail",
  "error",
]);

const VALID_AUTOPILOT_OUTCOMES: ReadonlySet<AutopilotCalibrationOutcome> = new Set([
  "never",
  "skipped_disabled",
  "skipped_cooldown",
  "skipped_insufficient_samples",
  "skipped_no_updates",
  "skipped_drift_guard",
  "dry_run_ready",
  "applied",
]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STRICT_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const FILE_URI_RE = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_USER_PATH_RE = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)\]}!?]+/gi;
const PRIVATE_PATH_RE = /\/private\/[^\s"'`<>|;:,)\]}!?]+/gi;
const WINDOWS_USER_PATH_RE = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)\]}!?]+/gi;
const TEMP_PATH_RE = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`<>|;:,)\]}!?]+/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UUID_RE =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const BEARER_INLINE_RE = /\bBearer\s+\S{4,}/gi;
// Unanchored secret prefixes (exact prefixes required by security invariants)
const UNANCHORED_DISTINCT_SECRET_RE =
  /(?:hrgw_[A-Za-z0-9._-]{4,}|github_pat_[A-Za-z0-9_]{4,}|glpat-[A-Za-z0-9._-]{4,}|AIza[0-9A-Za-z_-]{6,}|(?:AKIA|ASIA)[0-9A-Z]{8,}|xox[baprs]-[A-Za-z0-9_-]{4,}|ya29\.[A-Za-z0-9_.-]{4,}|xai-[A-Za-z0-9_-]{4,}|gsk_[A-Za-z0-9._-]{3,}|eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{2,}){0,2})/g;
const PREFIXED_SECRET_OR_ID_RE =
  /(?<![A-Za-z])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|org_|cus_|usr_|user_)[A-Za-z0-9._-]{3,}/gi;
const HEX_32_RE = /[0-9a-f]{32,}/gi;
const REDACTION_PLACEHOLDER_RE =
  /(?:\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_WATCH_WORDS = new Set([
  "headrace",
  "watch",
  "auth",
  "alert",
  "alerts",
  "expiring",
  "expired",
  "degraded",
  "offline",
  "healthy",
  "autopilot",
  "normal",
  "routing",
  "window",
  "heavy",
  "swarm",
  "open",
  "now",
  "wait",
  "quota",
  "reset",
  "schedule",
  "schedules",
  "enabled",
  "disabled",
  "daily",
  "every",
  "utc",
  "manual",
  "never",
  "next",
  "last",
  "run",
  "runs",
  "ok",
  "error",
  "skipped",
  "headroom",
  "guardrail",
  "recipe",
  "live",
  "dry",
  "diagnostic",
  "snapshot",
  "tick",
  "calibrate",
  "auto",
  "cache",
  "prompt",
  "efficiency",
  "sticky",
  "saved",
  "waste",
  "hit",
  "net",
  "root",
  "admin",
  "user",
  "home",
  "local",
  "custom",
  "redacted",
  "unavailable",
  "configured",
]);

const MAX_SCHEDULES_SUMMARY = 32;
const MAX_DISPLAY_SCHEDULES = 6;
const MAX_ADVISORY_CHARS = 160;
const MAX_SKIP_REASON_CHARS = 120;
const ANSI_ESC = String.fromCharCode(0x1b);

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function nonNegInt(value: unknown, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function clampPct(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10) / 10;
}

function roundUsd(value: unknown, allowNegative = false): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  const v = allowNegative ? value : Math.max(0, value);
  return Math.round(v * 10_000) / 10_000;
}

function toStrictIsoOrNull(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_ISO_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Linear-time O(n) stripper for all 7-bit ANSI (CSI/OSC/DCS/SOS/PM/APC/ESC),
 * 8-bit C1 (`0x80..0x9f`), and C0/DEL control characters.
 */
function stripAllAnsiAndControlChars(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const code = raw.charCodeAt(i);

    if (code === 0x1b) {
      const next = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        // 7-bit CSI: ESC [ [0-?]* [ -/]* [@-~]
        i += 2;
        while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
        while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
        if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
        continue;
      }
      if (next === 0x5d) {
        // 7-bit OSC: ESC ] ... (BEL | 8-bit ST 0x9c | ESC \)
        i += 2;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c === 0x07 || c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // 7-bit DCS (P), SOS (X), PM (^), APC (_)
        i += 2;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      i += next >= 0x40 && next <= 0x7e ? 2 : 1;
      continue;
    }

    if (code === 0x9b) {
      // 8-bit C1 CSI
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
      if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
      continue;
    }

    if (code === 0x9d) {
      // 8-bit C1 OSC
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      // 8-bit C1 DCS / SOS / PM / APC
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
      i += 1;
      continue;
    }

    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      i += 1;
      continue;
    }

    out += raw.charAt(i);
    i += 1;
  }
  return out;
}

interface WatchScrubContext {
  homeDirs: string[];
  tmpDirs: string[];
  osUsernames: string[];
}

function extractUsernameFromPath(dir: string | undefined): string | undefined {
  if (typeof dir !== "string" || !dir.trim()) return undefined;
  const normalized = dir.trim().replace(/[\\/]+$/, "");
  const posixMatch = /^(?:\/private)?\/(?:Users|home)\/([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (posixMatch?.[1]) return posixMatch[1].trim();
  const winMatch = /^[A-Za-z]:[\\/]Users[\\/]([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (winMatch?.[1]) return winMatch[1].trim();
  return undefined;
}

/**
 * Pure zero-I/O scrub context builder (never touches the filesystem).
 */
function buildZeroIoScrubContext(homeDir?: string): WatchScrubContext {
  const homeSet = new Set<string>();
  const tmpSet = new Set<string>();
  const userSet = new Set<string>();

  const addPathVariants = (target: Set<string>, candidate: string | undefined): void => {
    if (!candidate) return;
    const trimmed = candidate.trim().replace(/[\\/]+$/, "");
    if (!trimmed || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) return;
    const addOne = (value: string): void => {
      if (!value || value === "/" || /^[A-Za-z]:$/.test(value)) return;
      target.add(value);
      if (/^\/private\//i.test(value)) {
        const stripped = value.slice("/private".length);
        if (stripped.length > 1) target.add(stripped);
      }
    };
    const resolved = path.resolve(trimmed).replace(/[\\/]+$/, "");
    addOne(resolved);
    if (trimmed !== resolved) addOne(trimmed);
  };

  addPathVariants(homeSet, homeDir);
  try {
    addPathVariants(homeSet, os.homedir());
  } catch {
    // Ignore environments without a resolvable home directory.
  }
  try {
    addPathVariants(tmpSet, os.tmpdir());
  } catch {
    // Ignore environments without a resolvable temp directory.
  }

  try {
    const username = os.userInfo().username?.trim();
    if (username && username.length >= 3) userSet.add(username);
  } catch {
    // Ignore environments without /etc/passwd entry.
  }
  const homeUser = extractUsernameFromPath(homeDir);
  if (homeUser && homeUser.length >= 3) userSet.add(homeUser);
  try {
    const osHomeUser = extractUsernameFromPath(os.homedir());
    if (osHomeUser && osHomeUser.length >= 3) userSet.add(osHomeUser);
  } catch {
    // Ignore.
  }

  const osUsernames = [...userSet]
    .filter((u) => u.length >= 3 && !RESERVED_WATCH_WORDS.has(u.toLowerCase()))
    .sort((a, b) => b.length - a.length);

  return {
    homeDirs: [...homeSet].sort((a, b) => b.length - a.length),
    tmpDirs: [...tmpSet].sort((a, b) => b.length - a.length),
    osUsernames,
  };
}

function replaceOutsideRedactionPlaceholders(
  text: string,
  replacer: (segment: string) => string,
): string {
  let out = "";
  let lastIndex = 0;
  for (const match of text.matchAll(REDACTION_PLACEHOLDER_RE)) {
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

function scrubWithContext(raw: string, ctx: WatchScrubContext): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripAllAnsiAndControlChars(raw);

  // Redact URIs and explicit home/temp paths first
  out = out
    .replace(FILE_URI_RE, "<redacted-path>")
    .replace(WINDOWS_USER_PATH_RE, "<redacted-path>");

  for (const dir of ctx.homeDirs) {
    if (dir && dir !== "/" && dir.length > 1) {
      const privatePrefix =
        dir.startsWith("/") && !/^\/private\//i.test(dir) ? "(?:/private)?" : "";
      out = out.replace(
        new RegExp(
          `${privatePrefix}${escapeRegexLiteral(dir)}(?:(?=[\\\\/])[^\\s"'\`<>|;:,)\\]}!?]*|(?=$|[\\s"'\`<>|;:,).\\]}!?]))`,
          "gi",
        ),
        "<redacted-path>",
      );
    }
  }
  for (const tmpDir of ctx.tmpDirs) {
    if (tmpDir && tmpDir !== "/" && tmpDir.length > 1) {
      const privatePrefix =
        tmpDir.startsWith("/") && !/^\/private\//i.test(tmpDir) ? "(?:/private)?" : "";
      out = out.replace(
        new RegExp(
          `${privatePrefix}${escapeRegexLiteral(tmpDir)}(?:(?=[\\\\/])[^\\s"'\`<>|;:,)\\]}!?]*|(?=$|[\\s"'\`<>|;:,).\\]}!?]))`,
          "gi",
        ),
        "<redacted-path>",
      );
    }
  }

  out = out
    .replace(POSIX_USER_PATH_RE, "<redacted-path>")
    .replace(WINDOWS_USER_PATH_RE, "<redacted-path>")
    .replace(TEMP_PATH_RE, "<redacted-path>")
    .replace(PRIVATE_PATH_RE, "<redacted-path>")
    .replace(FILE_URI_RE, "<redacted-path>");

  out = redactPotentialSecrets(out);
  out = scrubSensitiveTelemetryText(out);

  out = out
    .replace(BEARER_INLINE_RE, "Bearer [REDACTED]")
    .replace(UNANCHORED_DISTINCT_SECRET_RE, "[REDACTED]")
    .replace(PREFIXED_SECRET_OR_ID_RE, "[REDACTED]")
    .replace(HEX_32_RE, "[REDACTED]")
    .replace(EMAIL_RE, "[redacted-email]")
    .replace(UUID_RE, "[redacted-uuid]");

  for (const username of ctx.osUsernames) {
    const boundaryRe = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegexLiteral(username)}(?![A-Za-z0-9])`,
      "gi",
    );
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(boundaryRe, "[redacted-user]"),
    );
  }

  return out.replace(/\s+/g, " ").trim();
}

/**
 * Zero-I/O, zero-PII scrubber for watch operational summaries and terminal output.
 */
export function scrubWatchSummaryText(text: string, homeDir?: string): string {
  return scrubWithContext(text, buildZeroIoScrubContext(homeDir));
}

function buildAuthBadge(counts: {
  authExpired: number;
  degraded: number;
  offline: number;
  noModels: number;
  expiringSoon: number;
}): { level: WatchAuthStatusLevel; badgeText: string } {
  const { authExpired, degraded, offline, noModels, expiringSoon } = counts;
  if (authExpired > 0 || degraded > 0 || offline > 0 || noModels > 0) {
    const parts: string[] = [];
    if (authExpired > 0) parts.push(`${authExpired} expired`);
    if (degraded > 0) parts.push(`${degraded} degraded`);
    if (offline > 0) parts.push(`${offline} offline`);
    if (noModels > 0) parts.push(`${noModels} no-models`);
    if (expiringSoon > 0) parts.push(`${expiringSoon} expiring`);
    return {
      level: "alert",
      badgeText: `AUTH ALERT: ${parts.join(" · ")}`,
    };
  }
  if (expiringSoon > 0) {
    return {
      level: "expiring",
      badgeText: `AUTH EXPIRING (${expiringSoon})`,
    };
  }
  return {
    level: "ok",
    badgeText: "AUTH OK",
  };
}

/**
 * Pure zero-I/O builder transforming an AuthHealthSupervisorReport (or gateway `/api/auth/health`
 * response) into a compact, zero-PII summary for `headrace watch`.
 */
export function summarizeAuthHealthForWatch(
  report: AuthHealthSupervisorReport | Record<string, unknown> | null | undefined,
  homeDir?: string,
): WatchAuthHealthSummary | undefined {
  if (!isPlainRecord(report)) return undefined;
  const rawSummary = report.summary;
  if (!isPlainRecord(rawSummary)) return undefined;

  const hasKnownCount =
    typeof rawSummary.total === "number" ||
    typeof rawSummary.healthy === "number" ||
    typeof rawSummary.auth_expired === "number" ||
    typeof rawSummary.authExpired === "number" ||
    typeof rawSummary.expiring_soon === "number" ||
    typeof rawSummary.expiringSoon === "number" ||
    typeof rawSummary.degraded === "number";
  if (!hasKnownCount) return undefined;

  const ctx = buildZeroIoScrubContext(homeDir);
  const healthy = nonNegInt(rawSummary.healthy);
  const expiringSoon = nonNegInt(rawSummary.expiring_soon ?? rawSummary.expiringSoon);
  const authExpired = nonNegInt(rawSummary.auth_expired ?? rawSummary.authExpired);
  const degraded = nonNegInt(rawSummary.degraded);
  const noModels = nonNegInt(rawSummary.no_models ?? rawSummary.noModels);
  const offline = nonNegInt(rawSummary.offline);
  const derivedTotal = healthy + expiringSoon + authExpired + degraded + noModels + offline;
  const total = Math.max(nonNegInt(rawSummary.total), derivedTotal);
  const derivedActionRequired = expiringSoon + authExpired + degraded + noModels + offline;
  const actionRequiredCount =
    typeof rawSummary.actionRequiredCount === "number" &&
    Number.isFinite(rawSummary.actionRequiredCount) &&
    rawSummary.actionRequiredCount >= 0
      ? Math.floor(rawSummary.actionRequiredCount)
      : derivedActionRequired;

  const { level, badgeText } = buildAuthBadge({
    authExpired,
    degraded,
    offline,
    noModels,
    expiringSoon,
  });

  const capturedAt = toStrictIsoOrNull(report.capturedAt) ?? undefined;
  let topAdvisory: string | undefined;
  if (Array.isArray(report.advisories)) {
    for (const item of report.advisories) {
      if (typeof item === "string" && item.trim()) {
        const clean = scrubWithContext(item, ctx);
        if (clean) {
          topAdvisory =
            clean.length > MAX_ADVISORY_CHARS
              ? `${clean.slice(0, MAX_ADVISORY_CHARS - 1)}…`
              : clean;
          break;
        }
      }
    }
  }

  return {
    ...(capturedAt ? { capturedAt } : {}),
    level,
    badgeText,
    total,
    healthy,
    expiringSoon,
    authExpired,
    degraded,
    noModels,
    offline,
    actionRequiredCount,
    ...(topAdvisory ? { topAdvisory } : {}),
  };
}

function buildClosedAutopilotHeadline(
  action: WatchAutopilotWindowAction,
  waitMinutes: number | null,
): string {
  if (action === "heavy_swarm_open") {
    return "Heavy swarm window open now";
  }
  if (action === "wait_for_reset" && waitMinutes !== null && waitMinutes >= 1) {
    return `Wait ${waitMinutes}m for quota reset`;
  }
  return "Normal routing window";
}

/**
 * Pure zero-I/O builder transforming an autopilot status/tick payload into a compact,
 * strictly closed-template summary (`"Heavy swarm window open now"`, `"Wait <N>m for quota reset"`,
 * or `"Normal routing window"`). Never interpolates free-form strings, emails, paths, or labels.
 */
export function summarizeAutopilotForWatch(
  input: WatchAutopilotSummaryInput | null | undefined,
  _homeDir?: string,
): WatchAutopilotSummary | undefined {
  if (!isPlainRecord(input)) return undefined;

  const rawConfig = isPlainRecord(input.config) ? input.config : null;
  const rawState = isPlainRecord(input.state) ? input.state : null;
  const rawRecs = Array.isArray(input.recommendations) ? input.recommendations : null;

  const hasValidConfig =
    rawConfig !== null &&
    (typeof rawConfig.autoCalibrateEnabled === "boolean" ||
      typeof rawConfig.resetAlertsEnabled === "boolean");
  if (!hasValidConfig && rawRecs === null) return undefined;

  let heavyOpenCount = 0;
  let waitForResetCount = 0;
  let minWaitMinutes: number | null = null;

  if (rawRecs) {
    for (const rec of rawRecs) {
      if (!isPlainRecord(rec)) continue;
      if (rec.action === "heavy_swarm_open") {
        heavyOpenCount += 1;
      } else if (rec.action === "wait_for_reset") {
        waitForResetCount += 1;
        if (
          typeof rec.waitMinutes === "number" &&
          Number.isFinite(rec.waitMinutes) &&
          rec.waitMinutes >= 1
        ) {
          const mins = Math.min(10_080, Math.max(1, Math.ceil(rec.waitMinutes)));
          if (minWaitMinutes === null || mins < minWaitMinutes) {
            minWaitMinutes = mins;
          }
        }
      }
    }
  }

  let windowAction: WatchAutopilotWindowAction = "normal";
  let waitMinutes: number | null = null;
  if (heavyOpenCount > 0) {
    windowAction = "heavy_swarm_open";
  } else if (waitForResetCount > 0 && minWaitMinutes !== null) {
    windowAction = "wait_for_reset";
    waitMinutes = minWaitMinutes;
  }

  const headline = buildClosedAutopilotHeadline(windowAction, waitMinutes);

  const recentTransitionsCount = Array.isArray(input.resetTransitions)
    ? input.resetTransitions.length
    : rawState && Array.isArray(rawState.recentResetTransitions)
      ? rawState.recentResetTransitions.length
      : 0;

  const rawInputRecord = input as Record<string, unknown>;
  const rawOutcome =
    typeof rawInputRecord.calibrationOutcome === "string"
      ? rawInputRecord.calibrationOutcome
      : rawState && typeof rawState.lastCalibrationOutcome === "string"
        ? rawState.lastCalibrationOutcome
        : undefined;
  const lastCalibrationOutcome =
    rawOutcome && VALID_AUTOPILOT_OUTCOMES.has(rawOutcome as AutopilotCalibrationOutcome)
      ? (rawOutcome as AutopilotCalibrationOutcome)
      : undefined;

  const lastTickAt = rawState ? toStrictIsoOrNull(rawState.lastTickAt) : undefined;

  return {
    autoCalibrateEnabled: rawConfig?.autoCalibrateEnabled === true,
    resetAlertsEnabled: rawConfig?.resetAlertsEnabled === true,
    windowAction,
    headline,
    waitMinutes,
    heavyOpenCount,
    waitForResetCount,
    recentTransitionsCount,
    ...(lastCalibrationOutcome ? { lastCalibrationOutcome } : {}),
    ...(lastTickAt !== undefined ? { lastTickAt } : {}),
  };
}

function formatScheduleCadence(record: Record<string, unknown>): string {
  const intervalMinutes = record.intervalMinutes;
  if (
    typeof intervalMinutes === "number" &&
    Number.isInteger(intervalMinutes) &&
    intervalMinutes >= 1
  ) {
    return `every ${intervalMinutes}m`;
  }
  const utcHour = record.utcHour;
  if (typeof utcHour === "number" && Number.isInteger(utcHour) && utcHour >= 0 && utcHour <= 23) {
    const utcMinute =
      typeof record.utcMinute === "number" &&
      Number.isInteger(record.utcMinute) &&
      record.utcMinute >= 0 &&
      record.utcMinute <= 59
        ? record.utcMinute
        : 0;
    return `daily ${String(utcHour).padStart(2, "0")}:${String(utcMinute).padStart(2, "0")} UTC`;
  }
  if (typeof record.cadence === "string" && record.cadence.trim()) {
    const matchEvery = /^every\s+(\d+)m$/i.exec(record.cadence.trim());
    if (matchEvery?.[1]) {
      const mins = Number(matchEvery[1]);
      if (Number.isInteger(mins) && mins >= 1) return `every ${mins}m`;
    }
    const matchDaily = /^daily\s+(\d{2}):(\d{2})\s+UTC$/i.exec(record.cadence.trim());
    if (matchDaily?.[1] && matchDaily[2]) {
      const h = Number(matchDaily[1]);
      const m = Number(matchDaily[2]);
      if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        return `daily ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")} UTC`;
      }
    }
  }
  return "manual";
}

/**
 * Pure zero-I/O builder summarizing schedules for `headrace watch` with full scrubbing
 * and deterministic ordering (enabled first, soonest nextRunAt first, then ID).
 */
export function summarizeSchedulesForWatch(
  schedules:
    | readonly ScheduledTaskRecord[]
    | readonly WatchScheduleItemSummary[]
    | { schedules?: readonly unknown[] }
    | null
    | undefined,
  homeDir?: string,
): WatchScheduleItemSummary[] {
  const rawList: readonly unknown[] = Array.isArray(schedules)
    ? schedules
    : isPlainRecord(schedules) && Array.isArray(schedules.schedules)
      ? schedules.schedules
      : [];

  if (rawList.length === 0) return [];
  const ctx = buildZeroIoScrubContext(homeDir);
  const items: WatchScheduleItemSummary[] = [];

  for (const raw of rawList) {
    if (!isPlainRecord(raw)) continue;
    const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
    if (
      !rawId ||
      FORBIDDEN_PROTO_KEYS.has(rawId) ||
      FORBIDDEN_PROTO_KEYS.has(rawId.toLowerCase())
    ) {
      continue;
    }
    if (typeof raw.kind !== "string" || !VALID_SCHEDULE_KINDS.has(raw.kind as ScheduledTaskKind)) {
      continue;
    }

    const safeId = scrubWithContext(rawId, ctx) || "schedule";
    const kind = raw.kind as ScheduledTaskKind;
    const enabled = raw.enabled === true;
    const cadence = formatScheduleCadence(raw);
    const nextRunAt = toStrictIsoOrNull(raw.nextRunAt);
    const lastRunAt = toStrictIsoOrNull(raw.lastRunAt);
    const lastStatus =
      typeof raw.lastStatus === "string" &&
      VALID_SCHEDULE_STATUSES.has(raw.lastStatus as ScheduleRunStatus)
        ? (raw.lastStatus as ScheduleRunStatus)
        : null;

    let lastSkipReason: string | undefined;
    if (typeof raw.lastSkipReason === "string" && raw.lastSkipReason.trim()) {
      const cleanReason = scrubWithContext(raw.lastSkipReason, ctx);
      if (cleanReason) {
        lastSkipReason =
          cleanReason.length > MAX_SKIP_REASON_CHARS
            ? `${cleanReason.slice(0, MAX_SKIP_REASON_CHARS - 1)}…`
            : cleanReason;
      }
    }

    let recipeId: string | undefined;
    if (typeof raw.recipeId === "string" && raw.recipeId.trim()) {
      const cleanRecipe = scrubWithContext(raw.recipeId, ctx);
      if (cleanRecipe) recipeId = cleanRecipe;
    }

    items.push({
      id: safeId,
      kind,
      enabled,
      cadence,
      nextRunAt,
      lastRunAt,
      lastStatus,
      ...(lastSkipReason ? { lastSkipReason } : {}),
      runCount: nonNegInt(raw.runCount),
      ...(recipeId ? { recipeId } : {}),
    });
  }

  items.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const aMs = a.nextRunAt ? Date.parse(a.nextRunAt) : Number.POSITIVE_INFINITY;
    const bMs = b.nextRunAt ? Date.parse(b.nextRunAt) : Number.POSITIVE_INFINITY;
    if (aMs !== bMs) return aMs - bMs;
    return a.id.localeCompare(b.id);
  });

  return items.slice(0, MAX_SCHEDULES_SUMMARY);
}

/**
 * Pure zero-I/O numeric summary of an EfficiencyReport (or gateway `/api/efficiency` payload).
 * Contains zero free-text fields, guaranteeing zero PII/secrets.
 */
export function summarizeEfficiencyForWatch(
  report: EfficiencyReport | Record<string, unknown> | null | undefined,
): WatchEfficiencySummary | undefined {
  if (!isPlainRecord(report)) return undefined;
  const totals = isPlainRecord(report.totals) ? report.totals : null;
  if (!totals) return undefined;

  const hasKnownMetric =
    typeof totals.turns === "number" ||
    typeof totals.totalPromptInputTokens === "number" ||
    typeof totals.cacheReadTokens === "number" ||
    typeof totals.netCacheSavingsUsd === "number";
  if (!hasKnownMetric) return undefined;

  const sticky = isPlainRecord(report.stickyRouting) ? report.stickyRouting : null;
  const rawHours = report.hours;
  const hours =
    typeof rawHours === "number" && Number.isInteger(rawHours) && rawHours >= 1 && rawHours <= 720
      ? rawHours
      : 24;

  const totalPromptInputTokens = nonNegInt(totals.totalPromptInputTokens);
  const cacheReadTokens = nonNegInt(totals.cacheReadTokens);
  let cacheHitPct = clampPct(totals.cacheHitPct);
  if (cacheHitPct === null && typeof totals.cacheHitRatio === "number") {
    cacheHitPct = clampPct(totals.cacheHitRatio * 100);
  }
  if (cacheHitPct === null && totalPromptInputTokens > 0) {
    cacheHitPct = clampPct((cacheReadTokens / totalPromptInputTokens) * 100);
  }

  let stickyHitRatePct = sticky ? clampPct(sticky.hitRatePct) : null;
  if (stickyHitRatePct === null && sticky && typeof sticky.hitRate === "number") {
    stickyHitRatePct = clampPct(sticky.hitRate * 100);
  }

  return {
    hours,
    turns: nonNegInt(totals.turns),
    totalPromptInputTokens,
    cacheReadTokens,
    cacheHitPct,
    netCacheSavingsUsd: roundUsd(totals.netCacheSavingsUsd, true),
    cacheCreationOverheadUsd: roundUsd(totals.cacheCreationOverheadUsd, false),
    estimatedUncachedWasteUsd: roundUsd(totals.estimatedUncachedWasteUsd, false),
    stickyHitRatePct,
    stickySwitches: sticky ? nonNegInt(sticky.stickySwitches) : 0,
    hotspotsCount: Array.isArray(report.hotspots) ? report.hotspots.length : 0,
  };
}

/**
 * Projects an existing `WatchOperationsSnapshot` through strict allowlists, closed-template
 * invariants, and zero-I/O scrubbing — stripping unknown/poisoned properties and any PII/secrets.
 */
export function projectSafeWatchOperationsSnapshot(
  ops: WatchOperationsSnapshot | null | undefined,
  homeDir?: string,
): WatchOperationsSnapshot {
  if (!isPlainRecord(ops)) return {};
  const ctx = buildZeroIoScrubContext(homeDir);
  const out: WatchOperationsSnapshot = {};

  if (isPlainRecord(ops.authHealth)) {
    const a = ops.authHealth;
    const healthy = nonNegInt(a.healthy);
    const expiringSoon = nonNegInt(a.expiringSoon);
    const authExpired = nonNegInt(a.authExpired);
    const degraded = nonNegInt(a.degraded);
    const noModels = nonNegInt(a.noModels);
    const offline = nonNegInt(a.offline);
    const derivedTotal = healthy + expiringSoon + authExpired + degraded + noModels + offline;
    const total = Math.max(nonNegInt(a.total), derivedTotal);
    const actionRequiredCount = Math.max(
      nonNegInt(a.actionRequiredCount),
      expiringSoon + authExpired + degraded + noModels + offline,
    );
    const { level, badgeText } = buildAuthBadge({
      authExpired,
      degraded,
      offline,
      noModels,
      expiringSoon,
    });
    const capturedAt = toStrictIsoOrNull(a.capturedAt) ?? undefined;
    const topAdvisory =
      typeof a.topAdvisory === "string" && a.topAdvisory.trim()
        ? scrubWithContext(a.topAdvisory, ctx).slice(0, MAX_ADVISORY_CHARS) || undefined
        : undefined;
    out.authHealth = {
      ...(capturedAt ? { capturedAt } : {}),
      level,
      badgeText,
      total,
      healthy,
      expiringSoon,
      authExpired,
      degraded,
      noModels,
      offline,
      actionRequiredCount,
      ...(topAdvisory ? { topAdvisory } : {}),
    };
  }

  if (isPlainRecord(ops.autopilot)) {
    const ap = ops.autopilot;
    const rawAction = ap.windowAction;
    const windowAction: WatchAutopilotWindowAction =
      rawAction === "heavy_swarm_open" || rawAction === "wait_for_reset" || rawAction === "normal"
        ? rawAction
        : "normal";
    const waitMinutes =
      windowAction === "wait_for_reset" &&
      typeof ap.waitMinutes === "number" &&
      Number.isFinite(ap.waitMinutes) &&
      ap.waitMinutes >= 1
        ? Math.min(10_080, Math.max(1, Math.ceil(ap.waitMinutes)))
        : null;
    const effectiveAction: WatchAutopilotWindowAction =
      windowAction === "wait_for_reset" && waitMinutes === null ? "normal" : windowAction;
    const lastCalibrationOutcome =
      typeof ap.lastCalibrationOutcome === "string" &&
      VALID_AUTOPILOT_OUTCOMES.has(ap.lastCalibrationOutcome as AutopilotCalibrationOutcome)
        ? (ap.lastCalibrationOutcome as AutopilotCalibrationOutcome)
        : undefined;
    const lastTickAt =
      ap.lastTickAt === null
        ? null
        : typeof ap.lastTickAt === "string"
          ? toStrictIsoOrNull(ap.lastTickAt)
          : undefined;

    out.autopilot = {
      autoCalibrateEnabled: ap.autoCalibrateEnabled === true,
      resetAlertsEnabled: ap.resetAlertsEnabled === true,
      windowAction: effectiveAction,
      headline: buildClosedAutopilotHeadline(effectiveAction, waitMinutes),
      waitMinutes,
      heavyOpenCount: nonNegInt(ap.heavyOpenCount),
      waitForResetCount: nonNegInt(ap.waitForResetCount),
      recentTransitionsCount: nonNegInt(ap.recentTransitionsCount),
      ...(lastCalibrationOutcome ? { lastCalibrationOutcome } : {}),
      ...(lastTickAt !== undefined ? { lastTickAt } : {}),
    };
  }

  if (Array.isArray(ops.schedules)) {
    out.schedules = summarizeSchedulesForWatch(ops.schedules, homeDir);
  }

  if (isPlainRecord(ops.efficiency)) {
    const e = ops.efficiency;
    const hours =
      typeof e.hours === "number" && Number.isInteger(e.hours) && e.hours >= 1 && e.hours <= 720
        ? e.hours
        : 24;
    out.efficiency = {
      hours,
      turns: nonNegInt(e.turns),
      totalPromptInputTokens: nonNegInt(e.totalPromptInputTokens),
      cacheReadTokens: nonNegInt(e.cacheReadTokens),
      cacheHitPct: clampPct(e.cacheHitPct),
      netCacheSavingsUsd: roundUsd(e.netCacheSavingsUsd, true),
      cacheCreationOverheadUsd: roundUsd(e.cacheCreationOverheadUsd, false),
      estimatedUncachedWasteUsd: roundUsd(e.estimatedUncachedWasteUsd, false),
      stickyHitRatePct: clampPct(e.stickyHitRatePct),
      stickySwitches: nonNegInt(e.stickySwitches),
      hotspotsCount: nonNegInt(e.hotspotsCount),
    };
  }

  return out;
}

// ============================================================================
// Pure ANSI-Safe Terminal Formatters (Strict SGR Closure)
// ============================================================================

function stripSgrCodes(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === ANSI_ESC && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length) {
        const ch = text[j];
        if (ch === undefined || !((ch >= "0" && ch <= "9") || ch === ";")) break;
        j += 1;
      }
      if (j < text.length && text[j] === "m") {
        i = j + 1;
        continue;
      }
    }
    out += text[i] ?? "";
    i += 1;
  }
  return out;
}

/**
 * Truncates text containing SGR sequences to `maxVisibleLen` visible characters,
 * NEVER slicing mid-escape sequence and ALWAYS closing any open SGR style with `\x1b[0m`.
 */
function truncateAnsiSafe(text: string, maxVisibleLen: number): string {
  if (maxVisibleLen <= 0) return "";
  if (stripSgrCodes(text).length <= maxVisibleLen) return text;

  const targetVisible = maxVisibleLen <= 1 ? maxVisibleLen : maxVisibleLen - 1;
  let out = "";
  let visible = 0;
  let hasOpenStyle = false;
  let i = 0;

  while (i < text.length && visible < targetVisible) {
    if (text[i] === ANSI_ESC && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length) {
        const ch = text[j];
        if (ch === undefined || !((ch >= "0" && ch <= "9") || ch === ";")) break;
        j += 1;
      }
      if (j < text.length && text[j] === "m") {
        const seq = text.slice(i, j + 1);
        out += seq;
        hasOpenStyle = seq !== `${ANSI_ESC}[0m` && seq !== `${ANSI_ESC}[m`;
        i = j + 1;
        continue;
      }
    }
    out += text[i] ?? "";
    visible += 1;
    i += 1;
  }

  if (hasOpenStyle) {
    out += `${ANSI_ESC}[0m`;
  }
  return maxVisibleLen <= 1 ? out : `${out}…`;
}

interface WatchColorPalette {
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  cyan: (s: string) => string;
  dim: (s: string) => string;
}

function makeWatchPalette(color: boolean): WatchColorPalette {
  if (!color) {
    const id = (s: string) => s;
    return { green: id, yellow: id, red: id, cyan: id, dim: id };
  }
  return {
    green: (s) => `${ANSI_ESC}[32m${s}${ANSI_ESC}[0m`,
    yellow: (s) => `${ANSI_ESC}[33m${s}${ANSI_ESC}[0m`,
    red: (s) => `${ANSI_ESC}[31m${s}${ANSI_ESC}[0m`,
    cyan: (s) => `${ANSI_ESC}[36m${s}${ANSI_ESC}[0m`,
    dim: (s) => `${ANSI_ESC}[2m${s}${ANSI_ESC}[0m`,
  };
}

function formatCompactUtcTime(iso: string | null): string {
  if (!iso || iso.length < 16) return "—";
  return `${iso.slice(11, 16)}Z`;
}

function formatSignedUsd(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return safe < 0 ? `-$${Math.abs(safe).toFixed(2)}` : `$${safe.toFixed(2)}`;
}

/**
 * Formats a compact 1-line Prompt-Cache Efficiency strip for `headrace watch` Tab 3 (`burn`).
 * Strictly closes all SGR codes and emits zero ANSI bytes when `color: false`.
 */
export function formatWatchEfficiencyStrip(
  efficiency: WatchEfficiencySummary,
  options: FormatWatchOperationsOptions = {},
): string {
  const safeOps = projectSafeWatchOperationsSnapshot({ efficiency }, options.homeDir);
  const eff = safeOps.efficiency;
  const width = Math.max(40, Math.floor(options.width ?? 104));
  const color = options.color === true;
  const p = makeWatchPalette(color);
  if (!eff) {
    return truncateAnsiSafe("  24h Prompt-Cache Efficiency: unavailable", width);
  }

  const hitText = eff.cacheHitPct !== null ? `${eff.cacheHitPct.toFixed(1)}%` : "n/a";
  const styledHit =
    eff.cacheHitPct === null
      ? p.dim(hitText)
      : eff.cacheHitPct >= 75
        ? p.green(hitText)
        : eff.cacheHitPct >= 50
          ? p.yellow(hitText)
          : p.red(hitText);

  const netText = formatSignedUsd(eff.netCacheSavingsUsd);
  const styledNet =
    eff.netCacheSavingsUsd > 0
      ? p.green(netText)
      : eff.netCacheSavingsUsd < 0
        ? p.red(netText)
        : netText;

  const wasteText = `$${eff.estimatedUncachedWasteUsd.toFixed(2)}`;
  const styledWaste = eff.estimatedUncachedWasteUsd > 0 ? p.yellow(wasteText) : wasteText;

  const stickyText =
    eff.stickyHitRatePct !== null
      ? `${eff.stickyHitRatePct.toFixed(1)}% (${eff.stickySwitches} sw)`
      : "n/a";

  const line = `  ${eff.hours}h Prompt-Cache Efficiency: hit ${styledHit}  ·  net ${styledNet}  ·  waste ${styledWaste}  ·  sticky ${stickyText}`;
  return truncateAnsiSafe(line, width);
}

/**
 * Formats the zero-PII `OPERATIONS READINESS` lines for `headrace watch` Tab 5 (`sessions`).
 * Guarantees strict SGR closure, zero ANSI bytes when `color: false`, and safe truncation
 * at narrow terminal widths (`>= 72`, and even narrower).
 */
export function formatWatchOperationsLines(
  ops: WatchOperationsSnapshot,
  options: FormatWatchOperationsOptions = {},
): string[] {
  const safe = projectSafeWatchOperationsSnapshot(ops, options.homeDir);
  const width = Math.max(40, Math.floor(options.width ?? 104));
  const color = options.color === true;
  const p = makeWatchPalette(color);
  const lines: string[] = [];

  // 1. Auth Health line
  if (safe.authHealth) {
    const a = safe.authHealth;
    const styledBadge =
      a.level === "ok"
        ? p.green(`[${a.badgeText}]`)
        : a.level === "expiring"
          ? p.yellow(`[${a.badgeText}]`)
          : p.red(`[${a.badgeText}]`);
    const countsPart = `${a.healthy}/${a.total} healthy`;
    const advPart = a.topAdvisory ? ` · ${a.topAdvisory}` : "";
    lines.push(truncateAnsiSafe(`  Auth:       ${styledBadge} ${countsPart}${advPart}`, width));
  } else {
    lines.push(truncateAnsiSafe(`  Auth:       ${p.dim("unavailable")}`, width));
  }

  // 2. Autopilot line
  if (safe.autopilot) {
    const ap = safe.autopilot;
    const styledHeadline =
      ap.windowAction === "heavy_swarm_open"
        ? p.green(ap.headline)
        : ap.windowAction === "wait_for_reset"
          ? p.yellow(ap.headline)
          : p.cyan(ap.headline);
    const calBadge = ap.autoCalibrateEnabled
      ? p.green("Auto-Calibrate: ON")
      : p.dim("Auto-Calibrate: OFF");
    const outcomePart =
      ap.lastCalibrationOutcome && ap.lastCalibrationOutcome !== "never"
        ? ` · cal=${ap.lastCalibrationOutcome}`
        : "";
    lines.push(
      truncateAnsiSafe(`  Autopilot:  ${styledHeadline}  ·  ${calBadge}${outcomePart}`, width),
    );
  } else {
    lines.push(truncateAnsiSafe(`  Autopilot:  ${p.dim("unavailable")}`, width));
  }

  // 3. Schedules lines
  if (safe.schedules === undefined) {
    lines.push(truncateAnsiSafe(`  Schedules:  ${p.dim("unavailable")}`, width));
  } else if (safe.schedules.length === 0) {
    lines.push(truncateAnsiSafe(`  Schedules:  ${p.dim("0 configured")}`, width));
  } else {
    const enabledCount = safe.schedules.filter((s) => s.enabled).length;
    lines.push(
      truncateAnsiSafe(`  Schedules:  ${enabledCount}/${safe.schedules.length} enabled`, width),
    );
    const visibleSchedules = safe.schedules.slice(0, MAX_DISPLAY_SCHEDULES);
    for (const sched of visibleSchedules) {
      const stateBadge = sched.enabled ? p.green("[ON]") : p.dim("[OFF]");
      const statusBadge =
        sched.lastStatus === "ok"
          ? p.green("ok")
          : sched.lastStatus === "error"
            ? p.red("error")
            : sched.lastStatus === "skipped_headroom" || sched.lastStatus === "skipped_guardrail"
              ? p.yellow(sched.lastStatus)
              : p.dim("never");
      const nextStr = sched.enabled ? formatCompactUtcTime(sched.nextRunAt) : "—";
      const skipPart = sched.lastSkipReason ? ` (${sched.lastSkipReason})` : "";
      lines.push(
        truncateAnsiSafe(
          `    ${stateBadge} ${sched.id} [${sched.kind}] · ${sched.cadence} · next ${nextStr} · last ${statusBadge}${skipPart}`,
          width,
        ),
      );
    }
    if (safe.schedules.length > MAX_DISPLAY_SCHEDULES) {
      lines.push(
        truncateAnsiSafe(
          `    ${p.dim(`… +${safe.schedules.length - MAX_DISPLAY_SCHEDULES} more schedule(s)`)}`,
          width,
        ),
      );
    }
  }

  // 4. Compact Efficiency line when present
  if (safe.efficiency) {
    lines.push(formatWatchEfficiencyStrip(safe.efficiency, { width, color }));
  }

  return lines;
}
