import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AlertsSummary, QuotaAlertRecord } from "./alerts.js";
import {
  type AuthHealthSupervisorReport,
  type AuthSupervisorStatus,
  buildAuthHealthReport,
  projectSafeAuthHealthReport,
} from "./authHealth.js";
import { type CalibrationReport, projectSafeCalibrationReport } from "./calibration.js";
import { type EfficiencyReport, projectSafeEfficiencyReport } from "./efficiency.js";
import {
  type ForecastBillingUnit,
  type ForecastBurnTrend,
  type ForecastReport,
  type ForecastTierStatus,
  computeForecastReport,
  projectSafeForecastReport,
} from "./forecast.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import type { NotificationsSummary } from "./notifications.js";
import { normalizePlanGroup } from "./poolOps.js";
import {
  UNKNOWN_REPO_NAME,
  mergeRepoUsageBreakdowns,
  sanitizeSafeRepoName,
} from "./repoAttribution.js";
import { projectSafeScheduleRecord } from "./scheduler.js";
import {
  type SubscriptionCostOverrideConfig,
  type TelemetryHistoryPoint,
  type TelemetryHistoryReport,
  computeSubscriptionRoiAnalytics,
} from "./telemetryHistory.js";
import type {
  AccountBillingKind,
  AccountHealthState,
  AccountRecord,
  GuardrailBreachPolicy,
  GuardrailEvaluationResult,
  GuardrailsConfig,
  LocalTelemetrySnapshot,
  PoolRunwayReport,
  ProviderKind,
  RepoUsageBreakdown,
  ScheduledTaskRecord,
  TaskClass,
} from "./types.js";
import { HEADRACE_VERSION } from "./version.js";

export const MIN_REPORT_DAYS = 7;
export const MAX_REPORT_DAYS = 90;
export const DEFAULT_REPORT_DAYS = 30;

export type ReportFormat = "json" | "markdown";
export type ExecutiveReportHealthStatus = "healthy" | "attention" | "action_required";
export type ResilienceGrade = "A" | "B" | "C" | "D" | "F";
export type ExecutiveReportRecommendationSeverity = "critical" | "warn" | "info";
export type ExecutiveReportRecommendationCategory =
  | "subscriptions"
  | "auth"
  | "cache"
  | "calibration"
  | "operations"
  | "resilience";

export class ReportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportValidationError";
  }
}

export const DEFAULT_REPORT_COMMAND_HINT = "headrace report";

export const ALLOWED_REPORT_COMMAND_HINTS: ReadonlySet<string> = new Set([
  "headrace report",
  "headrace forecast",
  "headrace auth status",
  "headrace auth guide",
  "headrace auth verify",
  "headrace alerts",
  "headrace guardrails show",
  "headrace schedule list",
  "headrace notify status",
  "headrace efficiency",
  "headrace calibrate show",
  "headrace calibrate apply",
  "headrace autopilot status",
  "headrace profiles list",
  "headrace profiles show default-balanced",
  "headrace profiles show surplus-drain",
  "headrace drill run",
  "headrace discover --apply",
  "headrace sync-local --apply",
  "headrace usage",
]);

const MAX_REPO_SPEND_ROWS = 20;
const MAX_PEAK_BURN_HOURS = 5;
const MAX_EFFICIENCY_ROWS = 10;
const MAX_CALIBRATION_ENTRIES = 12;
const MAX_AUTH_ENTRIES = 64;
const MAX_AUTH_ADVISORIES = 12;
const MAX_DRILL_SPOFS = 12;
const MAX_DRILL_FINDINGS = 8;
const MAX_REPORT_RECOMMENDATIONS = 16;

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

const VALID_AUTH_STATUSES: ReadonlySet<AuthSupervisorStatus> = new Set([
  "healthy",
  "expiring_soon",
  "auth_expired",
  "degraded",
  "no_models",
  "offline",
]);

const VALID_GUARDRAIL_POLICIES: ReadonlySet<GuardrailBreachPolicy> = new Set([
  "warn",
  "downgrade_local",
  "block_non_free",
]);

const VALID_GUARDRAIL_ACTIONS: ReadonlySet<GuardrailEvaluationResult["action"]> = new Set([
  "allow",
  "warn",
  "downgrade_local",
  "block_non_free",
]);

const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set([
  "architecture_planning",
  "backend_implementation",
  "frontend_ui_design",
  "bug_triage_debugging",
  "adversarial_code_review",
  "browser_e2e_qa",
  "mobile_qa",
  "multimodal_creative_review",
  "copy_and_scriptwriting",
  "quant_math_modeling",
  "fast_indexing_grep",
]);

const VALID_OVERALL_HEALTH: ReadonlySet<ExecutiveReportHealthStatus> = new Set([
  "healthy",
  "attention",
  "action_required",
]);

const VALID_RESILIENCE_GRADES: ReadonlySet<ResilienceGrade> = new Set(["A", "B", "C", "D", "F"]);

const VALID_REC_SEVERITIES: ReadonlySet<ExecutiveReportRecommendationSeverity> = new Set([
  "critical",
  "warn",
  "info",
]);

const VALID_REC_CATEGORIES: ReadonlySet<ExecutiveReportRecommendationCategory> = new Set([
  "subscriptions",
  "auth",
  "cache",
  "calibration",
  "operations",
  "resilience",
]);

const SEVERITY_RANK: Readonly<Record<ExecutiveReportRecommendationSeverity, number>> = {
  critical: 0,
  warn: 1,
  info: 2,
};

const CATEGORY_RANK: Readonly<Record<ExecutiveReportRecommendationCategory, number>> = {
  auth: 0,
  resilience: 1,
  operations: 2,
  subscriptions: 3,
  cache: 4,
  calibration: 5,
};

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_MODEL_KEY_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,120}$/;
const SAFE_VERSION_REGEX = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]{1,32})?$/;

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const HTTP_URL_REGEX = /https?:\/\/[^\s"'`<>|;,)\]}]+/gi;
const WEBHOOK_URL_HINT_REGEX =
  /(?:hooks\.|webhook|\/services\/|\/api\/webhooks\/|\/incoming-webhook)/i;
const SECRET_QUERY_URL_REGEX =
  /(?:[?&](?:token|key|api_key|apikey|secret|auth|sig|signature|access_token|password|passwd|webhook_token)=|https?:\/\/[^/\s:@]*:[^/\s@]+@)/i;
const TILDE_PATH_REGEX = /~\/[^\s"'`<>|;:,)\]}!?]+/g;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)\]}!?]+/gi;
const PRIVATE_OR_TEMP_PATH_REGEX =
  /(?:\/private\/[^\s"'`:,;<>|()[\]{}]+|(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|()[\]{}]+)/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)\]}!?]+/gi;

const EMAIL_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
const EMAIL_CHECK_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/;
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
  /(?:\[(?:REDACTED(?:_[A-Z0-9_]+)?|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_REPORT_WORDS = new Set([
  "headrace",
  "executive",
  "report",
  "reports",
  "summary",
  "generated",
  "window",
  "version",
  "overall",
  "health",
  "healthy",
  "attention",
  "action",
  "required",
  "headline",
  "metric",
  "metrics",
  "value",
  "values",
  "blended",
  "roi",
  "monthly",
  "daily",
  "weekly",
  "horizon",
  "days",
  "hours",
  "cost",
  "costs",
  "spend",
  "projected",
  "observed",
  "api",
  "net",
  "gross",
  "rollover",
  "surplus",
  "waste",
  "reset",
  "resets",
  "quota",
  "subscription",
  "subscriptions",
  "billing",
  "unit",
  "units",
  "paid",
  "payg",
  "free",
  "credits",
  "configured",
  "inferred",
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
  "remaining",
  "status",
  "history",
  "repository",
  "repositories",
  "repo",
  "repos",
  "attribution",
  "turns",
  "sessions",
  "tokens",
  "cache",
  "prompt",
  "efficiency",
  "hit",
  "hits",
  "savings",
  "saved",
  "overhead",
  "uncached",
  "sticky",
  "routing",
  "switches",
  "switching",
  "tool",
  "tools",
  "model",
  "models",
  "calibration",
  "empirical",
  "pairs",
  "eligible",
  "proposed",
  "applied",
  "overrides",
  "arena",
  "swarm",
  "ledger",
  "delta",
  "lift",
  "drop",
  "latency",
  "auth",
  "supervisor",
  "account",
  "accounts",
  "provider",
  "providers",
  "expiring",
  "expired",
  "soon",
  "degraded",
  "offline",
  "disabled",
  "reliability",
  "operations",
  "readiness",
  "guardrails",
  "guardrail",
  "budget",
  "soft",
  "hard",
  "breach",
  "breaches",
  "protected",
  "pool",
  "pools",
  "reserve",
  "floor",
  "floors",
  "policy",
  "scheduler",
  "schedule",
  "schedules",
  "enabled",
  "runs",
  "skipped",
  "error",
  "errors",
  "alerts",
  "alert",
  "active",
  "critical",
  "warn",
  "warning",
  "info",
  "acknowledged",
  "resolved",
  "notifications",
  "notification",
  "notify",
  "rule",
  "rules",
  "sent",
  "suppressed",
  "failed",
  "legacy",
  "resilience",
  "failover",
  "chaos",
  "drill",
  "score",
  "grade",
  "scenario",
  "scenarios",
  "survival",
  "redundancy",
  "spof",
  "spofs",
  "fault",
  "domain",
  "domains",
  "coverage",
  "recommendations",
  "recommendation",
  "priority",
  "category",
  "command",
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
  "admin",
  "root",
  "user",
  "home",
  "unknown",
  "redacted",
  "default",
  "primary",
  "none",
  "json",
  "markdown",
  "utc",
  "peak",
  "next",
  "last",
  "total",
  "totals",
  "count",
  "true",
  "false",
]);

/**
 * Structural summary interface for Pillar 2 failover chaos & readiness drills.
 * Declared structurally here so `@headrace/core/report` compiles independently of `drill.ts`.
 */
export interface ExecutiveReportDrillSummary {
  /** Deterministic 0..100 failover resilience score. */
  resilienceScore: number;
  /** Letter grade A..F corresponding to resilienceScore. */
  grade: ResilienceGrade;
  /** Optional ISO-8601 timestamp when the drill was captured. */
  capturedAt?: string;
  /** Number of chaos scenarios executed. */
  scenarioCount?: number;
  /** Number of scenarios that survived failover cleanly. */
  passedScenarioCount?: number;
  /** Number of scenarios that degraded or failed failover. */
  failedScenarioCount?: number;
  /** Overall failover survival percentage (0..100). */
  survivalRatePct?: number | null;
  /** Distinct fault domains (accounts sharing a planGroup count as 1). */
  faultDomainCount?: number;
  /** Distinct providers available for failover. */
  providerCount?: number;
  /** Number of single points of failure detected. */
  spofCount?: number;
  /** Optional safe human-readable SPOF summaries. */
  spofs?: readonly string[];
  /** Number of canonical TaskClasses surviving failover. */
  coveredTaskClasses?: number;
  /** Total canonical TaskClasses evaluated (typically 11). */
  totalTaskClasses?: number;
  /** Whether alert/notification rules cover critical failover events. */
  alertCoverageOk?: boolean;
  /** Optional alert coverage percentage (0..100). */
  alertCoveragePct?: number | null;
  /** Optional resilience score component breakdown. */
  scoreBreakdown?: {
    survival?: number;
    redundancy?: number;
    spofFreedom?: number;
    readiness?: number;
  };
  /** Optional prioritized drill findings. */
  topFindings?: readonly string[];
}

export interface ExecutiveReportRecommendation {
  id: string;
  priority: number;
  severity: ExecutiveReportRecommendationSeverity;
  category: ExecutiveReportRecommendationCategory;
  title: string;
  message: string;
  commandHint: string;
}

export interface ExecutiveReportSummary {
  overallHealth: ExecutiveReportHealthStatus;
  headline: string;
  blendedRoiMultiple: number | null;
  blendedRoiMultiple7d: number | null;
  blendedRoiMultiple30d: number | null;
  monthlySubscriptionCostUsd: number;
  projectedMonthlyApiValueUsd: number;
  projectedHorizonApiValueUsd: number;
  netMonthlyValueUsd: number;
  projectedRolloverWasteUsd: number;
  cacheHitPct: number | null;
  netCacheSavingsUsd: number;
  resilienceScore: number | null;
  resilienceGrade: ResilienceGrade | null;
  criticalAlertCount: number;
  warningAlertCount: number;
  activeAlertCount: number;
  authActionRequiredCount: number;
  paidSubscriptionCount: number;
  totalBillingUnits: number;
  recommendationCount: number;
}

export interface ExecutiveReportSubscriptionUnit {
  billingUnitKey: string;
  label: string;
  provider: ProviderKind;
  planName?: string;
  planGroup?: string;
  billingKind: AccountBillingKind;
  health: AccountHealthState;
  monthlyCostUsd: number;
  costSource: ForecastBillingUnit["costSource"];
  observedApiValueHorizonUsd: number;
  projectedMonthlyApiValueUsd: number;
  projectedHorizonApiValueUsd: number;
  roiMultiple7d: number | null;
  roiMultiple30d: number | null;
  netMonthlyValueUsd: number;
  burnTrend: ForecastBurnTrend;
  remainingPercent: number | null;
  projectedRolloverWastePct: number | null;
  projectedRolloverWasteUsd: number;
  tierStatus: ForecastTierStatus;
  accountCount: number;
  poolCount: number;
}

export interface ExecutiveReportSubscriptionsSection {
  available: boolean;
  observedDays: number;
  historySampleCount: number;
  totals: {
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
  };
  tierStatusCounts: Record<ForecastTierStatus, number>;
  units: ExecutiveReportSubscriptionUnit[];
}

export interface ExecutiveReportPeakBurnHour {
  hourUtc: number;
  labelUtc: string;
  avgBurnUsdPerHour: number;
  avgTurnsPerHour: number;
}

export interface ExecutiveReportRepoSpendRow {
  /** Strictly sanitized via sanitizeSafeRepoName — ZERO host paths or OS usernames. */
  repo: string;
  turns: number;
  sessions: number;
  activeSessions: number;
  stalledSessions: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheHitPct: number | null;
  estimatedCostUsd: number;
  providers: ProviderKind[];
  topModels: string[];
}

export interface ExecutiveReportSpendAndHistorySection {
  available: boolean;
  days: number;
  sampleCount: number;
  observedHours: number;
  oldestTimestamp: string | null;
  newestTimestamp: string | null;
  roi: {
    estimatedApiValueUsd: number;
    projectedMonthlyApiValueUsd: number;
    monthlySubscriptionCostUsd: number;
    proratedSubscriptionCostUsd: number;
    roiMultiple: number | null;
    netValueSavedUsd: number;
    ledgerAvoidedPaygUsdDelta: number;
    ledgerRescuedSpilloverUsdDelta: number;
    avgWeeklyUtilizationPercent: number | null;
  };
  resetWaste: {
    detectedResets: number;
    realizedWasteUsd: number;
    projectedWasteUsd: number;
    totalEstimatedWasteUsd: number;
    avgPreResetRemainingPercent: number | null;
  };
  peakBurnHours: ExecutiveReportPeakBurnHour[];
  totalRepoSpendUsd: number;
  totalRepoTokens: number;
  repoSpend: ExecutiveReportRepoSpendRow[];
}

export interface ExecutiveReportEfficiencyRow {
  key: string;
  provider?: ProviderKind;
  turns: number;
  totalPromptInputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheHitPct: number | null;
  grossCacheSavingsUsd: number;
  cacheCreationOverheadUsd: number;
  netCacheSavingsUsd: number;
  estimatedUncachedWasteUsd: number;
}

export interface ExecutiveReportCacheEfficiencySection {
  available: boolean;
  hours: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalPromptInputTokens: number;
  cacheHitPct: number | null;
  grossCacheSavingsUsd: number;
  cacheCreationOverheadUsd: number;
  netCacheSavingsUsd: number;
  estimatedUncachedWasteUsd: number;
  ledgerRoutedTokens: number;
  ledgerAvoidedPaygUsd: number;
  stickyRouting: {
    trackedSessions: number;
    evaluatedRequests: number;
    stickyHits: number;
    stickySwitches: number;
    hitRatePct: number | null;
    source: "gateway_live" | "audit_tail" | "none";
  };
  topTools: ExecutiveReportEfficiencyRow[];
  topModels: ExecutiveReportEfficiencyRow[];
  hotspotCount: number;
  advisoryCount: number;
}

export interface ExecutiveReportCalibrationDelta {
  modelId: string;
  taskClass: TaskClass;
  qualityDelta: number;
}

export interface ExecutiveReportCalibrationEntry {
  modelId: string;
  taskClass: TaskClass;
  totalSamples: number;
  empiricalSuccessRate: number;
  arenaWinRate: number | null;
  failureRate: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  priorScore: number;
  calibratedScore: number;
  qualityDelta: number;
  eligible: boolean;
  alreadyApplied: boolean;
}

export interface ExecutiveReportCalibrationSection {
  available: boolean;
  windowDays: number;
  minSamples: number;
  totalPairs: number;
  eligiblePairs: number;
  proposedUpdates: number;
  appliedOverridesCount: number;
  arenaRunsScanned: number;
  swarmRunsScanned: number;
  ledgerEntriesScanned: number;
  largestPositiveDelta: ExecutiveReportCalibrationDelta | null;
  largestNegativeDelta: ExecutiveReportCalibrationDelta | null;
  topEntries: ExecutiveReportCalibrationEntry[];
}

export interface ExecutiveReportAuthEntry {
  accountId: string;
  label: string;
  provider: ProviderKind;
  billingKind: AccountBillingKind;
  status: AuthSupervisorStatus;
  effectiveHealth: AccountHealthState;
  authenticated: boolean;
  modelCount: number;
  reliabilityScore: number;
  consecutiveFailures: number;
  needsProactiveRefresh: boolean;
  tokenExpiresAt?: string;
  summary: string;
}

export interface ExecutiveReportAuthHealthSection {
  available: boolean;
  summary: {
    total: number;
    healthy: number;
    expiringSoon: number;
    authExpired: number;
    degraded: number;
    noModels: number;
    offline: number;
    actionRequiredCount: number;
  };
  entries: ExecutiveReportAuthEntry[];
  advisories: string[];
}

export interface ExecutiveReportOperationsReadinessSection {
  guardrails: {
    configured: boolean;
    enabled: boolean;
    onBudgetExceeded: GuardrailBreachPolicy;
    hasDefaultReserveFloor: boolean;
    providerFloorCount: number;
    poolFloorCount: number;
    hasDailyCaps: boolean;
    hasMonthlyCaps: boolean;
    currentDailySpendUsd: number;
    currentMonthlySpendUsd: number;
    activeBreachCount: number;
    hardBudgetExceeded: boolean;
    protectedPoolCount: number;
    action: GuardrailEvaluationResult["action"];
  };
  scheduler: {
    configured: boolean;
    totalCount: number;
    enabledCount: number;
    disabledCount: number;
    liveRecipeCount: number;
    totalRunsExecuted: number;
    okCount: number;
    skippedCount: number;
    errorCount: number;
    nextScheduledRunAt: string | null;
  };
  alerts: {
    available: boolean;
    totalActive: number;
    unacknowledged: number;
    critical: number;
    warning: number;
    info: number;
    acknowledged: number;
    resolvedHistory: number;
  };
  notifications: {
    available: boolean;
    enabled: boolean;
    ruleCount: number;
    enabledRuleCount: number;
    sent24h: number;
    suppressed24h: number;
    failed24h: number;
    legacyEnvActive: boolean;
  };
}

export interface ExecutiveReportResilienceSection {
  available: boolean;
  capturedAt: string | null;
  resilienceScore: number | null;
  grade: ResilienceGrade | null;
  scenarioCount: number;
  passedScenarioCount: number;
  failedScenarioCount: number;
  survivalRatePct: number | null;
  faultDomainCount: number;
  providerCount: number;
  spofCount: number;
  spofs: string[];
  coveredTaskClasses: number;
  totalTaskClasses: number;
  alertCoverageOk: boolean | null;
  alertCoveragePct: number | null;
  scoreBreakdown: {
    survival: number;
    redundancy: number;
    spofFreedom: number;
    readiness: number;
  } | null;
  topFindings: string[];
}

export interface ExecutiveReport {
  schemaVersion: 1;
  generatedAt: string;
  headraceVersion: string;
  days: number;
  dataSources: {
    hasForecast: boolean;
    hasHistory: boolean;
    hasRepoSpend: boolean;
    hasEfficiency: boolean;
    hasCalibration: boolean;
    hasAuthHealth: boolean;
    hasGuardrails: boolean;
    hasSchedules: boolean;
    hasAlerts: boolean;
    hasNotifications: boolean;
    hasDrill: boolean;
  };
  executiveSummary: ExecutiveReportSummary;
  subscriptions: ExecutiveReportSubscriptionsSection;
  spendAndHistory: ExecutiveReportSpendAndHistorySection;
  cacheEfficiency: ExecutiveReportCacheEfficiencySection;
  calibration: ExecutiveReportCalibrationSection;
  authHealth: ExecutiveReportAuthHealthSection;
  operationsReadiness: ExecutiveReportOperationsReadinessSection;
  resilience: ExecutiveReportResilienceSection;
  recommendations: ExecutiveReportRecommendation[];
}

export interface BuildExecutiveReportInput {
  days?: number;
  nowMs?: number;
  homeDir?: string;
  headraceVersion?: string;
  accounts?: readonly AccountRecord[];
  forecast?: ForecastReport;
  history?: TelemetryHistoryReport;
  historyPoints?: readonly TelemetryHistoryPoint[];
  telemetry?: LocalTelemetrySnapshot;
  repoSpend?: readonly RepoUsageBreakdown[];
  runway?: PoolRunwayReport;
  costOverrides?: SubscriptionCostOverrideConfig;
  efficiency?: EfficiencyReport;
  calibration?: CalibrationReport;
  authHealth?: AuthHealthSupervisorReport;
  guardrailsConfig?: GuardrailsConfig;
  guardrailsEvaluation?: GuardrailEvaluationResult;
  schedules?: readonly ScheduledTaskRecord[];
  alertsSummary?: AlertsSummary;
  activeAlerts?: readonly QuotaAlertRecord[];
  notificationsSummary?: NotificationsSummary;
  drill?: ExecutiveReportDrillSummary;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return normalizeZero(Math.round(value * 10) / 10);
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return normalizeZero(Math.round(value * 100) / 100);
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return normalizeZero(Math.round(value * 10_000) / 10_000);
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return normalizeZero(Math.max(0, Math.min(100, value)));
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return normalizeZero(Math.max(0, Math.min(100, value)));
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function nonNegFloat(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return normalizeZero(value);
}

function finiteFloat(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return normalizeZero(value);
}

function optClampedPct(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return round1(clampPct(raw));
}

function optNonNeg2(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return round2(raw);
}

function optUnitRate(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return round4(Math.max(0, Math.min(1, raw)));
}

function optNonNegInt(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return Math.round(raw);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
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

function toIsoOrNull(raw: unknown): string | null {
  const ms = parseTimestampMs(raw);
  return ms !== null ? new Date(ms).toISOString() : null;
}

function safeRealpathSync(target: string | undefined): string | undefined {
  if (typeof target !== "string" || !target.trim()) return undefined;
  try {
    return fs.realpathSync(target);
  } catch {
    return undefined;
  }
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1];
    if (ch === "/" || ch === "\\") {
      end -= 1;
    } else {
      break;
    }
  }
  return end < value.length ? value.slice(0, end) : value;
}

function extractUsernamesFromHomeDir(dir: string | undefined): string[] {
  if (typeof dir !== "string" || !dir.trim()) return [];
  const found: string[] = [];
  const normalized = stripTrailingSlashes(dir.trim());
  const posixMatch = /^(?:\/private)?\/(?:Users|home)\/([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (posixMatch?.[1]) found.push(posixMatch[1].trim());
  const winMatch = /^[A-Za-z]:[\\/]Users[\\/]([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (winMatch?.[1]) found.push(winMatch[1].trim());
  const nestedMatch = /(?:^|[\\/])(?:Users|home)[\\/]([^/\\]+)(?:$|[\\/])/i.exec(normalized);
  if (nestedMatch?.[1]) found.push(nestedMatch[1].trim());
  return found.filter((u) => u.length >= 3);
}

interface ReportScrubContext {
  homeVariants: string[];
  tmpVariants: string[];
  osUsernames: string[];
}

function buildReportScrubContext(homeDir: string): ReportScrubContext {
  const normalizeDirVariant = (value: string | undefined): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = stripTrailingSlashes(value.trim());
    if (trimmed.length <= 1 || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) {
      return undefined;
    }
    return trimmed;
  };

  const homeSet = new Set<string>();
  for (const candidate of [
    homeDir,
    path.resolve(homeDir),
    safeRealpathSync(homeDir),
    os.homedir(),
    path.resolve(os.homedir()),
    safeRealpathSync(os.homedir()),
  ]) {
    const norm = normalizeDirVariant(candidate);
    if (norm) {
      homeSet.add(norm);
      if (/^\/private\//i.test(norm)) {
        const stripped = norm.slice("/private".length);
        if (stripped.length > 1) homeSet.add(stripped);
      }
    }
  }

  const tmpSet = new Set<string>();
  for (const candidate of [os.tmpdir(), path.resolve(os.tmpdir()), safeRealpathSync(os.tmpdir())]) {
    const norm = normalizeDirVariant(candidate);
    if (norm) {
      tmpSet.add(norm);
      if (/^\/private\//i.test(norm)) {
        const stripped = norm.slice("/private".length);
        if (stripped.length > 1) tmpSet.add(stripped);
      }
    }
  }

  const userCandidates = new Set<string>();
  try {
    const u = os.userInfo().username?.trim();
    if (u && u.length >= 3) userCandidates.add(u);
  } catch {
    // Container or sandbox environments without /etc/passwd entries may throw.
  }
  for (const u of extractUsernamesFromHomeDir(homeDir)) userCandidates.add(u);
  for (const u of extractUsernamesFromHomeDir(safeRealpathSync(homeDir))) userCandidates.add(u);
  for (const u of extractUsernamesFromHomeDir(os.homedir())) userCandidates.add(u);

  const osUsernames = [...userCandidates]
    .filter((u) => u.length >= 3 && !RESERVED_REPORT_WORDS.has(u.toLowerCase()))
    .sort((a, b) => b.length - a.length);

  return {
    homeVariants: [...homeSet].sort((a, b) => b.length - a.length),
    tmpVariants: [...tmpSet].sort((a, b) => b.length - a.length),
    osUsernames,
  };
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
 * Linear-time O(n) stripper for 7-bit CSI/OSC/DCS/SOS/PM/APC/ESC,
 * 8-bit C1 (`0x80..0x9f`), and C0/DEL control characters.
 * Preserves `\n` when `preserveNewlines` is true so multi-line PEM redaction
 * always operates before any line splitting or whitespace folding.
 */
function stripReportAnsiAndControlChars(raw: string, preserveNewlines: boolean): string {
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
        // 7-bit OSC / DCS / SOS / PM / APC terminated by BEL, 8-bit ST (0x9c), or ESC \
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
      // 8-bit C1 OSC / DCS / SOS / PM / APC terminated by BEL, 8-bit ST, or ESC \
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
    if (code === 0x0d) {
      if (preserveNewlines) {
        if (i + 1 < len && raw.charCodeAt(i + 1) === 0x0a) {
          i += 1;
          continue;
        }
        out += "\n";
      } else {
        out += " ";
      }
      i += 1;
      continue;
    }
    if (code === 0x0a) {
      out += preserveNewlines ? "\n" : " ";
      i += 1;
      continue;
    }
    if (code === 0x09) {
      out += " ";
      i += 1;
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      i += 1;
      continue;
    }
    out += raw[i] ?? "";
    i += 1;
  }
  return out;
}

function scrubReportCore(text: string, ctx: ReportScrubContext, preserveNewlines: boolean): string {
  if (typeof text !== "string" || !text) return "";

  // Step 1: Strip ANSI/C1/C0 control sequences while preserving newlines so multi-line PEM
  // headers/bodies/footers remain intact for full-document secret redaction.
  let out = stripReportAnsiAndControlChars(text, true);

  // Step 2: Run redactPotentialSecrets BEFORE any line splitting or whitespace folding to
  // guarantee multi-line PEM private keys and credentialed URLs cannot bypass redaction.
  out = redactPotentialSecrets(out);

  // Step 3: Scrub webhook URLs and URLs carrying secret query parameters or credentials in O(n).
  out = out.replace(HTTP_URL_REGEX, (rawUrl) => {
    let coreEnd = rawUrl.length;
    while (coreEnd > 0) {
      const ch = rawUrl[coreEnd - 1];
      if (ch === "." || ch === ":" || ch === "!" || ch === "?") {
        coreEnd -= 1;
      } else {
        break;
      }
    }
    const trailing = coreEnd < rawUrl.length ? rawUrl.slice(coreEnd) : "";
    const core = coreEnd < rawUrl.length ? rawUrl.slice(0, coreEnd) : rawUrl;
    if (WEBHOOK_URL_HINT_REGEX.test(core)) {
      return `[REDACTED_WEBHOOK_URL]${trailing}`;
    }
    if (
      SECRET_QUERY_URL_REGEX.test(core) ||
      SECRET_CHECK_REGEX.test(core) ||
      UUID_CHECK_REGEX.test(core) ||
      HEX_CHECK_REGEX.test(core) ||
      EMAIL_CHECK_REGEX.test(core) ||
      containsHostOsUsername(core, ctx)
    ) {
      return `[REDACTED_URL]${trailing}`;
    }
    return rawUrl;
  });

  // Step 4: Scrub file:// URIs, explicit home/tmp variants, POSIX/Windows user paths, and ~/ paths.
  out = out
    .replace(FILE_URI_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>");

  for (const h of ctx.homeVariants) {
    const prefix = h.startsWith("/") && !/^\/private\//i.test(h) ? "(?:/private)?" : "";
    out = out.replace(
      new RegExp(
        `${prefix}${escapeRegex(h)}(?:(?=[\\\\/])[^\\s"'\`<>|;:,)\\]}!?]*|(?=$|[\\s"'\`<>|;:,).\\]}!?]))`,
        "gi",
      ),
      "<redacted-path>",
    );
  }

  for (const t of ctx.tmpVariants) {
    const prefix = t.startsWith("/") && !/^\/private\//i.test(t) ? "(?:/private)?" : "";
    out = out.replace(
      new RegExp(
        `${prefix}${escapeRegex(t)}(?:(?=[\\\\/])[^\\s"'\`<>|;:,)\\]}!?]*|(?=$|[\\s"'\`<>|;:,).\\]}!?]))`,
        "gi",
      ),
      "<redacted-path>",
    );
  }

  out = out
    .replace(POSIX_HOME_PATH_REGEX, "<redacted-path>")
    .replace(PRIVATE_OR_TEMP_PATH_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>")
    .replace(TILDE_PATH_REGEX, "<redacted-path>");

  // Step 5: Scrub remaining tokens, bearer headers, emails, opaque IDs, UUIDs, and 32+ hex tokens.
  out = out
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

  // Step 6: Scrub host OS usernames outside existing redaction placeholders (with reserved-word guard).
  for (const username of ctx.osUsernames) {
    const boundaryUserRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegex(username)}(?![A-Za-z0-9])`,
      "gi",
    );
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(boundaryUserRegex, "[redacted-user]"),
    );
  }

  // Step 7: Line-level whitespace normalization ONLY AFTER full-document redaction.
  if (preserveNewlines) {
    return out
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
      .join("\n")
      .trim();
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Scrubs ANSI/C1 escapes, multi-line PEM blocks, secrets/tokens, webhook URLs, host paths,
 * emails, UUIDs, opaque IDs, and host OS usernames (with reserved-word guard) from text.
 */
export function scrubReportText(text: string, homeDir = os.homedir()): string {
  if (typeof text !== "string" || !text) return "";
  return scrubReportCore(text, buildReportScrubContext(homeDir), false);
}

function scrubReportMultiline(text: string, homeDir = os.homedir()): string {
  if (typeof text !== "string" || !text) return "";
  return scrubReportCore(text, buildReportScrubContext(homeDir), true);
}

function containsHostOsUsername(value: string, ctx: ReportScrubContext): boolean {
  if (!value) return false;
  for (const username of ctx.osUsernames) {
    const boundaryUserRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegex(username)}(?![A-Za-z0-9])`,
      "i",
    );
    if (boundaryUserRegex.test(value)) return true;
  }
  return false;
}

function sanitizeSafeIdentifier(raw: unknown, fallback: string, ctx: ReportScrubContext): string {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const stripped = stripReportAnsiAndControlChars(raw, false).trim();
  if (
    !stripped ||
    stripped.includes("/") ||
    stripped.includes("\\") ||
    stripped.includes("@") ||
    /^file:/i.test(stripped) ||
    /^https?:/i.test(stripped) ||
    SECRET_CHECK_REGEX.test(stripped) ||
    HEX_CHECK_REGEX.test(stripped) ||
    UUID_CHECK_REGEX.test(stripped) ||
    redactPotentialSecrets(stripped) !== stripped ||
    containsHostOsUsername(stripped, ctx)
  ) {
    return fallback;
  }
  const scrubbed = scrubReportCore(stripped, ctx, false)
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

function sanitizeSafeLabel(
  raw: unknown,
  fallback: string,
  ctx: ReportScrubContext,
  maxLen = 96,
): string {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const scrubbed = scrubReportCore(raw, ctx, false).slice(0, maxLen).trim();
  return scrubbed || fallback;
}

function sanitizeSafeModelKey(raw: unknown, ctx: ReportScrubContext): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripReportAnsiAndControlChars(raw, false).trim();
  if (
    !cleaned ||
    cleaned.startsWith("/") ||
    cleaned.includes("..") ||
    cleaned.includes("@") ||
    cleaned.includes("\\") ||
    /^file:/i.test(cleaned) ||
    /^https?:/i.test(cleaned) ||
    /(?:\/private)?\/(?:Users|home|tmp|var)\//i.test(cleaned) ||
    SECRET_CHECK_REGEX.test(cleaned) ||
    HEX_CHECK_REGEX.test(cleaned) ||
    UUID_CHECK_REGEX.test(cleaned) ||
    redactPotentialSecrets(cleaned) !== cleaned ||
    containsHostOsUsername(cleaned, ctx)
  ) {
    return null;
  }
  if (!SAFE_MODEL_KEY_REGEX.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function sanitizeReportRepoSlug(raw: unknown, ctx: ReportScrubContext): string {
  const base = sanitizeSafeRepoName(raw);
  if (base === UNKNOWN_REPO_NAME || base === "~home") return base;
  if (
    SECRET_CHECK_REGEX.test(base) ||
    HEX_CHECK_REGEX.test(base) ||
    UUID_CHECK_REGEX.test(base) ||
    containsHostOsUsername(base, ctx)
  ) {
    return UNKNOWN_REPO_NAME;
  }
  return base;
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

function sanitizeHealthState(raw: unknown): AccountHealthState {
  if (typeof raw === "string" && VALID_HEALTH_STATES.has(raw as AccountHealthState)) {
    return raw as AccountHealthState;
  }
  return "healthy";
}

function sanitizeTaskClass(raw: unknown): TaskClass | null {
  if (typeof raw === "string" && VALID_TASK_CLASSES.has(raw as TaskClass)) {
    return raw as TaskClass;
  }
  return null;
}

function gradeFromResilienceScore(score: number): ResilienceGrade {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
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
 * Strictly validates the executive report horizon `days` parameter (`7..90`, integer only).
 * Returns `DEFAULT_REPORT_DAYS` (30) when `raw === undefined`.
 */
export function parseReportDays(raw: unknown): number {
  if (raw === undefined) return DEFAULT_REPORT_DAYS;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < MIN_REPORT_DAYS || raw > MAX_REPORT_DAYS) {
      throw new ReportValidationError(
        `Invalid report window 'days': expected an integer between ${MIN_REPORT_DAYS} and ${MAX_REPORT_DAYS}.`,
      );
    }
    return raw;
  }
  if (typeof raw === "string") {
    if (raw.length > 16 || hasControlChar(raw)) {
      throw new ReportValidationError(
        `Invalid report window 'days': expected an integer between ${MIN_REPORT_DAYS} and ${MAX_REPORT_DAYS}.`,
      );
    }
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ReportValidationError(
        `Invalid report window 'days': expected an integer between ${MIN_REPORT_DAYS} and ${MAX_REPORT_DAYS}.`,
      );
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(parsed) || parsed < MIN_REPORT_DAYS || parsed > MAX_REPORT_DAYS) {
      throw new ReportValidationError(
        `Invalid report window 'days': expected an integer between ${MIN_REPORT_DAYS} and ${MAX_REPORT_DAYS}.`,
      );
    }
    return parsed;
  }
  throw new ReportValidationError(
    `Invalid report window 'days': expected an integer between ${MIN_REPORT_DAYS} and ${MAX_REPORT_DAYS}.`,
  );
}

/**
 * Strictly validates the executive report format (`"json"`, `"markdown"`, or `"md"` -> `"markdown"`).
 * Rejects control characters, injection payloads, non-strings, and unknown values.
 * Returns `"json"` when `raw === undefined`.
 */
export function parseReportFormat(raw: unknown): ReportFormat {
  if (raw === undefined) return "json";
  if (typeof raw !== "string" || raw.length > 32 || hasControlChar(raw)) {
    throw new ReportValidationError(
      "Invalid report format: expected 'json' or 'markdown' (or 'md').",
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "json") return "json";
  if (normalized === "markdown" || normalized === "md") return "markdown";
  throw new ReportValidationError(
    "Invalid report format: expected 'json' or 'markdown' (or 'md').",
  );
}

/**
 * Validates whether a recommendation CLI command hint belongs to the strict closed set.
 */
export function isAllowedReportCommandHint(raw: unknown): raw is string {
  if (typeof raw !== "string" || hasControlChar(raw)) return false;
  return ALLOWED_REPORT_COMMAND_HINTS.has(raw.trim());
}

function sanitizeCommandHint(raw: unknown, fallback = DEFAULT_REPORT_COMMAND_HINT): string {
  if (typeof raw === "string" && !hasControlChar(raw)) {
    const trimmed = raw.trim();
    if (ALLOWED_REPORT_COMMAND_HINTS.has(trimmed)) {
      return trimmed;
    }
  }
  return ALLOWED_REPORT_COMMAND_HINTS.has(fallback) ? fallback : DEFAULT_REPORT_COMMAND_HINT;
}

function buildSubscriptionsSection(
  forecast: ForecastReport | undefined,
  ctx: ReportScrubContext,
): ExecutiveReportSubscriptionsSection {
  if (!forecast) {
    return {
      available: false,
      observedDays: 0,
      historySampleCount: 0,
      totals: {
        billingUnitCount: 0,
        paidSubscriptionCount: 0,
        monthlySubscriptionCostUsd: 0,
        observedApiValue7dUsd: 0,
        observedApiValue30dUsd: 0,
        observedApiValueHorizonUsd: 0,
        projectedMonthlyApiValueUsd: 0,
        projectedHorizonApiValueUsd: 0,
        blendedRoiMultiple7d: null,
        blendedRoiMultiple30d: null,
        netMonthlyValueUsd: 0,
        projectedRolloverWasteUsd: 0,
        avgRemainingPercent: null,
      },
      tierStatusCounts: emptyTierStatusCounts(),
      units: [],
    };
  }

  const tierStatusCounts = emptyTierStatusCounts();
  for (const status of VALID_TIER_STATUSES) {
    tierStatusCounts[status] = nonNegInt(forecast.totals?.tierStatusCounts?.[status]);
  }

  const units: ExecutiveReportSubscriptionUnit[] = (forecast.billingUnits ?? []).map((u) => {
    const provider = sanitizeProvider(u.provider);
    const billingUnitKey = sanitizeSafeIdentifier(u.billingUnitKey, `${provider}-unit`, ctx);
    const planName = u.planName
      ? sanitizeSafeLabel(u.planName, "", ctx, 64) || undefined
      : undefined;
    const rawGroup = normalizePlanGroup(u.planGroup);
    const planGroup =
      rawGroup && sanitizeSafeIdentifier(rawGroup, "", ctx) === rawGroup ? rawGroup : undefined;
    return {
      billingUnitKey,
      label: sanitizeSafeLabel(u.label, billingUnitKey, ctx, 96),
      provider,
      ...(planName ? { planName } : {}),
      ...(planGroup ? { planGroup } : {}),
      billingKind: sanitizeBillingKind(u.billingKind, provider),
      health: sanitizeHealthState(u.health),
      monthlyCostUsd: round2(nonNegFloat(u.monthlyCostUsd)),
      costSource: VALID_COST_SOURCES.has(u.costSource) ? u.costSource : "inferred",
      observedApiValueHorizonUsd: round2(nonNegFloat(u.observedApiValueHorizonUsd)),
      projectedMonthlyApiValueUsd: round2(nonNegFloat(u.projectedMonthlyApiValueUsd)),
      projectedHorizonApiValueUsd: round2(nonNegFloat(u.projectedHorizonApiValueUsd)),
      roiMultiple7d: optNonNeg2(u.roiMultiple7d),
      roiMultiple30d: optNonNeg2(u.roiMultiple30d),
      netMonthlyValueUsd: round2(finiteFloat(u.netMonthlyValueUsd)),
      burnTrend: VALID_BURN_TRENDS.has(u.burnTrend) ? u.burnTrend : "idle",
      remainingPercent: optClampedPct(u.remainingPercent),
      projectedRolloverWastePct: optClampedPct(u.projectedRolloverWastePct),
      projectedRolloverWasteUsd: round2(nonNegFloat(u.projectedRolloverWasteUsd)),
      tierStatus: VALID_TIER_STATUSES.has(u.tierStatus) ? u.tierStatus : "insufficient_data",
      accountCount: Math.max(1, Array.isArray(u.accountIds) ? u.accountIds.length : 1),
      poolCount: Array.isArray(u.poolIds) ? u.poolIds.length : 0,
    };
  });

  const totals = forecast.totals ?? ({} as ForecastReport["totals"]);
  const hasUnits = units.length > 0;
  return {
    available: hasUnits || nonNegInt(forecast.historySampleCount) > 0,
    observedDays: nonNegInt(forecast.observedDays),
    historySampleCount: nonNegInt(forecast.historySampleCount),
    totals: {
      billingUnitCount: nonNegInt(totals.billingUnitCount || units.length),
      paidSubscriptionCount: nonNegInt(totals.paidSubscriptionCount),
      monthlySubscriptionCostUsd: round2(nonNegFloat(totals.monthlySubscriptionCostUsd)),
      observedApiValue7dUsd: round2(nonNegFloat(totals.observedApiValue7dUsd)),
      observedApiValue30dUsd: round2(nonNegFloat(totals.observedApiValue30dUsd)),
      observedApiValueHorizonUsd: round2(nonNegFloat(totals.observedApiValueHorizonUsd)),
      projectedMonthlyApiValueUsd: round2(nonNegFloat(totals.projectedMonthlyApiValueUsd)),
      projectedHorizonApiValueUsd: round2(nonNegFloat(totals.projectedHorizonApiValueUsd)),
      blendedRoiMultiple7d: optNonNeg2(totals.blendedRoiMultiple7d),
      blendedRoiMultiple30d: optNonNeg2(totals.blendedRoiMultiple30d),
      netMonthlyValueUsd: round2(finiteFloat(totals.netMonthlyValueUsd)),
      projectedRolloverWasteUsd: round2(nonNegFloat(totals.projectedRolloverWasteUsd)),
      avgRemainingPercent: optClampedPct(totals.avgRemainingPercent),
    },
    tierStatusCounts,
    units,
  };
}

function buildSanitizedRepoSpendRows(
  rawRows: readonly RepoUsageBreakdown[] | undefined,
  homeDir: string,
  ctx: ReportScrubContext,
): ExecutiveReportRepoSpendRow[] {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return [];
  const merged = mergeRepoUsageBreakdowns(rawRows, { homeDir });
  const byRepo = new Map<
    string,
    {
      repo: string;
      turns: number;
      sessions: number;
      activeSessions: number;
      stalledSessions: number;
      inputTokens: number;
      totalTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      estimatedCostUsd: number;
      providers: Set<ProviderKind>;
      models: Set<string>;
    }
  >();

  for (const row of merged) {
    const safeRepo = sanitizeReportRepoSlug(row.repo, ctx);
    let acc = byRepo.get(safeRepo);
    if (!acc) {
      acc = {
        repo: safeRepo,
        turns: 0,
        sessions: 0,
        activeSessions: 0,
        stalledSessions: 0,
        inputTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        estimatedCostUsd: 0,
        providers: new Set<ProviderKind>(),
        models: new Set<string>(),
      };
      byRepo.set(safeRepo, acc);
    }
    acc.turns += nonNegInt(row.turns);
    acc.sessions += nonNegInt(row.sessions);
    acc.activeSessions += nonNegInt(row.activeSessions);
    acc.stalledSessions += nonNegInt(row.stalledSessions);
    acc.inputTokens += nonNegInt(row.inputTokens);
    acc.totalTokens += nonNegInt(row.totalTokens);
    acc.cacheReadTokens += nonNegInt(row.cacheReadTokens);
    acc.cacheCreationTokens += nonNegInt(row.cacheCreationTokens);
    acc.estimatedCostUsd += nonNegFloat(row.estimatedCostUsd);
    for (const p of Array.isArray(row.providers) ? row.providers : []) {
      const safeProv = sanitizeOptionalProvider(p);
      if (safeProv) acc.providers.add(safeProv);
    }
    for (const m of Array.isArray(row.topModels) ? row.topModels : []) {
      const safeModel = sanitizeSafeModelKey(m, ctx);
      if (safeModel) acc.models.add(safeModel);
    }
  }

  const rows: ExecutiveReportRepoSpendRow[] = [];
  for (const acc of byRepo.values()) {
    const promptInput = acc.inputTokens + acc.cacheReadTokens + acc.cacheCreationTokens;
    const cacheHitPct =
      promptInput > 0 ? round1(clampPct((acc.cacheReadTokens / promptInput) * 100)) : null;
    rows.push({
      repo: acc.repo,
      turns: acc.turns,
      sessions: acc.sessions,
      activeSessions: acc.activeSessions,
      stalledSessions: acc.stalledSessions,
      totalTokens: acc.totalTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheCreationTokens: acc.cacheCreationTokens,
      cacheHitPct,
      estimatedCostUsd: round2(acc.estimatedCostUsd),
      providers: [...acc.providers].sort(),
      topModels: [...acc.models].slice(0, 4),
    });
  }

  rows.sort(
    (a, b) =>
      b.estimatedCostUsd - a.estimatedCostUsd ||
      b.totalTokens - a.totalTokens ||
      b.turns - a.turns ||
      a.repo.localeCompare(b.repo),
  );
  return rows.slice(0, MAX_REPO_SPEND_ROWS);
}

function buildSpendAndHistorySection(
  history: TelemetryHistoryReport | undefined,
  repoRows: ExecutiveReportRepoSpendRow[],
  days: number,
): ExecutiveReportSpendAndHistorySection {
  const totalRepoSpendUsd = round2(repoRows.reduce((sum, r) => sum + r.estimatedCostUsd, 0));
  const totalRepoTokens = repoRows.reduce((sum, r) => sum + r.totalTokens, 0);

  if (!history) {
    return {
      available: repoRows.length > 0,
      days,
      sampleCount: 0,
      observedHours: 0,
      oldestTimestamp: null,
      newestTimestamp: null,
      roi: {
        estimatedApiValueUsd: 0,
        projectedMonthlyApiValueUsd: 0,
        monthlySubscriptionCostUsd: 0,
        proratedSubscriptionCostUsd: 0,
        roiMultiple: null,
        netValueSavedUsd: 0,
        ledgerAvoidedPaygUsdDelta: 0,
        ledgerRescuedSpilloverUsdDelta: 0,
        avgWeeklyUtilizationPercent: null,
      },
      resetWaste: {
        detectedResets: 0,
        realizedWasteUsd: 0,
        projectedWasteUsd: 0,
        totalEstimatedWasteUsd: 0,
        avgPreResetRemainingPercent: null,
      },
      peakBurnHours: [],
      totalRepoSpendUsd,
      totalRepoTokens,
      repoSpend: repoRows,
    };
  }

  const peakBurnHours: ExecutiveReportPeakBurnHour[] = (
    Array.isArray(history.peakBurnHours) ? history.peakBurnHours : []
  )
    .filter((entry) => entry && typeof entry === "object")
    .slice(0, MAX_PEAK_BURN_HOURS)
    .map((entry) => {
      const hourUtc = Math.max(0, Math.min(23, nonNegInt(entry.hourUtc)));
      return {
        hourUtc,
        labelUtc: `${String(hourUtc).padStart(2, "0")}:00 UTC`,
        avgBurnUsdPerHour: round2(nonNegFloat(entry.avgBurnUsdPerHour)),
        avgTurnsPerHour: round1(nonNegFloat(entry.avgTurnsPerHour)),
      };
    });

  const sampleCount = nonNegInt(history.sampleCount);
  return {
    available: sampleCount > 0 || repoRows.length > 0,
    days,
    sampleCount,
    observedHours: round1(nonNegFloat(history.observedHours)),
    oldestTimestamp: toIsoOrNull(history.oldestTimestamp),
    newestTimestamp: toIsoOrNull(history.newestTimestamp),
    roi: {
      estimatedApiValueUsd: round2(nonNegFloat(history.roi?.estimatedApiValueUsd)),
      projectedMonthlyApiValueUsd: round2(nonNegFloat(history.roi?.projectedMonthlyApiValueUsd)),
      monthlySubscriptionCostUsd: round2(nonNegFloat(history.roi?.monthlySubscriptionCostUsd)),
      proratedSubscriptionCostUsd: round2(nonNegFloat(history.roi?.proratedSubscriptionCostUsd)),
      roiMultiple: optNonNeg2(history.roi?.roiMultiple),
      netValueSavedUsd: round2(finiteFloat(history.roi?.netValueSavedUsd)),
      ledgerAvoidedPaygUsdDelta: round2(nonNegFloat(history.roi?.ledgerAvoidedPaygUsdDelta)),
      ledgerRescuedSpilloverUsdDelta: round2(
        nonNegFloat(history.roi?.ledgerRescuedSpilloverUsdDelta),
      ),
      avgWeeklyUtilizationPercent: optClampedPct(history.roi?.avgWeeklyUtilizationPercent),
    },
    resetWaste: {
      detectedResets: nonNegInt(history.resetWaste?.detectedResets),
      realizedWasteUsd: round2(nonNegFloat(history.resetWaste?.realizedWasteUsd)),
      projectedWasteUsd: round2(nonNegFloat(history.resetWaste?.projectedWasteUsd)),
      totalEstimatedWasteUsd: round2(nonNegFloat(history.resetWaste?.totalEstimatedWasteUsd)),
      avgPreResetRemainingPercent: optClampedPct(history.resetWaste?.avgPreResetRemainingPercent),
    },
    peakBurnHours,
    totalRepoSpendUsd,
    totalRepoTokens,
    repoSpend: repoRows,
  };
}

function buildCacheEfficiencySection(
  efficiency: EfficiencyReport | undefined,
  homeDir: string,
  ctx: ReportScrubContext,
): ExecutiveReportCacheEfficiencySection {
  if (!efficiency) {
    return {
      available: false,
      hours: 24,
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalPromptInputTokens: 0,
      cacheHitPct: null,
      grossCacheSavingsUsd: 0,
      cacheCreationOverheadUsd: 0,
      netCacheSavingsUsd: 0,
      estimatedUncachedWasteUsd: 0,
      ledgerRoutedTokens: 0,
      ledgerAvoidedPaygUsd: 0,
      stickyRouting: {
        trackedSessions: 0,
        evaluatedRequests: 0,
        stickyHits: 0,
        stickySwitches: 0,
        hitRatePct: null,
        source: "none",
      },
      topTools: [],
      topModels: [],
      hotspotCount: 0,
      advisoryCount: 0,
    };
  }

  const safe = projectSafeEfficiencyReport(efficiency, homeDir);
  const projectRow = (
    row: EfficiencyReport["byTool"][number],
    kind: "tool" | "model",
  ): ExecutiveReportEfficiencyRow => {
    const safeKey =
      kind === "tool"
        ? sanitizeSafeLabel(row.key, "other", ctx, 40).toLowerCase()
        : (sanitizeSafeModelKey(row.key, ctx) ?? "unknown-model");
    const provider = sanitizeOptionalProvider(row.provider);
    return {
      key: safeKey,
      ...(provider ? { provider } : {}),
      turns: nonNegInt(row.turns),
      totalPromptInputTokens: nonNegInt(row.totalPromptInputTokens),
      cacheReadTokens: nonNegInt(row.cacheReadTokens),
      cacheCreationTokens: nonNegInt(row.cacheCreationTokens),
      cacheHitPct: optClampedPct(row.cacheHitPct),
      grossCacheSavingsUsd: round2(nonNegFloat(row.grossCacheSavingsUsd)),
      cacheCreationOverheadUsd: round2(nonNegFloat(row.cacheCreationOverheadUsd)),
      netCacheSavingsUsd: round2(finiteFloat(row.netCacheSavingsUsd)),
      estimatedUncachedWasteUsd: round2(nonNegFloat(row.estimatedUncachedWasteUsd)),
    };
  };

  const hasSignal =
    safe.totals.turns > 0 ||
    safe.totals.totalPromptInputTokens > 0 ||
    safe.stickyRouting.evaluatedRequests > 0 ||
    safe.totals.ledgerRoutedTokens > 0;

  return {
    available: hasSignal,
    hours: nonNegInt(safe.hours) || 24,
    turns: nonNegInt(safe.totals.turns),
    inputTokens: nonNegInt(safe.totals.inputTokens),
    outputTokens: nonNegInt(safe.totals.outputTokens),
    cacheReadTokens: nonNegInt(safe.totals.cacheReadTokens),
    cacheCreationTokens: nonNegInt(safe.totals.cacheCreationTokens),
    totalPromptInputTokens: nonNegInt(safe.totals.totalPromptInputTokens),
    cacheHitPct: optClampedPct(safe.totals.cacheHitPct),
    grossCacheSavingsUsd: round2(nonNegFloat(safe.totals.grossCacheSavingsUsd)),
    cacheCreationOverheadUsd: round2(nonNegFloat(safe.totals.cacheCreationOverheadUsd)),
    netCacheSavingsUsd: round2(finiteFloat(safe.totals.netCacheSavingsUsd)),
    estimatedUncachedWasteUsd: round2(nonNegFloat(safe.totals.estimatedUncachedWasteUsd)),
    ledgerRoutedTokens: nonNegInt(safe.totals.ledgerRoutedTokens),
    ledgerAvoidedPaygUsd: round2(nonNegFloat(safe.totals.ledgerAvoidedPaygUsd)),
    stickyRouting: {
      trackedSessions: nonNegInt(safe.stickyRouting.trackedSessions),
      evaluatedRequests: nonNegInt(safe.stickyRouting.evaluatedRequests),
      stickyHits: nonNegInt(safe.stickyRouting.stickyHits),
      stickySwitches: nonNegInt(safe.stickyRouting.stickySwitches),
      hitRatePct: optClampedPct(safe.stickyRouting.hitRatePct),
      source:
        safe.stickyRouting.source === "gateway_live" || safe.stickyRouting.source === "audit_tail"
          ? safe.stickyRouting.source
          : "none",
    },
    topTools: safe.byTool.slice(0, MAX_EFFICIENCY_ROWS).map((r) => projectRow(r, "tool")),
    topModels: safe.byModel.slice(0, MAX_EFFICIENCY_ROWS).map((r) => projectRow(r, "model")),
    hotspotCount: safe.hotspots.length,
    advisoryCount: safe.advisories.length,
  };
}

function buildCalibrationSection(
  calibration: CalibrationReport | undefined,
  days: number,
  ctx: ReportScrubContext,
): ExecutiveReportCalibrationSection {
  if (!calibration) {
    return {
      available: false,
      windowDays: days,
      minSamples: 3,
      totalPairs: 0,
      eligiblePairs: 0,
      proposedUpdates: 0,
      appliedOverridesCount: 0,
      arenaRunsScanned: 0,
      swarmRunsScanned: 0,
      ledgerEntriesScanned: 0,
      largestPositiveDelta: null,
      largestNegativeDelta: null,
      topEntries: [],
    };
  }

  const safe = projectSafeCalibrationReport(calibration);
  const sanitizeDelta = (
    raw: CalibrationReport["summary"]["largestPositiveDelta"],
  ): ExecutiveReportCalibrationDelta | null => {
    if (!raw || typeof raw !== "object") return null;
    const modelId = sanitizeSafeModelKey(raw.modelId, ctx);
    const taskClass = sanitizeTaskClass(raw.taskClass);
    if (!modelId || !taskClass) return null;
    return {
      modelId,
      taskClass,
      qualityDelta: round4(finiteFloat(raw.qualityDelta)),
    };
  };

  const topEntries: ExecutiveReportCalibrationEntry[] = [];
  for (const e of safe.entries.slice(0, MAX_CALIBRATION_ENTRIES)) {
    const modelId = sanitizeSafeModelKey(e.modelId, ctx);
    const taskClass = sanitizeTaskClass(e.taskClass);
    if (!modelId || !taskClass) continue;
    topEntries.push({
      modelId,
      taskClass,
      totalSamples: nonNegInt(e.totalSamples),
      empiricalSuccessRate: round4(Math.max(0, Math.min(1, finiteFloat(e.empiricalSuccessRate)))),
      arenaWinRate: optUnitRate(e.arenaWinRate),
      failureRate: round4(Math.max(0, Math.min(1, finiteFloat(e.failureRate)))),
      p50LatencyMs: optNonNegInt(e.p50LatencyMs),
      p95LatencyMs: optNonNegInt(e.p95LatencyMs),
      priorScore: round4(Math.max(0, Math.min(1, finiteFloat(e.priorScore)))),
      calibratedScore: round4(Math.max(0, Math.min(1, finiteFloat(e.calibratedScore)))),
      qualityDelta: round4(finiteFloat(e.qualityDelta)),
      eligible: e.eligible === true,
      alreadyApplied: e.alreadyApplied === true,
    });
  }

  const totalPairs = nonNegInt(safe.summary.totalPairs);
  const hasSignal =
    totalPairs > 0 ||
    nonNegInt(safe.summary.arenaRunsScanned) > 0 ||
    nonNegInt(safe.summary.swarmRunsScanned) > 0 ||
    nonNegInt(safe.summary.ledgerEntriesScanned) > 0 ||
    nonNegInt(safe.summary.appliedOverridesCount) > 0;

  return {
    available: hasSignal,
    windowDays: nonNegInt(safe.windowDays) || days,
    minSamples: nonNegInt(safe.minSamples) || 3,
    totalPairs,
    eligiblePairs: nonNegInt(safe.summary.eligiblePairs),
    proposedUpdates: nonNegInt(safe.summary.proposedUpdates),
    appliedOverridesCount: nonNegInt(safe.summary.appliedOverridesCount),
    arenaRunsScanned: nonNegInt(safe.summary.arenaRunsScanned),
    swarmRunsScanned: nonNegInt(safe.summary.swarmRunsScanned),
    ledgerEntriesScanned: nonNegInt(safe.summary.ledgerEntriesScanned),
    largestPositiveDelta: sanitizeDelta(safe.summary.largestPositiveDelta),
    largestNegativeDelta: sanitizeDelta(safe.summary.largestNegativeDelta),
    topEntries,
  };
}

function buildAuthHealthSection(
  authHealth: AuthHealthSupervisorReport | undefined,
  homeDir: string,
  ctx: ReportScrubContext,
): ExecutiveReportAuthHealthSection {
  if (!authHealth) {
    return {
      available: false,
      summary: {
        total: 0,
        healthy: 0,
        expiringSoon: 0,
        authExpired: 0,
        degraded: 0,
        noModels: 0,
        offline: 0,
        actionRequiredCount: 0,
      },
      entries: [],
      advisories: [],
    };
  }

  const safe = projectSafeAuthHealthReport(authHealth, homeDir);
  const entries: ExecutiveReportAuthEntry[] = safe.entries.slice(0, MAX_AUTH_ENTRIES).map((e) => {
    const provider = sanitizeProvider(e.provider);
    const accountId = sanitizeSafeIdentifier(e.accountId, `${provider}-account`, ctx);
    const tokenExpiresAt = toIsoOrNull(e.tokenExpiresAt) ?? undefined;
    return {
      accountId,
      label: sanitizeSafeLabel(e.label, accountId, ctx, 96),
      provider,
      billingKind: sanitizeBillingKind(e.billingKind, provider),
      status: VALID_AUTH_STATUSES.has(e.status) ? e.status : "degraded",
      effectiveHealth: sanitizeHealthState(e.effectiveHealth),
      authenticated: e.authenticated === true,
      modelCount: nonNegInt(e.modelCount),
      reliabilityScore: round2(Math.max(0, Math.min(1, finiteFloat(e.reliabilityScore)))),
      consecutiveFailures: nonNegInt(e.consecutiveFailures),
      needsProactiveRefresh: e.needsProactiveRefresh === true,
      ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
      summary: sanitizeSafeLabel(e.summary, "Status recorded", ctx, 180),
    };
  });

  const advisories = safe.advisories
    .slice(0, MAX_AUTH_ADVISORIES)
    .map((a) => scrubReportCore(a, ctx, false).slice(0, 200))
    .filter((a) => a.length > 0);

  const total = nonNegInt(safe.summary.total);
  return {
    available: total > 0 || entries.length > 0,
    summary: {
      total,
      healthy: nonNegInt(safe.summary.healthy),
      expiringSoon: nonNegInt(safe.summary.expiring_soon),
      authExpired: nonNegInt(safe.summary.auth_expired),
      degraded: nonNegInt(safe.summary.degraded),
      noModels: nonNegInt(safe.summary.no_models),
      offline: nonNegInt(safe.summary.offline),
      actionRequiredCount: nonNegInt(safe.summary.actionRequiredCount),
    },
    entries,
    advisories,
  };
}

function buildOperationsReadinessSection(input: {
  guardrailsConfig?: GuardrailsConfig;
  guardrailsEvaluation?: GuardrailEvaluationResult;
  schedules?: readonly ScheduledTaskRecord[];
  alertsSummary?: AlertsSummary;
  activeAlerts?: readonly QuotaAlertRecord[];
  notificationsSummary?: NotificationsSummary;
  homeDir: string;
}): ExecutiveReportOperationsReadinessSection {
  // 1. Guardrails (summary counts & policy flags ONLY — never raw maps/keys)
  const gCfg = input.guardrailsConfig;
  const gEval = input.guardrailsEvaluation;
  const guardrailsConfigured = Boolean(gCfg || gEval);
  const gEnabled = gEval ? gEval.enabled === true : gCfg?.enabled === true;
  const rawPolicy = gEval?.policy ?? gCfg?.onBudgetExceeded;
  const onBudgetExceeded: GuardrailBreachPolicy = VALID_GUARDRAIL_POLICIES.has(
    rawPolicy as GuardrailBreachPolicy,
  )
    ? (rawPolicy as GuardrailBreachPolicy)
    : "warn";
  const providerFloorCount =
    gCfg?.providerReserveFloors && typeof gCfg.providerReserveFloors === "object"
      ? Object.keys(gCfg.providerReserveFloors).length
      : 0;
  const poolFloorCount =
    gCfg?.poolReserveFloors && typeof gCfg.poolReserveFloors === "object"
      ? Object.keys(gCfg.poolReserveFloors).length
      : 0;
  const hasDefaultReserveFloor =
    typeof gCfg?.defaultReserveFloorPct === "number" &&
    Number.isFinite(gCfg.defaultReserveFloorPct) &&
    gCfg.defaultReserveFloorPct > 0;
  const hasDailyCaps =
    (typeof gCfg?.softDailyUsd === "number" && Number.isFinite(gCfg.softDailyUsd)) ||
    (typeof gCfg?.hardDailyUsd === "number" && Number.isFinite(gCfg.hardDailyUsd));
  const hasMonthlyCaps =
    (typeof gCfg?.softMonthlyUsd === "number" && Number.isFinite(gCfg.softMonthlyUsd)) ||
    (typeof gCfg?.hardMonthlyUsd === "number" && Number.isFinite(gCfg.hardMonthlyUsd));
  const rawAction = gEval?.action;
  const guardrailAction: GuardrailEvaluationResult["action"] = VALID_GUARDRAIL_ACTIONS.has(
    rawAction as GuardrailEvaluationResult["action"],
  )
    ? (rawAction as GuardrailEvaluationResult["action"])
    : "allow";

  // 2. Scheduler (aggregate counts ONLY — never raw goals or descriptions)
  const rawSchedules = Array.isArray(input.schedules) ? input.schedules : [];
  let enabledCount = 0;
  let disabledCount = 0;
  let liveRecipeCount = 0;
  let totalRunsExecuted = 0;
  let okCount = 0;
  let skippedCount = 0;
  let errorCount = 0;
  let earliestNextMs: number | null = null;

  for (const item of rawSchedules) {
    if (!item || typeof item !== "object") continue;
    const safe = projectSafeScheduleRecord(item, input.homeDir);
    if (safe.enabled) {
      enabledCount += 1;
      const nextMs = parseTimestampMs(safe.nextRunAt);
      if (nextMs !== null && (earliestNextMs === null || nextMs < earliestNextMs)) {
        earliestNextMs = nextMs;
      }
    } else {
      disabledCount += 1;
    }
    if (safe.kind === "recipe_live") liveRecipeCount += 1;
    totalRunsExecuted += nonNegInt(safe.runCount);
    if (safe.lastStatus === "ok") okCount += 1;
    else if (safe.lastStatus === "skipped_headroom" || safe.lastStatus === "skipped_guardrail") {
      skippedCount += 1;
    } else if (safe.lastStatus === "error") {
      errorCount += 1;
    }
  }
  const totalSchedules = enabledCount + disabledCount;

  // 3. Alerts (summary counts ONLY)
  let alertsAvailable = false;
  let totalActive = 0;
  let unacknowledged = 0;
  let critical = 0;
  let warning = 0;
  let info = 0;
  let acknowledged = 0;
  let resolvedHistory = 0;

  if (input.alertsSummary && typeof input.alertsSummary === "object") {
    alertsAvailable = true;
    totalActive = nonNegInt(input.alertsSummary.totalActive);
    unacknowledged = nonNegInt(input.alertsSummary.unacknowledged);
    critical = nonNegInt(input.alertsSummary.critical);
    warning = nonNegInt(input.alertsSummary.warning);
    info = nonNegInt(input.alertsSummary.info);
    acknowledged = nonNegInt(input.alertsSummary.acknowledged);
    resolvedHistory = nonNegInt(input.alertsSummary.resolvedHistory);
  } else if (Array.isArray(input.activeAlerts)) {
    alertsAvailable = true;
    for (const alert of input.activeAlerts) {
      if (!alert || typeof alert !== "object") continue;
      if (alert.status === "resolved") {
        resolvedHistory += 1;
        continue;
      }
      totalActive += 1;
      if (alert.status === "acknowledged") acknowledged += 1;
      else unacknowledged += 1;
      if (alert.severity === "critical") critical += 1;
      else if (alert.severity === "warning") warning += 1;
      else info += 1;
    }
  }

  // 4. Notifications (summary counts ONLY — NEVER raw rules, hosts, or webhook URLs!)
  const nSum = input.notificationsSummary;
  const notificationsAvailable = Boolean(nSum && typeof nSum === "object");

  return {
    guardrails: {
      configured: guardrailsConfigured,
      enabled: gEnabled,
      onBudgetExceeded,
      hasDefaultReserveFloor,
      providerFloorCount,
      poolFloorCount,
      hasDailyCaps,
      hasMonthlyCaps,
      currentDailySpendUsd: round2(nonNegFloat(gEval?.currentSpend?.dailyUsd)),
      currentMonthlySpendUsd: round2(nonNegFloat(gEval?.currentSpend?.monthlyUsd)),
      activeBreachCount: Array.isArray(gEval?.breaches) ? gEval.breaches.length : 0,
      hardBudgetExceeded: gEval?.hardBudgetExceeded === true,
      protectedPoolCount: Array.isArray(gEval?.protectedPools) ? gEval.protectedPools.length : 0,
      action: guardrailAction,
    },
    scheduler: {
      configured: totalSchedules > 0,
      totalCount: totalSchedules,
      enabledCount,
      disabledCount,
      liveRecipeCount,
      totalRunsExecuted,
      okCount,
      skippedCount,
      errorCount,
      nextScheduledRunAt: earliestNextMs !== null ? new Date(earliestNextMs).toISOString() : null,
    },
    alerts: {
      available: alertsAvailable,
      totalActive,
      unacknowledged,
      critical,
      warning,
      info,
      acknowledged,
      resolvedHistory,
    },
    notifications: {
      available: notificationsAvailable,
      enabled: nSum?.enabled === true,
      ruleCount: nonNegInt(nSum?.ruleCount),
      enabledRuleCount: nonNegInt(nSum?.enabledRuleCount),
      sent24h: nonNegInt(nSum?.sent24h),
      suppressed24h: nonNegInt(nSum?.suppressed24h),
      failed24h: nonNegInt(nSum?.failed24h),
      legacyEnvActive: nSum?.legacyEnvActive === true,
    },
  };
}

function buildResilienceSection(
  drill: ExecutiveReportDrillSummary | undefined,
  ctx: ReportScrubContext,
): ExecutiveReportResilienceSection {
  if (!drill || typeof drill !== "object" || typeof drill.resilienceScore !== "number") {
    return {
      available: false,
      capturedAt: null,
      resilienceScore: null,
      grade: null,
      scenarioCount: 0,
      passedScenarioCount: 0,
      failedScenarioCount: 0,
      survivalRatePct: null,
      faultDomainCount: 0,
      providerCount: 0,
      spofCount: 0,
      spofs: [],
      coveredTaskClasses: 0,
      totalTaskClasses: 0,
      alertCoverageOk: null,
      alertCoveragePct: null,
      scoreBreakdown: null,
      topFindings: [],
    };
  }

  const resilienceScore = round1(clampScore(drill.resilienceScore));
  const grade: ResilienceGrade = VALID_RESILIENCE_GRADES.has(drill.grade)
    ? drill.grade
    : gradeFromResilienceScore(resilienceScore);
  const scenarioCount = nonNegInt(drill.scenarioCount);
  const passedScenarioCount = Math.min(
    scenarioCount > 0 ? scenarioCount : Number.MAX_SAFE_INTEGER,
    nonNegInt(drill.passedScenarioCount),
  );
  const failedScenarioCount =
    drill.failedScenarioCount !== undefined
      ? nonNegInt(drill.failedScenarioCount)
      : Math.max(0, scenarioCount - passedScenarioCount);
  const survivalRatePct =
    drill.survivalRatePct !== undefined
      ? optClampedPct(drill.survivalRatePct)
      : scenarioCount > 0
        ? round1(clampPct((passedScenarioCount / scenarioCount) * 100))
        : null;

  const spofs = (Array.isArray(drill.spofs) ? drill.spofs : [])
    .filter((s): s is string => typeof s === "string")
    .slice(0, MAX_DRILL_SPOFS)
    .map((s) => scrubReportCore(s, ctx, false).slice(0, 180))
    .filter((s) => s.length > 0);

  const spofCount = Math.max(nonNegInt(drill.spofCount), spofs.length);

  const topFindings = (Array.isArray(drill.topFindings) ? drill.topFindings : [])
    .filter((f): f is string => typeof f === "string")
    .slice(0, MAX_DRILL_FINDINGS)
    .map((f) => scrubReportCore(f, ctx, false).slice(0, 200))
    .filter((f) => f.length > 0);

  const scoreBreakdown =
    drill.scoreBreakdown && typeof drill.scoreBreakdown === "object"
      ? {
          survival: round1(Math.max(0, Math.min(50, nonNegFloat(drill.scoreBreakdown.survival)))),
          redundancy: round1(
            Math.max(0, Math.min(20, nonNegFloat(drill.scoreBreakdown.redundancy))),
          ),
          spofFreedom: round1(
            Math.max(0, Math.min(15, nonNegFloat(drill.scoreBreakdown.spofFreedom))),
          ),
          readiness: round1(Math.max(0, Math.min(15, nonNegFloat(drill.scoreBreakdown.readiness)))),
        }
      : null;

  return {
    available: true,
    capturedAt: toIsoOrNull(drill.capturedAt),
    resilienceScore,
    grade,
    scenarioCount,
    passedScenarioCount,
    failedScenarioCount,
    survivalRatePct,
    faultDomainCount: nonNegInt(drill.faultDomainCount),
    providerCount: nonNegInt(drill.providerCount),
    spofCount,
    spofs,
    coveredTaskClasses: nonNegInt(drill.coveredTaskClasses),
    totalTaskClasses: nonNegInt(drill.totalTaskClasses),
    alertCoverageOk: typeof drill.alertCoverageOk === "boolean" ? drill.alertCoverageOk : null,
    alertCoveragePct: optClampedPct(drill.alertCoveragePct),
    scoreBreakdown,
    topFindings,
  };
}

function buildRecommendations(params: {
  subscriptions: ExecutiveReportSubscriptionsSection;
  forecast?: ForecastReport;
  cacheEfficiency: ExecutiveReportCacheEfficiencySection;
  calibration: ExecutiveReportCalibrationSection;
  authHealth: ExecutiveReportAuthHealthSection;
  operationsReadiness: ExecutiveReportOperationsReadinessSection;
  resilience: ExecutiveReportResilienceSection;
  ctx: ReportScrubContext;
}): ExecutiveReportRecommendation[] {
  const drafts: Array<Omit<ExecutiveReportRecommendation, "priority">> = [];
  const seenIds = new Set<string>();
  const pushDraft = (draft: Omit<ExecutiveReportRecommendation, "priority">): void => {
    if (seenIds.has(draft.id)) return;
    seenIds.add(draft.id);
    drafts.push({
      ...draft,
      title: scrubReportCore(draft.title, params.ctx, false).slice(0, 120),
      message: scrubReportCore(draft.message, params.ctx, false).slice(0, 280),
      commandHint: sanitizeCommandHint(draft.commandHint),
    });
  };

  const {
    authHealth,
    operationsReadiness,
    resilience,
    subscriptions,
    cacheEfficiency,
    calibration,
  } = params;

  // 1. Auth Health recommendations
  if (authHealth.summary.authExpired > 0) {
    pushDraft({
      id: "auth_expired_accounts",
      severity: "critical",
      category: "auth",
      title: "Re-authenticate expired accounts",
      message: `${authHealth.summary.authExpired} monitored account(s) have expired authentication and cannot serve traffic until re-authenticated.`,
      commandHint: "headrace auth guide",
    });
  }
  if (authHealth.summary.expiringSoon > 0) {
    pushDraft({
      id: "auth_expiring_soon",
      severity: "warn",
      category: "auth",
      title: "Refresh expiring credentials proactively",
      message: `${authHealth.summary.expiringSoon} account(s) have tokens expiring soon; verify and refresh before active sessions stall.`,
      commandHint: "headrace auth verify",
    });
  }
  const otherAuthIssues =
    authHealth.summary.degraded + authHealth.summary.offline + authHealth.summary.noModels;
  if (otherAuthIssues > 0) {
    pushDraft({
      id: "auth_degraded_or_offline",
      severity: "warn",
      category: "auth",
      title: "Resolve degraded or offline provider accounts",
      message: `${otherAuthIssues} account(s) are degraded, offline, or missing available models.`,
      commandHint: "headrace auth status",
    });
  }

  // 2. Operations Readiness (alerts, guardrails, scheduler, notifications)
  if (operationsReadiness.alerts.critical > 0) {
    pushDraft({
      id: "ops_critical_alerts",
      severity: "critical",
      category: "operations",
      title: "Triage active critical alerts",
      message: `${operationsReadiness.alerts.critical} critical alert(s) are active (${operationsReadiness.alerts.unacknowledged} unacknowledged total).`,
      commandHint: "headrace alerts",
    });
  } else if (operationsReadiness.alerts.warning > 0) {
    pushDraft({
      id: "ops_warning_alerts",
      severity: "warn",
      category: "operations",
      title: "Review active warning alerts",
      message: `${operationsReadiness.alerts.warning} warning alert(s) are active across monitored quota windows.`,
      commandHint: "headrace alerts",
    });
  }

  if (operationsReadiness.guardrails.hardBudgetExceeded) {
    pushDraft({
      id: "ops_hard_budget_exceeded",
      severity: "critical",
      category: "operations",
      title: "Hard budget guardrail breached",
      message: `Spend reached hard budget cap (policy '${operationsReadiness.guardrails.onBudgetExceeded}', action '${operationsReadiness.guardrails.action}').`,
      commandHint: "headrace guardrails show",
    });
  } else if (operationsReadiness.guardrails.activeBreachCount > 0) {
    pushDraft({
      id: "ops_soft_budget_breach",
      severity: "warn",
      category: "operations",
      title: "Soft budget guardrail threshold reached",
      message: `${operationsReadiness.guardrails.activeBreachCount} guardrail threshold breach(es) active; review daily/monthly caps or shift overflow traffic.`,
      commandHint: "headrace guardrails show",
    });
  }

  if (operationsReadiness.scheduler.errorCount > 0) {
    pushDraft({
      id: "ops_scheduler_errors",
      severity: "warn",
      category: "operations",
      title: "Investigate scheduled task failures",
      message: `${operationsReadiness.scheduler.errorCount} scheduled task(s) last finished with an error status.`,
      commandHint: "headrace schedule list",
    });
  }

  if (operationsReadiness.notifications.failed24h > 0) {
    pushDraft({
      id: "ops_notification_failures",
      severity: "warn",
      category: "operations",
      title: "Inspect failed notification deliveries",
      message: `${operationsReadiness.notifications.failed24h} notification delivery attempt(s) failed in the last 24h.`,
      commandHint: "headrace notify status",
    });
  } else if (
    operationsReadiness.notifications.available &&
    !operationsReadiness.notifications.enabled &&
    (subscriptions.totals.paidSubscriptionCount > 0 || operationsReadiness.alerts.totalActive > 0)
  ) {
    pushDraft({
      id: "ops_notifications_disabled",
      severity: "info",
      category: "operations",
      title: "Enable proactive alert notifications",
      message:
        "Notifications are currently disabled; enable desktop or webhook rules for critical quota and auth transitions.",
      commandHint: "headrace notify status",
    });
  }

  // 3. Failover Resilience
  if (resilience.available && resilience.resilienceScore !== null) {
    if (resilience.resilienceScore < 60 || resilience.grade === "F") {
      pushDraft({
        id: "resilience_low_score",
        severity: "critical",
        category: "resilience",
        title: "Strengthen multi-account failover resilience",
        message: `Failover resilience score is ${resilience.resilienceScore.toFixed(1)}/100 (Grade ${resilience.grade ?? "F"}) with ${resilience.spofCount} SPOF(s) across ${resilience.faultDomainCount} fault domain(s).`,
        commandHint: "headrace drill run",
      });
    } else if (resilience.spofCount > 0 || resilience.resilienceScore < 80) {
      pushDraft({
        id: "resilience_spof_hardening",
        severity: "warn",
        category: "resilience",
        title: "Eliminate single points of failure",
        message: `Failover drill scored ${resilience.resilienceScore.toFixed(1)}/100 (Grade ${resilience.grade ?? "C"}) with ${resilience.spofCount} SPOF(s); add cross-provider redundancy.`,
        commandHint: "headrace drill run",
      });
    }
  } else if (subscriptions.totals.billingUnitCount > 0) {
    pushDraft({
      id: "resilience_run_baseline",
      severity: "info",
      category: "resilience",
      title: "Run failover chaos drill baseline",
      message:
        "No failover chaos drill summary was attached; run a zero-mutation failover drill to measure pool resilience.",
      commandHint: "headrace drill run",
    });
  }

  // 4. Subscriptions & Forecast recommendations
  if (params.forecast && Array.isArray(params.forecast.recommendations)) {
    for (let i = 0; i < params.forecast.recommendations.length; i += 1) {
      const rec = params.forecast.recommendations[i];
      if (!rec) continue;
      const severity: ExecutiveReportRecommendationSeverity = VALID_REC_SEVERITIES.has(rec.severity)
        ? rec.severity
        : "info";
      const safeId = sanitizeSafeIdentifier(
        `forecast_${rec.code}${rec.billingUnitKey ? `_${rec.billingUnitKey}` : ""}`,
        `forecast_rec_${i}`,
        params.ctx,
      );
      pushDraft({
        id: safeId,
        severity,
        category: "subscriptions",
        title: rec.title || "Subscription sizing advisory",
        message: rec.message || "Review subscription utilization and rollover sizing.",
        commandHint: sanitizeCommandHint(rec.commandHint, "headrace forecast"),
      });
    }
  } else if (subscriptions.totals.billingUnitCount === 0) {
    pushDraft({
      id: "subscriptions_discover_accounts",
      severity: "info",
      category: "subscriptions",
      title: "Discover and sync local provider accounts",
      message:
        "No subscriptions or billing units were found; discover local CLIs and sync telemetry to unlock ROI forecasting.",
      commandHint: "headrace discover --apply",
    });
  }

  // 5. Prompt Cache Efficiency
  if (cacheEfficiency.available) {
    if (cacheEfficiency.netCacheSavingsUsd < 0) {
      pushDraft({
        id: "cache_negative_net_savings",
        severity: "warn",
        category: "cache",
        title: "Reduce prompt-cache creation churn",
        message: `Cache write overhead ($${cacheEfficiency.cacheCreationOverheadUsd.toFixed(2)}) exceeded read savings ($${cacheEfficiency.grossCacheSavingsUsd.toFixed(2)}); keep sessions sticky to avoid cold rewrites.`,
        commandHint: "headrace efficiency",
      });
    } else if (
      cacheEfficiency.cacheHitPct !== null &&
      cacheEfficiency.cacheHitPct < 50 &&
      cacheEfficiency.totalPromptInputTokens >= 50_000
    ) {
      pushDraft({
        id: "cache_low_hit_rate",
        severity: "warn",
        category: "cache",
        title: "Improve low prompt-cache hit rate",
        message: `Prompt cache hit rate is ${cacheEfficiency.cacheHitPct.toFixed(1)}% with ~$${cacheEfficiency.estimatedUncachedWasteUsd.toFixed(2)} estimated uncached waste; avoid mid-session model switching.`,
        commandHint: "headrace efficiency",
      });
    }

    if (
      cacheEfficiency.stickyRouting.stickySwitches > 0 &&
      cacheEfficiency.stickyRouting.hitRatePct !== null &&
      cacheEfficiency.stickyRouting.hitRatePct < 85
    ) {
      pushDraft({
        id: "cache_sticky_switches",
        severity: "warn",
        category: "cache",
        title: "Inspect sticky-session failover switches",
        message: `Sticky routing hit rate is ${cacheEfficiency.stickyRouting.hitRatePct.toFixed(1)}% (${cacheEfficiency.stickyRouting.stickySwitches} switch(es)); inspect reserve floors and quota pacing.`,
        commandHint: "headrace efficiency",
      });
    }
  }

  // 6. Empirical Model Calibration
  if (calibration.available && calibration.proposedUpdates > 0) {
    pushDraft({
      id: "calibration_apply_updates",
      severity: "info",
      category: "calibration",
      title: "Apply eligible empirical calibration updates",
      message: `${calibration.proposedUpdates} model/task-class pair(s) have sufficient empirical samples ready to update routing weights.`,
      commandHint: "headrace calibrate apply",
    });
  }

  drafts.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] ||
      a.id.localeCompare(b.id),
  );

  return drafts.slice(0, MAX_REPORT_RECOMMENDATIONS).map((draft, idx) => ({
    ...draft,
    priority: idx + 1,
  }));
}

function deriveOverallHealth(params: {
  subscriptions: ExecutiveReportSubscriptionsSection;
  cacheEfficiency: ExecutiveReportCacheEfficiencySection;
  authHealth: ExecutiveReportAuthHealthSection;
  operationsReadiness: ExecutiveReportOperationsReadinessSection;
  resilience: ExecutiveReportResilienceSection;
}): { overallHealth: ExecutiveReportHealthStatus; headline: string } {
  const { subscriptions, cacheEfficiency, authHealth, operationsReadiness, resilience } = params;

  const paidAuthExpired = subscriptions.units.some(
    (u) => u.monthlyCostUsd > 0 && u.health === "auth_expired",
  );
  const criticalResilience =
    resilience.available &&
    (resilience.grade === "F" ||
      (resilience.resilienceScore !== null && resilience.resilienceScore < 50));

  if (
    operationsReadiness.alerts.critical > 0 ||
    authHealth.summary.authExpired > 0 ||
    paidAuthExpired ||
    operationsReadiness.guardrails.hardBudgetExceeded ||
    criticalResilience
  ) {
    const reasons: string[] = [];
    if (authHealth.summary.authExpired > 0 || paidAuthExpired) {
      reasons.push(`${Math.max(1, authHealth.summary.authExpired)} expired auth`);
    }
    if (operationsReadiness.alerts.critical > 0) {
      reasons.push(`${operationsReadiness.alerts.critical} critical alert(s)`);
    }
    if (operationsReadiness.guardrails.hardBudgetExceeded) {
      reasons.push("hard budget cap breached");
    }
    if (criticalResilience && resilience.resilienceScore !== null) {
      reasons.push(`resilience ${resilience.resilienceScore.toFixed(0)}/100`);
    }
    return {
      overallHealth: "action_required",
      headline: `Action required: ${reasons.join(", ")}.`,
    };
  }

  const hasSubAttention =
    subscriptions.tierStatusCounts.over_saturated > 0 ||
    subscriptions.tierStatusCounts.idle > 0 ||
    subscriptions.tierStatusCounts.under_utilized > 0 ||
    subscriptions.totals.projectedRolloverWasteUsd >= 25 ||
    subscriptions.units.some(
      (u) =>
        u.projectedRolloverWastePct !== null &&
        u.projectedRolloverWastePct >= 25 &&
        u.projectedRolloverWasteUsd >= 5,
    );
  const hasCacheAttention =
    cacheEfficiency.available &&
    (cacheEfficiency.netCacheSavingsUsd < 0 ||
      (cacheEfficiency.cacheHitPct !== null &&
        cacheEfficiency.cacheHitPct < 50 &&
        cacheEfficiency.totalPromptInputTokens >= 50_000));
  const hasResilienceAttention =
    resilience.available &&
    (resilience.grade === "C" || resilience.grade === "D" || resilience.spofCount > 0);

  if (
    authHealth.summary.actionRequiredCount > 0 ||
    operationsReadiness.alerts.warning > 0 ||
    operationsReadiness.guardrails.activeBreachCount > 0 ||
    operationsReadiness.scheduler.errorCount > 0 ||
    operationsReadiness.notifications.failed24h > 0 ||
    hasSubAttention ||
    hasCacheAttention ||
    hasResilienceAttention
  ) {
    const notes: string[] = [];
    if (authHealth.summary.actionRequiredCount > 0) {
      notes.push(`${authHealth.summary.actionRequiredCount} auth item(s)`);
    }
    if (operationsReadiness.alerts.warning > 0) {
      notes.push(`${operationsReadiness.alerts.warning} warning alert(s)`);
    }
    if (hasSubAttention) {
      notes.push("subscription sizing/rollover opportunity");
    }
    if (hasResilienceAttention) {
      notes.push(`${resilience.spofCount} failover SPOF(s)`);
    }
    if (hasCacheAttention) {
      notes.push("prompt-cache optimization needed");
    }
    if (operationsReadiness.guardrails.activeBreachCount > 0) {
      notes.push("guardrail threshold active");
    }
    if (operationsReadiness.scheduler.errorCount > 0) {
      notes.push(`${operationsReadiness.scheduler.errorCount} scheduler error(s)`);
    }
    if (operationsReadiness.notifications.failed24h > 0) {
      notes.push(`${operationsReadiness.notifications.failed24h} notification failure(s)`);
    }
    return {
      overallHealth: "attention",
      headline: `Attention recommended: ${notes.join(", ")}.`,
    };
  }

  if (subscriptions.totals.billingUnitCount === 0 && !authHealth.available) {
    return {
      overallHealth: "healthy",
      headline: "No active issues detected; connect or sync accounts to populate full telemetry.",
    };
  }

  return {
    overallHealth: "healthy",
    headline: `Pool healthy across ${subscriptions.totals.billingUnitCount} billing unit(s) with no critical alerts or auth blockers.`,
  };
}

/**
 * Synthesizes a unified, zero-PII multi-subscription Executive Report from forecast,
 * telemetry history, per-repo spend, cache efficiency, empirical calibration, auth health,
 * operations readiness (guardrails, scheduler, alerts, notifications summary counts ONLY),
 * and structural failover resilience drill summaries.
 *
 * Pure & read-only: performs zero filesystem mutations, network calls, or side effects.
 */
export function buildExecutiveReport(input: BuildExecutiveReportInput = {}): ExecutiveReport {
  const homeDir =
    typeof input.homeDir === "string" && input.homeDir.trim() ? input.homeDir : os.homedir();
  const ctx = buildReportScrubContext(homeDir);
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const generatedAt = new Date(nowMs).toISOString();

  const days =
    input.days !== undefined
      ? parseReportDays(input.days)
      : typeof input.forecast?.days === "number" &&
          Number.isInteger(input.forecast.days) &&
          input.forecast.days >= MIN_REPORT_DAYS &&
          input.forecast.days <= MAX_REPORT_DAYS
        ? input.forecast.days
        : DEFAULT_REPORT_DAYS;

  const rawVersion =
    typeof input.headraceVersion === "string" &&
    SAFE_VERSION_REGEX.test(input.headraceVersion.trim())
      ? input.headraceVersion.trim()
      : HEADRACE_VERSION;

  // 1. Forecast / Subscriptions
  let resolvedForecast: ForecastReport | undefined;
  if (input.forecast) {
    resolvedForecast = projectSafeForecastReport(input.forecast, homeDir);
  } else if (
    (Array.isArray(input.accounts) && input.accounts.length > 0) ||
    (Array.isArray(input.historyPoints) && input.historyPoints.length > 0) ||
    input.telemetry !== undefined ||
    input.runway !== undefined
  ) {
    resolvedForecast = computeForecastReport({
      days,
      accounts: input.accounts,
      historyPoints: input.historyPoints,
      telemetry: input.telemetry,
      runway: input.runway,
      costOverrides: input.costOverrides,
      nowMs,
      homeDir,
    });
  }

  // 2. Telemetry History
  let resolvedHistory: TelemetryHistoryReport | undefined;
  if (input.history) {
    resolvedHistory = input.history;
  } else if (Array.isArray(input.historyPoints) && input.historyPoints.length > 0) {
    resolvedHistory = computeSubscriptionRoiAnalytics(input.historyPoints, {
      days,
      nowMs,
      costOverrides: input.costOverrides,
      includeSeries: false,
    });
  }

  // 3. Per-repo spend (strictly sanitized via sanitizeSafeRepoName)
  const rawRepoRows: readonly RepoUsageBreakdown[] | undefined =
    input.repoSpend !== undefined
      ? input.repoSpend
      : input.telemetry?.usageByRepo && input.telemetry.usageByRepo.length > 0
        ? input.telemetry.usageByRepo
        : input.telemetry?.providers.flatMap((p) => p.usageByRepo ?? []);
  const repoSpendRows = buildSanitizedRepoSpendRows(rawRepoRows, homeDir, ctx);

  // 4. Auth Health (read-only; refresh: false)
  let resolvedAuthHealth: AuthHealthSupervisorReport | undefined;
  if (input.authHealth) {
    resolvedAuthHealth = projectSafeAuthHealthReport(input.authHealth, homeDir);
  } else if (
    (Array.isArray(input.accounts) && input.accounts.length > 0) ||
    input.telemetry !== undefined
  ) {
    resolvedAuthHealth = buildAuthHealthReport({
      accounts: input.accounts ?? [],
      telemetry: input.telemetry,
      nowMs,
      homeDir,
    });
  }

  const subscriptions = buildSubscriptionsSection(resolvedForecast, ctx);
  const spendAndHistory = buildSpendAndHistorySection(resolvedHistory, repoSpendRows, days);
  const cacheEfficiency = buildCacheEfficiencySection(input.efficiency, homeDir, ctx);
  const calibration = buildCalibrationSection(input.calibration, days, ctx);
  const authHealth = buildAuthHealthSection(resolvedAuthHealth, homeDir, ctx);
  const operationsReadiness = buildOperationsReadinessSection({
    guardrailsConfig: input.guardrailsConfig,
    guardrailsEvaluation: input.guardrailsEvaluation,
    schedules: input.schedules,
    alertsSummary: input.alertsSummary,
    activeAlerts: input.activeAlerts,
    notificationsSummary: input.notificationsSummary,
    homeDir,
  });
  const resilience = buildResilienceSection(input.drill, ctx);
  const recommendations = buildRecommendations({
    subscriptions,
    forecast: resolvedForecast,
    cacheEfficiency,
    calibration,
    authHealth,
    operationsReadiness,
    resilience,
    ctx,
  });

  const { overallHealth, headline } = deriveOverallHealth({
    subscriptions,
    cacheEfficiency,
    authHealth,
    operationsReadiness,
    resilience,
  });

  const monthlySubscriptionCostUsd =
    subscriptions.totals.monthlySubscriptionCostUsd > 0
      ? subscriptions.totals.monthlySubscriptionCostUsd
      : spendAndHistory.roi.monthlySubscriptionCostUsd;
  const projectedMonthlyApiValueUsd =
    subscriptions.totals.projectedMonthlyApiValueUsd > 0
      ? subscriptions.totals.projectedMonthlyApiValueUsd
      : spendAndHistory.roi.projectedMonthlyApiValueUsd;
  const netMonthlyValueUsd = subscriptions.available
    ? subscriptions.totals.netMonthlyValueUsd
    : round2(projectedMonthlyApiValueUsd - monthlySubscriptionCostUsd);
  const projectedRolloverWasteUsd =
    subscriptions.totals.projectedRolloverWasteUsd > 0
      ? subscriptions.totals.projectedRolloverWasteUsd
      : spendAndHistory.resetWaste.projectedWasteUsd;
  const blendedRoiMultiple =
    subscriptions.totals.blendedRoiMultiple30d ??
    subscriptions.totals.blendedRoiMultiple7d ??
    spendAndHistory.roi.roiMultiple;

  const report: ExecutiveReport = {
    schemaVersion: 1,
    generatedAt,
    headraceVersion: rawVersion,
    days,
    dataSources: {
      hasForecast: subscriptions.available,
      hasHistory: spendAndHistory.sampleCount > 0,
      hasRepoSpend: spendAndHistory.repoSpend.length > 0,
      hasEfficiency: cacheEfficiency.available,
      hasCalibration: calibration.available,
      hasAuthHealth: authHealth.available,
      hasGuardrails: operationsReadiness.guardrails.configured,
      hasSchedules: operationsReadiness.scheduler.configured,
      hasAlerts: operationsReadiness.alerts.available,
      hasNotifications: operationsReadiness.notifications.available,
      hasDrill: resilience.available,
    },
    executiveSummary: {
      overallHealth,
      headline,
      blendedRoiMultiple,
      blendedRoiMultiple7d: subscriptions.totals.blendedRoiMultiple7d,
      blendedRoiMultiple30d: subscriptions.totals.blendedRoiMultiple30d,
      monthlySubscriptionCostUsd,
      projectedMonthlyApiValueUsd,
      projectedHorizonApiValueUsd: subscriptions.totals.projectedHorizonApiValueUsd,
      netMonthlyValueUsd,
      projectedRolloverWasteUsd,
      cacheHitPct: cacheEfficiency.cacheHitPct,
      netCacheSavingsUsd: cacheEfficiency.netCacheSavingsUsd,
      resilienceScore: resilience.resilienceScore,
      resilienceGrade: resilience.grade,
      criticalAlertCount: operationsReadiness.alerts.critical,
      warningAlertCount: operationsReadiness.alerts.warning,
      activeAlertCount: operationsReadiness.alerts.totalActive,
      authActionRequiredCount: authHealth.summary.actionRequiredCount,
      paidSubscriptionCount: subscriptions.totals.paidSubscriptionCount,
      totalBillingUnits: subscriptions.totals.billingUnitCount,
      recommendationCount: recommendations.length,
    },
    subscriptions,
    spendAndHistory,
    cacheEfficiency,
    calibration,
    authHealth,
    operationsReadiness,
    resilience,
    recommendations,
  };

  return projectSafeExecutiveReport(report, homeDir);
}

/**
 * Strictly projects an `ExecutiveReport` into a zero-PII, zero-secret, zero-path,
 * zero-webhook-URL, zero-ANSI, and closed-set-command-validated payload safe for
 * HTTP JSON responses, disk export, and Markdown rendering.
 */
export function projectSafeExecutiveReport(
  report: ExecutiveReport,
  homeDir = os.homedir(),
): ExecutiveReport {
  const ctx = buildReportScrubContext(homeDir);
  const safeDays =
    typeof report?.days === "number" &&
    Number.isInteger(report.days) &&
    report.days >= MIN_REPORT_DAYS &&
    report.days <= MAX_REPORT_DAYS
      ? report.days
      : DEFAULT_REPORT_DAYS;

  const generatedAt = toIsoOrNull(report?.generatedAt) ?? new Date().toISOString();
  const headraceVersion =
    typeof report?.headraceVersion === "string" &&
    SAFE_VERSION_REGEX.test(report.headraceVersion.trim())
      ? report.headraceVersion.trim()
      : HEADRACE_VERSION;

  // Subscriptions
  const rawSubs = report?.subscriptions;
  const safeTierCounts = emptyTierStatusCounts();
  for (const status of VALID_TIER_STATUSES) {
    safeTierCounts[status] = nonNegInt(rawSubs?.tierStatusCounts?.[status]);
  }
  const safeSubUnits: ExecutiveReportSubscriptionUnit[] = (
    Array.isArray(rawSubs?.units) ? rawSubs.units : []
  )
    .filter((u): u is ExecutiveReportSubscriptionUnit => Boolean(u && typeof u === "object"))
    .map((u) => {
      const provider = sanitizeProvider(u.provider);
      const billingUnitKey = sanitizeSafeIdentifier(u.billingUnitKey, `${provider}-unit`, ctx);
      const planName = u.planName
        ? sanitizeSafeLabel(u.planName, "", ctx, 64) || undefined
        : undefined;
      const rawGroup = normalizePlanGroup(u.planGroup);
      const planGroup =
        rawGroup && sanitizeSafeIdentifier(rawGroup, "", ctx) === rawGroup ? rawGroup : undefined;
      return {
        billingUnitKey,
        label: sanitizeSafeLabel(u.label, billingUnitKey, ctx, 96),
        provider,
        ...(planName ? { planName } : {}),
        ...(planGroup ? { planGroup } : {}),
        billingKind: sanitizeBillingKind(u.billingKind, provider),
        health: sanitizeHealthState(u.health),
        monthlyCostUsd: round2(nonNegFloat(u.monthlyCostUsd)),
        costSource: VALID_COST_SOURCES.has(u.costSource) ? u.costSource : "inferred",
        observedApiValueHorizonUsd: round2(nonNegFloat(u.observedApiValueHorizonUsd)),
        projectedMonthlyApiValueUsd: round2(nonNegFloat(u.projectedMonthlyApiValueUsd)),
        projectedHorizonApiValueUsd: round2(nonNegFloat(u.projectedHorizonApiValueUsd)),
        roiMultiple7d: optNonNeg2(u.roiMultiple7d),
        roiMultiple30d: optNonNeg2(u.roiMultiple30d),
        netMonthlyValueUsd: round2(finiteFloat(u.netMonthlyValueUsd)),
        burnTrend: VALID_BURN_TRENDS.has(u.burnTrend) ? u.burnTrend : "idle",
        remainingPercent: optClampedPct(u.remainingPercent),
        projectedRolloverWastePct: optClampedPct(u.projectedRolloverWastePct),
        projectedRolloverWasteUsd: round2(nonNegFloat(u.projectedRolloverWasteUsd)),
        tierStatus: VALID_TIER_STATUSES.has(u.tierStatus) ? u.tierStatus : "insufficient_data",
        accountCount: nonNegInt(u.accountCount),
        poolCount: nonNegInt(u.poolCount),
      };
    });

  const safeSubscriptions: ExecutiveReportSubscriptionsSection = {
    available: rawSubs?.available === true,
    observedDays: nonNegInt(rawSubs?.observedDays),
    historySampleCount: nonNegInt(rawSubs?.historySampleCount),
    totals: {
      billingUnitCount: nonNegInt(rawSubs?.totals?.billingUnitCount || safeSubUnits.length),
      paidSubscriptionCount: nonNegInt(rawSubs?.totals?.paidSubscriptionCount),
      monthlySubscriptionCostUsd: round2(nonNegFloat(rawSubs?.totals?.monthlySubscriptionCostUsd)),
      observedApiValue7dUsd: round2(nonNegFloat(rawSubs?.totals?.observedApiValue7dUsd)),
      observedApiValue30dUsd: round2(nonNegFloat(rawSubs?.totals?.observedApiValue30dUsd)),
      observedApiValueHorizonUsd: round2(nonNegFloat(rawSubs?.totals?.observedApiValueHorizonUsd)),
      projectedMonthlyApiValueUsd: round2(
        nonNegFloat(rawSubs?.totals?.projectedMonthlyApiValueUsd),
      ),
      projectedHorizonApiValueUsd: round2(
        nonNegFloat(rawSubs?.totals?.projectedHorizonApiValueUsd),
      ),
      blendedRoiMultiple7d: optNonNeg2(rawSubs?.totals?.blendedRoiMultiple7d),
      blendedRoiMultiple30d: optNonNeg2(rawSubs?.totals?.blendedRoiMultiple30d),
      netMonthlyValueUsd: round2(finiteFloat(rawSubs?.totals?.netMonthlyValueUsd)),
      projectedRolloverWasteUsd: round2(nonNegFloat(rawSubs?.totals?.projectedRolloverWasteUsd)),
      avgRemainingPercent: optClampedPct(rawSubs?.totals?.avgRemainingPercent),
    },
    tierStatusCounts: safeTierCounts,
    units: safeSubUnits,
  };

  // Spend & History (re-sanitizing every repo slug through sanitizeSafeRepoName + OS username guard)
  const rawSpend = report?.spendAndHistory;
  const repoMergeMap = new Map<string, ExecutiveReportRepoSpendRow>();
  for (const row of Array.isArray(rawSpend?.repoSpend) ? rawSpend.repoSpend : []) {
    if (!row || typeof row !== "object") continue;
    const safeRepo = sanitizeReportRepoSlug(row.repo, ctx);
    const providers = [
      ...new Set(
        (Array.isArray(row.providers) ? row.providers : [])
          .map(sanitizeOptionalProvider)
          .filter((p): p is ProviderKind => p !== undefined),
      ),
    ].sort();
    const topModels = [
      ...new Set(
        (Array.isArray(row.topModels) ? row.topModels : [])
          .map((m) => sanitizeSafeModelKey(m, ctx))
          .filter((m): m is string => m !== null),
      ),
    ].slice(0, 4);

    const existing = repoMergeMap.get(safeRepo);
    if (!existing) {
      repoMergeMap.set(safeRepo, {
        repo: safeRepo,
        turns: nonNegInt(row.turns),
        sessions: nonNegInt(row.sessions),
        activeSessions: nonNegInt(row.activeSessions),
        stalledSessions: nonNegInt(row.stalledSessions),
        totalTokens: nonNegInt(row.totalTokens),
        cacheReadTokens: nonNegInt(row.cacheReadTokens),
        cacheCreationTokens: nonNegInt(row.cacheCreationTokens),
        cacheHitPct: optClampedPct(row.cacheHitPct),
        estimatedCostUsd: round2(nonNegFloat(row.estimatedCostUsd)),
        providers,
        topModels,
      });
    } else {
      existing.turns += nonNegInt(row.turns);
      existing.sessions += nonNegInt(row.sessions);
      existing.activeSessions += nonNegInt(row.activeSessions);
      existing.stalledSessions += nonNegInt(row.stalledSessions);
      existing.totalTokens += nonNegInt(row.totalTokens);
      existing.cacheReadTokens += nonNegInt(row.cacheReadTokens);
      existing.cacheCreationTokens += nonNegInt(row.cacheCreationTokens);
      existing.estimatedCostUsd = round2(
        existing.estimatedCostUsd + nonNegFloat(row.estimatedCostUsd),
      );
      existing.providers = [...new Set([...existing.providers, ...providers])].sort();
      existing.topModels = [...new Set([...existing.topModels, ...topModels])].slice(0, 4);
      const nextHit = optClampedPct(row.cacheHitPct);
      if (existing.cacheHitPct === null && nextHit !== null) {
        existing.cacheHitPct = nextHit;
      }
    }
  }
  const safeRepoSpend = [...repoMergeMap.values()]
    .sort(
      (a, b) =>
        b.estimatedCostUsd - a.estimatedCostUsd ||
        b.totalTokens - a.totalTokens ||
        b.turns - a.turns ||
        a.repo.localeCompare(b.repo),
    )
    .slice(0, MAX_REPO_SPEND_ROWS);

  const safePeakHours: ExecutiveReportPeakBurnHour[] = (
    Array.isArray(rawSpend?.peakBurnHours) ? rawSpend.peakBurnHours : []
  )
    .filter((h): h is ExecutiveReportPeakBurnHour => Boolean(h && typeof h === "object"))
    .slice(0, MAX_PEAK_BURN_HOURS)
    .map((h) => {
      const hourUtc = Math.max(0, Math.min(23, nonNegInt(h.hourUtc)));
      return {
        hourUtc,
        labelUtc: `${String(hourUtc).padStart(2, "0")}:00 UTC`,
        avgBurnUsdPerHour: round2(nonNegFloat(h.avgBurnUsdPerHour)),
        avgTurnsPerHour: round1(nonNegFloat(h.avgTurnsPerHour)),
      };
    });

  const safeSpendAndHistory: ExecutiveReportSpendAndHistorySection = {
    available: rawSpend?.available === true,
    days: safeDays,
    sampleCount: nonNegInt(rawSpend?.sampleCount),
    observedHours: round1(nonNegFloat(rawSpend?.observedHours)),
    oldestTimestamp: toIsoOrNull(rawSpend?.oldestTimestamp),
    newestTimestamp: toIsoOrNull(rawSpend?.newestTimestamp),
    roi: {
      estimatedApiValueUsd: round2(nonNegFloat(rawSpend?.roi?.estimatedApiValueUsd)),
      projectedMonthlyApiValueUsd: round2(nonNegFloat(rawSpend?.roi?.projectedMonthlyApiValueUsd)),
      monthlySubscriptionCostUsd: round2(nonNegFloat(rawSpend?.roi?.monthlySubscriptionCostUsd)),
      proratedSubscriptionCostUsd: round2(nonNegFloat(rawSpend?.roi?.proratedSubscriptionCostUsd)),
      roiMultiple: optNonNeg2(rawSpend?.roi?.roiMultiple),
      netValueSavedUsd: round2(finiteFloat(rawSpend?.roi?.netValueSavedUsd)),
      ledgerAvoidedPaygUsdDelta: round2(nonNegFloat(rawSpend?.roi?.ledgerAvoidedPaygUsdDelta)),
      ledgerRescuedSpilloverUsdDelta: round2(
        nonNegFloat(rawSpend?.roi?.ledgerRescuedSpilloverUsdDelta),
      ),
      avgWeeklyUtilizationPercent: optClampedPct(rawSpend?.roi?.avgWeeklyUtilizationPercent),
    },
    resetWaste: {
      detectedResets: nonNegInt(rawSpend?.resetWaste?.detectedResets),
      realizedWasteUsd: round2(nonNegFloat(rawSpend?.resetWaste?.realizedWasteUsd)),
      projectedWasteUsd: round2(nonNegFloat(rawSpend?.resetWaste?.projectedWasteUsd)),
      totalEstimatedWasteUsd: round2(nonNegFloat(rawSpend?.resetWaste?.totalEstimatedWasteUsd)),
      avgPreResetRemainingPercent: optClampedPct(rawSpend?.resetWaste?.avgPreResetRemainingPercent),
    },
    peakBurnHours: safePeakHours,
    totalRepoSpendUsd: round2(safeRepoSpend.reduce((s, r) => s + r.estimatedCostUsd, 0)),
    totalRepoTokens: safeRepoSpend.reduce((s, r) => s + r.totalTokens, 0),
    repoSpend: safeRepoSpend,
  };

  // Cache Efficiency
  const rawEff = report?.cacheEfficiency;
  const projectEffRow = (
    row: ExecutiveReportEfficiencyRow,
    kind: "tool" | "model",
  ): ExecutiveReportEfficiencyRow => {
    const provider = sanitizeOptionalProvider(row.provider);
    const key =
      kind === "tool"
        ? sanitizeSafeLabel(row.key, "other", ctx, 40).toLowerCase()
        : (sanitizeSafeModelKey(row.key, ctx) ?? "unknown-model");
    return {
      key,
      ...(provider ? { provider } : {}),
      turns: nonNegInt(row.turns),
      totalPromptInputTokens: nonNegInt(row.totalPromptInputTokens),
      cacheReadTokens: nonNegInt(row.cacheReadTokens),
      cacheCreationTokens: nonNegInt(row.cacheCreationTokens),
      cacheHitPct: optClampedPct(row.cacheHitPct),
      grossCacheSavingsUsd: round2(nonNegFloat(row.grossCacheSavingsUsd)),
      cacheCreationOverheadUsd: round2(nonNegFloat(row.cacheCreationOverheadUsd)),
      netCacheSavingsUsd: round2(finiteFloat(row.netCacheSavingsUsd)),
      estimatedUncachedWasteUsd: round2(nonNegFloat(row.estimatedUncachedWasteUsd)),
    };
  };

  const safeCacheEfficiency: ExecutiveReportCacheEfficiencySection = {
    available: rawEff?.available === true,
    hours: nonNegInt(rawEff?.hours) || 24,
    turns: nonNegInt(rawEff?.turns),
    inputTokens: nonNegInt(rawEff?.inputTokens),
    outputTokens: nonNegInt(rawEff?.outputTokens),
    cacheReadTokens: nonNegInt(rawEff?.cacheReadTokens),
    cacheCreationTokens: nonNegInt(rawEff?.cacheCreationTokens),
    totalPromptInputTokens: nonNegInt(rawEff?.totalPromptInputTokens),
    cacheHitPct: optClampedPct(rawEff?.cacheHitPct),
    grossCacheSavingsUsd: round2(nonNegFloat(rawEff?.grossCacheSavingsUsd)),
    cacheCreationOverheadUsd: round2(nonNegFloat(rawEff?.cacheCreationOverheadUsd)),
    netCacheSavingsUsd: round2(finiteFloat(rawEff?.netCacheSavingsUsd)),
    estimatedUncachedWasteUsd: round2(nonNegFloat(rawEff?.estimatedUncachedWasteUsd)),
    ledgerRoutedTokens: nonNegInt(rawEff?.ledgerRoutedTokens),
    ledgerAvoidedPaygUsd: round2(nonNegFloat(rawEff?.ledgerAvoidedPaygUsd)),
    stickyRouting: {
      trackedSessions: nonNegInt(rawEff?.stickyRouting?.trackedSessions),
      evaluatedRequests: nonNegInt(rawEff?.stickyRouting?.evaluatedRequests),
      stickyHits: nonNegInt(rawEff?.stickyRouting?.stickyHits),
      stickySwitches: nonNegInt(rawEff?.stickyRouting?.stickySwitches),
      hitRatePct: optClampedPct(rawEff?.stickyRouting?.hitRatePct),
      source:
        rawEff?.stickyRouting?.source === "gateway_live" ||
        rawEff?.stickyRouting?.source === "audit_tail"
          ? rawEff.stickyRouting.source
          : "none",
    },
    topTools: (Array.isArray(rawEff?.topTools) ? rawEff.topTools : [])
      .filter((r): r is ExecutiveReportEfficiencyRow => Boolean(r && typeof r === "object"))
      .slice(0, MAX_EFFICIENCY_ROWS)
      .map((r) => projectEffRow(r, "tool")),
    topModels: (Array.isArray(rawEff?.topModels) ? rawEff.topModels : [])
      .filter((r): r is ExecutiveReportEfficiencyRow => Boolean(r && typeof r === "object"))
      .slice(0, MAX_EFFICIENCY_ROWS)
      .map((r) => projectEffRow(r, "model")),
    hotspotCount: nonNegInt(rawEff?.hotspotCount),
    advisoryCount: nonNegInt(rawEff?.advisoryCount),
  };

  // Calibration
  const rawCal = report?.calibration;
  const projectDelta = (
    raw: ExecutiveReportCalibrationDelta | null | undefined,
  ): ExecutiveReportCalibrationDelta | null => {
    if (!raw || typeof raw !== "object") return null;
    const modelId = sanitizeSafeModelKey(raw.modelId, ctx);
    const taskClass = sanitizeTaskClass(raw.taskClass);
    if (!modelId || !taskClass) return null;
    return { modelId, taskClass, qualityDelta: round4(finiteFloat(raw.qualityDelta)) };
  };
  const safeCalEntries: ExecutiveReportCalibrationEntry[] = [];
  for (const e of Array.isArray(rawCal?.topEntries)
    ? rawCal.topEntries.slice(0, MAX_CALIBRATION_ENTRIES)
    : []) {
    if (!e || typeof e !== "object") continue;
    const modelId = sanitizeSafeModelKey(e.modelId, ctx);
    const taskClass = sanitizeTaskClass(e.taskClass);
    if (!modelId || !taskClass) continue;
    safeCalEntries.push({
      modelId,
      taskClass,
      totalSamples: nonNegInt(e.totalSamples),
      empiricalSuccessRate: round4(Math.max(0, Math.min(1, finiteFloat(e.empiricalSuccessRate)))),
      arenaWinRate: optUnitRate(e.arenaWinRate),
      failureRate: round4(Math.max(0, Math.min(1, finiteFloat(e.failureRate)))),
      p50LatencyMs: optNonNegInt(e.p50LatencyMs),
      p95LatencyMs: optNonNegInt(e.p95LatencyMs),
      priorScore: round4(Math.max(0, Math.min(1, finiteFloat(e.priorScore)))),
      calibratedScore: round4(Math.max(0, Math.min(1, finiteFloat(e.calibratedScore)))),
      qualityDelta: round4(finiteFloat(e.qualityDelta)),
      eligible: e.eligible === true,
      alreadyApplied: e.alreadyApplied === true,
    });
  }
  const safeCalibration: ExecutiveReportCalibrationSection = {
    available: rawCal?.available === true,
    windowDays: nonNegInt(rawCal?.windowDays) || safeDays,
    minSamples: nonNegInt(rawCal?.minSamples) || 3,
    totalPairs: nonNegInt(rawCal?.totalPairs),
    eligiblePairs: nonNegInt(rawCal?.eligiblePairs),
    proposedUpdates: nonNegInt(rawCal?.proposedUpdates),
    appliedOverridesCount: nonNegInt(rawCal?.appliedOverridesCount),
    arenaRunsScanned: nonNegInt(rawCal?.arenaRunsScanned),
    swarmRunsScanned: nonNegInt(rawCal?.swarmRunsScanned),
    ledgerEntriesScanned: nonNegInt(rawCal?.ledgerEntriesScanned),
    largestPositiveDelta: projectDelta(rawCal?.largestPositiveDelta),
    largestNegativeDelta: projectDelta(rawCal?.largestNegativeDelta),
    topEntries: safeCalEntries,
  };

  // Auth Health
  const rawAuth = report?.authHealth;
  const safeAuthEntries: ExecutiveReportAuthEntry[] = (
    Array.isArray(rawAuth?.entries) ? rawAuth.entries : []
  )
    .filter((e): e is ExecutiveReportAuthEntry => Boolean(e && typeof e === "object"))
    .slice(0, MAX_AUTH_ENTRIES)
    .map((e) => {
      const provider = sanitizeProvider(e.provider);
      const accountId = sanitizeSafeIdentifier(e.accountId, `${provider}-account`, ctx);
      const tokenExpiresAt = toIsoOrNull(e.tokenExpiresAt) ?? undefined;
      return {
        accountId,
        label: sanitizeSafeLabel(e.label, accountId, ctx, 96),
        provider,
        billingKind: sanitizeBillingKind(e.billingKind, provider),
        status: VALID_AUTH_STATUSES.has(e.status) ? e.status : "degraded",
        effectiveHealth: sanitizeHealthState(e.effectiveHealth),
        authenticated: e.authenticated === true,
        modelCount: nonNegInt(e.modelCount),
        reliabilityScore: round2(Math.max(0, Math.min(1, finiteFloat(e.reliabilityScore)))),
        consecutiveFailures: nonNegInt(e.consecutiveFailures),
        needsProactiveRefresh: e.needsProactiveRefresh === true,
        ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
        summary: sanitizeSafeLabel(e.summary, "Status recorded", ctx, 180),
      };
    });

  const safeAuthAdvisories = (Array.isArray(rawAuth?.advisories) ? rawAuth.advisories : [])
    .filter((a): a is string => typeof a === "string")
    .slice(0, MAX_AUTH_ADVISORIES)
    .map((a) => scrubReportCore(a, ctx, false).slice(0, 200))
    .filter((a) => a.length > 0);

  const safeAuthHealth: ExecutiveReportAuthHealthSection = {
    available: rawAuth?.available === true,
    summary: {
      total: nonNegInt(rawAuth?.summary?.total),
      healthy: nonNegInt(rawAuth?.summary?.healthy),
      expiringSoon: nonNegInt(rawAuth?.summary?.expiringSoon),
      authExpired: nonNegInt(rawAuth?.summary?.authExpired),
      degraded: nonNegInt(rawAuth?.summary?.degraded),
      noModels: nonNegInt(rawAuth?.summary?.noModels),
      offline: nonNegInt(rawAuth?.summary?.offline),
      actionRequiredCount: nonNegInt(rawAuth?.summary?.actionRequiredCount),
    },
    entries: safeAuthEntries,
    advisories: safeAuthAdvisories,
  };

  // Operations Readiness (strict whitelist of primitive counts/booleans — ZERO raw config or webhook URLs)
  const rawOps = report?.operationsReadiness;
  const rawG = rawOps?.guardrails;
  const rawS = rawOps?.scheduler;
  const rawA = rawOps?.alerts;
  const rawN = rawOps?.notifications;
  const safeOps: ExecutiveReportOperationsReadinessSection = {
    guardrails: {
      configured: rawG?.configured === true,
      enabled: rawG?.enabled === true,
      onBudgetExceeded: VALID_GUARDRAIL_POLICIES.has(
        rawG?.onBudgetExceeded as GuardrailBreachPolicy,
      )
        ? (rawG?.onBudgetExceeded as GuardrailBreachPolicy)
        : "warn",
      hasDefaultReserveFloor: rawG?.hasDefaultReserveFloor === true,
      providerFloorCount: nonNegInt(rawG?.providerFloorCount),
      poolFloorCount: nonNegInt(rawG?.poolFloorCount),
      hasDailyCaps: rawG?.hasDailyCaps === true,
      hasMonthlyCaps: rawG?.hasMonthlyCaps === true,
      currentDailySpendUsd: round2(nonNegFloat(rawG?.currentDailySpendUsd)),
      currentMonthlySpendUsd: round2(nonNegFloat(rawG?.currentMonthlySpendUsd)),
      activeBreachCount: nonNegInt(rawG?.activeBreachCount),
      hardBudgetExceeded: rawG?.hardBudgetExceeded === true,
      protectedPoolCount: nonNegInt(rawG?.protectedPoolCount),
      action: VALID_GUARDRAIL_ACTIONS.has(rawG?.action as GuardrailEvaluationResult["action"])
        ? (rawG?.action as GuardrailEvaluationResult["action"])
        : "allow",
    },
    scheduler: {
      configured: rawS?.configured === true,
      totalCount: nonNegInt(rawS?.totalCount),
      enabledCount: nonNegInt(rawS?.enabledCount),
      disabledCount: nonNegInt(rawS?.disabledCount),
      liveRecipeCount: nonNegInt(rawS?.liveRecipeCount),
      totalRunsExecuted: nonNegInt(rawS?.totalRunsExecuted),
      okCount: nonNegInt(rawS?.okCount),
      skippedCount: nonNegInt(rawS?.skippedCount),
      errorCount: nonNegInt(rawS?.errorCount),
      nextScheduledRunAt: toIsoOrNull(rawS?.nextScheduledRunAt),
    },
    alerts: {
      available: rawA?.available === true,
      totalActive: nonNegInt(rawA?.totalActive),
      unacknowledged: nonNegInt(rawA?.unacknowledged),
      critical: nonNegInt(rawA?.critical),
      warning: nonNegInt(rawA?.warning),
      info: nonNegInt(rawA?.info),
      acknowledged: nonNegInt(rawA?.acknowledged),
      resolvedHistory: nonNegInt(rawA?.resolvedHistory),
    },
    notifications: {
      available: rawN?.available === true,
      enabled: rawN?.enabled === true,
      ruleCount: nonNegInt(rawN?.ruleCount),
      enabledRuleCount: nonNegInt(rawN?.enabledRuleCount),
      sent24h: nonNegInt(rawN?.sent24h),
      suppressed24h: nonNegInt(rawN?.suppressed24h),
      failed24h: nonNegInt(rawN?.failed24h),
      legacyEnvActive: rawN?.legacyEnvActive === true,
    },
  };

  // Resilience
  const rawRes = report?.resilience;
  const resScore =
    rawRes?.available === true &&
    typeof rawRes.resilienceScore === "number" &&
    Number.isFinite(rawRes.resilienceScore)
      ? round1(clampScore(rawRes.resilienceScore))
      : null;
  const resGrade: ResilienceGrade | null =
    resScore !== null
      ? VALID_RESILIENCE_GRADES.has(rawRes?.grade as ResilienceGrade)
        ? (rawRes?.grade as ResilienceGrade)
        : gradeFromResilienceScore(resScore)
      : null;
  const safeSpofs = (Array.isArray(rawRes?.spofs) ? rawRes.spofs : [])
    .filter((s): s is string => typeof s === "string")
    .slice(0, MAX_DRILL_SPOFS)
    .map((s) => scrubReportCore(s, ctx, false).slice(0, 180))
    .filter((s) => s.length > 0);
  const safeFindings = (Array.isArray(rawRes?.topFindings) ? rawRes.topFindings : [])
    .filter((f): f is string => typeof f === "string")
    .slice(0, MAX_DRILL_FINDINGS)
    .map((f) => scrubReportCore(f, ctx, false).slice(0, 200))
    .filter((f) => f.length > 0);
  const safeBreakdown =
    resScore !== null && rawRes?.scoreBreakdown && typeof rawRes.scoreBreakdown === "object"
      ? {
          survival: round1(Math.max(0, Math.min(50, nonNegFloat(rawRes.scoreBreakdown.survival)))),
          redundancy: round1(
            Math.max(0, Math.min(20, nonNegFloat(rawRes.scoreBreakdown.redundancy))),
          ),
          spofFreedom: round1(
            Math.max(0, Math.min(15, nonNegFloat(rawRes.scoreBreakdown.spofFreedom))),
          ),
          readiness: round1(
            Math.max(0, Math.min(15, nonNegFloat(rawRes.scoreBreakdown.readiness))),
          ),
        }
      : null;
  const safeResilience: ExecutiveReportResilienceSection = {
    available: resScore !== null,
    capturedAt: resScore !== null ? toIsoOrNull(rawRes?.capturedAt) : null,
    resilienceScore: resScore,
    grade: resGrade,
    scenarioCount: resScore !== null ? nonNegInt(rawRes?.scenarioCount) : 0,
    passedScenarioCount: resScore !== null ? nonNegInt(rawRes?.passedScenarioCount) : 0,
    failedScenarioCount: resScore !== null ? nonNegInt(rawRes?.failedScenarioCount) : 0,
    survivalRatePct: resScore !== null ? optClampedPct(rawRes?.survivalRatePct) : null,
    faultDomainCount: resScore !== null ? nonNegInt(rawRes?.faultDomainCount) : 0,
    providerCount: resScore !== null ? nonNegInt(rawRes?.providerCount) : 0,
    spofCount: resScore !== null ? Math.max(nonNegInt(rawRes?.spofCount), safeSpofs.length) : 0,
    spofs: resScore !== null ? safeSpofs : [],
    coveredTaskClasses: resScore !== null ? nonNegInt(rawRes?.coveredTaskClasses) : 0,
    totalTaskClasses: resScore !== null ? nonNegInt(rawRes?.totalTaskClasses) : 0,
    alertCoverageOk:
      resScore !== null && typeof rawRes?.alertCoverageOk === "boolean"
        ? rawRes.alertCoverageOk
        : null,
    alertCoveragePct: resScore !== null ? optClampedPct(rawRes?.alertCoveragePct) : null,
    scoreBreakdown: safeBreakdown,
    topFindings: resScore !== null ? safeFindings : [],
  };

  // Recommendations (strict closed-set commandHint validation)
  const rawRecs = Array.isArray(report?.recommendations) ? report.recommendations : [];
  const safeRecs: ExecutiveReportRecommendation[] = rawRecs
    .filter((r): r is ExecutiveReportRecommendation => Boolean(r && typeof r === "object"))
    .slice(0, MAX_REPORT_RECOMMENDATIONS)
    .map((r, idx) => {
      const severity: ExecutiveReportRecommendationSeverity = VALID_REC_SEVERITIES.has(r.severity)
        ? r.severity
        : "info";
      const category: ExecutiveReportRecommendationCategory = VALID_REC_CATEGORIES.has(r.category)
        ? r.category
        : "operations";
      return {
        id: sanitizeSafeIdentifier(r.id, `rec_${idx + 1}`, ctx),
        priority: nonNegInt(r.priority) || idx + 1,
        severity,
        category,
        title: sanitizeSafeLabel(r.title, "Operational recommendation", ctx, 120),
        message: scrubReportCore(String(r.message ?? ""), ctx, false).slice(0, 280),
        commandHint: sanitizeCommandHint(r.commandHint),
      };
    })
    .filter((r) => r.message.length > 0)
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] ||
        a.priority - b.priority ||
        a.id.localeCompare(b.id),
    )
    .map((r, idx) => ({ ...r, priority: idx + 1 }));

  // Executive Summary
  const rawSum = report?.executiveSummary;
  const overallHealth: ExecutiveReportHealthStatus = VALID_OVERALL_HEALTH.has(
    rawSum?.overallHealth as ExecutiveReportHealthStatus,
  )
    ? (rawSum?.overallHealth as ExecutiveReportHealthStatus)
    : "healthy";

  const rawSources = report?.dataSources;

  return {
    schemaVersion: 1,
    generatedAt,
    headraceVersion,
    days: safeDays,
    dataSources: {
      hasForecast: rawSources?.hasForecast === true,
      hasHistory: rawSources?.hasHistory === true,
      hasRepoSpend: rawSources?.hasRepoSpend === true,
      hasEfficiency: rawSources?.hasEfficiency === true,
      hasCalibration: rawSources?.hasCalibration === true,
      hasAuthHealth: rawSources?.hasAuthHealth === true,
      hasGuardrails: rawSources?.hasGuardrails === true,
      hasSchedules: rawSources?.hasSchedules === true,
      hasAlerts: rawSources?.hasAlerts === true,
      hasNotifications: rawSources?.hasNotifications === true,
      hasDrill: rawSources?.hasDrill === true,
    },
    executiveSummary: {
      overallHealth,
      headline: sanitizeSafeLabel(rawSum?.headline, "Executive report synthesized.", ctx, 240),
      blendedRoiMultiple: optNonNeg2(rawSum?.blendedRoiMultiple),
      blendedRoiMultiple7d: optNonNeg2(rawSum?.blendedRoiMultiple7d),
      blendedRoiMultiple30d: optNonNeg2(rawSum?.blendedRoiMultiple30d),
      monthlySubscriptionCostUsd: round2(nonNegFloat(rawSum?.monthlySubscriptionCostUsd)),
      projectedMonthlyApiValueUsd: round2(nonNegFloat(rawSum?.projectedMonthlyApiValueUsd)),
      projectedHorizonApiValueUsd: round2(nonNegFloat(rawSum?.projectedHorizonApiValueUsd)),
      netMonthlyValueUsd: round2(finiteFloat(rawSum?.netMonthlyValueUsd)),
      projectedRolloverWasteUsd: round2(nonNegFloat(rawSum?.projectedRolloverWasteUsd)),
      cacheHitPct: optClampedPct(rawSum?.cacheHitPct),
      netCacheSavingsUsd: round2(finiteFloat(rawSum?.netCacheSavingsUsd)),
      resilienceScore: safeResilience.resilienceScore,
      resilienceGrade: safeResilience.grade,
      criticalAlertCount: nonNegInt(rawSum?.criticalAlertCount),
      warningAlertCount: nonNegInt(rawSum?.warningAlertCount),
      activeAlertCount: nonNegInt(rawSum?.activeAlertCount),
      authActionRequiredCount: nonNegInt(rawSum?.authActionRequiredCount),
      paidSubscriptionCount: nonNegInt(rawSum?.paidSubscriptionCount),
      totalBillingUnits: nonNegInt(rawSum?.totalBillingUnits),
      recommendationCount: safeRecs.length,
    },
    subscriptions: safeSubscriptions,
    spendAndHistory: safeSpendAndHistory,
    cacheEfficiency: safeCacheEfficiency,
    calibration: safeCalibration,
    authHealth: safeAuthHealth,
    operationsReadiness: safeOps,
    resilience: safeResilience,
    recommendations: safeRecs,
  };
}

function formatUsd(value: number): string {
  const safe = Number.isFinite(value) ? normalizeZero(value) : 0;
  return safe < 0 ? `-$${Math.abs(safe).toFixed(2)}` : `$${safe.toFixed(2)}`;
}

function formatSignedUsd(value: number): string {
  const safe = Number.isFinite(value) ? normalizeZero(value) : 0;
  if (safe > 0) return `+$${safe.toFixed(2)}`;
  if (safe < 0) return `-$${Math.abs(safe).toFixed(2)}`;
  return "$0.00";
}

function formatPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return `${normalizeZero(clampPct(value)).toFixed(1)}%`;
}

function formatRoi(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return `${normalizeZero(Math.max(0, value)).toFixed(2)}x`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function formatHealthBadge(status: ExecutiveReportHealthStatus): string {
  switch (status) {
    case "action_required":
      return "Action Required";
    case "attention":
      return "Attention";
    default:
      return "Healthy";
  }
}

function mdCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

/**
 * Renders a strictly zero-PII, zero-ANSI, multi-line-PEM-safe Markdown executive report.
 * Always projects through `projectSafeExecutiveReport` first and applies full-document
 * `redactPotentialSecrets` BEFORE line splitting to prevent multi-line PEM bypasses.
 */
export function formatExecutiveReportMarkdown(
  report: ExecutiveReport,
  homeDir = os.homedir(),
): string {
  const safe = projectSafeExecutiveReport(report, homeDir);
  const sum = safe.executiveSummary;
  const lines: string[] = [];

  lines.push("# Headrace Executive Report");
  lines.push("");
  lines.push(`- **Generated:** ${safe.generatedAt}`);
  lines.push(`- **Window:** Last ${safe.days} days`);
  lines.push(`- **Headrace Version:** ${safe.headraceVersion}`);
  lines.push(`- **Overall Health:** ${formatHealthBadge(sum.overallHealth)}`);
  lines.push(`- **Headline:** ${sum.headline}`);

  // 1. Executive Summary
  lines.push("");
  lines.push("## Executive Summary");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Overall Health | ${formatHealthBadge(sum.overallHealth)} |`);
  lines.push(
    `| Blended ROI (30d / 7d) | ${formatRoi(sum.blendedRoiMultiple30d)} / ${formatRoi(sum.blendedRoiMultiple7d)} (blended: ${formatRoi(sum.blendedRoiMultiple)}) |`,
  );
  lines.push(
    `| Monthly Subscription Cost | ${formatUsd(sum.monthlySubscriptionCostUsd)}/mo (${sum.paidSubscriptionCount} paid of ${sum.totalBillingUnits} units) |`,
  );
  lines.push(
    `| Projected API Value | ${formatUsd(sum.projectedMonthlyApiValueUsd)}/mo (${safe.days}d horizon: ${formatUsd(sum.projectedHorizonApiValueUsd)}) |`,
  );
  lines.push(`| Net Monthly Value | ${formatSignedUsd(sum.netMonthlyValueUsd)}/mo |`);
  lines.push(`| Projected Rollover Waste | ${formatUsd(sum.projectedRolloverWasteUsd)} |`);
  lines.push(`| Prompt Cache Hit Rate | ${formatPct(sum.cacheHitPct)} |`);
  lines.push(`| Net Cache Savings | ${formatSignedUsd(sum.netCacheSavingsUsd)} |`);
  lines.push(
    `| Failover Resilience | ${sum.resilienceScore !== null && sum.resilienceGrade !== null ? `${sum.resilienceScore.toFixed(1)}/100 (Grade ${sum.resilienceGrade})` : "Not evaluated"} |`,
  );
  lines.push(
    `| Active Alerts | ${sum.activeAlertCount} active (${sum.criticalAlertCount} critical, ${sum.warningAlertCount} warning) |`,
  );
  lines.push(`| Auth Action Required | ${sum.authActionRequiredCount} |`);

  // 2. Subscriptions & Burn-Rate Forecast
  lines.push("");
  lines.push("## Subscriptions & Burn-Rate Forecast");
  lines.push("");
  if (safe.subscriptions.units.length === 0) {
    lines.push("No subscriptions or billing units recorded for this window.");
  } else {
    lines.push(
      `- **Coverage:** ${safe.subscriptions.observedDays} observed day(s), ${safe.subscriptions.historySampleCount} history sample(s), avg remaining ${formatPct(safe.subscriptions.totals.avgRemainingPercent)}`,
    );
    lines.push("");
    lines.push(
      "| Unit | Provider | Cost/mo | 30d Projected | ROI | Trend | Remaining | Waste | Status |",
    );
    lines.push("| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | --- |");
    for (const u of safe.subscriptions.units) {
      const costStr =
        u.costSource === "api_payg"
          ? "PAYG"
          : u.costSource === "local_free"
            ? "$0.00 (free)"
            : formatUsd(u.monthlyCostUsd);
      const roiVal = u.roiMultiple30d ?? u.roiMultiple7d;
      lines.push(
        `| ${mdCell(u.label)} | ${u.provider} | ${costStr} | ${formatUsd(u.projectedMonthlyApiValueUsd)} | ${formatRoi(roiVal)} | ${u.burnTrend} | ${formatPct(u.remainingPercent)} | ${formatUsd(u.projectedRolloverWasteUsd)} | ${u.tierStatus} |`,
      );
    }
  }

  // 3. Spend, History & Repository Attribution
  lines.push("");
  lines.push("## Spend, History & Repository Attribution");
  lines.push("");
  const sh = safe.spendAndHistory;
  if (sh.sampleCount === 0 && sh.repoSpend.length === 0) {
    lines.push("No telemetry history or per-repository spend recorded for this window.");
  } else {
    if (sh.sampleCount > 0) {
      lines.push(
        `- **History Coverage:** ${sh.sampleCount} sample(s) across ${sh.observedHours.toFixed(1)} observed hour(s)`,
      );
      lines.push(
        `- **History ROI:** ${formatUsd(sh.roi.estimatedApiValueUsd)} API value vs ${formatUsd(sh.roi.proratedSubscriptionCostUsd)} prorated cost (${formatRoi(sh.roi.roiMultiple)}, net ${formatSignedUsd(sh.roi.netValueSavedUsd)})`,
      );
      lines.push(
        `- **Reset Waste:** ${sh.resetWaste.detectedResets} detected reset(s), ${formatUsd(sh.resetWaste.realizedWasteUsd)} realized waste, ${formatUsd(sh.resetWaste.projectedWasteUsd)} projected waste`,
      );
      if (sh.peakBurnHours.length > 0) {
        const peakSummary = sh.peakBurnHours
          .map((p) => `${p.labelUtc} (${formatUsd(p.avgBurnUsdPerHour)}/h)`)
          .join(", ");
        lines.push(`- **Peak Burn Hours (UTC):** ${peakSummary}`);
      }
    } else {
      lines.push("- **History Coverage:** No telemetry history points recorded yet.");
    }

    if (sh.repoSpend.length > 0) {
      lines.push("");
      lines.push(
        `Top repositories (${sh.repoSpend.length} shown, ${formatUsd(sh.totalRepoSpendUsd)} total, ${formatCompactTokens(sh.totalRepoTokens)} tokens):`,
      );
      lines.push("");
      lines.push(
        "| Repository | Turns | Tokens | Cache Hit | Est. Spend | Providers | Top Models |",
      );
      lines.push("| --- | ---: | ---: | ---: | ---: | --- | --- |");
      for (const r of sh.repoSpend) {
        const provs = r.providers.length > 0 ? r.providers.join(", ") : "none";
        const models = r.topModels.length > 0 ? r.topModels.join(", ") : "none";
        lines.push(
          `| ${mdCell(r.repo)} | ${r.turns} | ${formatCompactTokens(r.totalTokens)} | ${formatPct(r.cacheHitPct)} | ${formatUsd(r.estimatedCostUsd)} | ${mdCell(provs)} | ${mdCell(models)} |`,
        );
      }
    }
  }

  // 4. Prompt Cache Efficiency
  lines.push("");
  lines.push("## Prompt Cache Efficiency & Sticky Routing");
  lines.push("");
  const ce = safe.cacheEfficiency;
  if (!ce.available) {
    lines.push("No prompt-cache or sticky-routing telemetry recorded for this window.");
  } else {
    lines.push(
      `- **Window:** Last ${ce.hours}h · ${ce.turns} turn(s) · ${formatCompactTokens(ce.totalPromptInputTokens)} prompt input tokens`,
    );
    lines.push(
      `- **Cache Performance:** ${formatPct(ce.cacheHitPct)} hit rate (read ${formatCompactTokens(ce.cacheReadTokens)}, write ${formatCompactTokens(ce.cacheCreationTokens)})`,
    );
    lines.push(
      `- **Cache Economics:** ${formatUsd(ce.grossCacheSavingsUsd)} gross savings − ${formatUsd(ce.cacheCreationOverheadUsd)} write overhead = ${formatSignedUsd(ce.netCacheSavingsUsd)} net savings (${formatUsd(ce.estimatedUncachedWasteUsd)} est. uncached waste)`,
    );
    lines.push(
      `- **Sticky Routing:** ${formatPct(ce.stickyRouting.hitRatePct)} hit rate (${ce.stickyRouting.stickyHits} hit(s), ${ce.stickyRouting.stickySwitches} switch(es), ${ce.stickyRouting.trackedSessions} tracked session(s), source: ${ce.stickyRouting.source})`,
    );

    if (ce.topTools.length > 0) {
      lines.push("");
      lines.push("| Tool | Turns | Prompt Tokens | Cache Hit | Net Savings | Uncached Waste |");
      lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
      for (const t of ce.topTools) {
        lines.push(
          `| ${mdCell(t.key)} | ${t.turns} | ${formatCompactTokens(t.totalPromptInputTokens)} | ${formatPct(t.cacheHitPct)} | ${formatSignedUsd(t.netCacheSavingsUsd)} | ${formatUsd(t.estimatedUncachedWasteUsd)} |`,
        );
      }
    }
  }

  // 5. Empirical Model Calibration
  lines.push("");
  lines.push("## Empirical Model Calibration");
  lines.push("");
  const cal = safe.calibration;
  if (!cal.available) {
    lines.push("No empirical model calibration data recorded for this window.");
  } else {
    lines.push(
      `- **Coverage:** ${cal.totalPairs} pair(s) (${cal.eligiblePairs} eligible, ${cal.proposedUpdates} proposed updates, ${cal.appliedOverridesCount} active overrides) across ${cal.arenaRunsScanned} arena run(s), ${cal.swarmRunsScanned} swarm run(s), and ${cal.ledgerEntriesScanned} ledger entry(ies)`,
    );
    if (cal.largestPositiveDelta) {
      const sign = cal.largestPositiveDelta.qualityDelta >= 0 ? "+" : "";
      lines.push(
        `- **Largest Positive Lift:** ${cal.largestPositiveDelta.modelId} (${cal.largestPositiveDelta.taskClass}) ${sign}${cal.largestPositiveDelta.qualityDelta.toFixed(4)}`,
      );
    }
    if (cal.largestNegativeDelta) {
      const sign = cal.largestNegativeDelta.qualityDelta >= 0 ? "+" : "";
      lines.push(
        `- **Largest Negative Drop:** ${cal.largestNegativeDelta.modelId} (${cal.largestNegativeDelta.taskClass}) ${sign}${cal.largestNegativeDelta.qualityDelta.toFixed(4)}`,
      );
    }
    if (cal.topEntries.length > 0) {
      lines.push("");
      lines.push("| Model | Task Class | Samples | Pass Rate | Prior -> Cal | Delta | Status |");
      lines.push("| --- | --- | ---: | ---: | ---: | ---: | --- |");
      for (const e of cal.topEntries) {
        const sign = e.qualityDelta >= 0 ? "+" : "";
        const status = e.alreadyApplied
          ? "applied"
          : e.eligible
            ? "ready"
            : `<min(${cal.minSamples})`;
        lines.push(
          `| ${mdCell(e.modelId)} | ${e.taskClass} | ${e.totalSamples} | ${(e.empiricalSuccessRate * 100).toFixed(0)}% | ${e.priorScore.toFixed(3)} -> ${e.calibratedScore.toFixed(3)} | ${sign}${e.qualityDelta.toFixed(4)} | ${status} |`,
        );
      }
    }
  }

  // 6. Auth Health Supervisor
  lines.push("");
  lines.push("## Auth Health Supervisor");
  lines.push("");
  const ah = safe.authHealth;
  if (!ah.available) {
    lines.push("No monitored provider accounts in auth health report.");
  } else {
    lines.push(
      `- **Summary:** ${ah.summary.total} monitored · ${ah.summary.healthy} healthy · ${ah.summary.expiringSoon} expiring soon · ${ah.summary.authExpired} expired · ${ah.summary.degraded} degraded · ${ah.summary.noModels} no-models · ${ah.summary.offline} offline`,
    );
    if (ah.entries.length > 0) {
      lines.push("");
      lines.push("| Account | Provider | Status | Health | Models | Reliability | Summary |");
      lines.push("| --- | --- | --- | --- | ---: | ---: | --- |");
      for (const e of ah.entries) {
        lines.push(
          `| ${mdCell(e.accountId)} | ${e.provider} | ${e.status} | ${e.effectiveHealth} | ${e.modelCount} | ${Math.round(e.reliabilityScore * 100)}% | ${mdCell(e.summary)} |`,
        );
      }
    }
    if (ah.advisories.length > 0) {
      lines.push("");
      lines.push("**Advisories:**");
      for (const adv of ah.advisories) {
        lines.push(`- ${adv}`);
      }
    }
  }

  // 7. Operations Readiness (strictly counts & booleans — zero webhook URLs or raw config)
  lines.push("");
  lines.push("## Operations Readiness");
  lines.push("");
  const ops = safe.operationsReadiness;
  lines.push(
    `- **Guardrails:** ${ops.guardrails.enabled ? "enabled" : ops.guardrails.configured ? "disabled" : "not configured"} · policy \`${ops.guardrails.onBudgetExceeded}\` · action \`${ops.guardrails.action}\` · spend ${formatUsd(ops.guardrails.currentDailySpendUsd)}/day, ${formatUsd(ops.guardrails.currentMonthlySpendUsd)}/mo · ${ops.guardrails.activeBreachCount} breach(es) · ${ops.guardrails.protectedPoolCount} protected pool(s) · floors: ${ops.guardrails.providerFloorCount} provider, ${ops.guardrails.poolFloorCount} pool`,
  );
  lines.push(
    `- **Scheduler:** ${ops.scheduler.enabledCount} enabled / ${ops.scheduler.totalCount} total (${ops.scheduler.liveRecipeCount} live recipe(s)) · ${ops.scheduler.totalRunsExecuted} run(s) (${ops.scheduler.okCount} ok, ${ops.scheduler.skippedCount} skipped, ${ops.scheduler.errorCount} error) · next run: ${ops.scheduler.nextScheduledRunAt ?? "none"}`,
  );
  lines.push(
    `- **Alerts:** ${ops.alerts.totalActive} active (${ops.alerts.unacknowledged} unacknowledged, ${ops.alerts.critical} critical, ${ops.alerts.warning} warning, ${ops.alerts.info} info) · ${ops.alerts.resolvedHistory} resolved in history`,
  );
  lines.push(
    `- **Notifications:** ${ops.notifications.enabled ? "enabled" : ops.notifications.available ? "disabled" : "not configured"} · ${ops.notifications.enabledRuleCount} enabled / ${ops.notifications.ruleCount} total rule(s) · last 24h: ${ops.notifications.sent24h} sent, ${ops.notifications.suppressed24h} suppressed, ${ops.notifications.failed24h} failed · legacy env hooks: ${ops.notifications.legacyEnvActive ? "active" : "inactive"}`,
  );

  // 8. Failover Resilience & Chaos Drill
  lines.push("");
  lines.push("## Failover Resilience & Chaos Drill");
  lines.push("");
  const res = safe.resilience;
  if (!res.available || res.resilienceScore === null || res.grade === null) {
    lines.push(
      "No failover chaos drill results included. Run `headrace drill run` to evaluate multi-account failover resilience.",
    );
  } else {
    lines.push(
      `- **Resilience Score:** ${res.resilienceScore.toFixed(1)}/100 (Grade **${res.grade}**)`,
    );
    lines.push(
      `- **Scenarios:** ${res.passedScenarioCount}/${res.scenarioCount} passed (survival rate ${formatPct(res.survivalRatePct)})`,
    );
    lines.push(
      `- **Topology:** ${res.faultDomainCount} fault domain(s) · ${res.providerCount} provider(s) · ${res.spofCount} SPOF(s) · TaskClass coverage ${res.coveredTaskClasses}/${res.totalTaskClasses}`,
    );
    if (res.alertCoverageOk !== null || res.alertCoveragePct !== null) {
      lines.push(
        `- **Alert Coverage:** ${res.alertCoverageOk === true ? "covered" : res.alertCoverageOk === false ? "gaps detected" : "n/a"} (${formatPct(res.alertCoveragePct)})`,
      );
    }
    if (res.scoreBreakdown) {
      lines.push(
        `- **Score Breakdown:** survival ${res.scoreBreakdown.survival.toFixed(1)}/50 · redundancy ${res.scoreBreakdown.redundancy.toFixed(1)}/20 · SPOF freedom ${res.scoreBreakdown.spofFreedom.toFixed(1)}/15 · readiness ${res.scoreBreakdown.readiness.toFixed(1)}/15`,
      );
    }
    if (res.spofs.length > 0) {
      lines.push("");
      lines.push("**Single Points of Failure:**");
      for (const spof of res.spofs) {
        lines.push(`- ${spof}`);
      }
    }
    if (res.topFindings.length > 0) {
      lines.push("");
      lines.push("**Top Drill Findings:**");
      for (const finding of res.topFindings) {
        lines.push(`- ${finding}`);
      }
    }
  }

  // 9. Prioritized Recommendations
  lines.push("");
  lines.push("## Prioritized Recommendations");
  lines.push("");
  if (safe.recommendations.length === 0) {
    lines.push("No action items; all monitored systems look healthy.");
  } else {
    for (const rec of safe.recommendations) {
      const badge = rec.severity.toUpperCase();
      lines.push(
        `${rec.priority}. **[${badge}] (${rec.category}) ${rec.title}** — ${rec.message} Run \`${rec.commandHint}\`.`,
      );
    }
  }

  // Full-document scrubbing BEFORE line splitting (prevents multi-line PEM bypasses and
  // catches any cross-field secrets, paths, usernames, emails, UUIDs, webhook URLs, or ANSI escapes).
  return `${scrubReportMultiline(lines.join("\n"), homeDir)}\n`;
}
