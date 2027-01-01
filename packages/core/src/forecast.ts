import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { normalizePlanGroup } from "./poolOps.js";
import { filterWindowsForPool, normalizePoolId, resolveModelQuotaPool } from "./quotaWindow.js";
import { effectiveHealthState } from "./router.js";
import { computePoolRunwayReport } from "./runway.js";
import {
  type SubscriptionCostOverrideConfig,
  type TelemetryHistoryPoint,
  type TelemetryHistoryPoolPoint,
  resolveSubscriptionMonthlyCostUsd,
} from "./telemetryHistory.js";
import type {
  AccountBillingKind,
  AccountHealthState,
  AccountRecord,
  AccountRunwayForecast,
  LocalProviderTelemetry,
  LocalTelemetrySnapshot,
  LocalUsageBreakdown,
  PoolRunwayReport,
  ProviderKind,
  QuotaWindow,
} from "./types.js";

export const DEFAULT_FORECAST_DAYS = 30;
export const MIN_FORECAST_DAYS = 7;
export const MAX_FORECAST_DAYS = 90;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MONTH_DAYS = 30;
const MAX_RECOMMENDATIONS = 16;

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_BILLING_KINDS: ReadonlySet<AccountBillingKind> = new Set([
  "subscription",
  "prepaid_credits",
  "api_payg",
  "local_free",
]);

const VALID_HEALTH_STATES: ReadonlySet<AccountHealthState> = new Set([
  "healthy",
  "degraded",
  "throttled_burst",
  "throttled_weekly",
  "auth_refreshing",
  "auth_expired",
  "circuit_open",
  "disabled",
]);

const VALID_COST_SOURCES: ReadonlySet<ForecastBillingUnit["costSource"]> = new Set([
  "configured",
  "inferred",
  "local_free",
  "api_payg",
]);

const VALID_BURN_TRENDS: ReadonlySet<ForecastBurnTrend> = new Set([
  "accelerating",
  "steady",
  "cooling",
  "idle",
]);

const VALID_TIER_STATUSES: ReadonlySet<ForecastTierStatus> = new Set([
  "right_sized",
  "under_utilized",
  "idle",
  "over_saturated",
  "payg",
  "local_free",
  "insufficient_data",
]);

const VALID_RECOMMENDATION_CODES: ReadonlySet<ForecastRecommendationCode> = new Set([
  "drain_rollover_surplus",
  "idle_subscription",
  "under_utilized_tier",
  "over_saturated_pool",
  "auth_degraded_paid",
  "right_sized_summary",
]);

const DEFAULT_FORECAST_COMMAND_HINT = "headrace autopilot status";

const ALLOWED_FORECAST_COMMAND_HINTS: ReadonlySet<string> = new Set([
  "headrace auth guide",
  "headrace profiles show default-balanced",
  "headrace profiles show surplus-drain",
  "headrace autopilot status",
  "headrace profiles list",
]);

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)]+/gi;
const PRIVATE_PATH_REGEX = /\/private\/[^\s"'`<>|;:,)]+/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)]+/gi;
const TEMP_OR_PRIVATE_PATH_REGEX = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|()[\]{}]+/gi;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{3,}/gi;
const HEADRACE_TOKEN_REGEX = /(?:(?<![A-Za-z0-9])hr_|hrgw_)[A-Za-z0-9._-]+/gi;
const SECRET_PREFIX_TOKEN_REGEX =
  /(?:(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9._-]+|(?:sk|rk|pk)_[A-Za-z0-9._-]+|hf_[A-Za-z0-9._-]+)|xox[baprs]-[A-Za-z0-9._-]+|xai-[A-Za-z0-9._-]+|gsk_[A-Za-z0-9._-]+|ya29\.[A-Za-z0-9._-]+)/gi;
const GH_TOKEN_REGEX = /(?:(?<![A-Za-z0-9])gh[pousr]_|github_pat_)[A-Za-z0-9_-]+/gi;
const GOOGLE_KEY_REGEX = /AIza[0-9A-Za-z_-]{4,}/g;
const AWS_KEY_REGEX = /(?:AKIA|ASIA)[0-9A-Z]{6,}/g;
const GLPAT_TOKEN_REGEX = /glpat-[A-Za-z0-9._-]+/gi;
const JWT_TOKEN_REGEX = /eyJ[A-Za-z0-9._-]{3,}/g;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|cus|usr|user|sub|proj|sess|workspace)_[A-Za-z0-9._-]+/gi;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const HEX_TOKEN_REGEX = /[0-9a-f]{32,}/gi;

const SECRET_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const HEX_CHECK_REGEX = /[0-9a-f]{32,}/i;
const UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_FORECAST_WORDS = new Set([
  "headrace",
  "forecast",
  "forecasts",
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "local",
  "custom",
  "other",
  "account",
  "accounts",
  "plan",
  "group",
  "pool",
  "pools",
  "unit",
  "units",
  "billing",
  "subscription",
  "subscriptions",
  "credits",
  "payg",
  "free",
  "burn",
  "rate",
  "trend",
  "accelerating",
  "steady",
  "cooling",
  "idle",
  "right",
  "sized",
  "under",
  "utilized",
  "over",
  "saturated",
  "insufficient",
  "data",
  "rollover",
  "surplus",
  "waste",
  "reset",
  "resets",
  "quota",
  "monthly",
  "daily",
  "weekly",
  "horizon",
  "days",
  "hours",
  "value",
  "cost",
  "net",
  "roi",
  "blended",
  "projected",
  "observed",
  "remaining",
  "exhaustion",
  "eta",
  "tier",
  "tiers",
  "sizing",
  "healthy",
  "degraded",
  "expired",
  "auth",
  "profiles",
  "autopilot",
  "status",
  "guide",
  "show",
  "list",
  "drain",
  "balanced",
  "conserve",
  "configured",
  "inferred",
  "info",
  "warn",
  "critical",
  "admin",
  "root",
  "user",
  "home",
  "unknown",
  "redacted",
  "default",
  "primary",
  "max",
  "pro",
  "plus",
  "ultra",
  "team",
  "api",
  "paid",
  "summary",
]);

const GENERIC_PROVIDER_USAGE_LABELS: ReadonlySet<string> = new Set([
  "",
  "anthropic",
  "claude",
  "claude code",
  "openai",
  "codex",
  "google",
  "gemini",
  "gemini cli",
  "antigravity",
  "agy",
  "local",
  "ollama",
  "openrouter",
  "custom",
  "default",
  "host",
]);

export type ForecastBurnTrend = "accelerating" | "steady" | "cooling" | "idle";

export type ForecastTierStatus =
  | "right_sized"
  | "under_utilized"
  | "idle"
  | "over_saturated"
  | "payg"
  | "local_free"
  | "insufficient_data";

export type ForecastRecommendationCode =
  | "drain_rollover_surplus"
  | "idle_subscription"
  | "under_utilized_tier"
  | "over_saturated_pool"
  | "auth_degraded_paid"
  | "right_sized_summary";

export interface ForecastBillingUnit {
  billingUnitKey: string;
  label: string;
  provider: ProviderKind;
  accountIds: string[];
  poolIds: string[];
  planName?: string;
  planGroup?: string;
  billingKind: AccountBillingKind;
  monthlyCostUsd: number;
  costSource: "configured" | "inferred" | "local_free" | "api_payg";
  health: AccountHealthState;
  observedDays7d: number;
  observedDays30d: number;
  observedDaysHorizon: number;
  observedApiValue7dUsd: number;
  observedApiValue30dUsd: number;
  observedApiValueHorizonUsd: number;
  dailyBurn7dUsd: number;
  dailyBurn30dUsd: number;
  dailyBurnHorizonUsd: number;
  projectedMonthlyApiValueUsd: number;
  projectedHorizonApiValueUsd: number;
  burnTrend: ForecastBurnTrend;
  remainingPercent: number | null;
  burnRatePctPerDay: number | null;
  exhaustionEtaHours: number | null;
  hoursUntilReset: number | null;
  projectedRolloverWastePct: number | null;
  projectedRolloverWasteUsd: number;
  roiMultiple7d: number | null;
  roiMultiple30d: number | null;
  netMonthlyValueUsd: number;
  tierStatus: ForecastTierStatus;
  sampleCount: number;
  turnsObserved: number;
}

export interface ForecastRecommendation {
  code: ForecastRecommendationCode;
  severity: "info" | "warn" | "critical";
  billingUnitKey?: string;
  provider?: ProviderKind;
  title: string;
  message: string;
  commandHint: string;
}

export interface ForecastTotals {
  billingUnitCount: number;
  paidSubscriptionCount: number;
  monthlySubscriptionCostUsd: number;
  observedApiValue7dUsd: number;
  observedApiValue30dUsd: number;
  observedApiValueHorizonUsd: number;
  projectedMonthlyApiValueUsd: number;
  projectedHorizonApiValueUsd: number;
  blendedRoiMultiple7d: number | null;
  blendedRoiMultiple30d: number | null;
  netMonthlyValueUsd: number;
  projectedRolloverWasteUsd: number;
  avgRemainingPercent: number | null;
  tierStatusCounts: Record<ForecastTierStatus, number>;
}

export interface ForecastReport {
  schemaVersion: 1;
  capturedAt: string;
  days: number;
  historySampleCount: number;
  observedDays: number;
  dataSources: {
    hasHistory: boolean;
    hasLiveTelemetry: boolean;
    hasRunway: boolean;
    accountCount: number;
  };
  totals: ForecastTotals;
  billingUnits: ForecastBillingUnit[];
  recommendations: ForecastRecommendation[];
}

export interface ComputeForecastReportInput {
  days?: number;
  accounts?: readonly AccountRecord[];
  historyPoints?: readonly TelemetryHistoryPoint[];
  telemetry?: LocalTelemetrySnapshot;
  runway?: PoolRunwayReport;
  costOverrides?: SubscriptionCostOverrideConfig;
  nowMs?: number;
  homeDir?: string;
}

export class ForecastValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForecastValidationError";
  }
}

function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const r = Math.round(value * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function finiteClampedPct(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return clampPct(raw);
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function nonNegFloat(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function finiteFloat(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return value;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function safeRealpathSync(target: string | undefined): string | undefined {
  if (typeof target !== "string" || !target.trim()) return undefined;
  try {
    return fs.realpathSync(target);
  } catch {
    return undefined;
  }
}

function extractUsernamesFromHomeDir(dir: string | undefined): string[] {
  if (typeof dir !== "string" || !dir.trim()) return [];
  const found: string[] = [];
  const normalized = dir.trim().replace(/[\\/]+$/, "");
  const posixMatch = /^(?:\/private)?\/(?:Users|home)\/([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (posixMatch?.[1]) found.push(posixMatch[1].trim());
  const winMatch = /^[A-Za-z]:[\\/]Users[\\/]([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (winMatch?.[1]) found.push(winMatch[1].trim());
  const nestedMatch = /(?:^|[\\/])(?:Users|home)[\\/]([^/\\]+)(?:$|[\\/])/i.exec(normalized);
  if (nestedMatch?.[1]) found.push(nestedMatch[1].trim());
  return found.filter((u) => u.length >= 3);
}

function resolveHostOsUsernames(homeDir: string): string[] {
  const candidates = new Set<string>();
  try {
    const u = os.userInfo().username?.trim();
    if (u && u.length >= 3) candidates.add(u);
  } catch {
    // Environments without /etc/passwd entries may throw.
  }
  for (const u of extractUsernamesFromHomeDir(homeDir)) candidates.add(u);
  for (const u of extractUsernamesFromHomeDir(safeRealpathSync(homeDir))) candidates.add(u);
  for (const u of extractUsernamesFromHomeDir(os.homedir())) candidates.add(u);

  return [...candidates]
    .filter((u) => u.length >= 3 && !RESERVED_FORECAST_WORDS.has(u.toLowerCase()))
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

/**
 * Linear-time O(n) stripper for all 7-bit CSI/OSC/DCS/SOS/PM/APC/2-byte ESC
 * sequences, 8-bit C1 sequences (`0x80..0x9f`), and C0/DEL control characters.
 */
function stripForecastAnsiAndControlChars(raw: string): string {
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
      if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // 7-bit OSC / DCS / SOS / PM / APC terminated by BEL, 8-bit ST, or ESC \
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
    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      // 8-bit C1 OSC / DCS / SOS / PM / APC terminated by ST (0x9c), BEL (0x07), or ESC \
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
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      if (code === 0x09 || code === 0x0a || code === 0x0d) {
        out += " ";
      }
      i += 1;
      continue;
    }
    out += raw[i] ?? "";
    i += 1;
  }
  return out;
}

/**
 * Strips 7-bit/8-bit ANSI & C0/C1/DEL control chars and redacts host paths,
 * `file://` URIs, OS usernames, emails, UUIDs, unanchored secret prefixes,
 * opaque account/org/user IDs, and 32+ hex tokens.
 */
export function scrubForecastText(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripForecastAnsiAndControlChars(raw);

  out = out
    .replace(FILE_URI_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>");

  const normalizeDirVariant = (value: string | undefined): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.replace(/[\\/]+$/, "");
    if (trimmed.length <= 1 || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) {
      return undefined;
    }
    return trimmed;
  };

  const homeVariants = [
    ...new Set(
      [
        homeDir,
        path.resolve(homeDir),
        safeRealpathSync(homeDir),
        os.homedir(),
        path.resolve(os.homedir()),
        safeRealpathSync(os.homedir()),
      ]
        .map(normalizeDirVariant)
        .filter((v): v is string => typeof v === "string"),
    ),
  ].sort((a, b) => b.length - a.length);

  for (const h of homeVariants) {
    const prefix = h.startsWith("/") && !/^\/private\//i.test(h) ? "(?:/private)?" : "";
    out = out.replace(
      new RegExp(`${prefix}${escapeRegex(h)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "gi"),
      "<redacted-path>",
    );
  }

  const tmpVariants = [
    ...new Set(
      [os.tmpdir(), path.resolve(os.tmpdir()), safeRealpathSync(os.tmpdir())]
        .map(normalizeDirVariant)
        .filter((v): v is string => typeof v === "string"),
    ),
  ].sort((a, b) => b.length - a.length);

  for (const t of tmpVariants) {
    const prefix = t.startsWith("/") && !/^\/private\//i.test(t) ? "(?:/private)?" : "";
    out = out.replace(
      new RegExp(`${prefix}${escapeRegex(t)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "gi"),
      "<redacted-path>",
    );
  }

  out = out
    .replace(POSIX_HOME_PATH_REGEX, "<redacted-path>")
    .replace(PRIVATE_PATH_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>")
    .replace(TEMP_OR_PRIVATE_PATH_REGEX, "<redacted-path>");

  out = redactPotentialSecrets(out)
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(SECRET_PREFIX_TOKEN_REGEX, "[REDACTED]")
    .replace(GLPAT_TOKEN_REGEX, "[REDACTED]")
    .replace(GH_TOKEN_REGEX, "[REDACTED]")
    .replace(GOOGLE_KEY_REGEX, "[REDACTED]")
    .replace(AWS_KEY_REGEX, "[REDACTED]")
    .replace(JWT_TOKEN_REGEX, "[REDACTED]")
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

function sanitizeSafeIdentifier(raw: unknown, fallback: string, homeDir: string): string {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const stripped = stripForecastAnsiAndControlChars(raw).trim();
  if (
    !stripped ||
    stripped.includes("/") ||
    stripped.includes("\\") ||
    stripped.includes("@") ||
    /^file:/i.test(stripped) ||
    SECRET_CHECK_REGEX.test(stripped) ||
    HEX_CHECK_REGEX.test(stripped) ||
    UUID_CHECK_REGEX.test(stripped) ||
    containsHostOsUsername(stripped, homeDir)
  ) {
    return fallback;
  }
  const scrubbed = scrubForecastText(stripped, homeDir)
    .replace(/[^a-zA-Z0-9._:-]/g, "_")
    .slice(0, 80);
  if (
    !scrubbed ||
    UNSAFE_KEYS.has(scrubbed) ||
    UNSAFE_KEYS.has(scrubbed.toLowerCase()) ||
    scrubbed === "." ||
    scrubbed === ".."
  ) {
    return fallback;
  }
  return scrubbed;
}

function sanitizeSafeLabel(raw: unknown, fallback: string, homeDir: string, maxLen = 80): string {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const scrubbed = scrubForecastText(raw, homeDir).slice(0, maxLen).trim();
  return scrubbed || fallback;
}

function sanitizeProvider(raw: unknown): ProviderKind {
  if (typeof raw === "string" && VALID_PROVIDERS.has(raw as ProviderKind)) {
    return raw as ProviderKind;
  }
  return "custom";
}

function sanitizeOptionalProvider(raw: unknown): ProviderKind | undefined {
  if (typeof raw === "string" && VALID_PROVIDERS.has(raw as ProviderKind)) {
    return raw as ProviderKind;
  }
  return undefined;
}

function sanitizeBillingKind(raw: unknown, provider: ProviderKind): AccountBillingKind {
  if (typeof raw === "string" && VALID_BILLING_KINDS.has(raw as AccountBillingKind)) {
    return raw as AccountBillingKind;
  }
  return provider === "local" ? "local_free" : "subscription";
}

function sanitizeHealth(raw: unknown): AccountHealthState {
  if (typeof raw === "string" && VALID_HEALTH_STATES.has(raw as AccountHealthState)) {
    return raw as AccountHealthState;
  }
  return "healthy";
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function providerDisplayName(provider: ProviderKind): string {
  switch (provider) {
    case "anthropic":
      return "Anthropic";
    case "openai":
      return "OpenAI";
    case "google":
      return "Google";
    case "antigravity":
      return "Antigravity";
    case "openrouter":
      return "OpenRouter";
    case "local":
      return "Local";
    default:
      return "Custom";
  }
}

function formatHoursShort(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "0m";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${round1(hours)}h`;
  return `${round1(hours / 24)}d`;
}

function formatSignedUsd(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  if (safe > 0) return `+$${safe.toFixed(2)}`;
  if (safe < 0) return `-$${Math.abs(safe).toFixed(2)}`;
  return "$0.00";
}

function formatUsd(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return safe < 0 ? `-$${Math.abs(safe).toFixed(2)}` : `$${safe.toFixed(2)}`;
}

/**
 * Strictly validates the forecast horizon `days` parameter (`7..90`, integer only).
 * Returns `DEFAULT_FORECAST_DAYS` (30) when `raw === undefined`.
 */
export function parseForecastDays(raw: unknown): number {
  if (raw === undefined) return DEFAULT_FORECAST_DAYS;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < MIN_FORECAST_DAYS || raw > MAX_FORECAST_DAYS) {
      throw new ForecastValidationError(
        `Invalid forecast horizon 'days': expected an integer between ${MIN_FORECAST_DAYS} and ${MAX_FORECAST_DAYS}.`,
      );
    }
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ForecastValidationError(
        `Invalid forecast horizon 'days': expected an integer between ${MIN_FORECAST_DAYS} and ${MAX_FORECAST_DAYS}.`,
      );
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(parsed) || parsed < MIN_FORECAST_DAYS || parsed > MAX_FORECAST_DAYS) {
      throw new ForecastValidationError(
        `Invalid forecast horizon 'days': expected an integer between ${MIN_FORECAST_DAYS} and ${MAX_FORECAST_DAYS}.`,
      );
    }
    return parsed;
  }
  throw new ForecastValidationError(
    `Invalid forecast horizon 'days': expected an integer between ${MIN_FORECAST_DAYS} and ${MAX_FORECAST_DAYS}.`,
  );
}

function normalizeLabelKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeCompactKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function normalizeUsageRowTo24h(row: LocalUsageBreakdown): { burnUsd: number; turns: number } {
  const rawCost = nonNegFloat(row.estimatedCostUsd);
  const rawTurns = nonNegInt(row.turns);
  if (
    typeof row.windowHours === "number" &&
    Number.isFinite(row.windowHours) &&
    row.windowHours > 24
  ) {
    const scale = 24 / row.windowHours;
    return { burnUsd: rawCost * scale, turns: Math.round(rawTurns * scale) };
  }
  return { burnUsd: rawCost, turns: rawTurns };
}

function isSubscriptionBillingKind(
  billingKind: AccountBillingKind,
  provider: ProviderKind,
): boolean {
  return billingKind !== "local_free" && billingKind !== "api_payg" && provider !== "local";
}

function resolveBillingUnitKey(params: {
  accountId: string;
  provider: ProviderKind;
  billingKind: AccountBillingKind;
  planGroup?: string;
}): string {
  if (isSubscriptionBillingKind(params.billingKind, params.provider)) {
    const normGroup = normalizePlanGroup(params.planGroup);
    if (normGroup) {
      return `plan_group:${params.provider}:${normGroup.toLowerCase()}`;
    }
  }
  return `account:${params.accountId}`;
}

function buildVirtualAccountFromProvider(
  prov: LocalProviderTelemetry,
  capturedAt: string,
  homeDir: string,
): AccountRecord {
  const safeId = sanitizeSafeIdentifier(prov.accountId, `${prov.provider}-local`, homeDir);
  const safeLabel = sanitizeSafeLabel(prov.label, safeId, homeDir);
  const safePlanGroup = normalizePlanGroup(prov.planGroup);
  return {
    id: safeId,
    label: safeLabel,
    provider: sanitizeProvider(prov.provider),
    planName:
      sanitizeSafeLabel(
        prov.planTier ?? prov.subscriptionType,
        "local-subscription",
        homeDir,
        64,
      ) || "local-subscription",
    ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
    billingKind: prov.provider === "local" ? "local_free" : "subscription",
    adapterKind: prov.adapterKind,
    ...(prov.quotaPools ? { quotaPools: prov.quotaPools } : {}),
    models: Array.isArray(prov.models) ? [...prov.models] : [],
    maxConcurrency: 2,
    activeTasks: 0,
    zeroDataRetention: false,
    allowedTrustTiers: ["public", "private"],
    health: "healthy",
    reliabilityScore: 0.95,
    quota: {
      capturedAt,
      source: "local_telemetry",
      windows: Array.isArray(prov.windows) ? prov.windows.map((w) => ({ ...w })) : [],
    },
  };
}

function lookupOverridePriority(
  member: Pick<
    TelemetryHistoryPoolPoint,
    "accountId" | "provider" | "planName" | "planGroup" | "billingKind"
  >,
  overrides?: SubscriptionCostOverrideConfig,
): number {
  if (!overrides) return 3;
  if (overrides.byAccountId && Object.hasOwn(overrides.byAccountId, member.accountId)) {
    return 0;
  }
  const normGroup = normalizePlanGroup(member.planGroup)?.toLowerCase();
  if (normGroup && overrides.byPlanGroup) {
    for (const k of Object.keys(overrides.byPlanGroup)) {
      if (k.toLowerCase() === normGroup) return 1;
    }
  }
  if (
    overrides.byProvider &&
    Object.hasOwn(overrides.byProvider as Record<string, unknown>, member.provider)
  ) {
    return 2;
  }
  return 3;
}

function healthSeverityRank(health: AccountHealthState): number {
  switch (health) {
    case "auth_expired":
      return 6;
    case "auth_refreshing":
      return 5;
    case "throttled_weekly":
      return 4;
    case "throttled_burst":
      return 3;
    case "circuit_open":
      return 2;
    case "degraded":
      return 1;
    case "disabled":
      return 7;
    default:
      return 0;
  }
}

interface BillingUnitDraft {
  billingUnitKey: string;
  provider: ProviderKind;
  billingKind: AccountBillingKind;
  planGroup?: string;
  planName?: string;
  label?: string;
  accounts: AccountRecord[];
  accountIdSet: Set<string>;
  poolIdSet: Set<string>;
  costCandidates: Array<{
    accountId: string;
    provider: ProviderKind;
    planName?: string;
    planGroup?: string;
    billingKind: AccountBillingKind;
  }>;
  historySamples: Array<{
    tsMs: number;
    utcDay: string;
    pool: TelemetryHistoryPoolPoint;
  }>;
  liveBurn24hUsd: number;
  liveTurns24h: number;
  runwayEntries: AccountRunwayForecast[];
}

function inferCycleFractionOfMonth(
  windowDurationHours: number | null,
  hoursUntilReset: number | null,
  latestPool?: TelemetryHistoryPoolPoint,
): number {
  if (
    windowDurationHours !== null &&
    Number.isFinite(windowDurationHours) &&
    windowDurationHours > 0
  ) {
    const frac = windowDurationHours / (MONTH_DAYS * 24);
    return Math.max(5 / (MONTH_DAYS * 24), Math.min(1, frac));
  }
  if (
    hoursUntilReset !== null &&
    hoursUntilReset <= 6 &&
    latestPool &&
    latestPool.weeklyRemainingPercent === undefined &&
    latestPool.burstRemainingPercent !== undefined &&
    latestPool.burstRemainingPercent !== null
  ) {
    return 5 / (MONTH_DAYS * 24);
  }
  if (hoursUntilReset !== null && hoursUntilReset > 7 * 24) {
    const cycleDays = Math.min(MONTH_DAYS, Math.ceil(hoursUntilReset / 24));
    return cycleDays / MONTH_DAYS;
  }
  return 7 / MONTH_DAYS;
}

function aggregateWindowMetrics(
  samples: readonly { tsMs: number; utcDay: string; pool: TelemetryHistoryPoolPoint }[],
  sinceMs: number,
  untilMs: number,
  windowDays: number,
  todayUtc: string,
  liveBurn24hUsd: number,
  liveTurns24h: number,
  includeLiveToday: boolean,
): {
  observedDays: number;
  observedApiValueUsd: number;
  dailyBurnUsd: number;
  turnsObserved: number;
  dayTotals: Map<string, number>;
  sampleCount: number;
} {
  // Peak burn per (pool.key, utcDay) so 5-min rolling snapshots are never double-counted,
  // while dual pools (e.g. Antigravity gemini + 3p) ARE summed within the same billing unit.
  const poolDayPeakBurn = new Map<string, number>();
  const poolDayPeakTurns = new Map<string, number>();
  const utcDays = new Set<string>();
  let sampleCount = 0;

  for (const s of samples) {
    if (s.tsMs < sinceMs || s.tsMs > untilMs) continue;
    sampleCount += 1;
    utcDays.add(s.utcDay);
    const pdKey = `${s.pool.key}\0${s.utcDay}`;
    poolDayPeakBurn.set(
      pdKey,
      Math.max(poolDayPeakBurn.get(pdKey) ?? 0, nonNegFloat(s.pool.burnUsd24h)),
    );
    poolDayPeakTurns.set(
      pdKey,
      Math.max(poolDayPeakTurns.get(pdKey) ?? 0, nonNegInt(s.pool.turns24h)),
    );
  }

  const rawDayTotals = new Map<string, number>();
  for (const [pdKey, val] of poolDayPeakBurn.entries()) {
    const sep = pdKey.indexOf("\0");
    const utcDay = sep >= 0 ? pdKey.slice(sep + 1) : pdKey;
    rawDayTotals.set(utcDay, (rawDayTotals.get(utcDay) ?? 0) + val);
  }

  const rawDayTurns = new Map<string, number>();
  for (const [pdKey, val] of poolDayPeakTurns.entries()) {
    const sep = pdKey.indexOf("\0");
    const utcDay = sep >= 0 ? pdKey.slice(sep + 1) : pdKey;
    rawDayTurns.set(utcDay, (rawDayTurns.get(utcDay) ?? 0) + val);
  }

  if (includeLiveToday && (liveBurn24hUsd > 0 || liveTurns24h > 0)) {
    utcDays.add(todayUtc);
    rawDayTotals.set(todayUtc, Math.max(rawDayTotals.get(todayUtc) ?? 0, liveBurn24hUsd));
    rawDayTurns.set(todayUtc, Math.max(rawDayTurns.get(todayUtc) ?? 0, liveTurns24h));
  }

  // Keep at most the most recent `windowDays` UTC calendar dates so a rolling W*24h
  // boundary never sums W+1 calendar dates while dividing by W.
  const keptDays = [...utcDays].sort((a, b) => a.localeCompare(b)).slice(-windowDays);
  const dayTotals = new Map<string, number>();
  let observedApiValueRaw = 0;
  let turnsObserved = 0;
  for (const d of keptDays) {
    const v = rawDayTotals.get(d) ?? 0;
    dayTotals.set(d, v);
    observedApiValueRaw += v;
    turnsObserved += rawDayTurns.get(d) ?? 0;
  }

  const observedDays = keptDays.length;
  const dailyBurnRaw = observedDays > 0 ? observedApiValueRaw / observedDays : 0;

  return {
    observedDays,
    observedApiValueUsd: round2(observedApiValueRaw),
    dailyBurnUsd: round2(dailyBurnRaw),
    turnsObserved,
    dayTotals,
    sampleCount,
  };
}

function classifyBurnTrend(params: {
  observedDays7d: number;
  observedDays30d: number;
  observedApiValue7dUsd: number;
  observedApiValue30dUsd: number;
  dailyBurn7dUsd: number;
  dailyBurn30dUsd: number;
  dayTotals7d: ReadonlyMap<string, number>;
}): ForecastBurnTrend {
  const {
    observedDays7d,
    observedDays30d,
    observedApiValue7dUsd,
    observedApiValue30dUsd,
    dailyBurn7dUsd,
    dailyBurn30dUsd,
    dayTotals7d,
  } = params;

  if (dailyBurn7dUsd <= 0.01 && dailyBurn30dUsd <= 0.01) {
    return "idle";
  }
  if (dailyBurn7dUsd <= 0.01 && dailyBurn30dUsd > 0.01) {
    return "cooling";
  }

  if (observedDays30d > observedDays7d) {
    const priorDays = observedDays30d - observedDays7d;
    const priorValue = Math.max(0, observedApiValue30dUsd - observedApiValue7dUsd);
    const priorDaily = priorDays > 0 ? priorValue / priorDays : 0;
    if (priorDaily <= 0.01) {
      return "accelerating";
    }
    const ratio = dailyBurn7dUsd / priorDaily;
    if (ratio >= 1.2) return "accelerating";
    if (ratio <= 0.8) return "cooling";
    return "steady";
  }

  // All observed days fall within 7d: compare recent half vs earlier half if >= 2 days exist.
  const sortedDays = [...dayTotals7d.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  if (sortedDays.length >= 2) {
    const mid = Math.floor(sortedDays.length / 2);
    const earlier = sortedDays.slice(0, mid);
    const recent = sortedDays.slice(mid);
    const earlierAvg = earlier.reduce((acc, [, v]) => acc + v, 0) / Math.max(1, earlier.length);
    const recentAvg = recent.reduce((acc, [, v]) => acc + v, 0) / Math.max(1, recent.length);
    if (earlierAvg <= 0.01 && recentAvg > 0.01) return "accelerating";
    if (earlierAvg > 0.01) {
      const ratio = recentAvg / earlierAvg;
      if (ratio >= 1.2) return "accelerating";
      if (ratio <= 0.8) return "cooling";
    }
  }

  return "steady";
}

function emptyTierStatusCounts(): Record<ForecastTierStatus, number> {
  return {
    right_sized: 0,
    under_utilized: 0,
    idle: 0,
    over_saturated: 0,
    payg: 0,
    local_free: 0,
    insufficient_data: 0,
  };
}

/**
 * Computes a multi-subscription burn-rate forecast, rollover waste estimate,
 * and tier-sizing optimization report aggregated strictly by billing unit
 * (`planGroup` when present on subscription accounts, else `accountId`).
 */
export function computeForecastReport(input: ComputeForecastReportInput = {}): ForecastReport {
  const days = parseForecastDays(input.days);
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const capturedAt = new Date(nowMs).toISOString();
  const todayUtc = capturedAt.slice(0, 10);
  const homeDir = input.homeDir ?? os.homedir();

  const rawAccounts = Array.isArray(input.accounts) ? [...input.accounts] : [];
  const telemetry = input.telemetry;
  const effectiveAccounts: AccountRecord[] =
    rawAccounts.length > 0
      ? rawAccounts
      : (telemetry?.providers ?? [])
          .filter((p) => p && (p.authenticated || p.provider === "local"))
          .map((p) => buildVirtualAccountFromProvider(p, capturedAt, homeDir));

  const runway: PoolRunwayReport | undefined =
    input.runway ??
    (effectiveAccounts.length > 0 || telemetry
      ? computePoolRunwayReport({ accounts: effectiveAccounts, telemetry, nowMs })
      : undefined);

  const maxLookbackDays = Math.max(days, MONTH_DAYS);
  const untilMs = nowMs + 5 * MINUTE_MS;
  const sinceMaxMs = nowMs - maxLookbackDays * DAY_MS;

  const sortedHistory = (Array.isArray(input.historyPoints) ? input.historyPoints : [])
    .map((pt, idx) => ({ pt, tsMs: parseTimestampMs(pt?.timestamp) ?? Number.NaN, idx }))
    .filter(
      (entry) => Number.isFinite(entry.tsMs) && entry.tsMs >= sinceMaxMs && entry.tsMs <= untilMs,
    )
    .sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.idx - b.idx));

  // Build billing-unit drafts, ensuring accounts sharing a `planGroup` (or pools sharing
  // an `accountId`, such as Antigravity `gemini` + `3p`) collapse into a single billing unit.
  const drafts = new Map<string, BillingUnitDraft>();
  const accountIdToUnitKey = new Map<string, string>();

  const ensureDraft = (params: {
    unitKey: string;
    provider: ProviderKind;
    billingKind: AccountBillingKind;
    planGroup?: string;
    planName?: string;
    label?: string;
  }): BillingUnitDraft => {
    let draft = drafts.get(params.unitKey);
    if (!draft) {
      draft = {
        billingUnitKey: params.unitKey,
        provider: params.provider,
        billingKind: params.billingKind,
        ...(params.planGroup ? { planGroup: params.planGroup } : {}),
        ...(params.planName ? { planName: params.planName } : {}),
        ...(params.label ? { label: params.label } : {}),
        accounts: [],
        accountIdSet: new Set<string>(),
        poolIdSet: new Set<string>(),
        costCandidates: [],
        historySamples: [],
        liveBurn24hUsd: 0,
        liveTurns24h: 0,
        runwayEntries: [],
      };
      drafts.set(params.unitKey, draft);
    } else {
      if (!draft.planGroup && params.planGroup) draft.planGroup = params.planGroup;
      if (!draft.planName && params.planName) draft.planName = params.planName;
      if (!draft.label && params.label) draft.label = params.label;
    }
    return draft;
  };

  // Pass 1: Register live/configured accounts (authoritative billingKind & planGroup).
  for (const acc of effectiveAccounts) {
    const provider = sanitizeProvider(acc.provider);
    const billingKind = sanitizeBillingKind(acc.billingKind, provider);
    const safeAccountId = sanitizeSafeIdentifier(acc.id, `${provider}-account`, homeDir);
    const safePlanGroup = normalizePlanGroup(acc.planGroup);
    const safePlanName = acc.planName
      ? sanitizeSafeLabel(acc.planName, "", homeDir, 64) || undefined
      : undefined;
    const unitKey = resolveBillingUnitKey({
      accountId: safeAccountId,
      provider,
      billingKind,
      planGroup: safePlanGroup,
    });
    const draft = ensureDraft({
      unitKey,
      provider,
      billingKind,
      planGroup: safePlanGroup,
      planName: safePlanName,
      label: safePlanGroup
        ? `${providerDisplayName(provider)} (${safePlanGroup})`
        : sanitizeSafeLabel(acc.label, safeAccountId, homeDir),
    });
    draft.accounts.push(acc);
    draft.accountIdSet.add(safeAccountId);
    accountIdToUnitKey.set(acc.id, unitKey);
    accountIdToUnitKey.set(safeAccountId, unitKey);
    draft.costCandidates.push({
      accountId: safeAccountId,
      provider,
      planName: safePlanName,
      planGroup: safePlanGroup,
      billingKind,
    });
    if (acc.quotaPools && typeof acc.quotaPools === "object") {
      for (const rawPoolId of Object.keys(acc.quotaPools)) {
        const pid = normalizePoolId(rawPoolId);
        if (pid) draft.poolIdSet.add(pid);
      }
    }
    for (const w of acc.quota?.windows ?? []) {
      const pid = normalizePoolId(w.poolId);
      if (pid) draft.poolIdSet.add(pid);
    }
  }

  // Pass 2: Pre-scan history points for planGroup associations on historical-only accounts.
  for (const entry of sortedHistory) {
    for (const pool of entry.pt.pools ?? []) {
      if (!pool || typeof pool !== "object") continue;
      const provider = sanitizeProvider(pool.provider);
      const billingKind = sanitizeBillingKind(pool.billingKind, provider);
      const safeAccountId = sanitizeSafeIdentifier(pool.accountId, `${provider}-account`, homeDir);
      const safePlanGroup = normalizePlanGroup(pool.planGroup);
      if (
        !accountIdToUnitKey.has(pool.accountId) &&
        !accountIdToUnitKey.has(safeAccountId) &&
        safePlanGroup &&
        isSubscriptionBillingKind(billingKind, provider)
      ) {
        const unitKey = resolveBillingUnitKey({
          accountId: safeAccountId,
          provider,
          billingKind,
          planGroup: safePlanGroup,
        });
        accountIdToUnitKey.set(pool.accountId, unitKey);
        accountIdToUnitKey.set(safeAccountId, unitKey);
      }
    }
  }

  // Pass 3: Attach history pool samples to their canonical billing unit.
  const overallHistoryDays = new Set<string>();
  for (const entry of sortedHistory) {
    const utcDay = new Date(entry.tsMs).toISOString().slice(0, 10);
    overallHistoryDays.add(utcDay);
    for (const pool of entry.pt.pools ?? []) {
      if (!pool || typeof pool !== "object") continue;
      const provider = sanitizeProvider(pool.provider);
      const billingKind = sanitizeBillingKind(pool.billingKind, provider);
      const safeAccountId = sanitizeSafeIdentifier(pool.accountId, `${provider}-account`, homeDir);
      const safePlanGroup = normalizePlanGroup(pool.planGroup);
      const safePlanName = pool.planName
        ? sanitizeSafeLabel(pool.planName, "", homeDir, 64) || undefined
        : undefined;
      const unitKey =
        accountIdToUnitKey.get(pool.accountId) ??
        accountIdToUnitKey.get(safeAccountId) ??
        resolveBillingUnitKey({
          accountId: safeAccountId,
          provider,
          billingKind,
          planGroup: safePlanGroup,
        });
      accountIdToUnitKey.set(pool.accountId, unitKey);
      accountIdToUnitKey.set(safeAccountId, unitKey);

      const draft = ensureDraft({
        unitKey,
        provider,
        billingKind,
        planGroup: safePlanGroup,
        planName: safePlanName,
        label: safePlanGroup
          ? `${providerDisplayName(provider)} (${safePlanGroup})`
          : sanitizeSafeLabel(pool.label, safeAccountId, homeDir),
      });
      draft.accountIdSet.add(safeAccountId);
      const pid = normalizePoolId(pool.poolId);
      if (pid) draft.poolIdSet.add(pid);
      draft.costCandidates.push({
        accountId: safeAccountId,
        provider,
        planName: safePlanName,
        planGroup: safePlanGroup,
        billingKind,
      });
      draft.historySamples.push({ tsMs: entry.tsMs, utcDay, pool });
    }
  }

  // Pass 4: Attach live 24h local telemetry usage rows (attributed at most once).
  const usageRows: LocalUsageBreakdown[] =
    telemetry && Array.isArray(telemetry.usageByModel) && telemetry.usageByModel.length > 0
      ? telemetry.usageByModel
      : (telemetry?.providers ?? []).flatMap((p) => p?.usage ?? []);

  if (usageRows.length > 0 && drafts.size > 0) {
    const draftsByProvider = new Map<ProviderKind, BillingUnitDraft[]>();
    for (const draft of drafts.values()) {
      const list = draftsByProvider.get(draft.provider);
      if (list) list.push(draft);
      else draftsByProvider.set(draft.provider, [draft]);
    }

    for (const row of usageRows) {
      if (!row || typeof row !== "object") continue;
      const provider = sanitizeProvider(row.provider);
      const candidates = draftsByProvider.get(provider);
      if (!candidates || candidates.length === 0) continue;

      const rowLabelNorm = normalizeLabelKey(row.accountLabel ?? "");
      const rowLabelCompact = normalizeCompactKey(row.accountLabel ?? "");
      let chosen: BillingUnitDraft | undefined;

      if (rowLabelNorm.length > 0) {
        chosen = candidates.find((d) => {
          for (const acc of d.accounts) {
            const idNorm = normalizeLabelKey(acc.id);
            const lblNorm = normalizeLabelKey(acc.label);
            if (
              rowLabelNorm === idNorm ||
              rowLabelNorm === lblNorm ||
              (rowLabelCompact.length >= 3 &&
                (rowLabelCompact === normalizeCompactKey(acc.id) ||
                  rowLabelCompact === normalizeCompactKey(acc.label)))
            ) {
              return true;
            }
          }
          for (const id of d.accountIdSet) {
            if (
              rowLabelNorm === normalizeLabelKey(id) ||
              (rowLabelCompact.length >= 3 && rowLabelCompact === normalizeCompactKey(id))
            ) {
              return true;
            }
          }
          return false;
        });
      }

      if (!chosen) {
        if (candidates.length === 1) {
          chosen = candidates[0];
        } else if (GENERIC_PROVIDER_USAGE_LABELS.has(rowLabelNorm)) {
          chosen = [...candidates].sort((a, b) => {
            const aPayg = a.billingKind === "api_payg" ? 1 : 0;
            const bPayg = b.billingKind === "api_payg" ? 1 : 0;
            if (aPayg !== bPayg) return aPayg - bPayg;
            return a.billingUnitKey.localeCompare(b.billingUnitKey);
          })[0];
        }
      }

      if (!chosen) continue;
      const norm = normalizeUsageRowTo24h(row);
      chosen.liveBurn24hUsd += norm.burnUsd;
      chosen.liveTurns24h += norm.turns;
      if (chosen.accounts.length > 0 && row.model) {
        const matchedAcc = chosen.accounts[0];
        if (matchedAcc) {
          const resolvedPid = resolveModelQuotaPool(matchedAcc, row.model);
          if (resolvedPid) chosen.poolIdSet.add(resolvedPid);
        }
      }
    }
  }

  // Pass 5: Attach PoolRunwayReport entries to their billing unit.
  if (runway && Array.isArray(runway.entries)) {
    for (const rEntry of runway.entries) {
      if (!rEntry || typeof rEntry !== "object") continue;
      const provider = sanitizeProvider(rEntry.provider);
      const billingKind = sanitizeBillingKind(rEntry.billingKind, provider);
      const safeAccId = sanitizeSafeIdentifier(rEntry.accountId, `${provider}-account`, homeDir);
      const safePlanGroup = normalizePlanGroup(rEntry.planGroup);
      const unitKey =
        accountIdToUnitKey.get(rEntry.accountId) ??
        accountIdToUnitKey.get(safeAccId) ??
        resolveBillingUnitKey({
          accountId: safeAccId,
          provider,
          billingKind,
          planGroup: safePlanGroup,
        });
      const draft = drafts.get(unitKey);
      if (draft) {
        draft.runwayEntries.push(rEntry);
        const pid = normalizePoolId(rEntry.poolId);
        if (pid) draft.poolIdSet.add(pid);
      }
    }
  }

  const since7dMs = nowMs - 7 * DAY_MS;
  const since30dMs = nowMs - MONTH_DAYS * DAY_MS;
  const sinceHorizonMs = nowMs - days * DAY_MS;

  const billingUnits: ForecastBillingUnit[] = [];
  const authDegradedUnits = new Set<string>();
  const allObservedDays = new Set<string>(overallHistoryDays);

  for (const draft of [...drafts.values()].sort((a, b) =>
    a.billingUnitKey.localeCompare(b.billingUnitKey),
  )) {
    // 1. Resolve single monthly subscription cost for this billing unit (NEVER double-billed!).
    const uniqueCostCandidates = draft.costCandidates.filter(
      (c, idx, arr) =>
        arr.findIndex(
          (o) =>
            o.accountId === c.accountId && o.planGroup === c.planGroup && o.planName === c.planName,
        ) === idx,
    );
    const rankedCostCandidates = [...uniqueCostCandidates].sort((a, b) => {
      const pa = lookupOverridePriority(a, input.costOverrides);
      const pb = lookupOverridePriority(b, input.costOverrides);
      if (pa !== pb) return pa - pb;
      const ca = resolveSubscriptionMonthlyCostUsd(a, input.costOverrides).monthlyUsd;
      const cb = resolveSubscriptionMonthlyCostUsd(b, input.costOverrides).monthlyUsd;
      if (cb !== ca) return cb - ca;
      return a.accountId.localeCompare(b.accountId);
    });
    const bestCostMember = rankedCostCandidates[0] ?? {
      accountId: [...draft.accountIdSet][0] ?? "unknown",
      provider: draft.provider,
      planName: draft.planName,
      planGroup: draft.planGroup,
      billingKind: draft.billingKind,
    };
    const resolvedCost = resolveSubscriptionMonthlyCostUsd(bestCostMember, input.costOverrides);
    const monthlyCostUsd = round2(nonNegFloat(resolvedCost.monthlyUsd));
    const costSource = resolvedCost.costSource;

    // 2. Summarize health across member accounts.
    let unitHealth: AccountHealthState = "healthy";
    let hasAuthDegraded = false;
    if (draft.accounts.length > 0) {
      const states = draft.accounts.map((acc) => effectiveHealthState(acc, nowMs));
      for (const st of states) {
        if (st === "auth_expired" || st === "auth_refreshing") {
          hasAuthDegraded = true;
        }
      }
      if (states.some((s) => s === "healthy")) {
        unitHealth = "healthy";
      } else {
        unitHealth =
          [...states].sort((a, b) => healthSeverityRank(b) - healthSeverityRank(a))[0] ?? "healthy";
      }
    } else if (draft.runwayEntries.length > 0) {
      const states = draft.runwayEntries.map((r) => sanitizeHealth(r.health));
      for (const st of states) {
        if (st === "auth_expired" || st === "auth_refreshing") {
          hasAuthDegraded = true;
        }
      }
      unitHealth = states.some((s) => s === "healthy")
        ? "healthy"
        : ([...states].sort((a, b) => healthSeverityRank(b) - healthSeverityRank(a))[0] ??
          "healthy");
    }
    if (hasAuthDegraded) {
      authDegradedUnits.add(draft.billingUnitKey);
    }

    // 3. Aggregate 7d, 30d, and horizon observed API value & daily burn.
    const includeLiveToday = draft.liveBurn24hUsd > 0 || draft.liveTurns24h > 0;
    if (includeLiveToday) {
      allObservedDays.add(todayUtc);
    }

    const w7 = aggregateWindowMetrics(
      draft.historySamples,
      since7dMs,
      untilMs,
      7,
      todayUtc,
      draft.liveBurn24hUsd,
      draft.liveTurns24h,
      includeLiveToday,
    );
    const w30 = aggregateWindowMetrics(
      draft.historySamples,
      since30dMs,
      untilMs,
      MONTH_DAYS,
      todayUtc,
      draft.liveBurn24hUsd,
      draft.liveTurns24h,
      includeLiveToday,
    );
    const wH = aggregateWindowMetrics(
      draft.historySamples,
      sinceHorizonMs,
      untilMs,
      days,
      todayUtc,
      draft.liveBurn24hUsd,
      draft.liveTurns24h,
      includeLiveToday,
    );

    const effectiveDailyForMonth =
      w30.observedDays > 0
        ? w30.dailyBurnUsd
        : wH.observedDays > 0
          ? wH.dailyBurnUsd
          : w7.dailyBurnUsd;
    const effectiveDailyForHorizon = wH.observedDays > 0 ? wH.dailyBurnUsd : effectiveDailyForMonth;

    const projectedMonthlyApiValueUsd = round2(effectiveDailyForMonth * MONTH_DAYS);
    const projectedHorizonApiValueUsd = round2(effectiveDailyForHorizon * days);

    const roiMultiple7d =
      monthlyCostUsd > 0 && w7.observedDays > 0
        ? round2((w7.dailyBurnUsd * MONTH_DAYS) / monthlyCostUsd)
        : null;
    const roiMultiple30d =
      monthlyCostUsd > 0 && w30.observedDays > 0
        ? round2((w30.dailyBurnUsd * MONTH_DAYS) / monthlyCostUsd)
        : null;

    const netMonthlyValueUsd =
      costSource === "api_payg"
        ? 0
        : costSource === "local_free"
          ? projectedMonthlyApiValueUsd
          : round2(projectedMonthlyApiValueUsd - monthlyCostUsd);

    const burnTrend = classifyBurnTrend({
      observedDays7d: w7.observedDays,
      observedDays30d: w30.observedDays,
      observedApiValue7dUsd: w7.observedApiValueUsd,
      observedApiValue30dUsd: w30.observedApiValueUsd,
      dailyBurn7dUsd: w7.dailyBurnUsd,
      dailyBurn30dUsd: w30.dailyBurnUsd,
      dayTotals7d: w7.dayTotals,
    });

    // 4. Quota runway, remaining %, burnRatePctPerDay, exhaustion ETA, reset & rollover waste.
    const remainingSamples: number[] = [];
    const burnPctPerDaySamples: number[] = [];
    const resetHoursSamples: number[] = [];
    const exhaustionEtaSamples: number[] = [];
    const projectedWastePctSamples: number[] = [];
    const cycleFracSamples: number[] = [];
    let anyPoolExhausted = false;
    let anyPoolBurningFast = false;

    if (draft.runwayEntries.length > 0) {
      for (const rEntry of draft.runwayEntries) {
        if (rEntry.paceStatus === "exhausted") anyPoolExhausted = true;
        if (rEntry.paceStatus === "burning_fast") anyPoolBurningFast = true;

        if (rEntry.remainingFraction !== null && Number.isFinite(rEntry.remainingFraction)) {
          remainingSamples.push(clampPct(rEntry.remainingFraction * 100));
        }

        const primaryWin =
          rEntry.windows.find((w) => w.kind === rEntry.primaryWindowKind) ?? rEntry.windows[0];
        if (primaryWin) {
          if (
            Number.isFinite(primaryWin.burnRateFractionPerHour) &&
            primaryWin.burnRateFractionPerHour >= 0
          ) {
            burnPctPerDaySamples.push(round2(primaryWin.burnRateFractionPerHour * 24 * 100));
          }
          if (Number.isFinite(primaryWin.hoursUntilReset) && primaryWin.hoursUntilReset >= 0) {
            resetHoursSamples.push(round2(primaryWin.hoursUntilReset));
          }
          if (
            primaryWin.projectedHoursToExhaustion !== null &&
            Number.isFinite(primaryWin.projectedHoursToExhaustion)
          ) {
            exhaustionEtaSamples.push(round2(primaryWin.projectedHoursToExhaustion));
          }
          if (
            primaryWin.hoursUntilReset > 0 &&
            Number.isFinite(primaryWin.projectedRemainingAtReset)
          ) {
            projectedWastePctSamples.push(clampPct(primaryWin.projectedRemainingAtReset * 100));
            cycleFracSamples.push(
              inferCycleFractionOfMonth(primaryWin.windowDurationHours, primaryWin.hoursUntilReset),
            );
          }
        } else if (rEntry.hoursUntilReset !== null && Number.isFinite(rEntry.hoursUntilReset)) {
          resetHoursSamples.push(round2(rEntry.hoursUntilReset));
          if (rEntry.projectedRemainingAtReset !== null && rEntry.hoursUntilReset > 0) {
            projectedWastePctSamples.push(clampPct(rEntry.projectedRemainingAtReset * 100));
            cycleFracSamples.push(inferCycleFractionOfMonth(null, rEntry.hoursUntilReset));
          }
        }
      }
    }

    // Fallback or supplement from history pool snapshots when runway entries are absent or have no windows.
    if (remainingSamples.length === 0 && draft.historySamples.length > 0) {
      const byPoolKey = new Map<string, typeof draft.historySamples>();
      for (const s of draft.historySamples) {
        const list = byPoolKey.get(s.pool.key);
        if (list) list.push(s);
        else byPoolKey.set(s.pool.key, [s]);
      }

      for (const poolSamples of byPoolKey.values()) {
        const latest = poolSamples[poolSamples.length - 1];
        if (!latest) continue;
        const latestRem = finiteClampedPct(latest.pool.remainingPercent);
        if (latestRem !== null) {
          remainingSamples.push(latestRem);
          if (latestRem <= 2) anyPoolExhausted = true;
        }

        // Compute burn rate (% per day) from earliest valid sample in current cycle to latest.
        let burnPctPerHour = 0;
        let startIdx = 0;
        for (let i = 1; i < poolSamples.length; i += 1) {
          const prev = poolSamples[i - 1];
          const curr = poolSamples[i];
          if (!prev || !curr) continue;
          const prevRem = finiteClampedPct(prev.pool.remainingPercent);
          const currRem = finiteClampedPct(curr.pool.remainingPercent);
          if (prevRem !== null && currRem !== null && currRem - prevRem >= 20) {
            startIdx = i;
          }
        }
        let cycleStartIdx = startIdx;
        while (
          cycleStartIdx < poolSamples.length - 1 &&
          finiteClampedPct(poolSamples[cycleStartIdx]?.pool.remainingPercent) === null
        ) {
          cycleStartIdx += 1;
        }
        const cycleStart = poolSamples[cycleStartIdx];
        const startRem = cycleStart ? finiteClampedPct(cycleStart.pool.remainingPercent) : null;
        if (cycleStart && cycleStart !== latest && startRem !== null && latestRem !== null) {
          const elapsedHours = (latest.tsMs - cycleStart.tsMs) / HOUR_MS;
          if (elapsedHours >= 0.1) {
            const drop = Math.max(0, startRem - latestRem);
            burnPctPerHour = drop / elapsedHours;
          }
        }
        if (latestRem !== null) {
          burnPctPerDaySamples.push(round2(burnPctPerHour * 24));
          if (burnPctPerHour > 1e-6) {
            exhaustionEtaSamples.push(round2(latestRem / burnPctPerHour));
          } else if (latestRem <= 2) {
            exhaustionEtaSamples.push(0);
          }
        }

        const resetMs = latest.pool.resetsAt ? parseTimestampMs(latest.pool.resetsAt) : null;
        if (resetMs !== null && resetMs > nowMs) {
          const hoursToReset = (resetMs - nowMs) / HOUR_MS;
          resetHoursSamples.push(round2(hoursToReset));
          if (latestRem !== null) {
            const projRem = clampPct(latestRem - burnPctPerHour * hoursToReset);
            projectedWastePctSamples.push(projRem);
            cycleFracSamples.push(inferCycleFractionOfMonth(null, hoursToReset, latest.pool));
          }
        }
      }
    }

    // Fallback to raw account windows if neither runway nor history provided remaining%.
    if (remainingSamples.length === 0 && draft.accounts.length > 0) {
      for (const acc of draft.accounts) {
        const windows: QuotaWindow[] = acc.quota?.windows ?? [];
        const poolIds = [...draft.poolIdSet];
        const slots: Array<string | undefined> = poolIds.length > 0 ? poolIds : [undefined];
        for (const pid of slots) {
          const scoped = filterWindowsForPool(windows, pid);
          const win = scoped.find((w) => w.kind === "weekly") ?? scoped[0];
          if (!win) continue;
          if (
            typeof win.remainingFraction !== "number" ||
            !Number.isFinite(win.remainingFraction)
          ) {
            continue;
          }
          const remPct = clampPct(win.remainingFraction * 100);
          remainingSamples.push(remPct);
          if (remPct <= 2) anyPoolExhausted = true;
          const resetMs = parseTimestampMs(win.resetsAt);
          if (resetMs !== null && resetMs > nowMs) {
            const hToReset = (resetMs - nowMs) / HOUR_MS;
            resetHoursSamples.push(round2(hToReset));
            projectedWastePctSamples.push(remPct);
            cycleFracSamples.push(inferCycleFractionOfMonth(null, hToReset));
          }
        }
      }
    }

    const remainingPercent =
      remainingSamples.length > 0
        ? round1(remainingSamples.reduce((a, b) => a + b, 0) / remainingSamples.length)
        : null;
    const burnRatePctPerDay =
      burnPctPerDaySamples.length > 0
        ? round2(burnPctPerDaySamples.reduce((a, b) => a + b, 0) / burnPctPerDaySamples.length)
        : remainingPercent !== null
          ? 0
          : null;
    const hoursUntilReset =
      resetHoursSamples.length > 0 ? round2(Math.min(...resetHoursSamples)) : null;
    const exhaustionEtaHours =
      exhaustionEtaSamples.length > 0
        ? round2(Math.min(...exhaustionEtaSamples))
        : remainingPercent !== null && burnRatePctPerDay !== null && burnRatePctPerDay > 0.01
          ? round2((remainingPercent / burnRatePctPerDay) * 24)
          : null;

    const projectedRolloverWastePct =
      projectedWastePctSamples.length > 0
        ? round1(
            projectedWastePctSamples.reduce((a, b) => a + b, 0) / projectedWastePctSamples.length,
          )
        : null;
    const avgCycleFrac =
      cycleFracSamples.length > 0
        ? cycleFracSamples.reduce((a, b) => a + b, 0) / cycleFracSamples.length
        : 7 / MONTH_DAYS;
    const projectedRolloverWasteUsd =
      monthlyCostUsd > 0 && projectedRolloverWastePct !== null
        ? round2(monthlyCostUsd * avgCycleFrac * (projectedRolloverWastePct / 100))
        : 0;

    // 5. Classify tierStatus.
    const totalSamples = Math.max(wH.sampleCount, w30.sampleCount);
    const totalTurns = Math.max(wH.turnsObserved, w30.turnsObserved);
    let tierStatus: ForecastTierStatus;
    if (draft.billingKind === "local_free" || draft.provider === "local") {
      tierStatus = "local_free";
    } else if (draft.billingKind === "api_payg") {
      tierStatus = "payg";
    } else {
      const isOverSaturated =
        anyPoolExhausted ||
        unitHealth === "throttled_weekly" ||
        (remainingPercent !== null && remainingPercent <= 5) ||
        (anyPoolBurningFast &&
          exhaustionEtaHours !== null &&
          hoursUntilReset !== null &&
          hoursUntilReset > 0 &&
          exhaustionEtaHours < hoursUntilReset * 0.75) ||
        (exhaustionEtaHours !== null &&
          hoursUntilReset !== null &&
          hoursUntilReset > 0 &&
          exhaustionEtaHours < hoursUntilReset * 0.75 &&
          remainingPercent !== null &&
          remainingPercent < 40) ||
        (roiMultiple30d !== null &&
          roiMultiple30d >= 3.0 &&
          remainingPercent !== null &&
          remainingPercent <= 25);

      if (isOverSaturated) {
        tierStatus = "over_saturated";
      } else if (
        totalSamples === 0 &&
        wH.observedDays === 0 &&
        w30.observedDays === 0 &&
        totalTurns === 0 &&
        remainingPercent === null
      ) {
        tierStatus = "insufficient_data";
      } else if (
        wH.observedApiValueUsd <= 0.01 &&
        w30.observedApiValueUsd <= 0.01 &&
        totalTurns === 0
      ) {
        if (
          totalSamples > 0 ||
          wH.observedDays > 0 ||
          w30.observedDays > 0 ||
          (remainingPercent !== null && remainingPercent >= 98)
        ) {
          tierStatus = "idle";
        } else {
          tierStatus = "insufficient_data";
        }
      } else {
        const effectiveRoi = roiMultiple30d ?? roiMultiple7d;
        if (effectiveRoi !== null) {
          if (
            effectiveRoi < 0.75 ||
            (effectiveRoi < 1.0 &&
              projectedRolloverWastePct !== null &&
              projectedRolloverWastePct >= 40)
          ) {
            tierStatus = "under_utilized";
          } else {
            tierStatus = "right_sized";
          }
        } else if (
          projectedRolloverWastePct !== null &&
          projectedRolloverWastePct >= 60 &&
          hoursUntilReset !== null &&
          hoursUntilReset <= 48
        ) {
          tierStatus = "under_utilized";
        } else {
          tierStatus = "right_sized";
        }
      }
    }

    const accountIds = [...draft.accountIdSet].sort();
    const poolIds = [...draft.poolIdSet].sort();
    const label = sanitizeSafeLabel(
      draft.label ??
        (draft.planGroup
          ? `${providerDisplayName(draft.provider)} (${draft.planGroup})`
          : accountIds[0]),
      draft.billingUnitKey,
      homeDir,
    );

    billingUnits.push({
      billingUnitKey: draft.billingUnitKey,
      label,
      provider: draft.provider,
      accountIds,
      poolIds,
      ...(draft.planName ? { planName: draft.planName } : {}),
      ...(draft.planGroup ? { planGroup: draft.planGroup } : {}),
      billingKind: draft.billingKind,
      monthlyCostUsd,
      costSource,
      health: unitHealth,
      observedDays7d: w7.observedDays,
      observedDays30d: w30.observedDays,
      observedDaysHorizon: wH.observedDays,
      observedApiValue7dUsd: w7.observedApiValueUsd,
      observedApiValue30dUsd: w30.observedApiValueUsd,
      observedApiValueHorizonUsd: wH.observedApiValueUsd,
      dailyBurn7dUsd: w7.dailyBurnUsd,
      dailyBurn30dUsd: w30.dailyBurnUsd,
      dailyBurnHorizonUsd: wH.dailyBurnUsd,
      projectedMonthlyApiValueUsd,
      projectedHorizonApiValueUsd,
      burnTrend,
      remainingPercent,
      burnRatePctPerDay,
      exhaustionEtaHours,
      hoursUntilReset,
      projectedRolloverWastePct,
      projectedRolloverWasteUsd,
      roiMultiple7d,
      roiMultiple30d,
      netMonthlyValueUsd,
      tierStatus,
      sampleCount: totalSamples,
      turnsObserved: totalTurns,
    });
  }

  // Sort billing units: highest monthly cost first, then highest projected value, then key.
  billingUnits.sort(
    (a, b) =>
      b.monthlyCostUsd - a.monthlyCostUsd ||
      b.projectedMonthlyApiValueUsd - a.projectedMonthlyApiValueUsd ||
      a.billingUnitKey.localeCompare(b.billingUnitKey),
  );

  // Compute totals (excluding PAYG spend from subscription ROI so PAYG never inflates ROI).
  const tierStatusCounts = emptyTierStatusCounts();
  let paidSubscriptionCount = 0;
  let monthlySubscriptionCostUsd = 0;
  let observedApiValue7dUsd = 0;
  let observedApiValue30dUsd = 0;
  let observedApiValueHorizonUsd = 0;
  let projectedMonthlyApiValueUsd = 0;
  let projectedHorizonApiValueUsd = 0;
  let nonPayg7dMonthlySum = 0;
  let nonPayg30dMonthlySum = 0;
  let has7dSubObs = false;
  let has30dSubObs = false;
  let projectedRolloverWasteUsd = 0;
  const remainingVals: number[] = [];

  for (const unit of billingUnits) {
    tierStatusCounts[unit.tierStatus] += 1;
    if (
      unit.monthlyCostUsd > 0 &&
      unit.costSource !== "api_payg" &&
      unit.costSource !== "local_free"
    ) {
      paidSubscriptionCount += 1;
      monthlySubscriptionCostUsd += unit.monthlyCostUsd;
    }
    if (unit.costSource !== "api_payg") {
      observedApiValue7dUsd += unit.observedApiValue7dUsd;
      observedApiValue30dUsd += unit.observedApiValue30dUsd;
      observedApiValueHorizonUsd += unit.observedApiValueHorizonUsd;
      projectedMonthlyApiValueUsd += unit.projectedMonthlyApiValueUsd;
      projectedHorizonApiValueUsd += unit.projectedHorizonApiValueUsd;
      if (unit.observedDays7d > 0) {
        has7dSubObs = true;
        nonPayg7dMonthlySum += unit.dailyBurn7dUsd * MONTH_DAYS;
      }
      if (unit.observedDays30d > 0) {
        has30dSubObs = true;
        nonPayg30dMonthlySum += unit.dailyBurn30dUsd * MONTH_DAYS;
      }
    }
    projectedRolloverWasteUsd += unit.projectedRolloverWasteUsd;
    if (unit.remainingPercent !== null) {
      remainingVals.push(unit.remainingPercent);
    }
  }

  monthlySubscriptionCostUsd = round2(monthlySubscriptionCostUsd);
  observedApiValue7dUsd = round2(observedApiValue7dUsd);
  observedApiValue30dUsd = round2(observedApiValue30dUsd);
  observedApiValueHorizonUsd = round2(observedApiValueHorizonUsd);
  projectedMonthlyApiValueUsd = round2(projectedMonthlyApiValueUsd);
  projectedHorizonApiValueUsd = round2(projectedHorizonApiValueUsd);
  projectedRolloverWasteUsd = round2(projectedRolloverWasteUsd);

  const blendedRoiMultiple7d =
    monthlySubscriptionCostUsd > 0 && has7dSubObs
      ? round2(nonPayg7dMonthlySum / monthlySubscriptionCostUsd)
      : null;
  const blendedRoiMultiple30d =
    monthlySubscriptionCostUsd > 0 && has30dSubObs
      ? round2(nonPayg30dMonthlySum / monthlySubscriptionCostUsd)
      : null;
  const netMonthlyValueUsd = round2(projectedMonthlyApiValueUsd - monthlySubscriptionCostUsd);
  const avgRemainingPercent =
    remainingVals.length > 0
      ? round1(remainingVals.reduce((a, b) => a + b, 0) / remainingVals.length)
      : null;

  // Build strictly closed-template recommendations (ZERO raw user text!).
  const recommendations: ForecastRecommendation[] = [];
  const pushRec = (rec: ForecastRecommendation): void => {
    if (recommendations.length >= MAX_RECOMMENDATIONS) return;
    recommendations.push(rec);
  };

  for (const unit of billingUnits) {
    const provLabel = providerDisplayName(unit.provider);
    const safeUnitRef = sanitizeSafeIdentifier(
      unit.billingUnitKey,
      `${unit.provider}-unit`,
      homeDir,
    );

    if (
      unit.monthlyCostUsd > 0 &&
      (unit.health === "auth_expired" ||
        unit.health === "auth_refreshing" ||
        authDegradedUnits.has(unit.billingUnitKey))
    ) {
      pushRec({
        code: "auth_degraded_paid",
        severity: "critical",
        billingUnitKey: safeUnitRef,
        provider: unit.provider,
        title: "Paid subscription authentication degraded",
        message: `Paid ${provLabel} billing unit (${safeUnitRef}, ${formatUsd(unit.monthlyCostUsd)}/mo) has expired or degraded auth; re-authenticate to restore paid capacity.`,
        commandHint: "headrace auth guide",
      });
    }

    if (unit.tierStatus === "over_saturated") {
      const remPart =
        unit.remainingPercent !== null
          ? `${unit.remainingPercent.toFixed(1)}% remaining`
          : "quota depleted";
      const etaPart =
        unit.exhaustionEtaHours !== null && unit.hoursUntilReset !== null
          ? `, ~${formatHoursShort(unit.exhaustionEtaHours)} ETA vs ${formatHoursShort(unit.hoursUntilReset)} reset`
          : "";
      pushRec({
        code: "over_saturated_pool",
        severity: "warn",
        billingUnitKey: safeUnitRef,
        provider: unit.provider,
        title: "Subscription pool over-saturated",
        message: `${provLabel} billing unit (${safeUnitRef}) is over-saturated (${remPart}${etaPart}); rebalance overflow traffic or upgrade tier capacity.`,
        commandHint: "headrace profiles show default-balanced",
      });
    }

    if (
      unit.monthlyCostUsd > 0 &&
      unit.projectedRolloverWastePct !== null &&
      unit.projectedRolloverWastePct >= 25 &&
      unit.hoursUntilReset !== null &&
      unit.hoursUntilReset > 0 &&
      unit.hoursUntilReset <= 72 &&
      (unit.projectedRolloverWasteUsd >= 5 || unit.projectedRolloverWastePct >= 35)
    ) {
      pushRec({
        code: "drain_rollover_surplus",
        severity: "warn",
        billingUnitKey: safeUnitRef,
        provider: unit.provider,
        title: "Expiring rollover quota surplus",
        message: `${provLabel} billing unit (${safeUnitRef}) projects ~${unit.projectedRolloverWastePct.toFixed(1)}% unused quota (~${formatUsd(unit.projectedRolloverWasteUsd)}) before reset in ${formatHoursShort(unit.hoursUntilReset)}; drain surplus first.`,
        commandHint: "headrace profiles show surplus-drain",
      });
    }

    if (unit.tierStatus === "idle" && unit.monthlyCostUsd > 0) {
      pushRec({
        code: "idle_subscription",
        severity: "warn",
        billingUnitKey: safeUnitRef,
        provider: unit.provider,
        title: "Idle paid subscription",
        message: `${provLabel} billing unit (${safeUnitRef}, ${formatUsd(unit.monthlyCostUsd)}/mo) recorded $0.00 API value over the last ${days}d; route workloads here or downgrade.`,
        commandHint: "headrace autopilot status",
      });
    } else if (unit.tierStatus === "under_utilized" && unit.monthlyCostUsd > 0) {
      const effRoi = unit.roiMultiple30d ?? unit.roiMultiple7d;
      const roiPart = effRoi !== null ? `${effRoi.toFixed(2)}x ROI` : "low ROI";
      pushRec({
        code: "under_utilized_tier",
        severity: "warn",
        billingUnitKey: safeUnitRef,
        provider: unit.provider,
        title: "Under-utilized subscription tier",
        message: `${provLabel} billing unit (${safeUnitRef}, ${formatUsd(unit.monthlyCostUsd)}/mo) projects ${formatUsd(unit.projectedMonthlyApiValueUsd)}/mo API value (${roiPart}); shift work here or right-size to a lower tier.`,
        commandHint: "headrace profiles list",
      });
    }
  }

  const rightSizedCount = billingUnits.filter(
    (unit) =>
      unit.monthlyCostUsd > 0 &&
      unit.costSource !== "api_payg" &&
      unit.costSource !== "local_free" &&
      unit.tierStatus === "right_sized",
  ).length;
  if (rightSizedCount > 0 && paidSubscriptionCount > 0) {
    const roiPart =
      blendedRoiMultiple30d !== null
        ? `${blendedRoiMultiple30d.toFixed(2)}x`
        : blendedRoiMultiple7d !== null
          ? `${blendedRoiMultiple7d.toFixed(2)}x`
          : "n/a";
    const scopeText =
      rightSizedCount === paidSubscriptionCount
        ? `All ${paidSubscriptionCount} paid ${paidSubscriptionCount === 1 ? "subscription is" : "subscriptions are"} right-sized`
        : `${rightSizedCount} of ${paidSubscriptionCount} paid subscriptions are right-sized`;
    pushRec({
      code: "right_sized_summary",
      severity: "info",
      title: "Subscription tier sizing summary",
      message: `${scopeText} (${formatUsd(projectedMonthlyApiValueUsd)}/mo projected API value vs ${formatUsd(monthlySubscriptionCostUsd)}/mo cost, ${roiPart} blended ROI).`,
      commandHint: "headrace autopilot status",
    });
  }

  const report: ForecastReport = {
    schemaVersion: 1,
    capturedAt,
    days,
    historySampleCount: sortedHistory.length,
    observedDays: Math.min(maxLookbackDays, allObservedDays.size),
    dataSources: {
      hasHistory: sortedHistory.length > 0,
      hasLiveTelemetry: Boolean(telemetry),
      hasRunway: Boolean(runway),
      accountCount: effectiveAccounts.length,
    },
    totals: {
      billingUnitCount: billingUnits.length,
      paidSubscriptionCount,
      monthlySubscriptionCostUsd,
      observedApiValue7dUsd,
      observedApiValue30dUsd,
      observedApiValueHorizonUsd,
      projectedMonthlyApiValueUsd,
      projectedHorizonApiValueUsd,
      blendedRoiMultiple7d,
      blendedRoiMultiple30d,
      netMonthlyValueUsd,
      projectedRolloverWasteUsd,
      avgRemainingPercent,
      tierStatusCounts,
    },
    billingUnits,
    recommendations,
  };

  return projectSafeForecastReport(report, homeDir);
}

function projectSafeBillingUnit(unit: ForecastBillingUnit, homeDir: string): ForecastBillingUnit {
  const provider = sanitizeProvider(unit.provider);
  const billingKind = sanitizeBillingKind(unit.billingKind, provider);
  const billingUnitKey = sanitizeSafeIdentifier(unit.billingUnitKey, `${provider}-unit`, homeDir);
  const label = sanitizeSafeLabel(unit.label, billingUnitKey, homeDir, 96);
  const accountIds = [
    ...new Set(
      (Array.isArray(unit.accountIds) ? unit.accountIds : []).map((id) =>
        sanitizeSafeIdentifier(id, `${provider}-account`, homeDir),
      ),
    ),
  ].sort();
  const poolIds = [
    ...new Set(
      (Array.isArray(unit.poolIds) ? unit.poolIds : [])
        .map((pid) => normalizePoolId(pid))
        .filter((pid): pid is string => typeof pid === "string"),
    ),
  ].sort();
  const planName = unit.planName
    ? sanitizeSafeLabel(unit.planName, "", homeDir, 64) || undefined
    : undefined;
  const planGroup = normalizePlanGroup(unit.planGroup);
  const safePlanGroup =
    planGroup && sanitizeSafeIdentifier(planGroup, "", homeDir) === planGroup
      ? planGroup
      : undefined;
  const costSource = VALID_COST_SOURCES.has(unit.costSource) ? unit.costSource : "inferred";
  const health = sanitizeHealth(unit.health);
  const burnTrend: ForecastBurnTrend = VALID_BURN_TRENDS.has(unit.burnTrend)
    ? unit.burnTrend
    : "idle";
  const tierStatus: ForecastTierStatus = VALID_TIER_STATUSES.has(unit.tierStatus)
    ? unit.tierStatus
    : "insufficient_data";

  const optPct = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? round1(clampPct(v)) : null;
  const optNonNeg2 = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? round2(v) : null;

  return {
    billingUnitKey,
    label,
    provider,
    accountIds,
    poolIds,
    ...(planName ? { planName } : {}),
    ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
    billingKind,
    monthlyCostUsd: round2(nonNegFloat(unit.monthlyCostUsd)),
    costSource,
    health,
    observedDays7d: nonNegInt(unit.observedDays7d),
    observedDays30d: nonNegInt(unit.observedDays30d),
    observedDaysHorizon: nonNegInt(unit.observedDaysHorizon),
    observedApiValue7dUsd: round2(nonNegFloat(unit.observedApiValue7dUsd)),
    observedApiValue30dUsd: round2(nonNegFloat(unit.observedApiValue30dUsd)),
    observedApiValueHorizonUsd: round2(nonNegFloat(unit.observedApiValueHorizonUsd)),
    dailyBurn7dUsd: round2(nonNegFloat(unit.dailyBurn7dUsd)),
    dailyBurn30dUsd: round2(nonNegFloat(unit.dailyBurn30dUsd)),
    dailyBurnHorizonUsd: round2(nonNegFloat(unit.dailyBurnHorizonUsd)),
    projectedMonthlyApiValueUsd: round2(nonNegFloat(unit.projectedMonthlyApiValueUsd)),
    projectedHorizonApiValueUsd: round2(nonNegFloat(unit.projectedHorizonApiValueUsd)),
    burnTrend,
    remainingPercent: optPct(unit.remainingPercent),
    burnRatePctPerDay: optNonNeg2(unit.burnRatePctPerDay),
    exhaustionEtaHours: optNonNeg2(unit.exhaustionEtaHours),
    hoursUntilReset: optNonNeg2(unit.hoursUntilReset),
    projectedRolloverWastePct: optPct(unit.projectedRolloverWastePct),
    projectedRolloverWasteUsd: round2(nonNegFloat(unit.projectedRolloverWasteUsd)),
    roiMultiple7d: optNonNeg2(unit.roiMultiple7d),
    roiMultiple30d: optNonNeg2(unit.roiMultiple30d),
    netMonthlyValueUsd: round2(finiteFloat(unit.netMonthlyValueUsd)),
    tierStatus,
    sampleCount: nonNegInt(unit.sampleCount),
    turnsObserved: nonNegInt(unit.turnsObserved),
  };
}

/**
 * Projects a `ForecastReport` into a strictly zero-PII, zero-secret, zero-path,
 * zero-ANSI, and OS-username-scrubbed payload safe for HTTP, JSON, and CLI output.
 */
export function projectSafeForecastReport(
  report: ForecastReport,
  homeDir = os.homedir(),
): ForecastReport {
  const safeDays =
    typeof report.days === "number" &&
    Number.isInteger(report.days) &&
    report.days >= MIN_FORECAST_DAYS &&
    report.days <= MAX_FORECAST_DAYS
      ? report.days
      : DEFAULT_FORECAST_DAYS;

  const capturedMs = parseTimestampMs(report.capturedAt);
  const capturedAt =
    capturedMs !== null ? new Date(capturedMs).toISOString() : new Date().toISOString();

  const safeUnits = (Array.isArray(report.billingUnits) ? report.billingUnits : [])
    .filter((u): u is ForecastBillingUnit => Boolean(u && typeof u === "object"))
    .map((u) => projectSafeBillingUnit(u, homeDir));

  const safeRecs: ForecastRecommendation[] = (
    Array.isArray(report.recommendations) ? report.recommendations : []
  )
    .filter((r): r is ForecastRecommendation => Boolean(r && typeof r === "object"))
    .slice(0, MAX_RECOMMENDATIONS)
    .map((r) => {
      const code: ForecastRecommendationCode = VALID_RECOMMENDATION_CODES.has(r.code)
        ? r.code
        : "right_sized_summary";
      const severity: "info" | "warn" | "critical" =
        r.severity === "critical" || r.severity === "warn" ? r.severity : "info";
      const provider = sanitizeOptionalProvider(r.provider);
      const billingUnitKey = r.billingUnitKey
        ? sanitizeSafeIdentifier(r.billingUnitKey, "billing-unit", homeDir)
        : undefined;
      const safeHintRaw = scrubForecastText(String(r.commandHint ?? ""), homeDir);
      const commandHint = ALLOWED_FORECAST_COMMAND_HINTS.has(safeHintRaw)
        ? safeHintRaw
        : DEFAULT_FORECAST_COMMAND_HINT;
      return {
        code,
        severity,
        ...(billingUnitKey ? { billingUnitKey } : {}),
        ...(provider ? { provider } : {}),
        title: scrubForecastText(String(r.title ?? "Subscription advisory"), homeDir),
        message: scrubForecastText(String(r.message ?? ""), homeDir),
        commandHint,
      };
    })
    .filter((r) => r.message.length > 0);

  const rawTotals = report.totals ?? ({} as ForecastTotals);
  const tierStatusCounts = emptyTierStatusCounts();
  for (const status of VALID_TIER_STATUSES) {
    const rawCount = rawTotals.tierStatusCounts?.[status];
    tierStatusCounts[status] = nonNegInt(rawCount);
  }
  const sumCounts = Object.values(tierStatusCounts).reduce((a, b) => a + b, 0);
  if (sumCounts === 0 && safeUnits.length > 0) {
    for (const u of safeUnits) {
      tierStatusCounts[u.tierStatus] += 1;
    }
  }

  const optNonNeg2 = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? round2(v) : null;
  const optPct = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? round1(clampPct(v)) : null;

  const rawSources = report.dataSources ?? ({} as ForecastReport["dataSources"]);

  return {
    schemaVersion: 1,
    capturedAt,
    days: safeDays,
    historySampleCount: nonNegInt(report.historySampleCount),
    observedDays: nonNegInt(report.observedDays),
    dataSources: {
      hasHistory: rawSources.hasHistory === true,
      hasLiveTelemetry: rawSources.hasLiveTelemetry === true,
      hasRunway: rawSources.hasRunway === true,
      accountCount: nonNegInt(rawSources.accountCount),
    },
    totals: {
      billingUnitCount: nonNegInt(rawTotals.billingUnitCount || safeUnits.length),
      paidSubscriptionCount: nonNegInt(rawTotals.paidSubscriptionCount),
      monthlySubscriptionCostUsd: round2(nonNegFloat(rawTotals.monthlySubscriptionCostUsd)),
      observedApiValue7dUsd: round2(nonNegFloat(rawTotals.observedApiValue7dUsd)),
      observedApiValue30dUsd: round2(nonNegFloat(rawTotals.observedApiValue30dUsd)),
      observedApiValueHorizonUsd: round2(nonNegFloat(rawTotals.observedApiValueHorizonUsd)),
      projectedMonthlyApiValueUsd: round2(nonNegFloat(rawTotals.projectedMonthlyApiValueUsd)),
      projectedHorizonApiValueUsd: round2(nonNegFloat(rawTotals.projectedHorizonApiValueUsd)),
      blendedRoiMultiple7d: optNonNeg2(rawTotals.blendedRoiMultiple7d),
      blendedRoiMultiple30d: optNonNeg2(rawTotals.blendedRoiMultiple30d),
      netMonthlyValueUsd: round2(finiteFloat(rawTotals.netMonthlyValueUsd)),
      projectedRolloverWasteUsd: round2(nonNegFloat(rawTotals.projectedRolloverWasteUsd)),
      avgRemainingPercent: optPct(rawTotals.avgRemainingPercent),
      tierStatusCounts,
    },
    billingUnits: safeUnits,
    recommendations: safeRecs,
  };
}

function padCell(value: string, width: number, align: "left" | "right" = "left"): string {
  const str = value.length > width ? `${value.slice(0, Math.max(1, width - 1))}…` : value;
  return align === "right" ? str.padStart(width, " ") : str.padEnd(width, " ");
}

/**
 * Formats a `ForecastReport` into clean, zero-ANSI, zero-PII CLI text.
 */
export function formatForecastReport(report: ForecastReport, homeDir = os.homedir()): string {
  const safe = projectSafeForecastReport(report, homeDir);
  const lines: string[] = [];

  lines.push(`Headrace Burn-Rate Forecast & Tier-Sizing Optimizer (${safe.days}d horizon)`);
  lines.push("=".repeat(72));

  const roi30 =
    safe.totals.blendedRoiMultiple30d !== null
      ? `${safe.totals.blendedRoiMultiple30d.toFixed(2)}x`
      : "n/a";
  const roi7 =
    safe.totals.blendedRoiMultiple7d !== null
      ? `${safe.totals.blendedRoiMultiple7d.toFixed(2)}x`
      : "n/a";

  lines.push(
    `30d Proj. API Value: ${formatUsd(safe.totals.projectedMonthlyApiValueUsd)}/mo  (${safe.days}d horizon: ${formatUsd(safe.totals.projectedHorizonApiValueUsd)})`,
  );
  lines.push(
    `Monthly Sub Cost:    ${formatUsd(safe.totals.monthlySubscriptionCostUsd)}/mo  (${safe.totals.paidSubscriptionCount} paid ${safe.totals.paidSubscriptionCount === 1 ? "unit" : "units"} · net ${formatSignedUsd(safe.totals.netMonthlyValueUsd)}/mo)`,
  );
  lines.push(`Blended ROI:         ${roi30} (30d)  ·  ${roi7} (7d)`);
  lines.push(
    `Proj. Rollover Waste:${formatUsd(safe.totals.projectedRolloverWasteUsd)}  (avg remaining: ${safe.totals.avgRemainingPercent !== null ? `${safe.totals.avgRemainingPercent.toFixed(1)}%` : "n/a"})`,
  );
  lines.push(
    `Data Coverage:       ${safe.observedDays} observed days · ${safe.historySampleCount} history samples · ${safe.totals.billingUnitCount} billing units`,
  );

  if (safe.billingUnits.length === 0) {
    lines.push("");
    lines.push(
      "No subscriptions or billing units found yet. Run 'headrace discover --apply' or 'headrace sync-local --apply' to populate pool telemetry.",
    );
    return lines.join("\n");
  }

  lines.push("");
  lines.push("Billing Units:");
  lines.push(
    `  ${padCell("Unit", 24)} ${padCell("Cost/mo", 9, "right")} ${padCell("30d Proj", 10, "right")} ${padCell("ROI", 7, "right")} ${padCell("Trend", 12)} ${padCell("Rem%", 6, "right")} ${padCell("Waste", 8, "right")} Status`,
  );

  for (const u of safe.billingUnits) {
    const costCol =
      u.costSource === "api_payg"
        ? "PAYG"
        : u.costSource === "local_free"
          ? "$0 free"
          : `${formatUsd(u.monthlyCostUsd)}`;
    const roiVal = u.roiMultiple30d ?? u.roiMultiple7d;
    const roiCol = roiVal !== null ? `${roiVal.toFixed(2)}x` : "n/a";
    const remCol = u.remainingPercent !== null ? `${u.remainingPercent.toFixed(0)}%` : "n/a";
    const wasteCol = formatUsd(u.projectedRolloverWasteUsd);
    lines.push(
      `  ${padCell(u.label, 24)} ${padCell(costCol, 9, "right")} ${padCell(formatUsd(u.projectedMonthlyApiValueUsd), 10, "right")} ${padCell(roiCol, 7, "right")} ${padCell(u.burnTrend, 12)} ${padCell(remCol, 6, "right")} ${padCell(wasteCol, 8, "right")} ${u.tierStatus}`,
    );
  }

  if (safe.recommendations.length > 0) {
    lines.push("");
    lines.push("Tier-Sizing Advisories:");
    for (const rec of safe.recommendations) {
      const badge = rec.severity.toUpperCase();
      lines.push(`  [${badge}] (${rec.code}) ${rec.message}`);
      lines.push(`         -> ${rec.commandHint}`);
    }
  }

  return lines.join("\n");
}
