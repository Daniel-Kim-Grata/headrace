import { randomUUID } from "node:crypto";
import path from "node:path";
import { evaluateGuardrails } from "./guardrails.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import { normalizePoolId } from "./quotaWindow.js";
import { type HeadraceStore, readJsonIfExists, writeJsonAtomic } from "./store.js";
import type {
  AccountHealthState,
  AccountRecord,
  AccountRunwayForecast,
  GuardrailBreach,
  GuardrailCurrentSpend,
  GuardrailsConfig,
  PoolRunwayReport,
  ProviderKind,
  QuotaWindowKind,
  QuotaWindowRunway,
  RunwayPaceStatus,
} from "./types.js";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const EXHAUSTED_REMAINING_PERCENT_FLOOR = 2;
const BURNING_FAST_CRITICAL_RUNWAY_HOURS = 2;
const RESET_WINDOW_CHANGE_TOLERANCE_MS = 10 * MINUTE_MS;

export const MAX_ALERT_HISTORY = 200;
export const MAX_SURPLUS_TRACKED_KEYS = 500;
export const MAX_ALERT_LIST_LIMIT = 200;

const SAFE_ALERT_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type QuotaAlertKind =
  | "low_quota_warning"
  | "low_quota_critical"
  | "quota_exhausted"
  | "reset_recovered"
  | "surplus_expiring"
  | "guardrail_soft_budget"
  | "guardrail_hard_budget";

export const GUARDRAIL_DAILY_EPISODE_KEY = "guardrails:budget:daily";
export const GUARDRAIL_MONTHLY_EPISODE_KEY = "guardrails:budget:monthly";

export type QuotaAlertSeverity = "info" | "warning" | "critical";

export type QuotaAlertStatus = "active" | "acknowledged" | "resolved";

export type QuotaAlertTransitionType =
  | "alert_triggered"
  | "alert_escalated"
  | "alert_recovered"
  | "alert_resolved"
  | "alert_acknowledged";

export interface QuotaAlertThresholds {
  /** Remaining quota percent threshold (inclusive) for low_quota_warning (default: 20). */
  warnRemainingPercent: number;
  /** Remaining quota percent threshold (inclusive) for low_quota_critical (default: 5). */
  criticalRemainingPercent: number;
  /** Hours-to-reset ceiling (inclusive) for surplus_expiring alerts (default: 18). */
  surplusHoursThreshold: number;
  /** Minimum remaining percent required for surplus_expiring alerts (default: 25). */
  surplusMinRemainingPercent: number;
  /** Anti-flap cooldown in ms for identical-kind re-triggers inside the same reset window (default: 3_600_000). */
  reemitCooldownMs: number;
}

export interface QuotaAlertThresholdOverrides {
  warnRemainingPercent?: number;
  criticalRemainingPercent?: number;
  surplusHoursThreshold?: number;
  surplusMinRemainingPercent?: number;
  reemitCooldownMs?: number;
  /** Convenience alias for warnRemainingPercent. */
  warnPercent?: number;
  /** Convenience alias for criticalRemainingPercent. */
  criticalPercent?: number;
  /** Convenience alias for surplusHoursThreshold. */
  surplusHours?: number;
  /** Convenience alias for surplusMinRemainingPercent. */
  surplusMinPercent?: number;
}

export const DEFAULT_ALERT_THRESHOLDS: Readonly<QuotaAlertThresholds> = Object.freeze({
  warnRemainingPercent: 20,
  criticalRemainingPercent: 5,
  surplusHoursThreshold: 18,
  surplusMinRemainingPercent: 25,
  reemitCooldownMs: 3_600_000,
});

export interface QuotaAlertRecord {
  id: string;
  /** Stable episode key: `${accountId}:${poolId ?? "default"}:${windowKind}` */
  episodeKey: string;
  kind: QuotaAlertKind;
  severity: QuotaAlertSeverity;
  status: QuotaAlertStatus;
  accountId: string;
  accountLabel: string;
  provider: ProviderKind;
  poolId?: string;
  poolLabel?: string;
  windowKind: QuotaWindowKind;
  remainingPercent: number | null;
  hoursUntilReset: number | null;
  projectedHoursToExhaustion: number | null;
  projectedRemainingAtResetPercent: number | null;
  resetsAt?: string;
  paceStatus: RunwayPaceStatus;
  title: string;
  message: string;
  recommendedAction: string;
  shiftTargets?: string[];
  firstTriggeredAt: string;
  lastSeenAt: string;
  lastNotifiedAt?: string;
  acknowledgedAt?: string;
  resolvedAt?: string;
  supersededById?: string;
  occurrenceCount: number;
}

export interface QuotaAlertTransitionEvent {
  type: QuotaAlertTransitionType;
  timestamp: string;
  alert: QuotaAlertRecord;
  previousAlertId?: string;
  previousKind?: QuotaAlertKind;
  shouldNotify: boolean;
}

export interface PersistedAlertState {
  schemaVersion: 1;
  updatedAt: string;
  thresholds: QuotaAlertThresholds;
  /** Non-resolved alerts (status: "active" | "acknowledged"). */
  alerts: QuotaAlertRecord[];
  /** Bounded history ring of resolved alerts (newest last, capped at 200). */
  history: QuotaAlertRecord[];
  /** Last emitted surplus_expiring window token per episodeKey to fire once per reset window. */
  surplusEmittedByKey: Record<string, string>;
}

export interface AlertsSummary {
  totalActive: number;
  unacknowledged: number;
  critical: number;
  warning: number;
  info: number;
  acknowledged: number;
  resolvedHistory: number;
}

export interface AlertEvaluationResult {
  evaluatedAt: string;
  thresholds: QuotaAlertThresholds;
  state: PersistedAlertState;
  activeAlerts: QuotaAlertRecord[];
  transitions: QuotaAlertTransitionEvent[];
  notifyTransitions: QuotaAlertTransitionEvent[];
  summary: AlertsSummary;
}

export interface AlertListFilter {
  status?: "open" | "active" | "acknowledged" | "resolved" | "all";
  severity?: QuotaAlertSeverity | "warn";
  limit?: number;
  homeDir?: string;
}

export interface SafeAlertsPayload {
  capturedAt: string;
  thresholds: QuotaAlertThresholds;
  alerts: QuotaAlertRecord[];
  summary: AlertsSummary;
}

export interface AlertAcknowledgeResult {
  found: boolean;
  changed: boolean;
  alert?: QuotaAlertRecord;
  transition?: QuotaAlertTransitionEvent;
  state: PersistedAlertState;
}

export interface AlertAcknowledgeAllResult {
  acknowledgedCount: number;
  transitions: QuotaAlertTransitionEvent[];
  state: PersistedAlertState;
}

export const VALID_ALERT_KINDS: ReadonlySet<QuotaAlertKind> = new Set<QuotaAlertKind>([
  "low_quota_warning",
  "low_quota_critical",
  "quota_exhausted",
  "reset_recovered",
  "surplus_expiring",
  "guardrail_soft_budget",
  "guardrail_hard_budget",
]);

const GUARDRAIL_BUDGET_KINDS = new Set<QuotaAlertKind>([
  "guardrail_soft_budget",
  "guardrail_hard_budget",
]);

const GUARDRAIL_BUDGET_RANK: Record<"guardrail_soft_budget" | "guardrail_hard_budget", number> = {
  guardrail_soft_budget: 1,
  guardrail_hard_budget: 2,
};

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^/\s"'`<>|;:,)]+/g;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>|;:,)]+/gi;
const HEADRACE_TOKEN_REGEX = /\bhr(?:gw)?_[A-Za-z0-9_-]{6,}\b/gi;
const LONG_HEX_TOKEN_REGEX = /\b[0-9a-f]{32,}\b/gi;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ST_8BIT = String.fromCharCode(0x9c);
const OSC_8BIT = String.fromCharCode(0x9d);
const CSI_8BIT = String.fromCharCode(0x9b);
const ST_START_8BIT = `${String.fromCharCode(0x90)}${String.fromCharCode(0x98)}${String.fromCharCode(0x9e)}${String.fromCharCode(0x9f)}`;

// Full 7-bit + 8-bit C1 ANSI sequence strippers (OSC, DCS/SOS/PM/APC, CSI, 2-byte Fe ESC).
const ANSI_7BIT_OSC_REGEX = new RegExp(
  `${ESC}\\][^${BEL}${ESC}${ST_8BIT}]*(?:${BEL}|${ST_8BIT}|${ESC}\\\\)`,
  "g",
);
const ANSI_8BIT_OSC_REGEX = new RegExp(
  `${OSC_8BIT}[^${BEL}${ST_8BIT}${ESC}]*(?:${BEL}|${ST_8BIT}|${ESC}\\\\)`,
  "g",
);
const ANSI_7BIT_ST_REGEX = new RegExp(
  `${ESC}[PX^_][^${ESC}${ST_8BIT}]*(?:${ESC}\\\\|${ST_8BIT})`,
  "g",
);
const ANSI_8BIT_ST_REGEX = new RegExp(
  `[${ST_START_8BIT}][^${ST_8BIT}${ESC}]*(?:${ST_8BIT}|${ESC}\\\\)`,
  "g",
);
const ANSI_7BIT_CSI_REGEX = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");
const ANSI_8BIT_CSI_REGEX = new RegExp(`${CSI_8BIT}[0-?]*[ -/]*[@-~]`, "g");
const ANSI_7BIT_ESC_REGEX = new RegExp(`${ESC}[@-Z\\\\-_]`, "g");

const VALID_ALERT_SEVERITIES = new Set<QuotaAlertSeverity>(["info", "warning", "critical"]);
const VALID_ALERT_STATUSES = new Set<QuotaAlertStatus>(["active", "acknowledged", "resolved"]);
const VALID_WINDOW_KINDS = new Set<QuotaWindowKind>([
  "burst_5h",
  "daily",
  "weekly",
  "monthly",
  "credits",
]);

const SHORTAGE_KINDS = new Set<QuotaAlertKind>([
  "low_quota_warning",
  "low_quota_critical",
  "quota_exhausted",
]);

const SHORTAGE_RANK: Record<
  "low_quota_warning" | "low_quota_critical" | "quota_exhausted",
  number
> = {
  low_quota_warning: 1,
  low_quota_critical: 2,
  quota_exhausted: 3,
};

const SEVERITY_SORT_RANK: Record<QuotaAlertSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

const STATUS_SORT_RANK: Record<QuotaAlertStatus, number> = {
  active: 0,
  acknowledged: 1,
  resolved: 2,
};

function stripControlChars(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  const withoutAnsi = raw
    .replace(ANSI_7BIT_OSC_REGEX, "")
    .replace(ANSI_8BIT_OSC_REGEX, "")
    .replace(ANSI_7BIT_ST_REGEX, "")
    .replace(ANSI_8BIT_ST_REGEX, "")
    .replace(ANSI_7BIT_CSI_REGEX, "")
    .replace(ANSI_8BIT_CSI_REGEX, "")
    .replace(ANSI_7BIT_ESC_REGEX, "");
  let out = "";
  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    } else if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
      out += withoutAnsi[i];
    }
  }
  return out;
}

function sanitizeAlertText(raw: string, homeDir?: string): string {
  if (typeof raw !== "string" || !raw) return "";
  const noCtl = stripControlChars(raw)
    .replace(FILE_URI_REGEX, "[redacted-path]")
    .replace(POSIX_HOME_PATH_REGEX, "~")
    .replace(WINDOWS_HOME_PATH_REGEX, "~");
  return scrubSensitiveTelemetryText(
    redactPotentialSecrets(redactLocalPathsInTelemetryText(noCtl, homeDir)),
  )
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(LONG_HEX_TOKEN_REGEX, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function formatHoursCompact(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours) || hours <= 0) return "now";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function formatWindowLabel(kind: QuotaWindowKind): string {
  switch (kind) {
    case "burst_5h":
      return "5h burst";
    case "daily":
      return "daily";
    case "weekly":
      return "weekly";
    case "monthly":
      return "monthly";
    case "credits":
      return "credits";
  }
}

function formatTargetDisplayName(
  accountLabel: string,
  poolId?: string,
  poolLabel?: string,
): string {
  if (poolLabel && poolLabel !== accountLabel) {
    return `${accountLabel} (${poolLabel})`;
  }
  if (poolId) {
    return `${accountLabel} (${poolId})`;
  }
  return accountLabel;
}

function makeAlertId(): string {
  return `alrt_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function assertSafeAlertId(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("Invalid alert ID: expected a non-empty string.");
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    RESERVED_KEYS.has(trimmed) ||
    !SAFE_ALERT_ID_REGEX.test(trimmed)
  ) {
    throw new Error(
      `Invalid alert ID '${sanitizeAlertText(raw).slice(0, 64)}': must be 1-96 safe identifier characters.`,
    );
  }
  return trimmed;
}

export function normalizeAlertSeverityFilter(
  raw: string | undefined,
): QuotaAlertSeverity | undefined {
  if (raw === undefined || raw === "") return undefined;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "warn") return "warning";
  if (lowered === "info" || lowered === "warning" || lowered === "critical") {
    return lowered;
  }
  throw new Error(
    `Invalid alert severity '${sanitizeAlertText(raw).slice(0, 48)}'. Expected one of: info, warning, critical.`,
  );
}

function parseOptionalEnvNumber(
  env: NodeJS.ProcessEnv | undefined,
  key: string,
): number | undefined {
  const raw = env?.[key];
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid numeric value for ${key}: '${sanitizeAlertText(raw).slice(0, 48)}'.`);
  }
  return parsed;
}

export function resolveAlertThresholds(
  overrides?: QuotaAlertThresholdOverrides,
  env?: NodeJS.ProcessEnv,
): QuotaAlertThresholds {
  const warnRemainingPercent =
    overrides?.warnRemainingPercent ??
    overrides?.warnPercent ??
    parseOptionalEnvNumber(env, "HEADRACE_ALERT_WARN_PERCENT") ??
    DEFAULT_ALERT_THRESHOLDS.warnRemainingPercent;

  const criticalRemainingPercent =
    overrides?.criticalRemainingPercent ??
    overrides?.criticalPercent ??
    parseOptionalEnvNumber(env, "HEADRACE_ALERT_CRITICAL_PERCENT") ??
    DEFAULT_ALERT_THRESHOLDS.criticalRemainingPercent;

  const surplusHoursThreshold =
    overrides?.surplusHoursThreshold ??
    overrides?.surplusHours ??
    parseOptionalEnvNumber(env, "HEADRACE_ALERT_SURPLUS_HOURS") ??
    DEFAULT_ALERT_THRESHOLDS.surplusHoursThreshold;

  const surplusMinRemainingPercent =
    overrides?.surplusMinRemainingPercent ??
    overrides?.surplusMinPercent ??
    parseOptionalEnvNumber(env, "HEADRACE_ALERT_SURPLUS_MIN_PERCENT") ??
    DEFAULT_ALERT_THRESHOLDS.surplusMinRemainingPercent;

  const reemitCooldownMs =
    overrides?.reemitCooldownMs ??
    parseOptionalEnvNumber(env, "HEADRACE_ALERT_REEMIT_COOLDOWN_MS") ??
    DEFAULT_ALERT_THRESHOLDS.reemitCooldownMs;

  if (
    !Number.isFinite(warnRemainingPercent) ||
    warnRemainingPercent < 1 ||
    warnRemainingPercent > 99
  ) {
    throw new Error("Alert threshold 'warnRemainingPercent' must be a number between 1 and 99.");
  }
  if (
    !Number.isFinite(criticalRemainingPercent) ||
    criticalRemainingPercent < 0 ||
    criticalRemainingPercent > 98
  ) {
    throw new Error(
      "Alert threshold 'criticalRemainingPercent' must be a number between 0 and 98.",
    );
  }
  if (criticalRemainingPercent >= warnRemainingPercent) {
    throw new Error(
      `Alert threshold 'criticalRemainingPercent' (${criticalRemainingPercent}) must be strictly less than 'warnRemainingPercent' (${warnRemainingPercent}).`,
    );
  }
  if (
    !Number.isFinite(surplusHoursThreshold) ||
    surplusHoursThreshold < 1 ||
    surplusHoursThreshold > 168
  ) {
    throw new Error("Alert threshold 'surplusHoursThreshold' must be a number between 1 and 168.");
  }
  if (
    !Number.isFinite(surplusMinRemainingPercent) ||
    surplusMinRemainingPercent < 5 ||
    surplusMinRemainingPercent > 100
  ) {
    throw new Error(
      "Alert threshold 'surplusMinRemainingPercent' must be a number between 5 and 100.",
    );
  }
  if (!Number.isFinite(reemitCooldownMs) || reemitCooldownMs < 0 || reemitCooldownMs > 86_400_000) {
    throw new Error("Alert threshold 'reemitCooldownMs' must be between 0 and 86400000 ms.");
  }

  return {
    warnRemainingPercent: round2(warnRemainingPercent),
    criticalRemainingPercent: round2(criticalRemainingPercent),
    surplusHoursThreshold: round2(surplusHoursThreshold),
    surplusMinRemainingPercent: round2(surplusMinRemainingPercent),
    reemitCooldownMs: Math.round(reemitCooldownMs),
  };
}

export function createEmptyAlertState(
  thresholds: QuotaAlertThresholds = { ...DEFAULT_ALERT_THRESHOLDS },
  nowMs = Date.now(),
): PersistedAlertState {
  return {
    schemaVersion: 1,
    updatedAt: new Date(nowMs).toISOString(),
    thresholds: { ...thresholds },
    alerts: [],
    history: [],
    surplusEmittedByKey: {},
  };
}

export function projectSafeAlertRecord(rec: QuotaAlertRecord, homeDir?: string): QuotaAlertRecord {
  const safeAccountId = sanitizeAlertText(rec.accountId, homeDir) || "account";
  const safeAccountLabel = sanitizeAlertText(rec.accountLabel, homeDir) || safeAccountId;
  const safePoolId = normalizePoolId(rec.poolId);
  const safePoolLabel =
    rec.poolLabel !== undefined
      ? sanitizeAlertText(rec.poolLabel, homeDir) || safePoolId
      : undefined;
  const safeShiftTargets = rec.shiftTargets
    ?.map((target) => sanitizeAlertText(target, homeDir))
    .filter((target) => target.length > 0);

  return {
    id: stripControlChars(rec.id).trim(),
    episodeKey: stripControlChars(rec.episodeKey).trim(),
    kind: rec.kind,
    severity: rec.severity,
    status: rec.status,
    accountId: safeAccountId,
    accountLabel: safeAccountLabel,
    provider: rec.provider,
    ...(safePoolId ? { poolId: safePoolId } : {}),
    ...(safePoolLabel ? { poolLabel: safePoolLabel } : {}),
    windowKind: rec.windowKind,
    remainingPercent: rec.remainingPercent,
    hoursUntilReset: rec.hoursUntilReset,
    projectedHoursToExhaustion: rec.projectedHoursToExhaustion,
    projectedRemainingAtResetPercent: rec.projectedRemainingAtResetPercent,
    ...(rec.resetsAt ? { resetsAt: rec.resetsAt } : {}),
    paceStatus: rec.paceStatus,
    title: sanitizeAlertText(rec.title, homeDir),
    message: sanitizeAlertText(rec.message, homeDir),
    recommendedAction: sanitizeAlertText(rec.recommendedAction, homeDir),
    ...(safeShiftTargets && safeShiftTargets.length > 0 ? { shiftTargets: safeShiftTargets } : {}),
    firstTriggeredAt: rec.firstTriggeredAt,
    lastSeenAt: rec.lastSeenAt,
    ...(rec.lastNotifiedAt ? { lastNotifiedAt: rec.lastNotifiedAt } : {}),
    ...(rec.acknowledgedAt ? { acknowledgedAt: rec.acknowledgedAt } : {}),
    ...(rec.resolvedAt ? { resolvedAt: rec.resolvedAt } : {}),
    ...(rec.supersededById ? { supersededById: rec.supersededById } : {}),
    occurrenceCount: rec.occurrenceCount,
  };
}

export const projectSafeAlert = projectSafeAlertRecord;

export function projectSafeAlertState(
  state: PersistedAlertState,
  homeDir?: string,
): PersistedAlertState {
  const safeSurplusMap: Record<string, string> = {};
  const entries = Object.entries(state.surplusEmittedByKey ?? {}).slice(-MAX_SURPLUS_TRACKED_KEYS);
  for (const [k, v] of entries) {
    if (typeof k === "string" && typeof v === "string" && !RESERVED_KEYS.has(k)) {
      safeSurplusMap[k] = v;
    }
  }
  return {
    schemaVersion: 1,
    updatedAt: state.updatedAt,
    thresholds: { ...state.thresholds },
    alerts: state.alerts.map((rec) => projectSafeAlertRecord(rec, homeDir)),
    history: state.history
      .slice(-MAX_ALERT_HISTORY)
      .map((rec) => projectSafeAlertRecord(rec, homeDir)),
    surplusEmittedByKey: safeSurplusMap,
  };
}

export function summarizeAlertState(state: PersistedAlertState): AlertsSummary {
  let unacknowledged = 0;
  let critical = 0;
  let warning = 0;
  let info = 0;
  let acknowledged = 0;

  for (const alert of state.alerts) {
    if (alert.status === "acknowledged") {
      acknowledged += 1;
    } else if (alert.status === "active") {
      unacknowledged += 1;
    }
    if (alert.severity === "critical") critical += 1;
    else if (alert.severity === "warning") warning += 1;
    else info += 1;
  }

  return {
    totalActive: state.alerts.length,
    unacknowledged,
    critical,
    warning,
    info,
    acknowledged,
    resolvedHistory: state.history.length,
  };
}

function sortAlertRecords(records: readonly QuotaAlertRecord[]): QuotaAlertRecord[] {
  return [...records].sort((a, b) => {
    const statusDiff = STATUS_SORT_RANK[a.status] - STATUS_SORT_RANK[b.status];
    if (statusDiff !== 0) return statusDiff;
    const sevDiff = SEVERITY_SORT_RANK[a.severity] - SEVERITY_SORT_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const timeCmp = b.lastSeenAt.localeCompare(a.lastSeenAt);
    if (timeCmp !== 0) return timeCmp;
    return a.id.localeCompare(b.id);
  });
}

export function projectSafeAlertsPayload(
  source: PersistedAlertState | AlertEvaluationResult,
  filter: AlertListFilter = {},
): SafeAlertsPayload {
  const state = "state" in source ? source.state : source;
  const safeState = projectSafeAlertState(state, filter.homeDir);
  const status = filter.status ?? "open";
  const severity = normalizeAlertSeverityFilter(filter.severity);

  let selected: QuotaAlertRecord[];
  switch (status) {
    case "active":
      selected = safeState.alerts.filter((a) => a.status === "active");
      break;
    case "acknowledged":
      selected = safeState.alerts.filter((a) => a.status === "acknowledged");
      break;
    case "resolved":
      selected = [...safeState.history].reverse();
      break;
    case "all":
      selected = [...sortAlertRecords(safeState.alerts), ...[...safeState.history].reverse()];
      break;
    default:
      selected = sortAlertRecords(safeState.alerts);
      break;
  }

  if (status === "active" || status === "acknowledged") {
    selected = sortAlertRecords(selected);
  }

  if (severity) {
    selected = selected.filter((a) => a.severity === severity);
  }

  if (filter.limit !== undefined) {
    const bounded = Math.max(1, Math.min(Math.floor(filter.limit), MAX_ALERT_LIST_LIMIT));
    selected = selected.slice(0, bounded);
  }

  return {
    capturedAt: safeState.updatedAt,
    thresholds: { ...safeState.thresholds },
    alerts: selected,
    summary: summarizeAlertState(safeState),
  };
}

function isValidPersistedAlertRecord(raw: unknown): raw is QuotaAlertRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string") return false;
  try {
    assertSafeAlertId(r.id);
  } catch {
    return false;
  }
  return (
    typeof r.episodeKey === "string" &&
    r.episodeKey.length > 0 &&
    typeof r.kind === "string" &&
    VALID_ALERT_KINDS.has(r.kind as QuotaAlertKind) &&
    typeof r.severity === "string" &&
    VALID_ALERT_SEVERITIES.has(r.severity as QuotaAlertSeverity) &&
    typeof r.status === "string" &&
    VALID_ALERT_STATUSES.has(r.status as QuotaAlertStatus) &&
    typeof r.accountId === "string" &&
    typeof r.accountLabel === "string" &&
    typeof r.provider === "string" &&
    typeof r.windowKind === "string" &&
    VALID_WINDOW_KINDS.has(r.windowKind as QuotaWindowKind) &&
    typeof r.title === "string" &&
    typeof r.message === "string" &&
    typeof r.recommendedAction === "string" &&
    typeof r.firstTriggeredAt === "string" &&
    typeof r.lastSeenAt === "string" &&
    typeof r.occurrenceCount === "number" &&
    Number.isFinite(r.occurrenceCount)
  );
}

export function resolveAlertStatePath(storeOrHome: HeadraceStore | string): string {
  const homeDir = typeof storeOrHome === "string" ? storeOrHome : storeOrHome.homeDir;
  return path.join(homeDir, "state", "alerts.json");
}

export function loadAlertStateFromStore(
  store: HeadraceStore,
  fallbackThresholds?: QuotaAlertThresholds,
): PersistedAlertState {
  const defaults = fallbackThresholds
    ? resolveAlertThresholds(fallbackThresholds)
    : { ...DEFAULT_ALERT_THRESHOLDS };
  const filePath = resolveAlertStatePath(store);
  let raw: unknown;
  try {
    raw = readJsonIfExists<unknown>(filePath, null);
  } catch {
    return createEmptyAlertState(defaults);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyAlertState(defaults);
  }
  const parsed = raw as Partial<PersistedAlertState>;
  let thresholds = defaults;
  if (parsed.thresholds && typeof parsed.thresholds === "object") {
    try {
      thresholds = resolveAlertThresholds(parsed.thresholds);
    } catch {
      thresholds = defaults;
    }
  }
  const alerts = Array.isArray(parsed.alerts)
    ? parsed.alerts.filter(isValidPersistedAlertRecord)
    : [];
  const history = Array.isArray(parsed.history)
    ? parsed.history.filter(isValidPersistedAlertRecord).slice(-MAX_ALERT_HISTORY)
    : [];
  const surplusEmittedByKey: Record<string, string> = {};
  if (
    parsed.surplusEmittedByKey &&
    typeof parsed.surplusEmittedByKey === "object" &&
    !Array.isArray(parsed.surplusEmittedByKey)
  ) {
    for (const [k, v] of Object.entries(parsed.surplusEmittedByKey).slice(
      -MAX_SURPLUS_TRACKED_KEYS,
    )) {
      if (typeof k === "string" && typeof v === "string" && !RESERVED_KEYS.has(k)) {
        surplusEmittedByKey[k] = v;
      }
    }
  }
  return projectSafeAlertState(
    {
      schemaVersion: 1,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      thresholds,
      alerts,
      history,
      surplusEmittedByKey,
    },
    store.homeDir,
  );
}

export function saveAlertStateToStore(store: HeadraceStore, state: PersistedAlertState): void {
  const filePath = resolveAlertStatePath(store);
  const safe = projectSafeAlertState(state, store.homeDir);
  writeJsonAtomic(filePath, safe);
}

interface EvaluatedWindowTarget {
  episodeKey: string;
  entry: AccountRunwayForecast;
  windowKind: QuotaWindowKind;
  poolId?: string;
  poolLabel?: string;
  remainingPercent: number | null;
  hoursUntilReset: number | null;
  projectedHoursToExhaustion: number | null;
  projectedRemainingAtResetPercent: number | null;
  resetsAt?: string;
  paceStatus: RunwayPaceStatus;
  throttledByHealth: boolean;
}

function isWindowThrottled(windowKind: QuotaWindowKind, health: AccountHealthState): boolean {
  if (health === "throttled_weekly") return true;
  if (health === "throttled_burst") return windowKind === "burst_5h";
  return false;
}

function extractWindowTargets(
  runway: PoolRunwayReport,
  disabledAccountIds: ReadonlySet<string>,
): EvaluatedWindowTarget[] {
  const targets: EvaluatedWindowTarget[] = [];

  for (const entry of runway.entries) {
    if (entry.health === "disabled" || disabledAccountIds.has(entry.accountId)) {
      continue;
    }
    if (entry.billingKind === "api_payg") {
      continue;
    }
    if (entry.billingKind === "local_free" && entry.windows.length === 0) {
      continue;
    }

    if (entry.windows.length > 0) {
      for (const win of entry.windows) {
        const poolId = normalizePoolId(win.poolId ?? entry.poolId);
        const episodeKey = `${entry.accountId}:${poolId ?? "default"}:${win.kind}`;
        const throttledByHealth = isWindowThrottled(win.kind, entry.health);
        const paceStatus: RunwayPaceStatus = throttledByHealth ? "exhausted" : win.paceStatus;
        targets.push({
          episodeKey,
          entry,
          windowKind: win.kind,
          ...(poolId ? { poolId } : {}),
          ...(entry.poolLabel ? { poolLabel: entry.poolLabel } : {}),
          remainingPercent: Math.round(Math.max(0, Math.min(1, win.remainingFraction)) * 100),
          hoursUntilReset: win.hoursUntilReset,
          projectedHoursToExhaustion: win.projectedHoursToExhaustion,
          projectedRemainingAtResetPercent: Math.round(
            Math.max(0, Math.min(1, win.projectedRemainingAtReset)) * 100,
          ),
          ...(win.resetsAt ? { resetsAt: win.resetsAt } : {}),
          paceStatus,
          throttledByHealth,
        });
      }
      continue;
    }

    // Fallback when a runway entry has summary metrics without expanded window rows.
    const inferredKind: QuotaWindowKind | undefined =
      entry.primaryWindowKind ??
      (entry.health === "throttled_burst"
        ? "burst_5h"
        : entry.health === "throttled_weekly" ||
            entry.paceStatus === "exhausted" ||
            entry.remainingFraction !== null
          ? "weekly"
          : undefined);
    if (!inferredKind) continue;

    const poolId = normalizePoolId(entry.poolId);
    const episodeKey = `${entry.accountId}:${poolId ?? "default"}:${inferredKind}`;
    const throttledByHealth = isWindowThrottled(inferredKind, entry.health);
    const paceStatus: RunwayPaceStatus = throttledByHealth ? "exhausted" : entry.paceStatus;

    targets.push({
      episodeKey,
      entry,
      windowKind: inferredKind,
      ...(poolId ? { poolId } : {}),
      ...(entry.poolLabel ? { poolLabel: entry.poolLabel } : {}),
      remainingPercent:
        entry.remainingFraction !== null
          ? Math.round(Math.max(0, Math.min(1, entry.remainingFraction)) * 100)
          : null,
      hoursUntilReset: entry.hoursUntilReset,
      projectedHoursToExhaustion: entry.projectedHoursToExhaustion,
      projectedRemainingAtResetPercent:
        entry.projectedRemainingAtReset !== null
          ? Math.round(Math.max(0, Math.min(1, entry.projectedRemainingAtReset)) * 100)
          : null,
      paceStatus,
      throttledByHealth,
    });
  }

  return targets;
}

function classifyShortageKind(
  target: EvaluatedWindowTarget,
  thresholds: QuotaAlertThresholds,
): "low_quota_warning" | "low_quota_critical" | "quota_exhausted" | null {
  const pct = target.remainingPercent;
  if (
    target.paceStatus === "exhausted" ||
    target.throttledByHealth ||
    (pct !== null && pct <= EXHAUSTED_REMAINING_PERCENT_FLOOR)
  ) {
    return "quota_exhausted";
  }

  const burningFastImminent =
    target.paceStatus === "burning_fast" &&
    target.projectedHoursToExhaustion !== null &&
    target.projectedHoursToExhaustion < BURNING_FAST_CRITICAL_RUNWAY_HOURS &&
    (target.hoursUntilReset === null || target.projectedHoursToExhaustion < target.hoursUntilReset);

  if ((pct !== null && pct <= thresholds.criticalRemainingPercent) || burningFastImminent) {
    return "low_quota_critical";
  }

  if (pct !== null && pct <= thresholds.warnRemainingPercent) {
    return "low_quota_warning";
  }

  return null;
}

function isSurplusExpiringTarget(
  target: EvaluatedWindowTarget,
  thresholds: QuotaAlertThresholds,
): boolean {
  if (target.entry.health !== "healthy") return false;
  if (target.entry.billingKind === "api_payg" || target.entry.billingKind === "local_free") {
    return false;
  }
  if (target.paceStatus !== "surplus_expiring") return false;
  if (target.hoursUntilReset === null || target.hoursUntilReset <= 0) return false;
  if (target.hoursUntilReset > thresholds.surplusHoursThreshold) return false;
  if (
    target.remainingPercent === null ||
    target.remainingPercent < thresholds.surplusMinRemainingPercent
  ) {
    return false;
  }
  return true;
}

function normalizeResetWindowToken(
  resetsAt: string | undefined,
  nowMs: number,
  hoursUntilReset: number | null,
): string {
  if (resetsAt) {
    const ms = Date.parse(resetsAt);
    if (Number.isFinite(ms)) {
      const roundedMin = Math.round(ms / MINUTE_MS) * MINUTE_MS;
      return new Date(roundedMin).toISOString();
    }
    return resetsAt;
  }
  if (hoursUntilReset !== null && Number.isFinite(hoursUntilReset)) {
    const estimatedResetMs = nowMs + Math.max(0, hoursUntilReset) * HOUR_MS;
    const roundedHour = Math.round(estimatedResetMs / HOUR_MS) * HOUR_MS;
    return `approx:${new Date(roundedHour).toISOString()}`;
  }
  return "unknown";
}

function hasResetWindowRolledOver(prevResetsAt?: string, nextResetsAt?: string): boolean {
  if (!prevResetsAt || !nextResetsAt) return false;
  const prevMs = Date.parse(prevResetsAt);
  const nextMs = Date.parse(nextResetsAt);
  if (!Number.isFinite(prevMs) || !Number.isFinite(nextMs)) return false;
  return Math.abs(nextMs - prevMs) > RESET_WINDOW_CHANGE_TOLERANCE_MS;
}

function severityForKind(kind: QuotaAlertKind): QuotaAlertSeverity {
  switch (kind) {
    case "quota_exhausted":
    case "low_quota_critical":
    case "guardrail_hard_budget":
      return "critical";
    case "low_quota_warning":
    case "guardrail_soft_budget":
      return "warning";
    case "reset_recovered":
    case "surplus_expiring":
      return "info";
  }
}

type RunwayAlertKind = Exclude<QuotaAlertKind, "guardrail_soft_budget" | "guardrail_hard_budget">;
type GuardrailBudgetAlertKind = "guardrail_soft_budget" | "guardrail_hard_budget";

interface GuardrailBudgetLane {
  episodeKey: typeof GUARDRAIL_DAILY_EPISODE_KEY | typeof GUARDRAIL_MONTHLY_EPISODE_KEY;
  windowKind: "daily" | "monthly";
  resetsAt: string;
  hoursUntilReset: number;
  desiredKind: GuardrailBudgetAlertKind | null;
  breach?: GuardrailBreach;
}

function computeNextUtcMidnightMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

function computeNextUtcMonthStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
}

function buildGuardrailAlertCopy(
  kind: GuardrailBudgetAlertKind,
  windowKind: "daily" | "monthly",
  breach: GuardrailBreach,
  hoursUntilReset: number,
): { title: string; message: string; recommendedAction: string } {
  const resetStr = formatHoursCompact(hoursUntilReset);
  const currentStr = `$${breach.currentUsd.toFixed(2)}`;
  const limitStr = `$${breach.limitUsd.toFixed(2)}`;

  if (kind === "guardrail_hard_budget") {
    const title = `Hard ${windowKind} budget exceeded (${currentStr} / ${limitStr})`;
    const message = `${breach.message} Resets in ${resetStr}.`;
    const recommendedAction =
      breach.policy === "downgrade_local"
        ? `Hard ${windowKind} cap active (downgrade_local): non-free workloads downgrade to local_free models until UTC ${windowKind} reset in ${resetStr} or cap increase.`
        : breach.policy === "block_non_free"
          ? `Hard ${windowKind} cap active (block_non_free): non-free providers blocked until UTC ${windowKind} reset in ${resetStr} or cap increase.`
          : `Hard ${windowKind} cap reached under warn policy; switch to conserve_cost, enable downgrade_local, or raise the ${windowKind} limit.`;
    return { title, message, recommendedAction };
  }

  const title = `Soft ${windowKind} budget warning (${currentStr} / ${limitStr})`;
  const message = `${breach.message} Resets in ${resetStr}.`;
  const recommendedAction = `Monitor ${windowKind} UTC spend or shift heavy background/swarm workloads to local_free or expiring surplus pools until UTC ${windowKind} reset in ${resetStr}.`;
  return { title, message, recommendedAction };
}

function buildGuardrailAlertRecord(
  kind: GuardrailBudgetAlertKind,
  lane: GuardrailBudgetLane,
  breach: GuardrailBreach,
  nowIso: string,
  homeDir?: string,
  shouldNotify = true,
): QuotaAlertRecord {
  const copy = buildGuardrailAlertCopy(kind, lane.windowKind, breach, lane.hoursUntilReset);
  return projectSafeAlertRecord(
    {
      id: makeAlertId(),
      episodeKey: lane.episodeKey,
      kind,
      severity: severityForKind(kind),
      status: "active",
      accountId: "guardrails",
      accountLabel: "Spend Guardrails",
      provider: "custom",
      windowKind: lane.windowKind,
      remainingPercent: null,
      hoursUntilReset: lane.hoursUntilReset,
      projectedHoursToExhaustion: null,
      projectedRemainingAtResetPercent: null,
      resetsAt: lane.resetsAt,
      paceStatus: kind === "guardrail_hard_budget" ? "exhausted" : "burning_fast",
      title: copy.title,
      message: copy.message,
      recommendedAction: copy.recommendedAction,
      firstTriggeredAt: nowIso,
      lastSeenAt: nowIso,
      ...(shouldNotify ? { lastNotifiedAt: nowIso } : {}),
      occurrenceCount: 1,
    },
    homeDir,
  );
}

function updateGuardrailAlertRecordInPlace(
  existing: QuotaAlertRecord,
  lane: GuardrailBudgetLane,
  breach: GuardrailBreach,
  nowIso: string,
  homeDir?: string,
): QuotaAlertRecord {
  const kind = existing.kind as GuardrailBudgetAlertKind;
  const copy = buildGuardrailAlertCopy(kind, lane.windowKind, breach, lane.hoursUntilReset);
  return projectSafeAlertRecord(
    {
      ...existing,
      accountId: "guardrails",
      accountLabel: "Spend Guardrails",
      provider: "custom",
      windowKind: lane.windowKind,
      remainingPercent: null,
      hoursUntilReset: lane.hoursUntilReset,
      projectedHoursToExhaustion: null,
      projectedRemainingAtResetPercent: null,
      resetsAt: lane.resetsAt,
      paceStatus: kind === "guardrail_hard_budget" ? "exhausted" : "burning_fast",
      title: copy.title,
      message: copy.message,
      recommendedAction: copy.recommendedAction,
      lastSeenAt: nowIso,
      occurrenceCount: existing.occurrenceCount + 1,
    },
    homeDir,
  );
}

function buildAlertCopy(
  kind: RunwayAlertKind,
  target: EvaluatedWindowTarget,
): { title: string; message: string; recommendedAction: string } {
  const displayName = formatTargetDisplayName(target.entry.label, target.poolId, target.poolLabel);
  const winLabel = formatWindowLabel(target.windowKind);
  const pctStr = target.remainingPercent !== null ? `${target.remainingPercent}%` : "low";
  const resetStr = formatHoursCompact(target.hoursUntilReset);
  const shiftNote =
    target.entry.shiftTargets && target.entry.shiftTargets.length > 0
      ? ` Shift traffic to ${target.entry.shiftTargets.join(", ")}.`
      : "";

  switch (kind) {
    case "quota_exhausted": {
      const title = `Quota exhausted: ${displayName} (${winLabel})`;
      const message = `${displayName} ${winLabel} quota is exhausted (${pctStr} remaining; resets in ${resetStr}).${shiftNote}`;
      const recommendedAction =
        target.entry.recommendedAction ||
        `Wait ${resetStr} for ${winLabel} reset or route to fallback capacity.${shiftNote}`;
      return { title, message, recommendedAction };
    }
    case "low_quota_critical": {
      const runwayClause =
        target.projectedHoursToExhaustion !== null &&
        target.projectedHoursToExhaustion < BURNING_FAST_CRITICAL_RUNWAY_HOURS
          ? ` (~${formatHoursCompact(target.projectedHoursToExhaustion)} runway vs ${resetStr} reset)`
          : ` (resets in ${resetStr})`;
      const title = `Critical quota: ${displayName} (${winLabel})`;
      const message = `${displayName} ${winLabel} quota is critically low at ${pctStr}${runwayClause}.${shiftNote}`;
      const recommendedAction =
        target.entry.recommendedAction ||
        `Conserve heavy workloads or shift traffic off ${displayName}.${shiftNote}`;
      return { title, message, recommendedAction };
    }
    case "low_quota_warning": {
      const title = `Low quota warning: ${displayName} (${winLabel})`;
      const message = `${displayName} ${winLabel} quota is down to ${pctStr} (resets in ${resetStr}).${shiftNote}`;
      const recommendedAction =
        target.entry.recommendedAction ||
        `Monitor ${winLabel} burn rate on ${displayName} until reset in ${resetStr}.`;
      return { title, message, recommendedAction };
    }
    case "reset_recovered": {
      const title = `Quota recovered: ${displayName} (${winLabel})`;
      const message = `${displayName} ${winLabel} quota recovered to ${pctStr} (resets in ${resetStr}).`;
      const recommendedAction = `Capacity restored on ${displayName}; normal routing resumed.`;
      return { title, message, recommendedAction };
    }
    case "surplus_expiring": {
      const unusedStr =
        target.projectedRemainingAtResetPercent !== null
          ? ` (~${target.projectedRemainingAtResetPercent}% projected unused)`
          : "";
      const title = `Surplus expiring: ${displayName} (${winLabel})`;
      const message = `${displayName} has ${pctStr} ${winLabel} quota expiring in ${resetStr}${unusedStr}. Use it before you lose it — drain via headrace/drain_first.`;
      const recommendedAction = `Use it before you lose it — drain via headrace/drain_first before ${winLabel} resets in ${resetStr}.`;
      return { title, message, recommendedAction };
    }
  }
}

function buildAlertRecord(
  kind: RunwayAlertKind,
  target: EvaluatedWindowTarget,
  nowIso: string,
  homeDir?: string,
  shouldNotify = true,
): QuotaAlertRecord {
  const copy = buildAlertCopy(kind, target);
  return projectSafeAlertRecord(
    {
      id: makeAlertId(),
      episodeKey: target.episodeKey,
      kind,
      severity: severityForKind(kind),
      status: "active",
      accountId: target.entry.accountId,
      accountLabel: target.entry.label,
      provider: target.entry.provider,
      ...(target.poolId ? { poolId: target.poolId } : {}),
      ...(target.poolLabel ? { poolLabel: target.poolLabel } : {}),
      windowKind: target.windowKind,
      remainingPercent: target.remainingPercent,
      hoursUntilReset: target.hoursUntilReset,
      projectedHoursToExhaustion: target.projectedHoursToExhaustion,
      projectedRemainingAtResetPercent: target.projectedRemainingAtResetPercent,
      ...(target.resetsAt ? { resetsAt: target.resetsAt } : {}),
      paceStatus: target.paceStatus,
      title: copy.title,
      message: copy.message,
      recommendedAction: copy.recommendedAction,
      ...(target.entry.shiftTargets && target.entry.shiftTargets.length > 0
        ? { shiftTargets: [...target.entry.shiftTargets] }
        : {}),
      firstTriggeredAt: nowIso,
      lastSeenAt: nowIso,
      ...(shouldNotify ? { lastNotifiedAt: nowIso } : {}),
      occurrenceCount: 1,
    },
    homeDir,
  );
}

function updateAlertRecordInPlace(
  existing: QuotaAlertRecord,
  target: EvaluatedWindowTarget,
  nowIso: string,
  homeDir?: string,
): QuotaAlertRecord {
  const copy = buildAlertCopy(existing.kind as RunwayAlertKind, target);
  return projectSafeAlertRecord(
    {
      ...existing,
      accountLabel: target.entry.label,
      ...(target.poolId ? { poolId: target.poolId } : {}),
      ...(target.poolLabel ? { poolLabel: target.poolLabel } : {}),
      remainingPercent: target.remainingPercent,
      hoursUntilReset: target.hoursUntilReset,
      projectedHoursToExhaustion: target.projectedHoursToExhaustion,
      projectedRemainingAtResetPercent: target.projectedRemainingAtResetPercent,
      ...(target.resetsAt ? { resetsAt: target.resetsAt } : {}),
      paceStatus: target.paceStatus,
      title: copy.title,
      message: copy.message,
      recommendedAction: copy.recommendedAction,
      ...(target.entry.shiftTargets && target.entry.shiftTargets.length > 0
        ? { shiftTargets: [...target.entry.shiftTargets] }
        : { shiftTargets: undefined }),
      lastSeenAt: nowIso,
      occurrenceCount: existing.occurrenceCount + 1,
    },
    homeDir,
  );
}

function resolveAlertRecord(
  existing: QuotaAlertRecord,
  nowIso: string,
  supersededById?: string,
): QuotaAlertRecord {
  return {
    ...existing,
    status: "resolved",
    lastSeenAt: nowIso,
    resolvedAt: nowIso,
    ...(supersededById ? { supersededById } : {}),
  };
}

function isWithinReemitCooldown(
  history: readonly QuotaAlertRecord[],
  episodeKey: string,
  kind: QuotaAlertKind,
  resetsAt: string | undefined,
  nowMs: number,
  reemitCooldownMs: number,
): boolean {
  if (reemitCooldownMs <= 0) return false;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const rec = history[i];
    if (!rec || rec.episodeKey !== episodeKey || rec.kind !== kind) continue;
    if (hasResetWindowRolledOver(rec.resetsAt, resetsAt)) {
      return false;
    }
    const lastNotifiedMs = Date.parse(rec.lastNotifiedAt ?? rec.firstTriggeredAt);
    if (Number.isFinite(lastNotifiedMs) && nowMs - lastNotifiedMs < reemitCooldownMs) {
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Pure stateful alert evaluation over a `PoolRunwayReport` and previous `PersistedAlertState`.
 * Deduplicates unchanged ticks, escalates across acked lower-severity alerts, emits
 * `reset_recovered` after exhausted/critical recovery, and fires `surplus_expiring` once per reset window.
 */
export function evaluateRunwayAlerts(
  runway: PoolRunwayReport,
  prevState: PersistedAlertState | null | undefined,
  thresholdsInput?: QuotaAlertThresholdOverrides,
  nowMs = Date.now(),
  options?: {
    accounts?: readonly AccountRecord[];
    homeDir?: string;
    guardrails?: GuardrailsConfig;
    currentSpend?: GuardrailCurrentSpend;
  },
): AlertEvaluationResult {
  const thresholds = resolveAlertThresholds(
    thresholdsInput ?? prevState?.thresholds ?? DEFAULT_ALERT_THRESHOLDS,
  );
  const nowIso = new Date(nowMs).toISOString();
  const baseState = prevState
    ? projectSafeAlertState(prevState, options?.homeDir)
    : createEmptyAlertState(thresholds, nowMs);

  const disabledAccountIds = new Set<string>();
  if (options?.accounts) {
    for (const acc of options.accounts) {
      if (acc.health === "disabled") {
        disabledAccountIds.add(acc.id);
      }
    }
  }

  const targets = extractWindowTargets(runway, disabledAccountIds);
  const seenRunwayKeys = new Set<string>();
  const seenGuardrailKeys = new Set<string>();

  const prevShortageByKey = new Map<string, QuotaAlertRecord>();
  const prevRecoveryByKey = new Map<string, QuotaAlertRecord>();
  const prevSurplusByKey = new Map<string, QuotaAlertRecord>();
  const prevGuardrailByKey = new Map<string, QuotaAlertRecord>();

  for (const rec of baseState.alerts) {
    if (SHORTAGE_KINDS.has(rec.kind)) {
      prevShortageByKey.set(rec.episodeKey, rec);
    } else if (rec.kind === "reset_recovered") {
      prevRecoveryByKey.set(rec.episodeKey, rec);
    } else if (rec.kind === "surplus_expiring") {
      prevSurplusByKey.set(rec.episodeKey, rec);
    } else if (GUARDRAIL_BUDGET_KINDS.has(rec.kind)) {
      prevGuardrailByKey.set(rec.episodeKey, rec);
    }
  }

  const nextAlerts: QuotaAlertRecord[] = [];
  const nextHistory: QuotaAlertRecord[] = [...baseState.history];
  const nextSurplusEmitted: Record<string, string> = { ...baseState.surplusEmittedByKey };
  const transitions: QuotaAlertTransitionEvent[] = [];

  for (const target of targets) {
    seenRunwayKeys.add(target.episodeKey);
    const prevShortage = prevShortageByKey.get(target.episodeKey);
    const prevRecovery = prevRecoveryByKey.get(target.episodeKey);
    const prevSurplus = prevSurplusByKey.get(target.episodeKey);

    const desiredShortage = classifyShortageKind(target, thresholds);

    // 1. Evaluate shortage & recovery lane.
    if (desiredShortage === null) {
      if (prevShortage) {
        const resolved = resolveAlertRecord(prevShortage, nowIso);
        nextHistory.push(resolved);
        const wasSevere =
          prevShortage.kind === "quota_exhausted" || prevShortage.kind === "low_quota_critical";
        const isRecoveredHealthy =
          (target.entry.health === "healthy" || target.entry.health === "degraded") &&
          target.remainingPercent !== null &&
          target.remainingPercent > thresholds.warnRemainingPercent;

        if (wasSevere && isRecoveredHealthy) {
          if (prevRecovery) {
            nextHistory.push(resolveAlertRecord(prevRecovery, nowIso));
          }
          const recoveryRecord = buildAlertRecord(
            "reset_recovered",
            target,
            nowIso,
            options?.homeDir,
            true,
          );
          nextAlerts.push(recoveryRecord);
          transitions.push({
            type: "alert_recovered",
            timestamp: nowIso,
            alert: recoveryRecord,
            previousAlertId: prevShortage.id,
            previousKind: prevShortage.kind,
            shouldNotify: true,
          });
        } else {
          transitions.push({
            type: "alert_resolved",
            timestamp: nowIso,
            alert: resolved,
            previousAlertId: prevShortage.id,
            previousKind: prevShortage.kind,
            shouldNotify: false,
          });
          if (prevRecovery) {
            nextAlerts.push(
              updateAlertRecordInPlace(prevRecovery, target, nowIso, options?.homeDir),
            );
          }
        }
      } else if (prevRecovery) {
        // Deduplicate existing recovery notice on repeated healthy ticks.
        nextAlerts.push(updateAlertRecordInPlace(prevRecovery, target, nowIso, options?.homeDir));
      }
    } else {
      // Currently in shortage: resolve any lingering recovery notice on this key.
      if (prevRecovery) {
        nextHistory.push(resolveAlertRecord(prevRecovery, nowIso));
      }

      if (!prevShortage) {
        const antiFlapSuppressed = isWithinReemitCooldown(
          nextHistory,
          target.episodeKey,
          desiredShortage,
          target.resetsAt,
          nowMs,
          thresholds.reemitCooldownMs,
        );
        const created = buildAlertRecord(
          desiredShortage,
          target,
          nowIso,
          options?.homeDir,
          !antiFlapSuppressed,
        );
        nextAlerts.push(created);
        transitions.push({
          type: "alert_triggered",
          timestamp: nowIso,
          alert: created,
          shouldNotify: !antiFlapSuppressed,
        });
      } else {
        const prevKind = prevShortage.kind as
          | "low_quota_warning"
          | "low_quota_critical"
          | "quota_exhausted";
        const rolledOver = hasResetWindowRolledOver(prevShortage.resetsAt, target.resetsAt);
        const prevRank = SHORTAGE_RANK[prevKind];
        const nextRank = SHORTAGE_RANK[desiredShortage];

        if (nextRank > prevRank) {
          // Escalation (warning -> critical -> exhausted) supersedes prior ack and re-notifies.
          const escalated = buildAlertRecord(
            desiredShortage,
            target,
            nowIso,
            options?.homeDir,
            true,
          );
          const resolvedPrev = resolveAlertRecord(prevShortage, nowIso, escalated.id);
          nextHistory.push(resolvedPrev);
          nextAlerts.push(escalated);
          transitions.push({
            type: "alert_escalated",
            timestamp: nowIso,
            alert: escalated,
            previousAlertId: prevShortage.id,
            previousKind: prevShortage.kind,
            shouldNotify: true,
          });
        } else if (nextRank === prevRank && !rolledOver) {
          // Same episode & severity: deduplicate cleanly and preserve ack status.
          nextAlerts.push(updateAlertRecordInPlace(prevShortage, target, nowIso, options?.homeDir));
        } else if (nextRank === prevRank && rolledOver) {
          // Same severity in a brand-new reset window: resolve old episode and trigger new episode.
          const created = buildAlertRecord(desiredShortage, target, nowIso, options?.homeDir, true);
          nextHistory.push(resolveAlertRecord(prevShortage, nowIso, created.id));
          nextAlerts.push(created);
          transitions.push({
            type: "alert_triggered",
            timestamp: nowIso,
            alert: created,
            previousAlertId: prevShortage.id,
            previousKind: prevShortage.kind,
            shouldNotify: true,
          });
        } else {
          // Partial de-escalation (still in shortage): update without spamming a new notification,
          // while emitting non-notifying transitions so SSE subscribers refresh immediately and
          // never stay stuck on a superseded (404) alert ID.
          const downgraded = buildAlertRecord(
            desiredShortage,
            target,
            nowIso,
            options?.homeDir,
            false,
          );
          if (prevShortage.status === "acknowledged" && !rolledOver) {
            downgraded.status = "acknowledged";
            downgraded.acknowledgedAt = prevShortage.acknowledgedAt;
          }
          const resolvedPrev = resolveAlertRecord(prevShortage, nowIso, downgraded.id);
          nextHistory.push(resolvedPrev);
          nextAlerts.push(downgraded);
          transitions.push(
            {
              type: "alert_resolved",
              timestamp: nowIso,
              alert: resolvedPrev,
              previousAlertId: prevShortage.id,
              previousKind: prevShortage.kind,
              shouldNotify: false,
            },
            {
              type: "alert_triggered",
              timestamp: nowIso,
              alert: downgraded,
              previousAlertId: prevShortage.id,
              previousKind: prevShortage.kind,
              shouldNotify: false,
            },
          );
        }
      }
    }

    // 2. Evaluate surplus_expiring lane (independent of recovery, suppressed during shortage).
    const surplusActiveNow =
      desiredShortage === null && isSurplusExpiringTarget(target, thresholds);
    const windowToken = normalizeResetWindowToken(target.resetsAt, nowMs, target.hoursUntilReset);

    if (surplusActiveNow) {
      const lastEmittedToken = nextSurplusEmitted[target.episodeKey];
      if (prevSurplus && lastEmittedToken === windowToken) {
        // Same expiring window: deduplicate cleanly.
        nextAlerts.push(updateAlertRecordInPlace(prevSurplus, target, nowIso, options?.homeDir));
      } else if (lastEmittedToken === windowToken) {
        // Already emitted & resolved/dismissed for this exact reset window: do not re-spam.
      } else {
        if (prevSurplus) {
          nextHistory.push(resolveAlertRecord(prevSurplus, nowIso));
        }
        nextSurplusEmitted[target.episodeKey] = windowToken;
        const surplusAlert = buildAlertRecord(
          "surplus_expiring",
          target,
          nowIso,
          options?.homeDir,
          true,
        );
        nextAlerts.push(surplusAlert);
        transitions.push({
          type: "alert_triggered",
          timestamp: nowIso,
          alert: surplusAlert,
          shouldNotify: true,
        });
      }
    } else if (prevSurplus) {
      const resolved = resolveAlertRecord(prevSurplus, nowIso);
      nextHistory.push(resolved);
      transitions.push({
        type: "alert_resolved",
        timestamp: nowIso,
        alert: resolved,
        previousAlertId: prevSurplus.id,
        previousKind: prevSurplus.kind,
        shouldNotify: false,
      });
    }
  }

  // 2b. Evaluate autonomous spend guardrail budget lanes (daily & monthly UTC horizons).
  // Zero noise when disabled or omitted: skip lane emission so step 3 resolves any previously open guardrail episodes.
  if (options?.guardrails?.enabled === true) {
    const guardrailEval = evaluateGuardrails({
      accounts: options.accounts ?? [],
      config: options.guardrails,
      trafficClass: "interactive",
      currentSpend: options.currentSpend,
      nowMs,
    });
    const hardDaily = guardrailEval.breaches.find((b) => b.kind === "hard_daily_usd");
    const softDaily = guardrailEval.breaches.find((b) => b.kind === "soft_daily_usd");
    const hardMonthly = guardrailEval.breaches.find((b) => b.kind === "hard_monthly_usd");
    const softMonthly = guardrailEval.breaches.find((b) => b.kind === "soft_monthly_usd");

    const dailyResetMs = computeNextUtcMidnightMs(nowMs);
    const monthlyResetMs = computeNextUtcMonthStartMs(nowMs);

    const lanes: GuardrailBudgetLane[] = [
      {
        episodeKey: GUARDRAIL_DAILY_EPISODE_KEY,
        windowKind: "daily",
        resetsAt: new Date(dailyResetMs).toISOString(),
        hoursUntilReset: round2(Math.max(0, (dailyResetMs - nowMs) / HOUR_MS)),
        desiredKind: hardDaily
          ? "guardrail_hard_budget"
          : softDaily
            ? "guardrail_soft_budget"
            : null,
        breach: hardDaily ?? softDaily,
      },
      {
        episodeKey: GUARDRAIL_MONTHLY_EPISODE_KEY,
        windowKind: "monthly",
        resetsAt: new Date(monthlyResetMs).toISOString(),
        hoursUntilReset: round2(Math.max(0, (monthlyResetMs - nowMs) / HOUR_MS)),
        desiredKind: hardMonthly
          ? "guardrail_hard_budget"
          : softMonthly
            ? "guardrail_soft_budget"
            : null,
        breach: hardMonthly ?? softMonthly,
      },
    ];

    for (const lane of lanes) {
      seenGuardrailKeys.add(lane.episodeKey);
      const prev = prevGuardrailByKey.get(lane.episodeKey);

      if (lane.desiredKind === null || !lane.breach) {
        if (prev) {
          const resolved = resolveAlertRecord(prev, nowIso);
          nextHistory.push(resolved);
          transitions.push({
            type: "alert_resolved",
            timestamp: nowIso,
            alert: resolved,
            previousAlertId: prev.id,
            previousKind: prev.kind,
            shouldNotify: false,
          });
        }
        continue;
      }

      if (!prev) {
        const antiFlapSuppressed = isWithinReemitCooldown(
          nextHistory,
          lane.episodeKey,
          lane.desiredKind,
          lane.resetsAt,
          nowMs,
          thresholds.reemitCooldownMs,
        );
        const created = buildGuardrailAlertRecord(
          lane.desiredKind,
          lane,
          lane.breach,
          nowIso,
          options.homeDir,
          !antiFlapSuppressed,
        );
        nextAlerts.push(created);
        transitions.push({
          type: "alert_triggered",
          timestamp: nowIso,
          alert: created,
          shouldNotify: !antiFlapSuppressed,
        });
        continue;
      }

      const prevKind = prev.kind as GuardrailBudgetAlertKind;
      const rolledOver = hasResetWindowRolledOver(prev.resetsAt, lane.resetsAt);
      const prevRank = GUARDRAIL_BUDGET_RANK[prevKind];
      const nextRank = GUARDRAIL_BUDGET_RANK[lane.desiredKind];

      if (nextRank > prevRank) {
        // Escalation (guardrail_soft_budget -> guardrail_hard_budget) supersedes prior ack and re-notifies.
        const escalated = buildGuardrailAlertRecord(
          lane.desiredKind,
          lane,
          lane.breach,
          nowIso,
          options.homeDir,
          true,
        );
        nextHistory.push(resolveAlertRecord(prev, nowIso, escalated.id));
        nextAlerts.push(escalated);
        transitions.push({
          type: "alert_escalated",
          timestamp: nowIso,
          alert: escalated,
          previousAlertId: prev.id,
          previousKind: prev.kind,
          shouldNotify: true,
        });
      } else if (nextRank === prevRank && !rolledOver) {
        // Same UTC horizon & severity: deduplicate cleanly and preserve acknowledgment.
        nextAlerts.push(
          updateGuardrailAlertRecordInPlace(prev, lane, lane.breach, nowIso, options.homeDir),
        );
      } else if (nextRank === prevRank && rolledOver) {
        // UTC day/month rollover: resolve previous episode and start a brand-new active episode.
        const created = buildGuardrailAlertRecord(
          lane.desiredKind,
          lane,
          lane.breach,
          nowIso,
          options.homeDir,
          true,
        );
        nextHistory.push(resolveAlertRecord(prev, nowIso, created.id));
        nextAlerts.push(created);
        transitions.push({
          type: "alert_triggered",
          timestamp: nowIso,
          alert: created,
          previousAlertId: prev.id,
          previousKind: prev.kind,
          shouldNotify: true,
        });
      } else {
        // De-escalation (guardrail_hard_budget -> guardrail_soft_budget):
        // across UTC rollover treat as a fresh notifying episode; inside same UTC window preserve ack without spamming.
        const notifyOnDeesc = rolledOver;
        const downgraded = buildGuardrailAlertRecord(
          lane.desiredKind,
          lane,
          lane.breach,
          nowIso,
          options.homeDir,
          notifyOnDeesc,
        );
        if (prev.status === "acknowledged" && !rolledOver) {
          downgraded.status = "acknowledged";
          downgraded.acknowledgedAt = prev.acknowledgedAt;
        }
        const resolvedPrev = resolveAlertRecord(prev, nowIso, downgraded.id);
        nextHistory.push(resolvedPrev);
        nextAlerts.push(downgraded);
        transitions.push(
          {
            type: "alert_resolved",
            timestamp: nowIso,
            alert: resolvedPrev,
            previousAlertId: prev.id,
            previousKind: prev.kind,
            shouldNotify: false,
          },
          {
            type: "alert_triggered",
            timestamp: nowIso,
            alert: downgraded,
            previousAlertId: prev.id,
            previousKind: prev.kind,
            shouldNotify: notifyOnDeesc,
          },
        );
      }
    }
  }

  // 3. Resolve alerts whose accounts/pools were removed or disabled (and guardrail alerts when guardrails are disabled).
  for (const rec of baseState.alerts) {
    if (GUARDRAIL_BUDGET_KINDS.has(rec.kind)) {
      if (seenGuardrailKeys.has(rec.episodeKey)) continue;
    } else if (seenRunwayKeys.has(rec.episodeKey)) {
      continue;
    }
    const resolved = resolveAlertRecord(rec, nowIso);
    nextHistory.push(resolved);
    transitions.push({
      type: "alert_resolved",
      timestamp: nowIso,
      alert: resolved,
      previousAlertId: rec.id,
      previousKind: rec.kind,
      shouldNotify: false,
    });
  }

  const boundedHistory = nextHistory.slice(-MAX_ALERT_HISTORY);
  const trimmedSurplusEntries = Object.entries(nextSurplusEmitted).slice(-MAX_SURPLUS_TRACKED_KEYS);
  const boundedSurplus: Record<string, string> = {};
  for (const [k, v] of trimmedSurplusEntries) {
    boundedSurplus[k] = v;
  }

  const nextState: PersistedAlertState = projectSafeAlertState(
    {
      schemaVersion: 1,
      updatedAt: nowIso,
      thresholds,
      alerts: sortAlertRecords(nextAlerts),
      history: boundedHistory,
      surplusEmittedByKey: boundedSurplus,
    },
    options?.homeDir,
  );

  const notifyTransitions = transitions.filter((t) => t.shouldNotify);

  return {
    evaluatedAt: nowIso,
    thresholds,
    state: nextState,
    activeAlerts: nextState.alerts,
    transitions,
    notifyTransitions,
    summary: summarizeAlertState(nextState),
  };
}

export function acknowledgeAlertInState(
  state: PersistedAlertState,
  rawAlertId: string,
  nowMs = Date.now(),
  homeDir?: string,
): AlertAcknowledgeResult {
  const alertId = assertSafeAlertId(rawAlertId);
  const nowIso = new Date(nowMs).toISOString();
  const cloned = projectSafeAlertState(state, homeDir);
  const idx = cloned.alerts.findIndex((a) => a.id === alertId);
  if (idx < 0) {
    return { found: false, changed: false, state: cloned };
  }
  const existing = cloned.alerts[idx];
  if (!existing) {
    return { found: false, changed: false, state: cloned };
  }
  if (existing.status === "acknowledged") {
    return { found: true, changed: false, alert: existing, state: cloned };
  }
  const updated: QuotaAlertRecord = {
    ...existing,
    status: "acknowledged",
    acknowledgedAt: nowIso,
  };
  cloned.alerts[idx] = updated;
  cloned.alerts = sortAlertRecords(cloned.alerts);
  cloned.updatedAt = nowIso;

  const transition: QuotaAlertTransitionEvent = {
    type: "alert_acknowledged",
    timestamp: nowIso,
    alert: updated,
    shouldNotify: false,
  };

  return {
    found: true,
    changed: true,
    alert: updated,
    transition,
    state: cloned,
  };
}

export function acknowledgeAllAlertsInState(
  state: PersistedAlertState,
  nowMs = Date.now(),
  homeDir?: string,
): AlertAcknowledgeAllResult {
  const nowIso = new Date(nowMs).toISOString();
  const cloned = projectSafeAlertState(state, homeDir);
  const transitions: QuotaAlertTransitionEvent[] = [];
  let acknowledgedCount = 0;

  cloned.alerts = sortAlertRecords(
    cloned.alerts.map((alert) => {
      if (alert.status !== "active") return alert;
      acknowledgedCount += 1;
      const updated: QuotaAlertRecord = {
        ...alert,
        status: "acknowledged",
        acknowledgedAt: nowIso,
      };
      transitions.push({
        type: "alert_acknowledged",
        timestamp: nowIso,
        alert: updated,
        shouldNotify: false,
      });
      return updated;
    }),
  );

  if (acknowledgedCount > 0) {
    cloned.updatedAt = nowIso;
  }

  return {
    acknowledgedCount,
    transitions,
    state: cloned,
  };
}

export interface QuotaAlertEngineOptions {
  store?: HeadraceStore;
  thresholds?: QuotaAlertThresholdOverrides;
  env?: NodeJS.ProcessEnv;
  initialState?: PersistedAlertState;
  homeDir?: string;
}

/**
 * Stateful quota alert engine with optional atomic persistence in `$HEADRACE_HOME/state/alerts.json`.
 */
export class QuotaAlertEngine {
  private readonly store?: HeadraceStore;
  private readonly homeDir?: string;
  private thresholds: QuotaAlertThresholds;
  private state: PersistedAlertState;

  constructor(options: QuotaAlertEngineOptions = {}) {
    this.store = options.store;
    this.homeDir = options.homeDir ?? options.store?.homeDir;
    this.thresholds = resolveAlertThresholds(options.thresholds, options.env);
    if (options.initialState) {
      this.state = projectSafeAlertState(options.initialState, this.homeDir);
    } else if (options.store) {
      this.state = loadAlertStateFromStore(options.store, this.thresholds);
      this.state.thresholds = { ...this.thresholds };
    } else {
      this.state = createEmptyAlertState(this.thresholds);
    }
  }

  getThresholds(): QuotaAlertThresholds {
    return { ...this.thresholds };
  }

  getState(): PersistedAlertState {
    return projectSafeAlertState(this.state, this.homeDir);
  }

  reload(): PersistedAlertState {
    if (this.store) {
      this.state = loadAlertStateFromStore(this.store, this.thresholds);
      this.state.thresholds = { ...this.thresholds };
    }
    return this.getState();
  }

  persist(): void {
    if (this.store) {
      saveAlertStateToStore(this.store, this.state);
    }
  }

  evaluate(
    runway: PoolRunwayReport,
    options?: {
      nowMs?: number;
      thresholds?: QuotaAlertThresholdOverrides;
      accounts?: readonly AccountRecord[];
      guardrails?: GuardrailsConfig;
      currentSpend?: GuardrailCurrentSpend;
      persist?: boolean;
    },
  ): AlertEvaluationResult {
    const activeThresholds = options?.thresholds
      ? resolveAlertThresholds({ ...this.thresholds, ...options.thresholds })
      : this.thresholds;
    const result = evaluateRunwayAlerts(
      runway,
      this.state,
      activeThresholds,
      options?.nowMs ?? Date.now(),
      {
        accounts: options?.accounts,
        homeDir: this.homeDir,
        guardrails: options?.guardrails,
        currentSpend: options?.currentSpend,
      },
    );
    this.state = result.state;
    if (options?.persist !== false) {
      this.persist();
    }
    return result;
  }

  acknowledge(alertId: string, nowMs = Date.now(), persist = true): AlertAcknowledgeResult {
    const res = acknowledgeAlertInState(this.state, alertId, nowMs, this.homeDir);
    this.state = res.state;
    if (res.changed && persist) {
      this.persist();
    }
    return res;
  }

  acknowledgeAll(nowMs = Date.now(), persist = true): AlertAcknowledgeAllResult {
    const res = acknowledgeAllAlertsInState(this.state, nowMs, this.homeDir);
    this.state = res.state;
    if (res.acknowledgedCount > 0 && persist) {
      this.persist();
    }
    return res;
  }

  list(filter: AlertListFilter = {}): SafeAlertsPayload {
    return projectSafeAlertsPayload(this.state, {
      ...filter,
      homeDir: filter.homeDir ?? this.homeDir,
    });
  }
}

function padCell(value: string, width: number): string {
  if (value.length >= width) return `${value.slice(0, Math.max(1, width - 1))}…`;
  return value.padEnd(width, " ");
}

/**
 * Renders a concise, scrubbed terminal table for `headrace alerts`.
 */
export function formatAlertsTable(
  alertsOrPayload: readonly QuotaAlertRecord[] | SafeAlertsPayload,
  options?: { emptyMessage?: string; homeDir?: string },
): string {
  const alerts: readonly QuotaAlertRecord[] =
    "alerts" in alertsOrPayload ? alertsOrPayload.alerts : alertsOrPayload;
  if (alerts.length === 0) {
    return stripControlChars(options?.emptyMessage ?? "No quota alerts.").trim();
  }

  const rows = alerts.map((raw) => {
    const rec = projectSafeAlertRecord(raw, options?.homeDir);
    const target = stripControlChars(
      formatTargetDisplayName(rec.accountLabel, rec.poolId, rec.poolLabel),
    );
    const rem = rec.remainingPercent !== null ? `${rec.remainingPercent}%` : "—";
    const reset = formatHoursCompact(rec.hoursUntilReset);
    return {
      id: stripControlChars(rec.id),
      sev: stripControlChars(rec.severity.toUpperCase()),
      status: stripControlChars(rec.status.toUpperCase()),
      kind: stripControlChars(rec.kind),
      target,
      window: stripControlChars(rec.windowKind),
      rem,
      reset,
      action: stripControlChars(rec.recommendedAction || rec.message),
    };
  });

  const headers = [
    ["ID", 18],
    ["SEV", 9],
    ["STATUS", 13],
    ["KIND", 22],
    ["ACCOUNT / POOL", 28],
    ["WIN", 9],
    ["LEFT", 6],
    ["RESET", 7],
    ["ACTION", 48],
  ] as const;

  const headerLine = headers.map(([label, width]) => label.padEnd(width, " ")).join(" ");
  const divider = headers.map(([, width]) => "-".repeat(width)).join(" ");
  const bodyLines = rows.map((r) =>
    [
      padCell(r.id, 18),
      padCell(r.sev, 9),
      padCell(r.status, 13),
      padCell(r.kind, 22),
      padCell(r.target, 28),
      padCell(r.window, 9),
      padCell(r.rem, 6),
      padCell(r.reset, 7),
      padCell(r.action, 48),
    ].join(" "),
  );

  return [headerLine, divider, ...bodyLines].join("\n");
}
