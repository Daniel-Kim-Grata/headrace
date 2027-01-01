import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AuthHealthSupervisorReport,
  buildAuthHealthReport,
  projectSafeAuthHealthReport,
} from "./authHealth.js";
import {
  type DrillHeadroomSignal,
  type DrillNotificationCoverage,
  type DrillSpofEntry,
  type ResilienceDrillReport,
  projectSafeDrillReport,
  runResilienceDrill,
} from "./drill.js";
import {
  type EfficiencyReport,
  computeEfficiencyReport,
  projectSafeEfficiencyReport,
} from "./efficiency.js";
import {
  type ForecastReport,
  computeForecastReport,
  projectSafeForecastReport,
} from "./forecast.js";
import {
  DEFAULT_GUARDRAILS_CONFIG,
  type GuardrailsUpdateInput,
  MAX_RESERVE_FLOOR_PCT,
  loadGuardrailsConfig,
  mutateGuardrailsConfigAtomic,
} from "./guardrails.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import {
  MAX_NOTIFICATION_RULES,
  NOTIFICATION_SEVERITY_RANK,
  type NotificationEventKind,
  type NotificationSeverity,
  type NotificationsConfig,
  NotificationsConflictError,
  type SafeNotificationsConfig,
  createDefaultNotificationsConfig,
  loadNotificationsConfig,
  maskWebhookUrlForDisplay,
  mutateNotificationsConfigAtomic,
  projectSafeNotificationsConfig,
} from "./notifications.js";
import { computePoolRunwayReport } from "./runway.js";
import type { HeadraceStore } from "./store.js";
import type { SubscriptionCostOverrideConfig, TelemetryHistoryPoint } from "./telemetryHistory.js";
import type {
  AccountAuthDiagnostics,
  AccountRecord,
  AccountTrajectoryForecast,
  AuditEntry,
  GuardrailBreachPolicy,
  GuardrailsConfig,
  LocalTelemetrySnapshot,
  PoolRunwayReport,
  ProviderKind,
  SpilloverLedgerEntry,
  StickyRoutingWindowStats,
} from "./types.js";

export const PLAYBOOK_IDS = [
  "drain_expiring_surplus",
  "mitigate_burn_fast",
  "remediate_auth_expiry",
  "close_failover_spof",
  "reclaim_rollover_waste",
  "boost_cache_efficiency",
] as const;

export type PlaybookId = (typeof PLAYBOOK_IDS)[number];

export type PlaybookStatus = "applicable" | "satisfied" | "manual_only" | "advisory_only";

export type PlaybookActionMode = "safe_config" | "manual" | "advisory";

export type PlaybookSeverity = "critical" | "high" | "medium" | "low" | "info";

export type PlaybookConflictReason =
  | "already_satisfied"
  | "manual_only"
  | "advisory_only"
  | "no_safe_mutation";

export type PlaybookErrorStatusCode = 400 | 404 | 409;

export type PlaybookCategory =
  | "quota"
  | "guardrails"
  | "auth"
  | "resilience"
  | "cost"
  | "efficiency";

export const PLAYBOOK_FAILOVER_ALERT_RULE_ID = "playbook-failover-critical";
export const PLAYBOOK_BURN_FAST_DEFAULT_RESERVE_FLOOR_PCT = 20;
export const PLAYBOOK_BURN_FAST_PROVIDER_RESERVE_FLOOR_PCT = 25;
export const PLAYBOOK_EXHAUSTED_PROVIDER_RESERVE_FLOOR_PCT = 30;

const CRITICAL_FAILOVER_EVENTS: readonly NotificationEventKind[] = Object.freeze([
  "auth_expired",
  "quota_exhausted",
  "low_quota_critical",
  "guardrail_hard_budget",
]);

const DEFAULT_PLAYBOOK_COMMAND_HINT = "headrace playbooks";

export const ALLOWED_PLAYBOOK_COMMAND_HINTS: ReadonlySet<string> = new Set([
  "headrace playbooks",
  "headrace usage",
  "headrace forecast",
  "headrace report",
  "headrace efficiency",
  "headrace drill",
  "headrace drill scenarios",
  "headrace guardrails show",
  "headrace notify status",
  "headrace auth status",
  "headrace auth check",
  "headrace auth login",
  "headrace auth guide",
  "headrace auth verify",
  "headrace autopilot status",
  "headrace profiles list",
  "headrace profiles show default-balanced",
  "headrace profiles show surplus-drain",
  "headrace profiles show regulated-zdr",
  "headrace profiles show local-conserve",
  "headrace discover --apply",
  "headrace sync-local --apply",
  "headrace alerts",
  "headrace doctor",
]);

const VALID_PLAYBOOK_IDS: ReadonlySet<PlaybookId> = new Set(PLAYBOOK_IDS);

const VALID_PLAYBOOK_STATUSES: ReadonlySet<PlaybookStatus> = new Set([
  "applicable",
  "satisfied",
  "manual_only",
  "advisory_only",
]);

const VALID_ACTION_MODES: ReadonlySet<PlaybookActionMode> = new Set([
  "safe_config",
  "manual",
  "advisory",
]);

const VALID_SEVERITIES: ReadonlySet<PlaybookSeverity> = new Set([
  "critical",
  "high",
  "medium",
  "low",
  "info",
]);

const VALID_CONFLICT_REASONS: ReadonlySet<PlaybookConflictReason> = new Set([
  "already_satisfied",
  "manual_only",
  "advisory_only",
  "no_safe_mutation",
]);

const VALID_CATEGORIES: ReadonlySet<PlaybookCategory> = new Set([
  "quota",
  "guardrails",
  "auth",
  "resilience",
  "cost",
  "efficiency",
]);

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_GUARDRAIL_POLICIES: ReadonlySet<GuardrailBreachPolicy> = new Set([
  "warn",
  "downgrade_local",
  "block_non_free",
]);

const VALID_CRITICAL_EVENT_SET: ReadonlySet<NotificationEventKind> = new Set(
  CRITICAL_FAILOVER_EVENTS,
);

const SEVERITY_RANK: Readonly<Record<PlaybookSeverity, number>> = Object.freeze({
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
});

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ALLOWED_INPUT_TOP_KEYS: ReadonlySet<string> = new Set([
  "accounts",
  "runway",
  "forecast",
  "guardrailsConfig",
  "notificationsConfig",
  "drill",
  "efficiency",
  "authHealth",
  "diagnostics",
  "telemetry",
  "trajectories",
  "historyPoints",
  "costOverrides",
  "ledgerEntries",
  "auditEntries",
  "stickySnapshot",
  "headroom",
  "respectPlanLimits",
  "nowMs",
  "homeDir",
]);

const FORBIDDEN_HOST_OR_EXEC_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "workspacepath",
  "repodir",
  "configdir",
  "headracehome",
  "command",
  "shell",
  "script",
  "exec",
  "args",
  "env",
  "hook",
  "hooks",
  "webhookurl",
  "apikey",
  "token",
  "secret",
]);

const SAFE_PLAYBOOK_ID_SYNTAX_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SAFE_ACCOUNT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
const SAFE_KEY_DISPLAY_RE = /^[a-zA-Z0-9_.-]{1,40}$/;

// Strictly linear O(N) patterns — ZERO polynomial backtracking.
const FILE_URI_REGEX = /file:\/\/[^\s"'`<>|;:,)]+/gi;
const HTTP_URL_REGEX = /https?:\/\/[^\s"'`<>|)}]+/gi;
const NON_HTTP_CREDENTIALED_URI_REGEX =
  /((?:postgres(?:ql)?|redis(?:s)?|mongodb(?:\+srv)?|mysql|amqp(?:s)?|wss?):\/\/)[^/\s@]+@/gi;
const WEBHOOK_URL_HINT_REGEX =
  /(?:hooks\.|webhook|\/services\/|\/api\/webhooks\/|\/incoming-webhook)/i;
const SECRET_QUERY_URL_REGEX =
  /[?&#](?:(?:x[-_])?api[-_]?key|(?:access|refresh|id|auth|session|webhook|oauth)[-_]?token|(?:client|webhook)[-_]?secret|private[-_]?key|token|key|secret|auth|sig|signature|password|passwd)=/i;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)\]}!?]+/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)\]}!?]+/gi;
const PRIVATE_OR_TEMP_PATH_REGEX =
  /(?:\/private\/[^\s"'`:,;<>|()[\]{}]+|(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|()[\]{}]+)/gi;
const TILDE_PATH_REGEX = /~\/[^\s"'`<>|;:,)\]}!?]+/g;

const EMAIL_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
const EMAIL_CHECK_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/;
const BEARER_INLINE_REGEX = /\bBearer[ \t]+\S{3,}/gi;
const AUTH_SCHEME_INLINE_REGEX =
  /\b((?:Proxy-)?Authorization[ \t]*:[ \t]*(?:Basic|Digest|Token))[ \t]+\S{3,}/gi;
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
const HEX_TOKEN_REGEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/gi;

const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key|webhook)/i;
const SECRET_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;
const HEX_CHECK_REGEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/i;
const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED(?:_[A-Z0-9_]+)?|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_PLAYBOOK_WORDS = new Set([
  "headrace",
  "playbook",
  "playbooks",
  "operational",
  "drain",
  "expiring",
  "surplus",
  "mitigate",
  "burn",
  "fast",
  "remediate",
  "auth",
  "expiry",
  "expired",
  "quarantine",
  "close",
  "failover",
  "spof",
  "spofs",
  "reclaim",
  "rollover",
  "waste",
  "idle",
  "boost",
  "cache",
  "efficiency",
  "sticky",
  "routing",
  "applicable",
  "satisfied",
  "manual",
  "advisory",
  "safe",
  "config",
  "guardrails",
  "guardrail",
  "notifications",
  "notification",
  "notify",
  "macos",
  "webhook",
  "critical",
  "high",
  "medium",
  "low",
  "info",
  "enabled",
  "disabled",
  "reserve",
  "floor",
  "floors",
  "quota",
  "reset",
  "resets",
  "exhausted",
  "provider",
  "providers",
  "account",
  "accounts",
  "pool",
  "pools",
  "forecast",
  "report",
  "drill",
  "alerts",
  "alert",
  "check",
  "login",
  "status",
  "guide",
  "show",
  "profiles",
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
  "claude",
  "codex",
  "gemini",
  "admin",
  "root",
  "user",
  "home",
  "default",
  "redacted",
  "unknown",
  "supplied",
  "none",
]);

export class PlaybookError extends Error {
  readonly statusCode: PlaybookErrorStatusCode;
  readonly code: string;
  readonly playbookId?: string;
  readonly conflictReason?: PlaybookConflictReason;

  constructor(
    statusCode: PlaybookErrorStatusCode,
    message: string,
    opts?: {
      code?: string;
      playbookId?: string;
      conflictReason?: PlaybookConflictReason;
    },
  ) {
    super(message);
    this.name = "PlaybookError";
    this.statusCode = statusCode;
    this.code =
      opts?.code ??
      (statusCode === 404
        ? "playbook_not_found"
        : statusCode === 409
          ? "playbook_conflict"
          : "playbook_invalid_input");
    if (opts?.playbookId !== undefined) this.playbookId = opts.playbookId;
    if (opts?.conflictReason !== undefined) this.conflictReason = opts.conflictReason;
  }
}

export interface PlaybookDefinition {
  id: PlaybookId;
  title: string;
  category: PlaybookCategory;
  summary: string;
  actionMode: PlaybookActionMode;
  configTarget: "guardrails" | "notifications" | "none";
  defaultCommands: string[];
}

export interface PlaybookFinding {
  id: string;
  severity: PlaybookSeverity;
  scope: string;
  title: string;
  detail: string;
  affectedAccountIds: string[];
  affectedProviders: ProviderKind[];
}

export interface PlaybookDiffChange {
  field: string;
  before: string | number | boolean | null;
  after: string | number | boolean | null;
  reason: string;
}

export interface PlaybookSafeGuardrailsSnapshot {
  enabled: boolean;
  defaultReserveFloorPct: number | null;
  providerReserveFloors: Partial<Record<ProviderKind, number>>;
  poolFloorCount: number;
  hasDailyCaps: boolean;
  hasMonthlyCaps: boolean;
  onBudgetExceeded: GuardrailBreachPolicy;
}

export interface PlaybookSafeNotificationsSnapshot {
  enabled: boolean;
  ruleCount: number;
  enabledRuleCount: number;
  macosRuleCount: number;
  webhookRuleCount: number;
  coveredCriticalEvents: NotificationEventKind[];
  missingCriticalEvents: NotificationEventKind[];
  criticalCoveragePct: number;
  quietHoursSuppressCritical: boolean;
  managedRuleId: string | null;
}

export interface PlaybookPlannedDiff {
  target: "guardrails" | "notifications";
  monotonic: true;
  hasChanges: boolean;
  summary: string;
  changes: PlaybookDiffChange[];
  before: PlaybookSafeGuardrailsSnapshot | PlaybookSafeNotificationsSnapshot;
  after: PlaybookSafeGuardrailsSnapshot | PlaybookSafeNotificationsSnapshot;
}

export interface PlaybookEvaluation {
  id: PlaybookId;
  title: string;
  category: PlaybookCategory;
  summary: string;
  status: PlaybookStatus;
  actionMode: PlaybookActionMode;
  effectiveActionMode: PlaybookActionMode;
  canApply: boolean;
  conflictReason: PlaybookConflictReason | null;
  severity: PlaybookSeverity;
  rationale: string;
  findings: PlaybookFinding[];
  plannedDiff: PlaybookPlannedDiff | null;
  recommendedCommands: string[];
}

export interface PlaybooksOverview {
  schemaVersion: 1;
  evaluatedAt: string;
  total: number;
  applicable: number;
  satisfied: number;
  autoApplicable: number;
  manualOnly: number;
  advisoryOnly: number;
  playbooks: PlaybookEvaluation[];
}

export interface PlaybookPreview {
  schemaVersion: 1;
  evaluatedAt: string;
  playbook: PlaybookEvaluation;
  canApply: boolean;
  conflictReason: PlaybookConflictReason | null;
  plannedDiff: PlaybookPlannedDiff | null;
  recommendedCommands: string[];
}

export interface PlaybookApplyResult {
  schemaVersion: 1;
  appliedAt: string;
  playbookId: PlaybookId;
  title: string;
  applied: true;
  target: "guardrails" | "notifications";
  summary: string;
  changes: PlaybookDiffChange[];
  before: PlaybookSafeGuardrailsSnapshot | PlaybookSafeNotificationsSnapshot;
  after: PlaybookSafeGuardrailsSnapshot | PlaybookSafeNotificationsSnapshot;
  recommendedCommands: string[];
}

export interface PlaybookEvaluationInput {
  accounts?: readonly AccountRecord[];
  runway?: PoolRunwayReport;
  forecast?: ForecastReport;
  guardrailsConfig?: GuardrailsConfig;
  notificationsConfig?: SafeNotificationsConfig | NotificationsConfig;
  drill?: ResilienceDrillReport;
  efficiency?: EfficiencyReport;
  authHealth?: AuthHealthSupervisorReport;
  diagnostics?: readonly AccountAuthDiagnostics[];
  telemetry?: LocalTelemetrySnapshot;
  trajectories?: Readonly<Record<string, AccountTrajectoryForecast>>;
  historyPoints?: readonly TelemetryHistoryPoint[];
  costOverrides?: SubscriptionCostOverrideConfig;
  ledgerEntries?: Iterable<SpilloverLedgerEntry>;
  auditEntries?: readonly AuditEntry[];
  stickySnapshot?: StickyRoutingWindowStats;
  headroom?: DrillHeadroomSignal;
  respectPlanLimits?: boolean;
  nowMs?: number;
  homeDir?: string;
}

const PLAYBOOK_CATALOG: readonly PlaybookDefinition[] = Object.freeze([
  Object.freeze({
    id: "drain_expiring_surplus",
    title: "Drain Expiring Quota Surplus",
    category: "quota",
    summary:
      "Identifies paid accounts with substantial unused quota approaching window reset so workloads can shift to surplus-drain routing.",
    actionMode: "advisory",
    configTarget: "none",
    defaultCommands: [
      "headrace profiles show surplus-drain",
      "headrace autopilot status",
      "headrace usage",
    ],
  }),
  Object.freeze({
    id: "mitigate_burn_fast",
    title: "Mitigate Fast Quota Burn",
    category: "guardrails",
    summary:
      "Detects fast-burning or exhausted subscriptions and monotonically enables or tightens interactive quota reserve guardrails without weakening stricter thresholds.",
    actionMode: "safe_config",
    configTarget: "guardrails",
    defaultCommands: ["headrace guardrails show", "headrace usage", "headrace alerts"],
  }),
  Object.freeze({
    id: "remediate_auth_expiry",
    title: "Remediate Auth Expiry & Quarantine",
    category: "auth",
    summary:
      "Detects expired, expiring, or quarantined account credentials and surfaces safe manual CLI re-authentication steps without modifying vault credentials.",
    actionMode: "manual",
    configTarget: "none",
    defaultCommands: ["headrace auth check", "headrace auth login", "headrace auth status"],
  }),
  Object.freeze({
    id: "close_failover_spof",
    title: "Close Failover SPOFs & Alert Gaps",
    category: "resilience",
    summary:
      "Detects missing critical failover alert coverage and structural provider SPOFs; safely adds a non-webhook macOS critical alert rule when coverage is missing.",
    actionMode: "safe_config",
    configTarget: "notifications",
    defaultCommands: ["headrace notify status", "headrace drill", "headrace discover --apply"],
  }),
  Object.freeze({
    id: "reclaim_rollover_waste",
    title: "Reclaim Rollover Waste & Idle Capacity",
    category: "cost",
    summary:
      "Flags idle or under-utilized paid subscriptions with high projected rollover waste and provides tier-sizing and surplus-drain guidance.",
    actionMode: "advisory",
    configTarget: "none",
    defaultCommands: [
      "headrace forecast",
      "headrace profiles show surplus-drain",
      "headrace report",
    ],
  }),
  Object.freeze({
    id: "boost_cache_efficiency",
    title: "Boost Prompt Cache & Sticky Efficiency",
    category: "efficiency",
    summary:
      "Detects low prompt-cache hit rates, uncached token waste, or sticky-routing churn and emits guidance to keep sessions pinned to warm caches.",
    actionMode: "advisory",
    configTarget: "none",
    defaultCommands: [
      "headrace efficiency",
      "headrace profiles show default-balanced",
      "headrace report",
    ],
  }),
]);

const PLAYBOOK_DEF_BY_ID: ReadonlyMap<PlaybookId, PlaybookDefinition> = new Map(
  PLAYBOOK_CATALOG.map((def) => [def.id, def]),
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return normalizeZero(Math.max(min, Math.min(max, value)));
}

function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return normalizeZero(Math.round(value * 10) / 10);
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return normalizeZero(Math.round(value * 100) / 100);
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Strictly O(N) backward while-loop slash stripper (zero backtracking).
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code !== 0x2f && code !== 0x5c) break;
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Strictly O(N) backward while-loop trailing punctuation (and unmatched `]`) stripper
 * for URL tokens, preserving IPv6 brackets `[::1]` and `[REDACTED_PATH]`.
 */
function splitTrailingUrlPunctuation(rawUrl: string): { core: string; trailing: string } {
  let openBrackets = 0;
  let closeBrackets = 0;
  for (let i = 0; i < rawUrl.length; i += 1) {
    const c = rawUrl.charCodeAt(i);
    if (c === 0x5b) openBrackets += 1;
    else if (c === 0x5d) closeBrackets += 1;
  }

  let end = rawUrl.length;
  while (end > 0) {
    const code = rawUrl.charCodeAt(end - 1);
    if (code === 0x5d) {
      if (closeBrackets > openBrackets) {
        closeBrackets -= 1;
        end -= 1;
        continue;
      }
      break;
    }
    // '.', ',', ';', ':', '!', '?'
    if (
      code === 0x2e ||
      code === 0x2c ||
      code === 0x3b ||
      code === 0x3a ||
      code === 0x21 ||
      code === 0x3f
    ) {
      end -= 1;
    } else {
      break;
    }
  }
  if (end === rawUrl.length) {
    return { core: rawUrl, trailing: "" };
  }
  return { core: rawUrl.slice(0, end), trailing: rawUrl.slice(end) };
}

/**
 * Strictly O(N) authority scanner detecting any `@` userinfo (both `user:pass@` and
 * single-token `token@`) before the first `/`, `?`, or `#` delimiter.
 */
function urlHasAuthorityUserinfo(core: string): boolean {
  const schemeEnd = core.indexOf("://");
  if (schemeEnd === -1) return false;
  const authStart = schemeEnd + 3;
  let authEnd = core.length;
  for (let i = authStart; i < core.length; i += 1) {
    const ch = core.charCodeAt(i);
    if (ch === 0x2f || ch === 0x3f || ch === 0x23) {
      authEnd = i;
      break;
    }
  }
  const atIdx = core.indexOf("@", authStart);
  return atIdx !== -1 && atIdx < authEnd;
}

/**
 * Strictly O(N) whitespace normalizer + trim (zero regex backtracking).
 */
function collapseWhitespaceLinear(raw: string): string {
  const len = raw.length;
  let start = 0;
  while (start < len && raw.charCodeAt(start) <= 0x20) start += 1;
  let end = len;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end -= 1;
  if (start >= end) return "";

  const parts: string[] = [];
  let inSpace = false;
  let segStart = start;
  for (let i = start; i < end; i += 1) {
    const isSpace = raw.charCodeAt(i) <= 0x20;
    if (isSpace) {
      if (!inSpace) {
        if (i > segStart) parts.push(raw.slice(segStart, i));
        parts.push(" ");
        inSpace = true;
      }
    } else if (inSpace) {
      segStart = i;
      inSpace = false;
    }
  }
  if (!inSpace && segStart < end) {
    parts.push(raw.slice(segStart, end));
  }
  return parts.join("");
}

/**
 * Strictly O(N) stripper for 7-bit CSI/OSC/DCS/SOS/PM/APC/2-byte ESC sequences,
 * 8-bit C1 sequences (`0x80..0x9f`), and C0/DEL control characters.
 */
function stripPlaybookAnsiAndControlChars(raw: string, preserveNewlines = false): string {
  if (typeof raw !== "string" || !raw) return "";
  const len = raw.length;
  const chunks: string[] = [];
  let segStart = 0;
  let i = 0;

  const flushBefore = (idx: number): void => {
    if (idx > segStart) {
      chunks.push(raw.slice(segStart, idx));
    }
  };

  while (i < len) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      flushBefore(i);
      const next = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        i += 2;
        while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
        while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
        if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
      } else if (
        next === 0x5d ||
        next === 0x50 ||
        next === 0x58 ||
        next === 0x5e ||
        next === 0x5f
      ) {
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
      } else {
        i += next >= 0x40 && next <= 0x7e ? 2 : 1;
      }
      segStart = i;
      continue;
    }

    if (code === 0x9b) {
      flushBefore(i);
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
      if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
      segStart = i;
      continue;
    }

    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      flushBefore(i);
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
      segStart = i;
      continue;
    }

    if (code === 0x0a) {
      flushBefore(i);
      chunks.push(preserveNewlines ? "\n" : " ");
      i += 1;
      segStart = i;
      continue;
    }

    if (code === 0x0d) {
      flushBefore(i);
      if (preserveNewlines) {
        if (i + 1 < len && raw.charCodeAt(i + 1) === 0x0a) {
          i += 1;
          segStart = i;
          continue;
        }
        chunks.push("\n");
      } else {
        chunks.push(" ");
      }
      i += 1;
      segStart = i;
      continue;
    }

    if (code === 0x09) {
      flushBefore(i);
      chunks.push(" ");
      i += 1;
      segStart = i;
      continue;
    }

    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      flushBefore(i);
      i += 1;
      segStart = i;
      continue;
    }

    i += 1;
  }

  flushBefore(len);
  return chunks.join("");
}

function safeRealpathSync(target: string | undefined): string | undefined {
  if (typeof target !== "string" || !target.trim()) return undefined;
  try {
    return fs.realpathSync(target);
  } catch {
    return undefined;
  }
}

/**
 * Strictly O(N) path-segment scanner extracting usernames following `Users` or `home`.
 */
function extractUsernamesFromPath(dir: string | undefined): string[] {
  if (typeof dir !== "string" || !dir.trim()) return [];
  const normalized = stripTrailingSlashes(dir.trim());
  const segments = normalized.split(/[\\/]/);
  const found: string[] = [];
  for (let i = 0; i + 1 < segments.length; i += 1) {
    const seg = segments[i]?.toLowerCase();
    if (seg === "users" || seg === "home") {
      const candidate = segments[i + 1]?.trim();
      if (candidate && candidate.length >= 3) {
        found.push(candidate);
      }
    }
  }
  return found;
}

interface ScrubContext {
  homeDirs: string[];
  tmpDirs: string[];
  osUsernames: string[];
}

function buildScrubContext(homeDir?: string): ScrubContext {
  const homeSet = new Set<string>();
  const tmpSet = new Set<string>();
  const userSet = new Set<string>();

  const addVariants = (target: Set<string>, candidate: string | undefined): void => {
    if (!candidate) return;
    const trimmed = stripTrailingSlashes(candidate.trim());
    if (!trimmed || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) return;
    const pushOne = (val: string): void => {
      if (!val || val === "/" || /^[A-Za-z]:$/.test(val)) return;
      target.add(val);
      if (/^\/private\//i.test(val)) {
        const stripped = val.slice("/private".length);
        if (stripped.length > 1) target.add(stripped);
      }
    };
    const resolved = stripTrailingSlashes(path.resolve(trimmed));
    pushOne(resolved);
    if (trimmed !== resolved) pushOne(trimmed);
    const rawReal = safeRealpathSync(resolved);
    const real = rawReal ? stripTrailingSlashes(rawReal) : undefined;
    if (real) pushOne(real);
  };

  addVariants(homeSet, homeDir);
  try {
    addVariants(homeSet, os.homedir());
  } catch {
    // Ignore environments without a resolvable home directory.
  }
  try {
    addVariants(tmpSet, os.tmpdir());
  } catch {
    // Ignore environments without a resolvable tmpdir.
  }

  try {
    const username = os.userInfo().username?.trim();
    if (username && username.length >= 3) userSet.add(username);
  } catch {
    // Ignore environments without /etc/passwd entries.
  }
  for (const u of extractUsernamesFromPath(homeDir)) userSet.add(u);
  for (const u of extractUsernamesFromPath(safeRealpathSync(homeDir))) userSet.add(u);
  try {
    for (const u of extractUsernamesFromPath(os.homedir())) userSet.add(u);
  } catch {
    // Ignore.
  }

  const osUsernames = [...userSet]
    .filter((u) => u.length >= 3 && !RESERVED_PLAYBOOK_WORDS.has(u.toLowerCase()))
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
  const parts: string[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(REDACTION_PLACEHOLDER_REGEX)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      parts.push(replacer(text.slice(lastIndex, idx)));
    }
    parts.push(match[0]);
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) {
    parts.push(replacer(text.slice(lastIndex)));
  }
  return parts.join("");
}

function containsHostOsUsername(value: string, ctx: ScrubContext): boolean {
  if (!value) return false;
  for (const username of ctx.osUsernames) {
    const boundaryRe = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegexLiteral(username)}(?![A-Za-z0-9])`,
      "i",
    );
    if (boundaryRe.test(value)) return true;
  }
  return false;
}

function scrubWithContext(raw: string, ctx: ScrubContext): string {
  if (typeof raw !== "string" || !raw) return "";

  // Strip ANSI/C1/C0 control sequences while preserving newlines so multi-line PEM blocks stay intact.
  let out = stripPlaybookAnsiAndControlChars(raw, true);

  // Redact webhook/secret/PII URLs BEFORE token redaction so credentialed webhook URLs are caught whole.
  out = out.replace(HTTP_URL_REGEX, (rawUrl) => {
    const { core, trailing } = splitTrailingUrlPunctuation(rawUrl);
    if (WEBHOOK_URL_HINT_REGEX.test(core)) {
      return `[REDACTED_WEBHOOK_URL]${trailing}`;
    }
    if (
      urlHasAuthorityUserinfo(core) ||
      SECRET_QUERY_URL_REGEX.test(core) ||
      SECRET_CHECK_REGEX.test(core) ||
      UUID_CHECK_REGEX.test(core) ||
      HEX_CHECK_REGEX.test(core) ||
      EMAIL_CHECK_REGEX.test(core) ||
      containsHostOsUsername(core, ctx)
    ) {
      return `${maskWebhookUrlForDisplay(core)}${trailing}`;
    }
    return rawUrl;
  });

  // Redact non-HTTP credentialed URIs (postgres, redis, mongodb, mysql, amqp, ws/wss) BEFORE EMAIL_REGEX.
  out = out.replace(NON_HTTP_CREDENTIALED_URI_REGEX, "$1[REDACTED]@");

  // Redact multi-line PEM blocks, credentialed URIs, and API keys while newlines are intact.
  out = redactPotentialSecrets(out);

  out = out
    .replace(FILE_URI_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>");

  for (const dir of ctx.homeDirs) {
    if (dir && dir !== "/" && dir.length > 1) {
      const privatePrefix =
        dir.startsWith("/") && !/^\/private\//i.test(dir) ? "(?:/private)?" : "";
      out = out.replace(
        new RegExp(
          `${privatePrefix}${escapeRegexLiteral(dir)}(?:[\\\\/][^\\s"'\`<>|;:,)\\]}!?]*)?`,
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
          `${privatePrefix}${escapeRegexLiteral(tmpDir)}(?:[\\\\/][^\\s"'\`<>|;:,)\\]}!?]*)?`,
          "gi",
        ),
        "<redacted-path>",
      );
    }
  }

  out = out
    .replace(POSIX_HOME_PATH_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>")
    .replace(PRIVATE_OR_TEMP_PATH_REGEX, "<redacted-path>")
    .replace(TILDE_PATH_REGEX, "<redacted-path>")
    .replace(FILE_URI_REGEX, "<redacted-path>");

  out = redactPotentialSecrets(out)
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(AUTH_SCHEME_INLINE_REGEX, "$1 [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(SECRET_PREFIX_TOKEN_REGEX, "[REDACTED]")
    .replace(GH_TOKEN_REGEX, "[REDACTED]")
    .replace(GOOGLE_KEY_REGEX, "[REDACTED]")
    .replace(AWS_KEY_REGEX, "[REDACTED]")
    .replace(GLPAT_TOKEN_REGEX, "[REDACTED]")
    .replace(JWT_TOKEN_REGEX, "[REDACTED]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(HEX_TOKEN_REGEX, "[REDACTED]");

  for (const username of ctx.osUsernames) {
    const boundaryRe = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegexLiteral(username)}(?![A-Za-z0-9])`,
      "gi",
    );
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(boundaryRe, "[redacted-user]"),
    );
  }

  return collapseWhitespaceLinear(out);
}

/**
 * Linear O(N) zero-PII scrubber stripping 7-bit/8-bit ANSI & control characters,
 * PEM blocks, webhook URLs, host/temp paths, emails, secrets/tokens, UUIDs, opaque IDs,
 * 32+ hex tokens, and bare host OS usernames.
 */
export function scrubPlaybookText(raw: string, homeDir?: string): string {
  return scrubWithContext(raw, buildScrubContext(homeDir));
}

function formatSafeKeyForError(rawKey: string, ctx: ScrubContext): string {
  if (
    !SAFE_KEY_DISPLAY_RE.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_CHECK_REGEX.test(rawKey) ||
    HEX_CHECK_REGEX.test(rawKey) ||
    UUID_CHECK_REGEX.test(rawKey) ||
    EMAIL_CHECK_REGEX.test(rawKey) ||
    redactPotentialSecrets(rawKey) !== rawKey ||
    containsHostOsUsername(rawKey, ctx) ||
    scrubWithContext(rawKey, ctx) !== rawKey
  ) {
    return "supplied";
  }
  return `'${rawKey}'`;
}

function isSafeAccountIdWithContext(raw: unknown, ctx: ScrubContext): raw is string {
  if (typeof raw !== "string" || !raw || raw !== raw.trim()) return false;
  return (
    raw !== "." &&
    raw !== ".." &&
    !raw.includes("..") &&
    !raw.includes("/") &&
    !raw.includes("\\") &&
    !raw.includes("@") &&
    !FORBIDDEN_PROTO_KEYS.has(raw) &&
    !FORBIDDEN_PROTO_KEYS.has(raw.toLowerCase()) &&
    SAFE_ACCOUNT_ID_RE.test(raw) &&
    !SECRET_CHECK_REGEX.test(raw) &&
    !UUID_CHECK_REGEX.test(raw) &&
    !HEX_CHECK_REGEX.test(raw) &&
    redactPotentialSecrets(raw) === raw &&
    !containsHostOsUsername(raw, ctx) &&
    scrubWithContext(raw, ctx) === raw
  );
}

function sanitizeSafeAccountId(raw: unknown, ctx: ScrubContext): string {
  if (typeof raw !== "string") return "redacted-account";
  const cleaned = stripPlaybookAnsiAndControlChars(raw).trim();
  return isSafeAccountIdWithContext(cleaned, ctx) ? cleaned : "redacted-account";
}

function sanitizeCommandHint(raw: unknown, ctx: ScrubContext): string | null {
  if (typeof raw !== "string" || hasControlChar(raw)) return null;
  const cleaned = scrubWithContext(raw, ctx);
  return ALLOWED_PLAYBOOK_COMMAND_HINTS.has(cleaned) ? cleaned : null;
}

function sanitizeCommandHintsList(
  commands: readonly string[],
  ctx: ScrubContext,
  fallback: readonly string[] = [DEFAULT_PLAYBOOK_COMMAND_HINT],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const cmd of commands) {
    const safe = sanitizeCommandHint(cmd, ctx);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      out.push(safe);
    }
  }
  if (out.length === 0) {
    for (const cmd of fallback) {
      const safe = sanitizeCommandHint(cmd, ctx);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        out.push(safe);
      }
    }
  }
  return out;
}

/**
 * Recursively rejects forbidden prototype-pollution own properties (`__proto__`,
 * `constructor`, `prototype`) in untrusted input payloads.
 */
function assertNoPrototypePollution(
  value: unknown,
  fieldPath: string,
  ctx: ScrubContext,
  depth = 0,
  visited = new Set<object>(),
): void {
  if (!value || typeof value !== "object" || depth > 16) return;
  if (visited.has(value)) return;
  visited.add(value);

  if (Array.isArray(value)) {
    const limit = Math.min(value.length, 512);
    for (let i = 0; i < limit; i += 1) {
      assertNoPrototypePollution(value[i], `${fieldPath}[${i}]`, ctx, depth + 1, visited);
    }
    return;
  }

  for (const key of Object.getOwnPropertyNames(value)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new PlaybookError(
        400,
        `Forbidden prototype key ${formatSafeKeyForError(key, ctx)} in ${scrubWithContext(fieldPath, ctx)}.`,
        { code: "playbook_invalid_input" },
      );
    }
    const nextVal = (value as Record<string, unknown>)[key];
    if (nextVal && typeof nextVal === "object") {
      const safeSegment = formatSafeKeyForError(key, ctx) === `'${key}'` ? key : "[redacted-key]";
      assertNoPrototypePollution(nextVal, `${fieldPath}.${safeSegment}`, ctx, depth + 1, visited);
    }
  }
}

export function isPlaybookId(raw: unknown): raw is PlaybookId {
  return typeof raw === "string" && VALID_PLAYBOOK_IDS.has(raw as PlaybookId);
}

/**
 * Strictly validates a playbook ID:
 * - Throws `PlaybookError(400)` for non-strings, empty/control/unsafe syntax, or prototype keys.
 * - Throws `PlaybookError(404)` for syntactically valid unknown playbook IDs.
 */
export function assertValidPlaybookId(raw: unknown, homeDir?: string): PlaybookId {
  const ctx = buildScrubContext(homeDir);
  if (typeof raw !== "string") {
    throw new PlaybookError(400, "Playbook ID must be a non-empty string.", {
      code: "playbook_invalid_id",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || raw !== trimmed || hasControlChar(raw)) {
    throw new PlaybookError(
      400,
      "Invalid playbook ID: expected a trimmed lowercase identifier without control characters.",
      { code: "playbook_invalid_id" },
    );
  }
  if (FORBIDDEN_PROTO_KEYS.has(trimmed) || FORBIDDEN_PROTO_KEYS.has(trimmed.toLowerCase())) {
    throw new PlaybookError(
      400,
      `Forbidden prototype key ${formatSafeKeyForError(trimmed, ctx)} as playbook ID.`,
      { code: "playbook_invalid_id" },
    );
  }
  if (!SAFE_PLAYBOOK_ID_SYNTAX_RE.test(trimmed)) {
    throw new PlaybookError(
      400,
      "Invalid playbook ID format: expected lowercase alphanumeric, '_' or '-' characters.",
      { code: "playbook_invalid_id" },
    );
  }
  if (!VALID_PLAYBOOK_IDS.has(trimmed as PlaybookId)) {
    const safeLabel = formatSafeKeyForError(trimmed, ctx);
    throw new PlaybookError(
      404,
      `Unknown playbook ${safeLabel}. Available playbooks: ${PLAYBOOK_IDS.join(", ")}.`,
      { code: "playbook_not_found" },
    );
  }
  return trimmed as PlaybookId;
}

function validateEvaluationInput(raw: unknown): PlaybookEvaluationInput {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new PlaybookError(400, "Playbook evaluation input must be a plain JSON object.", {
      code: "playbook_invalid_input",
    });
  }

  const rawHomeDir =
    typeof raw.homeDir === "string" && raw.homeDir.trim() && !hasControlChar(raw.homeDir)
      ? raw.homeDir.trim()
      : undefined;
  const ctx = buildScrubContext(rawHomeDir);

  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    const keyLabel = formatSafeKeyForError(key, ctx);
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new PlaybookError(400, `Forbidden prototype key ${keyLabel} in playbook input.`, {
        code: "playbook_invalid_input",
      });
    }
    if (FORBIDDEN_HOST_OR_EXEC_KEYS.has(lower)) {
      throw new PlaybookError(400, `Forbidden field ${keyLabel} in playbook input.`, {
        code: "playbook_invalid_input",
      });
    }
    if (!ALLOWED_INPUT_TOP_KEYS.has(key)) {
      throw new PlaybookError(400, `Unknown field ${keyLabel} in playbook input.`, {
        code: "playbook_invalid_input",
      });
    }
  }

  assertNoPrototypePollution(raw, "playbook input", ctx);

  if (raw.nowMs !== undefined && (typeof raw.nowMs !== "number" || !Number.isFinite(raw.nowMs))) {
    throw new PlaybookError(400, "Field 'nowMs' must be a finite number.", {
      code: "playbook_invalid_input",
    });
  }
  if (
    raw.homeDir !== undefined &&
    (typeof raw.homeDir !== "string" || !raw.homeDir.trim() || hasControlChar(raw.homeDir))
  ) {
    throw new PlaybookError(400, "Field 'homeDir' must be a non-empty path string.", {
      code: "playbook_invalid_input",
    });
  }
  if (raw.accounts !== undefined && !Array.isArray(raw.accounts)) {
    throw new PlaybookError(400, "Field 'accounts' must be an array.", {
      code: "playbook_invalid_input",
    });
  }
  if (raw.respectPlanLimits !== undefined && typeof raw.respectPlanLimits !== "boolean") {
    throw new PlaybookError(400, "Field 'respectPlanLimits' must be a boolean.", {
      code: "playbook_invalid_input",
    });
  }
  if (raw.guardrailsConfig !== undefined && !isPlainObject(raw.guardrailsConfig)) {
    throw new PlaybookError(400, "Field 'guardrailsConfig' must be a plain object.", {
      code: "playbook_invalid_input",
    });
  }
  if (raw.notificationsConfig !== undefined && !isPlainObject(raw.notificationsConfig)) {
    throw new PlaybookError(400, "Field 'notificationsConfig' must be a plain object.", {
      code: "playbook_invalid_input",
    });
  }

  return raw as PlaybookEvaluationInput;
}

/**
 * Returns cloned static catalog metadata for the closed set of 6 operational playbooks.
 */
export function listPlaybookDefinitions(): PlaybookDefinition[] {
  return PLAYBOOK_CATALOG.map((def) => ({
    ...def,
    defaultCommands: [...def.defaultCommands],
  }));
}

function getPlaybookDefinition(id: PlaybookId): PlaybookDefinition {
  const def = PLAYBOOK_DEF_BY_ID.get(id);
  if (!def) {
    throw new PlaybookError(404, `Unknown playbook '${id}'.`, { code: "playbook_not_found" });
  }
  return def;
}

function highestSeverity(
  findings: readonly PlaybookFinding[],
  fallback: PlaybookSeverity = "info",
): PlaybookSeverity {
  if (findings.length === 0) return fallback;
  let best: PlaybookSeverity = "info";
  for (const f of findings) {
    if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[best]) {
      best = f.severity;
    }
  }
  return best;
}

function buildSafeGuardrailsSnapshot(
  config: GuardrailsConfig | undefined,
): PlaybookSafeGuardrailsSnapshot {
  const cfg = config ?? DEFAULT_GUARDRAILS_CONFIG;
  const providerFloors: Partial<Record<ProviderKind, number>> = {};
  if (cfg.providerReserveFloors && typeof cfg.providerReserveFloors === "object") {
    for (const key of Object.keys(cfg.providerReserveFloors).sort((a, b) => a.localeCompare(b))) {
      if (!VALID_PROVIDERS.has(key as ProviderKind)) continue;
      const val = cfg.providerReserveFloors[key as ProviderKind];
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
        providerFloors[key as ProviderKind] = round2(clamp(val, 0, MAX_RESERVE_FLOOR_PCT));
      }
    }
  }

  const defaultFloor =
    typeof cfg.defaultReserveFloorPct === "number" && Number.isFinite(cfg.defaultReserveFloorPct)
      ? round2(clamp(cfg.defaultReserveFloorPct, 0, MAX_RESERVE_FLOOR_PCT))
      : null;

  const poolFloorCount =
    cfg.poolReserveFloors && typeof cfg.poolReserveFloors === "object"
      ? Object.keys(cfg.poolReserveFloors).filter(
          (k) =>
            !FORBIDDEN_PROTO_KEYS.has(k) &&
            typeof cfg.poolReserveFloors?.[k] === "number" &&
            Number.isFinite(cfg.poolReserveFloors[k]),
        ).length
      : 0;

  const hasDailyCaps =
    (typeof cfg.softDailyUsd === "number" && Number.isFinite(cfg.softDailyUsd)) ||
    (typeof cfg.hardDailyUsd === "number" && Number.isFinite(cfg.hardDailyUsd));

  const hasMonthlyCaps =
    (typeof cfg.softMonthlyUsd === "number" && Number.isFinite(cfg.softMonthlyUsd)) ||
    (typeof cfg.hardMonthlyUsd === "number" && Number.isFinite(cfg.hardMonthlyUsd));

  const policy: GuardrailBreachPolicy = VALID_GUARDRAIL_POLICIES.has(cfg.onBudgetExceeded)
    ? cfg.onBudgetExceeded
    : "warn";

  return {
    enabled: cfg.enabled === true,
    defaultReserveFloorPct: defaultFloor,
    providerReserveFloors: providerFloors,
    poolFloorCount,
    hasDailyCaps,
    hasMonthlyCaps,
    onBudgetExceeded: policy,
  };
}

interface BurnFastPlan {
  hasChanges: boolean;
  update: GuardrailsUpdateInput;
  plannedDiff: PlaybookPlannedDiff;
}

function computeMonotonicBurnFastPlan(
  currentConfig: GuardrailsConfig | undefined,
  burningProviders: ReadonlyMap<ProviderKind, number>,
): BurnFastPlan {
  const current = currentConfig ?? DEFAULT_GUARDRAILS_CONFIG;
  const before = buildSafeGuardrailsSnapshot(current);
  const changes: PlaybookDiffChange[] = [];

  const nextEnabled = true;
  if (!before.enabled) {
    changes.push({
      field: "enabled",
      before: false,
      after: true,
      reason: "Enable quota reserve guardrails to protect interactive capacity during fast burn.",
    });
  }

  const nextDefaultFloor =
    before.defaultReserveFloorPct !== null &&
    before.defaultReserveFloorPct >= PLAYBOOK_BURN_FAST_DEFAULT_RESERVE_FLOOR_PCT
      ? before.defaultReserveFloorPct
      : PLAYBOOK_BURN_FAST_DEFAULT_RESERVE_FLOOR_PCT;

  if (before.defaultReserveFloorPct === null || nextDefaultFloor > before.defaultReserveFloorPct) {
    changes.push({
      field: "defaultReserveFloorPct",
      before: before.defaultReserveFloorPct,
      after: nextDefaultFloor,
      reason: `Monotonically set default interactive reserve floor to ${nextDefaultFloor}% (never loosens stricter values).`,
    });
  }

  const nextProviderFloors: Partial<Record<ProviderKind, number>> = {
    ...before.providerReserveFloors,
  };
  const providerFloorUpdates: Partial<Record<ProviderKind, number>> = {};

  const sortedProviders = [...burningProviders.keys()].sort((a, b) => a.localeCompare(b));
  for (const provider of sortedProviders) {
    if (provider === "local" || !VALID_PROVIDERS.has(provider)) continue;
    const rawTarget =
      burningProviders.get(provider) ?? PLAYBOOK_BURN_FAST_PROVIDER_RESERVE_FLOOR_PCT;
    const targetFloor = round2(clamp(rawTarget, 0, MAX_RESERVE_FLOOR_PCT));
    const existingExplicit = before.providerReserveFloors[provider];
    // Effective floor inherits `nextDefaultFloor` when no explicit provider override exists.
    // Never write a provider override LOWER than an already-stricter global default floor!
    const effectiveBaseline = existingExplicit !== undefined ? existingExplicit : nextDefaultFloor;

    if (targetFloor > effectiveBaseline) {
      nextProviderFloors[provider] = targetFloor;
      providerFloorUpdates[provider] = targetFloor;
      changes.push({
        field: `providerReserveFloors.${provider}`,
        before: existingExplicit ?? null,
        after: targetFloor,
        reason: `Monotonically tighten ${provider} interactive reserve floor to ${targetFloor}% to throttle non-interactive burn.`,
      });
    }
  }

  const after: PlaybookSafeGuardrailsSnapshot = {
    ...before,
    enabled: nextEnabled,
    defaultReserveFloorPct: nextDefaultFloor,
    providerReserveFloors: nextProviderFloors,
  };

  const hasChanges = changes.length > 0;
  const update: GuardrailsUpdateInput = {
    mode: "merge",
    enabled: true,
    ...(before.defaultReserveFloorPct === null || nextDefaultFloor > before.defaultReserveFloorPct
      ? { defaultReserveFloorPct: nextDefaultFloor }
      : {}),
    ...(Object.keys(providerFloorUpdates).length > 0
      ? { providerReserveFloors: providerFloorUpdates }
      : {}),
  };

  const summary = hasChanges
    ? `Monotonically tighten guardrails (${changes.length} change${changes.length === 1 ? "" : "s"}): enable=${after.enabled}, defaultFloor=${after.defaultReserveFloorPct}%.`
    : "Guardrails already enabled with equal or stricter reserve floors; no change required.";

  return {
    hasChanges,
    update,
    plannedDiff: {
      target: "guardrails",
      monotonic: true,
      hasChanges,
      summary,
      changes,
      before,
      after,
    },
  };
}

interface NotificationCoverageEval {
  safeConfig: SafeNotificationsConfig;
  coveredIfEnabled: NotificationEventKind[];
  missingIfEnabled: NotificationEventKind[];
  coveredEffective: NotificationEventKind[];
  missingEffective: NotificationEventKind[];
  quietHoursSuppressCritical: boolean;
  alertCoverageGap: boolean;
  snapshot: PlaybookSafeNotificationsSnapshot;
}

function evaluateSafeNotificationCoverage(
  safeConfig: SafeNotificationsConfig,
  managedRuleId: string | null = null,
): NotificationCoverageEval {
  const enabledRules = safeConfig.rules.filter((r) => r.enabled);
  const macosRuleCount = safeConfig.rules.filter((r) => r.channel === "macos").length;
  const webhookRuleCount = safeConfig.rules.filter((r) => r.channel === "webhook").length;

  const coveredIfEnabled: NotificationEventKind[] = [];
  const missingIfEnabled: NotificationEventKind[] = [];
  for (const ev of CRITICAL_FAILOVER_EVENTS) {
    const matched = enabledRules.some(
      (r) =>
        r.events.includes(ev) &&
        NOTIFICATION_SEVERITY_RANK[r.minSeverity] <= NOTIFICATION_SEVERITY_RANK.critical,
    );
    if (matched) coveredIfEnabled.push(ev);
    else missingIfEnabled.push(ev);
  }

  const coveredEffective = safeConfig.enabled ? [...coveredIfEnabled] : [];
  const missingEffective = safeConfig.enabled
    ? [...missingIfEnabled]
    : [...CRITICAL_FAILOVER_EVENTS];

  const quietHoursSuppressCritical = Boolean(
    safeConfig.quietHoursUtc?.enabled === true && safeConfig.quietHoursUtc.bypassCritical === false,
  );

  const criticalCoveragePct = round1(
    (coveredEffective.length / CRITICAL_FAILOVER_EVENTS.length) * 100,
  );

  const alertCoverageGap =
    !safeConfig.enabled || missingEffective.length > 0 || quietHoursSuppressCritical;

  const existingManaged = safeConfig.rules.find(
    (r) => r.channel === "macos" && r.id === (managedRuleId ?? PLAYBOOK_FAILOVER_ALERT_RULE_ID),
  );

  return {
    safeConfig,
    coveredIfEnabled,
    missingIfEnabled,
    coveredEffective,
    missingEffective,
    quietHoursSuppressCritical,
    alertCoverageGap,
    snapshot: {
      enabled: safeConfig.enabled,
      ruleCount: safeConfig.rules.length,
      enabledRuleCount: enabledRules.length,
      macosRuleCount,
      webhookRuleCount,
      coveredCriticalEvents: coveredEffective,
      missingCriticalEvents: missingEffective,
      criticalCoveragePct,
      quietHoursSuppressCritical,
      managedRuleId: existingManaged ? existingManaged.id : managedRuleId,
    },
  };
}

function chooseSafeMacosRuleId(safeConfig: SafeNotificationsConfig): string {
  const webhookIds = new Set(
    safeConfig.rules.filter((r) => r.channel === "webhook").map((r) => r.id),
  );
  if (!webhookIds.has(PLAYBOOK_FAILOVER_ALERT_RULE_ID)) {
    return PLAYBOOK_FAILOVER_ALERT_RULE_ID;
  }
  const alt = `${PLAYBOOK_FAILOVER_ALERT_RULE_ID}-macos`;
  if (!webhookIds.has(alt)) return alt;
  for (let i = 2; i <= MAX_NOTIFICATION_RULES + 2; i += 1) {
    const candidate = `${PLAYBOOK_FAILOVER_ALERT_RULE_ID}-${i}`;
    if (!webhookIds.has(candidate)) return candidate;
  }
  return alt;
}

interface FailoverAlertPlan {
  hasChanges: boolean;
  blockedByMaxRules: boolean;
  needsRuleUpsert: boolean;
  needsEnable: boolean;
  needsQuietBypass: boolean;
  macosRuleInput: {
    id: string;
    enabled: true;
    channel: "macos";
    events: NotificationEventKind[];
    minSeverity: NotificationSeverity;
    cooldownMinutes?: number;
    label: string;
  } | null;
  plannedDiff: PlaybookPlannedDiff;
}

function computeMonotonicFailoverAlertPlan(safeConfig: SafeNotificationsConfig): FailoverAlertPlan {
  const targetRuleId = chooseSafeMacosRuleId(safeConfig);
  const existingRule = safeConfig.rules.find((r) => r.id === targetRuleId && r.channel === "macos");
  const beforeEval = evaluateSafeNotificationCoverage(
    safeConfig,
    existingRule ? targetRuleId : null,
  );

  const needsEnable = !safeConfig.enabled;
  const needsQuietBypass = beforeEval.quietHoursSuppressCritical;
  const needsRuleUpsert = beforeEval.missingIfEnabled.length > 0;
  const blockedByMaxRules =
    needsRuleUpsert && !existingRule && safeConfig.rules.length >= MAX_NOTIFICATION_RULES;

  const changes: PlaybookDiffChange[] = [];
  let macosRuleInput: FailoverAlertPlan["macosRuleInput"] = null;

  const simulatedRules = safeConfig.rules.map((r) => ({ ...r, events: [...r.events] }));

  if (needsRuleUpsert && !blockedByMaxRules) {
    const mergedEvents: NotificationEventKind[] = existingRule ? [...existingRule.events] : [];
    for (const ev of CRITICAL_FAILOVER_EVENTS) {
      if (!mergedEvents.includes(ev)) mergedEvents.push(ev);
    }

    // Preserve any stricter (more sensitive, lower severity rank) threshold on the managed macOS rule.
    const nextMinSeverity: NotificationSeverity =
      existingRule &&
      NOTIFICATION_SEVERITY_RANK[existingRule.minSeverity] < NOTIFICATION_SEVERITY_RANK.critical
        ? existingRule.minSeverity
        : "critical";

    macosRuleInput = {
      id: targetRuleId,
      enabled: true,
      channel: "macos",
      events: mergedEvents,
      minSeverity: nextMinSeverity,
      ...(existingRule?.cooldownMinutes !== undefined
        ? { cooldownMinutes: existingRule.cooldownMinutes }
        : {}),
      label: existingRule?.label ?? "Playbook Failover Critical Alerts",
    };

    const ruleSummaryAfter = `macos:${nextMinSeverity}(${mergedEvents.length} events)`;
    const ruleSummaryBefore = existingRule
      ? `${existingRule.channel}:${existingRule.minSeverity}(${existingRule.events.length} events,enabled=${existingRule.enabled})`
      : null;

    changes.push({
      field: `rules.${targetRuleId}`,
      before: ruleSummaryBefore,
      after: ruleSummaryAfter,
      reason:
        "Add/update dedicated non-webhook macOS rule covering all 4 critical failover events without touching existing webhook rules.",
    });

    const existingIdx = simulatedRules.findIndex((r) => r.id === targetRuleId);
    if (existingIdx >= 0) {
      simulatedRules[existingIdx] = { ...macosRuleInput };
    } else {
      simulatedRules.push({ ...macosRuleInput });
    }
  }

  if (needsEnable) {
    changes.push({
      field: "enabled",
      before: false,
      after: true,
      reason: "Enable persistent notifications so critical failover events alert the operator.",
    });
  }

  let simulatedQuiet = safeConfig.quietHoursUtc ? { ...safeConfig.quietHoursUtc } : undefined;
  if (needsQuietBypass && simulatedQuiet) {
    simulatedQuiet = { ...simulatedQuiet, bypassCritical: true };
    changes.push({
      field: "quietHoursUtc.bypassCritical",
      before: false,
      after: true,
      reason: "Ensure critical failover alerts bypass quiet hours.",
    });
  }

  const simulatedAfterConfig: SafeNotificationsConfig = {
    ...safeConfig,
    enabled: needsEnable ? true : safeConfig.enabled,
    ...(simulatedQuiet ? { quietHoursUtc: simulatedQuiet } : {}),
    rules: simulatedRules,
  };

  const afterEval = evaluateSafeNotificationCoverage(
    simulatedAfterConfig,
    macosRuleInput ? targetRuleId : beforeEval.snapshot.managedRuleId,
  );

  const hasChanges = changes.length > 0 && !blockedByMaxRules;
  const summary = blockedByMaxRules
    ? `Cannot add macOS critical alert rule because ${MAX_NOTIFICATION_RULES} notification rules already exist.`
    : hasChanges
      ? `Enable macOS critical failover alerts (${beforeEval.snapshot.criticalCoveragePct}% -> ${afterEval.snapshot.criticalCoveragePct}% coverage) while preserving all ${beforeEval.snapshot.webhookRuleCount} existing webhook rule(s).`
      : "Critical failover notification coverage is already enabled and complete.";

  return {
    hasChanges,
    blockedByMaxRules,
    needsRuleUpsert: needsRuleUpsert && !blockedByMaxRules,
    needsEnable,
    needsQuietBypass,
    macosRuleInput,
    plannedDiff: {
      target: "notifications",
      monotonic: true,
      hasChanges,
      summary,
      changes: blockedByMaxRules ? [] : changes,
      before: beforeEval.snapshot,
      after: blockedByMaxRules ? beforeEval.snapshot : afterEval.snapshot,
    },
  };
}

function buildSnapshotFromDrillCoverage(
  cov: DrillNotificationCoverage,
): PlaybookSafeNotificationsSnapshot {
  return {
    enabled: cov.enabled,
    ruleCount: cov.totalRules,
    enabledRuleCount: cov.enabledRules,
    macosRuleCount: cov.activeChannels.includes("macos") ? 1 : 0,
    webhookRuleCount: cov.activeChannels.includes("webhook") ? 1 : 0,
    coveredCriticalEvents: [...cov.coveredCriticalEvents],
    missingCriticalEvents: [...cov.missingCriticalEvents],
    criticalCoveragePct: cov.coveragePct,
    quietHoursSuppressCritical: cov.quietHoursSuppressCritical,
    managedRuleId: null,
  };
}

interface ResolvedSignals {
  nowMs: number;
  homeDir: string;
  ctx: ScrubContext;
  accounts: readonly AccountRecord[];
  runway?: PoolRunwayReport;
  forecast?: ForecastReport;
  authHealth?: AuthHealthSupervisorReport;
  efficiency?: EfficiencyReport;
  drill?: ResilienceDrillReport;
  safeNotificationsConfig?: SafeNotificationsConfig;
  guardrailsConfig?: GuardrailsConfig;
  hasNotificationSignal: boolean;
}

function resolveSignals(input: PlaybookEvaluationInput): ResolvedSignals {
  const homeDir = input.homeDir?.trim() || os.homedir();
  const ctx = buildScrubContext(homeDir);
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const accounts = Array.isArray(input.accounts) ? input.accounts : [];

  // Project notificationsConfig IMMEDIATELY — NEVER inspect raw webhookUrl.
  const safeNotificationsConfig = input.notificationsConfig
    ? projectSafeNotificationsConfig(input.notificationsConfig, homeDir)
    : undefined;

  const runway =
    input.runway ??
    (accounts.length > 0 || input.telemetry
      ? computePoolRunwayReport({
          accounts,
          telemetry: input.telemetry,
          trajectories: input.trajectories ? { ...input.trajectories } : undefined,
          nowMs,
        })
      : undefined);

  const forecast = input.forecast
    ? projectSafeForecastReport(input.forecast, homeDir)
    : accounts.length > 0 ||
        (Array.isArray(input.historyPoints) && input.historyPoints.length > 0) ||
        input.telemetry
      ? computeForecastReport({
          accounts,
          historyPoints: input.historyPoints,
          telemetry: input.telemetry,
          runway,
          costOverrides: input.costOverrides,
          nowMs,
          homeDir,
        })
      : undefined;

  const authHealth = input.authHealth
    ? projectSafeAuthHealthReport(input.authHealth, homeDir)
    : accounts.length > 0 ||
        input.telemetry ||
        (Array.isArray(input.diagnostics) && input.diagnostics.length > 0)
      ? buildAuthHealthReport({
          accounts,
          diagnostics: input.diagnostics,
          telemetry: input.telemetry,
          nowMs,
          homeDir,
        })
      : undefined;

  const efficiency = input.efficiency
    ? projectSafeEfficiencyReport(input.efficiency, homeDir)
    : input.telemetry || input.ledgerEntries || input.auditEntries || input.stickySnapshot
      ? computeEfficiencyReport({
          telemetry: input.telemetry,
          ledgerEntries: input.ledgerEntries,
          auditEntries: input.auditEntries,
          stickySnapshot: input.stickySnapshot,
          nowMs,
          homeDir,
        })
      : undefined;

  const drill = input.drill
    ? projectSafeDrillReport(input.drill, homeDir)
    : accounts.length > 0
      ? runResilienceDrill({
          accounts,
          trajectories: input.trajectories,
          guardrailsConfig: input.guardrailsConfig,
          notificationsConfig: safeNotificationsConfig,
          headroom: input.headroom,
          respectPlanLimits: input.respectPlanLimits,
          nowMs,
          homeDir,
        })
      : undefined;

  const hasNotificationSignal = Boolean(
    safeNotificationsConfig !== undefined || drill !== undefined || accounts.length > 0,
  );

  return {
    nowMs,
    homeDir,
    ctx,
    accounts,
    runway,
    forecast,
    authHealth,
    efficiency,
    drill,
    safeNotificationsConfig,
    guardrailsConfig: input.guardrailsConfig,
    hasNotificationSignal,
  };
}

function evaluateDrainExpiringSurplus(signals: ResolvedSignals): PlaybookEvaluation {
  const def = getPlaybookDefinition("drain_expiring_surplus");
  const { ctx, runway, forecast } = signals;

  interface SurplusCandidate {
    key: string;
    accountId: string;
    provider: ProviderKind;
    remainingPct: number;
    hoursUntilReset: number | null;
    projectedUnusedPct: number | null;
    label: string;
  }

  const byKey = new Map<string, SurplusCandidate>();
  const seenRunwayAccountIds = new Set<string>();

  for (const entry of runway?.entries ?? []) {
    if (entry.billingKind === "local_free") continue;
    if (entry.health === "disabled" || entry.health === "auth_expired") continue;

    const surplusWin = entry.windows.find((w) => w.paceStatus === "surplus_expiring");
    const isSurplus =
      entry.paceStatus === "surplus_expiring" ||
      Boolean(surplusWin) ||
      (entry.remainingFraction !== null &&
        entry.remainingFraction >= 0.35 &&
        entry.hoursUntilReset !== null &&
        entry.hoursUntilReset <= 24 &&
        (entry.projectedRemainingAtReset === null || entry.projectedRemainingAtReset >= 0.2));

    if (!isSurplus) continue;

    const safeAccId = sanitizeSafeAccountId(entry.accountId, ctx);
    const provider = VALID_PROVIDERS.has(entry.provider) ? entry.provider : "custom";
    const key = entry.poolId ? `${safeAccId}:${entry.poolId}` : safeAccId;
    const remFrac = surplusWin?.remainingFraction ?? entry.remainingFraction ?? 0;
    const remPct = round1(clamp(remFrac * 100, 0, 100));
    const hoursReset =
      surplusWin?.hoursUntilReset ??
      (entry.hoursUntilReset !== null && Number.isFinite(entry.hoursUntilReset)
        ? round1(Math.max(0, entry.hoursUntilReset))
        : null);
    const projUnused =
      surplusWin !== undefined
        ? round1(clamp(surplusWin.projectedRemainingAtReset * 100, 0, 100))
        : entry.projectedRemainingAtReset !== null
          ? round1(clamp(entry.projectedRemainingAtReset * 100, 0, 100))
          : null;

    seenRunwayAccountIds.add(safeAccId);
    byKey.set(key, {
      key,
      accountId: safeAccId,
      provider,
      remainingPct: remPct,
      hoursUntilReset: hoursReset,
      projectedUnusedPct: projUnused,
      label: scrubWithContext(entry.label || safeAccId, ctx) || safeAccId,
    });
  }

  for (const unit of forecast?.billingUnits ?? []) {
    if (unit.billingKind === "local_free") continue;
    if (unit.health === "disabled" || unit.health === "auth_expired") continue;
    const hasHighExpiring =
      unit.remainingPercent !== null &&
      unit.remainingPercent >= 35 &&
      unit.hoursUntilReset !== null &&
      unit.hoursUntilReset <= 24 &&
      (unit.projectedRolloverWastePct === null || unit.projectedRolloverWastePct >= 20);
    if (!hasHighExpiring) continue;

    const primaryAccId = sanitizeSafeAccountId(unit.accountIds[0] ?? unit.billingUnitKey, ctx);
    if (byKey.has(primaryAccId) || seenRunwayAccountIds.has(primaryAccId)) continue;
    const provider = VALID_PROVIDERS.has(unit.provider) ? unit.provider : "custom";
    byKey.set(primaryAccId, {
      key: primaryAccId,
      accountId: primaryAccId,
      provider,
      remainingPct: round1(clamp(unit.remainingPercent ?? 0, 0, 100)),
      hoursUntilReset:
        unit.hoursUntilReset !== null ? round1(Math.max(0, unit.hoursUntilReset)) : null,
      projectedUnusedPct:
        unit.projectedRolloverWastePct !== null
          ? round1(clamp(unit.projectedRolloverWastePct, 0, 100))
          : null,
      label: scrubWithContext(unit.label || primaryAccId, ctx) || primaryAccId,
    });
  }

  const candidates = [...byKey.values()].sort((a, b) => {
    const aH = a.hoursUntilReset ?? Number.POSITIVE_INFINITY;
    const bH = b.hoursUntilReset ?? Number.POSITIVE_INFINITY;
    if (aH !== bH) return aH - bH;
    if (b.remainingPct !== a.remainingPct) return b.remainingPct - a.remainingPct;
    return a.key.localeCompare(b.key);
  });

  if (candidates.length === 0) {
    return {
      id: def.id,
      title: def.title,
      category: def.category,
      summary: def.summary,
      status: "satisfied",
      actionMode: def.actionMode,
      effectiveActionMode: "advisory",
      canApply: false,
      conflictReason: "already_satisfied",
      severity: "info",
      rationale: "No accounts currently show high expiring quota surplus before window reset.",
      findings: [],
      plannedDiff: null,
      recommendedCommands: sanitizeCommandHintsList(["headrace usage"], ctx, def.defaultCommands),
    };
  }

  const findings: PlaybookFinding[] = candidates.map((c) => {
    const urgent = c.hoursUntilReset !== null && c.hoursUntilReset <= 8 && c.remainingPct >= 40;
    const resetClause =
      c.hoursUntilReset !== null ? `resets in ${c.hoursUntilReset}h` : "reset approaching";
    const unusedClause =
      c.projectedUnusedPct !== null ? ` (~${c.projectedUnusedPct}% projected unused)` : "";
    return {
      id: `surplus-${c.key.replace(/[^a-zA-Z0-9._-]/g, "-")}`,
      severity: urgent ? "high" : "medium",
      scope: `${c.provider}:${c.key}`,
      title: `Expiring surplus on ${c.label} (${c.remainingPct}% left)`,
      detail: `${c.remainingPct}% remaining and ${resetClause}${unusedClause}. Route heavy workloads via surplus-drain profile to avoid forfeiting paid quota.`,
      affectedAccountIds: [c.accountId],
      affectedProviders: [c.provider],
    };
  });

  const severity: PlaybookSeverity =
    findings.some((f) => f.severity === "high") || findings.length >= 2 ? "high" : "medium";
  const soonest = candidates[0];
  const soonestNote =
    soonest && soonest.hoursUntilReset !== null
      ? ` Soonest reset is in ${soonest.hoursUntilReset}h (${soonest.remainingPct}% remaining).`
      : "";

  return {
    id: def.id,
    title: def.title,
    category: def.category,
    summary: def.summary,
    status: "advisory_only",
    actionMode: def.actionMode,
    effectiveActionMode: "advisory",
    canApply: false,
    conflictReason: "advisory_only",
    severity,
    rationale: `${candidates.length} paid pool(s) have high expiring quota surplus before reset.${soonestNote} Switch to the surplus-drain profile or queue heavy work before reset.`,
    findings,
    plannedDiff: null,
    recommendedCommands: sanitizeCommandHintsList(
      ["headrace profiles show surplus-drain", "headrace autopilot status", "headrace usage"],
      ctx,
      def.defaultCommands,
    ),
  };
}

function evaluateMitigateBurnFastInternal(signals: ResolvedSignals): {
  evaluation: PlaybookEvaluation;
  plan: BurnFastPlan | null;
} {
  const def = getPlaybookDefinition("mitigate_burn_fast");
  const { ctx, runway, forecast, guardrailsConfig } = signals;

  interface BurnCandidate {
    key: string;
    accountId: string;
    provider: ProviderKind;
    exhausted: boolean;
    remainingPct: number | null;
    etaHours: number | null;
    resetHours: number | null;
    label: string;
  }

  const byKey = new Map<string, BurnCandidate>();
  const seenRunwayAccountIds = new Set<string>();
  const targetByProvider = new Map<ProviderKind, number>();

  const raiseProviderTarget = (provider: ProviderKind, target: number): void => {
    if (provider === "local" || !VALID_PROVIDERS.has(provider)) return;
    const prev = targetByProvider.get(provider) ?? 0;
    if (target > prev) targetByProvider.set(provider, target);
  };

  for (const entry of runway?.entries ?? []) {
    if (entry.billingKind === "local_free" || entry.provider === "local") continue;
    if (entry.health === "disabled" || entry.health === "auth_expired") continue;

    const exhaustedWin = entry.windows.find((w) => w.paceStatus === "exhausted");
    const burnFastWin = entry.windows.find((w) => w.paceStatus === "burning_fast");
    const isExhausted =
      entry.paceStatus === "exhausted" ||
      entry.health === "throttled_weekly" ||
      entry.health === "throttled_burst" ||
      Boolean(exhaustedWin);
    const isBurningFast = entry.paceStatus === "burning_fast" || Boolean(burnFastWin);

    if (!isExhausted && !isBurningFast) continue;

    const safeAccId = sanitizeSafeAccountId(entry.accountId, ctx);
    const provider = VALID_PROVIDERS.has(entry.provider) ? entry.provider : "custom";
    const key = entry.poolId ? `${safeAccId}:${entry.poolId}` : safeAccId;
    const remFrac =
      exhaustedWin?.remainingFraction ?? burnFastWin?.remainingFraction ?? entry.remainingFraction;
    const remPct =
      remFrac !== null && Number.isFinite(remFrac) ? round1(clamp(remFrac * 100, 0, 100)) : null;

    raiseProviderTarget(
      provider,
      isExhausted
        ? PLAYBOOK_EXHAUSTED_PROVIDER_RESERVE_FLOOR_PCT
        : PLAYBOOK_BURN_FAST_PROVIDER_RESERVE_FLOOR_PCT,
    );

    seenRunwayAccountIds.add(safeAccId);
    byKey.set(key, {
      key,
      accountId: safeAccId,
      provider,
      exhausted: isExhausted,
      remainingPct: remPct,
      etaHours:
        entry.projectedHoursToExhaustion !== null &&
        Number.isFinite(entry.projectedHoursToExhaustion)
          ? round1(Math.max(0, entry.projectedHoursToExhaustion))
          : null,
      resetHours:
        entry.hoursUntilReset !== null && Number.isFinite(entry.hoursUntilReset)
          ? round1(Math.max(0, entry.hoursUntilReset))
          : null,
      label: scrubWithContext(entry.label || safeAccId, ctx) || safeAccId,
    });
  }

  for (const unit of forecast?.billingUnits ?? []) {
    if (unit.billingKind === "local_free" || unit.provider === "local") continue;
    if (unit.health === "disabled" || unit.health === "auth_expired") continue;

    const earlyExhaustion =
      unit.exhaustionEtaHours !== null &&
      unit.hoursUntilReset !== null &&
      unit.exhaustionEtaHours < unit.hoursUntilReset * 0.85;
    const isOverSaturated = unit.tierStatus === "over_saturated";
    if (!earlyExhaustion && !isOverSaturated) continue;

    const primaryAccId = sanitizeSafeAccountId(unit.accountIds[0] ?? unit.billingUnitKey, ctx);
    const provider = VALID_PROVIDERS.has(unit.provider) ? unit.provider : "custom";
    const isExhausted = unit.remainingPercent !== null && unit.remainingPercent <= 2;

    raiseProviderTarget(
      provider,
      isExhausted
        ? PLAYBOOK_EXHAUSTED_PROVIDER_RESERVE_FLOOR_PCT
        : PLAYBOOK_BURN_FAST_PROVIDER_RESERVE_FLOOR_PCT,
    );

    if (byKey.has(primaryAccId) || seenRunwayAccountIds.has(primaryAccId)) continue;
    byKey.set(primaryAccId, {
      key: primaryAccId,
      accountId: primaryAccId,
      provider,
      exhausted: isExhausted,
      remainingPct:
        unit.remainingPercent !== null ? round1(clamp(unit.remainingPercent, 0, 100)) : null,
      etaHours:
        unit.exhaustionEtaHours !== null ? round1(Math.max(0, unit.exhaustionEtaHours)) : null,
      resetHours: unit.hoursUntilReset !== null ? round1(Math.max(0, unit.hoursUntilReset)) : null,
      label: scrubWithContext(unit.label || primaryAccId, ctx) || primaryAccId,
    });
  }

  const candidates = [...byKey.values()].sort((a, b) => {
    if (a.exhausted !== b.exhausted) return a.exhausted ? -1 : 1;
    const aRem = a.remainingPct ?? 100;
    const bRem = b.remainingPct ?? 100;
    if (aRem !== bRem) return aRem - bRem;
    return a.key.localeCompare(b.key);
  });

  if (candidates.length === 0) {
    return {
      plan: null,
      evaluation: {
        id: def.id,
        title: def.title,
        category: def.category,
        summary: def.summary,
        status: "satisfied",
        actionMode: def.actionMode,
        effectiveActionMode: "safe_config",
        canApply: false,
        conflictReason: "already_satisfied",
        severity: "info",
        rationale:
          "No paid subscriptions are currently burning fast or projected to exhaust early.",
        findings: [],
        plannedDiff: null,
        recommendedCommands: sanitizeCommandHintsList(
          ["headrace guardrails show"],
          ctx,
          def.defaultCommands,
        ),
      },
    };
  }

  const findings: PlaybookFinding[] = candidates.map((c) => {
    const remClause = c.remainingPct !== null ? `${c.remainingPct}% remaining` : "quota low";
    const etaClause =
      c.etaHours !== null && c.resetHours !== null
        ? `, projected exhaustion in ~${c.etaHours}h vs ${c.resetHours}h to reset`
        : "";
    return {
      id: `burn-fast-${c.key.replace(/[^a-zA-Z0-9._-]/g, "-")}`,
      severity: c.exhausted ? "critical" : "high",
      scope: `${c.provider}:${c.key}`,
      title: c.exhausted
        ? `Quota exhausted/throttled on ${c.label}`
        : `Fast burn detected on ${c.label} (${remClause})`,
      detail: `${c.exhausted ? "Quota is exhausted or throttled" : "Burn rate exceeds safe pace"} (${remClause}${etaClause}). Tighten interactive reserve floors to protect interactive sessions.`,
      affectedAccountIds: [c.accountId],
      affectedProviders: [c.provider],
    };
  });

  const plan = computeMonotonicBurnFastPlan(guardrailsConfig, targetByProvider);
  if (!plan.hasChanges) {
    return {
      plan,
      evaluation: {
        id: def.id,
        title: def.title,
        category: def.category,
        summary: def.summary,
        status: "satisfied",
        actionMode: def.actionMode,
        effectiveActionMode: "safe_config",
        canApply: false,
        conflictReason: "already_satisfied",
        severity: "info",
        rationale: `${candidates.length} fast-burning pool(s) detected, and guardrails are already enabled with equal or stricter interactive reserve floors; no further monotonic tightening needed.`,
        findings,
        plannedDiff: plan.plannedDiff,
        recommendedCommands: sanitizeCommandHintsList(
          ["headrace guardrails show", "headrace usage", "headrace alerts"],
          ctx,
          def.defaultCommands,
        ),
      },
    };
  }

  return {
    plan,
    evaluation: {
      id: def.id,
      title: def.title,
      category: def.category,
      summary: def.summary,
      status: "applicable",
      actionMode: def.actionMode,
      effectiveActionMode: "safe_config",
      canApply: true,
      conflictReason: null,
      severity: highestSeverity(findings, "high"),
      rationale: `${candidates.length} paid pool(s) are burning fast or exhausted. Applying this playbook monotonically enables guardrails and tightens reserve floors without weakening any stricter settings.`,
      findings,
      plannedDiff: plan.plannedDiff,
      recommendedCommands: sanitizeCommandHintsList(
        ["headrace guardrails show", "headrace usage", "headrace alerts"],
        ctx,
        def.defaultCommands,
      ),
    },
  };
}

function evaluateMitigateBurnFast(signals: ResolvedSignals): PlaybookEvaluation {
  return evaluateMitigateBurnFastInternal(signals).evaluation;
}

function evaluateRemediateAuthExpiry(signals: ResolvedSignals): PlaybookEvaluation {
  const def = getPlaybookDefinition("remediate_auth_expiry");
  const { ctx, authHealth, drill } = signals;

  const findings: PlaybookFinding[] = [];
  const seenAccountIds = new Set<string>();

  const statusOrder: Record<string, number> = {
    auth_expired: 0,
    expiring_soon: 1,
    degraded: 2,
    offline: 3,
    no_models: 4,
  };

  const disabledAccountIds = new Set<string>();
  for (const acc of signals.accounts) {
    if (acc.health === "disabled") {
      disabledAccountIds.add(acc.id);
      disabledAccountIds.add(sanitizeSafeAccountId(acc.id, ctx));
    }
  }

  const authEntries = [...(authHealth?.entries ?? [])]
    .filter(
      (e) =>
        e.effectiveHealth !== "disabled" &&
        !disabledAccountIds.has(e.accountId) &&
        (e.status !== "healthy" ||
          e.needsProactiveRefresh ||
          e.effectiveHealth === "auth_expired" ||
          e.effectiveHealth === "auth_refreshing" ||
          e.effectiveHealth === "circuit_open"),
    )
    .sort((a, b) => {
      const ra = statusOrder[a.status] ?? 5;
      const rb = statusOrder[b.status] ?? 5;
      if (ra !== rb) return ra - rb;
      return a.accountId.localeCompare(b.accountId);
    });

  for (const entry of authEntries) {
    const safeAccId = sanitizeSafeAccountId(entry.accountId, ctx);
    if (seenAccountIds.has(safeAccId)) continue;
    seenAccountIds.add(safeAccId);

    const provider = VALID_PROVIDERS.has(entry.provider) ? entry.provider : "custom";
    const safeLabel = scrubWithContext(entry.label || safeAccId, ctx) || safeAccId;
    const isExpired = entry.status === "auth_expired" || entry.effectiveHealth === "auth_expired";
    const isExpiring = entry.status === "expiring_soon" || entry.needsProactiveRefresh;
    const isQuarantined =
      entry.effectiveHealth === "circuit_open" ||
      entry.status === "degraded" ||
      entry.status === "offline";

    const severity: PlaybookSeverity = isExpired
      ? "critical"
      : isExpiring || isQuarantined
        ? "high"
        : "medium";

    const title = isExpired
      ? `Authentication expired on ${safeLabel}`
      : isExpiring
        ? `Authentication expiring soon on ${safeLabel}`
        : isQuarantined
          ? `Account quarantined/degraded: ${safeLabel}`
          : `No models available on ${safeLabel}`;

    const detail =
      scrubWithContext(entry.summary || "", ctx) ||
      `Account '${safeAccId}' requires manual credential verification and re-authentication via CLI.`;

    findings.push({
      id: `auth-${safeAccId.replace(/[^a-zA-Z0-9._-]/g, "-")}`,
      severity,
      scope: `${provider}:${safeAccId}`,
      title,
      detail,
      affectedAccountIds: [safeAccId],
      affectedProviders: [provider],
    });
  }

  if (findings.length === 0 && drill) {
    for (const spof of drill.spofs) {
      if (spof.kind !== "auth_health_risk") continue;
      const safeIds = spof.affectedAccountIds.map((id) => sanitizeSafeAccountId(id, ctx));
      findings.push({
        id: "auth-drill-health-risk",
        severity: "high",
        scope: "auth",
        title: scrubWithContext(spof.title, ctx),
        detail: scrubWithContext(spof.detail, ctx),
        affectedAccountIds: safeIds,
        affectedProviders: [],
      });
    }
  }

  if (findings.length === 0) {
    return {
      id: def.id,
      title: def.title,
      category: def.category,
      summary: def.summary,
      status: "satisfied",
      actionMode: def.actionMode,
      effectiveActionMode: "manual",
      canApply: false,
      conflictReason: "already_satisfied",
      severity: "info",
      rationale:
        "All monitored account credentials are healthy with no imminent expiry or quarantine.",
      findings: [],
      plannedDiff: null,
      recommendedCommands: sanitizeCommandHintsList(
        ["headrace auth check", "headrace auth status"],
        ctx,
        def.defaultCommands,
      ),
    };
  }

  return {
    id: def.id,
    title: def.title,
    category: def.category,
    summary: def.summary,
    status: "manual_only",
    actionMode: def.actionMode,
    effectiveActionMode: "manual",
    canApply: false,
    conflictReason: "manual_only",
    severity: highestSeverity(findings, "high"),
    rationale: `${findings.length} account(s) have expired, expiring, or quarantined credentials. Playbooks never mutate vault credentials automatically; run the CLI auth steps manually.`,
    findings,
    plannedDiff: null,
    recommendedCommands: sanitizeCommandHintsList(
      ["headrace auth check", "headrace auth login", "headrace auth status", "headrace auth guide"],
      ctx,
      def.defaultCommands,
    ),
  };
}

function evaluateCloseFailoverSpof(signals: ResolvedSignals): PlaybookEvaluation {
  const def = getPlaybookDefinition("close_failover_spof");
  const { ctx, drill, safeNotificationsConfig, hasNotificationSignal } = signals;

  const structuralSpofs: DrillSpofEntry[] = (drill?.spofs ?? []).filter(
    (s) => s.kind !== "missing_alert_coverage" && s.kind !== "auth_health_risk",
  );

  let effectiveSafeNotif: SafeNotificationsConfig | undefined = safeNotificationsConfig;
  let alertCoverageGap = false;
  let missingCriticalEvents: NotificationEventKind[] = [];
  let quietHoursSuppressCritical = false;
  let notificationsEnabled = false;
  let coveragePct = 100;
  let alertPlan: FailoverAlertPlan | null = null;

  if (effectiveSafeNotif !== undefined) {
    const cov = evaluateSafeNotificationCoverage(effectiveSafeNotif);
    alertCoverageGap = cov.alertCoverageGap;
    missingCriticalEvents = cov.missingEffective;
    quietHoursSuppressCritical = cov.quietHoursSuppressCritical;
    notificationsEnabled = cov.snapshot.enabled;
    coveragePct = cov.snapshot.criticalCoveragePct;
    if (alertCoverageGap) {
      alertPlan = computeMonotonicFailoverAlertPlan(effectiveSafeNotif);
    }
  } else if (drill !== undefined) {
    const dCov = drill.notificationCoverage;
    notificationsEnabled = dCov.enabled;
    missingCriticalEvents = [...dCov.missingCriticalEvents];
    quietHoursSuppressCritical = dCov.quietHoursSuppressCritical;
    coveragePct = dCov.coveragePct;
    alertCoverageGap =
      !dCov.enabled || dCov.missingCriticalEvents.length > 0 || dCov.quietHoursSuppressCritical;
    if (alertCoverageGap) {
      // Synthesize a minimal safe baseline when only drill coverage is supplied (preview only).
      const syntheticSafe: SafeNotificationsConfig = {
        ...createDefaultNotificationsConfig(),
        enabled: dCov.enabled,
        ...(dCov.quietHoursSuppressCritical
          ? { quietHoursUtc: { enabled: true, startHour: 0, endHour: 6, bypassCritical: false } }
          : {}),
        rules:
          dCov.coveredCriticalEvents.length > 0
            ? [
                {
                  id: "existing-covered",
                  enabled: true,
                  channel: dCov.activeChannels.includes("macos") ? "macos" : "webhook",
                  events: [...dCov.coveredCriticalEvents],
                  minSeverity: "critical",
                },
              ]
            : [],
      };
      effectiveSafeNotif = syntheticSafe;
      const computed = computeMonotonicFailoverAlertPlan(syntheticSafe);
      const beforeSnap = buildSnapshotFromDrillCoverage(dCov);
      alertPlan = {
        ...computed,
        plannedDiff: {
          ...computed.plannedDiff,
          before: beforeSnap,
        },
      };
    }
  } else if (hasNotificationSignal) {
    effectiveSafeNotif = createDefaultNotificationsConfig();
    const cov = evaluateSafeNotificationCoverage(effectiveSafeNotif);
    alertCoverageGap = cov.alertCoverageGap;
    missingCriticalEvents = cov.missingEffective;
    quietHoursSuppressCritical = cov.quietHoursSuppressCritical;
    notificationsEnabled = cov.snapshot.enabled;
    coveragePct = cov.snapshot.criticalCoveragePct;
    alertPlan = computeMonotonicFailoverAlertPlan(effectiveSafeNotif);
  }

  const findings: PlaybookFinding[] = [];
  const commandCandidates: string[] = [];

  if (alertCoverageGap) {
    findings.push({
      id: "failover-missing-critical-alerts",
      severity: !notificationsEnabled ? "high" : "medium",
      scope: "notifications",
      title: !notificationsEnabled
        ? "Critical failover alert notifications are disabled"
        : `Incomplete critical failover alert coverage (${coveragePct}%)`,
      detail: !notificationsEnabled
        ? "Enable notifications and add a dedicated non-webhook macOS critical alert rule covering auth_expired, quota_exhausted, low_quota_critical, and guardrail_hard_budget."
        : `Missing critical alert coverage for: ${missingCriticalEvents.join(", ") || (quietHoursSuppressCritical ? "quiet-hours critical bypass" : "critical events")}.`,
      affectedAccountIds: [],
      affectedProviders: [],
    });
    commandCandidates.push("headrace notify status");
  }

  for (const spof of structuralSpofs) {
    const safeCmd = sanitizeCommandHint(spof.recommendedCommand, ctx);
    if (safeCmd) commandCandidates.push(safeCmd);
    findings.push({
      id: `failover-${spof.id.replace(/[^a-zA-Z0-9._-]/g, "-")}`,
      severity: spof.severity,
      scope: scrubWithContext(spof.scope || "pool", ctx) || "pool",
      title: scrubWithContext(spof.title, ctx),
      detail: scrubWithContext(spof.detail, ctx),
      affectedAccountIds: spof.affectedAccountIds.map((id) => sanitizeSafeAccountId(id, ctx)),
      affectedProviders: VALID_PROVIDERS.has(spof.scope as ProviderKind)
        ? [spof.scope as ProviderKind]
        : [],
    });
  }

  commandCandidates.push("headrace drill");
  if (structuralSpofs.length > 0) {
    commandCandidates.push("headrace discover --apply");
  }

  if (findings.length === 0) {
    return {
      id: def.id,
      title: def.title,
      category: def.category,
      summary: def.summary,
      status: "satisfied",
      actionMode: def.actionMode,
      effectiveActionMode: "safe_config",
      canApply: false,
      conflictReason: "already_satisfied",
      severity: "info",
      rationale:
        "Critical failover alert coverage is complete and no structural single points of failure were detected.",
      findings: [],
      plannedDiff: null,
      recommendedCommands: sanitizeCommandHintsList(["headrace drill"], ctx, def.defaultCommands),
    };
  }

  if (alertCoverageGap && alertPlan?.hasChanges) {
    const structuralNote =
      structuralSpofs.length > 0
        ? ` ${structuralSpofs.length} structural provider/topology SPOF(s) also require manual multi-provider expansion.`
        : "";
    return {
      id: def.id,
      title: def.title,
      category: def.category,
      summary: def.summary,
      status: "applicable",
      actionMode: def.actionMode,
      effectiveActionMode: "safe_config",
      canApply: true,
      conflictReason: null,
      severity: highestSeverity(findings, "high"),
      rationale: `Critical failover alert coverage is incomplete (${coveragePct}%). Applying this playbook safely adds/updates a macOS critical alert rule and enables notifications without touching webhook rules or secrets.${structuralNote}`,
      findings,
      plannedDiff: alertPlan.plannedDiff,
      recommendedCommands: sanitizeCommandHintsList(commandCandidates, ctx, def.defaultCommands),
    };
  }

  if (alertCoverageGap && alertPlan?.blockedByMaxRules) {
    return {
      id: def.id,
      title: def.title,
      category: def.category,
      summary: def.summary,
      status: "advisory_only",
      actionMode: def.actionMode,
      effectiveActionMode: "advisory",
      canApply: false,
      conflictReason: "no_safe_mutation",
      severity: highestSeverity(findings, "medium"),
      rationale: `Critical failover alert coverage is missing, but the maximum of ${MAX_NOTIFICATION_RULES} notification rules is already configured; remove or consolidate a rule manually before enabling macOS critical alerts.`,
      findings,
      plannedDiff: alertPlan.plannedDiff,
      recommendedCommands: sanitizeCommandHintsList(commandCandidates, ctx, def.defaultCommands),
    };
  }

  // Alert coverage is satisfied; only structural SPOFs remain -> advisory_only!
  return {
    id: def.id,
    title: def.title,
    category: def.category,
    summary: def.summary,
    status: "advisory_only",
    actionMode: def.actionMode,
    effectiveActionMode: "advisory",
    canApply: false,
    conflictReason: "advisory_only",
    severity: highestSeverity(findings, "medium"),
    rationale: `Critical alert coverage is already satisfied, but ${structuralSpofs.length} structural failover SPOF(s) remain and require connecting additional independent providers or ZDR/local backups.`,
    findings,
    plannedDiff: null,
    recommendedCommands: sanitizeCommandHintsList(commandCandidates, ctx, def.defaultCommands),
  };
}

function evaluateReclaimRolloverWaste(signals: ResolvedSignals): PlaybookEvaluation {
  const def = getPlaybookDefinition("reclaim_rollover_waste");
  const { ctx, forecast, runway } = signals;

  interface WasteCandidate {
    key: string;
    label: string;
    provider: ProviderKind;
    accountIds: string[];
    tierStatus: string;
    wasteUsd: number;
    wastePct: number | null;
    monthlyCostUsd: number;
  }

  const byKey = new Map<string, WasteCandidate>();

  for (const unit of forecast?.billingUnits ?? []) {
    const isPaid =
      (unit.billingKind === "subscription" || unit.billingKind === "prepaid_credits") &&
      unit.monthlyCostUsd > 0;
    if (!isPaid) continue;

    const isIdleOrUnder = unit.tierStatus === "idle" || unit.tierStatus === "under_utilized";
    const hasHighWasteUsd = unit.projectedRolloverWasteUsd >= 5;
    const hasHighWastePct =
      unit.projectedRolloverWastePct !== null && unit.projectedRolloverWastePct >= 25;

    if (!isIdleOrUnder && !hasHighWasteUsd && !hasHighWastePct) continue;

    const safeIds = unit.accountIds.map((id) => sanitizeSafeAccountId(id, ctx));
    const provider = VALID_PROVIDERS.has(unit.provider) ? unit.provider : "custom";
    byKey.set(unit.billingUnitKey, {
      key: unit.billingUnitKey,
      label: scrubWithContext(unit.label || unit.billingUnitKey, ctx) || unit.billingUnitKey,
      provider,
      accountIds: safeIds,
      tierStatus: unit.tierStatus,
      wasteUsd: round2(Math.max(0, unit.projectedRolloverWasteUsd)),
      wastePct:
        unit.projectedRolloverWastePct !== null
          ? round1(clamp(unit.projectedRolloverWastePct, 0, 100))
          : null,
      monthlyCostUsd: round2(Math.max(0, unit.monthlyCostUsd)),
    });
  }

  // Fallback when forecast is absent but runway shows heavy projected unused paid quota.
  if (byKey.size === 0 && !forecast && runway) {
    for (const entry of runway.entries) {
      if (entry.billingKind !== "subscription" && entry.billingKind !== "prepaid_credits") continue;
      if (entry.health === "disabled") continue;
      if (
        entry.projectedRemainingAtReset !== null &&
        entry.projectedRemainingAtReset >= 0.35 &&
        entry.remainingFraction !== null &&
        entry.remainingFraction >= 0.4
      ) {
        const safeAccId = sanitizeSafeAccountId(entry.accountId, ctx);
        const provider = VALID_PROVIDERS.has(entry.provider) ? entry.provider : "custom";
        byKey.set(safeAccId, {
          key: safeAccId,
          label: scrubWithContext(entry.label || safeAccId, ctx) || safeAccId,
          provider,
          accountIds: [safeAccId],
          tierStatus: "under_utilized",
          wasteUsd: 0,
          wastePct: round1(clamp(entry.projectedRemainingAtReset * 100, 0, 100)),
          monthlyCostUsd: 0,
        });
      }
    }
  }

  const candidates = [...byKey.values()].sort((a, b) => {
    if (b.wasteUsd !== a.wasteUsd) return b.wasteUsd - a.wasteUsd;
    const bPct = b.wastePct ?? 0;
    const aPct = a.wastePct ?? 0;
    if (bPct !== aPct) return bPct - aPct;
    return a.key.localeCompare(b.key);
  });

  const totalWasteUsd = round2(
    Math.max(
      forecast?.totals.projectedRolloverWasteUsd ?? 0,
      candidates.reduce((sum, c) => sum + c.wasteUsd, 0),
    ),
  );

  if (candidates.length === 0 && totalWasteUsd < 5) {
    return {
      id: def.id,
      title: def.title,
      category: def.category,
      summary: def.summary,
      status: "satisfied",
      actionMode: def.actionMode,
      effectiveActionMode: "advisory",
      canApply: false,
      conflictReason: "already_satisfied",
      severity: "info",
      rationale: "Paid subscriptions show healthy utilization with low projected rollover waste.",
      findings: [],
      plannedDiff: null,
      recommendedCommands: sanitizeCommandHintsList(
        ["headrace forecast"],
        ctx,
        def.defaultCommands,
      ),
    };
  }

  const findings: PlaybookFinding[] = candidates.map((c) => {
    const isIdle = c.tierStatus === "idle";
    const wasteClause =
      c.wasteUsd > 0
        ? `~$${c.wasteUsd.toFixed(2)}/mo projected rollover waste`
        : c.wastePct !== null
          ? `~${c.wastePct}% projected unused at reset`
          : "under-utilized paid capacity";
    return {
      id: `rollover-waste-${c.key.replace(/[^a-zA-Z0-9._-]/g, "-")}`,
      severity: isIdle || c.wasteUsd >= 25 ? "high" : "medium",
      scope: `${c.provider}:${c.key}`,
      title: isIdle
        ? `Idle paid subscription: ${c.label}`
        : `High rollover waste on ${c.label} (${wasteClause})`,
      detail: `Subscription status '${c.tierStatus}' with ${wasteClause}${c.monthlyCostUsd > 0 ? ` on a $${c.monthlyCostUsd.toFixed(2)}/mo plan` : ""}. Shift workloads with surplus-drain or review tier sizing.`,
      affectedAccountIds: c.accountIds,
      affectedProviders: [c.provider],
    };
  });

  if (findings.length === 0 && totalWasteUsd >= 5) {
    findings.push({
      id: "rollover-waste-pool-total",
      severity: totalWasteUsd >= 25 ? "high" : "medium",
      scope: "subscriptions",
      title: `Pool rollover waste projected at $${totalWasteUsd.toFixed(2)}`,
      detail:
        "Projected unused subscription quota exceeds $5 across the billing window; review forecast and enable surplus-drain routing.",
      affectedAccountIds: [],
      affectedProviders: [],
    });
  }

  const severity: PlaybookSeverity =
    totalWasteUsd >= 25 || findings.some((f) => f.severity === "high") ? "high" : "medium";

  return {
    id: def.id,
    title: def.title,
    category: def.category,
    summary: def.summary,
    status: "advisory_only",
    actionMode: def.actionMode,
    effectiveActionMode: "advisory",
    canApply: false,
    conflictReason: "advisory_only",
    severity,
    rationale: `${findings.length} paid capacity waste signal(s) detected${totalWasteUsd > 0 ? ` (~$${totalWasteUsd.toFixed(2)} projected rollover waste)` : ""}. Inspect forecast and route eligible work via surplus-drain.`,
    findings,
    plannedDiff: null,
    recommendedCommands: sanitizeCommandHintsList(
      ["headrace forecast", "headrace profiles show surplus-drain", "headrace report"],
      ctx,
      def.defaultCommands,
    ),
  };
}

function evaluateBoostCacheEfficiency(signals: ResolvedSignals): PlaybookEvaluation {
  const def = getPlaybookDefinition("boost_cache_efficiency");
  const { ctx, efficiency } = signals;

  if (!efficiency) {
    return {
      id: def.id,
      title: def.title,
      category: def.category,
      summary: def.summary,
      status: "satisfied",
      actionMode: def.actionMode,
      effectiveActionMode: "advisory",
      canApply: false,
      conflictReason: "already_satisfied",
      severity: "info",
      rationale: "No prompt-cache or sticky-routing inefficiencies detected.",
      findings: [],
      plannedDiff: null,
      recommendedCommands: sanitizeCommandHintsList(
        ["headrace efficiency"],
        ctx,
        def.defaultCommands,
      ),
    };
  }

  const findings: PlaybookFinding[] = [];
  const { totals, stickyRouting, hotspots, advisories } = efficiency;

  const lowHitRate =
    totals.cacheHitPct !== null &&
    totals.cacheHitPct < 55 &&
    (totals.totalPromptInputTokens >= 10_000 || totals.turns >= 3);

  if (lowHitRate && totals.cacheHitPct !== null) {
    findings.push({
      id: "cache-low-hit-rate",
      severity: totals.cacheHitPct < 25 ? "high" : "medium",
      scope: "cache",
      title: `Low prompt-cache hit rate (${totals.cacheHitPct.toFixed(1)}%)`,
      detail: `Prompt-cache hit rate over ${efficiency.hours}h is ${totals.cacheHitPct.toFixed(1)}% across ${totals.turns} turn(s). Pin sessions to a single provider/model and avoid mid-session model switching.`,
      affectedAccountIds: [],
      affectedProviders: [],
    });
  }

  if (totals.estimatedUncachedWasteUsd >= 0.5 || totals.netCacheSavingsUsd < 0) {
    const isNegativeNet = totals.netCacheSavingsUsd < 0;
    findings.push({
      id: "cache-uncached-waste",
      severity: totals.estimatedUncachedWasteUsd >= 5 || isNegativeNet ? "high" : "medium",
      scope: "cache",
      title: isNegativeNet
        ? `Cache write overhead exceeded read savings (-$${Math.abs(totals.netCacheSavingsUsd).toFixed(2)})`
        : `High uncached prompt token waste (~$${totals.estimatedUncachedWasteUsd.toFixed(2)})`,
      detail: isNegativeNet
        ? `Cache creation overhead ($${totals.cacheCreationOverheadUsd.toFixed(2)}) exceeded gross cache read savings ($${totals.grossCacheSavingsUsd.toFixed(2)}). Keep sessions sticky longer to amortize cache writes.`
        : `Estimated ~$${totals.estimatedUncachedWasteUsd.toFixed(2)} in uncached input overhead vs 75% hit-rate target over ${efficiency.hours}h.`,
      affectedAccountIds: [],
      affectedProviders: [],
    });
  }

  const stickyChurn =
    stickyRouting.stickySwitches >= 2 ||
    (stickyRouting.hitRatePct !== null &&
      stickyRouting.hitRatePct < 75 &&
      stickyRouting.evaluatedRequests >= 3);

  if (stickyChurn) {
    const hitLabel =
      stickyRouting.hitRatePct !== null ? `${stickyRouting.hitRatePct.toFixed(1)}%` : "n/a";
    findings.push({
      id: "cache-sticky-churn",
      severity: stickyRouting.stickySwitches >= 5 ? "high" : "medium",
      scope: "sticky_routing",
      title: `Sticky-routing switch churn (${stickyRouting.stickySwitches} switches, ${hitLabel} hit rate)`,
      detail:
        "Frequent sticky-session reassignments invalidate warm prompt caches. Inspect failover thresholds and reserve floors to reduce mid-session provider switches.",
      affectedAccountIds: [],
      affectedProviders: [],
    });
  }

  for (const hotspot of hotspots.slice(0, 5)) {
    const safeLabel = scrubWithContext(hotspot.label, ctx) || "hotspot";
    const safeProviders = hotspot.providers.filter((p): p is ProviderKind =>
      VALID_PROVIDERS.has(p),
    );
    findings.push({
      id: `cache-hotspot-${hotspot.kind}-${safeLabel.replace(/[^a-zA-Z0-9._-]/g, "-")}`,
      severity: hotspot.switches >= 4 ? "high" : "medium",
      scope: hotspot.kind,
      title: `Cache hotspot (${hotspot.kind}): ${safeLabel}`,
      detail: scrubWithContext(hotspot.detail, ctx),
      affectedAccountIds: [],
      affectedProviders: safeProviders,
    });
  }

  if (findings.length === 0) {
    const warnAdvisories = advisories.filter((a) => a.severity === "warn");
    for (const adv of warnAdvisories.slice(0, 3)) {
      findings.push({
        id: `cache-advisory-${adv.code.replace(/[^a-zA-Z0-9._-]/g, "-")}`,
        severity: "medium",
        scope: "cache",
        title: `Cache efficiency warning (${scrubWithContext(adv.code, ctx)})`,
        detail: scrubWithContext(adv.message, ctx),
        affectedAccountIds: [],
        affectedProviders: [],
      });
    }
  }

  if (findings.length === 0) {
    return {
      id: def.id,
      title: def.title,
      category: def.category,
      summary: def.summary,
      status: "satisfied",
      actionMode: def.actionMode,
      effectiveActionMode: "advisory",
      canApply: false,
      conflictReason: "already_satisfied",
      severity: "info",
      rationale:
        totals.cacheHitPct !== null
          ? `Prompt-cache hit rate (${totals.cacheHitPct.toFixed(1)}%) and sticky routing are healthy.`
          : "No prompt-cache or sticky-routing inefficiencies detected.",
      findings: [],
      plannedDiff: null,
      recommendedCommands: sanitizeCommandHintsList(
        ["headrace efficiency"],
        ctx,
        def.defaultCommands,
      ),
    };
  }

  return {
    id: def.id,
    title: def.title,
    category: def.category,
    summary: def.summary,
    status: "advisory_only",
    actionMode: def.actionMode,
    effectiveActionMode: "advisory",
    canApply: false,
    conflictReason: "advisory_only",
    severity: highestSeverity(findings, "medium"),
    rationale: `${findings.length} prompt-cache / sticky-routing inefficiency signal(s) detected. Inspect efficiency breakdown and keep multi-turn sessions pinned to one warm provider/model.`,
    findings,
    plannedDiff: null,
    recommendedCommands: sanitizeCommandHintsList(
      ["headrace efficiency", "headrace profiles show default-balanced", "headrace report"],
      ctx,
      def.defaultCommands,
    ),
  };
}

function evaluateOneById(id: PlaybookId, signals: ResolvedSignals): PlaybookEvaluation {
  switch (id) {
    case "drain_expiring_surplus":
      return evaluateDrainExpiringSurplus(signals);
    case "mitigate_burn_fast":
      return evaluateMitigateBurnFast(signals);
    case "remediate_auth_expiry":
      return evaluateRemediateAuthExpiry(signals);
    case "close_failover_spof":
      return evaluateCloseFailoverSpof(signals);
    case "reclaim_rollover_waste":
      return evaluateReclaimRolloverWaste(signals);
    case "boost_cache_efficiency":
      return evaluateBoostCacheEfficiency(signals);
  }
}

/**
 * Pure, deterministic, read-only evaluation across all 6 closed-set operational playbooks.
 * Returns a strictly zero-PII, zero-webhook-secret `PlaybooksOverview`.
 */
export function evaluatePlaybooks(input?: PlaybookEvaluationInput): PlaybooksOverview {
  const validated = validateEvaluationInput(input);
  const signals = resolveSignals(validated);
  const playbooks = PLAYBOOK_IDS.map((id) => evaluateOneById(id, signals));

  const satisfied = playbooks.filter((p) => p.status === "satisfied").length;
  const applicable = playbooks.length - satisfied;
  const autoApplicable = playbooks.filter((p) => p.canApply).length;
  const manualOnly = playbooks.filter((p) => p.status === "manual_only").length;
  const advisoryOnly = playbooks.filter((p) => p.status === "advisory_only").length;

  const raw: PlaybooksOverview = {
    schemaVersion: 1,
    evaluatedAt: new Date(signals.nowMs).toISOString(),
    total: playbooks.length,
    applicable,
    satisfied,
    autoApplicable,
    manualOnly,
    advisoryOnly,
    playbooks,
  };

  return projectSafePlaybookOverview(raw, signals.homeDir);
}

/**
 * Strictly read-only preview of a single operational playbook.
 * Throws `PlaybookError(400)` on invalid input / prototype keys, `PlaybookError(404)` on unknown ID.
 */
export function previewPlaybook(
  playbookId: string,
  input?: PlaybookEvaluationInput,
): PlaybookPreview {
  const validatedInput = validateEvaluationInput(input);
  const homeDir = validatedInput.homeDir?.trim() || os.homedir();
  const validId = assertValidPlaybookId(playbookId, homeDir);
  const signals = resolveSignals(validatedInput);
  const evaluation = evaluateOneById(validId, signals);

  const raw: PlaybookPreview = {
    schemaVersion: 1,
    evaluatedAt: new Date(signals.nowMs).toISOString(),
    playbook: evaluation,
    canApply: evaluation.canApply,
    conflictReason: evaluation.conflictReason,
    plannedDiff: evaluation.plannedDiff,
    recommendedCommands: [...evaluation.recommendedCommands],
  };

  return projectSafePlaybookPreview(raw, signals.homeDir);
}

function assertValidStore(store: unknown): asserts store is HeadraceStore {
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as HeadraceStore).homeDir !== "string" ||
    typeof (store as HeadraceStore).guardrailsPath !== "string" ||
    typeof (store as HeadraceStore).notificationsPath !== "string" ||
    typeof (store as HeadraceStore).locksDir !== "string" ||
    typeof (store as HeadraceStore).initDirs !== "function"
  ) {
    throw new PlaybookError(400, "A valid HeadraceStore instance is required to apply playbooks.", {
      code: "playbook_invalid_store",
    });
  }
}

function buildConflictMessage(id: PlaybookId, reason: PlaybookConflictReason): string {
  switch (reason) {
    case "already_satisfied":
      return `Playbook '${id}' is already satisfied; no config mutation needed.`;
    case "manual_only":
      return `Playbook '${id}' requires manual operator action and cannot be auto-applied.`;
    case "advisory_only":
      return `Playbook '${id}' is advisory-only for the current state and cannot be auto-applied.`;
    case "no_safe_mutation":
      return `Playbook '${id}' has no safe monotonic config mutation available for the current state.`;
  }
}

/**
 * Executes strictly monotonic safe config mutation ONLY for playbooks whose preview has `canApply === true`.
 * - Throws `PlaybookError(400)` on invalid input/prototype keys/store.
 * - Throws `PlaybookError(404)` on unknown playbook ID.
 * - Throws `PlaybookError(409)` on manual, advisory, already-satisfied, or non-mutable playbooks with ZERO disk writes.
 */
export async function applyPlaybook(
  playbookId: string,
  input: PlaybookEvaluationInput | undefined,
  store: HeadraceStore,
): Promise<PlaybookApplyResult> {
  const validatedInput = validateEvaluationInput(input);
  assertValidStore(store);
  const effectiveHome = validatedInput.homeDir?.trim() || store.homeDir;
  const validId = assertValidPlaybookId(playbookId, effectiveHome);
  const nowMs =
    typeof validatedInput.nowMs === "number" && Number.isFinite(validatedInput.nowMs)
      ? validatedInput.nowMs
      : Date.now();
  const def = getPlaybookDefinition(validId);

  // Manual and purely advisory playbooks can NEVER mutate disk.
  if (def.actionMode === "manual" || def.actionMode === "advisory") {
    const preview = previewPlaybook(validId, { ...validatedInput, homeDir: effectiveHome, nowMs });
    const reason: PlaybookConflictReason =
      preview.conflictReason ?? (def.actionMode === "manual" ? "manual_only" : "advisory_only");
    throw new PlaybookError(409, buildConflictMessage(validId, reason), {
      code: "playbook_conflict",
      playbookId: validId,
      conflictReason: reason,
    });
  }

  if (validId === "mitigate_burn_fast") {
    // Respect explicit caller-supplied guardrails if already satisfied.
    if (validatedInput.guardrailsConfig !== undefined) {
      const callerPreview = previewPlaybook(validId, {
        ...validatedInput,
        homeDir: effectiveHome,
        nowMs,
      });
      if (!callerPreview.canApply) {
        const reason = callerPreview.conflictReason ?? "already_satisfied";
        throw new PlaybookError(409, buildConflictMessage(validId, reason), {
          code: "playbook_conflict",
          playbookId: validId,
          conflictReason: reason,
        });
      }
    }

    // Pre-check read-only on disk before initializing lock directories so already-satisfied
    // conflicts return 409 with zero filesystem side effects.
    const preOnDisk = loadGuardrailsConfig(store);
    const preSignals = resolveSignals({
      ...validatedInput,
      guardrailsConfig: preOnDisk,
      homeDir: effectiveHome,
      nowMs,
    });
    const { evaluation: preEval, plan: prePlan } = evaluateMitigateBurnFastInternal(preSignals);

    if (!preEval.canApply || !prePlan || !prePlan.hasChanges) {
      const reason = preEval.conflictReason ?? "already_satisfied";
      throw new PlaybookError(409, buildConflictMessage(validId, reason), {
        code: "playbook_conflict",
        playbookId: validId,
        conflictReason: reason,
      });
    }

    // Re-read authoritative disk state, re-evaluate monotonic tightening, and commit inside
    // a single `"guardrails"` vault lock so concurrent writers can NEVER be weakened.
    const { config: saved, result: locked } = await mutateGuardrailsConfigAtomic(
      store,
      (lockedOnDisk) => {
        const { evaluation: diskEval, plan } = evaluateMitigateBurnFastInternal({
          ...preSignals,
          guardrailsConfig: lockedOnDisk,
        });
        if (!diskEval.canApply || !plan || !plan.hasChanges) {
          const reason = diskEval.conflictReason ?? "already_satisfied";
          throw new PlaybookError(409, buildConflictMessage(validId, reason), {
            code: "playbook_conflict",
            playbookId: validId,
            conflictReason: reason,
          });
        }
        return {
          update: {
            ...plan.update,
            nowMs,
          },
          result: { diskEval, plan },
        };
      },
      { nowMs },
    );
    const afterSnapshot = buildSafeGuardrailsSnapshot(saved);

    return projectSafePlaybookApplyResult(
      {
        schemaVersion: 1,
        appliedAt: new Date(nowMs).toISOString(),
        playbookId: validId,
        title: def.title,
        applied: true,
        target: "guardrails",
        summary: locked.plan.plannedDiff.summary,
        changes: locked.plan.plannedDiff.changes,
        before: locked.plan.plannedDiff.before,
        after: afterSnapshot,
        recommendedCommands: locked.diskEval.recommendedCommands,
      },
      effectiveHome,
    );
  }

  // validId === "close_failover_spof"
  // Respect explicit caller-supplied config/drill if it already indicates non-applicable.
  if (validatedInput.notificationsConfig !== undefined || validatedInput.drill !== undefined) {
    const callerPreview = previewPlaybook(validId, {
      ...validatedInput,
      homeDir: effectiveHome,
      nowMs,
    });
    if (!callerPreview.canApply) {
      const reason = callerPreview.conflictReason ?? "advisory_only";
      throw new PlaybookError(409, buildConflictMessage(validId, reason), {
        code: "playbook_conflict",
        playbookId: validId,
        conflictReason: reason,
      });
    }
  }

  // Read-only pre-check (strictly projected to SafeNotificationsConfig) before touching locks.
  const preSafeOnDisk = projectSafeNotificationsConfig(
    loadNotificationsConfig(store, effectiveHome),
    effectiveHome,
  );
  const preSignals = resolveSignals({
    ...validatedInput,
    notificationsConfig: preSafeOnDisk,
    homeDir: effectiveHome,
    nowMs,
  });
  const preEval = evaluateCloseFailoverSpof(preSignals);
  if (!preEval.canApply || !preEval.plannedDiff || !preEval.plannedDiff.hasChanges) {
    const reason = preEval.conflictReason ?? "advisory_only";
    throw new PlaybookError(409, buildConflictMessage(validId, reason), {
      code: "playbook_conflict",
      playbookId: validId,
      conflictReason: reason,
    });
  }
  const prePlan = computeMonotonicFailoverAlertPlan(preSafeOnDisk);
  if (!prePlan.hasChanges) {
    const reason: PlaybookConflictReason = prePlan.blockedByMaxRules
      ? "no_safe_mutation"
      : (preEval.conflictReason ?? "already_satisfied");
    throw new PlaybookError(409, buildConflictMessage(validId, reason), {
      code: "playbook_conflict",
      playbookId: validId,
      conflictReason: reason,
    });
  }

  // Execute rule upsert + enabled + quietHoursUtc.bypassCritical in ONE atomic locked transaction
  // against freshly loaded live notifications.json (preserving concurrent quietHoursUtc edits and
  // all raw webhook URLs, and returning 409 if a concurrent writer already satisfied coverage).
  let txResult: {
    safeConfig: SafeNotificationsConfig;
    result: { diskEval: PlaybookEvaluation; plan: FailoverAlertPlan };
  };
  try {
    txResult = await mutateNotificationsConfigAtomic(
      store,
      (safeLockedOnDisk) => {
        const diskEval = evaluateCloseFailoverSpof({
          ...preSignals,
          safeNotificationsConfig: safeLockedOnDisk,
          hasNotificationSignal: true,
        });
        if (!diskEval.canApply || !diskEval.plannedDiff || !diskEval.plannedDiff.hasChanges) {
          const reason = diskEval.conflictReason ?? "advisory_only";
          throw new PlaybookError(409, buildConflictMessage(validId, reason), {
            code: "playbook_conflict",
            playbookId: validId,
            conflictReason: reason,
          });
        }
        const plan = computeMonotonicFailoverAlertPlan(safeLockedOnDisk);
        if (!plan.hasChanges) {
          const reason: PlaybookConflictReason = plan.blockedByMaxRules
            ? "no_safe_mutation"
            : (diskEval.conflictReason ?? "already_satisfied");
          throw new PlaybookError(409, buildConflictMessage(validId, reason), {
            code: "playbook_conflict",
            playbookId: validId,
            conflictReason: reason,
          });
        }
        return {
          mutation: {
            ...(plan.needsRuleUpsert && plan.macosRuleInput
              ? { upsertRule: plan.macosRuleInput }
              : {}),
            ...(plan.needsEnable ? { enabled: true } : {}),
            ...(plan.needsQuietBypass ? { quietHoursBypassCritical: true } : {}),
          },
          result: { diskEval, plan },
        };
      },
      { nowMs, homeDir: effectiveHome },
    );
  } catch (err) {
    if (err instanceof NotificationsConflictError) {
      throw new PlaybookError(409, buildConflictMessage(validId, "no_safe_mutation"), {
        code: "playbook_conflict",
        playbookId: validId,
        conflictReason: "no_safe_mutation",
      });
    }
    throw err;
  }

  const { safeConfig: safeAfterOnDisk, result: lockedNotif } = txResult;
  const afterEval = evaluateSafeNotificationCoverage(
    safeAfterOnDisk,
    lockedNotif.plan.macosRuleInput?.id ??
      (lockedNotif.plan.plannedDiff.before as PlaybookSafeNotificationsSnapshot).managedRuleId,
  );

  return projectSafePlaybookApplyResult(
    {
      schemaVersion: 1,
      appliedAt: new Date(nowMs).toISOString(),
      playbookId: validId,
      title: def.title,
      applied: true,
      target: "notifications",
      summary: lockedNotif.plan.plannedDiff.summary,
      changes: lockedNotif.plan.plannedDiff.changes,
      before: lockedNotif.plan.plannedDiff.before,
      after: afterEval.snapshot,
      recommendedCommands: lockedNotif.diskEval.recommendedCommands,
    },
    effectiveHome,
  );
}

function projectSafeDiffChange(change: PlaybookDiffChange, ctx: ScrubContext): PlaybookDiffChange {
  const sanitizeVal = (v: unknown): string | number | boolean | null => {
    if (v === null || v === undefined) return null;
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? normalizeZero(v) : null;
    if (typeof v === "string") return scrubWithContext(v, ctx).slice(0, 160);
    return null;
  };

  return {
    field: scrubWithContext(String(change.field ?? ""), ctx).slice(0, 80) || "field",
    before: sanitizeVal(change.before),
    after: sanitizeVal(change.after),
    reason: scrubWithContext(String(change.reason ?? ""), ctx).slice(0, 240),
  };
}

function projectSafeSnapshot(
  raw: PlaybookSafeGuardrailsSnapshot | PlaybookSafeNotificationsSnapshot,
  target: "guardrails" | "notifications",
  ctx: ScrubContext,
): PlaybookSafeGuardrailsSnapshot | PlaybookSafeNotificationsSnapshot {
  if (target === "guardrails") {
    const g = raw as PlaybookSafeGuardrailsSnapshot;
    const providerFloors: Partial<Record<ProviderKind, number>> = {};
    if (g.providerReserveFloors && typeof g.providerReserveFloors === "object") {
      for (const key of Object.keys(g.providerReserveFloors).sort((a, b) => a.localeCompare(b))) {
        if (!VALID_PROVIDERS.has(key as ProviderKind)) continue;
        const val = g.providerReserveFloors[key as ProviderKind];
        if (typeof val === "number" && Number.isFinite(val)) {
          providerFloors[key as ProviderKind] = round2(clamp(val, 0, MAX_RESERVE_FLOOR_PCT));
        }
      }
    }
    return {
      enabled: Boolean(g.enabled),
      defaultReserveFloorPct:
        typeof g.defaultReserveFloorPct === "number" && Number.isFinite(g.defaultReserveFloorPct)
          ? round2(clamp(g.defaultReserveFloorPct, 0, MAX_RESERVE_FLOOR_PCT))
          : null,
      providerReserveFloors: providerFloors,
      poolFloorCount: nonNegInt(g.poolFloorCount),
      hasDailyCaps: Boolean(g.hasDailyCaps),
      hasMonthlyCaps: Boolean(g.hasMonthlyCaps),
      onBudgetExceeded: VALID_GUARDRAIL_POLICIES.has(g.onBudgetExceeded)
        ? g.onBudgetExceeded
        : "warn",
    };
  }

  const n = raw as PlaybookSafeNotificationsSnapshot;
  const safeCovered = [
    ...new Set(
      (Array.isArray(n.coveredCriticalEvents) ? n.coveredCriticalEvents : []).filter(
        (ev): ev is NotificationEventKind => VALID_CRITICAL_EVENT_SET.has(ev),
      ),
    ),
  ];
  const safeMissing = [
    ...new Set(
      (Array.isArray(n.missingCriticalEvents) ? n.missingCriticalEvents : []).filter(
        (ev): ev is NotificationEventKind => VALID_CRITICAL_EVENT_SET.has(ev),
      ),
    ),
  ];
  const safeRuleId =
    typeof n.managedRuleId === "string" &&
    /^[a-z0-9][a-z0-9_-]{1,63}$/.test(n.managedRuleId) &&
    !FORBIDDEN_PROTO_KEYS.has(n.managedRuleId) &&
    !SECRET_CHECK_REGEX.test(n.managedRuleId) &&
    !UUID_CHECK_REGEX.test(n.managedRuleId) &&
    !HEX_CHECK_REGEX.test(n.managedRuleId) &&
    !containsHostOsUsername(n.managedRuleId, ctx) &&
    scrubWithContext(n.managedRuleId, ctx) === n.managedRuleId
      ? n.managedRuleId
      : null;

  return {
    enabled: Boolean(n.enabled),
    ruleCount: nonNegInt(n.ruleCount),
    enabledRuleCount: nonNegInt(n.enabledRuleCount),
    macosRuleCount: nonNegInt(n.macosRuleCount),
    webhookRuleCount: nonNegInt(n.webhookRuleCount),
    coveredCriticalEvents: safeCovered,
    missingCriticalEvents: safeMissing,
    criticalCoveragePct: round1(clamp(Number(n.criticalCoveragePct ?? 0), 0, 100)),
    quietHoursSuppressCritical: Boolean(n.quietHoursSuppressCritical),
    managedRuleId: safeRuleId,
  };
}

function projectSafePlannedDiff(
  raw: PlaybookPlannedDiff | null | undefined,
  ctx: ScrubContext,
): PlaybookPlannedDiff | null {
  if (!raw || typeof raw !== "object") return null;
  const target: "guardrails" | "notifications" =
    raw.target === "notifications" ? "notifications" : "guardrails";
  const changes = (Array.isArray(raw.changes) ? raw.changes : [])
    .filter((c) => c && typeof c === "object")
    .map((c) => projectSafeDiffChange(c, ctx));

  return {
    target,
    monotonic: true,
    hasChanges: Boolean(raw.hasChanges) && changes.length > 0,
    summary: scrubWithContext(String(raw.summary ?? ""), ctx).slice(0, 260),
    changes,
    before: projectSafeSnapshot(raw.before, target, ctx),
    after: projectSafeSnapshot(raw.after, target, ctx),
  };
}

function projectSafePlaybookEvaluation(
  raw: PlaybookEvaluation,
  ctx: ScrubContext,
): PlaybookEvaluation {
  const id: PlaybookId = isPlaybookId(raw.id) ? raw.id : "drain_expiring_surplus";
  const def = getPlaybookDefinition(id);
  const actionMode: PlaybookActionMode = def.actionMode;
  const rawStatus: PlaybookStatus = VALID_PLAYBOOK_STATUSES.has(raw.status)
    ? raw.status
    : "satisfied";
  const status: PlaybookStatus =
    actionMode !== "safe_config" && rawStatus === "applicable"
      ? actionMode === "manual"
        ? "manual_only"
        : "advisory_only"
      : rawStatus;
  const effectiveActionMode: PlaybookActionMode =
    actionMode === "safe_config"
      ? VALID_ACTION_MODES.has(raw.effectiveActionMode) && raw.effectiveActionMode !== "manual"
        ? raw.effectiveActionMode
        : "safe_config"
      : actionMode;
  const severity: PlaybookSeverity = VALID_SEVERITIES.has(raw.severity) ? raw.severity : "info";
  const plannedDiff =
    actionMode === "safe_config" ? projectSafePlannedDiff(raw.plannedDiff, ctx) : null;
  const canApply =
    actionMode === "safe_config" &&
    Boolean(raw.canApply) &&
    status === "applicable" &&
    Boolean(plannedDiff?.hasChanges);
  const finalStatus: PlaybookStatus =
    status === "applicable" && !canApply
      ? Array.isArray(raw.findings) && raw.findings.length > 0
        ? "advisory_only"
        : "satisfied"
      : status;
  const finalEffectiveActionMode: PlaybookActionMode =
    finalStatus === "advisory_only" ? "advisory" : effectiveActionMode;
  const conflictReason: PlaybookConflictReason | null = canApply
    ? null
    : raw.conflictReason && VALID_CONFLICT_REASONS.has(raw.conflictReason)
      ? raw.conflictReason
      : finalStatus === "manual_only"
        ? "manual_only"
        : finalStatus === "advisory_only"
          ? "advisory_only"
          : "already_satisfied";

  const findings: PlaybookFinding[] = (Array.isArray(raw.findings) ? raw.findings : [])
    .filter((f) => f && typeof f === "object")
    .map((f, idx) => {
      const safeId = scrubWithContext(String(f.id ?? ""), ctx)
        .replace(/[^a-zA-Z0-9._-]/g, "-")
        .slice(0, 64);
      return {
        id: safeId || `finding-${idx + 1}`,
        severity: VALID_SEVERITIES.has(f.severity) ? f.severity : "medium",
        scope: scrubWithContext(String(f.scope ?? "pool"), ctx).slice(0, 64) || "pool",
        title: scrubWithContext(String(f.title ?? "Operational finding"), ctx).slice(0, 140),
        detail: scrubWithContext(String(f.detail ?? ""), ctx).slice(0, 320),
        affectedAccountIds: [
          ...new Set(
            (Array.isArray(f.affectedAccountIds) ? f.affectedAccountIds : []).map((accId) =>
              sanitizeSafeAccountId(accId, ctx),
            ),
          ),
        ].sort((a, b) => a.localeCompare(b)),
        affectedProviders: [
          ...new Set(
            (Array.isArray(f.affectedProviders) ? f.affectedProviders : []).filter(
              (p): p is ProviderKind => VALID_PROVIDERS.has(p),
            ),
          ),
        ].sort((a, b) => a.localeCompare(b)),
      };
    });

  return {
    id,
    title: def.title,
    category: VALID_CATEGORIES.has(raw.category) ? raw.category : def.category,
    summary: def.summary,
    status: finalStatus,
    actionMode,
    effectiveActionMode: finalEffectiveActionMode,
    canApply,
    conflictReason,
    severity,
    rationale: scrubWithContext(String(raw.rationale ?? ""), ctx).slice(0, 360),
    findings,
    plannedDiff,
    recommendedCommands: sanitizeCommandHintsList(
      Array.isArray(raw.recommendedCommands) ? raw.recommendedCommands : [],
      ctx,
      def.defaultCommands,
    ),
  };
}

/**
 * Projects a `PlaybooksOverview` into a strictly zero-PII, zero-secret, zero-path,
 * zero-ANSI, closed-command-validated structure safe for JSON, HTTP, and CLI output.
 */
export function projectSafePlaybookOverview(
  overview: PlaybooksOverview,
  homeDir?: string,
): PlaybooksOverview {
  const ctx = buildScrubContext(homeDir);
  const tsMs =
    typeof overview.evaluatedAt === "string" ? Date.parse(overview.evaluatedAt) : Number.NaN;
  const evaluatedAt = Number.isFinite(tsMs)
    ? new Date(tsMs).toISOString()
    : new Date().toISOString();

  const seen = new Set<PlaybookId>();
  const playbooks: PlaybookEvaluation[] = [];
  for (const rawItem of Array.isArray(overview.playbooks) ? overview.playbooks : []) {
    if (!rawItem || typeof rawItem !== "object" || !isPlaybookId(rawItem.id)) continue;
    if (seen.has(rawItem.id)) continue;
    seen.add(rawItem.id);
    playbooks.push(projectSafePlaybookEvaluation(rawItem, ctx));
  }

  // Canonical closed-set ordering.
  const orderMap = new Map<PlaybookId, number>(PLAYBOOK_IDS.map((id, idx) => [id, idx]));
  playbooks.sort((a, b) => (orderMap.get(a.id) ?? 99) - (orderMap.get(b.id) ?? 99));

  const satisfied = playbooks.filter((p) => p.status === "satisfied").length;
  const applicable = playbooks.length - satisfied;
  const autoApplicable = playbooks.filter((p) => p.canApply).length;
  const manualOnly = playbooks.filter((p) => p.status === "manual_only").length;
  const advisoryOnly = playbooks.filter((p) => p.status === "advisory_only").length;

  return {
    schemaVersion: 1,
    evaluatedAt,
    total: playbooks.length,
    applicable,
    satisfied,
    autoApplicable,
    manualOnly,
    advisoryOnly,
    playbooks,
  };
}

/**
 * Projects a `PlaybookPreview` into a strictly zero-PII, zero-webhook-secret payload.
 */
export function projectSafePlaybookPreview(
  preview: PlaybookPreview,
  homeDir?: string,
): PlaybookPreview {
  const ctx = buildScrubContext(homeDir);
  const tsMs =
    typeof preview.evaluatedAt === "string" ? Date.parse(preview.evaluatedAt) : Number.NaN;
  const evaluatedAt = Number.isFinite(tsMs)
    ? new Date(tsMs).toISOString()
    : new Date().toISOString();
  const safePlaybook = projectSafePlaybookEvaluation(preview.playbook, ctx);

  return {
    schemaVersion: 1,
    evaluatedAt,
    playbook: safePlaybook,
    canApply: safePlaybook.canApply,
    conflictReason: safePlaybook.conflictReason,
    plannedDiff: safePlaybook.plannedDiff,
    recommendedCommands: [...safePlaybook.recommendedCommands],
  };
}

/**
 * Projects a `PlaybookApplyResult` into a strictly zero-PII, zero-webhook-secret payload.
 */
export function projectSafePlaybookApplyResult(
  result: PlaybookApplyResult,
  homeDir?: string,
): PlaybookApplyResult {
  const ctx = buildScrubContext(homeDir);
  const tsMs = typeof result.appliedAt === "string" ? Date.parse(result.appliedAt) : Number.NaN;
  const appliedAt = Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : new Date().toISOString();
  const playbookId: PlaybookId = isPlaybookId(result.playbookId)
    ? result.playbookId
    : "mitigate_burn_fast";
  const def = getPlaybookDefinition(playbookId);
  const target: "guardrails" | "notifications" =
    def.configTarget === "notifications"
      ? "notifications"
      : def.configTarget === "guardrails"
        ? "guardrails"
        : result.target === "notifications"
          ? "notifications"
          : "guardrails";

  return {
    schemaVersion: 1,
    appliedAt,
    playbookId,
    title: def.title,
    applied: true,
    target,
    summary: scrubWithContext(String(result.summary ?? ""), ctx).slice(0, 260),
    changes: (Array.isArray(result.changes) ? result.changes : [])
      .filter((c) => c && typeof c === "object")
      .map((c) => projectSafeDiffChange(c, ctx)),
    before: projectSafeSnapshot(result.before, target, ctx),
    after: projectSafeSnapshot(result.after, target, ctx),
    recommendedCommands: sanitizeCommandHintsList(
      Array.isArray(result.recommendedCommands) ? result.recommendedCommands : [],
      ctx,
      def.defaultCommands,
    ),
  };
}

function padCell(value: string, width: number): string {
  const str = value.length > width ? `${value.slice(0, Math.max(1, width - 1))}…` : value;
  return str.padEnd(width, " ");
}

/**
 * Formats a `PlaybooksOverview` into clean, zero-ANSI, zero-PII CLI text.
 */
export function formatPlaybooksText(overview: PlaybooksOverview, homeDir?: string): string {
  const safe = projectSafePlaybookOverview(overview, homeDir);
  const lines: string[] = [];

  lines.push("Headrace Operational Playbooks");
  lines.push("=".repeat(72));
  lines.push(
    `Summary: ${safe.total} total · ${safe.applicable} triggered (${safe.autoApplicable} auto-applicable, ${safe.manualOnly} manual, ${safe.advisoryOnly} advisory) · ${safe.satisfied} satisfied`,
  );
  lines.push(`Evaluated At: ${safe.evaluatedAt}`);
  lines.push("");
  lines.push(
    `${padCell("Playbook ID", 24)} ${padCell("Status", 14)} ${padCell("Mode", 12)} ${padCell("Severity", 9)} Findings`,
  );

  for (const pb of safe.playbooks) {
    lines.push(
      `${padCell(pb.id, 24)} ${padCell(pb.status, 14)} ${padCell(pb.effectiveActionMode, 12)} ${padCell(pb.severity.toUpperCase(), 9)} ${pb.findings.length}${pb.canApply ? " [apply ready]" : ""}`,
    );
  }

  const triggered = safe.playbooks.filter((p) => p.status !== "satisfied");
  if (triggered.length > 0) {
    lines.push("");
    lines.push("Active Playbook Details:");
    for (const pb of triggered) {
      lines.push(`  • ${pb.id} (${pb.status}, ${pb.severity.toUpperCase()}): ${pb.rationale}`);
      for (const f of pb.findings.slice(0, 3)) {
        lines.push(`      - [${f.severity.toUpperCase()}] ${f.title}`);
      }
      if (pb.plannedDiff?.hasChanges) {
        lines.push(`      Diff: ${pb.plannedDiff.summary}`);
      }
      if (pb.recommendedCommands.length > 0) {
        lines.push(`      Next: ${pb.recommendedCommands.join(" | ")}`);
      }
    }
  }

  return lines.join("\n");
}

/**
 * Formats a single `PlaybookPreview` into clean, zero-ANSI, zero-PII CLI text.
 */
export function formatPlaybookPreviewText(preview: PlaybookPreview, homeDir?: string): string {
  const safe = projectSafePlaybookPreview(preview, homeDir);
  const pb = safe.playbook;
  const lines: string[] = [];

  lines.push(`Playbook Preview: ${pb.title} (${pb.id})`);
  lines.push("=".repeat(72));
  lines.push(
    `Status:       ${pb.status} · Mode: ${pb.effectiveActionMode} · Severity: ${pb.severity.toUpperCase()}`,
  );
  lines.push(
    `Can Apply:    ${safe.canApply ? "yes (monotonic safe config)" : `no (${safe.conflictReason ?? "not_applicable"})`}`,
  );
  lines.push(`Rationale:    ${pb.rationale}`);

  if (pb.findings.length > 0) {
    lines.push("");
    lines.push("Findings:");
    for (const f of pb.findings) {
      lines.push(`  [${f.severity.toUpperCase()}] (${f.scope}) ${f.title}`);
      lines.push(`         ${f.detail}`);
    }
  }

  if (safe.plannedDiff) {
    lines.push("");
    lines.push(`Planned Monotonic Diff (target: ${safe.plannedDiff.target}):`);
    lines.push(`  ${safe.plannedDiff.summary}`);
    if (safe.plannedDiff.changes.length === 0) {
      lines.push("  (no config changes required)");
    } else {
      for (const ch of safe.plannedDiff.changes) {
        lines.push(`  - ${ch.field}: ${String(ch.before)} -> ${String(ch.after)} (${ch.reason})`);
      }
    }
  }

  if (safe.recommendedCommands.length > 0) {
    lines.push("");
    lines.push("Recommended Commands:");
    for (const cmd of safe.recommendedCommands) {
      lines.push(`  $ ${cmd}`);
    }
  }

  return lines.join("\n");
}
