import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lookupModelSpec } from "./benchmarks.js";
import { evaluateGuardrails } from "./guardrails.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import {
  NOTIFICATION_SEVERITY_RANK,
  type NotificationEventKind,
  type NotificationsConfig,
  type SafeNotificationsConfig,
  maskWebhookUrlForDisplay,
  projectSafeNotificationsConfig,
} from "./notifications.js";
import { normalizePlanGroup } from "./poolOps.js";
import {
  BUILTIN_ROUTING_PROFILES,
  CANONICAL_TASK_CLASSES,
  ProfileValidationError,
  applyProfileToRoutingRequest,
  assertSafeProfileId,
} from "./profiles.js";
import {
  type RouterOptions,
  UNAVAILABLE_HEALTH_STATES,
  effectiveHealthState,
  routeTask,
} from "./router.js";
import type {
  AccountQuotaPoolConfig,
  AccountRecord,
  AccountTrajectoryForecast,
  EmpiricalObservation,
  GuardrailCurrentSpend,
  GuardrailsConfig,
  ModelFamily,
  ModelSpec,
  ProviderKind,
  QuotaWindow,
  RoutingDecision,
  RoutingPreset,
  RoutingProfile,
  RoutingRequest,
  TaskClass,
  TaskWeight,
  TrafficClass,
  TrustTier,
} from "./types.js";

export const DRILL_BUILTIN_SCENARIOS = [
  "provider_outage",
  "account_exhausted",
  "auth_expired",
  "rate_limit_storm",
  "host_memory_pressure",
  "zdr_strict_fallback",
] as const;

export type DrillBuiltinScenarioId = (typeof DRILL_BUILTIN_SCENARIOS)[number];

export const DRILL_SCENARIO_IDS = [...DRILL_BUILTIN_SCENARIOS, "all"] as const;

export type DrillScenarioId = (typeof DRILL_SCENARIO_IDS)[number];

export type DrillGrade = "A" | "B" | "C" | "D" | "F";

export type DrillTaskOutcomeStatus =
  | "unaffected"
  | "failed_over"
  | "degraded_floor"
  | "downgraded_local"
  | "blocked";

export type DrillSpofKind =
  | "empty_pool"
  | "single_provider"
  | "shared_plan_group"
  | "single_fault_domain"
  | "single_family"
  | "no_zdr_backup"
  | "no_local_fallback"
  | "no_cloud_fallback"
  | "auth_health_risk"
  | "task_class_spof"
  | "missing_alert_coverage";

export type DrillSpofSeverity = "critical" | "high" | "medium" | "low";

export const ALLOWED_DRILL_COMMAND_HINTS: ReadonlySet<string> = new Set([
  "headrace drill",
  "headrace drill scenarios",
  "headrace auth status",
  "headrace auth guide",
  "headrace discover --apply",
  "headrace sync-local --apply",
  "headrace guardrails show",
  "headrace notify status",
  "headrace profiles list",
  "headrace profiles show regulated-zdr",
  "headrace profiles show local-conserve",
  "headrace doctor",
  "headrace usage",
]);

const DEFAULT_DRILL_COMMAND_HINT = "headrace drill";

const CRITICAL_NOTIFICATION_EVENTS: readonly NotificationEventKind[] = Object.freeze([
  "auth_expired",
  "quota_exhausted",
  "low_quota_critical",
  "guardrail_hard_budget",
]);

const PROACTIVE_WARNING_EVENTS: readonly NotificationEventKind[] = Object.freeze([
  "low_quota_warning",
  "auth_expiring_soon",
]);

const HEAVY_SANDBOX_TASK_CLASSES: ReadonlySet<TaskClass> = new Set([
  "browser_e2e_qa",
  "mobile_qa",
  "multimodal_creative_review",
]);

const VALID_SCENARIO_IDS: ReadonlySet<DrillScenarioId> = new Set(DRILL_SCENARIO_IDS);
const VALID_BUILTIN_SCENARIO_IDS: ReadonlySet<DrillBuiltinScenarioId> = new Set(
  DRILL_BUILTIN_SCENARIOS,
);
const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set(CANONICAL_TASK_CLASSES);
const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);
const VALID_FAMILIES: ReadonlySet<ModelFamily> = new Set([
  "openai",
  "anthropic",
  "google",
  "open_weights",
]);
const VALID_PRESETS: ReadonlySet<RoutingPreset> = new Set([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);
const VALID_WEIGHTS: ReadonlySet<TaskWeight> = new Set(["light", "medium", "heavy"]);
const VALID_TRUST_TIERS: ReadonlySet<TrustTier> = new Set(["public", "private", "regulated"]);
const VALID_TRAFFIC_CLASSES: ReadonlySet<TrafficClass> = new Set([
  "interactive",
  "background",
  "swarm",
  "arena",
]);
const VALID_OUTCOME_STATUSES: ReadonlySet<DrillTaskOutcomeStatus> = new Set([
  "unaffected",
  "failed_over",
  "degraded_floor",
  "downgraded_local",
  "blocked",
]);
const VALID_GRADES: ReadonlySet<DrillGrade> = new Set(["A", "B", "C", "D", "F"]);
const VALID_SPOF_KINDS: ReadonlySet<DrillSpofKind> = new Set([
  "empty_pool",
  "single_provider",
  "shared_plan_group",
  "single_fault_domain",
  "single_family",
  "no_zdr_backup",
  "no_local_fallback",
  "no_cloud_fallback",
  "auth_health_risk",
  "task_class_spof",
  "missing_alert_coverage",
]);
const VALID_SPOF_SEVERITIES: ReadonlySet<DrillSpofSeverity> = new Set([
  "critical",
  "high",
  "medium",
  "low",
]);

const ALLOWED_DRILL_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "scenario",
  "targetProvider",
  "targetAccountId",
  "profile",
  "preset",
  "weight",
  "trustTier",
  "trafficClass",
  "respectPlanLimits",
]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "headracehome",
  "outpath",
  "scanroots",
  "vaultdir",
  "file",
]);
const FORBIDDEN_EXEC_KEYS = new Set([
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

const SAFE_ACCOUNT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SAFE_KEY_DISPLAY_RE = /^[a-zA-Z0-9_.-]{1,40}$/;

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)\]}!?]+/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)\]}!?]+/gi;
const PRIVATE_OR_TEMP_PATH_REGEX =
  /(?:\/private\/[^\s"'`:,;<>|()[\]{}]+|(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|()[\]{}]+)/gi;
const HTTP_URL_REGEX = /https?:\/\/[^\s"'`<>)\]}]+/gi;

const EMAIL_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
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

const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key|webhook)/i;
const SECRET_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;
const HEX_CHECK_REGEX = /[0-9a-f]{32,}/i;
const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED(?:_[A-Z0-9_]+)?|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_DRILL_WORDS = new Set([
  "headrace",
  "drill",
  "chaos",
  "failover",
  "readiness",
  "resilience",
  "scenario",
  "scenarios",
  "provider",
  "providers",
  "outage",
  "account",
  "accounts",
  "exhausted",
  "auth",
  "expired",
  "rate",
  "limit",
  "storm",
  "host",
  "memory",
  "pressure",
  "zdr",
  "strict",
  "fallback",
  "all",
  "spof",
  "spofs",
  "fault",
  "domain",
  "domains",
  "plan",
  "group",
  "groups",
  "pool",
  "pools",
  "quota",
  "guardrail",
  "guardrails",
  "notify",
  "notification",
  "notifications",
  "alert",
  "alerts",
  "macos",
  "webhook",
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
  "cloud",
  "open_weights",
  "balanced",
  "drain",
  "quality",
  "conserve",
  "cost",
  "light",
  "medium",
  "heavy",
  "public",
  "private",
  "regulated",
  "interactive",
  "background",
  "swarm",
  "arena",
  "unaffected",
  "failed",
  "degraded",
  "downgraded",
  "blocked",
  "critical",
  "high",
  "low",
  "pass",
  "fail",
  "grade",
  "score",
  "survival",
  "redundancy",
  "freedom",
  "admin",
  "root",
  "user",
  "home",
  "default",
  "unknown",
  "redacted",
  "supplied",
  "none",
]);

export class DrillValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DrillValidationError";
  }
}

export interface DrillHeadroomSignal {
  admitted: boolean;
  reasons: string[];
  snapshot?: {
    cpuCount?: number;
    loadAvg1m?: number;
    loadPerCpu?: number;
    totalMemMb?: number;
    freeMemMb?: number;
    memoryFreePercent?: number;
    freeMemoryFraction?: number;
    swapTotalMb?: number;
    swapUsedMb?: number;
    swapUsedPercent?: number;
    swapUsedFraction?: number;
    freeDiskGb?: number;
  };
}

export interface DrillRequest {
  scenario: DrillScenarioId;
  targetProvider?: ProviderKind;
  targetAccountId?: string;
  profile?: string;
  preset?: RoutingPreset;
  weight?: TaskWeight;
  trustTier?: TrustTier;
  trafficClass?: TrafficClass;
  respectPlanLimits?: boolean;
}

export interface DrillInput {
  accounts: readonly AccountRecord[];
  request?: Partial<DrillRequest> | unknown;
  trajectories?: Readonly<Record<string, AccountTrajectoryForecast>>;
  observations?: readonly EmpiricalObservation[];
  customModelCatalog?: Readonly<Record<string, ModelSpec>>;
  customBenchmarkPriors?: Readonly<Record<string, Partial<Record<TaskClass, number>>>>;
  guardrailsConfig?: GuardrailsConfig;
  currentSpend?: GuardrailCurrentSpend;
  notificationsConfig?: SafeNotificationsConfig | NotificationsConfig;
  headroom?: DrillHeadroomSignal;
  profiles?: readonly RoutingProfile[];
  respectPlanLimits?: boolean;
  nowMs?: number;
  homeDir?: string;
}

export interface DrillScenarioDescriptor {
  id: DrillScenarioId;
  name: string;
  category: "availability" | "quota" | "auth" | "burst" | "host" | "compliance" | "suite";
  description: string;
  supportsTargetProvider: boolean;
  supportsTargetAccount: boolean;
  builtin: boolean;
}

export interface DrillTaskMatrixEntry {
  taskClass: TaskClass;
  status: DrillTaskOutcomeStatus;
  survived: boolean;
  baselineAccountId: string | null;
  baselineAccountLabel: string | null;
  baselineProvider: ProviderKind | null;
  baselineFamily: ModelFamily | null;
  baselineModelId: string | null;
  baselineScore: number | null;
  failoverAccountId: string | null;
  failoverAccountLabel: string | null;
  failoverProvider: ProviderKind | null;
  failoverFamily: ModelFamily | null;
  failoverModelId: string | null;
  failoverScore: number | null;
  scoreDelta: number | null;
  crossProviderFailover: boolean;
  crossFamilyFailover: boolean;
  usedQualityFloorFallback: boolean;
  primaryReasonCode: string | null;
  detail: string;
}

export interface DrillScenarioResult {
  id: DrillBuiltinScenarioId;
  name: string;
  description: string;
  passed: boolean;
  targetProvider?: ProviderKind;
  targetAccountId?: string;
  affectedAccountIds: string[];
  planLimitedAccountIds: string[];
  totalTaskClasses: number;
  survivedTaskClasses: number;
  unaffectedCount: number;
  failedOverCount: number;
  degradedFloorCount: number;
  downgradedLocalCount: number;
  blockedCount: number;
  survivalRatePct: number;
  weightedSurvivalPct: number;
  crossProviderFailoverCount: number;
  crossFamilyFailoverCount: number;
  findings: string[];
  taskMatrix: DrillTaskMatrixEntry[];
}

export interface DrillSpofEntry {
  id: string;
  kind: DrillSpofKind;
  severity: DrillSpofSeverity;
  scope: string;
  title: string;
  detail: string;
  affectedTaskClasses: TaskClass[];
  affectedAccountIds: string[];
  recommendedCommand: string;
}

export interface DrillNotificationCoverage {
  configured: boolean;
  enabled: boolean;
  totalRules: number;
  enabledRules: number;
  activeChannels: Array<"macos" | "webhook">;
  quietHoursSuppressCritical: boolean;
  coveredCriticalEvents: NotificationEventKind[];
  missingCriticalEvents: NotificationEventKind[];
  hasProactiveWarningCoverage: boolean;
  coveragePct: number;
  readinessPoints: number;
  maxReadinessPoints: number;
}

export interface DrillScoreBreakdown {
  survival: number;
  maxSurvival: 50;
  redundancy: number;
  maxRedundancy: 20;
  spofFreedom: number;
  maxSpofFreedom: 15;
  readiness: number;
  maxReadiness: 15;
}

export interface DrillPoolSummary {
  totalAccounts: number;
  activeAccounts: number;
  faultDomainCount: number;
  providerCount: number;
  providers: ProviderKind[];
  familyCount: number;
  families: ModelFamily[];
  zdrAccountCount: number;
  zdrFaultDomainCount: number;
  localAccountCount: number;
  cloudAccountCount: number;
  sharedPlanGroups: Array<{
    planGroup: string;
    provider: ProviderKind;
    accountIds: string[];
  }>;
  respectPlanLimits: boolean;
  guardrailsEnabled: boolean;
  headroomAdmitted: boolean | null;
}

export interface ResilienceDrillReport {
  schemaVersion: 1;
  executedAt: string;
  scenario: DrillScenarioId;
  preset: RoutingPreset;
  weight: TaskWeight;
  trustTier: TrustTier;
  trafficClass: TrafficClass;
  profile?: string;
  respectPlanLimits: boolean;
  overallScore: number;
  grade: DrillGrade;
  scoreBreakdown: DrillScoreBreakdown;
  poolSummary: DrillPoolSummary;
  scenarios: DrillScenarioResult[];
  spofs: DrillSpofEntry[];
  notificationCoverage: DrillNotificationCoverage;
  recommendedCommands: string[];
  advisories: string[];
}

export interface DrillSummaryProjection {
  executedAt: string;
  scenario: DrillScenarioId;
  overallScore: number;
  grade: DrillGrade;
  scoreBreakdown: {
    survival: number;
    redundancy: number;
    spofFreedom: number;
    readiness: number;
  };
  scenariosRun: number;
  scenariosPassed: number;
  worstScenarioId: DrillBuiltinScenarioId | null;
  worstScenarioSurvivalPct: number | null;
  averageSurvivalPct: number;
  faultDomainCount: number;
  providerCount: number;
  zdrFaultDomainCount: number;
  spofCount: number;
  criticalSpofCount: number;
  notificationCoveragePct: number;
  topSpofs: Array<{
    kind: DrillSpofKind;
    severity: DrillSpofSeverity;
    title: string;
  }>;
  recommendedCommands: string[];
}

export interface DrillExecutiveSummary extends DrillSummaryProjection {
  resilienceScore: number;
  capturedAt: string;
  scenarioCount: number;
  passedScenarioCount: number;
  failedScenarioCount: number;
  survivalRatePct: number;
  spofs: string[];
  coveredTaskClasses: number;
  totalTaskClasses: number;
  alertCoverageOk: boolean;
  alertCoveragePct: number;
  topFindings: string[];
}

const SCENARIO_CATALOG: readonly DrillScenarioDescriptor[] = Object.freeze([
  Object.freeze({
    id: "provider_outage",
    name: "Provider Outage",
    category: "availability",
    description:
      "Simulates a complete upstream outage (circuit_open) across every account on the primary or target provider.",
    supportsTargetProvider: true,
    supportsTargetAccount: true,
    builtin: true,
  }),
  Object.freeze({
    id: "account_exhausted",
    name: "Account Quota Exhausted",
    category: "quota",
    description:
      "Depletes all quota windows on the primary or target account to 0% and verifies failover while honoring shared planGroup plan limits.",
    supportsTargetProvider: true,
    supportsTargetAccount: true,
    builtin: true,
  }),
  Object.freeze({
    id: "auth_expired",
    name: "Authentication Expired",
    category: "auth",
    description:
      "Expires credentials (auth_expired) on the primary OAuth/API account (plus shared host-home siblings on the same provider) to verify auth failover.",
    supportsTargetProvider: true,
    supportsTargetAccount: true,
    builtin: true,
  }),
  Object.freeze({
    id: "rate_limit_storm",
    name: "Rate-Limit Burst Storm",
    category: "burst",
    description:
      "Injects burst throttling and concurrency saturation on the primary fault domain plus burst pressure on secondary cloud pools.",
    supportsTargetProvider: true,
    supportsTargetAccount: true,
    builtin: true,
  }),
  Object.freeze({
    id: "host_memory_pressure",
    name: "Host Memory Pressure",
    category: "host",
    description:
      "Simulates severe host RAM/swap exhaustion deferring local_free inference and heavy local sandboxes to verify cloud failover.",
    supportsTargetProvider: false,
    supportsTargetAccount: false,
    builtin: true,
  }),
  Object.freeze({
    id: "zdr_strict_fallback",
    name: "Strict ZDR Regulated Fallback",
    category: "compliance",
    description:
      "Enforces regulated trustTier and mandatory zeroDataRetention across all 11 canonical task classes to verify compliant fallback depth.",
    supportsTargetProvider: true,
    supportsTargetAccount: true,
    builtin: true,
  }),
  Object.freeze({
    id: "all",
    name: "Full Chaos & Readiness Suite",
    category: "suite",
    description:
      "Runs all 6 built-in failover chaos scenarios across all 11 canonical task classes and computes the composite 0..100 Resilience Score.",
    supportsTargetProvider: true,
    supportsTargetAccount: true,
    builtin: false,
  }),
]);

const SCENARIO_META_BY_ID: ReadonlyMap<DrillScenarioId, DrillScenarioDescriptor> = new Map(
  SCENARIO_CATALOG.map((s) => [s.id, s]),
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const c = Math.max(min, Math.min(max, value));
  return Object.is(c, -0) ? 0 : c;
}

function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const r = Math.round(value * 10_000) / 10_000;
  return Object.is(r, -0) ? 0 : r;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code !== 0x2f && code !== 0x5c) break;
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function safeRealpathSync(target: string | undefined): string | undefined {
  if (typeof target !== "string" || !target.trim()) return undefined;
  try {
    return fs.realpathSync(target);
  } catch {
    return undefined;
  }
}

function extractUsernamesFromPath(dir: string | undefined): string[] {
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
    // Ignore environments without a resolvable temp directory.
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
    .filter((u) => u.length >= 3 && !RESERVED_DRILL_WORDS.has(u.toLowerCase()))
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
 * Linear-time O(n) stripper for all 7-bit CSI/OSC/DCS/SOS/PM/APC/ESC and 8-bit C1
 * (`0x80..0x9f`) escape sequences plus C0/DEL control characters.
 */
function stripDrillAnsiAndControlChars(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        i += 2;
        while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
        while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
        if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
        continue;
      }
      if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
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
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
      if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
      continue;
    }
    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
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
  let out = stripDrillAnsiAndControlChars(raw);

  // Mask any embedded http(s) URLs (preventing webhook URL paths/tokens from ever appearing)
  out = out.replace(HTTP_URL_REGEX, (matched) => maskWebhookUrlForDisplay(matched));

  out = out
    .replace(FILE_URI_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>");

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
    .replace(POSIX_HOME_PATH_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>")
    .replace(PRIVATE_OR_TEMP_PATH_REGEX, "<redacted-path>")
    .replace(FILE_URI_REGEX, "<redacted-path>");

  out = redactPotentialSecrets(out)
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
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

  return out.replace(/\s+/g, " ").trim();
}

/**
 * Scrubs 7-bit/8-bit C1 ANSI & control chars, host paths (`homeDir`, `os.homedir()`, `os.tmpdir()`),
 * `file://` URIs, webhook URL paths, secrets/tokens, emails, UUIDs, opaque IDs, 32+ hex tokens,
 * and bare host OS usernames.
 */
export function scrubDrillText(text: string, homeDir?: string): string {
  return scrubWithContext(text, buildScrubContext(homeDir));
}

function formatSafeDrillKeyForError(rawKey: string, ctx: ScrubContext): string {
  if (
    !SAFE_KEY_DISPLAY_RE.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_CHECK_REGEX.test(rawKey) ||
    HEX_CHECK_REGEX.test(rawKey) ||
    UUID_CHECK_REGEX.test(rawKey) ||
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
  if (
    raw === "." ||
    raw === ".." ||
    raw.includes("..") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("@") ||
    FORBIDDEN_PROTO_KEYS.has(raw) ||
    FORBIDDEN_PROTO_KEYS.has(raw.toLowerCase()) ||
    !SAFE_ACCOUNT_ID_RE.test(raw) ||
    SECRET_CHECK_REGEX.test(raw) ||
    UUID_CHECK_REGEX.test(raw) ||
    HEX_CHECK_REGEX.test(raw) ||
    redactPotentialSecrets(raw) !== raw ||
    containsHostOsUsername(raw, ctx) ||
    scrubWithContext(raw, ctx) !== raw
  ) {
    return false;
  }
  return true;
}

function sanitizeSafeAccountId(raw: unknown, ctx: ScrubContext): string {
  if (typeof raw !== "string") return "redacted-account";
  const cleaned = stripDrillAnsiAndControlChars(raw).trim();
  if (!isSafeAccountIdWithContext(cleaned, ctx)) {
    return "redacted-account";
  }
  return cleaned;
}

function sanitizeSafeModelId(raw: unknown, ctx: ScrubContext): string {
  if (typeof raw !== "string") return "unknown-model";
  const cleaned = stripDrillAnsiAndControlChars(raw).trim();
  if (
    !cleaned ||
    cleaned.startsWith("/") ||
    cleaned.includes("..") ||
    cleaned.includes("\\") ||
    cleaned.includes("@") ||
    /^file:/i.test(cleaned) ||
    SECRET_CHECK_REGEX.test(cleaned) ||
    UUID_CHECK_REGEX.test(cleaned) ||
    HEX_CHECK_REGEX.test(cleaned) ||
    redactPotentialSecrets(cleaned) !== cleaned ||
    containsHostOsUsername(cleaned, ctx) ||
    !SAFE_MODEL_ID_RE.test(cleaned)
  ) {
    return "unknown-model";
  }
  return cleaned;
}

function sanitizeSafeLabel(raw: unknown, fallback: string, ctx: ScrubContext, maxLen = 80): string {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const scrubbed = scrubWithContext(raw, ctx).slice(0, maxLen).trim();
  return scrubbed || fallback;
}

function sanitizeCommandHint(raw: unknown, ctx: ScrubContext): string {
  if (typeof raw !== "string") return DEFAULT_DRILL_COMMAND_HINT;
  const cleaned = scrubWithContext(raw, ctx);
  return ALLOWED_DRILL_COMMAND_HINTS.has(cleaned) ? cleaned : DEFAULT_DRILL_COMMAND_HINT;
}

/**
 * Strictly validates a resilience drill request payload against a closed allowlist.
 * Rejects prototype-pollution, host-path, execution, and unknown keys with zero-PII
 * masked errors. Empty object `{}` defaults to `{ scenario: "all" }`.
 */
export function validateDrillRequest(raw: unknown, homeDir?: string): DrillRequest {
  if (raw === undefined) {
    return { scenario: "all" };
  }
  if (!isPlainObject(raw)) {
    throw new DrillValidationError("Drill request must be a plain JSON object.");
  }

  const ctx = buildScrubContext(homeDir);

  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    const keyLabel = formatSafeDrillKeyForError(key, ctx);
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new DrillValidationError(`Forbidden prototype key ${keyLabel} in drill request.`);
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      throw new DrillValidationError(`Forbidden host-path field ${keyLabel} in drill request.`);
    }
    if (FORBIDDEN_EXEC_KEYS.has(lower)) {
      throw new DrillValidationError(`Forbidden execution field ${keyLabel} in drill request.`);
    }
    if (!ALLOWED_DRILL_REQUEST_KEYS.has(key)) {
      throw new DrillValidationError(
        `Unknown field ${keyLabel} in drill request. Allowed fields: ${[...ALLOWED_DRILL_REQUEST_KEYS].join(", ")}.`,
      );
    }
  }

  let scenario: DrillScenarioId = "all";
  if (raw.scenario !== undefined) {
    if (
      typeof raw.scenario !== "string" ||
      !VALID_SCENARIO_IDS.has(raw.scenario as DrillScenarioId)
    ) {
      throw new DrillValidationError(
        `Invalid 'scenario'. Expected one of: ${DRILL_SCENARIO_IDS.join(", ")}.`,
      );
    }
    scenario = raw.scenario as DrillScenarioId;
  }

  let targetProvider: ProviderKind | undefined;
  if (raw.targetProvider !== undefined) {
    if (
      typeof raw.targetProvider !== "string" ||
      !VALID_PROVIDERS.has(raw.targetProvider as ProviderKind)
    ) {
      throw new DrillValidationError(
        `Invalid 'targetProvider'. Expected one of: ${[...VALID_PROVIDERS].join(", ")}.`,
      );
    }
    targetProvider = raw.targetProvider as ProviderKind;
  }

  let targetAccountId: string | undefined;
  if (raw.targetAccountId !== undefined) {
    if (!isSafeAccountIdWithContext(raw.targetAccountId, ctx)) {
      throw new DrillValidationError(
        "Invalid 'targetAccountId': expected a safe account slug without paths, emails, secrets, UUIDs, or host usernames.",
      );
    }
    targetAccountId = raw.targetAccountId;
  }

  let profile: string | undefined;
  if (raw.profile !== undefined) {
    if (typeof raw.profile !== "string") {
      throw new DrillValidationError("Field 'profile' must be a string.");
    }
    try {
      profile = assertSafeProfileId(raw.profile, homeDir ?? os.homedir());
    } catch (err) {
      throw new DrillValidationError(
        err instanceof Error ? scrubWithContext(err.message, ctx) : "Invalid 'profile' identifier.",
      );
    }
  }

  let preset: RoutingPreset | undefined;
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !VALID_PRESETS.has(raw.preset as RoutingPreset)) {
      throw new DrillValidationError(
        `Invalid 'preset'. Expected one of: ${[...VALID_PRESETS].join(", ")}.`,
      );
    }
    preset = raw.preset as RoutingPreset;
  }

  let weight: TaskWeight | undefined;
  if (raw.weight !== undefined) {
    if (typeof raw.weight !== "string" || !VALID_WEIGHTS.has(raw.weight as TaskWeight)) {
      throw new DrillValidationError(
        `Invalid 'weight'. Expected one of: ${[...VALID_WEIGHTS].join(", ")}.`,
      );
    }
    weight = raw.weight as TaskWeight;
  }

  let trustTier: TrustTier | undefined;
  if (raw.trustTier !== undefined) {
    if (typeof raw.trustTier !== "string" || !VALID_TRUST_TIERS.has(raw.trustTier as TrustTier)) {
      throw new DrillValidationError(
        `Invalid 'trustTier'. Expected one of: ${[...VALID_TRUST_TIERS].join(", ")}.`,
      );
    }
    trustTier = raw.trustTier as TrustTier;
  }

  let trafficClass: TrafficClass | undefined;
  if (raw.trafficClass !== undefined) {
    if (
      typeof raw.trafficClass !== "string" ||
      !VALID_TRAFFIC_CLASSES.has(raw.trafficClass as TrafficClass)
    ) {
      throw new DrillValidationError(
        `Invalid 'trafficClass'. Expected one of: ${[...VALID_TRAFFIC_CLASSES].join(", ")}.`,
      );
    }
    trafficClass = raw.trafficClass as TrafficClass;
  }

  let respectPlanLimits: boolean | undefined;
  if (raw.respectPlanLimits !== undefined) {
    if (typeof raw.respectPlanLimits !== "boolean") {
      throw new DrillValidationError("Field 'respectPlanLimits' must be a boolean.");
    }
    respectPlanLimits = raw.respectPlanLimits;
  }

  return {
    scenario,
    ...(targetProvider !== undefined ? { targetProvider } : {}),
    ...(targetAccountId !== undefined ? { targetAccountId } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(preset !== undefined ? { preset } : {}),
    ...(weight !== undefined ? { weight } : {}),
    ...(trustTier !== undefined ? { trustTier } : {}),
    ...(trafficClass !== undefined ? { trafficClass } : {}),
    ...(respectPlanLimits !== undefined ? { respectPlanLimits } : {}),
  };
}

/**
 * Returns descriptive metadata for all 6 built-in chaos scenarios plus `"all"`.
 */
export function listDrillScenarios(): DrillScenarioDescriptor[] {
  return SCENARIO_CATALOG.map((entry) => ({ ...entry }));
}

function deepCloneQuotaPools(
  pools: AccountRecord["quotaPools"],
): Record<string, AccountQuotaPoolConfig> | undefined {
  if (!pools || typeof pools !== "object") return undefined;
  const cloned: Record<string, AccountQuotaPoolConfig> = {};
  for (const key of Object.keys(pools)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    const cfg = pools[key];
    if (!cfg || typeof cfg !== "object") continue;
    cloned[key] = {
      ...(cfg.label !== undefined ? { label: cfg.label } : {}),
      ...(Array.isArray(cfg.models) ? { models: [...cfg.models] } : {}),
      ...(Array.isArray(cfg.modelPatterns) ? { modelPatterns: [...cfg.modelPatterns] } : {}),
    };
  }
  return cloned;
}

function deepCloneQuotaWindows(windows: readonly QuotaWindow[]): QuotaWindow[] {
  return windows.map((w) => ({
    kind: w.kind,
    ...(w.poolId !== undefined ? { poolId: w.poolId } : {}),
    remainingFraction: w.remainingFraction,
    windowDurationMs: w.windowDurationMs,
    resetsAt: w.resetsAt,
    ...(w.capturedAt !== undefined ? { capturedAt: w.capturedAt } : {}),
    ...(w.remainingUnits !== undefined ? { remainingUnits: w.remainingUnits } : {}),
    ...(w.totalUnits !== undefined ? { totalUnits: w.totalUnits } : {}),
  }));
}

/**
 * Strictly deep-clones an `AccountRecord` (all arrays, nested `quotaPools`, and `quota.windows`)
 * so scenario fault injection can NEVER mutate caller-owned state.
 */
function deepCloneAccountRecord(account: AccountRecord): AccountRecord {
  const clonedQuotaPools = deepCloneQuotaPools(account.quotaPools);
  return {
    id: account.id,
    label: account.label,
    provider: account.provider,
    planName: account.planName,
    ...(account.planGroup !== undefined ? { planGroup: account.planGroup } : {}),
    billingKind: account.billingKind,
    ...(account.adapterKind !== undefined ? { adapterKind: account.adapterKind } : {}),
    ...(account.vaultDir !== undefined ? { vaultDir: account.vaultDir } : {}),
    ...(account.configDir !== undefined ? { configDir: account.configDir } : {}),
    ...(account.useHostHome !== undefined ? { useHostHome: account.useHostHome } : {}),
    ...(clonedQuotaPools !== undefined ? { quotaPools: clonedQuotaPools } : {}),
    ...(account.effortCap !== undefined ? { effortCap: account.effortCap } : {}),
    ...(account.baseUrl !== undefined ? { baseUrl: account.baseUrl } : {}),
    ...(account.apiKeyEnvVar !== undefined ? { apiKeyEnvVar: account.apiKeyEnvVar } : {}),
    ...(account.apiKeySecretRef !== undefined ? { apiKeySecretRef: account.apiKeySecretRef } : {}),
    models: Array.isArray(account.models) ? [...account.models] : [],
    ...(Array.isArray(account.unsupportedModels)
      ? { unsupportedModels: [...account.unsupportedModels] }
      : {}),
    maxConcurrency: account.maxConcurrency,
    activeTasks: account.activeTasks,
    ...(account.minPacingMs !== undefined ? { minPacingMs: account.minPacingMs } : {}),
    zeroDataRetention: account.zeroDataRetention,
    allowedTrustTiers: Array.isArray(account.allowedTrustTiers)
      ? [...account.allowedTrustTiers]
      : [],
    health: account.health,
    reliabilityScore: account.reliabilityScore,
    ...(account.cooldownUntil !== undefined ? { cooldownUntil: account.cooldownUntil } : {}),
    quota: {
      capturedAt: account.quota?.capturedAt ?? new Date(0).toISOString(),
      source: account.quota?.source ?? "mock",
      windows: Array.isArray(account.quota?.windows)
        ? deepCloneQuotaWindows(account.quota.windows)
        : [],
      ...(account.quota?.limitReached !== undefined
        ? { limitReached: account.quota.limitReached }
        : {}),
    },
    ...(account.tokenIssuedAt !== undefined ? { tokenIssuedAt: account.tokenIssuedAt } : {}),
    ...(account.tokenExpiresAt !== undefined ? { tokenExpiresAt: account.tokenExpiresAt } : {}),
    ...(account.lastProbedAt !== undefined ? { lastProbedAt: account.lastProbedAt } : {}),
    ...(account.lastRefreshedAt !== undefined ? { lastRefreshedAt: account.lastRefreshedAt } : {}),
    ...(account.lastHealthMessage !== undefined
      ? { lastHealthMessage: account.lastHealthMessage }
      : {}),
  };
}

function deepCloneAccountPool(accounts: readonly AccountRecord[]): AccountRecord[] {
  return accounts.map(deepCloneAccountRecord);
}

function deepCloneTrajectories(
  trajectories: Readonly<Record<string, AccountTrajectoryForecast>> | undefined,
): Record<string, AccountTrajectoryForecast> | undefined {
  if (!trajectories || typeof trajectories !== "object") return undefined;
  const out: Record<string, AccountTrajectoryForecast> = {};
  for (const accId of Object.keys(trajectories)) {
    if (FORBIDDEN_PROTO_KEYS.has(accId)) continue;
    const traj = trajectories[accId];
    if (!traj || typeof traj !== "object") continue;
    const clonedWindows: AccountTrajectoryForecast["windows"] = {};
    if (traj.windows && typeof traj.windows === "object") {
      for (const wk of Object.keys(traj.windows)) {
        if (FORBIDDEN_PROTO_KEYS.has(wk)) continue;
        const win = traj.windows[wk as keyof typeof traj.windows];
        if (win) {
          clonedWindows[wk as keyof typeof clonedWindows] = { ...win };
        }
      }
    }
    out[accId] = {
      accountId: traj.accountId,
      capturedAt: traj.capturedAt,
      windows: clonedWindows,
    };
  }
  return out;
}

function deepCloneGuardrailsConfig(
  config: GuardrailsConfig | undefined,
): GuardrailsConfig | undefined {
  if (!config || typeof config !== "object") return undefined;
  return {
    schemaVersion: 1,
    enabled: Boolean(config.enabled),
    ...(config.defaultReserveFloorPct !== undefined
      ? { defaultReserveFloorPct: config.defaultReserveFloorPct }
      : {}),
    ...(config.providerReserveFloors !== undefined
      ? { providerReserveFloors: { ...config.providerReserveFloors } }
      : {}),
    ...(config.poolReserveFloors !== undefined
      ? { poolReserveFloors: { ...config.poolReserveFloors } }
      : {}),
    ...(config.softDailyUsd !== undefined ? { softDailyUsd: config.softDailyUsd } : {}),
    ...(config.hardDailyUsd !== undefined ? { hardDailyUsd: config.hardDailyUsd } : {}),
    ...(config.softMonthlyUsd !== undefined ? { softMonthlyUsd: config.softMonthlyUsd } : {}),
    ...(config.hardMonthlyUsd !== undefined ? { hardMonthlyUsd: config.hardMonthlyUsd } : {}),
    onBudgetExceeded: config.onBudgetExceeded,
    ...(config.updatedAt !== undefined ? { updatedAt: config.updatedAt } : {}),
  };
}

function deepCloneObservations(
  observations: readonly EmpiricalObservation[] | undefined,
): EmpiricalObservation[] | undefined {
  if (!Array.isArray(observations)) return undefined;
  return observations.map((obs) => ({ ...obs }));
}

function deepCloneModelCatalog(
  catalog: Readonly<Record<string, ModelSpec>> | undefined,
): Record<string, ModelSpec> | undefined {
  if (!catalog || typeof catalog !== "object") return undefined;
  const out: Record<string, ModelSpec> = {};
  for (const key of Object.keys(catalog)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    const spec = catalog[key];
    if (spec) {
      out[key] = { ...spec, capabilities: [...spec.capabilities] };
    }
  }
  return out;
}

function deepCloneBenchmarkPriors(
  priors: Readonly<Record<string, Partial<Record<TaskClass, number>>>> | undefined,
): Record<string, Partial<Record<TaskClass, number>>> | undefined {
  if (!priors || typeof priors !== "object") return undefined;
  const out: Record<string, Partial<Record<TaskClass, number>>> = {};
  for (const key of Object.keys(priors)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    const entry = priors[key];
    if (entry) {
      out[key] = { ...entry };
    }
  }
  return out;
}

/**
 * Resolves the canonical fault-domain key for an account so accounts sharing
 * the same vendor subscription `planGroup` count as ONE fault domain.
 */
function resolveFaultDomainKey(account: AccountRecord, respectPlanLimits: boolean): string {
  if (account.provider === "local" || account.billingKind === "local_free") {
    return "local:host";
  }
  const explicitGroup = normalizePlanGroup(account.planGroup);
  if (explicitGroup) {
    return `group/${account.provider}/${explicitGroup}`;
  }
  if (account.billingKind === "subscription") {
    if (account.provider === "custom") {
      return `custom/${account.id}`;
    }
    return respectPlanLimits ? `sub/${account.provider}` : `sub/${account.provider}/${account.id}`;
  }
  return `${account.billingKind}/${account.provider}`;
}

function isAccountDispatchableAtBaseline(account: AccountRecord, nowMs: number): boolean {
  const effHealth = effectiveHealthState(account, nowMs);
  if (UNAVAILABLE_HEALTH_STATES.has(effHealth)) return false;
  if (account.maxConcurrency <= 0 || account.activeTasks >= account.maxConcurrency) return false;
  const unsupported = new Set(account.unsupportedModels ?? []);
  const hasSupportedModel = account.models.some((m) => !unsupported.has(m));
  if (!hasSupportedModel) return false;
  if (account.quota.windows.length > 0) {
    const isWindowExhausted = (w: QuotaWindow): boolean => {
      const resetMs = Date.parse(w.resetsAt);
      const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
      return !rolledOver && (!Number.isFinite(w.remainingFraction) || w.remainingFraction <= 0.02);
    };
    const poolGroups = new Map<string, QuotaWindow[]>();
    let hasPoolScoped = false;
    for (const w of account.quota.windows) {
      const pid = typeof w.poolId === "string" && w.poolId.trim() ? w.poolId.trim() : "__default__";
      if (pid !== "__default__") hasPoolScoped = true;
      const list = poolGroups.get(pid);
      if (list) list.push(w);
      else poolGroups.set(pid, [w]);
    }
    if (!hasPoolScoped) {
      if (account.quota.windows.some(isWindowExhausted)) return false;
    } else {
      const anyPoolHealthy = [...poolGroups.values()].some((wins) => !wins.some(isWindowExhausted));
      if (!anyPoolHealthy) return false;
    }
  }
  return true;
}

function isZdrCapableAccount(account: AccountRecord): boolean {
  return (
    account.zeroDataRetention === true &&
    Array.isArray(account.allowedTrustTiers) &&
    account.allowedTrustTiers.includes("regulated")
  );
}

function isLocalAccount(account: AccountRecord): boolean {
  return account.provider === "local" || account.billingKind === "local_free";
}

function buildBaselineRoutingRequest(
  taskClass: TaskClass,
  resolved: {
    preset: RoutingPreset;
    weight: TaskWeight;
    trustTier: TrustTier;
    trafficClass: TrafficClass;
    profile?: RoutingProfile;
    explicitPreset: boolean;
    explicitWeight: boolean;
    explicitTrustTier: boolean;
    explicitTrafficClass: boolean;
  },
): RoutingRequest {
  const base: RoutingRequest = {
    promptSummary: `drill:${taskClass}`,
    taskClass,
    preset: resolved.preset,
    weight: resolved.weight,
    trustTier: resolved.trustTier,
    trafficClass: resolved.trafficClass,
  };
  if (!resolved.profile) {
    return base;
  }
  try {
    return applyProfileToRoutingRequest(base, resolved.profile, {
      preset: resolved.explicitPreset,
      taskClass: true,
      weight: resolved.explicitWeight,
      trustTier: resolved.explicitTrustTier,
      trafficClass: resolved.explicitTrafficClass,
    });
  } catch (err) {
    if (err instanceof ProfileValidationError) {
      throw new DrillValidationError(err.message);
    }
    throw err;
  }
}

function runMatrixRouting(
  pool: AccountRecord[],
  requestsByTaskClass: ReadonlyMap<TaskClass, RoutingRequest>,
  routerOptions: RouterOptions,
  requestTransform?: (req: RoutingRequest) => RoutingRequest,
): Map<TaskClass, RoutingDecision> {
  const decisions = new Map<TaskClass, RoutingDecision>();
  for (const tc of CANONICAL_TASK_CLASSES) {
    const baseReq = requestsByTaskClass.get(tc);
    if (!baseReq) continue;
    const effectiveReq = requestTransform ? requestTransform({ ...baseReq }) : { ...baseReq };
    decisions.set(tc, routeTask(pool, effectiveReq, routerOptions));
  }
  return decisions;
}

function pickPrimaryProvider(
  accounts: readonly AccountRecord[],
  baselineDecisions: ReadonlyMap<TaskClass, RoutingDecision>,
  nowMs: number,
  explicitProvider?: ProviderKind,
  explicitAccountId?: string,
): ProviderKind | undefined {
  if (explicitProvider) return explicitProvider;
  if (explicitAccountId) {
    const found = accounts.find((a) => a.id === explicitAccountId);
    if (found) return found.provider;
  }

  const hitsByProvider = new Map<ProviderKind, number>();
  for (const dec of baselineDecisions.values()) {
    if (dec.selected) {
      hitsByProvider.set(
        dec.selected.provider,
        (hitsByProvider.get(dec.selected.provider) ?? 0) + 1,
      );
    }
  }
  if (hitsByProvider.size > 0) {
    return [...hitsByProvider.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    })[0]?.[0];
  }

  const activeCounts = new Map<ProviderKind, number>();
  for (const acc of accounts) {
    if (isAccountDispatchableAtBaseline(acc, nowMs)) {
      activeCounts.set(acc.provider, (activeCounts.get(acc.provider) ?? 0) + 1);
    }
  }
  if (activeCounts.size > 0) {
    return [...activeCounts.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    })[0]?.[0];
  }

  if (accounts.length > 0) {
    const allCounts = new Map<ProviderKind, number>();
    for (const acc of accounts) {
      allCounts.set(acc.provider, (allCounts.get(acc.provider) ?? 0) + 1);
    }
    return [...allCounts.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    })[0]?.[0];
  }

  return undefined;
}

function pickPrimaryAccount(
  accounts: readonly AccountRecord[],
  baselineDecisions: ReadonlyMap<TaskClass, RoutingDecision>,
  nowMs: number,
  opts: {
    explicitAccountId?: string;
    explicitProvider?: ProviderKind;
    preferNonLocal?: boolean;
  },
): { account: AccountRecord | undefined; matchedExplicit: boolean } {
  if (opts.explicitAccountId) {
    const exact = accounts.find((a) => a.id === opts.explicitAccountId);
    return { account: exact, matchedExplicit: Boolean(exact) };
  }

  const poolSlice = opts.explicitProvider
    ? accounts.filter((a) => a.provider === opts.explicitProvider)
    : accounts;
  if (poolSlice.length === 0) {
    return { account: undefined, matchedExplicit: !opts.explicitProvider };
  }

  const candidates =
    opts.preferNonLocal && poolSlice.some((a) => !isLocalAccount(a))
      ? poolSlice.filter((a) => !isLocalAccount(a))
      : poolSlice;
  const candidateIds = new Set(candidates.map((a) => a.id));

  const hitsByAccount = new Map<string, number>();
  for (const dec of baselineDecisions.values()) {
    if (dec.selected && candidateIds.has(dec.selected.accountId)) {
      hitsByAccount.set(
        dec.selected.accountId,
        (hitsByAccount.get(dec.selected.accountId) ?? 0) + 1,
      );
    }
  }
  if (hitsByAccount.size > 0) {
    const topId = [...hitsByAccount.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    })[0]?.[0];
    return { account: candidates.find((a) => a.id === topId), matchedExplicit: true };
  }

  const active = candidates
    .filter((a) => isAccountDispatchableAtBaseline(a, nowMs))
    .sort((a, b) => {
      if (b.reliabilityScore !== a.reliabilityScore) return b.reliabilityScore - a.reliabilityScore;
      return a.id.localeCompare(b.id);
    });
  if (active.length > 0) {
    return { account: active[0], matchedExplicit: true };
  }

  const sorted = [...candidates].sort((a, b) => a.id.localeCompare(b.id));
  return { account: sorted[0], matchedExplicit: true };
}

function classifyTaskOutcome(
  baseline: RoutingDecision,
  after: RoutingDecision,
): {
  status: DrillTaskOutcomeStatus;
  survived: boolean;
  credit: number;
  crossProviderFailover: boolean;
  crossFamilyFailover: boolean;
  primaryReasonCode: string | null;
  detail: string;
} {
  const baseSel = baseline.selected;
  const afterSel = after.selected;

  if (!afterSel) {
    const reasonCode = after.disqualified[0]?.reasonCode ?? "no_eligible_account";
    const detail = baseSel
      ? `Blocked under fault (${reasonCode}); no failover account remained eligible.`
      : `Unroutable at baseline and under fault (${reasonCode}).`;
    return {
      status: "blocked",
      survived: false,
      credit: 0,
      crossProviderFailover: false,
      crossFamilyFailover: false,
      primaryReasonCode: reasonCode,
      detail,
    };
  }

  const sameAccountAndModel =
    baseSel !== null &&
    afterSel.accountId === baseSel.accountId &&
    afterSel.modelId === baseSel.modelId;
  const crossProviderFailover = baseSel !== null && afterSel.provider !== baseSel.provider;
  const crossFamilyFailover = baseSel !== null && afterSel.family !== baseSel.family;
  const downgradedToLocal =
    afterSel.billingKind === "local_free" &&
    (baseSel === null || baseSel.billingKind !== "local_free");

  if (after.usedQualityFloorFallback && !sameAccountAndModel) {
    return {
      status: "degraded_floor",
      survived: true,
      credit: 0.65,
      crossProviderFailover,
      crossFamilyFailover,
      primaryReasonCode: "quality_floor_relaxed",
      detail: `Survived via ${afterSel.provider}/${afterSel.modelId} with quality floor relaxed.`,
    };
  }

  if (downgradedToLocal) {
    return {
      status: "downgraded_local",
      survived: true,
      credit: 0.85,
      crossProviderFailover,
      crossFamilyFailover,
      primaryReasonCode: null,
      detail: `Downgraded to local_free fallback (${afterSel.modelId}).`,
    };
  }

  if (after.usedQualityFloorFallback) {
    return {
      status: "degraded_floor",
      survived: true,
      credit: 0.65,
      crossProviderFailover,
      crossFamilyFailover,
      primaryReasonCode: "quality_floor_relaxed",
      detail: `Routed on ${afterSel.provider}/${afterSel.modelId} below quality floor.`,
    };
  }

  if (sameAccountAndModel) {
    return {
      status: "unaffected",
      survived: true,
      credit: 1,
      crossProviderFailover: false,
      crossFamilyFailover: false,
      primaryReasonCode: null,
      detail: `Unaffected; stayed on ${afterSel.provider}/${afterSel.modelId}.`,
    };
  }

  const scopeNote = crossProviderFailover
    ? crossFamilyFailover
      ? "cross-provider & cross-family failover"
      : "cross-provider failover"
    : "same-provider failover";
  return {
    status: "failed_over",
    survived: true,
    credit: 1,
    crossProviderFailover,
    crossFamilyFailover,
    primaryReasonCode: null,
    detail: `Survived via ${scopeNote} to ${afterSel.provider}/${afterSel.modelId}.`,
  };
}

function executeSingleScenario(params: {
  scenarioId: DrillBuiltinScenarioId;
  originalAccounts: readonly AccountRecord[];
  baselineDecisions: ReadonlyMap<TaskClass, RoutingDecision>;
  requestsByTaskClass: ReadonlyMap<TaskClass, RoutingRequest>;
  baseRouterOptions: RouterOptions;
  request: DrillRequest;
  respectPlanLimits: boolean;
  headroom?: DrillHeadroomSignal;
  nowMs: number;
  ctx: ScrubContext;
}): DrillScenarioResult {
  const {
    scenarioId,
    originalAccounts,
    baselineDecisions,
    requestsByTaskClass,
    baseRouterOptions,
    request,
    respectPlanLimits,
    headroom,
    nowMs,
    ctx,
  } = params;

  const meta = SCENARIO_META_BY_ID.get(scenarioId);
  const clonedPool = deepCloneAccountPool(originalAccounts);
  const scenarioRouterOptions: RouterOptions = {
    ...baseRouterOptions,
    providerHealthMultipliers: baseRouterOptions.providerHealthMultipliers
      ? { ...baseRouterOptions.providerHealthMultipliers }
      : undefined,
  };

  let targetProvider: ProviderKind | undefined;
  let targetAccountId: string | undefined;
  const affectedIds = new Set<string>();
  const findings: string[] = [];
  let requestTransform: ((req: RoutingRequest) => RoutingRequest) | undefined;

  const cooldown30m = new Date(nowMs + 30 * 60_000).toISOString();
  const cooldown4h = new Date(nowMs + 4 * 3_600_000).toISOString();
  const cooldown15m = new Date(nowMs + 15 * 60_000).toISOString();

  if (scenarioId === "provider_outage") {
    if (request.targetAccountId && !request.targetProvider) {
      const matchedAccount = clonedPool.find((a) => a.id === request.targetAccountId);
      if (!matchedAccount) {
        targetAccountId = request.targetAccountId;
        findings.push("Requested target account was not found in the connected pool.");
      } else {
        targetProvider = matchedAccount.provider;
        targetAccountId = matchedAccount.id;
      }
    } else {
      targetProvider = pickPrimaryProvider(
        clonedPool,
        baselineDecisions,
        nowMs,
        request.targetProvider,
        request.targetAccountId,
      );
    }
    if (targetProvider) {
      const matching = clonedPool.filter((a) => a.provider === targetProvider);
      if (matching.length === 0) {
        findings.push(`No connected accounts found for target provider '${targetProvider}'.`);
      } else {
        for (const acc of matching) {
          acc.health = "circuit_open";
          acc.cooldownUntil = cooldown30m;
          acc.lastHealthMessage = "Simulated provider outage";
          affectedIds.add(acc.id);
        }
        scenarioRouterOptions.providerHealthMultipliers = {
          ...(scenarioRouterOptions.providerHealthMultipliers ?? {}),
          [targetProvider]: 0.1,
        };
      }
    } else if (!request.targetAccountId) {
      findings.push("Pool is empty; no provider available to fault-inject.");
    }
  } else if (scenarioId === "account_exhausted") {
    const picked = pickPrimaryAccount(clonedPool, baselineDecisions, nowMs, {
      explicitAccountId: request.targetAccountId,
      explicitProvider: request.targetProvider,
    });
    if (request.targetAccountId && !picked.matchedExplicit) {
      targetAccountId = request.targetAccountId;
      findings.push("Requested target account was not found in the connected pool.");
    } else if (picked.account) {
      const target = picked.account;
      targetAccountId = target.id;
      targetProvider = target.provider;
      target.health = "throttled_weekly";
      target.cooldownUntil = cooldown4h;
      target.lastHealthMessage = "Simulated quota exhaustion";
      if (target.quota.windows.length === 0) {
        target.quota.windows.push({
          kind: "burst_5h",
          remainingFraction: 0,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: cooldown4h,
        });
      } else {
        for (const w of target.quota.windows) {
          w.remainingFraction = 0;
          w.resetsAt = cooldown4h;
        }
      }
      affectedIds.add(target.id);
    } else if (request.targetProvider && clonedPool.length > 0) {
      targetProvider = request.targetProvider;
      findings.push(`No connected accounts found for target provider '${targetProvider}'.`);
    } else {
      findings.push("Pool is empty; no account available to exhaust.");
    }
  } else if (scenarioId === "auth_expired") {
    if (request.targetProvider && !request.targetAccountId) {
      targetProvider = request.targetProvider;
      const matching = clonedPool.filter((a) => a.provider === targetProvider);
      const nonLocal = matching.filter((a) => !isLocalAccount(a));
      const victims = nonLocal.length > 0 ? nonLocal : matching;
      if (victims.length === 0) {
        findings.push(`No connected accounts found for target provider '${targetProvider}'.`);
      } else {
        for (const acc of victims) {
          acc.health = "auth_expired";
          acc.tokenExpiresAt = new Date(nowMs - 60_000).toISOString();
          acc.lastHealthMessage = "Simulated auth expiration";
          affectedIds.add(acc.id);
        }
      }
    } else {
      const picked = pickPrimaryAccount(clonedPool, baselineDecisions, nowMs, {
        explicitAccountId: request.targetAccountId,
        explicitProvider: request.targetProvider,
        preferNonLocal: true,
      });
      if (request.targetAccountId && !picked.matchedExplicit) {
        targetAccountId = request.targetAccountId;
        findings.push("Requested target account was not found in the connected pool.");
      } else if (picked.account) {
        const target = picked.account;
        targetAccountId = target.id;
        targetProvider = target.provider;
        target.health = "auth_expired";
        target.tokenExpiresAt = new Date(nowMs - 60_000).toISOString();
        target.lastHealthMessage = "Simulated auth expiration";
        affectedIds.add(target.id);
        // Accounts sharing host-home credentials on the same provider expire together.
        if (target.useHostHome === true) {
          for (const sibling of clonedPool) {
            if (
              sibling.id !== target.id &&
              sibling.provider === target.provider &&
              sibling.useHostHome === true
            ) {
              sibling.health = "auth_expired";
              sibling.tokenExpiresAt = new Date(nowMs - 60_000).toISOString();
              sibling.lastHealthMessage = "Simulated shared host-home auth expiration";
              affectedIds.add(sibling.id);
            }
          }
        }
      } else {
        findings.push("Pool is empty; no account available for auth expiry drill.");
      }
    }
  } else if (scenarioId === "rate_limit_storm") {
    const stormTargetProvider = request.targetProvider;
    const stormTargetAccountId = request.targetAccountId;
    if (stormTargetAccountId) {
      targetAccountId = stormTargetAccountId;
      const target = clonedPool.find((a) => a.id === stormTargetAccountId);
      if (!target) {
        findings.push("Requested target account was not found in the connected pool.");
      } else {
        targetProvider = target.provider;
        const targetDomain = resolveFaultDomainKey(target, respectPlanLimits);
        for (const acc of clonedPool) {
          if (
            acc.id === target.id ||
            resolveFaultDomainKey(acc, respectPlanLimits) === targetDomain
          ) {
            acc.health = "throttled_burst";
            acc.cooldownUntil = cooldown15m;
            acc.activeTasks = Math.max(acc.activeTasks, acc.maxConcurrency);
            applyBurstPressureToWindows(acc, 0.01, cooldown15m);
            affectedIds.add(acc.id);
          }
        }
      }
    } else if (stormTargetProvider) {
      targetProvider = stormTargetProvider;
      const matching = clonedPool.filter((a) => a.provider === stormTargetProvider);
      if (matching.length === 0) {
        findings.push(`No connected accounts found for target provider '${stormTargetProvider}'.`);
      } else {
        for (const acc of matching) {
          acc.health = "throttled_burst";
          acc.cooldownUntil = cooldown15m;
          acc.activeTasks = Math.max(acc.activeTasks, acc.maxConcurrency);
          applyBurstPressureToWindows(acc, 0.01, cooldown15m);
          affectedIds.add(acc.id);
        }
      }
    } else {
      const primary = pickPrimaryAccount(clonedPool, baselineDecisions, nowMs, {
        preferNonLocal: true,
      }).account;
      if (!primary) {
        findings.push("Pool is empty; no accounts available for rate-limit storm.");
      } else {
        targetAccountId = primary.id;
        targetProvider = primary.provider;
        const primaryDomain = resolveFaultDomainKey(primary, respectPlanLimits);
        for (const acc of clonedPool) {
          if (isLocalAccount(acc)) continue;
          const domain = resolveFaultDomainKey(acc, respectPlanLimits);
          if (domain === primaryDomain) {
            acc.health = "throttled_burst";
            acc.cooldownUntil = cooldown15m;
            acc.activeTasks = Math.max(acc.activeTasks, acc.maxConcurrency);
            applyBurstPressureToWindows(acc, 0.01, cooldown15m);
            affectedIds.add(acc.id);
          } else if (isAccountDispatchableAtBaseline(acc, nowMs)) {
            acc.activeTasks = Math.max(acc.activeTasks, Math.max(0, acc.maxConcurrency - 1));
            applyBurstPressureToWindows(acc, 0.15, cooldown15m);
            affectedIds.add(acc.id);
          }
        }
      }
    }
  } else if (scenarioId === "host_memory_pressure") {
    const localAccounts = clonedPool.filter(isLocalAccount);
    for (const acc of localAccounts) {
      acc.health = "circuit_open";
      acc.cooldownUntil = cooldown15m;
      acc.lastHealthMessage = "Simulated host memory pressure deferral";
      affectedIds.add(acc.id);
    }
    if (localAccounts.length === 0) {
      findings.push(
        "No local_free inference accounts connected; cloud routing unaffected by local model OOM.",
      );
    }
    if (headroom && headroom.admitted === false) {
      findings.push(
        "Host headroom probe is already constrained before chaos injection; heavy local sandboxes will defer.",
      );
    }
    const heavyTaskCount = [...HEAVY_SANDBOX_TASK_CLASSES].length;
    findings.push(
      `Simulated 6% free RAM / 94% swap pressure defers local_free inference and ${heavyTaskCount} heavy sandbox task classes to cloud/lightweight paths.`,
    );
  } else if (scenarioId === "zdr_strict_fallback") {
    if (request.targetAccountId) {
      targetAccountId = request.targetAccountId;
      const target = clonedPool.find((a) => a.id === request.targetAccountId);
      if (target) {
        targetProvider = target.provider;
        target.health = "circuit_open";
        target.cooldownUntil = cooldown30m;
        affectedIds.add(target.id);
      } else {
        findings.push("Requested target account was not found in the connected pool.");
      }
    } else if (request.targetProvider) {
      targetProvider = request.targetProvider;
      const matching = clonedPool.filter((a) => a.provider === targetProvider);
      if (matching.length === 0) {
        findings.push(`No connected accounts found for target provider '${targetProvider}'.`);
      } else {
        for (const acc of matching) {
          acc.health = "circuit_open";
          acc.cooldownUntil = cooldown30m;
          affectedIds.add(acc.id);
        }
      }
    }
    for (const acc of clonedPool) {
      if (!isZdrCapableAccount(acc)) {
        affectedIds.add(acc.id);
      }
    }
    requestTransform = (req) => ({
      ...req,
      trustTier: "regulated",
      requireZeroDataRetention: true,
    });
  }

  const afterDecisions = runMatrixRouting(
    clonedPool,
    requestsByTaskClass,
    scenarioRouterOptions,
    requestTransform,
  );

  const planLimitedIds = new Set<string>();
  let unaffectedCount = 0;
  let failedOverCount = 0;
  let degradedFloorCount = 0;
  let downgradedLocalCount = 0;
  let blockedCount = 0;
  let crossProviderFailoverCount = 0;
  let crossFamilyFailoverCount = 0;
  let creditSum = 0;
  const taskMatrix: DrillTaskMatrixEntry[] = [];

  for (const tc of CANONICAL_TASK_CLASSES) {
    const baseline = baselineDecisions.get(tc);
    const after = afterDecisions.get(tc);
    if (!baseline || !after) continue;

    for (const dq of after.disqualified) {
      if (dq.reasonCode === "plan_limit_reached") {
        planLimitedIds.add(dq.accountId);
      }
    }

    const outcome = classifyTaskOutcome(baseline, after);
    creditSum += outcome.credit;

    if (outcome.status === "unaffected") unaffectedCount += 1;
    else if (outcome.status === "failed_over") failedOverCount += 1;
    else if (outcome.status === "degraded_floor") degradedFloorCount += 1;
    else if (outcome.status === "downgraded_local") downgradedLocalCount += 1;
    else blockedCount += 1;

    if (outcome.crossProviderFailover) crossProviderFailoverCount += 1;
    if (outcome.crossFamilyFailover) crossFamilyFailoverCount += 1;

    const baseSel = baseline.selected;
    const afterSel = after.selected;
    const baselineScore = baseSel ? round4(baseSel.breakdown.totalScore) : null;
    const failoverScore = afterSel ? round4(afterSel.breakdown.totalScore) : null;
    const scoreDelta =
      baselineScore !== null && failoverScore !== null
        ? round4(failoverScore - baselineScore)
        : null;

    taskMatrix.push({
      taskClass: tc,
      status: outcome.status,
      survived: outcome.survived,
      baselineAccountId: baseSel ? sanitizeSafeAccountId(baseSel.accountId, ctx) : null,
      baselineAccountLabel: baseSel
        ? sanitizeSafeLabel(
            baseSel.accountLabel,
            sanitizeSafeAccountId(baseSel.accountId, ctx),
            ctx,
          )
        : null,
      baselineProvider: baseSel ? baseSel.provider : null,
      baselineFamily: baseSel ? baseSel.family : null,
      baselineModelId: baseSel ? sanitizeSafeModelId(baseSel.modelId, ctx) : null,
      baselineScore,
      failoverAccountId: afterSel ? sanitizeSafeAccountId(afterSel.accountId, ctx) : null,
      failoverAccountLabel: afterSel
        ? sanitizeSafeLabel(
            afterSel.accountLabel,
            sanitizeSafeAccountId(afterSel.accountId, ctx),
            ctx,
          )
        : null,
      failoverProvider: afterSel ? afterSel.provider : null,
      failoverFamily: afterSel ? afterSel.family : null,
      failoverModelId: afterSel ? sanitizeSafeModelId(afterSel.modelId, ctx) : null,
      failoverScore,
      scoreDelta,
      crossProviderFailover: outcome.crossProviderFailover,
      crossFamilyFailover: outcome.crossFamilyFailover,
      usedQualityFloorFallback: after.usedQualityFloorFallback,
      primaryReasonCode: outcome.primaryReasonCode,
      detail: scrubWithContext(outcome.detail, ctx),
    });
  }

  const totalTaskClasses = CANONICAL_TASK_CLASSES.length;
  const survivedTaskClasses = totalTaskClasses - blockedCount;
  const survivalRatePct = round1((survivedTaskClasses / totalTaskClasses) * 100);
  const weightedSurvivalPct = round1((creditSum / totalTaskClasses) * 100);
  const passed = blockedCount === 0;

  if (planLimitedIds.size > 0) {
    findings.push(
      `Plan-limit protection disqualified ${planLimitedIds.size} sibling subscription account(s) sharing the exhausted plan scope.`,
    );
  }
  if (blockedCount > 0) {
    findings.push(
      `${blockedCount} of ${totalTaskClasses} canonical task classes became unroutable during '${scenarioId}'.`,
    );
  } else if (degradedFloorCount > 0) {
    findings.push(
      `All ${totalTaskClasses} task classes survived, but ${degradedFloorCount} required relaxing the quality floor.`,
    );
  } else if (failedOverCount > 0 || downgradedLocalCount > 0) {
    findings.push(
      `All ${totalTaskClasses} task classes survived (${failedOverCount} clean failover, ${downgradedLocalCount} local downgrade, ${crossProviderFailoverCount} cross-provider).`,
    );
  }

  return {
    id: scenarioId,
    name: meta?.name ?? scenarioId,
    description: meta?.description ?? "",
    passed,
    ...(targetProvider !== undefined ? { targetProvider } : {}),
    ...(targetAccountId !== undefined
      ? { targetAccountId: sanitizeSafeAccountId(targetAccountId, ctx) }
      : {}),
    affectedAccountIds: [...affectedIds]
      .map((id) => sanitizeSafeAccountId(id, ctx))
      .sort((a, b) => a.localeCompare(b)),
    planLimitedAccountIds: [...planLimitedIds]
      .map((id) => sanitizeSafeAccountId(id, ctx))
      .sort((a, b) => a.localeCompare(b)),
    totalTaskClasses,
    survivedTaskClasses,
    unaffectedCount,
    failedOverCount,
    degradedFloorCount,
    downgradedLocalCount,
    blockedCount,
    survivalRatePct,
    weightedSurvivalPct,
    crossProviderFailoverCount,
    crossFamilyFailoverCount,
    findings: findings.map((f) => scrubWithContext(f, ctx)),
    taskMatrix,
  };
}

function applyBurstPressureToWindows(
  account: AccountRecord,
  capRemainingFraction: number,
  resetsAt: string,
): void {
  const burstWindows = account.quota.windows.filter((w) => w.kind === "burst_5h");
  if (burstWindows.length === 0) {
    account.quota.windows.push({
      kind: "burst_5h",
      remainingFraction: capRemainingFraction,
      windowDurationMs: 5 * 3_600_000,
      resetsAt,
    });
    return;
  }
  for (const w of burstWindows) {
    w.remainingFraction = Math.min(
      Number.isFinite(w.remainingFraction) ? w.remainingFraction : capRemainingFraction,
      capRemainingFraction,
    );
    w.resetsAt = resetsAt;
  }
}

function evaluateNotificationCoverage(
  rawConfig: SafeNotificationsConfig | NotificationsConfig | undefined,
  homeDir?: string,
): DrillNotificationCoverage {
  if (!rawConfig || typeof rawConfig !== "object") {
    return {
      configured: false,
      enabled: false,
      totalRules: 0,
      enabledRules: 0,
      activeChannels: [],
      quietHoursSuppressCritical: false,
      coveredCriticalEvents: [],
      missingCriticalEvents: [...CRITICAL_NOTIFICATION_EVENTS],
      hasProactiveWarningCoverage: false,
      coveragePct: 0,
      readinessPoints: 0,
      maxReadinessPoints: 8,
    };
  }

  // Project strictly to SafeNotificationsConfig — NEVER read raw webhookUrl.
  const safeCfg = projectSafeNotificationsConfig(rawConfig, homeDir);
  const enabledRules = safeCfg.rules.filter((r) => r.enabled);
  const activeChannelSet = new Set<"macos" | "webhook">();
  if (safeCfg.enabled) {
    for (const r of enabledRules) {
      if (r.channel === "macos" || r.channel === "webhook") {
        activeChannelSet.add(r.channel);
      }
    }
  }
  const activeChannels = [...activeChannelSet].sort((a, b) => a.localeCompare(b));
  const quietHoursSuppressCritical = Boolean(
    safeCfg.enabled &&
      safeCfg.quietHoursUtc?.enabled === true &&
      safeCfg.quietHoursUtc.bypassCritical === false,
  );

  const coveredCritical: NotificationEventKind[] = [];
  const missingCritical: NotificationEventKind[] = [];
  let hasProactiveWarningCoverage = false;

  if (safeCfg.enabled && enabledRules.length > 0) {
    for (const ev of CRITICAL_NOTIFICATION_EVENTS) {
      const matched = enabledRules.some(
        (r) =>
          r.events.includes(ev) &&
          NOTIFICATION_SEVERITY_RANK[r.minSeverity] <= NOTIFICATION_SEVERITY_RANK.critical,
      );
      if (matched) coveredCritical.push(ev);
      else missingCritical.push(ev);
    }
    hasProactiveWarningCoverage = enabledRules.some(
      (r) =>
        NOTIFICATION_SEVERITY_RANK[r.minSeverity] <= NOTIFICATION_SEVERITY_RANK.warning &&
        PROACTIVE_WARNING_EVENTS.some((ev) => r.events.includes(ev)),
    );
  } else {
    missingCritical.push(...CRITICAL_NOTIFICATION_EVENTS);
  }

  const coveragePct = round1((coveredCritical.length / CRITICAL_NOTIFICATION_EVENTS.length) * 100);
  let rawPoints = 0;
  if (safeCfg.enabled && enabledRules.length > 0) {
    rawPoints += (coveredCritical.length / CRITICAL_NOTIFICATION_EVENTS.length) * 6;
    if (hasProactiveWarningCoverage) rawPoints += 1;
    if (!quietHoursSuppressCritical && coveredCritical.length > 0) rawPoints += 1;
  }
  const readinessPoints = clamp(Math.round(rawPoints), 0, 8);

  return {
    configured: true,
    enabled: safeCfg.enabled,
    totalRules: safeCfg.rules.length,
    enabledRules: enabledRules.length,
    activeChannels,
    quietHoursSuppressCritical,
    coveredCriticalEvents: coveredCritical,
    missingCriticalEvents: missingCritical,
    hasProactiveWarningCoverage,
    coveragePct,
    readinessPoints,
    maxReadinessPoints: 8,
  };
}

function analyzePoolAndSpofs(params: {
  accounts: readonly AccountRecord[];
  baselineDecisions: ReadonlyMap<TaskClass, RoutingDecision>;
  respectPlanLimits: boolean;
  guardrailsConfig?: GuardrailsConfig;
  headroom?: DrillHeadroomSignal;
  notificationCoverage: DrillNotificationCoverage;
  customModelCatalog?: Record<string, ModelSpec>;
  nowMs: number;
  ctx: ScrubContext;
}): {
  poolSummary: DrillPoolSummary;
  spofs: DrillSpofEntry[];
  redundancyScore: number;
  spofFreedomScore: number;
  readinessScore: number;
} {
  const {
    accounts,
    baselineDecisions,
    respectPlanLimits,
    guardrailsConfig,
    headroom,
    notificationCoverage,
    customModelCatalog,
    nowMs,
    ctx,
  } = params;

  const activeAccounts = accounts.filter((a) => isAccountDispatchableAtBaseline(a, nowMs));
  const faultDomains = new Set<string>();
  const activeProviders = new Set<ProviderKind>();
  const activeFamilies = new Set<ModelFamily>();
  const zdrAccounts: AccountRecord[] = [];
  const zdrFaultDomains = new Set<string>();
  const localAccounts: AccountRecord[] = [];
  const cloudAccounts: AccountRecord[] = [];

  for (const acc of activeAccounts) {
    const domain = resolveFaultDomainKey(acc, respectPlanLimits);
    faultDomains.add(domain);
    activeProviders.add(acc.provider);
    if (isLocalAccount(acc)) localAccounts.push(acc);
    else cloudAccounts.push(acc);
    if (isZdrCapableAccount(acc)) {
      zdrAccounts.push(acc);
      zdrFaultDomains.add(domain);
    }
    const unsupported = new Set(acc.unsupportedModels ?? []);
    for (const modelId of acc.models) {
      if (unsupported.has(modelId)) continue;
      const spec = lookupModelSpec(modelId, customModelCatalog);
      activeFamilies.add(spec.family);
    }
  }

  // Detect shared planGroups across non-disabled subscription accounts
  const planGroupBuckets = new Map<
    string,
    { planGroup: string; provider: ProviderKind; accountIds: string[] }
  >();
  for (const acc of accounts) {
    if (acc.health === "disabled") continue;
    const pg = normalizePlanGroup(acc.planGroup);
    if (!pg) continue;
    const bucketKey = `${acc.provider}::${pg}`;
    const existing = planGroupBuckets.get(bucketKey);
    const safeId = sanitizeSafeAccountId(acc.id, ctx);
    if (existing) {
      if (!existing.accountIds.includes(safeId)) existing.accountIds.push(safeId);
    } else {
      planGroupBuckets.set(bucketKey, {
        planGroup: sanitizeSafeLabel(pg, "plan-group", ctx, 64),
        provider: acc.provider,
        accountIds: [safeId],
      });
    }
  }
  const sharedPlanGroups = [...planGroupBuckets.values()]
    .filter((b) => b.accountIds.length > 1)
    .map((b) => ({
      ...b,
      accountIds: [...b.accountIds].sort((a, b2) => a.localeCompare(b2)),
    }))
    .sort((a, b) => a.planGroup.localeCompare(b.planGroup));

  const poolSummary: DrillPoolSummary = {
    totalAccounts: accounts.length,
    activeAccounts: activeAccounts.length,
    faultDomainCount: faultDomains.size,
    providerCount: activeProviders.size,
    providers: [...activeProviders].sort((a, b) => a.localeCompare(b)),
    familyCount: activeFamilies.size,
    families: [...activeFamilies].sort((a, b) => a.localeCompare(b)),
    zdrAccountCount: zdrAccounts.length,
    zdrFaultDomainCount: zdrFaultDomains.size,
    localAccountCount: localAccounts.length,
    cloudAccountCount: cloudAccounts.length,
    sharedPlanGroups,
    respectPlanLimits,
    guardrailsEnabled: guardrailsConfig?.enabled === true,
    headroomAdmitted: headroom ? Boolean(headroom.admitted) : null,
  };

  // --- Redundancy Score (0..20) counting shared planGroup as ONE fault domain ---
  let redundancyRaw = 0;
  // Fault domain diversity: 0..8
  if (faultDomains.size >= 3) redundancyRaw += 8;
  else if (faultDomains.size === 2) redundancyRaw += 5;
  else if (faultDomains.size === 1) redundancyRaw += 2;
  // Provider diversity: 0..5
  if (activeProviders.size >= 3) redundancyRaw += 5;
  else if (activeProviders.size === 2) redundancyRaw += 3;
  else if (activeProviders.size === 1) redundancyRaw += 1;
  // Family diversity: 0..3
  if (activeFamilies.size >= 3) redundancyRaw += 3;
  else if (activeFamilies.size === 2) redundancyRaw += 2;
  else if (activeFamilies.size === 1) redundancyRaw += 1;
  // ZDR fault-domain diversity: 0..2
  if (zdrFaultDomains.size >= 2) redundancyRaw += 2;
  else if (zdrFaultDomains.size === 1) redundancyRaw += 1;
  // Hybrid cloud + local resilience: 0..2
  if (cloudAccounts.length > 0 && localAccounts.length > 0) redundancyRaw += 2;
  else if (cloudAccounts.length > 0 || localAccounts.length > 0) redundancyRaw += 1;

  const redundancyScore = clamp(Math.round(redundancyRaw), 0, 20);

  // --- SPOF Detection ---
  const spofs: DrillSpofEntry[] = [];
  const accountById = new Map(accounts.map((a) => [a.id, a]));

  if (activeAccounts.length === 0) {
    spofs.push({
      id: "spof-empty-pool",
      kind: "empty_pool",
      severity: "critical",
      scope: "pool",
      title: "No active dispatchable accounts",
      detail:
        "Zero accounts are currently healthy and dispatchable; all failover scenarios fail until at least one account is connected.",
      affectedTaskClasses: [...CANONICAL_TASK_CLASSES],
      affectedAccountIds: accounts.map((a) => sanitizeSafeAccountId(a.id, ctx)),
      recommendedCommand: "headrace discover --apply",
    });
  } else {
    if (faultDomains.size <= 1) {
      spofs.push({
        id: "spof-single-fault-domain",
        kind: "single_fault_domain",
        severity: "critical",
        scope: "pool",
        title: "Single fault domain across entire pool",
        detail:
          activeAccounts.length > 1
            ? `All ${activeAccounts.length} active accounts collapse into 1 shared fault domain; a single limit or outage halts routing.`
            : "Only 1 active fault domain is connected; any outage, exhaustion, or auth expiry halts all workloads.",
        affectedTaskClasses: [...CANONICAL_TASK_CLASSES],
        affectedAccountIds: activeAccounts.map((a) => sanitizeSafeAccountId(a.id, ctx)),
        recommendedCommand: "headrace discover --apply",
      });
    }

    if (activeProviders.size === 1) {
      const onlyProvider = poolSummary.providers[0] ?? "custom";
      spofs.push({
        id: `spof-single-provider-${onlyProvider}`,
        kind: "single_provider",
        severity: "critical",
        scope: onlyProvider,
        title: `Single-provider dependency (${onlyProvider})`,
        detail: `All active accounts belong to '${onlyProvider}'; a provider-wide outage blocks all 11 canonical task classes.`,
        affectedTaskClasses: [...CANONICAL_TASK_CLASSES],
        affectedAccountIds: activeAccounts.map((a) => sanitizeSafeAccountId(a.id, ctx)),
        recommendedCommand: "headrace discover --apply",
      });
    }

    for (const grp of sharedPlanGroups) {
      const severity: DrillSpofSeverity = faultDomains.size <= 1 ? "high" : "medium";
      spofs.push({
        id: `spof-shared-plan-${grp.provider}-${grp.planGroup.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
        kind: "shared_plan_group",
        severity,
        scope: `${grp.provider}:${grp.planGroup}`,
        title: `Shared planGroup collapses ${grp.accountIds.length} accounts into 1 fault domain`,
        detail: `${grp.accountIds.length} ${grp.provider} accounts share planGroup '${grp.planGroup}' and hit plan limits together when respectPlanLimits is enabled.`,
        affectedTaskClasses: [],
        affectedAccountIds: [...grp.accountIds],
        recommendedCommand: "headrace usage",
      });
    }

    if (activeFamilies.size === 1) {
      const onlyFam = poolSummary.families[0] ?? "open_weights";
      spofs.push({
        id: `spof-single-family-${onlyFam}`,
        kind: "single_family",
        severity: "medium",
        scope: onlyFam,
        title: `Single model family (${onlyFam})`,
        detail: `Only model family '${onlyFam}' is active; cross-family adversarial review and family-isolated fallback are unavailable.`,
        affectedTaskClasses: ["adversarial_code_review"],
        affectedAccountIds: activeAccounts.map((a) => sanitizeSafeAccountId(a.id, ctx)),
        recommendedCommand: "headrace discover --apply",
      });
    }

    if (zdrFaultDomains.size === 0) {
      spofs.push({
        id: "spof-no-zdr",
        kind: "no_zdr_backup",
        severity: "high",
        scope: "compliance",
        title: "No zero-data-retention (ZDR) regulated accounts",
        detail:
          "Zero active accounts satisfy regulated trustTier + zeroDataRetention; strict ZDR workloads will be blocked.",
        affectedTaskClasses: [...CANONICAL_TASK_CLASSES],
        affectedAccountIds: [],
        recommendedCommand: "headrace profiles show regulated-zdr",
      });
    } else if (zdrFaultDomains.size === 1) {
      spofs.push({
        id: "spof-single-zdr-domain",
        kind: "no_zdr_backup",
        severity: "medium",
        scope: "compliance",
        title: "Single ZDR fault domain (no ZDR failover)",
        detail:
          "Only 1 active fault domain supports regulated zero-data-retention traffic; an outage on that domain halts regulated tasks.",
        affectedTaskClasses: [...CANONICAL_TASK_CLASSES],
        affectedAccountIds: zdrAccounts.map((a) => sanitizeSafeAccountId(a.id, ctx)),
        recommendedCommand: "headrace profiles show regulated-zdr",
      });
    }

    if (cloudAccounts.length === 0 && localAccounts.length > 0) {
      spofs.push({
        id: "spof-no-cloud-fallback",
        kind: "no_cloud_fallback",
        severity: "high",
        scope: "local",
        title: "No cloud fallback behind local-only inference",
        detail:
          "Only local_free accounts are active; host memory or swap pressure defers all local inference and leaves 0 routable paths.",
        affectedTaskClasses: [...CANONICAL_TASK_CLASSES],
        affectedAccountIds: localAccounts.map((a) => sanitizeSafeAccountId(a.id, ctx)),
        recommendedCommand: "headrace discover --apply",
      });
    } else if (localAccounts.length === 0 && cloudAccounts.length > 0) {
      spofs.push({
        id: "spof-no-local-fallback",
        kind: "no_local_fallback",
        severity: "low",
        scope: "host",
        title: "No local_free fallback account configured",
        detail:
          "No local_free provider (e.g. Ollama) is connected for zero-cost downgrade during hard spend caps or cloud storms.",
        affectedTaskClasses: [],
        affectedAccountIds: [],
        recommendedCommand: "headrace profiles show local-conserve",
      });
    }

    // Per-TaskClass single-domain bottleneck (only report when overall pool has >= 2 domains)
    if (faultDomains.size >= 2) {
      const spofTaskClasses: TaskClass[] = [];
      for (const tc of CANONICAL_TASK_CLASSES) {
        const dec = baselineDecisions.get(tc);
        if (!dec) continue;
        const aboveFloorDomains = new Set<string>();
        for (const cand of dec.rankedCandidates) {
          if (cand.belowQualityFloor) continue;
          const acc = accountById.get(cand.accountId);
          if (acc) {
            aboveFloorDomains.add(resolveFaultDomainKey(acc, respectPlanLimits));
          }
        }
        if (aboveFloorDomains.size <= 1) {
          spofTaskClasses.push(tc);
        }
      }
      if (spofTaskClasses.length > 0) {
        spofs.push({
          id: "spof-task-class-bottleneck",
          kind: "task_class_spof",
          severity: spofTaskClasses.length >= 4 ? "high" : "medium",
          scope: "task_classes",
          title: `${spofTaskClasses.length} task class(es) depend on <= 1 quality-floor fault domain`,
          detail: `Only 1 or fewer fault domains meet the quality floor for: ${spofTaskClasses.join(", ")}.`,
          affectedTaskClasses: spofTaskClasses,
          affectedAccountIds: [],
          recommendedCommand: "headrace profiles list",
        });
      }
    }
  }

  // Pre-existing degraded / expired / near-expiry accounts
  const authRiskAccounts: string[] = [];
  for (const acc of accounts) {
    if (acc.health === "disabled") continue;
    const effHealth = effectiveHealthState(acc, nowMs);
    const expiresMs = acc.tokenExpiresAt ? Date.parse(acc.tokenExpiresAt) : Number.NaN;
    const expiringSoon = Number.isFinite(expiresMs) && expiresMs - nowMs <= 24 * 3_600_000;
    if (
      effHealth === "auth_expired" ||
      effHealth === "circuit_open" ||
      effHealth === "throttled_weekly" ||
      expiringSoon
    ) {
      authRiskAccounts.push(sanitizeSafeAccountId(acc.id, ctx));
    }
  }
  if (authRiskAccounts.length > 0) {
    spofs.push({
      id: "spof-auth-health-risk",
      kind: "auth_health_risk",
      severity: "high",
      scope: "auth",
      title: `${authRiskAccounts.length} account(s) degraded, expired, or expiring within 24h`,
      detail:
        "Pre-existing unhealthy or expiring accounts reduce effective failover margin before any fault occurs.",
      affectedTaskClasses: [],
      affectedAccountIds: authRiskAccounts.sort((a, b) => a.localeCompare(b)),
      recommendedCommand: "headrace auth guide",
    });
  }

  if (
    !notificationCoverage.enabled ||
    notificationCoverage.missingCriticalEvents.length > 0 ||
    notificationCoverage.quietHoursSuppressCritical
  ) {
    spofs.push({
      id: "spof-alert-coverage",
      kind: "missing_alert_coverage",
      severity: !notificationCoverage.enabled ? "medium" : "low",
      scope: "notifications",
      title: !notificationCoverage.enabled
        ? "Failover alerting notifications are disabled"
        : `Incomplete failover notification coverage (${notificationCoverage.coveragePct}%)`,
      detail: !notificationCoverage.enabled
        ? "Enable persistent notifications so auth expiry, quota exhaustion, and budget breaches alert operators."
        : `Missing critical alert rules for: ${notificationCoverage.missingCriticalEvents.join(", ") || "critical quiet-hours bypass"}.`,
      affectedTaskClasses: [],
      affectedAccountIds: [],
      recommendedCommand: "headrace notify status",
    });
  }

  // --- SPOF Freedom Score (0..15) ---
  let spofFreedomScore = 0;
  if (activeAccounts.length > 0) {
    let penalty = 0;
    for (const spof of spofs) {
      // Alert coverage is scored inside readiness so we do not double-penalize it here.
      if (spof.kind === "missing_alert_coverage") continue;
      if (spof.severity === "critical") penalty += 6;
      else if (spof.severity === "high") penalty += 3;
      else if (spof.severity === "medium") penalty += 2;
      else penalty += 1;
    }
    spofFreedomScore = clamp(15 - penalty, 0, 15);
  }

  // --- Readiness Score (0..15) = Notifications (0..8) + Guardrails (0..4) + Baseline Health/Headroom (0..3) ---
  let guardrailsPoints = 0;
  if (guardrailsConfig?.enabled === true) {
    guardrailsPoints += 2;
    const hasReserveFloor =
      (typeof guardrailsConfig.defaultReserveFloorPct === "number" &&
        guardrailsConfig.defaultReserveFloorPct > 0) ||
      Boolean(
        guardrailsConfig.providerReserveFloors &&
          Object.keys(guardrailsConfig.providerReserveFloors).length > 0,
      ) ||
      Boolean(
        guardrailsConfig.poolReserveFloors &&
          Object.keys(guardrailsConfig.poolReserveFloors).length > 0,
      );
    if (hasReserveFloor) guardrailsPoints += 1;
    const hasBudgetCap =
      (typeof guardrailsConfig.softDailyUsd === "number" && guardrailsConfig.softDailyUsd > 0) ||
      (typeof guardrailsConfig.hardDailyUsd === "number" && guardrailsConfig.hardDailyUsd > 0) ||
      (typeof guardrailsConfig.softMonthlyUsd === "number" &&
        guardrailsConfig.softMonthlyUsd > 0) ||
      (typeof guardrailsConfig.hardMonthlyUsd === "number" && guardrailsConfig.hardMonthlyUsd > 0);
    if (hasBudgetCap) guardrailsPoints += 1;
  }

  let healthHeadroomPoints = 0;
  const nonDisabledAccounts = accounts.filter((a) => a.health !== "disabled");
  if (nonDisabledAccounts.length > 0) {
    const healthyCount = nonDisabledAccounts.filter(
      (a) => effectiveHealthState(a, nowMs) === "healthy",
    ).length;
    const healthyRatio = healthyCount / nonDisabledAccounts.length;
    if (healthyRatio >= 1) healthHeadroomPoints += 2;
    else if (healthyRatio >= 0.5) healthHeadroomPoints += 1;

    if (headroom === undefined || headroom.admitted === true) {
      healthHeadroomPoints += 1;
    }
  }

  const readinessScore = clamp(
    notificationCoverage.readinessPoints + guardrailsPoints + healthHeadroomPoints,
    0,
    15,
  );

  return {
    poolSummary,
    spofs,
    redundancyScore,
    spofFreedomScore,
    readinessScore,
  };
}

function gradeFromScore(score: number): DrillGrade {
  const s = clamp(Math.round(score), 0, 100);
  if (s >= 90) return "A";
  if (s >= 80) return "B";
  if (s >= 70) return "C";
  if (s >= 60) return "D";
  return "F";
}

/**
 * Pure, synchronous, zero-mutation failover chaos & readiness drill engine.
 * Deep-clones every `AccountRecord` before each scenario and never performs disk,
 * network, webhook, or LLM calls.
 */
export function runResilienceDrill(input: DrillInput): ResilienceDrillReport {
  if (!input || typeof input !== "object" || !Array.isArray(input.accounts)) {
    throw new DrillValidationError("DrillInput must include an 'accounts' array.");
  }

  const homeDir = input.homeDir ?? os.homedir();
  const ctx = buildScrubContext(homeDir);
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const executedAt = new Date(nowMs).toISOString();

  const validatedRequest = validateDrillRequest(input.request, homeDir);

  // Resolve optional named RoutingProfile (built-in + caller-supplied user profiles)
  let resolvedProfile: RoutingProfile | undefined;
  if (validatedRequest.profile) {
    const allProfiles = [...BUILTIN_ROUTING_PROFILES, ...(input.profiles ?? [])];
    resolvedProfile = allProfiles.find((p) => p.id === validatedRequest.profile);
    if (!resolvedProfile) {
      throw new DrillValidationError(
        `Routing profile '${validatedRequest.profile}' was not found.`,
      );
    }
  }

  const effectivePreset: RoutingPreset =
    validatedRequest.preset ?? resolvedProfile?.preset ?? "balanced";
  const effectiveWeight: TaskWeight =
    validatedRequest.weight ?? resolvedProfile?.weight ?? "medium";
  const effectiveTrustTier: TrustTier =
    validatedRequest.trustTier ?? resolvedProfile?.trustTier ?? "private";
  const effectiveTrafficClass: TrafficClass =
    validatedRequest.trafficClass ?? resolvedProfile?.trafficClass ?? "interactive";
  const effectiveRespectPlanLimits: boolean =
    validatedRequest.respectPlanLimits ?? input.respectPlanLimits ?? true;

  // Deep-clone immutable inputs once up front so caller state can NEVER be mutated.
  const baselineAccounts = deepCloneAccountPool(input.accounts);
  const clonedTrajectories = deepCloneTrajectories(input.trajectories);
  const clonedGuardrails = deepCloneGuardrailsConfig(input.guardrailsConfig);
  const clonedObservations = deepCloneObservations(input.observations);
  const clonedModelCatalog = deepCloneModelCatalog(input.customModelCatalog);
  const clonedBenchmarkPriors = deepCloneBenchmarkPriors(input.customBenchmarkPriors);
  const clonedSpend: GuardrailCurrentSpend | undefined = input.currentSpend
    ? {
        ...(input.currentSpend.dailyUsd !== undefined
          ? { dailyUsd: input.currentSpend.dailyUsd }
          : {}),
        ...(input.currentSpend.monthlyUsd !== undefined
          ? { monthlyUsd: input.currentSpend.monthlyUsd }
          : {}),
      }
    : undefined;

  // Build baseline requests across all 11 canonical TaskClasses (enforcing monotonic profile rules)
  const requestsByTaskClass = new Map<TaskClass, RoutingRequest>();
  for (const tc of CANONICAL_TASK_CLASSES) {
    requestsByTaskClass.set(
      tc,
      buildBaselineRoutingRequest(tc, {
        preset: effectivePreset,
        weight: effectiveWeight,
        trustTier: effectiveTrustTier,
        trafficClass: effectiveTrafficClass,
        profile: resolvedProfile,
        explicitPreset: validatedRequest.preset !== undefined,
        explicitWeight: validatedRequest.weight !== undefined,
        explicitTrustTier: validatedRequest.trustTier !== undefined,
        explicitTrafficClass: validatedRequest.trafficClass !== undefined,
      }),
    );
  }

  const baseRouterOptions: RouterOptions = {
    nowMs,
    observations: clonedObservations,
    customModelCatalog: clonedModelCatalog,
    customBenchmarkPriors: clonedBenchmarkPriors,
    trajectories: clonedTrajectories,
    respectPlanLimits: effectiveRespectPlanLimits,
    guardrails: clonedGuardrails,
    trafficClass: effectiveTrafficClass,
    currentSpend: clonedSpend,
  };

  // Evaluate baseline routing on clean deep clone
  const baselineDecisions = runMatrixRouting(
    deepCloneAccountPool(baselineAccounts),
    requestsByTaskClass,
    baseRouterOptions,
  );

  const scenariosToRun: readonly DrillBuiltinScenarioId[] =
    validatedRequest.scenario === "all" ? DRILL_BUILTIN_SCENARIOS : [validatedRequest.scenario];

  const scenarioResults: DrillScenarioResult[] = [];
  for (const scenarioId of scenariosToRun) {
    scenarioResults.push(
      executeSingleScenario({
        scenarioId,
        originalAccounts: baselineAccounts,
        baselineDecisions,
        requestsByTaskClass,
        baseRouterOptions,
        request: validatedRequest,
        respectPlanLimits: effectiveRespectPlanLimits,
        headroom: input.headroom,
        nowMs,
        ctx,
      }),
    );
  }

  // Notification coverage via SafeNotificationsConfig projection ONLY
  const notificationCoverage = evaluateNotificationCoverage(input.notificationsConfig, homeDir);

  // Pool topology, SPOFs, and non-survival score components
  const { poolSummary, spofs, redundancyScore, spofFreedomScore, readinessScore } =
    analyzePoolAndSpofs({
      accounts: baselineAccounts,
      baselineDecisions,
      respectPlanLimits: effectiveRespectPlanLimits,
      guardrailsConfig: clonedGuardrails,
      headroom: input.headroom,
      notificationCoverage,
      customModelCatalog: clonedModelCatalog,
      nowMs,
      ctx,
    });

  // Survival score (0..50)
  const avgWeightedSurvivalFraction =
    scenarioResults.length > 0
      ? scenarioResults.reduce((acc, s) => acc + s.weightedSurvivalPct / 100, 0) /
        scenarioResults.length
      : 0;
  const survivalScore = clamp(Math.round(avgWeightedSurvivalFraction * 50), 0, 50);

  const overallScore = clamp(
    survivalScore + redundancyScore + spofFreedomScore + readinessScore,
    0,
    100,
  );
  const grade = gradeFromScore(overallScore);

  // Collect closed-set recommended commands (deduplicated, ordered by SPOF severity)
  const severityRank: Record<DrillSpofSeverity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
  };
  const orderedSpofs = [...spofs].sort((a, b) => {
    const diff = severityRank[a.severity] - severityRank[b.severity];
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });

  const cmdSet = new Set<string>();
  for (const spof of orderedSpofs) {
    const safeCmd = sanitizeCommandHint(spof.recommendedCommand, ctx);
    if (ALLOWED_DRILL_COMMAND_HINTS.has(safeCmd)) {
      cmdSet.add(safeCmd);
    }
  }
  if (!clonedGuardrails?.enabled) {
    cmdSet.add("headrace guardrails show");
  }
  if (cmdSet.size === 0) {
    cmdSet.add("headrace doctor");
  }
  const recommendedCommands = [...cmdSet].filter((c) => ALLOWED_DRILL_COMMAND_HINTS.has(c));

  const advisories: string[] = [];
  if (clonedGuardrails?.enabled) {
    const evalRes = evaluateGuardrails({
      accounts: baselineAccounts,
      config: clonedGuardrails,
      trafficClass: effectiveTrafficClass,
      currentSpend: clonedSpend,
      nowMs,
    });
    if (evalRes.hardBudgetExceeded) {
      advisories.push(
        `Active hard spend guardrail (${evalRes.policy}) restricts non-free failover paths during this drill.`,
      );
    }
  } else {
    advisories.push(
      "Quota reserve floors and spend guardrails are disabled; enable guardrails to protect interactive sessions during storms.",
    );
  }
  if (input.headroom && input.headroom.admitted === false) {
    advisories.push(
      "Host headroom gate currently reports constrained host resources; local inference and heavy sandboxes are at elevated deferral risk.",
    );
  }
  if (!notificationCoverage.enabled) {
    advisories.push(
      "Persistent notifications are disabled; configure macOS or allowlisted webhook rules to receive failover alerts.",
    );
  }
  if (poolSummary.sharedPlanGroups.length > 0) {
    advisories.push(
      `${poolSummary.sharedPlanGroups.length} shared planGroup(s) collapse multiple accounts into single fault domains under plan-limit compliance.`,
    );
  }

  const rawReport: ResilienceDrillReport = {
    schemaVersion: 1,
    executedAt,
    scenario: validatedRequest.scenario,
    preset: effectivePreset,
    weight: effectiveWeight,
    trustTier: effectiveTrustTier,
    trafficClass: effectiveTrafficClass,
    ...(resolvedProfile ? { profile: resolvedProfile.id } : {}),
    respectPlanLimits: effectiveRespectPlanLimits,
    overallScore,
    grade,
    scoreBreakdown: {
      survival: survivalScore,
      maxSurvival: 50,
      redundancy: redundancyScore,
      maxRedundancy: 20,
      spofFreedom: spofFreedomScore,
      maxSpofFreedom: 15,
      readiness: readinessScore,
      maxReadiness: 15,
    },
    poolSummary,
    scenarios: scenarioResults,
    spofs: orderedSpofs,
    notificationCoverage,
    recommendedCommands,
    advisories,
  };

  return projectSafeDrillReport(rawReport, homeDir);
}

/**
 * Projects a `ResilienceDrillReport` into a strictly zero-PII, zero-secret, zero-path,
 * zero-ANSI, and closed-command-validated payload safe for HTTP, JSON, and CLI output.
 */
export function projectSafeDrillReport(
  report: ResilienceDrillReport,
  homeDir?: string,
): ResilienceDrillReport {
  const ctx = buildScrubContext(homeDir);

  const executedMs =
    typeof report.executedAt === "string" ? Date.parse(report.executedAt) : Number.NaN;
  const executedAt = Number.isFinite(executedMs)
    ? new Date(executedMs).toISOString()
    : new Date().toISOString();

  const scenario: DrillScenarioId = VALID_SCENARIO_IDS.has(report.scenario)
    ? report.scenario
    : "all";
  const preset: RoutingPreset = VALID_PRESETS.has(report.preset) ? report.preset : "balanced";
  const weight: TaskWeight = VALID_WEIGHTS.has(report.weight) ? report.weight : "medium";
  const trustTier: TrustTier = VALID_TRUST_TIERS.has(report.trustTier)
    ? report.trustTier
    : "private";
  const trafficClass: TrafficClass = VALID_TRAFFIC_CLASSES.has(report.trafficClass)
    ? report.trafficClass
    : "interactive";

  let safeProfile: string | undefined;
  if (typeof report.profile === "string" && report.profile.trim()) {
    try {
      safeProfile = assertSafeProfileId(report.profile.trim(), homeDir ?? os.homedir());
    } catch {
      safeProfile = undefined;
    }
  }

  const rawBreakdown = report.scoreBreakdown ?? ({} as DrillScoreBreakdown);
  const survival = clamp(Math.round(Number(rawBreakdown.survival ?? 0)), 0, 50);
  const redundancy = clamp(Math.round(Number(rawBreakdown.redundancy ?? 0)), 0, 20);
  const spofFreedom = clamp(Math.round(Number(rawBreakdown.spofFreedom ?? 0)), 0, 15);
  const readiness = clamp(Math.round(Number(rawBreakdown.readiness ?? 0)), 0, 15);
  const overallScore = clamp(
    Math.round(
      typeof report.overallScore === "number" && Number.isFinite(report.overallScore)
        ? report.overallScore
        : survival + redundancy + spofFreedom + readiness,
    ),
    0,
    100,
  );
  const grade: DrillGrade = VALID_GRADES.has(report.grade)
    ? report.grade
    : gradeFromScore(overallScore);

  const rawPool = report.poolSummary ?? ({} as DrillPoolSummary);
  const safeProviders = [
    ...new Set(
      (Array.isArray(rawPool.providers) ? rawPool.providers : []).filter((p): p is ProviderKind =>
        VALID_PROVIDERS.has(p),
      ),
    ),
  ].sort((a, b) => a.localeCompare(b));
  const safeFamilies = [
    ...new Set(
      (Array.isArray(rawPool.families) ? rawPool.families : []).filter((f): f is ModelFamily =>
        VALID_FAMILIES.has(f),
      ),
    ),
  ].sort((a, b) => a.localeCompare(b));
  const safeSharedGroups = (Array.isArray(rawPool.sharedPlanGroups) ? rawPool.sharedPlanGroups : [])
    .filter((g) => g && typeof g === "object")
    .map((g) => ({
      planGroup: sanitizeSafeLabel(g.planGroup, "plan-group", ctx, 64),
      provider: VALID_PROVIDERS.has(g.provider) ? g.provider : ("custom" as ProviderKind),
      accountIds: [
        ...new Set(
          (Array.isArray(g.accountIds) ? g.accountIds : []).map((id) =>
            sanitizeSafeAccountId(id, ctx),
          ),
        ),
      ].sort((a, b) => a.localeCompare(b)),
    }));

  const safeScenarios: DrillScenarioResult[] = (
    Array.isArray(report.scenarios) ? report.scenarios : []
  )
    .filter((s) => s && typeof s === "object" && VALID_BUILTIN_SCENARIO_IDS.has(s.id))
    .map((s) => {
      const safeMatrix: DrillTaskMatrixEntry[] = (Array.isArray(s.taskMatrix) ? s.taskMatrix : [])
        .filter((e) => e && typeof e === "object" && VALID_TASK_CLASSES.has(e.taskClass))
        .map((e) => {
          const status: DrillTaskOutcomeStatus = VALID_OUTCOME_STATUSES.has(e.status)
            ? e.status
            : "blocked";
          const safeBaseScore =
            typeof e.baselineScore === "number" && Number.isFinite(e.baselineScore)
              ? round4(e.baselineScore)
              : null;
          const safeFailScore =
            typeof e.failoverScore === "number" && Number.isFinite(e.failoverScore)
              ? round4(e.failoverScore)
              : null;
          const safeDelta =
            typeof e.scoreDelta === "number" && Number.isFinite(e.scoreDelta)
              ? round4(e.scoreDelta)
              : safeBaseScore !== null && safeFailScore !== null
                ? round4(safeFailScore - safeBaseScore)
                : null;
          const safeReasonCode =
            typeof e.primaryReasonCode === "string" &&
            /^[a-z0-9_]{1,64}$/.test(e.primaryReasonCode.trim())
              ? e.primaryReasonCode.trim()
              : null;

          return {
            taskClass: e.taskClass,
            status,
            survived: Boolean(e.survived) && status !== "blocked",
            baselineAccountId: e.baselineAccountId
              ? sanitizeSafeAccountId(e.baselineAccountId, ctx)
              : null,
            baselineAccountLabel: e.baselineAccountLabel
              ? sanitizeSafeLabel(e.baselineAccountLabel, "redacted-account", ctx)
              : null,
            baselineProvider:
              e.baselineProvider && VALID_PROVIDERS.has(e.baselineProvider)
                ? e.baselineProvider
                : null,
            baselineFamily:
              e.baselineFamily && VALID_FAMILIES.has(e.baselineFamily) ? e.baselineFamily : null,
            baselineModelId: e.baselineModelId ? sanitizeSafeModelId(e.baselineModelId, ctx) : null,
            baselineScore: safeBaseScore,
            failoverAccountId: e.failoverAccountId
              ? sanitizeSafeAccountId(e.failoverAccountId, ctx)
              : null,
            failoverAccountLabel: e.failoverAccountLabel
              ? sanitizeSafeLabel(e.failoverAccountLabel, "redacted-account", ctx)
              : null,
            failoverProvider:
              e.failoverProvider && VALID_PROVIDERS.has(e.failoverProvider)
                ? e.failoverProvider
                : null,
            failoverFamily:
              e.failoverFamily && VALID_FAMILIES.has(e.failoverFamily) ? e.failoverFamily : null,
            failoverModelId: e.failoverModelId ? sanitizeSafeModelId(e.failoverModelId, ctx) : null,
            failoverScore: safeFailScore,
            scoreDelta: safeDelta,
            crossProviderFailover: Boolean(e.crossProviderFailover),
            crossFamilyFailover: Boolean(e.crossFamilyFailover),
            usedQualityFloorFallback: Boolean(e.usedQualityFloorFallback),
            primaryReasonCode: safeReasonCode,
            detail: scrubWithContext(String(e.detail ?? ""), ctx).slice(0, 240),
          };
        });

      const meta = SCENARIO_META_BY_ID.get(s.id);
      return {
        id: s.id,
        name: meta?.name ?? sanitizeSafeLabel(s.name, s.id, ctx, 64),
        description: meta?.description ?? scrubWithContext(String(s.description ?? ""), ctx),
        passed: Boolean(s.passed),
        ...(s.targetProvider && VALID_PROVIDERS.has(s.targetProvider)
          ? { targetProvider: s.targetProvider }
          : {}),
        ...(s.targetAccountId
          ? { targetAccountId: sanitizeSafeAccountId(s.targetAccountId, ctx) }
          : {}),
        affectedAccountIds: [
          ...new Set(
            (Array.isArray(s.affectedAccountIds) ? s.affectedAccountIds : []).map((id) =>
              sanitizeSafeAccountId(id, ctx),
            ),
          ),
        ].sort((a, b) => a.localeCompare(b)),
        planLimitedAccountIds: [
          ...new Set(
            (Array.isArray(s.planLimitedAccountIds) ? s.planLimitedAccountIds : []).map((id) =>
              sanitizeSafeAccountId(id, ctx),
            ),
          ),
        ].sort((a, b) => a.localeCompare(b)),
        totalTaskClasses: nonNegInt(s.totalTaskClasses || safeMatrix.length),
        survivedTaskClasses: nonNegInt(s.survivedTaskClasses),
        unaffectedCount: nonNegInt(s.unaffectedCount),
        failedOverCount: nonNegInt(s.failedOverCount),
        degradedFloorCount: nonNegInt(s.degradedFloorCount),
        downgradedLocalCount: nonNegInt(s.downgradedLocalCount),
        blockedCount: nonNegInt(s.blockedCount),
        survivalRatePct: round1(clamp(Number(s.survivalRatePct ?? 0), 0, 100)),
        weightedSurvivalPct: round1(clamp(Number(s.weightedSurvivalPct ?? 0), 0, 100)),
        crossProviderFailoverCount: nonNegInt(s.crossProviderFailoverCount),
        crossFamilyFailoverCount: nonNegInt(s.crossFamilyFailoverCount),
        findings: (Array.isArray(s.findings) ? s.findings : [])
          .map((f) => scrubWithContext(String(f ?? ""), ctx).slice(0, 240))
          .filter((f) => f.length > 0),
        taskMatrix: safeMatrix,
      };
    });

  const safeSpofs: DrillSpofEntry[] = (Array.isArray(report.spofs) ? report.spofs : [])
    .filter((sp) => sp && typeof sp === "object")
    .map((sp, idx) => {
      const kind: DrillSpofKind = VALID_SPOF_KINDS.has(sp.kind) ? sp.kind : "single_fault_domain";
      const severity: DrillSpofSeverity = VALID_SPOF_SEVERITIES.has(sp.severity)
        ? sp.severity
        : "medium";
      const safeIdRaw = scrubWithContext(String(sp.id ?? ""), ctx)
        .replace(/[^a-zA-Z0-9._-]/g, "-")
        .slice(0, 64);
      return {
        id: safeIdRaw || `spof-${idx + 1}`,
        kind,
        severity,
        scope: sanitizeSafeLabel(sp.scope, "pool", ctx, 64),
        title: scrubWithContext(String(sp.title ?? "Single point of failure"), ctx).slice(0, 140),
        detail: scrubWithContext(String(sp.detail ?? ""), ctx).slice(0, 280),
        affectedTaskClasses: (Array.isArray(sp.affectedTaskClasses)
          ? sp.affectedTaskClasses
          : []
        ).filter((tc): tc is TaskClass => VALID_TASK_CLASSES.has(tc)),
        affectedAccountIds: [
          ...new Set(
            (Array.isArray(sp.affectedAccountIds) ? sp.affectedAccountIds : []).map((id) =>
              sanitizeSafeAccountId(id, ctx),
            ),
          ),
        ].sort((a, b) => a.localeCompare(b)),
        recommendedCommand: sanitizeCommandHint(sp.recommendedCommand, ctx),
      };
    });

  const rawNotif = report.notificationCoverage ?? ({} as DrillNotificationCoverage);
  const validCritSet = new Set<NotificationEventKind>(CRITICAL_NOTIFICATION_EVENTS);
  const safeCovered = [
    ...new Set(
      (Array.isArray(rawNotif.coveredCriticalEvents) ? rawNotif.coveredCriticalEvents : []).filter(
        (ev): ev is NotificationEventKind => validCritSet.has(ev),
      ),
    ),
  ];
  const safeMissing = [
    ...new Set(
      (Array.isArray(rawNotif.missingCriticalEvents) ? rawNotif.missingCriticalEvents : []).filter(
        (ev): ev is NotificationEventKind => validCritSet.has(ev),
      ),
    ),
  ];
  const safeChannels = [
    ...new Set(
      (Array.isArray(rawNotif.activeChannels) ? rawNotif.activeChannels : []).filter(
        (c): c is "macos" | "webhook" => c === "macos" || c === "webhook",
      ),
    ),
  ].sort((a, b) => a.localeCompare(b));

  const safeNotif: DrillNotificationCoverage = {
    configured: Boolean(rawNotif.configured),
    enabled: Boolean(rawNotif.enabled),
    totalRules: nonNegInt(rawNotif.totalRules),
    enabledRules: nonNegInt(rawNotif.enabledRules),
    activeChannels: safeChannels,
    quietHoursSuppressCritical: Boolean(rawNotif.quietHoursSuppressCritical),
    coveredCriticalEvents: safeCovered,
    missingCriticalEvents: safeMissing,
    hasProactiveWarningCoverage: Boolean(rawNotif.hasProactiveWarningCoverage),
    coveragePct: round1(clamp(Number(rawNotif.coveragePct ?? 0), 0, 100)),
    readinessPoints: clamp(Math.round(Number(rawNotif.readinessPoints ?? 0)), 0, 8),
    maxReadinessPoints: 8,
  };

  // Enforce strict closed-set validation on recommendedCommands
  const safeCommands = [
    ...new Set(
      (Array.isArray(report.recommendedCommands) ? report.recommendedCommands : [])
        .map((c) => scrubWithContext(String(c ?? ""), ctx))
        .filter((c) => ALLOWED_DRILL_COMMAND_HINTS.has(c)),
    ),
  ];

  const safeAdvisories = (Array.isArray(report.advisories) ? report.advisories : [])
    .map((a) => scrubWithContext(String(a ?? ""), ctx).slice(0, 260))
    .filter((a) => a.length > 0);

  return {
    schemaVersion: 1,
    executedAt,
    scenario,
    preset,
    weight,
    trustTier,
    trafficClass,
    ...(safeProfile !== undefined ? { profile: safeProfile } : {}),
    respectPlanLimits: Boolean(report.respectPlanLimits),
    overallScore,
    grade,
    scoreBreakdown: {
      survival,
      maxSurvival: 50,
      redundancy,
      maxRedundancy: 20,
      spofFreedom,
      maxSpofFreedom: 15,
      readiness,
      maxReadiness: 15,
    },
    poolSummary: {
      totalAccounts: nonNegInt(rawPool.totalAccounts),
      activeAccounts: nonNegInt(rawPool.activeAccounts),
      faultDomainCount: nonNegInt(rawPool.faultDomainCount),
      providerCount: safeProviders.length,
      providers: safeProviders,
      familyCount: safeFamilies.length,
      families: safeFamilies,
      zdrAccountCount: nonNegInt(rawPool.zdrAccountCount),
      zdrFaultDomainCount: nonNegInt(rawPool.zdrFaultDomainCount),
      localAccountCount: nonNegInt(rawPool.localAccountCount),
      cloudAccountCount: nonNegInt(rawPool.cloudAccountCount),
      sharedPlanGroups: safeSharedGroups,
      respectPlanLimits: Boolean(rawPool.respectPlanLimits),
      guardrailsEnabled: Boolean(rawPool.guardrailsEnabled),
      headroomAdmitted:
        typeof rawPool.headroomAdmitted === "boolean" ? rawPool.headroomAdmitted : null,
    },
    scenarios: safeScenarios,
    spofs: safeSpofs,
    notificationCoverage: safeNotif,
    recommendedCommands: safeCommands,
    advisories: safeAdvisories,
  };
}

const MAX_EXECUTIVE_DRILL_SPOFS = 12;
const MAX_EXECUTIVE_DRILL_FINDINGS = 8;

function summarizeSafeDrillReport(safe: ResilienceDrillReport): DrillSummaryProjection {
  const scenariosRun = safe.scenarios.length;
  const scenariosPassed = safe.scenarios.filter((s) => s.passed).length;

  let worstScenarioId: DrillBuiltinScenarioId | null = null;
  let worstScenarioSurvivalPct: number | null = null;
  let survivalSum = 0;

  for (const sc of safe.scenarios) {
    survivalSum += sc.survivalRatePct;
    if (worstScenarioSurvivalPct === null || sc.survivalRatePct < worstScenarioSurvivalPct) {
      worstScenarioSurvivalPct = sc.survivalRatePct;
      worstScenarioId = sc.id;
    }
  }

  const averageSurvivalPct = scenariosRun > 0 ? round1(survivalSum / scenariosRun) : 0;
  const criticalSpofCount = safe.spofs.filter((s) => s.severity === "critical").length;

  return {
    executedAt: safe.executedAt,
    scenario: safe.scenario,
    overallScore: safe.overallScore,
    grade: safe.grade,
    scoreBreakdown: {
      survival: safe.scoreBreakdown.survival,
      redundancy: safe.scoreBreakdown.redundancy,
      spofFreedom: safe.scoreBreakdown.spofFreedom,
      readiness: safe.scoreBreakdown.readiness,
    },
    scenariosRun,
    scenariosPassed,
    worstScenarioId,
    worstScenarioSurvivalPct,
    averageSurvivalPct,
    faultDomainCount: safe.poolSummary.faultDomainCount,
    providerCount: safe.poolSummary.providerCount,
    zdrFaultDomainCount: safe.poolSummary.zdrFaultDomainCount,
    spofCount: safe.spofs.length,
    criticalSpofCount,
    notificationCoveragePct: safe.notificationCoverage.coveragePct,
    topSpofs: safe.spofs.slice(0, 5).map((s) => ({
      kind: s.kind,
      severity: s.severity,
      title: s.title,
    })),
    recommendedCommands: [...safe.recommendedCommands],
  };
}

/**
 * Projects a compact, zero-PII executive summary from a `ResilienceDrillReport`
 * for inclusion in unified executive reports and overview cards.
 */
export function summarizeDrillForReport(
  report: ResilienceDrillReport,
  homeDir?: string,
): DrillSummaryProjection {
  return summarizeSafeDrillReport(projectSafeDrillReport(report, homeDir));
}

/**
 * Builds the unified zero-PII readiness & executive-report summary shared by
 * Gateway (`drillService.getReadinessSummary`) and CLI/report consumers.
 * Returns a `DrillSummaryProjection & ExecutiveReportDrillSummary`-compatible object.
 */
export function buildExecutiveDrillSummary(
  report: ResilienceDrillReport,
  homeDir?: string,
): DrillExecutiveSummary {
  const safe = projectSafeDrillReport(report, homeDir);
  const projection = summarizeSafeDrillReport(safe);
  const ctx = buildScrubContext(homeDir);

  const totalTaskClasses = safe.scenarios[0]?.totalTaskClasses ?? CANONICAL_TASK_CLASSES.length;
  const coveredTaskClasses =
    safe.scenarios.length > 0
      ? Math.min(
          totalTaskClasses,
          Math.max(
            0,
            Math.round(
              safe.scenarios.reduce((acc, sc) => acc + sc.survivedTaskClasses, 0) /
                safe.scenarios.length,
            ),
          ),
        )
      : 0;

  const spofs = safe.spofs
    .slice(0, MAX_EXECUTIVE_DRILL_SPOFS)
    .map((s) => scrubWithContext(s.title, ctx))
    .filter((s) => s.length > 0);

  const findingCandidates: string[] = [];
  const seenFindings = new Set<string>();
  const pushFinding = (raw: string): void => {
    if (findingCandidates.length >= MAX_EXECUTIVE_DRILL_FINDINGS) return;
    const scrubbed = scrubWithContext(raw, ctx);
    if (!scrubbed || seenFindings.has(scrubbed)) return;
    seenFindings.add(scrubbed);
    findingCandidates.push(scrubbed);
  };

  for (const sc of safe.scenarios) {
    if (!sc.passed) {
      for (const f of sc.findings) pushFinding(f);
    }
  }
  for (const sc of safe.scenarios) {
    if (sc.passed) {
      for (const f of sc.findings) pushFinding(f);
    }
  }
  for (const adv of safe.advisories) {
    pushFinding(adv);
  }

  const alertCoverageOk =
    safe.notificationCoverage.enabled &&
    safe.notificationCoverage.missingCriticalEvents.length === 0 &&
    !safe.notificationCoverage.quietHoursSuppressCritical;

  return {
    ...projection,
    resilienceScore: projection.overallScore,
    grade: projection.grade,
    capturedAt: projection.executedAt,
    scenarioCount: projection.scenariosRun,
    passedScenarioCount: projection.scenariosPassed,
    failedScenarioCount: Math.max(0, projection.scenariosRun - projection.scenariosPassed),
    survivalRatePct: projection.averageSurvivalPct,
    faultDomainCount: projection.faultDomainCount,
    providerCount: projection.providerCount,
    spofCount: projection.spofCount,
    spofs,
    coveredTaskClasses,
    totalTaskClasses,
    alertCoverageOk,
    alertCoveragePct: safe.notificationCoverage.coveragePct,
    scoreBreakdown: { ...projection.scoreBreakdown },
    topFindings: findingCandidates,
  };
}

function padCell(value: string, width: number, align: "left" | "right" = "left"): string {
  const str = value.length > width ? `${value.slice(0, Math.max(1, width - 1))}…` : value;
  return align === "right" ? str.padStart(width, " ") : str.padEnd(width, " ");
}

/**
 * Formats a `ResilienceDrillReport` into clean, zero-ANSI, zero-PII CLI text.
 */
export function formatDrillReportText(report: ResilienceDrillReport, homeDir?: string): string {
  const safe = projectSafeDrillReport(report, homeDir);
  const lines: string[] = [];

  lines.push(`Headrace Failover Chaos & Readiness Drill (scenario: ${safe.scenario})`);
  lines.push("=".repeat(72));
  lines.push(`Resilience Score:  ${safe.overallScore}/100 (Grade ${safe.grade})`);
  lines.push(
    `Score Breakdown:   Survival ${safe.scoreBreakdown.survival}/${safe.scoreBreakdown.maxSurvival} · Redundancy ${safe.scoreBreakdown.redundancy}/${safe.scoreBreakdown.maxRedundancy} · SPOF Freedom ${safe.scoreBreakdown.spofFreedom}/${safe.scoreBreakdown.maxSpofFreedom} · Readiness ${safe.scoreBreakdown.readiness}/${safe.scoreBreakdown.maxReadiness}`,
  );
  lines.push(
    `Pool Topology:     ${safe.poolSummary.activeAccounts}/${safe.poolSummary.totalAccounts} active accounts · ${safe.poolSummary.faultDomainCount} fault domain(s) · ${safe.poolSummary.providerCount} provider(s) · ${safe.poolSummary.zdrFaultDomainCount} ZDR domain(s) · local: ${safe.poolSummary.localAccountCount > 0 ? "yes" : "no"}`,
  );
  lines.push(
    `Config Scope:      preset=${safe.preset} · weight=${safe.weight} · trust=${safe.trustTier} · traffic=${safe.trafficClass} · respectPlanLimits=${safe.respectPlanLimits ? "on" : "off"}${safe.profile ? ` · profile=${safe.profile}` : ""}`,
  );

  const channelsLabel =
    safe.notificationCoverage.activeChannels.length > 0
      ? safe.notificationCoverage.activeChannels.join(", ")
      : "none";
  lines.push(
    `Alert Coverage:    ${safe.notificationCoverage.coveragePct.toFixed(0)}% (${safe.notificationCoverage.coveredCriticalEvents.length}/${CRITICAL_NOTIFICATION_EVENTS.length} critical events · ${safe.notificationCoverage.enabled ? "enabled" : "disabled"} · channels: ${channelsLabel})`,
  );

  if (safe.scenarios.length > 0) {
    lines.push("");
    lines.push("Scenario Results:");
    lines.push(
      `  ${padCell("Scenario", 22)} ${padCell("Result", 6)} ${padCell("Survived", 10, "right")} ${padCell("Rate", 7, "right")} ${padCell("Failover", 9, "right")} ${padCell("Degr/Loc", 9, "right")} ${padCell("Blocked", 7, "right")}`,
    );
    for (const sc of safe.scenarios) {
      const resultTag = sc.passed ? "PASS" : "FAIL";
      const survCol = `${sc.survivedTaskClasses}/${sc.totalTaskClasses}`;
      const rateCol = `${sc.survivalRatePct.toFixed(0)}%`;
      const degrLoc = `${sc.degradedFloorCount}/${sc.downgradedLocalCount}`;
      lines.push(
        `  ${padCell(sc.id, 22)} ${padCell(resultTag, 6)} ${padCell(survCol, 10, "right")} ${padCell(rateCol, 7, "right")} ${padCell(String(sc.failedOverCount), 9, "right")} ${padCell(degrLoc, 9, "right")} ${padCell(String(sc.blockedCount), 7, "right")}`,
      );
      for (const finding of sc.findings) {
        lines.push(`    - ${finding}`);
      }
    }
  }

  if (safe.scenarios.length === 1 && safe.scenarios[0]) {
    const single = safe.scenarios[0];
    lines.push("");
    lines.push(`TaskClass Matrix (${single.id}):`);
    lines.push(
      `  ${padCell("TaskClass", 28)} ${padCell("Status", 17)} ${padCell("Baseline", 18)} Failover`,
    );
    for (const entry of single.taskMatrix) {
      const baseCol = entry.baselineProvider
        ? `${entry.baselineProvider}/${entry.baselineModelId ?? "?"}`
        : "none";
      const failCol = entry.failoverProvider
        ? `${entry.failoverProvider}/${entry.failoverModelId ?? "?"}`
        : "blocked";
      lines.push(
        `  ${padCell(entry.taskClass, 28)} ${padCell(entry.status, 17)} ${padCell(baseCol, 18)} ${failCol}`,
      );
    }
  }

  if (safe.spofs.length > 0) {
    lines.push("");
    lines.push("Single Points of Failure & Readiness Gaps:");
    for (const spof of safe.spofs) {
      lines.push(`  [${spof.severity.toUpperCase()}] (${spof.kind}) ${spof.title}`);
      lines.push(`         ${spof.detail}`);
      lines.push(`         -> ${spof.recommendedCommand}`);
    }
  }

  if (safe.advisories.length > 0) {
    lines.push("");
    lines.push("Advisories:");
    for (const adv of safe.advisories) {
      lines.push(`  - ${adv}`);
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
