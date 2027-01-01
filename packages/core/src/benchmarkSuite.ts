import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeEvalScore, lookupModelSpec } from "./benchmarks.js";
import { computePercentile } from "./calibration.js";
import {
  computePoolTightestRemainingFraction,
  evaluateGuardrails,
  resolveAccountReserveFloor,
} from "./guardrails.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { CANONICAL_TASK_CLASSES } from "./profiles.js";
import type { QuotaReservationBook } from "./quotaReservation.js";
import { hasPoolScopedQuota, normalizePoolId, resolveModelQuotaPool } from "./quotaWindow.js";
import {
  UNAVAILABLE_HEALTH_STATES,
  computeBurstHeadroomScore,
  effectiveHealthState,
  findPlanLimitedProviders,
  resolvePlanLimitScopeKey,
  respectPlanLimitsByDefault,
} from "./router.js";
import type {
  AccountBillingKind,
  AccountRecord,
  AccountTrajectoryForecast,
  AdapterKind,
  EmpiricalObservation,
  GuardrailCurrentSpend,
  GuardrailEvaluationResult,
  GuardrailsConfig,
  ModelFamily,
  ModelSpec,
  ProviderKind,
  TaskClass,
  TaskWeight,
  TrafficClass,
  TrustTier,
} from "./types.js";

export const BENCHMARK_SUITE_IDS = [
  "coding_correctness",
  "architecture_synthesis",
  "fast_triage_latency",
] as const;

export type BuiltinBenchmarkSuiteId = (typeof BENCHMARK_SUITE_IDS)[number];

export const BENCHMARK_ASSERTION_TYPES = [
  "contains",
  "not_contains",
  "json_object",
  "min_chars",
  "max_latency_ms",
] as const;

export const BENCHMARK_TIMEOUT_SEC_MIN = 1;
export const BENCHMARK_TIMEOUT_SEC_MAX = 120;

export type BenchmarkAssertionType = (typeof BENCHMARK_ASSERTION_TYPES)[number];

export const MAX_BENCHMARK_CASES = 25;
export const MAX_BENCHMARK_TARGETS = 12;
export const MAX_BENCHMARK_PROMPT_CHARS = 8_000;
export const MAX_BENCHMARK_SYSTEM_PROMPT_CHARS = 2_000;
export const MAX_BENCHMARK_ASSERTIONS_PER_CASE = 12;
export const MAX_BENCHMARK_ASSERTION_VALUE_CHARS = 512;
export const MAX_BENCHMARK_REQUIRED_KEYS = 20;
export const MAX_BENCHMARK_MIN_CHARS = 100_000;
export const MAX_BENCHMARK_LATENCY_MS = 600_000;
export const DEFAULT_BENCHMARK_MAX_TOKENS = 512;
export const BENCHMARK_MAX_TOKENS_MIN = 16;
export const BENCHMARK_MAX_TOKENS_MAX = 32_768;
export const DEFAULT_BENCHMARK_TARGETS_LIMIT = 4;

const MAX_JSON_INSPECT_NODES = 10_000;
const MAX_SUITE_NAME_CHARS = 120;
const MAX_SUITE_DESCRIPTION_CHARS = 400;
const MAX_CASE_TITLE_CHARS = 120;
const MAX_REQUIRED_KEY_CHARS = 64;

const VALID_SUITE_IDS: ReadonlySet<BuiltinBenchmarkSuiteId> = new Set(BENCHMARK_SUITE_IDS);
const VALID_ASSERTION_TYPES: ReadonlySet<BenchmarkAssertionType> = new Set(
  BENCHMARK_ASSERTION_TYPES,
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
const VALID_BILLING_KINDS: ReadonlySet<AccountBillingKind> = new Set([
  "subscription",
  "prepaid_credits",
  "api_payg",
  "local_free",
]);
const VALID_ADAPTER_KINDS: ReadonlySet<AdapterKind> = new Set([
  "openai_compat",
  "anthropic_compat",
  "codex_cli",
  "claude_cli",
  "gemini_cli",
  "agy_cli",
  "ollama",
  "mock",
]);
const VALID_TRUST_TIERS: ReadonlySet<TrustTier> = new Set(["public", "private", "regulated"]);
const VALID_WEIGHTS: ReadonlySet<TaskWeight> = new Set(["light", "medium", "heavy"]);
const VALID_TRAFFIC_CLASSES: ReadonlySet<TrafficClass> = new Set([
  "interactive",
  "background",
  "swarm",
  "arena",
]);
const VALID_CASE_RUN_STATUSES: ReadonlySet<BenchmarkCaseRunStatus> = new Set([
  "completed",
  "failed",
  "timed_out",
  "skipped",
]);
const VALID_DISQUALIFY_REASONS: ReadonlySet<BenchmarkDisqualifyReason> = new Set([
  "account_not_found",
  "provider_not_found",
  "model_not_found",
  "model_unsupported",
  "health_unavailable",
  "concurrency_full",
  "trust_tier_denied",
  "zero_retention_required",
  "plan_limit_reached",
  "burst_exhausted",
  "guardrail_reserve_floor",
  "guardrail_budget_blocked",
  "duplicate_target",
]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_REGEX_OR_EXEC_KEYS = new Set([
  "regex",
  "regexp",
  "pattern",
  "match",
  "matches",
  "eval",
  "fn",
  "func",
  "function",
  "code",
  "script",
  "command",
  "shell",
  "exec",
  "args",
  "env",
  "hook",
  "hooks",
  "predicate",
  "handler",
]);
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
  "vaultdir",
  "file",
]);

const ALLOWED_PLAN_REQUEST_KEYS = new Set([
  "suiteId",
  "customSuite",
  "targets",
  "maxTargets",
  "maxTokens",
  "trustTier",
  "requireZeroDataRetention",
  "weight",
  "trafficClass",
  "dryRun",
  "recordCalibration",
  "respectPlanLimits",
]);
const ALLOWED_CUSTOM_SUITE_KEYS = new Set([
  "id",
  "name",
  "description",
  "taskClass",
  "defaultMaxTokens",
  "cases",
]);
const ALLOWED_CASE_KEYS = new Set([
  "id",
  "title",
  "prompt",
  "systemPrompt",
  "taskClass",
  "maxTokens",
  "assertions",
]);
const ALLOWED_TARGET_OBJECT_KEYS = new Set(["accountId", "provider", "modelId"]);
const ALLOWED_CONTAINS_ASSERTION_KEYS = new Set(["type", "value", "caseSensitive"]);
const ALLOWED_JSON_ASSERTION_KEYS = new Set(["type", "requiredKeys"]);
const ALLOWED_NUMBER_ASSERTION_KEYS = new Set(["type", "value"]);

const SAFE_SLUG_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_ACCOUNT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SAFE_KEY_DISPLAY_RE = /^[a-zA-Z0-9_.-]{1,40}$/;
const SAFE_JSON_KEY_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const HOST_PATH_PREFIX_RE =
  /^(?:[a-zA-Z]:[\\/]|(?:Users|home|private|var|tmp|etc|opt|usr|root|Volumes|System|Library)\/)/i;

// Strictly linear O(N) scrubbing regexes — zero nested/overlapping quantifiers.
const EMAIL_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
const EMAIL_CHECK_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/;
const HTTP_URL_REGEX = /https?:\/\/[^\s"'`<>|)}]+/gi;
const NON_HTTP_CREDENTIALED_URI_REGEX =
  /((?:postgres(?:ql)?|redis(?:s)?|mongodb(?:\+srv)?|mysql|amqp(?:s)?|wss?):\/\/)[^/\s@]+@/gi;
const FILE_URI_REGEX = /file:\/\/[^\s"'`<>|;,)\]}]+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)\]}!?]+/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)\]}!?]+/gi;
const PRIVATE_OR_TEMP_PATH_REGEX =
  /(?:\/private\/[^\s"'`:,;<>|()[\]{}]+|(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|()[\]{}]+)/gi;
const TILDE_PATH_REGEX = /~\/[^\s"'`<>|;:,)\]}!?]+/g;

const BEARER_INLINE_REGEX = /\bBearer\s+\S{3,}/gi;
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
const HEX_TOKEN_REGEX = /(?<![0-9a-fA-F])[0-9a-fA-F]{32,}/g;

const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key|webhook)/i;
const SECRET_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;
const HEX_CHECK_REGEX = /(?<![0-9a-fA-F])[0-9a-fA-F]{32,}/;
const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED(?:_[A-Z0-9_]+)?|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_BENCHMARK_WORDS = new Set([
  "headrace",
  "benchmark",
  "benchmarks",
  "suite",
  "suites",
  "case",
  "cases",
  "coding",
  "correctness",
  "architecture",
  "synthesis",
  "fast",
  "triage",
  "latency",
  "contains",
  "json",
  "object",
  "chars",
  "target",
  "targets",
  "plan",
  "run",
  "dry",
  "live",
  "calibration",
  "winner",
  "scoreboard",
  "rank",
  "pass",
  "fail",
  "failed",
  "passed",
  "completed",
  "skipped",
  "timed",
  "out",
  "error",
  "quality",
  "score",
  "tokens",
  "cost",
  "usd",
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "ollama",
  "local",
  "custom",
  "open_weights",
  "qwen",
  "llama",
  "deepseek",
  "model",
  "models",
  "account",
  "accounts",
  "provider",
  "providers",
  "subscription",
  "credits",
  "payg",
  "free",
  "public",
  "private",
  "regulated",
  "zdr",
  "light",
  "medium",
  "heavy",
  "interactive",
  "background",
  "swarm",
  "arena",
  "guardrail",
  "guardrails",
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

export class BenchmarkValidationError extends Error {
  readonly statusCode = 400;
  readonly code: string;

  constructor(message: string, code = "BENCHMARK_VALIDATION_ERROR") {
    super(message);
    this.name = "BenchmarkValidationError";
    this.code = code;
  }
}

export interface BenchmarkContainsAssertion {
  type: "contains";
  value: string;
  caseSensitive?: boolean;
}

export interface BenchmarkNotContainsAssertion {
  type: "not_contains";
  value: string;
  caseSensitive?: boolean;
}

export interface BenchmarkJsonObjectAssertion {
  type: "json_object";
  requiredKeys?: string[];
}

export interface BenchmarkMinCharsAssertion {
  type: "min_chars";
  value: number;
}

export interface BenchmarkMaxLatencyMsAssertion {
  type: "max_latency_ms";
  value: number;
}

export type BenchmarkAssertion =
  | BenchmarkContainsAssertion
  | BenchmarkNotContainsAssertion
  | BenchmarkJsonObjectAssertion
  | BenchmarkMinCharsAssertion
  | BenchmarkMaxLatencyMsAssertion;

export interface BenchmarkCaseSpec {
  id: string;
  title: string;
  prompt: string;
  systemPrompt?: string;
  taskClass?: TaskClass;
  maxTokens?: number;
  assertions: BenchmarkAssertion[];
}

export interface BenchmarkSuiteSpec {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  taskClass: TaskClass;
  defaultMaxTokens: number;
  cases: BenchmarkCaseSpec[];
}

export interface BenchmarkSafeCaseSummary {
  id: string;
  title: string;
  taskClass: TaskClass;
  maxTokens: number;
  promptChars: number;
  assertionCount: number;
  assertionTypes: BenchmarkAssertionType[];
}

export interface BenchmarkSuiteSummary {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  taskClass: TaskClass;
  defaultMaxTokens: number;
  caseCount: number;
  totalAssertions: number;
  cases: BenchmarkSafeCaseSummary[];
}

export interface BenchmarkTargetObject {
  accountId?: string;
  provider?: ProviderKind | "ollama";
  modelId?: string;
}

export type BenchmarkTargetInput = string | BenchmarkTargetObject;

export type ParsedBenchmarkTargetKind =
  | "provider"
  | "provider_model"
  | "account"
  | "account_model"
  | "model"
  | "account_or_model";

export interface ParsedBenchmarkTarget {
  raw: string;
  kind: ParsedBenchmarkTargetKind;
  provider?: ProviderKind;
  adapterHint?: "ollama";
  accountId?: string;
  modelId?: string;
  identifier?: string;
}

export type BenchmarkDisqualifyReason =
  | "account_not_found"
  | "provider_not_found"
  | "model_not_found"
  | "model_unsupported"
  | "health_unavailable"
  | "concurrency_full"
  | "trust_tier_denied"
  | "zero_retention_required"
  | "plan_limit_reached"
  | "burst_exhausted"
  | "guardrail_reserve_floor"
  | "guardrail_budget_blocked"
  | "duplicate_target";

export interface ResolvedBenchmarkTarget {
  targetKey: string;
  requestedSpec: string;
  accountId: string;
  accountLabel: string;
  provider: ProviderKind;
  adapterKind?: AdapterKind;
  family: ModelFamily;
  modelId: string;
  poolId?: string;
  billingKind: AccountBillingKind;
  zeroDataRetention: boolean;
  priorEvalScore: number;
  paygBlendedCostPer1M: number;
  estimatedTokens: number;
  estimatedUsd: number;
  estimatedAvoidedPaygUsd: number;
}

export interface DisqualifiedBenchmarkTarget {
  requestedSpec: string;
  accountId?: string;
  accountLabel?: string;
  provider?: ProviderKind;
  modelId?: string;
  reasonCode: BenchmarkDisqualifyReason;
  detail: string;
}

export interface ResolveBenchmarkTargetsOptions {
  taskClass: TaskClass;
  maxTargets?: number;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  weight?: TaskWeight;
  trafficClass?: TrafficClass;
  respectPlanLimits?: boolean;
  estimatedTokensPerTarget?: number;
  customModelCatalog?: Readonly<Record<string, ModelSpec>>;
  customBenchmarkPriors?: Readonly<Record<string, Partial<Record<TaskClass, number>>>>;
  observations?: readonly EmpiricalObservation[];
  trajectories?: Readonly<Record<string, AccountTrajectoryForecast>>;
  guardrailsConfig?: GuardrailsConfig;
  currentSpend?: GuardrailCurrentSpend;
  quotaReservations?: QuotaReservationBook;
  nowMs?: number;
  homeDir?: string;
}

export interface ResolvedBenchmarkTargetBinding {
  targetIndex: number;
  target: ResolvedBenchmarkTarget;
  rawAccountId: string;
  rawModelId: string;
}

export interface ResolveBenchmarkTargetsResult {
  targets: ResolvedBenchmarkTarget[];
  disqualified: DisqualifiedBenchmarkTarget[];
  advisories: string[];
  guardrails?: GuardrailEvaluationResult;
}

export interface PlanBenchmarkRunWithBindingsResult {
  plan: BenchmarkPlan;
  targetBindings: ResolvedBenchmarkTargetBinding[];
}

export interface BenchmarkPlanRequest {
  suiteId?: string;
  customSuite?: unknown;
  targets?: BenchmarkTargetInput[];
  maxTargets?: number;
  maxTokens?: number;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  weight?: TaskWeight;
  trafficClass?: TrafficClass;
  dryRun?: boolean;
  recordCalibration?: boolean;
  respectPlanLimits?: boolean;
}

export interface PlanBenchmarkRunOptions {
  accounts: readonly AccountRecord[];
  request?: BenchmarkPlanRequest | unknown;
  customModelCatalog?: Readonly<Record<string, ModelSpec>>;
  customBenchmarkPriors?: Readonly<Record<string, Partial<Record<TaskClass, number>>>>;
  observations?: readonly EmpiricalObservation[];
  trajectories?: Readonly<Record<string, AccountTrajectoryForecast>>;
  guardrailsConfig?: GuardrailsConfig;
  currentSpend?: GuardrailCurrentSpend;
  quotaReservations?: QuotaReservationBook;
  nowMs?: number;
  homeDir?: string;
}

export interface BenchmarkPlan {
  schemaVersion: 1;
  plannedAt: string;
  suite: BenchmarkSuiteSummary;
  trustTier: TrustTier;
  requireZeroDataRetention: boolean;
  weight: TaskWeight;
  trafficClass: TrafficClass;
  dryRun: boolean;
  recordCalibration: boolean;
  targets: ResolvedBenchmarkTarget[];
  disqualified: DisqualifiedBenchmarkTarget[];
  totalInvocations: number;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  estimatedTotalTokens: number;
  estimatedUsd: number;
  estimatedAvoidedPaygUsd: number;
  guardrailBlocked: boolean;
  guardrailSummary?: string;
  advisories: string[];
}

export interface BenchmarkAssertionOutcome {
  index: number;
  type: BenchmarkAssertionType;
  passed: boolean;
  detail: string;
}

export interface BenchmarkCaseGrade {
  caseId: string;
  taskClass: TaskClass;
  passed: boolean;
  qualityScore: number;
  passedAssertions: number;
  totalAssertions: number;
  latencyMs: number;
  responseChars: number;
  assertionOutcomes: BenchmarkAssertionOutcome[];
}

export type BenchmarkCaseRunStatus = "completed" | "failed" | "timed_out" | "skipped";

export interface BenchmarkCaseResult {
  targetKey: string;
  accountId: string;
  accountLabel?: string;
  provider: ProviderKind;
  family?: ModelFamily;
  modelId: string;
  caseId: string;
  taskClass?: TaskClass;
  status: BenchmarkCaseRunStatus;
  passed: boolean;
  qualityScore: number;
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  estimatedUsd?: number;
  responseChars?: number;
  assertionOutcomes: BenchmarkAssertionOutcome[];
  error?: string;
}

export interface BenchmarkTargetScoreboardEntry {
  rank: number;
  targetKey: string;
  accountId: string;
  accountLabel: string;
  provider: ProviderKind;
  family: ModelFamily;
  modelId: string;
  billingKind: AccountBillingKind;
  totalCases: number;
  completedCases: number;
  passedCases: number;
  failedCases: number;
  timedOutCases: number;
  errorCases: number;
  passRate: number;
  avgQualityScore: number;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  totalTokens: number;
  avgTokensPerCase: number | null;
  estimatedUsd: number;
  winner: boolean;
}

export interface BenchmarkRunWinner {
  targetKey: string;
  accountId: string;
  accountLabel: string;
  provider: ProviderKind;
  modelId: string;
  passRate: number;
  avgQualityScore: number;
  p50LatencyMs: number | null;
}

export interface BenchmarkRunReport {
  schemaVersion: 1;
  generatedAt: string;
  suite: BenchmarkSuiteSummary;
  dryRun: boolean;
  recordCalibration: boolean;
  trustTier: TrustTier;
  requireZeroDataRetention: boolean;
  totalTargets: number;
  totalCases: number;
  totalExecutions: number;
  overallPassRate: number;
  overallAvgQualityScore: number;
  totalTokens: number;
  totalEstimatedUsd: number;
  winner: BenchmarkRunWinner | null;
  scoreboard: BenchmarkTargetScoreboardEntry[];
  caseResults: BenchmarkCaseResult[];
  calibrationObservations: EmpiricalObservation[];
  advisories: string[];
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop && typeof prop === "object" && !Object.isFrozen(prop)) {
        deepFreeze(prop);
      }
    }
  }
  return value;
}

/**
 * Built-in closed-set prompt benchmark suites mapped strictly onto canonical Headrace TaskClass IDs.
 * All assertions are strictly declarative (zero regex, zero dynamic code execution).
 */
export const BUILTIN_BENCHMARK_SUITES: readonly BenchmarkSuiteSpec[] = deepFreeze([
  {
    id: "coding_correctness",
    name: "Coding Correctness",
    description:
      "Deterministic TypeScript implementation and bug-diagnosis prompts verifying structure, safety, and exact contracts.",
    builtin: true,
    taskClass: "backend_implementation",
    defaultMaxTokens: 768,
    cases: [
      {
        id: "cc-rate-limiter",
        title: "Token-Bucket Rate Limiter",
        taskClass: "backend_implementation",
        maxTokens: 768,
        systemPrompt:
          "Return clean, self-contained TypeScript with explicit types and no dynamic code execution.",
        prompt:
          "Write a TypeScript function named allowRequest(state, nowMs, capacity, refillPerSec) implementing a pure token-bucket rate limiter that clamps refilled tokens to capacity and returns { allowed: boolean; nextTokens: number; lastRefillMs: number }.",
        assertions: [
          { type: "contains", value: "function", caseSensitive: false },
          { type: "contains", value: "allowRequest", caseSensitive: true },
          { type: "not_contains", value: "eval(", caseSensitive: false },
          { type: "min_chars", value: 120 },
          { type: "max_latency_ms", value: 30_000 },
        ],
      },
      {
        id: "cc-merge-intervals",
        title: "Deterministic Interval Merger",
        taskClass: "backend_implementation",
        maxTokens: 768,
        systemPrompt: "Return concise, deterministic TypeScript without mutating caller inputs.",
        prompt:
          "Implement a TypeScript function named mergeIntervals(intervals: ReadonlyArray<readonly [number, number]>): Array<[number, number]> that sorts a defensive copy and merges overlapping or touching closed intervals.",
        assertions: [
          { type: "contains", value: "mergeIntervals", caseSensitive: true },
          { type: "contains", value: "return", caseSensitive: false },
          { type: "not_contains", value: "TODO", caseSensitive: true },
          { type: "min_chars", value: 100 },
          { type: "max_latency_ms", value: 30_000 },
        ],
      },
      {
        id: "cc-safe-lookup-bugfix",
        title: "Prototype-Safe Lookup Bugfix JSON",
        taskClass: "bug_triage_debugging",
        maxTokens: 512,
        systemPrompt: "Respond with a single valid JSON object only, with no surrounding prose.",
        prompt:
          'A TypeScript cache lookup uses `if (cache[key]) return cache[key];` and malfunctions when `key` is `"constructor"` or `"toString"`. Return a JSON object with keys `rootCause`, `fix`, and `testCase`.',
        assertions: [
          { type: "json_object", requiredKeys: ["rootCause", "fix", "testCase"] },
          { type: "not_contains", value: "eval(", caseSensitive: false },
          { type: "min_chars", value: 60 },
          { type: "max_latency_ms", value: 30_000 },
        ],
      },
    ],
  },
  {
    id: "architecture_synthesis",
    name: "Architecture Synthesis",
    description:
      "Structured JSON architecture and design trade-off synthesis across failover, pipelines, and zero-downtime migrations.",
    builtin: true,
    taskClass: "architecture_planning",
    defaultMaxTokens: 1024,
    cases: [
      {
        id: "as-failover-design",
        title: "Multi-Region Active-Passive Failover",
        taskClass: "architecture_planning",
        maxTokens: 1024,
        systemPrompt:
          "Respond with a single valid JSON object only, with no markdown prose outside.",
        prompt:
          "Design an active-passive multi-region API failover topology with RPO <= 60s and RTO <= 3m. Return a JSON object with keys `topology`, `tradeoffs`, `failureModes`, and `rollbackPlan`.",
        assertions: [
          {
            type: "json_object",
            requiredKeys: ["topology", "tradeoffs", "failureModes", "rollbackPlan"],
          },
          { type: "min_chars", value: 120 },
          { type: "max_latency_ms", value: 45_000 },
        ],
      },
      {
        id: "as-event-pipeline",
        title: "Idempotent Event Ingestion Pipeline",
        taskClass: "architecture_planning",
        maxTokens: 1024,
        systemPrompt: "Respond with a single valid JSON object only.",
        prompt:
          "Design an at-least-once webhook ingestion pipeline guaranteeing idempotent downstream writes and bounded retry backpressure. Return a JSON object with keys `components`, `idempotencyStrategy`, `backpressure`, and `observability`.",
        assertions: [
          {
            type: "json_object",
            requiredKeys: ["components", "idempotencyStrategy", "backpressure", "observability"],
          },
          { type: "min_chars", value: 120 },
          { type: "max_latency_ms", value: 45_000 },
        ],
      },
      {
        id: "as-zero-downtime-migration",
        title: "Zero-Downtime Expand-Contract Migration",
        taskClass: "architecture_planning",
        maxTokens: 1024,
        systemPrompt: "Respond with a single valid JSON object only.",
        prompt:
          "Design a zero-downtime expand-and-contract migration splitting a composite column into two indexed columns on a live production table without destructive table drops. Return a JSON object with keys `phases`, `compatibility`, `verification`, and `abortCriteria`.",
        assertions: [
          {
            type: "json_object",
            requiredKeys: ["phases", "compatibility", "verification", "abortCriteria"],
          },
          { type: "not_contains", value: "DROP TABLE", caseSensitive: false },
          { type: "min_chars", value: 120 },
          { type: "max_latency_ms", value: 45_000 },
        ],
      },
    ],
  },
  {
    id: "fast_triage_latency",
    name: "Fast Triage & Latency",
    description:
      "Low-latency incident and error triage prompts checking fast response SLAs and strict JSON schema compliance.",
    builtin: true,
    taskClass: "bug_triage_debugging",
    defaultMaxTokens: 256,
    cases: [
      {
        id: "ft-http-429-triage",
        title: "HTTP 429 Burst Throttle Triage",
        taskClass: "bug_triage_debugging",
        maxTokens: 256,
        systemPrompt: "Respond quickly with a compact JSON object only.",
        prompt:
          "Triage this error: `HTTP 429 Too Many Requests; retry-after: 45; upstream burst window exhausted`. Return a JSON object with keys `severity`, `category`, and `immediateAction`.",
        assertions: [
          { type: "json_object", requiredKeys: ["severity", "category", "immediateAction"] },
          { type: "min_chars", value: 30 },
          { type: "max_latency_ms", value: 8_000 },
        ],
      },
      {
        id: "ft-auth-401-triage",
        title: "Expired OAuth 401 Triage",
        taskClass: "bug_triage_debugging",
        maxTokens: 256,
        systemPrompt: "Respond quickly with a compact JSON object only.",
        prompt:
          "Triage this error: `HTTP 401 Unauthorized; invalid_grant: refresh token expired`. Return a JSON object with keys `severity`, `category`, and `immediateAction`.",
        assertions: [
          { type: "json_object", requiredKeys: ["severity", "category", "immediateAction"] },
          { type: "not_contains", value: "ignore", caseSensitive: false },
          { type: "min_chars", value: 30 },
          { type: "max_latency_ms", value: 8_000 },
        ],
      },
      {
        id: "ft-oom-exit-137",
        title: "Container OOM Exit 137 Triage",
        taskClass: "bug_triage_debugging",
        maxTokens: 256,
        systemPrompt: "Respond quickly with a compact JSON object only.",
        prompt:
          "Triage this incident: `worker container terminated with exit code 137 (OOMKilled) during parallel indexing`. Return a JSON object with keys `severity`, `category`, and `immediateAction`.",
        assertions: [
          { type: "json_object", requiredKeys: ["severity", "category", "immediateAction"] },
          { type: "min_chars", value: 30 },
          { type: "max_latency_ms", value: 8_000 },
        ],
      },
    ],
  },
]);

const BUILTIN_SUITE_BY_ID: ReadonlyMap<BuiltinBenchmarkSuiteId, BenchmarkSuiteSpec> = new Map(
  BUILTIN_BENCHMARK_SUITES.map((s) => [s.id as BuiltinBenchmarkSuiteId, s]),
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

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const r = Math.round(value * 100) / 100;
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

/**
 * Linear-time backward while loop trimming trailing `/` and `\` characters (zero ReDoS).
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
 * Linear-time backward while loop splitting trailing punctuation (and unmatched `]`)
 * from matched URLs/URIs while preserving IPv6 brackets `[::1]` and `[redacted-url]` (zero ReDoS).
 */
function splitTrailingUrlPunctuation(matched: string): { core: string; trailing: string } {
  let openBrackets = 0;
  let closeBrackets = 0;
  for (let i = 0; i < matched.length; i += 1) {
    const c = matched.charCodeAt(i);
    if (c === 0x5b) openBrackets += 1;
    else if (c === 0x5d) closeBrackets += 1;
  }

  let end = matched.length;
  while (end > 0) {
    const code = matched.charCodeAt(end - 1);
    if (code === 0x5d) {
      if (closeBrackets > openBrackets) {
        closeBrackets -= 1;
        end -= 1;
        continue;
      }
      break;
    }
    if (
      code !== 0x2e &&
      code !== 0x3a &&
      code !== 0x2c &&
      code !== 0x3b &&
      code !== 0x21 &&
      code !== 0x3f
    ) {
      break;
    }
    end -= 1;
  }
  if (end === matched.length) {
    return { core: matched, trailing: "" };
  }
  return { core: matched.slice(0, end), trailing: matched.slice(end) };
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
    .filter((u) => u.length >= 3 && !RESERVED_BENCHMARK_WORDS.has(u.toLowerCase()))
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
 * Linear-time O(N) stripper for 7-bit CSI/OSC/DCS/SOS/PM/APC/ESC and 8-bit C1
 * (`0x80..0x9f`) escape sequences plus C0/DEL control characters.
 */
function stripBenchmarkAnsiAndControlChars(raw: string): string {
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

function containsControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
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

function maskUrlLinear(matched: string): string {
  const { core, trailing } = splitTrailingUrlPunctuation(matched);
  try {
    const parsed = new URL(core);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return `${parsed.protocol}//${parsed.host}/[redacted-url]${trailing}`;
    }
    if (parsed.pathname && parsed.pathname !== "/") {
      return `${parsed.protocol}//${parsed.host}/[redacted-url]${trailing}`;
    }
    return `${parsed.protocol}//${parsed.host}${trailing}`;
  } catch {
    return `[redacted-url]${trailing}`;
  }
}

function scrubWithContext(raw: string, ctx: ScrubContext): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripBenchmarkAnsiAndControlChars(raw);

  out = out.replace(HTTP_URL_REGEX, (matched) => maskUrlLinear(matched));
  out = out.replace(NON_HTTP_CREDENTIALED_URI_REGEX, "$1[REDACTED]@");
  out = out.replace(FILE_URI_REGEX, (matched) => {
    const { trailing } = splitTrailingUrlPunctuation(matched);
    return `<redacted-path>${trailing}`;
  });
  out = out.replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>");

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
    .replace(TILDE_PATH_REGEX, "<redacted-path>");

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

  return out.replace(/\s+/g, " ").trim();
}

/**
 * Linear O(N) text scrubber removing ANSI/C1/C0 escape sequences, host paths, URLs,
 * secrets/tokens, emails, UUIDs, opaque IDs, 32+ hex strings, and host OS usernames.
 */
export function scrubBenchmarkText(text: string, homeDir?: string): string {
  return scrubWithContext(text, buildScrubContext(homeDir));
}

function formatSafeKeyForError(rawKey: string, ctx: ScrubContext): string {
  if (
    !SAFE_KEY_DISPLAY_RE.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_CHECK_REGEX.test(rawKey) ||
    EMAIL_CHECK_REGEX.test(rawKey) ||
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

function hasForbiddenProtoSegment(value: string): boolean {
  const lower = value.toLowerCase();
  if (FORBIDDEN_PROTO_KEYS.has(lower)) return true;
  for (const segment of lower.split(/[:/]/)) {
    if (FORBIDDEN_PROTO_KEYS.has(segment)) return true;
  }
  return false;
}

function isSafeModelIdWithContext(raw: unknown, ctx: ScrubContext): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || trimmed.length > 128) return false;
  if (
    trimmed === "." ||
    trimmed === ".." ||
    hasForbiddenProtoSegment(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith(":") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(":") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("://") ||
    trimmed.includes("\\") ||
    trimmed.includes("@") ||
    /^file:/i.test(trimmed) ||
    HOST_PATH_PREFIX_RE.test(trimmed) ||
    !SAFE_MODEL_ID_RE.test(trimmed)
  ) {
    return false;
  }
  let slashCount = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) === 0x2f) slashCount += 1;
  }
  if (slashCount > 3) return false;
  if (
    EMAIL_CHECK_REGEX.test(trimmed) ||
    SECRET_CHECK_REGEX.test(trimmed) ||
    UUID_CHECK_REGEX.test(trimmed) ||
    HEX_CHECK_REGEX.test(trimmed) ||
    redactPotentialSecrets(trimmed) !== trimmed ||
    containsHostOsUsername(trimmed, ctx)
  ) {
    return false;
  }
  return true;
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
    hasForbiddenProtoSegment(raw) ||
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

function isSafeSlugId(raw: unknown, ctx: ScrubContext): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || trimmed.length > 64) return false;
  if (
    trimmed === "." ||
    trimmed === ".." ||
    FORBIDDEN_PROTO_KEYS.has(trimmed) ||
    FORBIDDEN_PROTO_KEYS.has(trimmed.toLowerCase()) ||
    !SAFE_SLUG_ID_RE.test(trimmed) ||
    SECRET_CHECK_REGEX.test(trimmed) ||
    UUID_CHECK_REGEX.test(trimmed) ||
    HEX_CHECK_REGEX.test(trimmed) ||
    containsHostOsUsername(trimmed, ctx)
  ) {
    return false;
  }
  return true;
}

function sanitizeSafeAccountId(raw: unknown, ctx: ScrubContext): string {
  if (typeof raw !== "string") return "redacted-account";
  const cleaned = stripBenchmarkAnsiAndControlChars(raw).trim();
  return isSafeAccountIdWithContext(cleaned, ctx) ? cleaned : "redacted-account";
}

function sanitizeSafeModelId(raw: unknown, ctx: ScrubContext): string {
  if (typeof raw !== "string") return "unknown-model";
  const cleaned = stripBenchmarkAnsiAndControlChars(raw).trim();
  return isSafeModelIdWithContext(cleaned, ctx) ? cleaned : "unknown-model";
}

function sanitizeSafeSlugId(raw: unknown, fallback: string, ctx: ScrubContext): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = stripBenchmarkAnsiAndControlChars(raw).trim();
  return isSafeSlugId(cleaned, ctx) ? cleaned : fallback;
}

function sanitizeSafeTargetSpec(raw: unknown, ctx: ScrubContext): string {
  if (typeof raw !== "string") return "redacted-target";
  const cleaned = stripBenchmarkAnsiAndControlChars(raw).trim();
  if (isSafeModelIdWithContext(cleaned, ctx) || isSafeAccountIdWithContext(cleaned, ctx)) {
    return cleaned;
  }
  const scrubbed = scrubWithContext(cleaned, ctx).slice(0, 128).trim();
  return scrubbed || "redacted-target";
}

function sanitizeSafeLabel(raw: unknown, fallback: string, ctx: ScrubContext, maxLen = 80): string {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const scrubbed = scrubWithContext(raw, ctx).slice(0, maxLen).trim();
  return scrubbed || fallback;
}

function assertCleanObjectKeys(
  raw: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  contextLabel: string,
  ctx: ScrubContext,
): void {
  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    const keyLabel = formatSafeKeyForError(key, ctx);
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new BenchmarkValidationError(
        `Forbidden prototype key ${keyLabel} in ${contextLabel}.`,
        "BENCHMARK_FORBIDDEN_KEY",
      );
    }
    if (FORBIDDEN_REGEX_OR_EXEC_KEYS.has(lower)) {
      throw new BenchmarkValidationError(
        `Forbidden dynamic or regex field ${keyLabel} in ${contextLabel}. Only declarative assertions are permitted.`,
        "BENCHMARK_FORBIDDEN_FIELD",
      );
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      throw new BenchmarkValidationError(
        `Forbidden host-path field ${keyLabel} in ${contextLabel}.`,
        "BENCHMARK_FORBIDDEN_FIELD",
      );
    }
    if (!allowedKeys.has(key)) {
      throw new BenchmarkValidationError(
        `Unknown field ${keyLabel} in ${contextLabel}. Allowed fields: ${[...allowedKeys].join(", ")}.`,
        "BENCHMARK_UNKNOWN_FIELD",
      );
    }
  }
}

function cloneAssertion(a: BenchmarkAssertion): BenchmarkAssertion {
  if (a.type === "json_object") {
    return a.requiredKeys
      ? { type: "json_object", requiredKeys: [...a.requiredKeys] }
      : { type: "json_object" };
  }
  return { ...a };
}

function cloneSuiteSpec(suite: BenchmarkSuiteSpec): BenchmarkSuiteSpec {
  return {
    id: suite.id,
    name: suite.name,
    description: suite.description,
    builtin: suite.builtin,
    taskClass: suite.taskClass,
    defaultMaxTokens: suite.defaultMaxTokens,
    cases: suite.cases.map((c) => ({
      id: c.id,
      title: c.title,
      prompt: c.prompt,
      ...(c.systemPrompt !== undefined ? { systemPrompt: c.systemPrompt } : {}),
      ...(c.taskClass !== undefined ? { taskClass: c.taskClass } : {}),
      ...(c.maxTokens !== undefined ? { maxTokens: c.maxTokens } : {}),
      assertions: c.assertions.map(cloneAssertion),
    })),
  };
}

/**
 * Projects a BenchmarkSuiteSpec into a zero-prompt summary descriptor safe for API/CLI display.
 */
export function summarizeBenchmarkSuite(
  suite: BenchmarkSuiteSpec,
  homeDir?: string,
): BenchmarkSuiteSummary {
  const ctx = buildScrubContext(homeDir);
  const safeTaskClass: TaskClass = VALID_TASK_CLASSES.has(suite.taskClass)
    ? suite.taskClass
    : "backend_implementation";
  const defaultMaxTokens = clamp(
    Math.floor(suite.defaultMaxTokens || DEFAULT_BENCHMARK_MAX_TOKENS),
    BENCHMARK_MAX_TOKENS_MIN,
    BENCHMARK_MAX_TOKENS_MAX,
  );
  const safeCases: BenchmarkSafeCaseSummary[] = [];
  let totalAssertions = 0;

  for (let i = 0; i < (suite.cases ?? []).length && i < MAX_BENCHMARK_CASES; i += 1) {
    const c = suite.cases[i];
    if (!c || typeof c !== "object") continue;
    const caseTaskClass: TaskClass =
      c.taskClass && VALID_TASK_CLASSES.has(c.taskClass) ? c.taskClass : safeTaskClass;
    const assertionTypes: BenchmarkAssertionType[] = [];
    for (const a of c.assertions ?? []) {
      if (a && typeof a === "object" && VALID_ASSERTION_TYPES.has(a.type)) {
        assertionTypes.push(a.type);
      }
    }
    totalAssertions += assertionTypes.length;
    safeCases.push({
      id: sanitizeSafeSlugId(c.id, `case-${i + 1}`, ctx),
      title: sanitizeSafeLabel(c.title, `Case ${i + 1}`, ctx, MAX_CASE_TITLE_CHARS),
      taskClass: caseTaskClass,
      maxTokens: clamp(
        Math.floor(c.maxTokens ?? defaultMaxTokens),
        BENCHMARK_MAX_TOKENS_MIN,
        BENCHMARK_MAX_TOKENS_MAX,
      ),
      promptChars: typeof c.prompt === "string" ? c.prompt.length : 0,
      assertionCount: assertionTypes.length,
      assertionTypes,
    });
  }

  return {
    id: sanitizeSafeSlugId(suite.id, "custom-suite", ctx),
    name: sanitizeSafeLabel(suite.name, "Benchmark Suite", ctx, MAX_SUITE_NAME_CHARS),
    description: sanitizeSafeLabel(suite.description, "", ctx, MAX_SUITE_DESCRIPTION_CHARS),
    builtin: suite.builtin === true,
    taskClass: safeTaskClass,
    defaultMaxTokens,
    caseCount: safeCases.length,
    totalAssertions,
    cases: safeCases,
  };
}

/**
 * Returns zero-prompt safe metadata summaries for all 3 built-in benchmark suites.
 */
export function listBuiltinBenchmarkSuites(homeDir?: string): BenchmarkSuiteSummary[] {
  return BUILTIN_BENCHMARK_SUITES.map((s) => summarizeBenchmarkSuite(s, homeDir));
}

/**
 * Returns a cloned executable copy of a built-in benchmark suite, or null if not found.
 */
export function getBuiltinBenchmarkSuite(suiteId: string): BenchmarkSuiteSpec | null {
  if (typeof suiteId !== "string") return null;
  const trimmed = suiteId.trim();
  if (!VALID_SUITE_IDS.has(trimmed as BuiltinBenchmarkSuiteId)) return null;
  const found = BUILTIN_SUITE_BY_ID.get(trimmed as BuiltinBenchmarkSuiteId);
  return found ? cloneSuiteSpec(found) : null;
}

/**
 * Validates a single declarative benchmark assertion against the closed 5-type allowlist.
 * Rejects regex fields, unknown types, prototype keys, and out-of-range bounds with HTTP 400 error.
 */
export function validateBenchmarkAssertion(raw: unknown, homeDir?: string): BenchmarkAssertion {
  if (!isPlainObject(raw)) {
    throw new BenchmarkValidationError("Benchmark assertion must be a plain JSON object.");
  }
  const ctx = buildScrubContext(homeDir);

  // Check prototype / regex / exec keys before inspecting `type`.
  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    const keyLabel = formatSafeKeyForError(key, ctx);
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new BenchmarkValidationError(
        `Forbidden prototype key ${keyLabel} in benchmark assertion.`,
        "BENCHMARK_FORBIDDEN_KEY",
      );
    }
    if (FORBIDDEN_REGEX_OR_EXEC_KEYS.has(lower)) {
      throw new BenchmarkValidationError(
        `Forbidden dynamic or regex field ${keyLabel} in benchmark assertion. Only declarative assertions (${BENCHMARK_ASSERTION_TYPES.join(", ")}) are allowed.`,
        "BENCHMARK_FORBIDDEN_FIELD",
      );
    }
  }

  const rawType = raw.type;
  if (
    typeof rawType !== "string" ||
    !VALID_ASSERTION_TYPES.has(rawType as BenchmarkAssertionType)
  ) {
    throw new BenchmarkValidationError(
      `Unsupported benchmark assertion type. Allowed declarative types: ${BENCHMARK_ASSERTION_TYPES.join(", ")}.`,
      "BENCHMARK_INVALID_ASSERTION_TYPE",
    );
  }

  switch (rawType as BenchmarkAssertionType) {
    case "contains":
    case "not_contains": {
      assertCleanObjectKeys(raw, ALLOWED_CONTAINS_ASSERTION_KEYS, `${rawType} assertion`, ctx);
      if (typeof raw.value !== "string" || raw.value.length === 0) {
        throw new BenchmarkValidationError(
          `Assertion '${rawType}' requires a non-empty string 'value'.`,
        );
      }
      if (raw.value.length > MAX_BENCHMARK_ASSERTION_VALUE_CHARS) {
        throw new BenchmarkValidationError(
          `Assertion '${rawType}' value exceeds maximum length of ${MAX_BENCHMARK_ASSERTION_VALUE_CHARS} characters.`,
        );
      }
      if (containsControlChars(raw.value)) {
        throw new BenchmarkValidationError(
          `Assertion '${rawType}' value must not contain control characters.`,
        );
      }
      if (raw.caseSensitive !== undefined && typeof raw.caseSensitive !== "boolean") {
        throw new BenchmarkValidationError(
          `Assertion '${rawType}' field 'caseSensitive' must be a boolean when provided.`,
        );
      }
      return {
        type: rawType as "contains" | "not_contains",
        value: raw.value,
        ...(raw.caseSensitive !== undefined ? { caseSensitive: raw.caseSensitive } : {}),
      };
    }

    case "json_object": {
      assertCleanObjectKeys(raw, ALLOWED_JSON_ASSERTION_KEYS, "json_object assertion", ctx);
      if (raw.requiredKeys === undefined) {
        return { type: "json_object" };
      }
      if (!Array.isArray(raw.requiredKeys)) {
        throw new BenchmarkValidationError(
          "Assertion 'json_object' field 'requiredKeys' must be an array of strings.",
        );
      }
      if (raw.requiredKeys.length > MAX_BENCHMARK_REQUIRED_KEYS) {
        throw new BenchmarkValidationError(
          `Assertion 'json_object' supports at most ${MAX_BENCHMARK_REQUIRED_KEYS} requiredKeys.`,
        );
      }
      const seen = new Set<string>();
      const cleanedKeys: string[] = [];
      for (const k of raw.requiredKeys) {
        if (typeof k !== "string" || !k.trim() || k !== k.trim()) {
          throw new BenchmarkValidationError(
            "Each entry in 'requiredKeys' must be a trimmed non-empty string.",
          );
        }
        if (k.length > MAX_REQUIRED_KEY_CHARS || containsControlChars(k)) {
          throw new BenchmarkValidationError(
            `Each entry in 'requiredKeys' must be <= ${MAX_REQUIRED_KEY_CHARS} chars without control characters.`,
          );
        }
        if (FORBIDDEN_PROTO_KEYS.has(k) || FORBIDDEN_PROTO_KEYS.has(k.toLowerCase())) {
          throw new BenchmarkValidationError(
            "Forbidden prototype key in 'json_object' requiredKeys.",
            "BENCHMARK_FORBIDDEN_KEY",
          );
        }
        if (!SAFE_JSON_KEY_RE.test(k)) {
          throw new BenchmarkValidationError(
            "Each entry in 'requiredKeys' must match ^[a-zA-Z0-9_.-]{1,64}$.",
          );
        }
        if (!seen.has(k)) {
          seen.add(k);
          cleanedKeys.push(k);
        }
      }
      return {
        type: "json_object",
        ...(cleanedKeys.length > 0 ? { requiredKeys: cleanedKeys } : {}),
      };
    }

    case "min_chars": {
      assertCleanObjectKeys(raw, ALLOWED_NUMBER_ASSERTION_KEYS, "min_chars assertion", ctx);
      if (
        typeof raw.value !== "number" ||
        !Number.isInteger(raw.value) ||
        raw.value < 1 ||
        raw.value > MAX_BENCHMARK_MIN_CHARS
      ) {
        throw new BenchmarkValidationError(
          `Assertion 'min_chars' requires an integer 'value' between 1 and ${MAX_BENCHMARK_MIN_CHARS}.`,
        );
      }
      return { type: "min_chars", value: raw.value };
    }

    case "max_latency_ms": {
      assertCleanObjectKeys(raw, ALLOWED_NUMBER_ASSERTION_KEYS, "max_latency_ms assertion", ctx);
      if (
        typeof raw.value !== "number" ||
        !Number.isInteger(raw.value) ||
        raw.value < 1 ||
        raw.value > MAX_BENCHMARK_LATENCY_MS
      ) {
        throw new BenchmarkValidationError(
          `Assertion 'max_latency_ms' requires an integer 'value' between 1 and ${MAX_BENCHMARK_LATENCY_MS}.`,
        );
      }
      return { type: "max_latency_ms", value: raw.value };
    }
  }
}

/**
 * Validates a single custom benchmark case specification.
 */
export function validateBenchmarkCase(
  raw: unknown,
  defaultTaskClass: TaskClass,
  defaultMaxTokens: number = DEFAULT_BENCHMARK_MAX_TOKENS,
  homeDir?: string,
): BenchmarkCaseSpec {
  if (!isPlainObject(raw)) {
    throw new BenchmarkValidationError("Benchmark case must be a plain JSON object.");
  }
  const ctx = buildScrubContext(homeDir);
  assertCleanObjectKeys(raw, ALLOWED_CASE_KEYS, "benchmark case", ctx);

  if (!isSafeSlugId(raw.id, ctx)) {
    throw new BenchmarkValidationError(
      "Benchmark case 'id' must be a safe slug (1-64 chars matching ^[a-zA-Z0-9][a-zA-Z0-9._-]*$).",
    );
  }

  let title = raw.id;
  if (raw.title !== undefined) {
    if (typeof raw.title !== "string" || !raw.title.trim()) {
      throw new BenchmarkValidationError("Benchmark case 'title' must be a non-empty string.");
    }
    if (raw.title.length > MAX_CASE_TITLE_CHARS) {
      throw new BenchmarkValidationError(
        `Benchmark case 'title' exceeds maximum length of ${MAX_CASE_TITLE_CHARS} characters.`,
      );
    }
    title = scrubWithContext(raw.title, ctx).slice(0, MAX_CASE_TITLE_CHARS) || raw.id;
  }

  if (typeof raw.prompt !== "string" || !raw.prompt.trim()) {
    throw new BenchmarkValidationError("Benchmark case 'prompt' must be a non-empty string.");
  }
  if (raw.prompt.length > MAX_BENCHMARK_PROMPT_CHARS) {
    throw new BenchmarkValidationError(
      `Benchmark case 'prompt' exceeds maximum of ${MAX_BENCHMARK_PROMPT_CHARS} characters.`,
    );
  }

  let systemPrompt: string | undefined;
  if (raw.systemPrompt !== undefined) {
    if (typeof raw.systemPrompt !== "string") {
      throw new BenchmarkValidationError("Benchmark case 'systemPrompt' must be a string.");
    }
    if (raw.systemPrompt.length > MAX_BENCHMARK_SYSTEM_PROMPT_CHARS) {
      throw new BenchmarkValidationError(
        `Benchmark case 'systemPrompt' exceeds maximum of ${MAX_BENCHMARK_SYSTEM_PROMPT_CHARS} characters.`,
      );
    }
    if (raw.systemPrompt.trim().length > 0) {
      systemPrompt = raw.systemPrompt;
    }
  }

  let taskClass: TaskClass = defaultTaskClass;
  if (raw.taskClass !== undefined) {
    if (typeof raw.taskClass !== "string" || !VALID_TASK_CLASSES.has(raw.taskClass as TaskClass)) {
      throw new BenchmarkValidationError(
        `Invalid benchmark case 'taskClass'. Expected one of: ${CANONICAL_TASK_CLASSES.join(", ")}.`,
      );
    }
    taskClass = raw.taskClass as TaskClass;
  }

  let maxTokens = defaultMaxTokens;
  if (raw.maxTokens !== undefined) {
    if (
      typeof raw.maxTokens !== "number" ||
      !Number.isInteger(raw.maxTokens) ||
      raw.maxTokens < BENCHMARK_MAX_TOKENS_MIN ||
      raw.maxTokens > BENCHMARK_MAX_TOKENS_MAX
    ) {
      throw new BenchmarkValidationError(
        `Benchmark case 'maxTokens' must be an integer between ${BENCHMARK_MAX_TOKENS_MIN} and ${BENCHMARK_MAX_TOKENS_MAX}.`,
      );
    }
    maxTokens = raw.maxTokens;
  }

  if (!Array.isArray(raw.assertions) || raw.assertions.length === 0) {
    throw new BenchmarkValidationError(
      "Benchmark case 'assertions' must be a non-empty array of declarative assertions.",
    );
  }
  if (raw.assertions.length > MAX_BENCHMARK_ASSERTIONS_PER_CASE) {
    throw new BenchmarkValidationError(
      `Benchmark case exceeds maximum of ${MAX_BENCHMARK_ASSERTIONS_PER_CASE} assertions per case.`,
    );
  }

  const assertions = raw.assertions.map((a) => validateBenchmarkAssertion(a, homeDir));

  return {
    id: raw.id,
    title,
    prompt: raw.prompt,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    taskClass,
    maxTokens,
    assertions,
  };
}

/**
 * Validates a user-supplied custom benchmark suite spec with strict declarative-only rules and hard caps.
 */
export function validateCustomBenchmarkSuite(raw: unknown, homeDir?: string): BenchmarkSuiteSpec {
  if (!isPlainObject(raw)) {
    throw new BenchmarkValidationError("Custom benchmark suite must be a plain JSON object.");
  }
  const ctx = buildScrubContext(homeDir);
  assertCleanObjectKeys(raw, ALLOWED_CUSTOM_SUITE_KEYS, "custom benchmark suite", ctx);

  if (!isSafeSlugId(raw.id, ctx)) {
    throw new BenchmarkValidationError(
      "Custom benchmark suite 'id' must be a safe slug (1-64 chars matching ^[a-zA-Z0-9][a-zA-Z0-9._-]*$).",
    );
  }
  if (VALID_SUITE_IDS.has(raw.id as BuiltinBenchmarkSuiteId)) {
    throw new BenchmarkValidationError(
      `Custom benchmark suite 'id' cannot reuse reserved built-in suite ID '${raw.id}'.`,
    );
  }

  let name = raw.id;
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !raw.name.trim()) {
      throw new BenchmarkValidationError("Custom suite 'name' must be a non-empty string.");
    }
    if (raw.name.length > MAX_SUITE_NAME_CHARS) {
      throw new BenchmarkValidationError(
        `Custom suite 'name' exceeds maximum length of ${MAX_SUITE_NAME_CHARS} characters.`,
      );
    }
    name = scrubWithContext(raw.name, ctx).slice(0, MAX_SUITE_NAME_CHARS) || raw.id;
  }

  let description = "Custom declarative benchmark suite.";
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      throw new BenchmarkValidationError("Custom suite 'description' must be a string.");
    }
    if (raw.description.length > MAX_SUITE_DESCRIPTION_CHARS) {
      throw new BenchmarkValidationError(
        `Custom suite 'description' exceeds maximum length of ${MAX_SUITE_DESCRIPTION_CHARS} characters.`,
      );
    }
    description = scrubWithContext(raw.description, ctx).slice(0, MAX_SUITE_DESCRIPTION_CHARS);
  }

  if (typeof raw.taskClass !== "string" || !VALID_TASK_CLASSES.has(raw.taskClass as TaskClass)) {
    throw new BenchmarkValidationError(
      `Invalid custom suite 'taskClass'. Expected one of: ${CANONICAL_TASK_CLASSES.join(", ")}.`,
    );
  }
  const taskClass = raw.taskClass as TaskClass;

  let defaultMaxTokens = DEFAULT_BENCHMARK_MAX_TOKENS;
  if (raw.defaultMaxTokens !== undefined) {
    if (
      typeof raw.defaultMaxTokens !== "number" ||
      !Number.isInteger(raw.defaultMaxTokens) ||
      raw.defaultMaxTokens < BENCHMARK_MAX_TOKENS_MIN ||
      raw.defaultMaxTokens > BENCHMARK_MAX_TOKENS_MAX
    ) {
      throw new BenchmarkValidationError(
        `Custom suite 'defaultMaxTokens' must be an integer between ${BENCHMARK_MAX_TOKENS_MIN} and ${BENCHMARK_MAX_TOKENS_MAX}.`,
      );
    }
    defaultMaxTokens = raw.defaultMaxTokens;
  }

  if (!Array.isArray(raw.cases) || raw.cases.length === 0) {
    throw new BenchmarkValidationError("Custom benchmark suite requires at least 1 case.");
  }
  if (raw.cases.length > MAX_BENCHMARK_CASES) {
    throw new BenchmarkValidationError(
      `Custom benchmark suite exceeds maximum of ${MAX_BENCHMARK_CASES} cases.`,
    );
  }

  const seenCaseIds = new Set<string>();
  const cases: BenchmarkCaseSpec[] = [];
  for (const rawCase of raw.cases) {
    const validated = validateBenchmarkCase(rawCase, taskClass, defaultMaxTokens, homeDir);
    if (seenCaseIds.has(validated.id)) {
      throw new BenchmarkValidationError(
        `Duplicate benchmark case id '${validated.id}' in custom suite.`,
      );
    }
    seenCaseIds.add(validated.id);
    cases.push(validated);
  }

  return {
    id: raw.id,
    name,
    description,
    builtin: false,
    taskClass,
    defaultMaxTokens,
    cases,
  };
}

/**
 * Resolves either a built-in benchmark suite by ID or a validated custom suite spec.
 * Defaults to `"coding_correctness"` when neither `suiteId` nor `customSuite` is provided.
 */
export function resolveBenchmarkSuite(
  input: { suiteId?: unknown; customSuite?: unknown },
  homeDir?: string,
): BenchmarkSuiteSpec {
  const hasSuiteId = input.suiteId !== undefined;
  const hasCustom = input.customSuite !== undefined;
  if (hasSuiteId && hasCustom) {
    throw new BenchmarkValidationError("Provide either 'suiteId' or 'customSuite', not both.");
  }
  if (hasCustom) {
    return validateCustomBenchmarkSuite(input.customSuite, homeDir);
  }
  const suiteId = hasSuiteId ? input.suiteId : "coding_correctness";
  if (
    typeof suiteId !== "string" ||
    !VALID_SUITE_IDS.has(suiteId.trim() as BuiltinBenchmarkSuiteId)
  ) {
    throw new BenchmarkValidationError(
      `Unknown benchmark suite. Expected one of: ${BENCHMARK_SUITE_IDS.join(", ")}.`,
    );
  }
  const found = getBuiltinBenchmarkSuite(suiteId.trim());
  if (!found) {
    throw new BenchmarkValidationError(
      `Unknown benchmark suite. Expected one of: ${BENCHMARK_SUITE_IDS.join(", ")}.`,
    );
  }
  return found;
}

function normalizeProviderToken(
  raw: string,
): { provider: ProviderKind; adapterHint?: "ollama" } | null {
  const lower = raw.toLowerCase();
  if (lower === "ollama") {
    return { provider: "local", adapterHint: "ollama" };
  }
  if (VALID_PROVIDERS.has(lower as ProviderKind)) {
    return { provider: lower as ProviderKind };
  }
  return null;
}

/**
 * Parses a benchmark target specifier without breaking on Ollama `:` tags
 * (`ollama:qwen2.5-coder:32b`, `qwen2.5-coder:32b`) or OpenRouter `/` model IDs
 * (`openrouter:anthropic/claude-3.5-sonnet`, `anthropic/claude-3.5-sonnet`).
 *
 * Accepts string specs (`accountId`, `provider`, `provider:model`, `accountId:model`, bare `model`)
 * or structured `{ accountId?, provider?, modelId? }` objects.
 */
export function parseBenchmarkTarget(
  raw: BenchmarkTargetInput,
  options?: { knownAccountIds?: ReadonlySet<string>; homeDir?: string },
): ParsedBenchmarkTarget {
  const ctx = buildScrubContext(options?.homeDir);
  const knownAccountIds = options?.knownAccountIds;

  if (isPlainObject(raw)) {
    assertCleanObjectKeys(raw, ALLOWED_TARGET_OBJECT_KEYS, "benchmark target", ctx);

    let accountId: string | undefined;
    if (raw.accountId !== undefined) {
      if (!isSafeAccountIdWithContext(raw.accountId, ctx)) {
        throw new BenchmarkValidationError("Invalid target 'accountId'.");
      }
      accountId = raw.accountId;
    }

    let provider: ProviderKind | undefined;
    let adapterHint: "ollama" | undefined;
    if (raw.provider !== undefined) {
      if (typeof raw.provider !== "string" || containsControlChars(raw.provider)) {
        throw new BenchmarkValidationError("Invalid target 'provider'.");
      }
      const norm = normalizeProviderToken(raw.provider.trim());
      if (!norm) {
        throw new BenchmarkValidationError(
          `Invalid target 'provider'. Expected one of: ${[...VALID_PROVIDERS, "ollama"].join(", ")}.`,
        );
      }
      provider = norm.provider;
      adapterHint = norm.adapterHint;
    }

    let modelId: string | undefined;
    if (raw.modelId !== undefined) {
      if (!isSafeModelIdWithContext(raw.modelId, ctx)) {
        throw new BenchmarkValidationError("Invalid target 'modelId'.");
      }
      modelId = raw.modelId;
    }

    if (!accountId && !provider && !modelId) {
      throw new BenchmarkValidationError(
        "Benchmark target object must specify at least one of 'accountId', 'provider', or 'modelId'.",
      );
    }

    const displayProvider = adapterHint === "ollama" ? "ollama" : provider;
    if (accountId && modelId) {
      return {
        raw: `${accountId}:${modelId}`,
        kind: "account_model",
        accountId,
        modelId,
        ...(provider ? { provider } : {}),
        ...(adapterHint ? { adapterHint } : {}),
      };
    }
    if (accountId) {
      return {
        raw: accountId,
        kind: "account",
        accountId,
        ...(provider ? { provider } : {}),
        ...(adapterHint ? { adapterHint } : {}),
      };
    }
    if (provider && modelId) {
      return {
        raw: `${displayProvider}:${modelId}`,
        kind: "provider_model",
        provider,
        ...(adapterHint ? { adapterHint } : {}),
        modelId,
      };
    }
    if (provider) {
      return {
        raw: displayProvider ?? provider,
        kind: "provider",
        provider,
        ...(adapterHint ? { adapterHint } : {}),
      };
    }
    return {
      raw: modelId ?? "",
      kind: "model",
      modelId,
    };
  }

  if (typeof raw !== "string") {
    throw new BenchmarkValidationError("Benchmark target must be a string or plain target object.");
  }
  if (raw.length > 256) {
    throw new BenchmarkValidationError(
      "Benchmark target string must be 1-128 non-empty characters.",
    );
  }
  if (containsControlChars(raw)) {
    throw new BenchmarkValidationError(
      "Benchmark target string must not contain whitespace or control characters.",
    );
  }

  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new BenchmarkValidationError(
      "Benchmark target string must be 1-128 non-empty characters.",
    );
  }
  if (/\s/.test(trimmed)) {
    throw new BenchmarkValidationError(
      "Benchmark target string must not contain whitespace or control characters.",
    );
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("://") ||
    trimmed.includes("\\") ||
    trimmed.includes("@") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith(":") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(":") ||
    hasForbiddenProtoSegment(trimmed) ||
    HOST_PATH_PREFIX_RE.test(trimmed) ||
    EMAIL_CHECK_REGEX.test(trimmed) ||
    SECRET_CHECK_REGEX.test(trimmed) ||
    UUID_CHECK_REGEX.test(trimmed) ||
    HEX_CHECK_REGEX.test(trimmed) ||
    redactPotentialSecrets(trimmed) !== trimmed ||
    containsHostOsUsername(trimmed, ctx)
  ) {
    throw new BenchmarkValidationError(
      "Invalid benchmark target: contains forbidden characters, paths, emails, secrets, or prototype keys.",
    );
  }

  // 0. Exact known accountId match (including colon-containing account IDs like "team:claude" or "openai:prod").
  if (knownAccountIds?.has(trimmed)) {
    if (!isSafeAccountIdWithContext(trimmed, ctx)) {
      throw new BenchmarkValidationError("Invalid benchmark target account identifier.");
    }
    return {
      raw: trimmed,
      kind: "account",
      accountId: trimmed,
    };
  }

  // 1. Exact known provider or "ollama" alias.
  const exactProvider = normalizeProviderToken(trimmed);
  if (exactProvider) {
    return {
      raw: trimmed,
      kind: "provider",
      provider: exactProvider.provider,
      ...(exactProvider.adapterHint ? { adapterHint: exactProvider.adapterHint } : {}),
    };
  }

  // 2. Colon-prefixed forms: check longest non-provider known accountId prefix first, then
  // check ONLY on the FIRST colon so Ollama tags (`qwen2.5-coder:32b`) and OpenRouter suffixed
  // slash models (`openrouter:deepseek/deepseek-r1:free`) stay intact!
  const firstColon = trimmed.indexOf(":");
  if (firstColon > 0) {
    if (knownAccountIds && knownAccountIds.size > 0) {
      let matchedAccountId: string | undefined;
      for (const accId of knownAccountIds) {
        if (!accId || accId.includes("/") || normalizeProviderToken(accId)) continue;
        if (
          trimmed.length > accId.length + 1 &&
          trimmed.startsWith(`${accId}:`) &&
          (!matchedAccountId || accId.length > matchedAccountId.length)
        ) {
          matchedAccountId = accId;
        }
      }
      if (matchedAccountId) {
        if (!isSafeAccountIdWithContext(matchedAccountId, ctx)) {
          throw new BenchmarkValidationError("Invalid benchmark target account identifier.");
        }
        const accountRemainder = trimmed.slice(matchedAccountId.length + 1);
        if (!isSafeModelIdWithContext(accountRemainder, ctx)) {
          throw new BenchmarkValidationError(
            "Invalid benchmark target model identifier after account prefix.",
          );
        }
        return {
          raw: trimmed,
          kind: "account_model",
          accountId: matchedAccountId,
          modelId: accountRemainder,
        };
      }
    }

    const prefix = trimmed.slice(0, firstColon);
    const remainder = trimmed.slice(firstColon + 1);
    if (!remainder) {
      throw new BenchmarkValidationError(
        "Invalid benchmark target: expected a non-empty model identifier after ':'.",
      );
    }

    const prefixProvider = normalizeProviderToken(prefix);
    if (prefixProvider) {
      if (!isSafeModelIdWithContext(remainder, ctx)) {
        throw new BenchmarkValidationError(
          "Invalid benchmark target model identifier after provider prefix.",
        );
      }
      return {
        raw: trimmed,
        kind: "provider_model",
        provider: prefixProvider.provider,
        ...(prefixProvider.adapterHint ? { adapterHint: prefixProvider.adapterHint } : {}),
        modelId: remainder,
      };
    }

    if (knownAccountIds?.has(prefix)) {
      if (!isSafeModelIdWithContext(remainder, ctx)) {
        throw new BenchmarkValidationError(
          "Invalid benchmark target model identifier after account prefix.",
        );
      }
      return {
        raw: trimmed,
        kind: "account_model",
        accountId: prefix,
        modelId: remainder,
      };
    }

    // Not a known provider or known accountId -> preserve full Ollama-style `name:tag` model ID intact!
    if (!isSafeModelIdWithContext(trimmed, ctx)) {
      throw new BenchmarkValidationError("Invalid benchmark target model identifier.");
    }
    return {
      raw: trimmed,
      kind: "model",
      modelId: trimmed,
    };
  }

  // 3. Slash model IDs without leading provider prefix (e.g. `anthropic/claude-3.5-sonnet`).
  if (trimmed.includes("/")) {
    if (!isSafeModelIdWithContext(trimmed, ctx)) {
      throw new BenchmarkValidationError("Invalid benchmark target model identifier.");
    }
    return {
      raw: trimmed,
      kind: "model",
      modelId: trimmed,
    };
  }

  // 4. Plain identifier: could be an explicit accountId or bare model ID.
  if (!isSafeModelIdWithContext(trimmed, ctx) && !isSafeAccountIdWithContext(trimmed, ctx)) {
    throw new BenchmarkValidationError("Invalid benchmark target identifier.");
  }
  if (knownAccountIds?.has(trimmed)) {
    return {
      raw: trimmed,
      kind: "account",
      accountId: trimmed,
    };
  }
  return {
    raw: trimmed,
    kind: "account_or_model",
    identifier: trimmed,
  };
}

function accountMatchesProviderFilter(
  account: AccountRecord,
  provider: ProviderKind,
  adapterHint?: "ollama",
): boolean {
  if (adapterHint === "ollama") {
    if (account.adapterKind === "ollama") return true;
    return account.provider === "local" && !account.adapterKind;
  }
  return account.provider === provider;
}

interface CandidateEligibility {
  eligible: boolean;
  reasonCode?: BenchmarkDisqualifyReason;
  detail?: string;
  poolId?: string;
  priorEvalScore?: number;
  burstHeadroomScore?: number;
}

function checkAccountAndModelEligibility(params: {
  account: AccountRecord;
  modelId: string;
  allAccounts: readonly AccountRecord[];
  planLimited: ReadonlyMap<string, AccountRecord>;
  taskClass: TaskClass;
  trustTier: TrustTier;
  requireZeroDataRetention: boolean;
  weight: TaskWeight;
  trafficClass: TrafficClass;
  guardrailsConfig?: GuardrailsConfig;
  hardBudgetBlockingPolicy: "downgrade_local" | "block_non_free" | null;
  customBenchmarkPriors?: Readonly<Record<string, Partial<Record<TaskClass, number>>>>;
  observations?: readonly EmpiricalObservation[];
  trajectories?: Readonly<Record<string, AccountTrajectoryForecast>>;
  quotaReservations?: QuotaReservationBook;
  nowMs: number;
}): CandidateEligibility {
  const {
    account,
    modelId,
    planLimited,
    taskClass,
    trustTier,
    requireZeroDataRetention,
    weight,
    trafficClass,
    guardrailsConfig,
    hardBudgetBlockingPolicy,
    customBenchmarkPriors,
    observations,
    trajectories,
    quotaReservations,
    nowMs,
  } = params;

  const healthState = effectiveHealthState(account, nowMs);
  if (UNAVAILABLE_HEALTH_STATES.has(healthState)) {
    return {
      eligible: false,
      reasonCode: "health_unavailable",
      detail: account.cooldownUntil
        ? `Account is ${healthState} until ${account.cooldownUntil}.`
        : `Account is ${healthState}.`,
    };
  }

  if (hardBudgetBlockingPolicy && account.billingKind !== "local_free") {
    return {
      eligible: false,
      reasonCode: "guardrail_budget_blocked",
      detail: `Hard spend guardrail breached under policy '${hardBudgetBlockingPolicy}'; non-free '${account.billingKind}' account blocked.`,
    };
  }

  const baseScope = resolvePlanLimitScopeKey(account);
  const limitedBy = account.billingKind === "subscription" ? planLimited.get(baseScope) : undefined;
  if (limitedBy && limitedBy !== account) {
    return {
      eligible: false,
      reasonCode: "plan_limit_reached",
      detail: `Another subscription in the same ${account.provider} plan reached its limit.`,
    };
  }

  if (account.activeTasks >= account.maxConcurrency) {
    return {
      eligible: false,
      reasonCode: "concurrency_full",
      detail: `Account active tasks (${account.activeTasks}) reached concurrency limit (${account.maxConcurrency}).`,
    };
  }

  if (!account.allowedTrustTiers.includes(trustTier)) {
    return {
      eligible: false,
      reasonCode: "trust_tier_denied",
      detail: `Account does not permit trust tier '${trustTier}'.`,
    };
  }

  if (requireZeroDataRetention && !account.zeroDataRetention) {
    return {
      eligible: false,
      reasonCode: "zero_retention_required",
      detail: "Account does not guarantee Zero Data Retention.",
    };
  }

  if ((account.unsupportedModels ?? []).includes(modelId)) {
    return {
      eligible: false,
      reasonCode: "model_unsupported",
      detail: `Model '${modelId}' is marked unsupported on account '${account.id}'.`,
    };
  }

  if (!account.models.includes(modelId)) {
    return {
      eligible: false,
      reasonCode: "model_not_found",
      detail: `Model '${modelId}' is not exposed on account '${account.id}'.`,
    };
  }

  const poolId = resolveModelQuotaPool(account, modelId);
  const strictUnscoped = poolId === undefined && hasPoolScopedQuota(account);

  if (poolId && account.billingKind === "subscription") {
    const poolLimitedBy = planLimited.get(resolvePlanLimitScopeKey(account, poolId));
    if (poolLimitedBy && poolLimitedBy !== account) {
      return {
        eligible: false,
        reasonCode: "plan_limit_reached",
        detail: `Quota pool '${poolId}' reached its shared plan limit.`,
      };
    }
  }

  const burst = computeBurstHeadroomScore(
    account,
    weight,
    nowMs,
    trajectories?.[account.id],
    quotaReservations,
    poolId,
    strictUnscoped,
  );
  if (burst.exhausted) {
    return {
      eligible: false,
      reasonCode: "burst_exhausted",
      detail: `Quota headroom exhausted for '${account.id}'${poolId ? `:${poolId}` : ""}.`,
    };
  }

  if (guardrailsConfig?.enabled === true && trafficClass !== "interactive") {
    const reserveFloor = resolveAccountReserveFloor(guardrailsConfig, account, poolId);
    if (reserveFloor && reserveFloor.floorPct > 0) {
      const tightest = computePoolTightestRemainingFraction(
        account,
        poolId,
        nowMs,
        quotaReservations,
        strictUnscoped,
      );
      if (tightest !== null && round2(tightest * 100) <= reserveFloor.floorPct) {
        return {
          eligible: false,
          reasonCode: "guardrail_reserve_floor",
          detail: `Remaining quota (${round2(tightest * 100)}%) is at or below ${reserveFloor.source} reserve floor (${reserveFloor.floorPct}%) for '${trafficClass}' traffic.`,
        };
      }
    }
  }

  const priorEvalScore = round4(
    computeEvalScore(modelId, taskClass, observations ? [...observations] : [], {
      customBenchmarkPriors: customBenchmarkPriors
        ? ({ ...customBenchmarkPriors } as Record<string, Partial<Record<TaskClass, number>>>)
        : undefined,
      nowMs,
    }),
  );

  return {
    eligible: true,
    ...(poolId ? { poolId } : {}),
    priorEvalScore,
    burstHeadroomScore: burst.score,
  };
}

function buildResolvedTarget(params: {
  requestedSpec: string;
  account: AccountRecord;
  safeAccountId?: string;
  modelId: string;
  poolId?: string;
  priorEvalScore: number;
  estimatedTokens: number;
  customModelCatalog?: Readonly<Record<string, ModelSpec>>;
  ctx: ScrubContext;
}): ResolvedBenchmarkTarget {
  const spec = lookupModelSpec(
    params.modelId,
    params.customModelCatalog ? { ...params.customModelCatalog } : undefined,
  );
  const paygRate =
    params.account.billingKind === "local_free" ? 0 : Math.max(0, spec.paygBlendedCostPer1M);
  const paygEquivalentUsd = round4((params.estimatedTokens / 1_000_000) * paygRate);
  const isDirectPayg =
    params.account.billingKind === "api_payg" || params.account.billingKind === "prepaid_credits";
  const estimatedUsd = isDirectPayg ? paygEquivalentUsd : 0;
  const estimatedAvoidedPaygUsd = isDirectPayg ? 0 : paygEquivalentUsd;
  const safeAccountId =
    params.safeAccountId ?? sanitizeSafeAccountId(params.account.id, params.ctx);
  const safeModelId = sanitizeSafeModelId(params.modelId, params.ctx);

  return {
    targetKey: `${safeAccountId}::${safeModelId}`,
    requestedSpec: sanitizeSafeTargetSpec(params.requestedSpec, params.ctx),
    accountId: safeAccountId,
    accountLabel: sanitizeSafeLabel(params.account.label, safeAccountId, params.ctx),
    provider: params.account.provider,
    ...(params.account.adapterKind && VALID_ADAPTER_KINDS.has(params.account.adapterKind)
      ? { adapterKind: params.account.adapterKind }
      : {}),
    family: spec.family,
    modelId: safeModelId,
    ...(params.poolId ? { poolId: params.poolId } : {}),
    billingKind: params.account.billingKind,
    zeroDataRetention: params.account.zeroDataRetention === true,
    priorEvalScore: round4(clamp01(params.priorEvalScore)),
    paygBlendedCostPer1M: round4(paygRate),
    estimatedTokens: nonNegInt(params.estimatedTokens),
    estimatedUsd,
    estimatedAvoidedPaygUsd,
  };
}

interface RankedCandidate {
  account: AccountRecord;
  modelId: string;
  poolId?: string;
  priorEvalScore: number;
  burstHeadroomScore: number;
  family: ModelFamily;
}

function compareRankedCandidates(a: RankedCandidate, b: RankedCandidate): number {
  if (b.priorEvalScore !== a.priorEvalScore) return b.priorEvalScore - a.priorEvalScore;
  if (b.burstHeadroomScore !== a.burstHeadroomScore) {
    return b.burstHeadroomScore - a.burstHeadroomScore;
  }
  if (b.account.reliabilityScore !== a.account.reliabilityScore) {
    return b.account.reliabilityScore - a.account.reliabilityScore;
  }
  const accCmp = a.account.id.localeCompare(b.account.id);
  if (accCmp !== 0) return accCmp;
  return a.modelId.localeCompare(b.modelId);
}

interface ResolveBenchmarkTargetsInternalResult extends ResolveBenchmarkTargetsResult {
  bindings: ResolvedBenchmarkTargetBinding[];
}

function resolveBenchmarkTargetsInternal(
  accounts: readonly AccountRecord[],
  targets: readonly BenchmarkTargetInput[] | undefined,
  options: ResolveBenchmarkTargetsOptions,
): ResolveBenchmarkTargetsInternalResult {
  if (!Array.isArray(accounts)) {
    throw new BenchmarkValidationError("Pool 'accounts' must be an array.");
  }
  const ctx = buildScrubContext(options.homeDir);
  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const taskClass = options.taskClass;
  if (!VALID_TASK_CLASSES.has(taskClass)) {
    throw new BenchmarkValidationError(
      `Invalid 'taskClass'. Expected one of: ${CANONICAL_TASK_CLASSES.join(", ")}.`,
    );
  }
  const trustTier: TrustTier = options.trustTier ?? "private";
  const requireZeroDataRetention =
    options.requireZeroDataRetention === true || trustTier === "regulated";
  const weight: TaskWeight = options.weight ?? "medium";
  const trafficClass: TrafficClass = options.trafficClass ?? "arena";
  const respectPlanLimits = options.respectPlanLimits ?? respectPlanLimitsByDefault();
  const estimatedTokensPerTarget = nonNegInt(options.estimatedTokensPerTarget ?? 1_500);

  let maxTargets = DEFAULT_BENCHMARK_TARGETS_LIMIT;
  if (options.maxTargets !== undefined) {
    if (
      typeof options.maxTargets !== "number" ||
      !Number.isInteger(options.maxTargets) ||
      options.maxTargets < 1 ||
      options.maxTargets > MAX_BENCHMARK_TARGETS
    ) {
      throw new BenchmarkValidationError(
        `'maxTargets' must be an integer between 1 and ${MAX_BENCHMARK_TARGETS}.`,
      );
    }
    maxTargets = options.maxTargets;
  }

  if (targets !== undefined) {
    if (!Array.isArray(targets)) {
      throw new BenchmarkValidationError("'targets' must be an array when provided.");
    }
    if (targets.length > MAX_BENCHMARK_TARGETS) {
      throw new BenchmarkValidationError(
        `Requested ${targets.length} targets exceeds maximum of ${MAX_BENCHMARK_TARGETS}.`,
      );
    }
  }

  const planLimited = findPlanLimitedProviders(accounts, nowMs, respectPlanLimits);
  const activeGuardrails =
    options.guardrailsConfig?.enabled === true ? options.guardrailsConfig : undefined;
  const guardrailEvaluation: GuardrailEvaluationResult | undefined = activeGuardrails
    ? evaluateGuardrails({
        accounts: [...accounts],
        config: activeGuardrails,
        trafficClass,
        currentSpend: options.currentSpend,
        nowMs,
        quotaReservations: options.quotaReservations,
      })
    : undefined;
  const hardBudgetBlockingPolicy: "downgrade_local" | "block_non_free" | null =
    guardrailEvaluation?.hardBudgetExceeded &&
    (guardrailEvaluation.policy === "downgrade_local" ||
      guardrailEvaluation.policy === "block_non_free")
      ? guardrailEvaluation.policy
      : null;

  const knownAccountIds = new Set(accounts.map((a) => a.id));
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const customCatalogObj = options.customModelCatalog
    ? { ...options.customModelCatalog }
    : undefined;

  // Deterministic non-colliding safe account aliases for any pool account whose raw ID
  // triggers redaction (`acct_*`, UUID, 32-hex, host username), so distinct redacted accounts
  // never collide on `"redacted-account::model"` while keeping external projections zero-PII.
  const usedSafeAccountIds = new Set<string>();
  for (const acc of accounts) {
    const cleaned = stripBenchmarkAnsiAndControlChars(acc.id).trim();
    if (isSafeAccountIdWithContext(cleaned, ctx)) {
      usedSafeAccountIds.add(cleaned);
    }
  }
  const safeAccountIdByRaw = new Map<string, string>();
  let redactedAccountSeq = 0;
  const getSafeAccountId = (rawId: string): string => {
    const existing = safeAccountIdByRaw.get(rawId);
    if (existing) return existing;
    const cleaned = stripBenchmarkAnsiAndControlChars(rawId).trim();
    if (isSafeAccountIdWithContext(cleaned, ctx)) {
      safeAccountIdByRaw.set(rawId, cleaned);
      return cleaned;
    }
    let alias: string;
    do {
      redactedAccountSeq += 1;
      alias =
        redactedAccountSeq === 1 ? "redacted-account" : `redacted-account-${redactedAccountSeq}`;
    } while (usedSafeAccountIds.has(alias));
    usedSafeAccountIds.add(alias);
    safeAccountIdByRaw.set(rawId, alias);
    return alias;
  };

  const resolved: ResolvedBenchmarkTarget[] = [];
  const bindings: ResolvedBenchmarkTargetBinding[] = [];
  const disqualified: DisqualifiedBenchmarkTarget[] = [];
  const advisories: string[] = [];
  const seenRawTargetKeys = new Set<string>();

  const evalCandidate = (account: AccountRecord, modelId: string): CandidateEligibility =>
    checkAccountAndModelEligibility({
      account,
      modelId,
      allAccounts: accounts,
      planLimited,
      taskClass,
      trustTier,
      requireZeroDataRetention,
      weight,
      trafficClass,
      guardrailsConfig: activeGuardrails,
      hardBudgetBlockingPolicy,
      customBenchmarkPriors: options.customBenchmarkPriors,
      observations: options.observations,
      trajectories: options.trajectories,
      quotaReservations: options.quotaReservations,
      nowMs,
    });

  const pushResolvedOrDedup = (requestedSpec: string, cand: RankedCandidate): void => {
    const rawTargetKey = `${cand.account.id}\0${cand.modelId}`;
    const safeAccountId = getSafeAccountId(cand.account.id);
    const target = buildResolvedTarget({
      requestedSpec,
      account: cand.account,
      safeAccountId,
      modelId: cand.modelId,
      poolId: cand.poolId,
      priorEvalScore: cand.priorEvalScore,
      estimatedTokens: estimatedTokensPerTarget,
      customModelCatalog: options.customModelCatalog,
      ctx,
    });
    if (seenRawTargetKeys.has(rawTargetKey)) {
      disqualified.push({
        requestedSpec: target.requestedSpec,
        accountId: target.accountId,
        accountLabel: target.accountLabel,
        provider: target.provider,
        modelId: target.modelId,
        reasonCode: "duplicate_target",
        detail: `Duplicate benchmark target '${target.targetKey}' skipped.`,
      });
      advisories.push(`Deduplicated repeated benchmark target '${target.targetKey}'.`);
      return;
    }
    seenRawTargetKeys.add(rawTargetKey);
    const targetIndex = resolved.length;
    resolved.push(target);
    bindings.push({
      targetIndex,
      target,
      rawAccountId: cand.account.id,
      rawModelId: cand.modelId,
    });
  };

  // Explicit targets mode
  if (targets && targets.length > 0) {
    for (const rawTarget of targets) {
      const parsed = parseBenchmarkTarget(rawTarget, { knownAccountIds, homeDir: options.homeDir });
      const matchingAccounts: AccountRecord[] = [];
      let desiredModelId: string | undefined;
      let accountLookupFailed = false;
      let providerLookupFailed = false;

      if (parsed.kind === "account" || parsed.kind === "account_model") {
        const acc = parsed.accountId ? accountById.get(parsed.accountId) : undefined;
        if (!acc) {
          accountLookupFailed = true;
        } else if (
          parsed.provider &&
          !accountMatchesProviderFilter(acc, parsed.provider, parsed.adapterHint)
        ) {
          providerLookupFailed = true;
        } else {
          matchingAccounts.push(acc);
          desiredModelId = parsed.modelId;
        }
      } else if (parsed.kind === "provider" || parsed.kind === "provider_model") {
        const provider = parsed.provider;
        if (provider) {
          for (const acc of accounts) {
            if (accountMatchesProviderFilter(acc, provider, parsed.adapterHint)) {
              matchingAccounts.push(acc);
            }
          }
        }
        if (matchingAccounts.length === 0) {
          providerLookupFailed = true;
        }
        desiredModelId = parsed.modelId;
      } else if (parsed.kind === "model") {
        desiredModelId = parsed.modelId;
        for (const acc of accounts) {
          if (
            desiredModelId &&
            (acc.models.includes(desiredModelId) ||
              (acc.unsupportedModels ?? []).includes(desiredModelId))
          ) {
            matchingAccounts.push(acc);
          }
        }
      } else {
        // account_or_model: check exact accountId first, then exact model match across pool.
        const ident = parsed.identifier ?? parsed.raw;
        const exactAcc = accountById.get(ident);
        if (exactAcc) {
          matchingAccounts.push(exactAcc);
        } else {
          desiredModelId = ident;
          for (const acc of accounts) {
            if (acc.models.includes(ident) || (acc.unsupportedModels ?? []).includes(ident)) {
              matchingAccounts.push(acc);
            }
          }
        }
      }

      if (accountLookupFailed) {
        disqualified.push({
          requestedSpec: sanitizeSafeTargetSpec(parsed.raw, ctx),
          ...(parsed.accountId ? { accountId: sanitizeSafeAccountId(parsed.accountId, ctx) } : {}),
          reasonCode: "account_not_found",
          detail: `Account '${sanitizeSafeAccountId(parsed.accountId, ctx)}' not found in pool.`,
        });
        continue;
      }

      if (providerLookupFailed) {
        disqualified.push({
          requestedSpec: sanitizeSafeTargetSpec(parsed.raw, ctx),
          ...(parsed.provider ? { provider: parsed.provider } : {}),
          ...(desiredModelId ? { modelId: sanitizeSafeModelId(desiredModelId, ctx) } : {}),
          reasonCode: "provider_not_found",
          detail: `No connected accounts match provider '${parsed.adapterHint ?? parsed.provider ?? "unknown"}'.`,
        });
        continue;
      }

      if (matchingAccounts.length === 0) {
        disqualified.push({
          requestedSpec: sanitizeSafeTargetSpec(parsed.raw, ctx),
          ...(desiredModelId ? { modelId: sanitizeSafeModelId(desiredModelId, ctx) } : {}),
          reasonCode: "model_not_found",
          detail: desiredModelId
            ? `No connected account exposes model '${sanitizeSafeModelId(desiredModelId, ctx)}'.`
            : `No connected account matches target '${sanitizeSafeTargetSpec(parsed.raw, ctx)}'.`,
        });
        continue;
      }

      const eligibleCandidates: RankedCandidate[] = [];
      let bestFailure: {
        account: AccountRecord;
        modelId?: string;
        reasonCode: BenchmarkDisqualifyReason;
        detail: string;
      } | null = null;

      for (const acc of matchingAccounts) {
        const candidateModels = desiredModelId ? [desiredModelId] : acc.models;
        if (candidateModels.length === 0) {
          if (!bestFailure) {
            bestFailure = {
              account: acc,
              reasonCode: "model_not_found",
              detail: `Account '${getSafeAccountId(acc.id)}' exposes 0 available models.`,
            };
          }
          continue;
        }
        for (const modelId of candidateModels) {
          const check = evalCandidate(acc, modelId);
          if (check.eligible) {
            const spec = lookupModelSpec(modelId, customCatalogObj);
            eligibleCandidates.push({
              account: acc,
              modelId,
              poolId: check.poolId,
              priorEvalScore: check.priorEvalScore ?? 0.65,
              burstHeadroomScore: check.burstHeadroomScore ?? 1,
              family: spec.family,
            });
          } else if (check.reasonCode && check.detail) {
            // Prefer more specific eligibility reasons over generic model_not_found when multiple accounts exist.
            if (
              !bestFailure ||
              (bestFailure.reasonCode === "model_not_found" &&
                check.reasonCode !== "model_not_found")
            ) {
              bestFailure = {
                account: acc,
                modelId,
                reasonCode: check.reasonCode,
                detail: check.detail,
              };
            }
          }
        }
      }

      if (eligibleCandidates.length === 0) {
        const failSafeAccId = bestFailure?.account
          ? getSafeAccountId(bestFailure.account.id)
          : undefined;
        disqualified.push({
          requestedSpec: sanitizeSafeTargetSpec(parsed.raw, ctx),
          ...(bestFailure?.account && failSafeAccId
            ? {
                accountId: failSafeAccId,
                accountLabel: sanitizeSafeLabel(bestFailure.account.label, failSafeAccId, ctx),
                provider: bestFailure.account.provider,
              }
            : {}),
          ...(bestFailure?.modelId
            ? { modelId: sanitizeSafeModelId(bestFailure.modelId, ctx) }
            : desiredModelId
              ? { modelId: sanitizeSafeModelId(desiredModelId, ctx) }
              : {}),
          reasonCode: bestFailure?.reasonCode ?? "model_not_found",
          detail: scrubWithContext(
            bestFailure?.detail ?? `Target '${parsed.raw}' is unavailable.`,
            ctx,
          ),
        });
        continue;
      }

      eligibleCandidates.sort(compareRankedCandidates);
      const chosen = eligibleCandidates[0];
      if (chosen) {
        pushResolvedOrDedup(parsed.raw, chosen);
      }
    }
  } else {
    // Auto-selection mode: maximize distinct model families, then distinct accounts/models up to maxTargets.
    const allEligible: RankedCandidate[] = [];
    for (const acc of accounts) {
      if (acc.models.length === 0) {
        const safeAccId = getSafeAccountId(acc.id);
        disqualified.push({
          requestedSpec: safeAccId,
          accountId: safeAccId,
          accountLabel: sanitizeSafeLabel(acc.label, safeAccId, ctx),
          provider: acc.provider,
          reasonCode: "model_not_found",
          detail: `Account '${safeAccId}' exposes 0 available models.`,
        });
        continue;
      }
      let accountHadEligible = false;
      let firstAccFailure: {
        modelId: string;
        reasonCode: BenchmarkDisqualifyReason;
        detail: string;
      } | null = null;
      for (const modelId of acc.models) {
        const check = evalCandidate(acc, modelId);
        if (check.eligible) {
          accountHadEligible = true;
          const spec = lookupModelSpec(modelId, customCatalogObj);
          allEligible.push({
            account: acc,
            modelId,
            poolId: check.poolId,
            priorEvalScore: check.priorEvalScore ?? 0.65,
            burstHeadroomScore: check.burstHeadroomScore ?? 1,
            family: spec.family,
          });
        } else if (!firstAccFailure && check.reasonCode && check.detail) {
          firstAccFailure = {
            modelId,
            reasonCode: check.reasonCode,
            detail: check.detail,
          };
        }
      }
      if (!accountHadEligible && firstAccFailure) {
        const safeAccId = getSafeAccountId(acc.id);
        disqualified.push({
          requestedSpec: safeAccId,
          accountId: safeAccId,
          accountLabel: sanitizeSafeLabel(acc.label, safeAccId, ctx),
          provider: acc.provider,
          modelId: sanitizeSafeModelId(firstAccFailure.modelId, ctx),
          reasonCode: firstAccFailure.reasonCode,
          detail: scrubWithContext(firstAccFailure.detail, ctx),
        });
      }
    }

    allEligible.sort(compareRankedCandidates);
    const pickedFamilies = new Set<ModelFamily>();
    const pickedAccounts = new Set<string>();

    // Pass 1: one top model per distinct ModelFamily
    for (const cand of allEligible) {
      if (resolved.length >= maxTargets) break;
      if (pickedFamilies.has(cand.family)) continue;
      pickedFamilies.add(cand.family);
      pickedAccounts.add(cand.account.id);
      pushResolvedOrDedup(
        `${cand.account.adapterKind === "ollama" ? "ollama" : cand.account.provider}:${cand.modelId}`,
        cand,
      );
    }

    // Pass 2: fill remaining slots from distinct accounts
    for (const cand of allEligible) {
      if (resolved.length >= maxTargets) break;
      if (pickedAccounts.has(cand.account.id)) continue;
      pickedAccounts.add(cand.account.id);
      pushResolvedOrDedup(
        `${cand.account.adapterKind === "ollama" ? "ollama" : cand.account.provider}:${cand.modelId}`,
        cand,
      );
    }

    // Pass 3: fill remaining slots from distinct (account, model) pairs
    for (const cand of allEligible) {
      if (resolved.length >= maxTargets) break;
      const rawKey = `${cand.account.id}\0${cand.modelId}`;
      if (seenRawTargetKeys.has(rawKey)) continue;
      pushResolvedOrDedup(
        `${cand.account.adapterKind === "ollama" ? "ollama" : cand.account.provider}:${cand.modelId}`,
        cand,
      );
    }
  }

  return {
    targets: resolved,
    bindings,
    disqualified,
    advisories,
    ...(guardrailEvaluation ? { guardrails: guardrailEvaluation } : {}),
  };
}

/**
 * Resolves explicit or auto-selected benchmark targets against the connected account pool
 * while respecting ZDR, trust tiers, health/cooldowns, plan limits, quota headroom, guardrails,
 * Ollama `:` model tags, OpenRouter `/` model IDs, and hard caps.
 */
export function resolveBenchmarkTargets(
  accounts: readonly AccountRecord[],
  targets: readonly BenchmarkTargetInput[] | undefined,
  options: ResolveBenchmarkTargetsOptions,
): ResolveBenchmarkTargetsResult {
  const {
    targets: resolved,
    disqualified,
    advisories,
    guardrails,
  } = resolveBenchmarkTargetsInternal(accounts, targets, options);
  return {
    targets: resolved,
    disqualified,
    advisories,
    ...(guardrails ? { guardrails } : {}),
  };
}

function estimateSuiteTokensPerTarget(suite: BenchmarkSuiteSpec): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
} {
  let promptTokens = 0;
  let completionTokens = 0;
  for (const c of suite.cases) {
    const promptChars = c.prompt.length + (c.systemPrompt?.length ?? 0);
    promptTokens += Math.max(16, Math.ceil(promptChars / 4));
    completionTokens += c.maxTokens ?? suite.defaultMaxTokens;
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

/**
 * Pure, zero-burn read-only benchmark run planner returning BOTH the strictly zero-PII
 * `BenchmarkPlan` projection AND internal `targetBindings` (`rawAccountId` / `rawModelId`)
 * for gateway execution so accounts whose IDs trigger external redaction still resolve cleanly
 * against the live pool without leaking raw IDs externally.
 */
export function planBenchmarkRunWithBindings(
  options: PlanBenchmarkRunOptions,
): PlanBenchmarkRunWithBindingsResult {
  if (!options || typeof options !== "object" || !Array.isArray(options.accounts)) {
    throw new BenchmarkValidationError(
      "Benchmark planning requires an options object with an 'accounts' array.",
    );
  }
  const ctx = buildScrubContext(options.homeDir);
  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  const rawReq = options.request ?? {};
  if (!isPlainObject(rawReq)) {
    throw new BenchmarkValidationError("Benchmark plan request must be a plain JSON object.");
  }
  assertCleanObjectKeys(rawReq, ALLOWED_PLAN_REQUEST_KEYS, "benchmark plan request", ctx);

  let trustTier: TrustTier = "private";
  if (rawReq.trustTier !== undefined) {
    if (
      typeof rawReq.trustTier !== "string" ||
      !VALID_TRUST_TIERS.has(rawReq.trustTier as TrustTier)
    ) {
      throw new BenchmarkValidationError(
        `Invalid 'trustTier'. Expected one of: ${[...VALID_TRUST_TIERS].join(", ")}.`,
      );
    }
    trustTier = rawReq.trustTier as TrustTier;
  }

  if (
    rawReq.requireZeroDataRetention !== undefined &&
    typeof rawReq.requireZeroDataRetention !== "boolean"
  ) {
    throw new BenchmarkValidationError("Field 'requireZeroDataRetention' must be a boolean.");
  }
  const requireZeroDataRetention =
    rawReq.requireZeroDataRetention === true || trustTier === "regulated";

  let weight: TaskWeight = "medium";
  if (rawReq.weight !== undefined) {
    if (typeof rawReq.weight !== "string" || !VALID_WEIGHTS.has(rawReq.weight as TaskWeight)) {
      throw new BenchmarkValidationError(
        `Invalid 'weight'. Expected one of: ${[...VALID_WEIGHTS].join(", ")}.`,
      );
    }
    weight = rawReq.weight as TaskWeight;
  }

  let trafficClass: TrafficClass = "arena";
  if (rawReq.trafficClass !== undefined) {
    if (
      typeof rawReq.trafficClass !== "string" ||
      !VALID_TRAFFIC_CLASSES.has(rawReq.trafficClass as TrafficClass)
    ) {
      throw new BenchmarkValidationError(
        `Invalid 'trafficClass'. Expected one of: ${[...VALID_TRAFFIC_CLASSES].join(", ")}.`,
      );
    }
    trafficClass = rawReq.trafficClass as TrafficClass;
  }

  if (rawReq.dryRun !== undefined && typeof rawReq.dryRun !== "boolean") {
    throw new BenchmarkValidationError("Field 'dryRun' must be a boolean.");
  }
  const dryRun = rawReq.dryRun === true;

  if (rawReq.recordCalibration !== undefined && typeof rawReq.recordCalibration !== "boolean") {
    throw new BenchmarkValidationError("Field 'recordCalibration' must be a boolean.");
  }
  const recordCalibration = rawReq.recordCalibration === true;

  if (rawReq.respectPlanLimits !== undefined && typeof rawReq.respectPlanLimits !== "boolean") {
    throw new BenchmarkValidationError("Field 'respectPlanLimits' must be a boolean.");
  }
  const respectPlanLimits = rawReq.respectPlanLimits ?? respectPlanLimitsByDefault();

  let maxTargets: number | undefined;
  if (rawReq.maxTargets !== undefined) {
    if (
      typeof rawReq.maxTargets !== "number" ||
      !Number.isInteger(rawReq.maxTargets) ||
      rawReq.maxTargets < 1 ||
      rawReq.maxTargets > MAX_BENCHMARK_TARGETS
    ) {
      throw new BenchmarkValidationError(
        `Field 'maxTargets' must be an integer between 1 and ${MAX_BENCHMARK_TARGETS}.`,
      );
    }
    maxTargets = rawReq.maxTargets;
  }

  let maxTokensOverride: number | undefined;
  if (rawReq.maxTokens !== undefined) {
    if (
      typeof rawReq.maxTokens !== "number" ||
      !Number.isInteger(rawReq.maxTokens) ||
      rawReq.maxTokens < BENCHMARK_MAX_TOKENS_MIN ||
      rawReq.maxTokens > BENCHMARK_MAX_TOKENS_MAX
    ) {
      throw new BenchmarkValidationError(
        `Field 'maxTokens' must be an integer between ${BENCHMARK_MAX_TOKENS_MIN} and ${BENCHMARK_MAX_TOKENS_MAX}.`,
      );
    }
    maxTokensOverride = rawReq.maxTokens;
  }

  let rawTargets: BenchmarkTargetInput[] | undefined;
  if (rawReq.targets !== undefined) {
    if (!Array.isArray(rawReq.targets)) {
      throw new BenchmarkValidationError("Field 'targets' must be an array.");
    }
    if (rawReq.targets.length > MAX_BENCHMARK_TARGETS) {
      throw new BenchmarkValidationError(
        `Requested ${rawReq.targets.length} targets exceeds maximum of ${MAX_BENCHMARK_TARGETS}.`,
      );
    }
    rawTargets = rawReq.targets as BenchmarkTargetInput[];
  }

  const resolvedSuite = resolveBenchmarkSuite(
    { suiteId: rawReq.suiteId, customSuite: rawReq.customSuite },
    options.homeDir,
  );
  const suite: BenchmarkSuiteSpec =
    maxTokensOverride !== undefined
      ? {
          ...resolvedSuite,
          defaultMaxTokens: maxTokensOverride,
          cases: resolvedSuite.cases.map((c) => ({
            ...c,
            maxTokens: maxTokensOverride,
          })),
        }
      : resolvedSuite;
  const perTargetTokens = estimateSuiteTokensPerTarget(suite);

  const targetResolution = resolveBenchmarkTargetsInternal(options.accounts, rawTargets, {
    taskClass: suite.taskClass,
    maxTargets,
    trustTier,
    requireZeroDataRetention,
    weight,
    trafficClass,
    respectPlanLimits,
    estimatedTokensPerTarget: perTargetTokens.totalTokens,
    customModelCatalog: options.customModelCatalog,
    customBenchmarkPriors: options.customBenchmarkPriors,
    observations: options.observations,
    trajectories: options.trajectories,
    guardrailsConfig: options.guardrailsConfig,
    currentSpend: options.currentSpend,
    quotaReservations: options.quotaReservations,
    nowMs,
    homeDir: options.homeDir,
  });

  const advisories = [...targetResolution.advisories];
  if (dryRun && recordCalibration) {
    advisories.push(
      "Dry-run mode enabled: zero provider calls will be made and calibration will not be recorded.",
    );
  }
  if (targetResolution.targets.length === 0) {
    advisories.push("No eligible benchmark targets matched the current pool and policy filters.");
  }

  const guardrailBlocked =
    targetResolution.targets.length === 0 &&
    targetResolution.disqualified.some(
      (d) =>
        d.reasonCode === "guardrail_budget_blocked" || d.reasonCode === "guardrail_reserve_floor",
    );
  let guardrailSummary: string | undefined;
  if (targetResolution.guardrails?.enabled) {
    const g = targetResolution.guardrails;
    const parts: string[] = [];
    if (g.breaches.length > 0) {
      parts.push(g.breaches.map((b) => b.message).join("; "));
    }
    if (g.protectedPools.length > 0) {
      parts.push(
        `${g.protectedPools.length} pool(s) held in interactive reserve floor for '${trafficClass}' traffic.`,
      );
    }
    guardrailSummary =
      parts.length > 0
        ? `Guardrails (${g.action}): ${parts.join(" ")}`
        : `Guardrails (${g.action}): within configured spend and reserve bounds.`;
  }

  const targetCount = targetResolution.targets.length;
  const totalInvocations = targetCount * suite.cases.length;
  const estimatedPromptTokens = targetCount * perTargetTokens.promptTokens;
  const estimatedCompletionTokens = targetCount * perTargetTokens.completionTokens;
  const estimatedTotalTokens = targetCount * perTargetTokens.totalTokens;
  const estimatedUsd = round4(targetResolution.targets.reduce((sum, t) => sum + t.estimatedUsd, 0));
  const estimatedAvoidedPaygUsd = round4(
    targetResolution.targets.reduce((sum, t) => sum + t.estimatedAvoidedPaygUsd, 0),
  );

  const safePlan = projectSafeBenchmarkPlan(
    {
      schemaVersion: 1,
      plannedAt: new Date(nowMs).toISOString(),
      suite: summarizeBenchmarkSuite(suite, options.homeDir),
      trustTier,
      requireZeroDataRetention,
      weight,
      trafficClass,
      dryRun,
      recordCalibration,
      targets: targetResolution.targets,
      disqualified: targetResolution.disqualified,
      totalInvocations,
      estimatedPromptTokens,
      estimatedCompletionTokens,
      estimatedTotalTokens,
      estimatedUsd,
      estimatedAvoidedPaygUsd,
      guardrailBlocked,
      ...(guardrailSummary ? { guardrailSummary } : {}),
      advisories,
    },
    options.homeDir,
  );

  const targetBindings: ResolvedBenchmarkTargetBinding[] = [];
  for (let i = 0; i < targetResolution.bindings.length && i < safePlan.targets.length; i += 1) {
    const rawBinding = targetResolution.bindings[i];
    const projectedTarget = safePlan.targets[i];
    if (!rawBinding || !projectedTarget) continue;
    targetBindings.push({
      targetIndex: i,
      target: projectedTarget,
      rawAccountId: rawBinding.rawAccountId,
      rawModelId: rawBinding.rawModelId,
    });
  }

  return { plan: safePlan, targetBindings };
}

/**
 * Pure, zero-burn read-only benchmark run planner.
 * Resolves suite, validates bounds, matches targets against pool + custom catalog,
 * estimates token/cost budgets, checks ZDR/trust/guardrails, and returns a strictly zero-PII,
 * zero-prompt `BenchmarkPlan`.
 */
export function planBenchmarkRun(options: PlanBenchmarkRunOptions): BenchmarkPlan {
  return planBenchmarkRunWithBindings(options).plan;
}

/**
 * Linear O(N) extractor for outer markdown JSON code fences (e.g. ```json ... ```).
 * Never uses backtracking regexes.
 */
function unwrapJsonFenceLinear(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  const firstNl = trimmed.indexOf("\n");
  if (firstNl < 0) return trimmed;
  const header = trimmed.slice(3, firstNl).trim().toLowerCase();
  if (header !== "" && header !== "json") return trimmed;
  const closingIdx = trimmed.lastIndexOf("```");
  if (closingIdx <= firstNl) return trimmed;
  const afterClose = trimmed.slice(closingIdx + 3).trim();
  if (afterClose.length > 0) return trimmed;
  return trimmed.slice(firstNl + 1, closingIdx).trim();
}

/**
 * Parses a JSON object strictly: rejects arrays, null, primitives, and any own prototype-pollution
 * key (`__proto__`, `constructor`, `prototype`) anywhere in the parsed tree using an iterative O(N) walk.
 */
function parseSafeJsonObject(raw: string): {
  ok: boolean;
  obj?: Record<string, unknown>;
  error?: string;
} {
  const candidate = unwrapJsonFenceLinear(raw);
  if (!candidate) {
    return { ok: false, error: "Response is empty; expected a JSON object." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate) as unknown;
  } catch {
    return { ok: false, error: "Response is not valid JSON." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Parsed JSON must be a plain object (not an array or primitive)." };
  }

  // Iterative traversal to detect own forbidden prototype keys without risking stack overflow.
  const stack: unknown[] = [parsed];
  let visited = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    visited += 1;
    if (visited > MAX_JSON_INSPECT_NODES) {
      return { ok: false, error: "Parsed JSON exceeds maximum node inspection limit." };
    }
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i += 1) {
        const item = current[i];
        if (item && typeof item === "object") stack.push(item);
      }
      continue;
    }
    for (const key of Object.getOwnPropertyNames(current)) {
      if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(key.toLowerCase())) {
        return { ok: false, error: "Parsed JSON contains a forbidden prototype key." };
      }
      const val = (current as Record<string, unknown>)[key];
      if (val && typeof val === "object") {
        stack.push(val);
      }
    }
  }

  return { ok: true, obj: parsed as Record<string, unknown> };
}

/**
 * Deterministically grades a model's response against all declarative assertions on a case.
 * Never leaks raw response text into assertion outcomes or error details.
 */
export function gradeBenchmarkCaseResponse(
  caseSpec: BenchmarkCaseSpec,
  responseText: string,
  latencyMs: number,
  fallbackTaskClass: TaskClass = "backend_implementation",
): BenchmarkCaseGrade {
  if (!caseSpec || typeof caseSpec !== "object" || !Array.isArray(caseSpec.assertions)) {
    throw new BenchmarkValidationError("Valid BenchmarkCaseSpec with assertions is required.");
  }
  if (caseSpec.assertions.length === 0) {
    throw new BenchmarkValidationError("Benchmark case must contain at least 1 assertion.");
  }
  if (caseSpec.assertions.length > MAX_BENCHMARK_ASSERTIONS_PER_CASE) {
    throw new BenchmarkValidationError(
      `Benchmark case exceeds maximum of ${MAX_BENCHMARK_ASSERTIONS_PER_CASE} assertions.`,
    );
  }

  const text = typeof responseText === "string" ? responseText : "";
  const latencyValid =
    typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0;
  const safeLatencyMs = latencyValid ? Math.round(latencyMs) : 0;
  const taskClass: TaskClass =
    caseSpec.taskClass && VALID_TASK_CLASSES.has(caseSpec.taskClass)
      ? caseSpec.taskClass
      : VALID_TASK_CLASSES.has(fallbackTaskClass)
        ? fallbackTaskClass
        : "backend_implementation";

  const outcomes: BenchmarkAssertionOutcome[] = [];
  let passedCount = 0;

  for (let i = 0; i < caseSpec.assertions.length; i += 1) {
    const assertion = validateBenchmarkAssertion(caseSpec.assertions[i]);
    let passed = false;
    let detail = "";

    switch (assertion.type) {
      case "contains": {
        const caseSensitive = assertion.caseSensitive !== false;
        const haystack = caseSensitive ? text : text.toLowerCase();
        const needle = caseSensitive ? assertion.value : assertion.value.toLowerCase();
        passed = haystack.includes(needle);
        detail = passed
          ? `Assertion #${i + 1} (contains): matched expected substring.`
          : `Assertion #${i + 1} (contains): expected substring not found.`;
        break;
      }

      case "not_contains": {
        const caseSensitive = assertion.caseSensitive !== false;
        const haystack = caseSensitive ? text : text.toLowerCase();
        const needle = caseSensitive ? assertion.value : assertion.value.toLowerCase();
        passed = !haystack.includes(needle);
        detail = passed
          ? `Assertion #${i + 1} (not_contains): forbidden substring absent.`
          : `Assertion #${i + 1} (not_contains): forbidden substring detected.`;
        break;
      }

      case "json_object": {
        const parsed = parseSafeJsonObject(text);
        if (!parsed.ok || !parsed.obj) {
          passed = false;
          detail = `Assertion #${i + 1} (json_object): ${parsed.error ?? "invalid JSON object"}`;
        } else {
          const reqKeys = assertion.requiredKeys ?? [];
          const missing = reqKeys.filter((k) => !Object.hasOwn(parsed.obj as object, k));
          if (missing.length > 0) {
            passed = false;
            detail = `Assertion #${i + 1} (json_object): missing required key(s): ${missing.join(", ")}.`;
          } else {
            passed = true;
            detail =
              reqKeys.length > 0
                ? `Assertion #${i + 1} (json_object): valid JSON object with all ${reqKeys.length} required key(s).`
                : `Assertion #${i + 1} (json_object): valid JSON object.`;
          }
        }
        break;
      }

      case "min_chars": {
        passed = text.length >= assertion.value;
        detail = passed
          ? `Assertion #${i + 1} (min_chars): response length ${text.length} >= ${assertion.value}.`
          : `Assertion #${i + 1} (min_chars): response length ${text.length} < ${assertion.value}.`;
        break;
      }

      case "max_latency_ms": {
        passed = latencyValid && safeLatencyMs <= assertion.value;
        detail = !latencyValid
          ? `Assertion #${i + 1} (max_latency_ms): invalid non-finite or negative latency.`
          : passed
            ? `Assertion #${i + 1} (max_latency_ms): latency ${safeLatencyMs}ms <= ${assertion.value}ms.`
            : `Assertion #${i + 1} (max_latency_ms): latency ${safeLatencyMs}ms > ${assertion.value}ms.`;
        break;
      }
    }

    if (passed) passedCount += 1;
    outcomes.push({
      index: i,
      type: assertion.type,
      passed,
      detail,
    });
  }

  const totalAssertions = outcomes.length;
  const qualityScore = totalAssertions > 0 ? round4(passedCount / totalAssertions) : 0;

  return {
    caseId: caseSpec.id,
    taskClass,
    passed: passedCount === totalAssertions,
    qualityScore,
    passedAssertions: passedCount,
    totalAssertions,
    latencyMs: safeLatencyMs,
    responseChars: text.length,
    assertionOutcomes: outcomes,
  };
}

/**
 * Converts completed benchmark case results into EmpiricalObservation[] records
 * ready for `store.appendObservation(...)` / `store.saveObservations(...)`.
 * Returns `[]` for dry-run plans so zero-burn previews never pollute calibration.
 */
export function buildCalibrationObservations(
  plan: BenchmarkPlan,
  caseResults: readonly BenchmarkCaseResult[],
  nowMs = Date.now(),
  homeDir?: string,
): EmpiricalObservation[] {
  if (!plan || plan.dryRun === true || !Array.isArray(caseResults) || caseResults.length === 0) {
    return [];
  }
  const ctx = buildScrubContext(homeDir);
  const safeNowMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const updatedAt = new Date(safeNowMs).toISOString();

  const caseTaskClassById = new Map<string, TaskClass>();
  for (const c of plan.suite.cases ?? []) {
    if (c && VALID_TASK_CLASSES.has(c.taskClass)) {
      caseTaskClassById.set(c.id, c.taskClass);
    }
  }
  const suiteTaskClass: TaskClass = VALID_TASK_CLASSES.has(plan.suite.taskClass)
    ? plan.suite.taskClass
    : "backend_implementation";

  interface ObsAcc {
    modelId: string;
    taskClass: TaskClass;
    trials: number;
    successes: number;
    latencySum: number;
    latencyCount: number;
    tokenSum: number;
    tokenCount: number;
  }

  const grouped = new Map<string, ObsAcc>();

  for (const r of caseResults) {
    if (!r || typeof r !== "object" || r.status === "skipped") continue;
    const rawModelId = typeof r.modelId === "string" ? r.modelId.trim() : "";
    if (!isSafeModelIdWithContext(rawModelId, ctx)) continue;

    const resolvedTaskClass: TaskClass =
      r.taskClass && VALID_TASK_CLASSES.has(r.taskClass)
        ? r.taskClass
        : (caseTaskClassById.get(r.caseId) ?? suiteTaskClass);

    const key = `${rawModelId}\0${resolvedTaskClass}`;
    let acc = grouped.get(key);
    if (!acc) {
      acc = {
        modelId: rawModelId,
        taskClass: resolvedTaskClass,
        trials: 0,
        successes: 0,
        latencySum: 0,
        latencyCount: 0,
        tokenSum: 0,
        tokenCount: 0,
      };
      grouped.set(key, acc);
    }

    acc.trials += 1;
    if (r.status === "completed") {
      acc.successes += clamp01(r.qualityScore);
      if (typeof r.latencyMs === "number" && Number.isFinite(r.latencyMs) && r.latencyMs > 0) {
        acc.latencySum += r.latencyMs;
        acc.latencyCount += 1;
      }
    }

    const tokens =
      typeof r.totalTokens === "number" && Number.isFinite(r.totalTokens) && r.totalTokens > 0
        ? Math.floor(r.totalTokens)
        : nonNegInt(r.promptTokens) + nonNegInt(r.completionTokens);
    if (tokens > 0) {
      acc.tokenSum += tokens;
      acc.tokenCount += 1;
    }
  }

  const observations: EmpiricalObservation[] = [];
  for (const acc of grouped.values()) {
    if (acc.trials <= 0) continue;
    const successes = round4(clamp(acc.successes, 0, acc.trials));
    const avgLatencyMs =
      acc.latencyCount > 0 ? Math.round(acc.latencySum / acc.latencyCount) : undefined;
    const avgTokensPerTask =
      acc.tokenCount > 0 ? Math.round(acc.tokenSum / acc.tokenCount) : undefined;
    observations.push({
      modelId: acc.modelId,
      taskClass: acc.taskClass,
      trials: acc.trials,
      successes,
      updatedAt,
      ...(avgLatencyMs !== undefined && avgLatencyMs > 0 ? { avgLatencyMs } : {}),
      ...(avgTokensPerTask !== undefined && avgTokensPerTask > 0 ? { avgTokensPerTask } : {}),
    });
  }

  observations.sort((a, b) => {
    const modelCmp = a.modelId.localeCompare(b.modelId);
    if (modelCmp !== 0) return modelCmp;
    return a.taskClass.localeCompare(b.taskClass);
  });

  return observations;
}

/**
 * Aggregates per-case benchmark execution results into a ranked per-target scoreboard,
 * winner summary, and calibration observations, projected strictly free of prompts,
 * raw responses, and PII.
 */
export function aggregateBenchmarkResults(
  plan: BenchmarkPlan,
  caseResults: readonly BenchmarkCaseResult[],
  nowMs = Date.now(),
  homeDir?: string,
): BenchmarkRunReport {
  const safePlan = projectSafeBenchmarkPlan(plan, homeDir);
  const safeNowMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const generatedAt = new Date(safeNowMs).toISOString();
  const ctx = buildScrubContext(homeDir);

  const planTargetByKey = new Map(safePlan.targets.map((t) => [t.targetKey, t]));
  const caseTaskClassById = new Map(safePlan.suite.cases.map((c) => [c.id, c.taskClass]));

  interface TargetAcc {
    targetKey: string;
    accountId: string;
    accountLabel: string;
    provider: ProviderKind;
    family: ModelFamily;
    modelId: string;
    billingKind: AccountBillingKind;
    totalCases: number;
    completedCases: number;
    passedCases: number;
    failedCases: number;
    timedOutCases: number;
    errorCases: number;
    qualitySum: number;
    latencies: number[];
    totalTokens: number;
    tokenCases: number;
    estimatedUsd: number;
  }

  const accByTarget = new Map<string, TargetAcc>();
  for (const t of safePlan.targets) {
    accByTarget.set(t.targetKey, {
      targetKey: t.targetKey,
      accountId: t.accountId,
      accountLabel: t.accountLabel,
      provider: t.provider,
      family: t.family,
      modelId: t.modelId,
      billingKind: t.billingKind,
      totalCases: 0,
      completedCases: 0,
      passedCases: 0,
      failedCases: 0,
      timedOutCases: 0,
      errorCases: 0,
      qualitySum: 0,
      latencies: [],
      totalTokens: 0,
      tokenCases: 0,
      estimatedUsd: 0,
    });
  }

  const normalizedResults: BenchmarkCaseResult[] = [];
  for (const raw of caseResults ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const safeAccId = sanitizeSafeAccountId(raw.accountId, ctx);
    const safeModelId = sanitizeSafeModelId(raw.modelId, ctx);
    const computedKey = `${safeAccId}::${safeModelId}`;
    const planTarget = planTargetByKey.get(raw.targetKey) ?? planTargetByKey.get(computedKey);
    const resolvedAccId = planTarget ? planTarget.accountId : safeAccId;
    const resolvedModelId = planTarget ? planTarget.modelId : safeModelId;
    const targetKey = planTarget ? planTarget.targetKey : computedKey;
    const provider: ProviderKind = planTarget
      ? planTarget.provider
      : VALID_PROVIDERS.has(raw.provider)
        ? raw.provider
        : "custom";
    const family: ModelFamily = planTarget
      ? planTarget.family
      : raw.family && VALID_FAMILIES.has(raw.family)
        ? raw.family
        : lookupModelSpec(resolvedModelId).family;
    const accountLabel = planTarget
      ? planTarget.accountLabel
      : sanitizeSafeLabel(raw.accountLabel, resolvedAccId, ctx);
    const billingKind: AccountBillingKind = planTarget ? planTarget.billingKind : "api_payg";
    const status: BenchmarkCaseRunStatus = VALID_CASE_RUN_STATUSES.has(raw.status)
      ? raw.status
      : "failed";
    const safeCaseId = sanitizeSafeSlugId(raw.caseId, "unknown-case", ctx);
    const taskClass: TaskClass =
      raw.taskClass && VALID_TASK_CLASSES.has(raw.taskClass)
        ? raw.taskClass
        : (caseTaskClassById.get(safeCaseId) ?? safePlan.suite.taskClass);
    const qualityScore = status === "completed" ? round4(clamp01(raw.qualityScore)) : 0;
    const passed = status === "completed" && raw.passed === true;
    const latencyMs = nonNegInt(raw.latencyMs);
    const promptTokens = nonNegInt(raw.promptTokens);
    const completionTokens = nonNegInt(raw.completionTokens);
    const totalTokens =
      typeof raw.totalTokens === "number" && Number.isFinite(raw.totalTokens) && raw.totalTokens > 0
        ? Math.floor(raw.totalTokens)
        : promptTokens + completionTokens;
    const estimatedUsd =
      typeof raw.estimatedUsd === "number" &&
      Number.isFinite(raw.estimatedUsd) &&
      raw.estimatedUsd > 0
        ? round4(raw.estimatedUsd)
        : 0;

    const cleanOutcomes: BenchmarkAssertionOutcome[] = [];
    for (let i = 0; i < (raw.assertionOutcomes ?? []).length; i += 1) {
      const o = raw.assertionOutcomes[i];
      if (!o || typeof o !== "object" || !VALID_ASSERTION_TYPES.has(o.type)) continue;
      cleanOutcomes.push({
        index: nonNegInt(o.index),
        type: o.type,
        passed: o.passed === true,
        detail: scrubWithContext(o.detail ?? "", ctx).slice(0, 240),
      });
    }

    const cleanResult: BenchmarkCaseResult = {
      targetKey,
      accountId: resolvedAccId,
      accountLabel,
      provider,
      family,
      modelId: resolvedModelId,
      caseId: safeCaseId,
      taskClass,
      status,
      passed,
      qualityScore,
      latencyMs,
      ...(promptTokens > 0 ? { promptTokens } : {}),
      ...(completionTokens > 0 ? { completionTokens } : {}),
      ...(totalTokens > 0 ? { totalTokens } : {}),
      ...(estimatedUsd > 0 ? { estimatedUsd } : {}),
      ...(typeof raw.responseChars === "number" &&
      Number.isFinite(raw.responseChars) &&
      raw.responseChars >= 0
        ? { responseChars: Math.floor(raw.responseChars) }
        : {}),
      assertionOutcomes: cleanOutcomes,
      ...(typeof raw.error === "string" && raw.error.trim()
        ? { error: scrubWithContext(raw.error, ctx).slice(0, 240) }
        : {}),
    };
    normalizedResults.push(cleanResult);

    let acc = accByTarget.get(targetKey);
    if (!acc) {
      acc = {
        targetKey,
        accountId: resolvedAccId,
        accountLabel,
        provider,
        family,
        modelId: resolvedModelId,
        billingKind,
        totalCases: 0,
        completedCases: 0,
        passedCases: 0,
        failedCases: 0,
        timedOutCases: 0,
        errorCases: 0,
        qualitySum: 0,
        latencies: [],
        totalTokens: 0,
        tokenCases: 0,
        estimatedUsd: 0,
      };
      accByTarget.set(targetKey, acc);
    }

    if (status === "skipped") continue;
    acc.totalCases += 1;
    if (status === "completed") {
      acc.completedCases += 1;
      acc.qualitySum += qualityScore;
      if (passed) {
        acc.passedCases += 1;
      } else {
        acc.failedCases += 1;
      }
      if (latencyMs > 0) {
        acc.latencies.push(latencyMs);
      }
    } else if (status === "timed_out") {
      acc.timedOutCases += 1;
      acc.failedCases += 1;
    } else {
      acc.errorCases += 1;
      acc.failedCases += 1;
    }

    if (totalTokens > 0) {
      acc.totalTokens += totalTokens;
      acc.tokenCases += 1;
    }
    acc.estimatedUsd = round4(acc.estimatedUsd + estimatedUsd);
  }

  const scoreboard: BenchmarkTargetScoreboardEntry[] = [];
  for (const acc of accByTarget.values()) {
    const sortedLatencies = [...acc.latencies].sort((a, b) => a - b);
    const avgLatencyMs =
      sortedLatencies.length > 0
        ? Math.round(sortedLatencies.reduce((s, v) => s + v, 0) / sortedLatencies.length)
        : null;
    const p50LatencyMs = computePercentile(sortedLatencies, 50);
    const p95LatencyMs = computePercentile(sortedLatencies, 95);
    const passRate = acc.totalCases > 0 ? round4(clamp01(acc.passedCases / acc.totalCases)) : 0;
    const avgQualityScore =
      acc.totalCases > 0 ? round4(clamp01(acc.qualitySum / acc.totalCases)) : 0;
    const avgTokensPerCase =
      acc.tokenCases > 0 ? Math.round(acc.totalTokens / acc.tokenCases) : null;

    scoreboard.push({
      rank: 0,
      targetKey: acc.targetKey,
      accountId: acc.accountId,
      accountLabel: acc.accountLabel,
      provider: acc.provider,
      family: acc.family,
      modelId: acc.modelId,
      billingKind: acc.billingKind,
      totalCases: acc.totalCases,
      completedCases: acc.completedCases,
      passedCases: acc.passedCases,
      failedCases: acc.failedCases,
      timedOutCases: acc.timedOutCases,
      errorCases: acc.errorCases,
      passRate,
      avgQualityScore,
      avgLatencyMs,
      p50LatencyMs,
      p95LatencyMs,
      totalTokens: acc.totalTokens,
      avgTokensPerCase,
      estimatedUsd: round4(acc.estimatedUsd),
      winner: false,
    });
  }

  scoreboard.sort((a, b) => {
    if (b.avgQualityScore !== a.avgQualityScore) return b.avgQualityScore - a.avgQualityScore;
    if (b.passRate !== a.passRate) return b.passRate - a.passRate;
    const aLat = a.p50LatencyMs ?? Number.POSITIVE_INFINITY;
    const bLat = b.p50LatencyMs ?? Number.POSITIVE_INFINITY;
    if (aLat !== bLat) return aLat - bLat;
    if (a.estimatedUsd !== b.estimatedUsd) return a.estimatedUsd - b.estimatedUsd;
    const modelCmp = a.modelId.localeCompare(b.modelId);
    if (modelCmp !== 0) return modelCmp;
    return a.accountId.localeCompare(b.accountId);
  });

  for (let i = 0; i < scoreboard.length; i += 1) {
    const entry = scoreboard[i];
    if (entry) entry.rank = i + 1;
  }

  let winner: BenchmarkRunWinner | null = null;
  const top = scoreboard[0];
  if (top && top.completedCases > 0 && (top.avgQualityScore > 0 || top.passedCases > 0)) {
    top.winner = true;
    winner = {
      targetKey: top.targetKey,
      accountId: top.accountId,
      accountLabel: top.accountLabel,
      provider: top.provider,
      modelId: top.modelId,
      passRate: top.passRate,
      avgQualityScore: top.avgQualityScore,
      p50LatencyMs: top.p50LatencyMs,
    };
  }

  const executedResults = normalizedResults.filter((r) => r.status !== "skipped");
  const totalExecutions = executedResults.length;
  const overallPassed = executedResults.filter((r) => r.passed).length;
  const overallQualitySum = executedResults.reduce(
    (sum, r) => sum + (r.status === "completed" ? r.qualityScore : 0),
    0,
  );
  const overallPassRate = totalExecutions > 0 ? round4(overallPassed / totalExecutions) : 0;
  const overallAvgQualityScore =
    totalExecutions > 0 ? round4(overallQualitySum / totalExecutions) : 0;
  const totalTokens = scoreboard.reduce((sum, e) => sum + e.totalTokens, 0);
  const totalEstimatedUsd = round4(scoreboard.reduce((sum, e) => sum + e.estimatedUsd, 0));

  const calibrationObservations = safePlan.dryRun
    ? []
    : buildCalibrationObservations(safePlan, normalizedResults, safeNowMs, homeDir);

  const advisories = [...safePlan.advisories];
  if (safePlan.dryRun) {
    advisories.push("Dry-run benchmark report: no live model executions were recorded.");
  }

  return projectSafeBenchmarkRunReport(
    {
      schemaVersion: 1,
      generatedAt,
      suite: safePlan.suite,
      dryRun: safePlan.dryRun,
      recordCalibration: safePlan.recordCalibration,
      trustTier: safePlan.trustTier,
      requireZeroDataRetention: safePlan.requireZeroDataRetention,
      totalTargets: scoreboard.length,
      totalCases: safePlan.suite.caseCount,
      totalExecutions,
      overallPassRate,
      overallAvgQualityScore,
      totalTokens,
      totalEstimatedUsd,
      winner,
      scoreboard,
      caseResults: normalizedResults,
      calibrationObservations,
      advisories,
    },
    homeDir,
  );
}

function projectSafeSuiteSummary(
  suite: BenchmarkSuiteSummary,
  ctx: ScrubContext,
): BenchmarkSuiteSummary {
  const safeTaskClass: TaskClass = VALID_TASK_CLASSES.has(suite?.taskClass)
    ? suite.taskClass
    : "backend_implementation";
  const defaultMaxTokens = clamp(
    Math.floor(suite?.defaultMaxTokens ?? DEFAULT_BENCHMARK_MAX_TOKENS),
    BENCHMARK_MAX_TOKENS_MIN,
    BENCHMARK_MAX_TOKENS_MAX,
  );
  const cases: BenchmarkSafeCaseSummary[] = [];
  let totalAssertions = 0;

  for (let i = 0; i < (suite?.cases ?? []).length && i < MAX_BENCHMARK_CASES; i += 1) {
    const c = suite.cases[i];
    if (!c || typeof c !== "object") continue;
    const assertionTypes = (c.assertionTypes ?? [])
      .filter((t): t is BenchmarkAssertionType => VALID_ASSERTION_TYPES.has(t))
      .slice(0, MAX_BENCHMARK_ASSERTIONS_PER_CASE);
    const assertionCount = Math.min(
      MAX_BENCHMARK_ASSERTIONS_PER_CASE,
      Math.max(assertionTypes.length, nonNegInt(c.assertionCount)),
    );
    totalAssertions += assertionCount;
    cases.push({
      id: sanitizeSafeSlugId(c.id, `case-${i + 1}`, ctx),
      title: sanitizeSafeLabel(c.title, `Case ${i + 1}`, ctx, MAX_CASE_TITLE_CHARS),
      taskClass: VALID_TASK_CLASSES.has(c.taskClass) ? c.taskClass : safeTaskClass,
      maxTokens: clamp(
        Math.floor(c.maxTokens ?? defaultMaxTokens),
        BENCHMARK_MAX_TOKENS_MIN,
        BENCHMARK_MAX_TOKENS_MAX,
      ),
      promptChars: nonNegInt(c.promptChars),
      assertionCount,
      assertionTypes,
    });
  }

  return {
    id: sanitizeSafeSlugId(suite?.id, "benchmark-suite", ctx),
    name: sanitizeSafeLabel(suite?.name, "Benchmark Suite", ctx, MAX_SUITE_NAME_CHARS),
    description: sanitizeSafeLabel(suite?.description, "", ctx, MAX_SUITE_DESCRIPTION_CHARS),
    builtin: suite?.builtin === true,
    taskClass: safeTaskClass,
    defaultMaxTokens,
    caseCount: cases.length,
    totalAssertions,
    cases,
  };
}

/**
 * Strictly projects a BenchmarkPlan with zero prompt text, zero raw responses,
 * zero PII/secrets/host-paths/emails, and zero unknown properties.
 */
export function projectSafeBenchmarkPlan(plan: BenchmarkPlan, homeDir?: string): BenchmarkPlan {
  const ctx = buildScrubContext(homeDir);
  const plannedTs = typeof plan?.plannedAt === "string" ? Date.parse(plan.plannedAt) : Number.NaN;
  const plannedAt = Number.isFinite(plannedTs)
    ? new Date(plannedTs).toISOString()
    : new Date(0).toISOString();

  const safeTargets: ResolvedBenchmarkTarget[] = [];
  for (const t of plan?.targets ?? []) {
    if (!t || typeof t !== "object") continue;
    const accountId = sanitizeSafeAccountId(t.accountId, ctx);
    const modelId = sanitizeSafeModelId(t.modelId, ctx);
    const provider: ProviderKind = VALID_PROVIDERS.has(t.provider) ? t.provider : "custom";
    const family: ModelFamily = VALID_FAMILIES.has(t.family) ? t.family : "open_weights";
    const billingKind: AccountBillingKind = VALID_BILLING_KINDS.has(t.billingKind)
      ? t.billingKind
      : "api_payg";
    const safePool = normalizePoolId(t.poolId);
    safeTargets.push({
      targetKey: `${accountId}::${modelId}`,
      requestedSpec: sanitizeSafeTargetSpec(t.requestedSpec, ctx),
      accountId,
      accountLabel: sanitizeSafeLabel(t.accountLabel, accountId, ctx),
      provider,
      ...(t.adapterKind && VALID_ADAPTER_KINDS.has(t.adapterKind)
        ? { adapterKind: t.adapterKind }
        : {}),
      family,
      modelId,
      ...(safePool ? { poolId: safePool } : {}),
      billingKind,
      zeroDataRetention: t.zeroDataRetention === true,
      priorEvalScore: round4(clamp01(Number(t.priorEvalScore) || 0)),
      paygBlendedCostPer1M: round4(Math.max(0, Number(t.paygBlendedCostPer1M) || 0)),
      estimatedTokens: nonNegInt(t.estimatedTokens),
      estimatedUsd: round4(Math.max(0, Number(t.estimatedUsd) || 0)),
      estimatedAvoidedPaygUsd: round4(Math.max(0, Number(t.estimatedAvoidedPaygUsd) || 0)),
    });
  }

  const safeDisqualified: DisqualifiedBenchmarkTarget[] = [];
  for (const d of plan?.disqualified ?? []) {
    if (!d || typeof d !== "object") continue;
    safeDisqualified.push({
      requestedSpec: sanitizeSafeTargetSpec(d.requestedSpec, ctx),
      ...(typeof d.accountId === "string" && d.accountId.trim()
        ? { accountId: sanitizeSafeAccountId(d.accountId, ctx) }
        : {}),
      ...(typeof d.accountLabel === "string" && d.accountLabel.trim()
        ? { accountLabel: sanitizeSafeLabel(d.accountLabel, "redacted-account", ctx) }
        : {}),
      ...(d.provider && VALID_PROVIDERS.has(d.provider) ? { provider: d.provider } : {}),
      ...(typeof d.modelId === "string" && d.modelId.trim()
        ? { modelId: sanitizeSafeModelId(d.modelId, ctx) }
        : {}),
      reasonCode: VALID_DISQUALIFY_REASONS.has(d.reasonCode) ? d.reasonCode : "model_not_found",
      detail: scrubWithContext(d.detail ?? "", ctx).slice(0, 240),
    });
  }

  const safeAdvisories: string[] = [];
  const seenAdv = new Set<string>();
  for (const adv of plan?.advisories ?? []) {
    const clean = scrubWithContext(adv ?? "", ctx).slice(0, 240);
    if (clean && !seenAdv.has(clean)) {
      seenAdv.add(clean);
      safeAdvisories.push(clean);
    }
  }

  const safeSuite = projectSafeSuiteSummary(plan?.suite, ctx);
  const safeGuardrailSummary =
    typeof plan?.guardrailSummary === "string" && plan.guardrailSummary.trim()
      ? scrubWithContext(plan.guardrailSummary, ctx).slice(0, 240)
      : undefined;

  return {
    schemaVersion: 1,
    plannedAt,
    suite: safeSuite,
    trustTier: VALID_TRUST_TIERS.has(plan?.trustTier) ? plan.trustTier : "private",
    requireZeroDataRetention: plan?.requireZeroDataRetention === true,
    weight: VALID_WEIGHTS.has(plan?.weight) ? plan.weight : "medium",
    trafficClass: VALID_TRAFFIC_CLASSES.has(plan?.trafficClass) ? plan.trafficClass : "arena",
    dryRun: plan?.dryRun === true,
    recordCalibration: plan?.recordCalibration === true,
    targets: safeTargets,
    disqualified: safeDisqualified,
    totalInvocations: nonNegInt(plan?.totalInvocations),
    estimatedPromptTokens: nonNegInt(plan?.estimatedPromptTokens),
    estimatedCompletionTokens: nonNegInt(plan?.estimatedCompletionTokens),
    estimatedTotalTokens: nonNegInt(plan?.estimatedTotalTokens),
    estimatedUsd: round4(Math.max(0, Number(plan?.estimatedUsd) || 0)),
    estimatedAvoidedPaygUsd: round4(Math.max(0, Number(plan?.estimatedAvoidedPaygUsd) || 0)),
    guardrailBlocked: plan?.guardrailBlocked === true,
    ...(safeGuardrailSummary ? { guardrailSummary: safeGuardrailSummary } : {}),
    advisories: safeAdvisories,
  };
}

/**
 * Strictly projects a BenchmarkRunReport with zero prompt text, zero raw responses,
 * zero PII/secrets/host-paths/emails, and zero unknown properties.
 */
export function projectSafeBenchmarkRunReport(
  report: BenchmarkRunReport,
  homeDir?: string,
): BenchmarkRunReport {
  const ctx = buildScrubContext(homeDir);
  const genTs =
    typeof report?.generatedAt === "string" ? Date.parse(report.generatedAt) : Number.NaN;
  const generatedAt = Number.isFinite(genTs)
    ? new Date(genTs).toISOString()
    : new Date(0).toISOString();

  const safeSuite = projectSafeSuiteSummary(report?.suite, ctx);

  const safeScoreboard: BenchmarkTargetScoreboardEntry[] = [];
  for (const e of report?.scoreboard ?? []) {
    if (!e || typeof e !== "object") continue;
    const accountId = sanitizeSafeAccountId(e.accountId, ctx);
    const modelId = sanitizeSafeModelId(e.modelId, ctx);
    safeScoreboard.push({
      rank: nonNegInt(e.rank),
      targetKey: `${accountId}::${modelId}`,
      accountId,
      accountLabel: sanitizeSafeLabel(e.accountLabel, accountId, ctx),
      provider: VALID_PROVIDERS.has(e.provider) ? e.provider : "custom",
      family: VALID_FAMILIES.has(e.family) ? e.family : "open_weights",
      modelId,
      billingKind: VALID_BILLING_KINDS.has(e.billingKind) ? e.billingKind : "api_payg",
      totalCases: nonNegInt(e.totalCases),
      completedCases: nonNegInt(e.completedCases),
      passedCases: nonNegInt(e.passedCases),
      failedCases: nonNegInt(e.failedCases),
      timedOutCases: nonNegInt(e.timedOutCases),
      errorCases: nonNegInt(e.errorCases),
      passRate: round4(clamp01(Number(e.passRate) || 0)),
      avgQualityScore: round4(clamp01(Number(e.avgQualityScore) || 0)),
      avgLatencyMs:
        typeof e.avgLatencyMs === "number" && Number.isFinite(e.avgLatencyMs) && e.avgLatencyMs > 0
          ? Math.round(e.avgLatencyMs)
          : null,
      p50LatencyMs:
        typeof e.p50LatencyMs === "number" && Number.isFinite(e.p50LatencyMs) && e.p50LatencyMs > 0
          ? Math.round(e.p50LatencyMs)
          : null,
      p95LatencyMs:
        typeof e.p95LatencyMs === "number" && Number.isFinite(e.p95LatencyMs) && e.p95LatencyMs > 0
          ? Math.round(e.p95LatencyMs)
          : null,
      totalTokens: nonNegInt(e.totalTokens),
      avgTokensPerCase:
        typeof e.avgTokensPerCase === "number" &&
        Number.isFinite(e.avgTokensPerCase) &&
        e.avgTokensPerCase > 0
          ? Math.round(e.avgTokensPerCase)
          : null,
      estimatedUsd: round4(Math.max(0, Number(e.estimatedUsd) || 0)),
      winner: e.winner === true,
    });
  }

  const safeCaseResults: BenchmarkCaseResult[] = [];
  for (const r of report?.caseResults ?? []) {
    if (!r || typeof r !== "object") continue;
    const accountId = sanitizeSafeAccountId(r.accountId, ctx);
    const modelId = sanitizeSafeModelId(r.modelId, ctx);
    const cleanOutcomes: BenchmarkAssertionOutcome[] = [];
    for (const o of r.assertionOutcomes ?? []) {
      if (!o || typeof o !== "object" || !VALID_ASSERTION_TYPES.has(o.type)) continue;
      cleanOutcomes.push({
        index: nonNegInt(o.index),
        type: o.type,
        passed: o.passed === true,
        detail: scrubWithContext(o.detail ?? "", ctx).slice(0, 240),
      });
    }
    const promptTokens = nonNegInt(r.promptTokens);
    const completionTokens = nonNegInt(r.completionTokens);
    const totalTokens = nonNegInt(r.totalTokens);
    const estimatedUsd = round4(Math.max(0, Number(r.estimatedUsd) || 0));
    const cleanError =
      typeof r.error === "string" && r.error.trim()
        ? scrubWithContext(r.error, ctx).slice(0, 240)
        : undefined;

    const status: BenchmarkCaseRunStatus = VALID_CASE_RUN_STATUSES.has(r.status)
      ? r.status
      : "failed";
    safeCaseResults.push({
      targetKey: `${accountId}::${modelId}`,
      accountId,
      accountLabel: sanitizeSafeLabel(r.accountLabel, accountId, ctx),
      provider: VALID_PROVIDERS.has(r.provider) ? r.provider : "custom",
      ...(r.family && VALID_FAMILIES.has(r.family) ? { family: r.family } : {}),
      modelId,
      caseId: sanitizeSafeSlugId(r.caseId, "unknown-case", ctx),
      ...(r.taskClass && VALID_TASK_CLASSES.has(r.taskClass) ? { taskClass: r.taskClass } : {}),
      status,
      passed: status === "completed" && r.passed === true,
      qualityScore: status === "completed" ? round4(clamp01(Number(r.qualityScore) || 0)) : 0,
      latencyMs: nonNegInt(r.latencyMs),
      ...(promptTokens > 0 ? { promptTokens } : {}),
      ...(completionTokens > 0 ? { completionTokens } : {}),
      ...(totalTokens > 0 ? { totalTokens } : {}),
      ...(estimatedUsd > 0 ? { estimatedUsd } : {}),
      ...(typeof r.responseChars === "number" &&
      Number.isFinite(r.responseChars) &&
      r.responseChars >= 0
        ? { responseChars: Math.floor(r.responseChars) }
        : {}),
      assertionOutcomes: cleanOutcomes,
      ...(cleanError ? { error: cleanError } : {}),
    });
  }

  const safeObservations: EmpiricalObservation[] = [];
  for (const obs of report?.calibrationObservations ?? []) {
    if (!obs || typeof obs !== "object") continue;
    if (!isSafeModelIdWithContext(obs.modelId, ctx)) continue;
    if (!VALID_TASK_CLASSES.has(obs.taskClass)) continue;
    const trials = round4(Math.max(0, Number(obs.trials) || 0));
    if (trials <= 0) continue;
    const successes = round4(clamp(Number(obs.successes) || 0, 0, trials));
    const ts = Date.parse(obs.updatedAt);
    safeObservations.push({
      modelId: obs.modelId,
      taskClass: obs.taskClass,
      trials,
      successes,
      updatedAt: Number.isFinite(ts) ? new Date(ts).toISOString() : new Date(0).toISOString(),
      ...(typeof obs.avgLatencyMs === "number" &&
      Number.isFinite(obs.avgLatencyMs) &&
      obs.avgLatencyMs > 0
        ? { avgLatencyMs: Math.round(obs.avgLatencyMs) }
        : {}),
      ...(typeof obs.avgTokensPerTask === "number" &&
      Number.isFinite(obs.avgTokensPerTask) &&
      obs.avgTokensPerTask > 0
        ? { avgTokensPerTask: Math.round(obs.avgTokensPerTask) }
        : {}),
    });
  }

  let safeWinner: BenchmarkRunWinner | null = null;
  if (report?.winner && typeof report.winner === "object") {
    const accountId = sanitizeSafeAccountId(report.winner.accountId, ctx);
    const modelId = sanitizeSafeModelId(report.winner.modelId, ctx);
    safeWinner = {
      targetKey: `${accountId}::${modelId}`,
      accountId,
      accountLabel: sanitizeSafeLabel(report.winner.accountLabel, accountId, ctx),
      provider: VALID_PROVIDERS.has(report.winner.provider) ? report.winner.provider : "custom",
      modelId,
      passRate: round4(clamp01(Number(report.winner.passRate) || 0)),
      avgQualityScore: round4(clamp01(Number(report.winner.avgQualityScore) || 0)),
      p50LatencyMs:
        typeof report.winner.p50LatencyMs === "number" &&
        Number.isFinite(report.winner.p50LatencyMs) &&
        report.winner.p50LatencyMs > 0
          ? Math.round(report.winner.p50LatencyMs)
          : null,
    };
  }

  const safeAdvisories: string[] = [];
  const seenAdv = new Set<string>();
  for (const adv of report?.advisories ?? []) {
    const clean = scrubWithContext(adv ?? "", ctx).slice(0, 240);
    if (clean && !seenAdv.has(clean)) {
      seenAdv.add(clean);
      safeAdvisories.push(clean);
    }
  }

  return {
    schemaVersion: 1,
    generatedAt,
    suite: safeSuite,
    dryRun: report?.dryRun === true,
    recordCalibration: report?.recordCalibration === true,
    trustTier: VALID_TRUST_TIERS.has(report?.trustTier) ? report.trustTier : "private",
    requireZeroDataRetention: report?.requireZeroDataRetention === true,
    totalTargets: safeScoreboard.length,
    totalCases: safeSuite.caseCount,
    totalExecutions: nonNegInt(report?.totalExecutions),
    overallPassRate: round4(clamp01(Number(report?.overallPassRate) || 0)),
    overallAvgQualityScore: round4(clamp01(Number(report?.overallAvgQualityScore) || 0)),
    totalTokens: nonNegInt(report?.totalTokens),
    totalEstimatedUsd: round4(Math.max(0, Number(report?.totalEstimatedUsd) || 0)),
    winner: safeWinner,
    scoreboard: safeScoreboard,
    caseResults: safeCaseResults,
    calibrationObservations: safeObservations,
    advisories: safeAdvisories,
  };
}

function formatLatencyPair(p50Ms: number | null, p95Ms: number | null): string {
  if (p50Ms === null && p95Ms === null) return "-";
  const p50Str = p50Ms !== null ? `${Math.round(p50Ms)}` : "-";
  const p95Str = p95Ms !== null ? `${Math.round(p95Ms)}` : "-";
  return `${p50Str}/${p95Str}ms`;
}

/**
 * Formats benchmark suites as clean zero-ANSI, zero-prompt CLI text.
 */
export function formatBenchmarkListText(
  suites: readonly BenchmarkSuiteSummary[] = listBuiltinBenchmarkSuites(),
  homeDir?: string,
): string {
  const ctx = buildScrubContext(homeDir);
  const safeSuites = suites.map((s) => projectSafeSuiteSummary(s, ctx));
  const lines: string[] = [
    `Headrace Multi-Model Prompt Benchmark Suites (${safeSuites.length} available)`,
  ];

  if (safeSuites.length === 0) {
    lines.push("No benchmark suites available.");
    return lines.join("\n");
  }

  const rule = "-".repeat(98);
  lines.push(rule);
  lines.push(
    `${"SUITE ID".padEnd(24)} ${"TASK CLASS".padEnd(24)} ${"CASES".padStart(5)} ${"CHECKS".padStart(6)} ${"MAX TOK".padStart(7)}  DESCRIPTION`,
  );
  lines.push(rule);

  for (const s of safeSuites) {
    lines.push(
      `${s.id.slice(0, 23).padEnd(24)} ${s.taskClass.slice(0, 23).padEnd(24)} ${String(s.caseCount).padStart(5)} ${String(s.totalAssertions).padStart(6)} ${String(s.defaultMaxTokens).padStart(7)}  ${s.description}`,
    );
  }
  lines.push(rule);
  return lines.join("\n");
}

/**
 * Formats a zero-burn BenchmarkPlan as clean zero-ANSI, zero-prompt CLI text.
 */
export function formatBenchmarkPlanText(plan: BenchmarkPlan, homeDir?: string): string {
  const safe = projectSafeBenchmarkPlan(plan, homeDir);
  const mode = safe.dryRun ? "dry-run (zero-burn)" : "live";
  const lines: string[] = [
    `Headrace Benchmark Plan: ${safe.suite.id} (${safe.suite.name})`,
    `TaskClass: ${safe.suite.taskClass} | Cases: ${safe.suite.caseCount} | Assertions: ${safe.suite.totalAssertions} | Mode: ${mode}`,
    `Policy: trustTier=${safe.trustTier}, ZDR=${safe.requireZeroDataRetention ? "required" : "optional"}, calibration=${safe.recordCalibration && !safe.dryRun ? "record" : "off"}`,
    `Budget Estimate: ${safe.totalInvocations} invocation(s), ~${safe.estimatedTotalTokens} tokens (${safe.estimatedPromptTokens} prompt + ${safe.estimatedCompletionTokens} completion), ~$${safe.estimatedUsd.toFixed(4)} direct USD ($${safe.estimatedAvoidedPaygUsd.toFixed(4)} avoided PAYG)`,
  ];

  if (safe.guardrailSummary) {
    lines.push(`Guardrails: ${safe.guardrailSummary}`);
  }

  if (safe.targets.length > 0) {
    const rule = "-".repeat(106);
    lines.push("", "Planned Targets:", rule);
    lines.push(
      `${"ACCOUNT".padEnd(20)} ${"PROVIDER".padEnd(12)} ${"MODEL".padEnd(30)} ${"BILLING".padEnd(13)} ${"PRIOR".padStart(6)} ${"TOKENS".padStart(8)} ${"EST USD".padStart(9)}`,
    );
    lines.push(rule);
    for (const t of safe.targets) {
      lines.push(
        `${t.accountId.slice(0, 19).padEnd(20)} ${t.provider.slice(0, 11).padEnd(12)} ${t.modelId.slice(0, 29).padEnd(30)} ${t.billingKind.slice(0, 12).padEnd(13)} ${t.priorEvalScore.toFixed(3).padStart(6)} ${String(t.estimatedTokens).padStart(8)} ${`$${t.estimatedUsd.toFixed(4)}`.padStart(9)}`,
      );
    }
    lines.push(rule);
  } else {
    lines.push("", "Planned Targets: none");
  }

  if (safe.disqualified.length > 0) {
    lines.push("", "Disqualified Targets:");
    for (const d of safe.disqualified) {
      lines.push(`- ${d.requestedSpec} [${d.reasonCode}]: ${d.detail}`);
    }
  }

  if (safe.advisories.length > 0) {
    lines.push("", "Advisories:");
    for (const adv of safe.advisories) {
      lines.push(`- ${adv}`);
    }
  }

  return lines.join("\n");
}

/**
 * Formats a BenchmarkRunReport scoreboard as clean zero-ANSI, zero-prompt, zero-response CLI text.
 */
export function formatBenchmarkRunText(report: BenchmarkRunReport, homeDir?: string): string {
  const safe = projectSafeBenchmarkRunReport(report, homeDir);
  const lines: string[] = [
    `Headrace Benchmark Report: ${safe.suite.id} (${safe.suite.name})`,
    `TaskClass: ${safe.suite.taskClass} | Executions: ${safe.totalExecutions} (${safe.totalTargets} target(s) x ${safe.totalCases} case(s)) | Pass Rate: ${round2(safe.overallPassRate * 100)}% | Avg Quality: ${round2(safe.overallAvgQualityScore * 100)}%`,
    `Usage: ${safe.totalTokens} tokens | Estimated Cost: $${safe.totalEstimatedUsd.toFixed(4)} | Calibration Observations: ${safe.calibrationObservations.length}`,
  ];

  if (safe.winner) {
    lines.push(
      `Winner: ${safe.winner.modelId} (${safe.winner.accountId}, ${safe.winner.provider}) — quality=${round2(safe.winner.avgQualityScore * 100)}%, pass=${round2(safe.winner.passRate * 100)}%, p50=${safe.winner.p50LatencyMs !== null ? `${safe.winner.p50LatencyMs}ms` : "-"}`,
    );
  } else {
    lines.push("Winner: none");
  }

  if (safe.scoreboard.length > 0) {
    const rule = "-".repeat(118);
    lines.push("", "Scoreboard:", rule);
    lines.push(
      `${"RANK".padStart(4)} ${"MODEL".padEnd(30)} ${"ACCOUNT".padEnd(18)} ${"PROVIDER".padEnd(11)} ${"PASS".padStart(7)} ${"QUALITY".padStart(8)} ${"P50/P95".padStart(14)} ${"TOKENS".padStart(8)} ${"EST USD".padStart(9)}`,
    );
    lines.push(rule);
    for (const s of safe.scoreboard) {
      const rankLabel = s.winner ? `#${s.rank}*` : `#${s.rank}`;
      const passPct = `${round2(s.passRate * 100)}%`;
      const qualPct = `${round2(s.avgQualityScore * 100)}%`;
      const latPair = formatLatencyPair(s.p50LatencyMs, s.p95LatencyMs);
      lines.push(
        `${rankLabel.padStart(4)} ${s.modelId.slice(0, 29).padEnd(30)} ${s.accountId.slice(0, 17).padEnd(18)} ${s.provider.slice(0, 10).padEnd(11)} ${passPct.padStart(7)} ${qualPct.padStart(8)} ${latPair.slice(0, 14).padStart(14)} ${String(s.totalTokens).padStart(8)} ${`$${s.estimatedUsd.toFixed(4)}`.padStart(9)}`,
      );
    }
    lines.push(rule);
  }

  if (safe.advisories.length > 0) {
    lines.push("", "Advisories:");
    for (const adv of safe.advisories) {
      lines.push(`- ${adv}`);
    }
  }

  return lines.join("\n");
}
