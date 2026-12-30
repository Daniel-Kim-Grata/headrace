export type ProviderKind =
  | "openai"
  | "anthropic"
  | "google"
  | "antigravity"
  | "openrouter"
  | "local"
  | "custom";

export type ModelFamily = "openai" | "anthropic" | "google" | "open_weights";

export type AccountBillingKind = "subscription" | "prepaid_credits" | "api_payg" | "local_free";

export type BillingKind = AccountBillingKind;

export type AccountHealthState =
  | "healthy"
  | "degraded"
  | "throttled_burst"
  | "throttled_weekly"
  | "auth_refreshing"
  | "auth_expired"
  | "circuit_open"
  | "disabled";

export type QuotaWindowKind = "burst_5h" | "daily" | "weekly" | "monthly" | "credits";

export interface QuotaWindow {
  kind: QuotaWindowKind;
  /** Optional quota pool identifier (e.g. "gemini" or "3p" for dual-pool providers). Defaults to account-wide when omitted. */
  poolId?: string;
  /** Fraction remaining in [0, 1]. */
  remainingFraction: number;
  /** Total duration of the rolling/fixed window in milliseconds. */
  windowDurationMs: number;
  /** ISO-8601 timestamp when the window resets or credits expire. */
  resetsAt: string;
  /** Optional per-window observation timestamp preserved across partial snapshot merges. */
  capturedAt?: string;
  /** Optional raw remaining units (e.g., USD credits or tokens). */
  remainingUnits?: number;
  /** Optional total capacity units for the window. */
  totalUnits?: number;
}

export interface QuotaSnapshot {
  capturedAt: string;
  source: "cli_rpc" | "http_headers" | "rate_limit_event" | "local_telemetry" | "manual" | "mock";
  windows: QuotaWindow[];
  limitReached?: string;
}

export type ModelCapability =
  | "tool_use"
  | "vision"
  | "audio"
  | "video"
  | "structured_output"
  | "extended_thinking"
  | "long_context";

export interface ModelSpec {
  id: string;
  displayName: string;
  provider: ProviderKind;
  family: ModelFamily;
  contextWindow: number;
  capabilities: ModelCapability[];
  /** Approximate marginal USD cost per 1M blended tokens when used via PAYG API. */
  paygBlendedCostPer1M: number;
  /** Optional relative latency tier (1 = fastest, 5 = deep reasoning). */
  latencyTier: 1 | 2 | 3 | 4 | 5;
}

export type TrustTier = "public" | "private" | "regulated";

export type AdapterKind =
  | "openai_compat"
  | "anthropic_compat"
  | "codex_cli"
  | "claude_cli"
  | "gemini_cli"
  | "agy_cli"
  | "ollama"
  | "mock";

export type EffortLevel = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export interface AccountQuotaPoolConfig {
  label?: string;
  models?: string[];
  modelPatterns?: string[];
}

export interface AccountRecord {
  id: string;
  label: string;
  provider: ProviderKind;
  planName: string;
  /** Optional opaque non-PII grouping key identifying which accounts share a single vendor subscription plan. */
  planGroup?: string;
  billingKind: AccountBillingKind;
  /** Optional explicit runtime adapter kind. */
  adapterKind?: AdapterKind;
  /** Isolated credential home directory name under $HEADRACE_HOME/vault/accounts/<id>. */
  vaultDir?: string;
  /** Validated safe local CLI profile directory (e.g. ~/.claude-account2), distinct from vaultDir. */
  configDir?: string;
  /** Use host home / OS Keychain credentials for host-bound CLIs (e.g. agy or host ~/.claude / ~/.codex). */
  useHostHome?: boolean;
  /** Optional per-pool quota partition metadata (e.g. Antigravity "gemini" vs "3p" pools). */
  quotaPools?: Record<string, AccountQuotaPoolConfig>;
  /** Optional reasoning effort cap for CLIs/adapters supporting effort controls. */
  effortCap?: EffortLevel;
  /** Optional API base URL for OpenAI-compatible or local providers. */
  baseUrl?: string;
  /** Environment variable name holding an API key (never persisted inline in pool.json). */
  apiKeyEnvVar?: string;
  /** Encrypted vault secret name under $HEADRACE_HOME/vault/secrets/<name>.enc.json (never persisted inline). */
  apiKeySecretRef?: string;
  /** Models currently confirmed available on this account. */
  models: string[];
  /** Models explicitly marked unsupported by upstream responses. */
  unsupportedModels?: string[];
  /** Max simultaneous active agent turns on this account. */
  maxConcurrency: number;
  /** Current number of active in-flight tasks/turns. */
  activeTasks: number;
  /** Minimum milliseconds between requests for pacing compliance. */
  minPacingMs?: number;
  /** Whether the plan guarantees zero data retention / no training on prompts. */
  zeroDataRetention: boolean;
  /** Highest sensitivity tier permitted on this account. */
  allowedTrustTiers: TrustTier[];
  /** Account health finite state. */
  health: AccountHealthState;
  /** Recent reliability score in [0, 1], maintained by AuthBroker. */
  reliabilityScore: number;
  /** ISO-8601 timestamp until which throttled/circuit_open state applies. */
  cooldownUntil?: string;
  /** Last observed quota telemetry. */
  quota: QuotaSnapshot;
  /** Optional token TTL metadata for proactive pre-expiry refresh. */
  tokenIssuedAt?: string;
  tokenExpiresAt?: string;
  /** Last zero-burn probe timestamp (ISO-8601). */
  lastProbedAt?: string;
  /** Last successful proactive/reactive auth refresh timestamp (ISO-8601). */
  lastRefreshedAt?: string;
  /** Last human-readable health note or error summary. */
  lastHealthMessage?: string;
}

export type TaskClass =
  | "architecture_planning"
  | "backend_implementation"
  | "frontend_ui_design"
  | "bug_triage_debugging"
  | "adversarial_code_review"
  | "browser_e2e_qa"
  | "mobile_qa"
  | "multimodal_creative_review"
  | "copy_and_scriptwriting"
  | "quant_math_modeling"
  | "fast_indexing_grep";

export type TaskWeight = "light" | "medium" | "heavy";

export type RoutingPreset = "balanced" | "drain_first" | "quality_first" | "conserve_cost";

export interface RoutingWeights {
  eval: number;
  spillover: number;
  headroom: number;
  affinity: number;
  health: number;
  cost: number;
  qualityFloor: number;
}

export interface RoutingRequest {
  taskId?: string;
  promptSummary: string;
  taskClass: TaskClass;
  weight?: TaskWeight;
  preset?: RoutingPreset;
  customWeights?: Partial<RoutingWeights>;
  requiredCapabilities?: ModelCapability[];
  minContextWindow?: number;
  preferredModel?: string;
  requireModel?: boolean;
  preferredAccountId?: string;
  sessionId?: string;
  /** Optional account currently holding a warm prompt cache for sessionId. */
  stickyAccountId?: string;
  /** Exclude specific model families (e.g., enforce cross-family adversarial review). */
  excludeFamilies?: ModelFamily[];
  /** The client sends tools, images or a response format, which a text-only login cannot carry. */
  requireClientTools?: boolean;
  /** Exclude specific account IDs (e.g., already attempted during failover). */
  excludeAccountIds?: string[];
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  /** Optional traffic class used by autonomous quota/spend guardrails (defaults to "interactive"). */
  trafficClass?: TrafficClass;
  /** Optional provider preference list (adds +0.08 score boost). */
  preferredProviders?: ProviderKind[];
  /** Optional provider exclusion list (disqualifies with 'provider_excluded'). */
  excludedProviders?: ProviderKind[];
}

export type WindowTrajectoryState =
  | "will_spillover"
  | "on_pace"
  | "will_exhaust_early"
  | "exhausted"
  | "idle";

export interface QuotaTrajectorySample {
  timestampMs: number;
  remainingFraction: number;
  resetsAt: string;
}

/** Trajectory window map key: either a legacy `QuotaWindowKind` (un-scoped) or `${poolId}:${QuotaWindowKind}`. */
export type QuotaTrajectoryKey = QuotaWindowKind | `${string}:${QuotaWindowKind}`;

export interface WindowTrajectoryForecast {
  kind: QuotaWindowKind;
  poolId?: string;
  sampleCount: number;
  /** Observed burn velocity as fraction of window per hour (in [0, 1]). */
  burnRateFractionPerHour: number;
  /** Forecasted remaining fraction at window reset if current burn continues. */
  projectedRemainingAtReset: number;
  /** Forecasted time until 0% remaining at current burn rate, or null if idle/non-burning. */
  projectedExhaustionMs: number | null;
  trajectoryState: WindowTrajectoryState;
}

export interface AccountTrajectoryForecast {
  accountId: string;
  capturedAt: string;
  windows: Partial<Record<QuotaTrajectoryKey, WindowTrajectoryForecast>>;
}

export interface PersistedAccountAuthState {
  health?: AccountHealthState;
  reliabilityScore?: number;
  cooldownUntil?: string;
  lastHealthMessage?: string;
  unsupportedModels?: string[];
  tokenIssuedAt?: string;
  tokenExpiresAt?: string;
  lastProbedAt?: string;
  lastRefreshedAt?: string;
  quota?: QuotaSnapshot;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  circuitHalfOpen: boolean;
  lastErrorAt?: number;
  /** Wall-clock ms when this account's FSM state last changed locally (used for cross-process conflict-free merge). */
  stateUpdatedAtMs?: number;
}

export interface PersistedProviderOutageEvent {
  accountId: string;
  atMs: number;
}

export interface PersistedAuthState {
  schemaVersion: 1;
  updatedAt: string;
  accounts: Record<string, PersistedAccountAuthState>;
  providerOutages: Partial<Record<ProviderKind, PersistedProviderOutageEvent[]>>;
  trajectories?: Record<string, Partial<Record<QuotaTrajectoryKey, QuotaTrajectorySample[]>>>;
  /** Per-account reset watermarks (epoch ms) written by `resetAccountsInStore` to prevent stale sibling processes from resurrecting cleared lockouts. */
  resetAtMs?: Record<string, number>;
}

export interface AccountAuthDiagnostics {
  accountId: string;
  label: string;
  provider: ProviderKind;
  configuredHealth: AccountHealthState;
  effectiveHealth: AccountHealthState;
  reliabilityScore: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  circuitHalfOpen: boolean;
  cooldownRemainingMs: number;
  needsProactiveRefresh: boolean;
  tokenTtlFractionRemaining: number | null;
  providerHealthMultiplier: number;
  lastProbedAt?: string;
  lastRefreshedAt?: string;
  lastHealthMessage?: string;
}

export interface CustomModelCatalogConfig {
  models?: Record<string, ModelSpec>;
  benchmarkPriors?: Record<string, Partial<Record<TaskClass, number>>>;
}

export interface WindowUrgencyMetric {
  kind: QuotaWindowKind;
  poolId?: string;
  remainingFraction: number;
  timeRemainingFraction: number;
  timeToResetMs: number;
  paceRatio: number;
  surplusFraction: number;
  urgencyScore: number;
  riskLevel: "critical" | "high" | "normal" | "conserve" | "exhausted";
  burnRateFractionPerHour?: number;
  projectedRemainingAtReset?: number;
  projectedExhaustionHours?: number | null;
  trajectoryState?: WindowTrajectoryState;
}

export interface CandidateScoreBreakdown {
  evalScore: number;
  spilloverUrgency: number;
  burstHeadroom: number;
  cacheAffinity: number;
  healthScore: number;
  marginalCostPenalty: number;
  totalScore: number;
}

export interface CandidateEvaluation {
  accountId: string;
  accountLabel: string;
  provider: ProviderKind;
  family: ModelFamily;
  modelId: string;
  poolId?: string;
  billingKind: AccountBillingKind;
  breakdown: CandidateScoreBreakdown;
  windowUrgencies: WindowUrgencyMetric[];
  belowQualityFloor: boolean;
  reasons: string[];
}

export interface DisqualifiedCandidate {
  accountId: string;
  accountLabel: string;
  modelId?: string;
  reasonCode:
    | "health_unavailable"
    | "concurrency_full"
    | "account_excluded"
    | "provider_excluded"
    | "family_excluded"
    | "model_unsupported"
    | "missing_capability"
    | "client_tools_unsupported"
    | "context_too_small"
    | "trust_tier_denied"
    | "zero_retention_required"
    | "plan_limit_reached"
    | "burst_exhausted"
    | "guardrail_reserve_floor"
    | "guardrail_budget_blocked";
  detail: string;
}

export interface RoutingDecision {
  decidedAt: string;
  preset: RoutingPreset;
  taskClass: TaskClass;
  selected: CandidateEvaluation | null;
  rankedCandidates: CandidateEvaluation[];
  disqualified: DisqualifiedCandidate[];
  usedQualityFloorFallback: boolean;
  explanation: string;
  guardrails?: GuardrailEvaluationResult;
}

export interface PoolSpilloverSummary {
  capturedAt: string;
  totalAccounts: number;
  healthyAccounts: number;
  degradedAccounts: number;
  throttledAccounts: number;
  authExpiredAccounts: number;
  urgentDrainAccounts: Array<{
    accountId: string;
    label: string;
    provider: ProviderKind;
    remainingPercent: number;
    timeToResetHours: number;
    paceRatio: number;
    urgencyScore: number;
  }>;
  averageWeeklyRemainingPercent: number | null;
}

export type ErrorClass =
  | "rate_limit_burst"
  | "rate_limit_weekly"
  | "auth_expired"
  | "provider_outage"
  | "model_unsupported"
  | "invalid_request"
  | "network_transient"
  /** Local configuration prevents this account from running (not a provider fault). */
  | "account_misconfigured"
  /** The provider returned no assistant text; reroute without an outage penalty. */
  | "empty_response";

export interface AuthErrorSignal {
  accountId: string;
  provider: ProviderKind;
  httpStatus?: number;
  /** Provider-supplied error code (may come from untrusted upstream bodies). */
  code?: string;
  /**
   * Headrace-side condition, set only by Headrace's own adapters and never copied from an
   * upstream response, so a provider cannot use it to avoid failure penalties.
   */
  localCode?: "account_misconfigured" | "empty_response";
  message: string;
  modelId?: string;
  retryAfterMs?: number;
  resetsAt?: string;
  windowKind?: QuotaWindowKind;
  aborted?: boolean;
}

export interface FailoverAction {
  errorClass: ErrorClass;
  nextAccountState: AccountHealthState;
  action:
    | "failover_immediately"
    | "refresh_then_failover"
    | "reroute_other_provider"
    | "reroute_capable_model"
    | "compact_or_fail_fast";
  consumesTaskAttempt: boolean;
  cooldownUntil?: string;
  operatorAlert?: string;
  summary: string;
}

export interface HandoffCheckpoint {
  checkpointId: string;
  createdAt: string;
  taskId: string;
  fromAccountId: string;
  fromModelId: string;
  reason: ErrorClass;
  worktreePath?: string;
  headSha?: string;
  modifiedFiles: string[];
  verifiedAssertions: string[];
  failingAssertions: string[];
  remainingSteps: string[];
  resumeBrief: string;
}

export type SandboxTier =
  | "tier0_worktree"
  | "tier1_container"
  | "tier2_microvm"
  | "tier3_browser_vm"
  | "tier4_mobile_pool"
  | "tier5_creative_gpu";

export interface QaEvidenceSpec {
  captureVideo: boolean;
  captureHar: boolean;
  captureConsole: boolean;
  captureA11yAudit: boolean;
  captureVisualDiffs: boolean;
  captureSensoryReview: boolean;
  heldOutChecksReadOnly: boolean;
  multiPersonaContexts: string[];
}

export interface SandboxLaunchSpec {
  tier: SandboxTier;
  driver:
    | "git_worktree"
    | "oci_rootless_container"
    | "microvm_snapshot"
    | "browser_qa_vm"
    | "mobile_device_pool"
    | "creative_gpu_worker";
  readOnlyRootFs: boolean;
  networkMode: "none" | "broker_socket_only" | "private_sut_bridge" | "scoped_allowlist";
  scrubHostEnv: boolean;
  mountVaultCredentials: false;
  proxySocketPath: string;
  memoryLimitMb: number;
  cpuLimitCores: number;
  timeoutSec: number;
  humanTakeoverEnabled: boolean;
  services: string[];
  qaEvidence: QaEvidenceSpec;
  notes: string[];
}

export interface HostCapabilities {
  platform: string;
  arch: string;
  nodeVersion: string;
  runtimes: {
    docker: boolean;
    colima: boolean;
    podman: boolean;
    firecracker: boolean;
    tart: boolean;
    xcodeSimctl: boolean;
    androidAdb: boolean;
    playwright: boolean;
    ffmpeg: boolean;
    blender: boolean;
  };
  clis: {
    codex: boolean;
    claude: boolean;
    gemini: boolean;
    agy: boolean;
    ollama: boolean;
  };
  supportedTiers: SandboxTier[];
}

export type WorkflowPackId =
  | "backend-cicd"
  | "web-human-qa"
  | "mobile-app-qa"
  | "creative-content-pipeline"
  | "research-quant-lab"
  | "ops-preflight-verify";

export interface WorkflowStageTemplate {
  id: string;
  title: string;
  description: string;
  taskClass: TaskClass;
  weight: TaskWeight;
  sandboxTier: SandboxTier;
  dependsOn: string[];
  requiredCapabilities?: ModelCapability[];
  crossFamilyReviewOf?: string;
  requiresHumanApproval?: boolean;
  services?: string[];
  multiPersonaContexts?: string[];
}

export interface WorkflowPack {
  id: WorkflowPackId;
  name: string;
  tagline: string;
  description: string;
  keywords: string[];
  defaultPreset: RoutingPreset;
  stages: WorkflowStageTemplate[];
}

export interface ComposedNode {
  id: string;
  title: string;
  description: string;
  taskClass: TaskClass;
  weight: TaskWeight;
  dependsOn: string[];
  requiredCapabilities?: ModelCapability[];
  crossFamilyReviewOf?: string;
  requiresHumanApproval: boolean;
  routing: RoutingDecision;
  sandbox: SandboxLaunchSpec;
}

export interface PoolInventory {
  connectedAccounts: number;
  dispatchableAccounts: number;
  providers: ProviderKind[];
  modelFamilies: ModelFamily[];
  models: string[];
  hasCrossFamilyDiversity: boolean;
  hasMultimodalVision: boolean;
  hasMultimodalVideoAudio: boolean;
  advisories: string[];
}

export interface ComposedPlan {
  planId: string;
  createdAt: string;
  goal: string;
  packId: WorkflowPackId;
  packName: string;
  preset: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  inventory: PoolInventory;
  nodes: ComposedNode[];
  advisories: string[];
}

export interface EmpiricalObservation {
  modelId: string;
  taskClass: TaskClass;
  successes: number;
  trials: number;
  updatedAt: string;
  /** Optional repo/workspace scope for workspace-calibrated eval weighting. */
  workspaceId?: string;
  /** Optional exponential moving average response latency in milliseconds. */
  avgLatencyMs?: number;
  /** Optional exponential moving average total tokens per completed task. */
  avgTokensPerTask?: number;
}

export type StalledStopReason =
  | "rate_limit_burst"
  | "rate_limit_weekly"
  | "auth_expired"
  | "needs_human"
  | "normal";

export interface StalledSessionRecord {
  sessionId: string;
  tool: "claude" | "codex" | "antigravity";
  cwd?: string;
  lastActivityAt: string;
  stopReason: StalledStopReason;
  resetsAt?: string;
  detail: string;
  recommendedAccountId?: string;
  recommendedModelId?: string;
  handoffCommand?: string;
}

export interface RadarReport {
  scannedAt: string;
  scannedFiles: number;
  stalledSessions: StalledSessionRecord[];
}

export interface AuditEntry {
  timestamp: string;
  kind:
    | "route"
    | "failover"
    | "compose"
    | "auth_transition"
    | "replan"
    | "calibrate"
    | "autopilot"
    | "scheduler";
  summary: string;
  payload: Record<string, unknown>;
}

export interface StickySwitchHotspot {
  /** Safe provider:model slug (zero PII, zero raw session IDs or host paths). */
  key: string;
  switches: number;
  hits: number;
  lastReason: "failover_or_floor" | "account_removed" | "reassigned";
}

export interface StickyRoutingWindowStats {
  trackedSessions: number;
  evaluatedRequests: number;
  stickyHits: number;
  stickySwitches: number;
  newSessions: number;
  hitRate: number | null;
  switchHotspots: StickySwitchHotspot[];
}

export type RoutingProfileSource = "builtin" | "user";

export interface RoutingProfile {
  schemaVersion: 1;
  id: string;
  source: RoutingProfileSource;
  description?: string;
  preset: RoutingPreset;
  taskClass?: TaskClass;
  weight?: TaskWeight;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  preferredProviders?: ProviderKind[];
  excludedProviders?: ProviderKind[];
  excludedFamilies?: ModelFamily[];
  trafficClass?: TrafficClass;
  createdAt?: string;
  updatedAt?: string;
}

export interface RoutingProfileSaveInput {
  id: string;
  description?: string;
  preset: RoutingPreset;
  taskClass?: TaskClass;
  weight?: TaskWeight;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  preferredProviders?: ProviderKind[];
  excludedProviders?: ProviderKind[];
  excludedFamilies?: ModelFamily[];
  trafficClass?: TrafficClass;
}

export interface ModelCatalogAccountAvailability {
  accountId: string;
  accountLabel: string;
  provider: ProviderKind;
  billingKind: AccountBillingKind;
  poolId?: string;
  available: boolean;
  reason?: string;
  remainingPercent: number | null;
  hoursUntilReset: number | null;
  paceStatus?: "surplus_expiring" | "on_pace" | "burning_fast" | "exhausted" | "unknown";
}

export interface ModelCatalogEntry {
  modelId: string;
  family: ModelFamily;
  providers: ProviderKind[];
  contextWindow: number;
  capabilities: ModelCapability[];
  paygBlendedCostPer1M: number;
  available: boolean;
  availableAccountCount: number;
  totalAccountCount: number;
  bestRemainingPercent: number | null;
  empiricalTrials: number;
  rankScore: number;
  scores: Record<TaskClass, number>;
  accounts: ModelCatalogAccountAvailability[];
}

export interface ModelCatalogMatrix {
  schemaVersion: 1;
  capturedAt: string;
  filter: {
    taskClass?: TaskClass;
    provider?: ProviderKind;
    availableOnly: boolean;
  };
  summary: {
    totalModels: number;
    availableModels: number;
    providers: ProviderKind[];
  };
  entries: ModelCatalogEntry[];
}

export type ScheduledTaskKind =
  | "alerts_evaluate"
  | "autopilot_tick"
  | "diagnostic_snapshot"
  | "recipe_dry_run"
  | "recipe_live";

export type ScheduleRunStatus = "ok" | "skipped_headroom" | "skipped_guardrail" | "error";

export interface ScheduleRunEntry {
  runAt: string;
  status: ScheduleRunStatus;
  durationMs: number;
  summary: string;
  skipReason?: string;
  error?: string;
}

export interface ScheduledTaskRecord {
  schemaVersion: 1;
  id: string;
  kind: ScheduledTaskKind;
  enabled: boolean;
  description?: string;
  intervalMinutes?: number;
  utcHour?: number;
  utcMinute?: number;
  recipeId?: string;
  goal?: string;
  allowLiveExecution?: boolean;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  lastStatus: ScheduleRunStatus | null;
  lastSkipReason?: string | null;
  nextRunAt: string | null;
  runCount: number;
  recentRuns: ScheduleRunEntry[];
}

export interface ScheduleAdmissionResult {
  admitted: boolean;
  status?: "skipped_headroom" | "skipped_guardrail";
  reason?: string;
}

export interface AskUsageSummary {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface AskConsensusParticipant {
  workerId: string;
  provider?: ProviderKind;
  modelId?: string;
  accountId?: string;
  status: string;
  durationMs?: number;
  tokens?: number;
  excerpt: string;
}

export interface AskConsensusSummary {
  swarmId: string;
  status: string;
  consensusText: string;
  synthesizerModelId?: string;
  synthesizerAccountId?: string;
  participants: AskConsensusParticipant[];
  totalTokens: number;
  durationMs?: number;
}

export interface SpilloverLedgerEntry {
  timestamp: string;
  accountId: string;
  accountLabel: string;
  provider: ProviderKind;
  billingKind: AccountBillingKind;
  modelId: string;
  taskClass: TaskClass;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  spilloverUrgency: number;
  paceRatio: number;
  /** True when routed onto an expiring subscription/credit window above expected burn pace. */
  rescuedSpillover: boolean;
  /** Estimated equivalent PAYG USD cost avoided (0 when billed directly on api_payg). */
  estimatedAvoidedPaygUsd: number;
}

export interface SpilloverAccountSavings {
  accountId: string;
  accountLabel: string;
  provider: ProviderKind;
  billingKind: AccountBillingKind;
  requests: number;
  rescuedRequests: number;
  totalTokens: number;
  rescuedTokens: number;
  estimatedAvoidedPaygUsd: number;
  estimatedRescuedSpilloverUsd: number;
}

export interface SpilloverLedgerSummary {
  capturedAt: string;
  entryCount: number;
  rescuedRequestCount: number;
  totalTokens: number;
  rescuedTokens: number;
  estimatedAvoidedPaygUsd: number;
  estimatedRescuedSpilloverUsd: number;
  byAccount: SpilloverAccountSavings[];
}

export interface PersistedStageOutcome {
  nodeId: string;
  status: "completed" | "failed" | "awaiting_approval" | "unassigned";
  accountId?: string;
  modelId?: string;
  attempts: number;
  output?: string;
  error?: string;
  approvalDigest?: string;
  compiledContext?: {
    estimatedTokens: number;
    tokenBudget: number;
    includedRecordIds: string[];
    compactedDependencies: string[];
    excludedForIsolationCount: number;
    excludedForTrustTierCount: number;
    adversarialIsolationActive: boolean;
    zdrTainted?: boolean;
  };
}

export interface PersistedDagRun {
  schemaVersion: 1;
  runId: string;
  planId: string;
  /** Optional workspace identifier linking this DAG run to a Hive Blackboard & Memory namespace. */
  workspaceId?: string;
  createdAt: string;
  updatedAt: string;
  status: "running" | "paused_for_approval" | "completed" | "failed";
  plan: ComposedPlan;
  outcomes: PersistedStageOutcome[];
  approvedDigests: string[];
  /** PID of the local process executing the run while `status` is "running". */
  ownerPid?: number;
  /**
   * Wall-clock epoch ms at which `ownerPid` took the run (real clock, independent of any
   * injected `nowMs`), used to prove a recorded PID was later reused.
   */
  ownerSinceMs?: number;
}

export type SwarmTopology = "dag" | "fanout" | "pipeline" | "debate";

export type SwarmAgentRole =
  | "architect"
  | "implementer"
  | "reviewer"
  | "qa"
  | "researcher"
  | "verifier"
  | "synthesizer";

export interface SwarmWorkerSpec {
  id: string;
  role: SwarmAgentRole;
  title: string;
  prompt: string;
  taskClass?: TaskClass;
  weight?: TaskWeight;
  dependsOn?: string[];
  preferredProvider?: ProviderKind;
  preferredModel?: string;
  preferredAccountId?: string;
  effort?: EffortLevel;
  sandboxTier?: SandboxTier;
  readOnly?: boolean;
  crossFamilyReviewOf?: string;
  timeoutSec?: number;
  maxTurns?: number;
  /** Optional 1-indexed debate round number when `topology === "debate"`. */
  round?: number;
  /** Optional 1-indexed debater seat identifier when `topology === "debate"`. */
  debaterSlot?: number;
}

export interface SwarmSpec {
  swarmId?: string;
  goal: string;
  topology: SwarmTopology;
  /** Optional number of debate rounds (1..4) when `topology === "debate"`. */
  debateRounds?: number;
  workspacePath?: string;
  workspaceId?: string;
  preset?: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  maxConcurrency?: number;
  timeoutSec?: number;
  workers: SwarmWorkerSpec[];
  synthesizer?: Omit<SwarmWorkerSpec, "id" | "role"> & {
    id?: string;
    role?: SwarmAgentRole;
  };
  metadata?: Record<string, string>;
}

export type SwarmWorkerStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "skipped"
  | "cancelled";

export interface SwarmWorkerResult {
  workerId: string;
  role: SwarmAgentRole;
  title: string;
  status: SwarmWorkerStatus;
  /** Optional 1-indexed debate round number when `topology === "debate"`. */
  round?: number;
  /** Optional 1-indexed debater seat identifier when `topology === "debate"`. */
  debaterSlot?: number;
  accountId?: string;
  accountLabel?: string;
  provider?: ProviderKind;
  modelId?: string;
  family?: ModelFamily;
  worktreePath?: string;
  branchName?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  attempts: number;
  output?: string;
  error?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    thinkingTokens?: number;
    cacheReadTokens?: number;
    totalTokens?: number;
    estimatedCostUsd?: number;
  };
  modifiedFiles?: string[];
}

export type SwarmEventKind =
  | "swarm_started"
  | "wave_started"
  | "worker_routed"
  | "worker_started"
  | "worker_output"
  | "worker_completed"
  | "worker_failed"
  | "worker_failover"
  | "synthesizer_started"
  | "synthesizer_completed"
  | "swarm_completed"
  | "swarm_failed"
  | "swarm_cancelled";

export interface SwarmEvent {
  timestamp: string;
  swarmId: string;
  kind: SwarmEventKind;
  workerId?: string;
  role?: SwarmAgentRole;
  accountId?: string;
  modelId?: string;
  message: string;
  data?: Record<string, unknown>;
}

export type SwarmRunStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface SwarmRunRecord {
  schemaVersion: 1;
  swarmId: string;
  goal: string;
  topology: SwarmTopology;
  status: SwarmRunStatus;
  workspacePath?: string;
  workspaceId?: string;
  preset: RoutingPreset;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  spec: SwarmSpec;
  results: SwarmWorkerResult[];
  synthesis?: SwarmWorkerResult;
  events: SwarmEvent[];
  summary?: string;
  error?: string;
}

export type ActiveSessionStatus = "active" | "idle" | "running" | "waiting" | "stalled";

export interface ActiveSessionRecord {
  provider: ProviderKind;
  accountLabel: string;
  sessionId: string;
  pid?: number;
  cwd?: string;
  model?: string;
  status: ActiveSessionStatus;
  startedAt?: string;
  updatedAt: string;
  source: string;
}

export interface LocalUsageBreakdown {
  provider: ProviderKind;
  accountLabel: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  estimatedCostUsd: number;
  turns: number;
  windowHours?: number;
}

export interface RepoUsageProviderShare {
  provider: ProviderKind;
  turns: number;
  totalTokens: number;
  estimatedCostUsd: number;
  topModels?: string[];
}

export interface RepoUsageBreakdown {
  /** Safe redacted repository/workspace basename (zero host paths or PII). */
  repo: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  totalTokens: number;
  estimatedCostUsd: number;
  turns: number;
  sessions: number;
  activeSessions: number;
  stalledSessions: number;
  providers: ProviderKind[];
  topModels: string[];
  byProvider: RepoUsageProviderShare[];
  windowHours?: number;
}

export interface OllamaModelInfo {
  name: string;
  model?: string;
  sizeBytes?: number;
  parameterSize?: string;
  quantizationLevel?: string;
  family?: string;
  modifiedAt?: string;
}

export interface OllamaLoadedModelInfo {
  name: string;
  model?: string;
  sizeBytes?: number;
  sizeVramBytes?: number;
  expiresAt?: string;
}

export interface LocalProviderTelemetry {
  provider: ProviderKind;
  adapterKind: AdapterKind;
  accountId: string;
  label: string;
  installed: boolean;
  authenticated: boolean;
  planTier?: string;
  subscriptionType?: string;
  /** Optional opaque non-PII grouping key identifying which accounts share a single vendor subscription plan. */
  planGroup?: string;
  loginExpiresAt?: string;
  models: string[];
  quotaPools?: Record<string, AccountQuotaPoolConfig>;
  windows: QuotaWindow[];
  activeSessions: ActiveSessionRecord[];
  usage: LocalUsageBreakdown[];
  usageByRepo?: RepoUsageBreakdown[];
  configDir?: string;
  useHostHome?: boolean;
  advisories: string[];
}

export interface LocalTelemetrySnapshot {
  capturedAt: string;
  providers: LocalProviderTelemetry[];
  activeSessions: ActiveSessionRecord[];
  stalledSessions: StalledSessionRecord[];
  usageByModel: LocalUsageBreakdown[];
  usageByRepo?: RepoUsageBreakdown[];
  totalEstimatedCostUsd: number;
  ollamaModels: OllamaModelInfo[];
  ollamaLoadedModels: OllamaLoadedModelInfo[];
  advisories: string[];
}

export type HostInfraCheckCategory =
  | "cli"
  | "account_switch"
  | "worktrees"
  | "sync"
  | "daemon"
  | "resources";

export interface HostInfraCheck {
  name: string;
  category: HostInfraCheckCategory | string;
  status: "ok" | "warn" | "error" | "missing";
  summary: string;
  details?: Record<string, unknown>;
}

export interface HostHeadroomSnapshot {
  platform: string;
  arch: string;
  cpuCount: number;
  loadAvg1m: number;
  totalMemoryMb: number;
  freeMemoryMb: number;
  usedMemoryPercent: number;
  diskTotalGb?: number;
  diskAvailableGb?: number;
  diskUsedPercent?: number;
  swapUsedMb?: number;
  swapTotalMb?: number;
}

export interface HostInfraHealthSnapshot {
  capturedAt: string;
  overallStatus: "ok" | "warn" | "error";
  checks: HostInfraCheck[];
  hostHeadroom?: HostHeadroomSnapshot;
}

export interface AutoSyncStatus {
  enabled: boolean;
  intervalMs: number;
  running: boolean;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  runsTotal: number;
  lastAddedCount?: number;
  lastUpdatedCount?: number;
}

export type RunwayPaceStatus = "surplus_expiring" | "on_pace" | "burning_fast" | "exhausted";

export interface QuotaWindowRunway {
  kind: QuotaWindowKind;
  poolId?: string;
  remainingFraction: number;
  remainingPercent: number;
  resetsAt: string;
  hoursUntilReset: number;
  windowDurationHours: number;
  burnRateFractionPerHour: number;
  burnRateSource: "trajectory" | "window_elapsed" | "idle";
  projectedHoursToExhaustion: number | null;
  projectedRemainingAtReset: number;
  paceRatio: number;
  paceStatus: RunwayPaceStatus;
}

export interface AccountRunwayForecast {
  accountId: string;
  label: string;
  provider: ProviderKind;
  planGroup?: string;
  poolId?: string;
  poolLabel?: string;
  billingKind: BillingKind;
  health: AccountHealthState;
  primaryWindowKind?: QuotaWindowKind;
  remainingFraction: number | null;
  hoursUntilReset: number | null;
  projectedHoursToExhaustion: number | null;
  projectedRemainingAtReset: number | null;
  burnRateFractionPerHour: number;
  paceStatus: RunwayPaceStatus;
  recentUsage: {
    windowHours: number;
    turns: number;
    totalTokens: number;
    estimatedCostUsd: number;
    tokensPerHour: number;
    usdPerHour: number;
  };
  windows: QuotaWindowRunway[];
  recommendedAction: string;
  shiftTargets?: string[];
}

export interface PoolRunwayReport {
  capturedAt: string;
  windowHours: number;
  entries: AccountRunwayForecast[];
  summary: {
    surplusExpiringCount: number;
    onPaceCount: number;
    burningFastCount: number;
    exhaustedCount: number;
    topAction: string | null;
  };
}

export type TrafficClass = "interactive" | "background" | "swarm" | "arena";

export type GuardrailBreachPolicy = "warn" | "downgrade_local" | "block_non_free";

export interface GuardrailsConfig {
  schemaVersion: 1;
  enabled: boolean;
  defaultReserveFloorPct?: number;
  providerReserveFloors?: Partial<Record<ProviderKind, number>>;
  poolReserveFloors?: Record<string, number>;
  softDailyUsd?: number | null;
  hardDailyUsd?: number | null;
  softMonthlyUsd?: number | null;
  hardMonthlyUsd?: number | null;
  onBudgetExceeded: GuardrailBreachPolicy;
  updatedAt?: string;
}

export interface GuardrailCurrentSpend {
  dailyUsd?: number;
  monthlyUsd?: number;
}

export interface GuardrailBreach {
  kind: "soft_daily_usd" | "hard_daily_usd" | "soft_monthly_usd" | "hard_monthly_usd";
  severity: "soft" | "hard";
  currentUsd: number;
  limitUsd: number;
  policy: GuardrailBreachPolicy;
  message: string;
}

export interface GuardrailProtectedPool {
  accountId: string;
  accountLabel: string;
  provider: ProviderKind;
  poolId?: string;
  remainingPercent: number;
  reserveFloorPct: number;
  source: "pool" | "provider" | "default";
}

export interface GuardrailEvaluationResult {
  evaluatedAt: string;
  enabled: boolean;
  trafficClass: TrafficClass;
  policy: GuardrailBreachPolicy;
  currentSpend: { dailyUsd: number; monthlyUsd: number };
  breaches: GuardrailBreach[];
  protectedPools: GuardrailProtectedPool[];
  hardBudgetExceeded: boolean;
  action: "allow" | "warn" | "downgrade_local" | "block_non_free";
  recommendedActions: string[];
}

export * from "./hiveTypes.js";
