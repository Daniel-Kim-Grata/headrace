import { randomUUID } from "node:crypto";
import type {
  AdapterExecutionResult,
  AdapterRegistry,
  CompletionMessage,
} from "@headrace/adapters";
import {
  type AccountBillingKind,
  type AccountRecord,
  AuthBroker,
  type CandidateEvaluation,
  type ComposedNode,
  type ComposedPlan,
  type EffortLevel,
  type EmpiricalObservation,
  type GuardrailCurrentSpend,
  type GuardrailsConfig,
  type HandoffCapsule,
  type HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  type ModelFamily,
  type ProviderKind,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  RequestPacer,
  type RouterOptions,
  type RoutingDecision,
  type RoutingPreset,
  type SandboxTier,
  type SwarmAgentRole,
  type SwarmEvent,
  type SwarmEventKind,
  type SwarmRunRecord,
  type SwarmRunStatus,
  type SwarmSpec,
  type SwarmTopology,
  type SwarmWorkerResult,
  type SwarmWorkerSpec,
  type TaskClass,
  type TaskWeight,
  type TrafficClass,
  type TrustTier,
  type WorkflowPackId,
  assertSafeWorkspaceId,
  buildHandoffCapsule,
  buildSandboxLaunchSpec,
  buildSpilloverLedgerEntry,
  compactTextToCharBudget,
  composeGoal,
  computeBurstHeadroomScore,
  computeCurrentSpendFromStore,
  computePoolTightestRemainingFraction,
  computeTopologicalDepths,
  evaluateGuardrails,
  filterWindowsForPool,
  getQuotaWindowDurationMs,
  hasPoolScopedQuota,
  inventoryPoolCapabilities,
  isAccountUnavailable,
  loadGuardrailsConfig,
  lookupModelSpec,
  mergeQuotaSnapshot,
  normalizePoolId,
  recordEmpiricalOutcome,
  redactPotentialSecrets,
  resolveAccountReserveFloor,
  resolveModelQuotaPool,
  resolveWorkspaceId,
  routeTask,
  sanitizeRelatedFiles,
  scrubSensitiveTelemetryText,
  withVaultLock,
} from "@headrace/core";
import {
  type DagExecutionReport,
  type DagStageLifecycleEvent,
  executeComposedPlan,
  recordFailoverWithDualPoolAwareness,
} from "./dagRunner.js";
import {
  type DebatePeerDraft,
  anonymizeDebaterLabel,
  buildDebateCritiquePrompt,
  buildDebateJudgePrompt,
  buildDebateWorkers,
  normalizeDebateRounds,
} from "./debateSwarm.js";

const SAFE_SWARM_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_TOPOLOGIES: ReadonlySet<SwarmTopology> = new Set([
  "dag",
  "fanout",
  "pipeline",
  "debate",
]);
const MAX_PERSISTED_EVENTS = 500;
const MAX_PERSISTED_OUTPUT_EVENTS_PER_WORKER = 8;
const MAX_EVENT_MESSAGE_CHARS = 320;
const MAX_DELTA_PREVIEW_CHARS = 240;
const MAX_HANDOFF_STAGE_OUTPUT_CHARS = 6_000;
const MAX_SYNTH_WORKER_OUTPUT_CHARS = 8_000;
const DEFAULT_RESERVATION_TTL_MS = 300_000;

const SIMULATED_DRAIN_BY_WEIGHT: Record<TaskWeight, number> = {
  light: 0.03,
  medium: 0.07,
  heavy: 0.14,
};

const ESTIMATED_COMPLETION_TOKENS_BY_WEIGHT: Record<TaskWeight, number> = {
  light: 600,
  medium: 1_800,
  heavy: 4_000,
};

const DEFAULT_TASK_CLASS_BY_ROLE: Record<SwarmAgentRole, TaskClass> = {
  architect: "architecture_planning",
  implementer: "backend_implementation",
  reviewer: "adversarial_code_review",
  qa: "browser_e2e_qa",
  researcher: "architecture_planning",
  verifier: "bug_triage_debugging",
  synthesizer: "architecture_planning",
};

const DEFAULT_WEIGHT_BY_ROLE: Record<SwarmAgentRole, TaskWeight> = {
  architect: "medium",
  implementer: "heavy",
  reviewer: "medium",
  qa: "medium",
  researcher: "medium",
  verifier: "medium",
  synthesizer: "medium",
};

export type SwarmSpecInput = Omit<SwarmSpec, "workers"> & {
  workers?: SwarmWorkerSpec[];
};

export interface SwarmPipelineStageInput {
  id?: string;
  role: SwarmAgentRole;
  title?: string;
  prompt?: string;
  taskClass?: TaskClass;
  weight?: TaskWeight;
  preferredProvider?: ProviderKind;
  preferredModel?: string;
  preferredAccountId?: string;
  effort?: EffortLevel;
  sandboxTier?: SandboxTier;
  readOnly?: boolean;
  crossFamilyReviewOf?: string;
  timeoutSec?: number;
  maxTurns?: number;
}

export interface ExecuteSwarmOptions {
  /** Pool of configured accounts to route and spill over across. */
  accounts: AccountRecord[];
  /** Optional live pool getter so concurrent DELETE mutations take effect immediately (TOCTOU guard). */
  getAccounts?: () => AccountRecord[];
  /** Optional live account-membership guard checked before dispatch and before mutating auth/quota state. */
  isAccountActive?: (account: AccountRecord) => boolean;
  /** Adapter registry for live execution (optional when `dryRun: true`). */
  adapters?: AdapterRegistry;
  /** Optional HeadraceStore for atomic `saveSwarmRun` persistence and spillover ledger recording. */
  store?: HeadraceStore;
  /** Optional shared AuthBroker FSM instance (defaults to new AuthBroker). */
  authBroker?: AuthBroker;
  /** Optional shared RequestPacer instance (defaults to new RequestPacer). */
  pacer?: RequestPacer;
  /** Optional shared QuotaReservationBook instance (defaults to new QuotaReservationBook). */
  quotaReservations?: QuotaReservationBook;
  /** Optional shared QuotaTrajectoryTracker instance (defaults to new QuotaTrajectoryTracker). */
  trajectoryTracker?: QuotaTrajectoryTracker;
  /** Optional HiveMemoryStore for shared blackboard & handoff capsules. */
  hiveStore?: HiveMemoryStore;
  /** Optional HiveCoordinationStore for scope leases & coordination signals. */
  coordinationStore?: HiveCoordinationStore;
  /** Optional empirical model observations for routing. */
  observations?: EmpiricalObservation[];
  /** Optional repository directory (used to derive workspaceId & handoff capsules). */
  cwd?: string;
  /** Optional explicit Hive workspaceId (defaults to spec.workspaceId or resolved from cwd/workspacePath). */
  workspaceId?: string;
  /** When true, plans routing, cross-family assignments, and cost/spillover estimates without invoking provider adapters. */
  dryRun?: boolean;
  /** Maximum parallel workers in a wave (integer in [1, 16]; overrides spec.maxConcurrency). */
  maxParallel?: number;
  /** For `fanout`: number of parallel workers when `spec.workers` and `tasks` are omitted (integer in [1, 16]). */
  fanoutCount?: number;
  /** For `fanout`: explicit subtask prompts when `spec.workers` is omitted/empty. */
  tasks?: string[];
  /** For `fanout`: prioritize distinct model families across parallel workers (default: true). */
  crossFamily?: boolean;
  /** For `fanout`: run the Synthesizer/Judge stage after parallel workers complete (default: true). */
  runSynthesizer?: boolean;
  /** For `debate`: number of rounds (1..4, default 2). */
  debateRounds?: number;
  /** Optional explicit judge/synthesizer model ID. */
  judgeModel?: string;
  /** Optional explicit judge/synthesizer account ID. */
  judgeAccountId?: string;
  /** For `pipeline`: custom ordered stages when `spec.workers` is omitted/empty. */
  stages?: SwarmPipelineStageInput[];
  /** For `dag`: optional workflow pack ID passed to `composeGoal()` when `spec.workers` is omitted/empty. */
  packId?: WorkflowPackId;
  /** Optional repo-relative scope paths claimed as Hive scope leases per worker ID. */
  scopePathsByWorker?: Record<string, string[]>;
  /** Optional default repo-relative scope paths for write-capable workers when coordinationStore is active. */
  defaultWriteScopePaths?: string[];
  /** Real-time event callback for CLI progress output and Gateway SSE (`/api/swarms/:id/events`). */
  onEvent?: (event: SwarmEvent) => void;
  /** Optional deterministic verifier callback per completed worker output. */
  verifyWorker?: (worker: SwarmWorkerSpec, output: string) => Promise<boolean>;
  /** Whether to respect provider plan limits (defaults to router default). */
  respectPlanLimits?: boolean;
  /** Optional model ID allowlist restricting routing across workers/DAG stages. */
  allowedModels?: readonly string[];
  /** Optional clock override for deterministic tests. */
  nowMs?: () => number;
  /** Optional AbortSignal for immediate cancellation, reservation release, and lease cleanup. */
  signal?: AbortSignal;
  /** Maximum failover attempts per worker (integer in [1, 12]; defaults to bounded pool capacity). */
  maxFailoverAttempts?: number;
  /** Optional post-DAG Hive Memory Consolidation hook ("local" | "spillover" | "auto" | boolean). */
  consolidateOnComplete?: boolean | "local" | "spillover" | "auto";
  /** Optional human approval digests for DAG runs with approval gates. */
  approvedDigests?: ReadonlySet<string>;
  /** Optional static autonomous guardrails configuration applied to every swarm routing call. */
  guardrails?: GuardrailsConfig;
  /** Optional live guardrails configuration getter (evaluated dynamically on each route). */
  getGuardrailsConfig?: () => GuardrailsConfig;
  /** Optional static UTC spend snapshot for guardrail budget checks. */
  currentSpend?: GuardrailCurrentSpend;
  /** Optional live UTC spend getter (invoked only when guardrails are enabled). */
  getCurrentSpend?: (nowMs?: number) => GuardrailCurrentSpend;
  /** Traffic class for guardrail reserve-floor checks (defaults to `"swarm"` when guardrails are active). */
  trafficClass?: TrafficClass;
}

export interface SwarmPlannedWorker {
  workerId: string;
  role: SwarmAgentRole;
  title: string;
  round?: number;
  debaterSlot?: number;
  taskClass: TaskClass;
  weight: TaskWeight;
  accountId?: string;
  accountLabel?: string;
  provider?: ProviderKind;
  modelId?: string;
  family?: ModelFamily;
  poolId?: string;
  billingKind?: AccountBillingKind;
  spilloverUrgency?: number;
  estimatedCostUsd: number;
  estimatedAvoidedPaygUsd: number;
  explanation: string;
}

export interface SwarmDryRunPlan {
  topology: SwarmTopology;
  preset: RoutingPreset;
  debateRounds?: number;
  workers: SwarmPlannedWorker[];
  synthesizer?: SwarmPlannedWorker;
  totalEstimatedCostUsd: number;
  totalEstimatedAvoidedPaygUsd: number;
  modelFamilies: ModelFamily[];
  advisories: string[];
  composedPlan?: ComposedPlan;
}

export interface SwarmExecutionResult {
  record: SwarmRunRecord;
  dryRun: boolean;
  dryRunPlan?: SwarmDryRunPlan;
  dagReport?: DagExecutionReport;
  handoffCapsule?: HandoffCapsule;
  updatedObservations: EmpiricalObservation[];
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function sanitizeEventText(raw: string, maxChars = MAX_EVENT_MESSAGE_CHARS): string {
  const scrubbed = scrubSensitiveTelemetryText(raw);
  return scrubbed.length > maxChars ? `${scrubbed.slice(0, maxChars - 1)}…` : scrubbed;
}

function sanitizeWorkerId(raw: string, fallback: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || fallback;
}

/**
 * Validates a swarm run identifier for safe file persistence under `state/swarms/<swarmId>.json`.
 */
export function assertSafeSwarmId(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    UNSAFE_KEYS.has(trimmed) ||
    !SAFE_SWARM_ID_REGEX.test(trimmed)
  ) {
    throw new Error(
      "Invalid swarmId: must be 1-80 chars matching ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ and not a reserved key.",
    );
  }
  return trimmed;
}

function inferRoleFromTaskClass(taskClass: TaskClass): SwarmAgentRole {
  switch (taskClass) {
    case "architecture_planning":
      return "architect";
    case "adversarial_code_review":
    case "multimodal_creative_review":
      return "reviewer";
    case "browser_e2e_qa":
    case "mobile_qa":
      return "qa";
    case "bug_triage_debugging":
      return "verifier";
    case "quant_math_modeling":
    case "fast_indexing_grep":
    case "copy_and_scriptwriting":
      return "researcher";
    default:
      return "implementer";
  }
}

function taskClassForWorker(worker: Pick<SwarmWorkerSpec, "role" | "taskClass">): TaskClass {
  return worker.taskClass ?? DEFAULT_TASK_CLASS_BY_ROLE[worker.role] ?? "backend_implementation";
}

function weightForWorker(worker: Pick<SwarmWorkerSpec, "role" | "weight">): TaskWeight {
  return worker.weight ?? DEFAULT_WEIGHT_BY_ROLE[worker.role] ?? "medium";
}

function cloneAccountsForSimulation(accounts: readonly AccountRecord[]): AccountRecord[] {
  return accounts.map((a) => ({
    ...a,
    models: [...a.models],
    unsupportedModels: a.unsupportedModels ? [...a.unsupportedModels] : undefined,
    allowedTrustTiers: [...a.allowedTrustTiers],
    quotaPools: a.quotaPools
      ? Object.fromEntries(
          Object.entries(a.quotaPools).map(([k, v]) => [
            k,
            {
              ...v,
              models: v.models ? [...v.models] : undefined,
              modelPatterns: v.modelPatterns ? [...v.modelPatterns] : undefined,
            },
          ]),
        )
      : undefined,
    quota: {
      ...a.quota,
      windows: a.quota.windows.map((w) => ({ ...w })),
    },
  }));
}

function applySimulatedPoolDrain(
  simPool: AccountRecord[],
  accountId: string,
  weight: TaskWeight,
  nowMs: number,
  modelId?: string,
): void {
  const target = simPool.find((a) => a.id === accountId);
  if (!target) return;
  const drain = SIMULATED_DRAIN_BY_WEIGHT[weight];
  const poolId = modelId ? resolveModelQuotaPool(target, modelId) : undefined;
  const windowsToDrain = poolId
    ? filterWindowsForPool(target.quota.windows, poolId)
    : target.quota.windows;
  for (const w of windowsToDrain) {
    const stepDrain =
      w.kind === "burst_5h"
        ? drain
        : w.kind === "weekly" || w.kind === "monthly" || w.kind === "daily"
          ? drain * 0.25
          : 0;
    if (stepDrain <= 0) continue;
    const resetMs = Date.parse(w.resetsAt);
    const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
    const baseRemaining = rolledOver
      ? 1
      : Number.isFinite(w.remainingFraction)
        ? Math.max(0, Math.min(1, w.remainingFraction))
        : 0;
    w.remainingFraction = Math.max(0, round4(baseRemaining - stepDrain));
    if (rolledOver) {
      w.resetsAt = new Date(nowMs + getQuotaWindowDurationMs(w)).toISOString();
    }
  }
}

function estimateWorkerCosts(params: {
  prompt: string;
  weight: TaskWeight;
  candidate: CandidateEvaluation | null;
  customModelCatalog?: Record<string, ReturnType<typeof lookupModelSpec>>;
}): { estimatedCostUsd: number; estimatedAvoidedPaygUsd: number } {
  if (!params.candidate) {
    return { estimatedCostUsd: 0, estimatedAvoidedPaygUsd: 0 };
  }
  const promptTokens = Math.max(256, Math.ceil(params.prompt.length / 4));
  const completionTokens = ESTIMATED_COMPLETION_TOKENS_BY_WEIGHT[params.weight];
  const totalTokens = promptTokens + completionTokens;
  const modelSpec = lookupModelSpec(params.candidate.modelId, params.customModelCatalog);
  const paygUsd = round4((totalTokens / 1_000_000) * modelSpec.paygBlendedCostPer1M);
  if (params.candidate.billingKind === "api_payg") {
    return { estimatedCostUsd: paygUsd, estimatedAvoidedPaygUsd: 0 };
  }
  return { estimatedCostUsd: 0, estimatedAvoidedPaygUsd: paygUsd };
}

function buildFilteredPoolView(
  accounts: readonly AccountRecord[],
  options: {
    excludedAccountPools?: ReadonlySet<string>;
    excludedAccountModels?: ReadonlySet<string>;
    onlyProvider?: ProviderKind;
  },
): AccountRecord[] {
  const out: AccountRecord[] = [];
  for (const account of accounts) {
    if (options.onlyProvider && account.provider !== options.onlyProvider) {
      continue;
    }
    const extraUnsupported = new Set<string>(account.unsupportedModels ?? []);
    let changed = false;

    if (options.excludedAccountPools && options.excludedAccountPools.size > 0) {
      for (const modelId of account.models) {
        const poolId = resolveModelQuotaPool(account, modelId);
        if (poolId && options.excludedAccountPools.has(`${account.id}:${poolId}`)) {
          extraUnsupported.add(modelId);
          changed = true;
        }
      }
    }

    if (options.excludedAccountModels && options.excludedAccountModels.size > 0) {
      for (const modelId of account.models) {
        if (options.excludedAccountModels.has(`${account.id}::${modelId}`)) {
          extraUnsupported.add(modelId);
          changed = true;
        }
      }
    }

    if (changed) {
      out.push({
        ...account,
        unsupportedModels: [...extraUnsupported],
      });
    } else {
      out.push(account);
    }
  }
  return out;
}

function resolveSwarmGuardrailRouterOptions(
  options: Pick<
    ExecuteSwarmOptions,
    | "guardrails"
    | "getGuardrailsConfig"
    | "currentSpend"
    | "getCurrentSpend"
    | "trafficClass"
    | "store"
  >,
  atMs: number,
): Pick<RouterOptions, "guardrails" | "currentSpend" | "trafficClass"> {
  const guardrails = options.getGuardrailsConfig
    ? options.getGuardrailsConfig()
    : (options.guardrails ??
      (options.store && typeof options.store.guardrailsPath === "string"
        ? loadGuardrailsConfig(options.store)
        : undefined));
  if (!guardrails) {
    return options.trafficClass ? { trafficClass: options.trafficClass } : {};
  }
  const trafficClass: TrafficClass = options.trafficClass ?? "swarm";
  const currentSpend = guardrails.enabled
    ? options.getCurrentSpend
      ? options.getCurrentSpend(atMs)
      : (options.currentSpend ??
        (options.store && typeof options.store.iterateLedgerEntries === "function"
          ? computeCurrentSpendFromStore(options.store, atMs)
          : undefined))
    : undefined;
  return {
    guardrails,
    trafficClass,
    ...(currentSpend ? { currentSpend } : {}),
  };
}

function isAccountPoolAllowedByGuardrails(
  account: AccountRecord,
  poolId: string | undefined,
  allAccounts: readonly AccountRecord[],
  routerOpts: RouterOptions,
  atMs: number,
): boolean {
  const cfg = routerOpts.guardrails;
  if (!cfg || !cfg.enabled) return true;
  const trafficClass: TrafficClass = routerOpts.trafficClass ?? "swarm";
  const evaluation = evaluateGuardrails({
    accounts: allAccounts,
    config: cfg,
    trafficClass,
    currentSpend: routerOpts.currentSpend,
    nowMs: atMs,
    quotaReservations: routerOpts.quotaReservations,
  });
  if (
    evaluation.hardBudgetExceeded &&
    (evaluation.policy === "downgrade_local" || evaluation.policy === "block_non_free") &&
    account.billingKind !== "local_free"
  ) {
    return false;
  }
  if (trafficClass !== "interactive" && account.billingKind !== "local_free") {
    const resolvedFloor = resolveAccountReserveFloor(cfg, account, poolId);
    if (resolvedFloor && resolvedFloor.floorPct > 0) {
      const strictUnscoped = hasPoolScopedQuota(account) && poolId === undefined;
      const tightest = computePoolTightestRemainingFraction(
        account,
        poolId,
        atMs,
        routerOpts.quotaReservations,
        strictUnscoped,
      );
      if (tightest !== null) {
        const remPct = Math.round(tightest * 10_000) / 100;
        if (remPct <= resolvedFloor.floorPct) {
          return false;
        }
      }
    }
  }
  return true;
}

function routeWithPreferences(params: {
  accounts: readonly AccountRecord[];
  worker: SwarmWorkerSpec;
  goal: string;
  preset: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  excludeFamilies?: ModelFamily[];
  excludeAccountIds?: string[];
  excludedAccountPools?: ReadonlySet<string>;
  excludedAccountModels?: ReadonlySet<string>;
  preferredModelOverride?: string;
  requireModelOverride?: boolean;
  preferredAccountIdOverride?: string;
  routerOptions: RouterOptions;
}): RoutingDecision {
  const {
    accounts,
    worker,
    goal,
    preset,
    trustTier,
    requireZeroDataRetention,
    excludeFamilies,
    excludeAccountIds,
    excludedAccountPools,
    excludedAccountModels,
    preferredModelOverride,
    requireModelOverride,
    preferredAccountIdOverride,
    routerOptions,
  } = params;

  const taskClass = taskClassForWorker(worker);
  const weight = weightForWorker(worker);
  const preferredModel = preferredModelOverride ?? worker.preferredModel;
  const preferredAccountId = preferredAccountIdOverride ?? worker.preferredAccountId;

  const runRoute = (
    poolView: AccountRecord[],
    opts: {
      exclFamilies?: ModelFamily[];
      exclAccounts?: string[];
      requireModel?: boolean;
    },
  ) =>
    routeTask(
      poolView,
      {
        taskId: worker.id,
        promptSummary: `${worker.title}: ${goal}`,
        taskClass,
        weight,
        preset,
        preferredModel,
        requireModel: opts.requireModel,
        preferredAccountId,
        excludeFamilies:
          opts.exclFamilies && opts.exclFamilies.length > 0 ? opts.exclFamilies : undefined,
        excludeAccountIds:
          opts.exclAccounts && opts.exclAccounts.length > 0 ? opts.exclAccounts : undefined,
        trustTier,
        requireZeroDataRetention,
        ...(routerOptions.trafficClass ? { trafficClass: routerOptions.trafficClass } : {}),
      },
      routerOptions,
    );

  // 1. Honor preferredProvider first when set, falling back to full pool if unavailable.
  if (worker.preferredProvider) {
    const providerPool = buildFilteredPoolView(accounts, {
      excludedAccountPools,
      excludedAccountModels,
      onlyProvider: worker.preferredProvider,
    });
    if (providerPool.length > 0) {
      const providerDecision = runRoute(providerPool, {
        exclFamilies: excludeFamilies,
        exclAccounts: excludeAccountIds,
        requireModel: requireModelOverride,
      });
      if (providerDecision.selected) {
        return providerDecision;
      }
    }
  }

  const fullPool = buildFilteredPoolView(accounts, {
    excludedAccountPools,
    excludedAccountModels,
  });

  let decision = runRoute(fullPool, {
    exclFamilies: excludeFamilies,
    exclAccounts: excludeAccountIds,
    requireModel: requireModelOverride,
  });

  // 2. If requireModelOverride was strict and that model is unavailable/exhausted, gracefully relax requireModel.
  if (!decision.selected && requireModelOverride) {
    decision = runRoute(fullPool, {
      exclFamilies: excludeFamilies,
      exclAccounts: excludeAccountIds,
      requireModel: false,
    });
  }

  return decision;
}

function buildDefaultPipelineWorkers(goal: string): SwarmWorkerSpec[] {
  return [
    {
      id: "architect",
      role: "architect",
      title: "Architecture & Contract Design",
      prompt: `Design a clear, concrete architecture, interfaces, invariants, and step-by-step implementation plan for the following goal:\n\n${goal}`,
      taskClass: "architecture_planning",
      weight: "medium",
      readOnly: true,
    },
    {
      id: "implementer",
      role: "implementer",
      title: "Implementation",
      prompt: `Implement the design cleanly with complete edge-case handling and concrete changes for the goal:\n\n${goal}`,
      taskClass: "backend_implementation",
      weight: "heavy",
      dependsOn: ["architect"],
      readOnly: false,
    },
    {
      id: "reviewer",
      role: "reviewer",
      title: "Cross-Family Adversarial Review",
      prompt: `Perform a strict adversarial code, security, and concurrency review of the implementation for the goal. Identify P1/P2 defects, edge-case bugs, and missing tests:\n\n${goal}`,
      taskClass: "adversarial_code_review",
      weight: "medium",
      dependsOn: ["implementer"],
      readOnly: true,
      crossFamilyReviewOf: "implementer",
    },
    {
      id: "verifier",
      role: "verifier",
      title: "Final Verification & Release Check",
      prompt: `Verify that all requirements, invariants, and review findings are addressed for the goal, and produce the final verification verdict:\n\n${goal}`,
      taskClass: "bug_triage_debugging",
      weight: "medium",
      dependsOn: ["reviewer"],
      readOnly: true,
    },
  ];
}

function buildPipelineWorkersFromStages(
  goal: string,
  stages: readonly SwarmPipelineStageInput[],
): SwarmWorkerSpec[] {
  const workers: SwarmWorkerSpec[] = [];
  const usedIds = new Set<string>();
  let lastAuthorId: string | undefined;

  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i];
    if (!stage) continue;
    const baseId = sanitizeWorkerId(stage.id ?? `${stage.role}-${i + 1}`, `stage-${i + 1}`);
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);

    const prevId = i > 0 ? workers[i - 1]?.id : undefined;
    const crossFamilyTarget =
      stage.crossFamilyReviewOf ??
      (stage.role === "reviewer" && lastAuthorId ? lastAuthorId : undefined);
    const title =
      stage.title?.trim() || `${stage.role[0]?.toUpperCase() ?? ""}${stage.role.slice(1)} Stage`;
    const prompt = stage.prompt?.trim() || `Perform the ${stage.role} stage for goal:\n\n${goal}`;

    workers.push({
      id,
      role: stage.role,
      title,
      prompt,
      taskClass: stage.taskClass ?? DEFAULT_TASK_CLASS_BY_ROLE[stage.role],
      weight: stage.weight ?? DEFAULT_WEIGHT_BY_ROLE[stage.role],
      dependsOn: prevId ? [prevId] : undefined,
      preferredProvider: stage.preferredProvider,
      preferredModel: stage.preferredModel,
      preferredAccountId: stage.preferredAccountId,
      effort: stage.effort,
      sandboxTier: stage.sandboxTier,
      readOnly: stage.readOnly ?? stage.role !== "implementer",
      crossFamilyReviewOf: crossFamilyTarget,
      timeoutSec: stage.timeoutSec,
      maxTurns: stage.maxTurns,
    });

    if (stage.role === "implementer" || stage.role === "architect") {
      lastAuthorId = id;
    }
  }
  return workers;
}

function normalizeExplicitPipelineWorkers(workers: readonly SwarmWorkerSpec[]): SwarmWorkerSpec[] {
  let lastAuthorId: string | undefined;
  return workers.map((worker, idx) => {
    const prevId = idx > 0 ? workers[idx - 1]?.id : undefined;
    const crossFamilyReviewOf =
      worker.crossFamilyReviewOf ??
      (worker.role === "reviewer" && lastAuthorId ? lastAuthorId : undefined);
    const normalized: SwarmWorkerSpec = {
      ...worker,
      taskClass: taskClassForWorker(worker),
      weight: weightForWorker(worker),
      dependsOn:
        worker.dependsOn && worker.dependsOn.length > 0
          ? [...worker.dependsOn]
          : prevId
            ? [prevId]
            : undefined,
      ...(crossFamilyReviewOf ? { crossFamilyReviewOf } : {}),
    };
    if (worker.role === "implementer" || worker.role === "architect") {
      lastAuthorId = worker.id;
    }
    return normalized;
  });
}

function countDistinctFanoutCapacity(
  accounts: readonly AccountRecord[],
  routerOptions: RouterOptions,
): number {
  const inv = inventoryPoolCapabilities([...accounts], routerOptions);
  if (inv.modelFamilies.length >= 2) {
    return inv.modelFamilies.length;
  }
  const distinctAccounts = accounts.filter(
    (a) =>
      !isAccountUnavailable(a, accounts, routerOptions.nowMs ?? Date.now(), {
        respectPlanLimits: routerOptions.respectPlanLimits,
      }),
  ).length;
  return Math.max(1, Math.min(3, Math.max(inv.modelFamilies.length, distinctAccounts)));
}

function buildFanoutWorkers(
  goal: string,
  options: Pick<ExecuteSwarmOptions, "accounts" | "fanoutCount" | "tasks">,
  routerOptions: RouterOptions,
): SwarmWorkerSpec[] {
  if (options.tasks && options.tasks.length > 0) {
    return options.tasks.map((taskPrompt, idx) => ({
      id: `fanout-${idx + 1}`,
      role: "researcher" as const,
      title: `Subtask ${idx + 1}`,
      prompt: taskPrompt,
      taskClass: "architecture_planning" as const,
      weight: "medium" as const,
      readOnly: true,
    }));
  }

  const count =
    options.fanoutCount ??
    Math.max(1, Math.min(3, countDistinctFanoutCapacity(options.accounts, routerOptions)));
  if (!Number.isInteger(count) || count < 1 || count > 16) {
    throw new Error("Invalid ExecuteSwarmOptions.fanoutCount: must be an integer in [1, 16].");
  }

  return Array.from({ length: count }, (_, idx) => ({
    id: `worker-${idx + 1}`,
    role: "researcher" as const,
    title: `Independent Analysis #${idx + 1}`,
    prompt: `Independently analyze and solve the following goal. Be concrete, identify trade-offs, edge cases, and explicit recommendations:\n\n${goal}`,
    taskClass: "architecture_planning" as const,
    weight: "medium" as const,
    readOnly: true,
  }));
}

function buildComposedPlanFromWorkers(params: {
  goal: string;
  preset: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  workers: readonly SwarmWorkerSpec[];
  accounts: readonly AccountRecord[];
  routerOptions: RouterOptions;
  headraceHome?: string;
}): ComposedPlan {
  const nowMs = params.routerOptions.nowMs ?? Date.now();
  const simPool = cloneAccountsForSimulation(params.accounts);
  const inventory = inventoryPoolCapabilities(simPool, params.routerOptions);
  const advisories: string[] = [...inventory.advisories];

  const dagStages = params.workers.map((w) => ({
    id: w.id,
    dependsOn: [...(w.dependsOn ?? [])],
    worker: w,
  }));
  const depths = computeTopologicalDepths(dagStages);
  const maxDepth = Math.max(0, ...depths.values());

  const assignedFamilyById = new Map<string, ModelFamily>();
  const nodesById = new Map<string, ComposedNode>();

  for (let wave = 0; wave <= maxDepth; wave += 1) {
    const waveWorkers = dagStages.filter((s) => depths.get(s.id) === wave).map((s) => s.worker);
    const waveActiveAccounts: string[] = [];

    for (const worker of waveWorkers) {
      const excludeFamilies: ModelFamily[] = [];
      if (worker.crossFamilyReviewOf && inventory.hasCrossFamilyDiversity) {
        const authorFamily = assignedFamilyById.get(worker.crossFamilyReviewOf);
        if (authorFamily) excludeFamilies.push(authorFamily);
      }

      let routing = routeWithPreferences({
        accounts: simPool,
        worker,
        goal: params.goal,
        preset: params.preset,
        trustTier: params.trustTier,
        requireZeroDataRetention: params.requireZeroDataRetention,
        excludeFamilies,
        routerOptions: params.routerOptions,
      });

      if (!routing.selected && excludeFamilies.length > 0) {
        advisories.push(
          `Stage '${worker.id}' relaxed cross-family exclusion (alternate family unavailable).`,
        );
        routing = routeWithPreferences({
          accounts: simPool,
          worker,
          goal: params.goal,
          preset: params.preset,
          trustTier: params.trustTier,
          requireZeroDataRetention: params.requireZeroDataRetention,
          routerOptions: params.routerOptions,
        });
      }

      if (routing.selected) {
        assignedFamilyById.set(worker.id, routing.selected.family);
        const acc = simPool.find((a) => a.id === routing.selected?.accountId);
        if (acc) {
          acc.activeTasks += 1;
          waveActiveAccounts.push(acc.id);
        }
        applySimulatedPoolDrain(
          simPool,
          routing.selected.accountId,
          weightForWorker(worker),
          nowMs,
          routing.selected.modelId,
        );
      }

      const sandbox = buildSandboxLaunchSpec(worker.sandboxTier ?? "tier0_worktree", {
        headraceHome: params.headraceHome,
      });

      nodesById.set(worker.id, {
        id: worker.id,
        title: worker.title,
        description: worker.prompt,
        taskClass: taskClassForWorker(worker),
        weight: weightForWorker(worker),
        dependsOn: [...(worker.dependsOn ?? [])],
        crossFamilyReviewOf: worker.crossFamilyReviewOf,
        requiresHumanApproval: false,
        routing,
        sandbox,
      });
    }

    for (const accId of waveActiveAccounts) {
      const acc = simPool.find((a) => a.id === accId);
      if (acc && acc.activeTasks > 0) acc.activeTasks -= 1;
    }
  }

  return {
    planId: `plan_${randomUUID().slice(0, 10)}`,
    createdAt: new Date(nowMs).toISOString(),
    goal: params.goal,
    packId: "backend-cicd",
    packName: "Custom Swarm DAG",
    preset: params.preset,
    trustTier: params.trustTier,
    requireZeroDataRetention: params.requireZeroDataRetention,
    inventory,
    nodes: params.workers
      .map((w) => nodesById.get(w.id))
      .filter((n): n is ComposedNode => Boolean(n)),
    advisories,
  };
}

function workersFromComposedPlan(plan: ComposedPlan): SwarmWorkerSpec[] {
  return plan.nodes.map((node) => ({
    id: node.id,
    role: inferRoleFromTaskClass(node.taskClass),
    title: node.title,
    prompt: node.description,
    taskClass: node.taskClass,
    weight: node.weight,
    dependsOn: node.dependsOn.length > 0 ? [...node.dependsOn] : undefined,
    sandboxTier: node.sandbox.tier,
    readOnly:
      node.taskClass === "adversarial_code_review" ||
      node.taskClass === "architecture_planning" ||
      node.taskClass === "fast_indexing_grep",
    crossFamilyReviewOf: node.crossFamilyReviewOf,
  }));
}

/**
 * Normalizes a `SwarmSpecInput` and topology options into a concrete `SwarmSpec`
 * with validated `swarmId`, `topology`, and materialized `workers[]`.
 */
export function buildSwarmSpec(
  input: SwarmSpecInput,
  options: Pick<
    ExecuteSwarmOptions,
    | "accounts"
    | "store"
    | "fanoutCount"
    | "debateRounds"
    | "runSynthesizer"
    | "tasks"
    | "stages"
    | "packId"
    | "nowMs"
    | "respectPlanLimits"
    | "allowedModels"
    | "guardrails"
    | "getGuardrailsConfig"
    | "currentSpend"
    | "getCurrentSpend"
    | "trafficClass"
  >,
): { spec: SwarmSpec; composedPlan?: ComposedPlan } {
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  if (!goal) {
    throw new Error("SwarmSpec requires a non-empty 'goal'.");
  }
  if (!VALID_TOPOLOGIES.has(input.topology)) {
    throw new Error(
      `Invalid swarm topology '${String(input.topology)}': expected 'dag', 'fanout', 'pipeline', or 'debate'.`,
    );
  }
  if (
    input.topology !== "debate" &&
    (options.debateRounds !== undefined || input.debateRounds !== undefined)
  ) {
    throw new Error("Option 'debateRounds' is only supported when topology is 'debate'.");
  }
  const swarmId = input.swarmId
    ? assertSafeSwarmId(input.swarmId)
    : `swarm-${randomUUID().slice(0, 10)}`;
  const preset: RoutingPreset = input.preset ?? "balanced";
  const atMs = options.nowMs?.() ?? Date.now();
  const routerOptions: RouterOptions = {
    nowMs: atMs,
    respectPlanLimits: options.respectPlanLimits,
    ...(options.allowedModels ? { allowedModels: options.allowedModels } : {}),
    ...resolveSwarmGuardrailRouterOptions(options, atMs),
  };

  let workers: SwarmWorkerSpec[];
  let composedPlan: ComposedPlan | undefined;
  let debateRounds: number | undefined;
  let synthesizer = input.synthesizer;

  if (input.topology === "dag") {
    if (input.workers && input.workers.length > 0) {
      workers = input.workers.map((w) => ({
        ...w,
        taskClass: taskClassForWorker(w),
        weight: weightForWorker(w),
      }));
      composedPlan = buildComposedPlanFromWorkers({
        goal,
        preset,
        trustTier: input.trustTier,
        requireZeroDataRetention: input.requireZeroDataRetention,
        workers,
        accounts: options.accounts,
        routerOptions,
      });
    } else {
      composedPlan = composeGoal(goal, options.accounts, {
        packId: options.packId,
        preset,
        trustTier: input.trustTier,
        requireZeroDataRetention: input.requireZeroDataRetention,
        ...routerOptions,
      });
      workers = workersFromComposedPlan(composedPlan);
    }
  } else if (input.topology === "pipeline") {
    if (input.workers && input.workers.length > 0) {
      workers = normalizeExplicitPipelineWorkers(input.workers);
    } else if (options.stages && options.stages.length > 0) {
      workers = buildPipelineWorkersFromStages(goal, options.stages);
    } else {
      workers = buildDefaultPipelineWorkers(goal);
    }
  } else if (input.topology === "debate") {
    debateRounds = normalizeDebateRounds(options.debateRounds ?? input.debateRounds);
    const hasPreMaterializedDebateWorkers =
      Array.isArray(input.workers) &&
      input.workers.length > 0 &&
      (input.workers.some((w) => typeof w.round === "number" && w.round > 1) ||
        input.workers.every(
          (w) =>
            typeof w.round === "number" &&
            typeof w.debaterSlot === "number" &&
            /^debate-r\d+-d\d+$/.test(w.id),
        ));

    if (hasPreMaterializedDebateWorkers && input.workers) {
      workers = input.workers.map((w) => ({
        ...w,
        taskClass: taskClassForWorker(w),
        weight: weightForWorker(w),
      }));
    } else if (input.workers && input.workers.length > 0) {
      const debaterCount = Math.max(1, Math.min(8, input.workers.length));
      workers = buildDebateWorkers({
        goal,
        debaterCount,
        rounds: debateRounds,
        baseWorkers: input.workers,
      });
    } else if (options.tasks && options.tasks.length > 0) {
      const taskBaseWorkers: SwarmWorkerSpec[] = options.tasks
        .slice(0, 8)
        .map((taskPrompt, idx) => ({
          id: `debater-${idx + 1}`,
          role: "researcher" as const,
          title: `Debater ${idx + 1}`,
          prompt: taskPrompt,
          taskClass: "architecture_planning" as const,
          weight: "medium" as const,
          readOnly: true,
        }));
      workers = buildDebateWorkers({
        goal,
        debaterCount: taskBaseWorkers.length,
        rounds: debateRounds,
        baseWorkers: taskBaseWorkers,
      });
    } else {
      if (
        options.fanoutCount !== undefined &&
        (!Number.isInteger(options.fanoutCount) ||
          options.fanoutCount < 1 ||
          options.fanoutCount > 16)
      ) {
        throw new Error("Invalid ExecuteSwarmOptions.fanoutCount: must be an integer in [1, 16].");
      }
      const debaterCount = Math.max(
        1,
        Math.min(
          8,
          options.fanoutCount ??
            Math.max(1, Math.min(3, countDistinctFanoutCapacity(options.accounts, routerOptions))),
        ),
      );
      workers = buildDebateWorkers({
        goal,
        debaterCount,
        rounds: debateRounds,
      });
    }

    if (options.runSynthesizer !== false && !synthesizer) {
      synthesizer = {
        id: "synthesizer",
        role: "synthesizer",
        title: "Adversarial Debate Judge",
        prompt:
          "Synthesize the multi-round blind adversarial debate into a battle-tested consensus answer, catalog all blind spots and edge cases caught across rounds, record any unresolved dissent, and provide the complete provenance & round matrix.",
        taskClass: "architecture_planning",
        weight: "medium",
        readOnly: true,
      };
    }
  } else {
    // fanout
    if (input.workers && input.workers.length > 0) {
      workers = input.workers.map((w) => ({
        ...w,
        taskClass: taskClassForWorker(w),
        weight: weightForWorker(w),
      }));
    } else {
      workers = buildFanoutWorkers(goal, options, routerOptions);
    }
  }

  // Validate unique worker IDs
  const seenIds = new Set<string>();
  for (const w of workers) {
    if (!w.id || !w.id.trim()) {
      throw new Error("Every swarm worker must have a non-empty 'id'.");
    }
    if (seenIds.has(w.id)) {
      throw new Error(`Duplicate swarm worker id '${w.id}'.`);
    }
    seenIds.add(w.id);
  }

  const spec: SwarmSpec = {
    ...input,
    swarmId,
    goal,
    preset,
    ...(debateRounds !== undefined ? { debateRounds } : {}),
    ...(synthesizer ? { synthesizer } : {}),
    workers,
  };
  return { spec, composedPlan };
}

interface FanoutInitialAssignment {
  workerId: string;
  decision: RoutingDecision;
}

function planFanoutWaveAssignments(params: {
  workers: readonly SwarmWorkerSpec[];
  goal: string;
  preset: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  crossFamily: boolean;
  accounts: readonly AccountRecord[];
  routerOptions: RouterOptions;
}): { assignments: Map<string, FanoutInitialAssignment>; simPool: AccountRecord[] } {
  const nowMs = params.routerOptions.nowMs ?? Date.now();
  const simPool = cloneAccountsForSimulation(params.accounts);
  const usedFamilies = new Set<ModelFamily>();
  const usedAccounts = new Set<string>();
  const usedAccountModels = new Set<string>();
  const assignments = new Map<string, FanoutInitialAssignment>();

  const routePreferringFreeSlots = (opts: {
    worker: SwarmWorkerSpec;
    excludeFamilies?: ModelFamily[];
    excludeAccountIds?: string[];
    excludedAccountModels?: ReadonlySet<string>;
    requireModelOverride?: boolean;
  }): RoutingDecision => {
    const decision = routeWithPreferences({
      accounts: simPool,
      worker: opts.worker,
      goal: params.goal,
      preset: params.preset,
      trustTier: params.trustTier,
      requireZeroDataRetention: params.requireZeroDataRetention,
      excludeFamilies: opts.excludeFamilies,
      excludeAccountIds: opts.excludeAccountIds,
      excludedAccountModels: opts.excludedAccountModels,
      requireModelOverride: opts.requireModelOverride,
      routerOptions: params.routerOptions,
    });
    if (decision.selected) return decision;
    // If simulated concurrency slots filled up, retry against zero-active view so
    // fanout still picks the right diverse target and queues cleanly on slot release.
    const zeroActivePool = simPool.map((a) => ({ ...a, activeTasks: 0 }));
    return routeWithPreferences({
      accounts: zeroActivePool,
      worker: opts.worker,
      goal: params.goal,
      preset: params.preset,
      trustTier: params.trustTier,
      requireZeroDataRetention: params.requireZeroDataRetention,
      excludeFamilies: opts.excludeFamilies,
      excludeAccountIds: opts.excludeAccountIds,
      excludedAccountModels: opts.excludedAccountModels,
      requireModelOverride: opts.requireModelOverride,
      routerOptions: params.routerOptions,
    });
  };

  for (const worker of params.workers) {
    const hasExplicitPin = Boolean(
      worker.preferredModel || worker.preferredAccountId || worker.preferredProvider,
    );

    let decision: RoutingDecision | null = null;

    if (hasExplicitPin) {
      decision = routePreferringFreeSlots({
        worker,
        requireModelOverride: Boolean(worker.preferredModel),
      });
    } else if (params.crossFamily) {
      // 1. Prioritize an unused model family (anthropic / openai / google / open_weights).
      if (usedFamilies.size > 0) {
        const famDecision = routePreferringFreeSlots({
          worker,
          excludeFamilies: [...usedFamilies],
        });
        if (famDecision.selected) {
          decision = famDecision;
        }
      }
      // 2. If all families are already covered, spread across distinct accounts.
      if (!decision && usedAccounts.size > 0) {
        const accDecision = routePreferringFreeSlots({
          worker,
          excludeAccountIds: [...usedAccounts],
        });
        if (accDecision.selected) {
          decision = accDecision;
        }
      }
      // 3. If all accounts are already covered, spread across distinct (account, model) pairs (e.g. dual pools).
      if (!decision && usedAccountModels.size > 0) {
        const modelDecision = routePreferringFreeSlots({
          worker,
          excludedAccountModels: usedAccountModels,
        });
        if (modelDecision.selected) {
          decision = modelDecision;
        }
      }
      // 4. Final fallback: unconstrained best eligible candidate.
      if (!decision) {
        decision = routePreferringFreeSlots({ worker });
      }
    } else {
      // Even with crossFamily=false, prefer distinct accounts/models before doubling up.
      if (usedAccounts.size > 0) {
        const accDecision = routePreferringFreeSlots({
          worker,
          excludeAccountIds: [...usedAccounts],
        });
        if (accDecision.selected) {
          decision = accDecision;
        }
      }
      if (!decision) {
        decision = routePreferringFreeSlots({ worker });
      }
    }

    if (decision.selected) {
      usedFamilies.add(decision.selected.family);
      usedAccounts.add(decision.selected.accountId);
      usedAccountModels.add(`${decision.selected.accountId}::${decision.selected.modelId}`);
      const simAcc = simPool.find((a) => a.id === decision?.selected?.accountId);
      if (simAcc && simAcc.activeTasks < simAcc.maxConcurrency) {
        simAcc.activeTasks += 1;
      }
      applySimulatedPoolDrain(
        simPool,
        decision.selected.accountId,
        weightForWorker(worker),
        nowMs,
        decision.selected.modelId,
      );
    }

    assignments.set(worker.id, { workerId: worker.id, decision });
  }

  // Reset simulated activeTasks before returning simPool for post-wave synthesizer planning.
  for (const a of simPool) {
    a.activeTasks = 0;
  }

  return { assignments, simPool };
}

function routeDebateSeatCandidate(params: {
  accounts: readonly AccountRecord[];
  worker: SwarmWorkerSpec;
  seat?: { accountId: string; modelId: string };
  goal: string;
  preset: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  routerOptions: RouterOptions;
  allowZeroActiveFallback?: boolean;
}): RoutingDecision {
  if (params.seat) {
    const seatAccount = params.accounts.find((a) => a.id === params.seat?.accountId);
    if (seatAccount) {
      const otherAccountIds = params.accounts
        .filter((a) => a.id !== seatAccount.id)
        .map((a) => a.id);
      const trySeat = (poolView: readonly AccountRecord[]) =>
        routeWithPreferences({
          accounts: poolView,
          worker: { ...params.worker, preferredProvider: undefined },
          goal: params.goal,
          preset: params.preset,
          trustTier: params.trustTier,
          requireZeroDataRetention: params.requireZeroDataRetention,
          excludeAccountIds: otherAccountIds,
          preferredAccountIdOverride: params.seat?.accountId,
          preferredModelOverride: params.seat?.modelId,
          requireModelOverride: true,
          routerOptions: params.routerOptions,
        });
      const seatDecision = trySeat(params.accounts);
      if (seatDecision.selected) {
        return seatDecision;
      }
      if (params.allowZeroActiveFallback && seatAccount.activeTasks > 0) {
        const zeroSeatPool = params.accounts.map((a) =>
          a.id === seatAccount.id ? { ...a, activeTasks: 0 } : a,
        );
        const zeroSeatDecision = trySeat(zeroSeatPool);
        if (zeroSeatDecision.selected) {
          return zeroSeatDecision;
        }
      }
    }
  }

  const fallback = routeWithPreferences({
    accounts: params.accounts,
    worker: { ...params.worker, preferredProvider: undefined },
    goal: params.goal,
    preset: params.preset,
    trustTier: params.trustTier,
    requireZeroDataRetention: params.requireZeroDataRetention,
    preferredAccountIdOverride: params.seat?.accountId,
    preferredModelOverride: params.seat?.modelId,
    routerOptions: params.routerOptions,
  });
  if (fallback.selected || !params.allowZeroActiveFallback) {
    return fallback;
  }
  const zeroPool = params.accounts.map((a) => ({ ...a, activeTasks: 0 }));
  return routeWithPreferences({
    accounts: zeroPool,
    worker: { ...params.worker, preferredProvider: undefined },
    goal: params.goal,
    preset: params.preset,
    trustTier: params.trustTier,
    requireZeroDataRetention: params.requireZeroDataRetention,
    preferredAccountIdOverride: params.seat?.accountId,
    preferredModelOverride: params.seat?.modelId,
    routerOptions: params.routerOptions,
  });
}

function buildSynthesizerWorkerSpec(
  spec: SwarmSpec,
  options: Pick<ExecuteSwarmOptions, "judgeModel" | "judgeAccountId">,
): SwarmWorkerSpec {
  const synthCfg = spec.synthesizer;
  return {
    id: synthCfg?.id ?? "synthesizer",
    role: synthCfg?.role ?? "synthesizer",
    title: synthCfg?.title ?? "Multi-Model Synthesizer & Judge",
    prompt:
      synthCfg?.prompt ??
      `Compare all worker analyses for the goal, resolve any disagreements with clear technical reasoning, and produce a unified final synthesis with full provenance attributing each model's contributions.`,
    taskClass: synthCfg?.taskClass ?? "architecture_planning",
    weight: synthCfg?.weight ?? "medium",
    preferredProvider: synthCfg?.preferredProvider,
    preferredModel: options.judgeModel ?? synthCfg?.preferredModel,
    preferredAccountId: options.judgeAccountId ?? synthCfg?.preferredAccountId,
    effort: synthCfg?.effort,
    readOnly: true,
    timeoutSec: synthCfg?.timeoutSec,
  };
}

function routeSynthesizerCandidate(params: {
  accounts: readonly AccountRecord[];
  synthWorker: SwarmWorkerSpec;
  goal: string;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  usedAccountIds: ReadonlySet<string>;
  failedAccountIds: ReadonlySet<string>;
  excludedAccountPools?: ReadonlySet<string>;
  excludedAccountIds?: string[];
  routerOptions: RouterOptions;
}): RoutingDecision {
  const hasExplicitJudge = Boolean(
    params.synthWorker.preferredModel ||
      params.synthWorker.preferredAccountId ||
      params.synthWorker.preferredProvider,
  );

  // Explicit judge model/account requested: honor strictly first (relaxing requireModel on fallback).
  if (hasExplicitJudge) {
    return routeWithPreferences({
      accounts: params.accounts,
      worker: params.synthWorker,
      goal: params.goal,
      preset: "quality_first",
      trustTier: params.trustTier,
      requireZeroDataRetention: params.requireZeroDataRetention,
      excludeAccountIds: params.excludedAccountIds,
      excludedAccountPools: params.excludedAccountPools,
      requireModelOverride: Boolean(params.synthWorker.preferredModel),
      routerOptions: params.routerOptions,
    });
  }

  // Otherwise prefer a strong unused remaining account if one meets quality floor cleanly.
  if (params.usedAccountIds.size > 0) {
    const unusedExclude = new Set<string>([
      ...params.usedAccountIds,
      ...(params.excludedAccountIds ?? []),
    ]);
    const unusedDecision = routeWithPreferences({
      accounts: params.accounts,
      worker: params.synthWorker,
      goal: params.goal,
      preset: "quality_first",
      trustTier: params.trustTier,
      requireZeroDataRetention: params.requireZeroDataRetention,
      excludeAccountIds: [...unusedExclude],
      excludedAccountPools: params.excludedAccountPools,
      routerOptions: params.routerOptions,
    });
    if (
      unusedDecision.selected &&
      !unusedDecision.selected.belowQualityFloor &&
      unusedDecision.selected.breakdown.evalScore >= 0.85
    ) {
      return unusedDecision;
    }
  }

  // Next try excluding only accounts that failed during the fanout wave.
  if (params.failedAccountIds.size > 0) {
    const nonFailedExclude = new Set<string>([
      ...params.failedAccountIds,
      ...(params.excludedAccountIds ?? []),
    ]);
    const nonFailedDecision = routeWithPreferences({
      accounts: params.accounts,
      worker: params.synthWorker,
      goal: params.goal,
      preset: "quality_first",
      trustTier: params.trustTier,
      requireZeroDataRetention: params.requireZeroDataRetention,
      excludeAccountIds: [...nonFailedExclude],
      excludedAccountPools: params.excludedAccountPools,
      routerOptions: params.routerOptions,
    });
    if (nonFailedDecision.selected) {
      return nonFailedDecision;
    }
  }

  // Final fallback: strongest healthy model in the entire pool.
  return routeWithPreferences({
    accounts: params.accounts,
    worker: params.synthWorker,
    goal: params.goal,
    preset: "quality_first",
    trustTier: params.trustTier,
    requireZeroDataRetention: params.requireZeroDataRetention,
    excludeAccountIds: params.excludedAccountIds,
    excludedAccountPools: params.excludedAccountPools,
    routerOptions: params.routerOptions,
  });
}

function buildSynthesizerPrompt(
  goal: string,
  synthInstruction: string,
  workerResults: readonly SwarmWorkerResult[],
): string {
  const sections: string[] = [
    `# Goal\n${goal}`,
    `# Judge / Synthesis Instructions\n${synthInstruction}\n\nProvide:\n1. **Consensus & Key Findings** across models\n2. **Disagreements Resolved** (explicitly compare conflicting claims and justify your resolution)\n3. **Unified Final Synthesis**\n4. **Provenance Table** citing each workerId, modelId, family, and provider`,
    "# Worker Outputs",
  ];

  for (const res of workerResults) {
    const provenance = [
      `workerId=${res.workerId}`,
      `role=${res.role}`,
      `status=${res.status}`,
      res.modelId ? `model=${res.modelId}` : undefined,
      res.family ? `family=${res.family}` : undefined,
      res.provider ? `provider=${res.provider}` : undefined,
      res.accountLabel ? `account=${res.accountLabel}` : undefined,
    ]
      .filter(Boolean)
      .join(" | ");

    if (res.status === "completed" && res.output) {
      const body = compactTextToCharBudget(
        redactPotentialSecrets(res.output),
        MAX_SYNTH_WORKER_OUTPUT_CHARS,
      ).text;
      sections.push(`## ${res.title} (${provenance})\n${body}`);
    } else {
      sections.push(
        `## ${res.title} (${provenance})\n[Unavailable: ${sanitizeEventText(res.error ?? res.status, 240)}]`,
      );
    }
  }

  return sections.join("\n\n");
}

function buildPipelineStagePrompt(params: {
  goal: string;
  worker: SwarmWorkerSpec;
  priorResults: readonly SwarmWorkerResult[];
  handoffCapsule?: HandoffCapsule;
  adversarialIsolation: boolean;
}): string {
  const sections: string[] = [
    `# Swarm Goal\n${params.goal}`,
    `# Current Stage: ${params.worker.title} (role: ${params.worker.role})\n${params.worker.prompt}`,
  ];

  if (params.priorResults.length > 0) {
    sections.push("# Prior Stage Handoff Context");
    for (const prev of params.priorResults) {
      if (prev.status !== "completed" || !prev.output) continue;
      // Under adversarial isolation, omit author model/account identity hints so the
      // cross-family reviewer evaluates the artifact cleanly on its merits.
      const header = params.adversarialIsolation
        ? `## Prior Stage: ${prev.title} (${prev.role})`
        : `## Prior Stage: ${prev.title} (stage=${prev.workerId}, role=${prev.role}${prev.modelId ? `, model=${prev.modelId}` : ""}${prev.family ? `, family=${prev.family}` : ""})`;
      const body = compactTextToCharBudget(
        redactPotentialSecrets(prev.output),
        MAX_HANDOFF_STAGE_OUTPUT_CHARS,
      ).text;
      sections.push(`${header}\n${body}`);
    }
  }

  if (params.handoffCapsule && !params.adversarialIsolation) {
    sections.push(
      `# Structured Workspace Handoff Capsule (${params.handoffCapsule.capsuleId})\n${params.handoffCapsule.resumePrompt}`,
    );
  }

  return sections.join("\n\n");
}

interface ActiveLeaseHandle {
  workspaceId: string;
  leaseId: string;
  agentId: string;
}

/**
 * Production Multi-Model Swarm Orchestrator supporting `dag`, `fanout`, and `pipeline` topologies:
 * - Real-time `SwarmEvent` streaming for CLI and Gateway SSE (`/api/swarms/:id/events`)
 * - Atomic `SwarmRunRecord` persistence via `HeadraceStore.saveSwarmRun` + spillover ledger recording
 * - Automatic dual-pool failover (including Antigravity `3p` -> `gemini` pool spillover on 429)
 * - Clean `AbortSignal` cancellation releasing all `QuotaReservationBook` reservations and `HiveCoordinationStore` leases
 * - Non-mutating `--dry-run` simulation mode
 */
export async function executeSwarm(
  specInput: SwarmSpecInput,
  options: ExecuteSwarmOptions,
): Promise<SwarmExecutionResult> {
  const nowFn = options.nowMs ?? (() => Date.now());
  const dryRun = options.dryRun === true;
  if (!dryRun && !options.adapters) {
    throw new Error("executeSwarm requires options.adapters when dryRun is false.");
  }
  const getLiveAccounts = (): AccountRecord[] =>
    options.getAccounts ? options.getAccounts() : options.accounts;
  const isAccountActive = (account: AccountRecord): boolean =>
    options.isAccountActive
      ? options.isAccountActive(account)
      : getLiveAccounts().includes(account);

  const maxParallelRaw =
    options.maxParallel ?? specInput.maxConcurrency ?? (specInput.topology === "pipeline" ? 1 : 4);
  if (
    typeof maxParallelRaw !== "number" ||
    !Number.isInteger(maxParallelRaw) ||
    maxParallelRaw < 1 ||
    maxParallelRaw > 16
  ) {
    throw new Error("Invalid maxParallel / maxConcurrency: must be an integer in [1, 16].");
  }
  const maxParallel = maxParallelRaw;

  const { spec, composedPlan: initialComposedPlan } = buildSwarmSpec(specInput, {
    accounts: getLiveAccounts(),
    store: options.store,
    fanoutCount: options.fanoutCount,
    debateRounds: options.debateRounds,
    runSynthesizer: options.runSynthesizer,
    tasks: options.tasks,
    stages: options.stages,
    packId: options.packId,
    nowMs: nowFn,
    respectPlanLimits: options.respectPlanLimits,
    allowedModels: options.allowedModels,
    guardrails: options.guardrails,
    getGuardrailsConfig: options.getGuardrailsConfig,
    currentSpend: options.currentSpend,
    getCurrentSpend: options.getCurrentSpend,
    trafficClass: options.trafficClass,
  });

  const swarmId = spec.swarmId as string;
  const preset: RoutingPreset = spec.preset ?? "balanced";
  const effectiveTrustTier: TrustTier = spec.trustTier ?? "private";
  const effectiveRequireZdr =
    spec.requireZeroDataRetention === true || effectiveTrustTier === "regulated";

  const authBroker = options.authBroker ?? new AuthBroker();
  const pacer = options.pacer ?? new RequestPacer();
  const quotaReservations = options.quotaReservations ?? new QuotaReservationBook();
  const trajectoryTracker = options.trajectoryTracker ?? new QuotaTrajectoryTracker();
  const customModels = options.store?.loadCustomModels() ?? {};
  let observations = [...(options.observations ?? options.store?.loadObservations() ?? [])];

  const workspaceDir = options.cwd ?? spec.workspacePath;
  const resolvedWorkspaceId = options.workspaceId
    ? assertSafeWorkspaceId(options.workspaceId)
    : spec.workspaceId
      ? assertSafeWorkspaceId(spec.workspaceId)
      : workspaceDir
        ? resolveWorkspaceId(workspaceDir)
        : options.hiveStore || options.coordinationStore
          ? "default-workspace"
          : undefined;
  const hiveStore =
    options.hiveStore ??
    (options.store && resolvedWorkspaceId ? new HiveMemoryStore(options.store) : undefined);
  const coordinationStore =
    options.coordinationStore ??
    (options.store && resolvedWorkspaceId ? new HiveCoordinationStore(options.store) : undefined);

  const createdAt = new Date(nowFn()).toISOString();
  const resultsByWorkerId = new Map<string, SwarmWorkerResult>();
  for (const worker of spec.workers) {
    resultsByWorkerId.set(worker.id, {
      workerId: worker.id,
      role: worker.role,
      title: worker.title,
      ...(worker.round !== undefined ? { round: worker.round } : {}),
      ...(worker.debaterSlot !== undefined ? { debaterSlot: worker.debaterSlot } : {}),
      status: "pending",
      attempts: 0,
    });
  }

  let runStatus: SwarmRunStatus = "pending";
  let completedAt: string | undefined;
  let synthesisResult: SwarmWorkerResult | undefined;
  let runSummary: string | undefined;
  let runError: string | undefined;
  const persistedEvents: SwarmEvent[] = [];
  const persistedOutputCounts = new Map<string, number>();

  const snapshotRecord = (): SwarmRunRecord => ({
    schemaVersion: 1,
    swarmId,
    goal: spec.goal,
    topology: spec.topology,
    status: runStatus,
    ...(workspaceDir ? { workspacePath: workspaceDir } : {}),
    ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
    preset,
    createdAt,
    updatedAt: new Date(nowFn()).toISOString(),
    ...(completedAt ? { completedAt } : {}),
    spec: {
      ...spec,
      workers: spec.workers.map((w) => ({ ...w })),
    },
    results: spec.workers.map((w) => {
      const r = resultsByWorkerId.get(w.id);
      return r
        ? { ...r, ...(r.usage ? { usage: { ...r.usage } } : {}) }
        : {
            workerId: w.id,
            role: w.role,
            title: w.title,
            ...(w.round !== undefined ? { round: w.round } : {}),
            ...(w.debaterSlot !== undefined ? { debaterSlot: w.debaterSlot } : {}),
            status: "pending",
            attempts: 0,
          };
    }),
    ...(synthesisResult
      ? {
          synthesis: {
            ...synthesisResult,
            ...(synthesisResult.usage ? { usage: { ...synthesisResult.usage } } : {}),
          },
        }
      : {}),
    events: persistedEvents.map((e) => ({ ...e })),
    ...(runSummary ? { summary: runSummary } : {}),
    ...(runError ? { error: runError } : {}),
  });

  const persistRecord = (): void => {
    if (dryRun || !options.store) return;
    try {
      options.store.saveSwarmRun(snapshotRecord());
    } catch {
      // Persistence errors should not crash in-flight execution or abort cleanup.
    }
  };

  const emitEvent = (params: {
    kind: SwarmEventKind;
    workerId?: string;
    role?: SwarmAgentRole;
    accountId?: string;
    modelId?: string;
    message: string;
    data?: Record<string, unknown>;
  }): void => {
    const event: SwarmEvent = {
      timestamp: new Date(nowFn()).toISOString(),
      swarmId,
      kind: params.kind,
      ...(params.workerId ? { workerId: params.workerId } : {}),
      ...(params.role ? { role: params.role } : {}),
      ...(params.accountId ? { accountId: params.accountId } : {}),
      ...(params.modelId ? { modelId: params.modelId } : {}),
      message: sanitizeEventText(params.message),
      ...(params.data ? { data: params.data } : {}),
    };

    if (params.kind === "worker_output") {
      const key = params.workerId ?? "_";
      const count = persistedOutputCounts.get(key) ?? 0;
      if (
        count < MAX_PERSISTED_OUTPUT_EVENTS_PER_WORKER &&
        persistedEvents.length < MAX_PERSISTED_EVENTS
      ) {
        persistedOutputCounts.set(key, count + 1);
        const deltaStr =
          typeof params.data?.delta === "string"
            ? redactPotentialSecrets(params.data.delta).slice(0, MAX_DELTA_PREVIEW_CHARS)
            : undefined;
        persistedEvents.push({
          ...event,
          ...(deltaStr !== undefined ? { data: { ...params.data, delta: deltaStr } } : {}),
        });
      }
    } else if (persistedEvents.length < MAX_PERSISTED_EVENTS) {
      persistedEvents.push(event);
    }

    if (options.onEvent) {
      try {
        options.onEvent(event);
      } catch {
        // Subscriber errors must never break swarm orchestration.
      }
    }
  };

  const buildRouterOptions = (atMs: number): RouterOptions => ({
    nowMs: atMs,
    observations,
    customModelCatalog: customModels.models,
    customBenchmarkPriors: customModels.benchmarkPriors,
    workspaceId: resolvedWorkspaceId,
    trajectories: trajectoryTracker.forecastPool(getLiveAccounts(), atMs),
    providerHealthMultipliers: authBroker.getProviderHealthMultipliers(atMs),
    quotaReservations,
    respectPlanLimits: options.respectPlanLimits,
    ...(options.allowedModels ? { allowedModels: options.allowedModels } : {}),
    ...resolveSwarmGuardrailRouterOptions(options, atMs),
  });

  // ---------------------------------------------------------------------------
  // DRY-RUN SIMULATION MODE (zero adapter calls, zero live state mutation)
  // ---------------------------------------------------------------------------
  if (dryRun) {
    const startMs = nowFn();
    const dryRouterOpts: RouterOptions = {
      nowMs: startMs,
      observations,
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      workspaceId: resolvedWorkspaceId,
      trajectories: trajectoryTracker.forecastPool(options.accounts, startMs),
      providerHealthMultipliers: authBroker.getProviderHealthMultipliers(startMs),
      respectPlanLimits: options.respectPlanLimits,
      ...(options.allowedModels ? { allowedModels: options.allowedModels } : {}),
      ...resolveSwarmGuardrailRouterOptions(options, startMs),
    };

    runStatus = "running";
    emitEvent({
      kind: "swarm_started",
      message: `Dry-run planning ${spec.topology} swarm (${spec.workers.length} workers, preset=${preset})`,
      data: { dryRun: true, topology: spec.topology, workerCount: spec.workers.length, preset },
    });

    const plannedWorkers: SwarmPlannedWorker[] = [];
    const familiesSet = new Set<ModelFamily>();
    const advisories: string[] = [];
    let plannedSynthesizer: SwarmPlannedWorker | undefined;
    let totalCost = 0;
    let totalAvoided = 0;

    const recordPlanned = (
      worker: SwarmWorkerSpec,
      decision: RoutingDecision,
    ): SwarmPlannedWorker => {
      const sel = decision.selected;
      const weight = weightForWorker(worker);
      const costs = estimateWorkerCosts({
        prompt: worker.prompt,
        weight,
        candidate: sel,
        customModelCatalog: customModels.models,
      });
      totalCost = round4(totalCost + costs.estimatedCostUsd);
      totalAvoided = round4(totalAvoided + costs.estimatedAvoidedPaygUsd);
      if (sel) {
        familiesSet.add(sel.family);
      } else {
        advisories.push(`Worker '${worker.id}' has no eligible account: ${decision.explanation}`);
      }

      const planned: SwarmPlannedWorker = {
        workerId: worker.id,
        role: worker.role,
        title: worker.title,
        ...(worker.round !== undefined ? { round: worker.round } : {}),
        ...(worker.debaterSlot !== undefined ? { debaterSlot: worker.debaterSlot } : {}),
        taskClass: taskClassForWorker(worker),
        weight,
        ...(sel
          ? {
              accountId: sel.accountId,
              accountLabel: sel.accountLabel,
              provider: sel.provider,
              modelId: sel.modelId,
              family: sel.family,
              ...(sel.poolId ? { poolId: sel.poolId } : {}),
              billingKind: sel.billingKind,
              spilloverUrgency: sel.breakdown.spilloverUrgency,
            }
          : {}),
        estimatedCostUsd: costs.estimatedCostUsd,
        estimatedAvoidedPaygUsd: costs.estimatedAvoidedPaygUsd,
        explanation: decision.explanation,
      };

      emitEvent({
        kind: "worker_routed",
        workerId: worker.id,
        role: worker.role,
        accountId: sel?.accountId,
        modelId: sel?.modelId,
        message: sel
          ? `[dry-run] Routed ${worker.id} -> ${sel.accountLabel} (${sel.modelId}${sel.poolId ? `, pool=${sel.poolId}` : ""})`
          : `[dry-run] Unassigned ${worker.id}: ${decision.explanation}`,
        data: {
          dryRun: true,
          ...(worker.round !== undefined ? { round: worker.round } : {}),
          ...(worker.debaterSlot !== undefined ? { debaterSlot: worker.debaterSlot } : {}),
          family: sel?.family,
          poolId: sel?.poolId,
          estimatedCostUsd: costs.estimatedCostUsd,
          estimatedAvoidedPaygUsd: costs.estimatedAvoidedPaygUsd,
        },
      });

      return planned;
    };

    if (spec.topology === "dag" && initialComposedPlan) {
      advisories.push(...initialComposedPlan.advisories);
      emitEvent({
        kind: "wave_started",
        message: `[dry-run] Planned DAG (${initialComposedPlan.nodes.length} stages)`,
        data: { dryRun: true, wave: 0, workerIds: spec.workers.map((w) => w.id) },
      });
      for (const worker of spec.workers) {
        const node = initialComposedPlan.nodes.find((n) => n.id === worker.id);
        const decision: RoutingDecision = node?.routing ?? {
          decidedAt: new Date(startMs).toISOString(),
          preset,
          taskClass: taskClassForWorker(worker),
          selected: null,
          rankedCandidates: [],
          disqualified: [],
          usedQualityFloorFallback: false,
          explanation: "Stage not found in composed plan.",
        };
        const planned = recordPlanned(worker, decision);
        plannedWorkers.push(planned);
        resultsByWorkerId.set(worker.id, {
          workerId: worker.id,
          role: worker.role,
          title: worker.title,
          status: "skipped",
          accountId: planned.accountId,
          accountLabel: planned.accountLabel,
          provider: planned.provider,
          modelId: planned.modelId,
          family: planned.family,
          attempts: 0,
          output: `[dry-run] Planned via ${planned.modelId ?? "unassigned"}`,
          usage: { estimatedCostUsd: planned.estimatedCostUsd },
        });
      }
    } else if (spec.topology === "fanout") {
      emitEvent({
        kind: "wave_started",
        message: `[dry-run] Planned fanout wave (${spec.workers.length} parallel workers)`,
        data: { dryRun: true, wave: 0, workerIds: spec.workers.map((w) => w.id) },
      });
      const { assignments, simPool } = planFanoutWaveAssignments({
        workers: spec.workers,
        goal: spec.goal,
        preset,
        trustTier: effectiveTrustTier,
        requireZeroDataRetention: effectiveRequireZdr,
        crossFamily: options.crossFamily !== false,
        accounts: options.accounts,
        routerOptions: dryRouterOpts,
      });
      const usedAccounts = new Set<string>();
      for (const worker of spec.workers) {
        const decision = assignments.get(worker.id)?.decision;
        if (!decision) continue;
        const planned = recordPlanned(worker, decision);
        plannedWorkers.push(planned);
        if (planned.accountId) usedAccounts.add(planned.accountId);
        resultsByWorkerId.set(worker.id, {
          workerId: worker.id,
          role: worker.role,
          title: worker.title,
          status: "skipped",
          accountId: planned.accountId,
          accountLabel: planned.accountLabel,
          provider: planned.provider,
          modelId: planned.modelId,
          family: planned.family,
          attempts: 0,
          output: `[dry-run] Planned via ${planned.modelId ?? "unassigned"}`,
          usage: { estimatedCostUsd: planned.estimatedCostUsd },
        });
      }

      if (options.runSynthesizer !== false) {
        const synthWorker = buildSynthesizerWorkerSpec(spec, options);
        const synthDecision = routeSynthesizerCandidate({
          accounts: simPool,
          synthWorker,
          goal: spec.goal,
          trustTier: effectiveTrustTier,
          requireZeroDataRetention: effectiveRequireZdr,
          usedAccountIds: usedAccounts,
          failedAccountIds: new Set(),
          routerOptions: dryRouterOpts,
        });
        plannedSynthesizer = recordPlanned(synthWorker, synthDecision);
        synthesisResult = {
          workerId: synthWorker.id,
          role: synthWorker.role,
          title: synthWorker.title,
          status: "skipped",
          accountId: plannedSynthesizer.accountId,
          accountLabel: plannedSynthesizer.accountLabel,
          provider: plannedSynthesizer.provider,
          modelId: plannedSynthesizer.modelId,
          family: plannedSynthesizer.family,
          attempts: 0,
          output: `[dry-run] Synthesizer planned via ${plannedSynthesizer.modelId ?? "unassigned"}`,
          usage: { estimatedCostUsd: plannedSynthesizer.estimatedCostUsd },
        };
      }
    } else if (spec.topology === "debate") {
      const totalRounds = spec.debateRounds ?? normalizeDebateRounds(options.debateRounds);
      const r1Workers = spec.workers.filter((w) => (w.round ?? 1) === 1);
      emitEvent({
        kind: "wave_started",
        message: `[dry-run] Debate Round 1/${totalRounds}: independent drafts (${r1Workers.length} debaters)`,
        data: {
          dryRun: true,
          topology: "debate",
          wave: 0,
          round: 1,
          totalRounds,
          phase: "independent_draft",
          workerIds: r1Workers.map((w) => w.id),
        },
      });

      const { assignments: r1Assignments, simPool } = planFanoutWaveAssignments({
        workers: r1Workers,
        goal: spec.goal,
        preset,
        trustTier: effectiveTrustTier,
        requireZeroDataRetention: effectiveRequireZdr,
        crossFamily: options.crossFamily !== false,
        accounts: options.accounts,
        routerOptions: dryRouterOpts,
      });

      const stickySeats = new Map<number, { accountId: string; modelId: string }>();
      const usedAccounts = new Set<string>();

      for (const worker of r1Workers) {
        const decision = r1Assignments.get(worker.id)?.decision;
        if (!decision) continue;
        const planned = recordPlanned(worker, decision);
        plannedWorkers.push(planned);
        if (planned.accountId && planned.modelId) {
          usedAccounts.add(planned.accountId);
          if (worker.debaterSlot !== undefined) {
            stickySeats.set(worker.debaterSlot, {
              accountId: planned.accountId,
              modelId: planned.modelId,
            });
          }
        }
        resultsByWorkerId.set(worker.id, {
          workerId: worker.id,
          role: worker.role,
          title: worker.title,
          ...(worker.round !== undefined ? { round: worker.round } : {}),
          ...(worker.debaterSlot !== undefined ? { debaterSlot: worker.debaterSlot } : {}),
          status: "skipped",
          accountId: planned.accountId,
          accountLabel: planned.accountLabel,
          provider: planned.provider,
          modelId: planned.modelId,
          family: planned.family,
          attempts: 0,
          output: `[dry-run] Planned via ${planned.modelId ?? "unassigned"}`,
          usage: { estimatedCostUsd: planned.estimatedCostUsd },
        });
      }

      for (let round = 2; round <= totalRounds; round += 1) {
        const roundWorkers = spec.workers.filter((w) => w.round === round);
        emitEvent({
          kind: "wave_started",
          message: `[dry-run] Debate Round ${round}/${totalRounds}: critiques & rebuttals (${roundWorkers.length} debaters)`,
          data: {
            dryRun: true,
            topology: "debate",
            wave: round - 1,
            round,
            totalRounds,
            phase: "critique_rebuttal",
            workerIds: roundWorkers.map((w) => w.id),
          },
        });

        for (const worker of roundWorkers) {
          const seat =
            worker.debaterSlot !== undefined ? stickySeats.get(worker.debaterSlot) : undefined;
          const decision = routeDebateSeatCandidate({
            accounts: simPool,
            worker,
            seat,
            goal: spec.goal,
            preset,
            trustTier: effectiveTrustTier,
            requireZeroDataRetention: effectiveRequireZdr,
            routerOptions: dryRouterOpts,
            allowZeroActiveFallback: true,
          });
          if (decision.selected) {
            usedAccounts.add(decision.selected.accountId);
            const simAcc = simPool.find((a) => a.id === decision.selected?.accountId);
            if (simAcc && simAcc.activeTasks < simAcc.maxConcurrency) {
              simAcc.activeTasks += 1;
            }
            applySimulatedPoolDrain(
              simPool,
              decision.selected.accountId,
              weightForWorker(worker),
              startMs,
              decision.selected.modelId,
            );
            if (worker.debaterSlot !== undefined) {
              stickySeats.set(worker.debaterSlot, {
                accountId: decision.selected.accountId,
                modelId: decision.selected.modelId,
              });
            }
          }
          const planned = recordPlanned(worker, decision);
          plannedWorkers.push(planned);
          resultsByWorkerId.set(worker.id, {
            workerId: worker.id,
            role: worker.role,
            title: worker.title,
            ...(worker.round !== undefined ? { round: worker.round } : {}),
            ...(worker.debaterSlot !== undefined ? { debaterSlot: worker.debaterSlot } : {}),
            status: "skipped",
            accountId: planned.accountId,
            accountLabel: planned.accountLabel,
            provider: planned.provider,
            modelId: planned.modelId,
            family: planned.family,
            attempts: 0,
            output: `[dry-run] Planned via ${planned.modelId ?? "unassigned"}`,
            usage: { estimatedCostUsd: planned.estimatedCostUsd },
          });
        }

        for (const a of simPool) {
          a.activeTasks = 0;
        }
      }

      if (options.runSynthesizer !== false) {
        const synthWorker = buildSynthesizerWorkerSpec(spec, options);
        const synthDecision = routeSynthesizerCandidate({
          accounts: simPool,
          synthWorker,
          goal: spec.goal,
          trustTier: effectiveTrustTier,
          requireZeroDataRetention: effectiveRequireZdr,
          usedAccountIds: usedAccounts,
          failedAccountIds: new Set(),
          routerOptions: dryRouterOpts,
        });
        plannedSynthesizer = recordPlanned(synthWorker, synthDecision);
        synthesisResult = {
          workerId: synthWorker.id,
          role: synthWorker.role,
          title: synthWorker.title,
          status: "skipped",
          accountId: plannedSynthesizer.accountId,
          accountLabel: plannedSynthesizer.accountLabel,
          provider: plannedSynthesizer.provider,
          modelId: plannedSynthesizer.modelId,
          family: plannedSynthesizer.family,
          attempts: 0,
          output: `[dry-run] Judge planned via ${plannedSynthesizer.modelId ?? "unassigned"}`,
          usage: { estimatedCostUsd: plannedSynthesizer.estimatedCostUsd },
        };
      }
    } else {
      // pipeline dry-run
      const simPool = cloneAccountsForSimulation(options.accounts);
      const assignedFamilyById = new Map<string, ModelFamily>();
      for (let i = 0; i < spec.workers.length; i += 1) {
        const worker = spec.workers[i];
        if (!worker) continue;
        emitEvent({
          kind: "wave_started",
          message: `[dry-run] Pipeline stage ${i + 1}/${spec.workers.length}: ${worker.id}`,
          data: { dryRun: true, wave: i, workerIds: [worker.id] },
        });
        const excludeFamilies: ModelFamily[] = [];
        if (worker.crossFamilyReviewOf) {
          const targetFam = assignedFamilyById.get(worker.crossFamilyReviewOf);
          if (targetFam) excludeFamilies.push(targetFam);
        }
        let decision = routeWithPreferences({
          accounts: simPool,
          worker,
          goal: spec.goal,
          preset,
          trustTier: effectiveTrustTier,
          requireZeroDataRetention: effectiveRequireZdr,
          excludeFamilies,
          routerOptions: dryRouterOpts,
        });
        if (!decision.selected && excludeFamilies.length > 0) {
          advisories.push(
            `Pipeline stage '${worker.id}' relaxed cross-family exclusion (no alternate family available).`,
          );
          decision = routeWithPreferences({
            accounts: simPool,
            worker,
            goal: spec.goal,
            preset,
            trustTier: effectiveTrustTier,
            requireZeroDataRetention: effectiveRequireZdr,
            routerOptions: dryRouterOpts,
          });
        }
        if (decision.selected) {
          assignedFamilyById.set(worker.id, decision.selected.family);
          applySimulatedPoolDrain(
            simPool,
            decision.selected.accountId,
            weightForWorker(worker),
            startMs,
            decision.selected.modelId,
          );
        }
        const planned = recordPlanned(worker, decision);
        plannedWorkers.push(planned);
        resultsByWorkerId.set(worker.id, {
          workerId: worker.id,
          role: worker.role,
          title: worker.title,
          status: "skipped",
          accountId: planned.accountId,
          accountLabel: planned.accountLabel,
          provider: planned.provider,
          modelId: planned.modelId,
          family: planned.family,
          attempts: 0,
          output: `[dry-run] Planned via ${planned.modelId ?? "unassigned"}`,
          usage: { estimatedCostUsd: planned.estimatedCostUsd },
        });
      }
    }

    runStatus = "completed";
    completedAt = new Date(nowFn()).toISOString();
    runSummary = `[dry-run] Planned ${spec.topology} swarm: ${plannedWorkers.length} worker(s)${plannedSynthesizer ? " + synthesizer" : ""}, families=[${[...familiesSet].join(", ") || "none"}], estCost=$${totalCost.toFixed(4)}, avoidedPayg=$${totalAvoided.toFixed(4)}`;
    emitEvent({
      kind: "swarm_completed",
      message: runSummary,
      data: {
        dryRun: true,
        totalEstimatedCostUsd: totalCost,
        totalEstimatedAvoidedPaygUsd: totalAvoided,
        modelFamilies: [...familiesSet],
      },
    });

    return {
      record: snapshotRecord(),
      dryRun: true,
      dryRunPlan: {
        topology: spec.topology,
        preset,
        ...(spec.debateRounds !== undefined ? { debateRounds: spec.debateRounds } : {}),
        workers: plannedWorkers,
        ...(plannedSynthesizer ? { synthesizer: plannedSynthesizer } : {}),
        totalEstimatedCostUsd: totalCost,
        totalEstimatedAvoidedPaygUsd: totalAvoided,
        modelFamilies: [...familiesSet],
        advisories,
        ...(initialComposedPlan ? { composedPlan: initialComposedPlan } : {}),
      },
      updatedObservations: observations,
    };
  }

  // ---------------------------------------------------------------------------
  // LIVE EXECUTION INFRASTRUCTURE (Cancellation, Leases, Reservations, Ledger)
  // ---------------------------------------------------------------------------
  const adapters = options.adapters as AdapterRegistry;
  const swarmAbort = new AbortController();
  const ownedReservationIds = new Set<string>();
  const ownedLeases = new Map<string, ActiveLeaseHandle>();
  let leaseReleasePromise: Promise<void> = Promise.resolve();
  let observationsChain: Promise<void> = Promise.resolve();
  let observationsPersistFailed = false;
  let hivePersistFailed = false;
  let activeDispatchedCount = 0;
  let slotWaiters: Array<() => void> = [];

  const notifySlotWaiters = (): void => {
    const waiters = slotWaiters;
    slotWaiters = [];
    for (const wake of waiters) wake();
  };

  const waitForSlotRelease = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (swarmAbort.signal.aborted || activeDispatchedCount <= 0) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        swarmAbort.signal.removeEventListener("abort", done);
        const idx = slotWaiters.indexOf(done);
        if (idx >= 0) slotWaiters.splice(idx, 1);
        resolve();
      };
      slotWaiters.push(done);
      swarmAbort.signal.addEventListener("abort", done, { once: true });
    });

  const releaseAllOwnedReservations = (): void => {
    for (const resId of [...ownedReservationIds]) {
      quotaReservations.release(resId);
      ownedReservationIds.delete(resId);
    }
  };

  const releaseLeaseHandle = (handle: ActiveLeaseHandle): Promise<void> => {
    ownedLeases.delete(handle.leaseId);
    if (!coordinationStore) return Promise.resolve();
    const p = coordinationStore
      .releaseLease({
        workspaceId: handle.workspaceId,
        leaseId: handle.leaseId,
        agentId: handle.agentId,
        nowMs: nowFn(),
      })
      .then(() => {})
      .catch(() => {});
    leaseReleasePromise = leaseReleasePromise.then(() => p);
    return p;
  };

  const releaseAllOwnedLeases = async (): Promise<void> => {
    const handles = [...ownedLeases.values()];
    for (const h of handles) {
      // Delegate through releaseLeaseHandle so ownedLeases is cleared once and EVERY
      // in-flight release promise is chained onto leaseReleasePromise and awaited.
      void releaseLeaseHandle(h);
    }
    await leaseReleasePromise;
  };

  const claimWorkerLease = async (
    worker: SwarmWorkerSpec,
    family: ModelFamily,
  ): Promise<ActiveLeaseHandle | null> => {
    if (!coordinationStore || !resolvedWorkspaceId) return null;
    if (swarmAbort.signal.aborted) return null;
    const explicitPaths = options.scopePathsByWorker?.[worker.id];
    const defaultPaths = !worker.readOnly ? options.defaultWriteScopePaths : undefined;
    const rawPaths =
      explicitPaths && explicitPaths.length > 0
        ? explicitPaths
        : defaultPaths && defaultPaths.length > 0
          ? defaultPaths
          : [`swarm/${swarmId}/${sanitizeWorkerId(worker.id, "worker")}`];
    const safePaths = sanitizeRelatedFiles(rawPaths);
    if (safePaths.length === 0) return null;

    const agentId = `swarm:${swarmId}:${sanitizeWorkerId(worker.id, "worker")}`.slice(0, 80);
    try {
      const claim = await coordinationStore.claimLease(
        {
          workspaceId: resolvedWorkspaceId,
          agentId,
          origin: "agent",
          role: worker.role,
          runId: swarmId,
          stageId: worker.id,
          modelFamily: family,
          mode: worker.readOnly ? "shared_read" : "exclusive_write",
          scopePaths: safePaths,
          intent: worker.title,
          trustTier: effectiveTrustTier,
          requireZeroDataRetention: effectiveRequireZdr,
          allowConflict: false,
        },
        nowFn(),
      );
      if (claim.granted && claim.lease) {
        const handle: ActiveLeaseHandle = {
          workspaceId: resolvedWorkspaceId,
          leaseId: claim.lease.leaseId,
          agentId,
        };
        if (swarmAbort.signal.aborted) {
          await releaseLeaseHandle(handle);
          return null;
        }
        ownedLeases.set(handle.leaseId, handle);
        return handle;
      }
      if (!claim.granted && claim.conflicts.length > 0) {
        await coordinationStore
          .emitSignal(
            {
              workspaceId: resolvedWorkspaceId,
              kind: "file_conflict",
              origin: "agent",
              fromAgentId: agentId,
              fromRole: worker.role,
              fromModelFamily: family,
              runId: swarmId,
              stageId: worker.id,
              scopeFiles: safePaths,
              trustTier: effectiveTrustTier,
              requireZeroDataRetention: effectiveRequireZdr,
              summary: `Worker '${worker.id}' encountered scope lease conflict on ${safePaths.join(", ")}.`,
            },
            nowFn(),
          )
          .catch(() => {});
      }
    } catch {
      // Best-effort coordination lease; never crash execution on lock contention.
    }
    return null;
  };

  const onExternalAbort = (): void => {
    if (!swarmAbort.signal.aborted) {
      swarmAbort.abort(options.signal?.reason);
    }
    releaseAllOwnedReservations();
    void releaseAllOwnedLeases();
    notifySlotWaiters();
  };

  let swarmTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  if (spec.timeoutSec && Number.isFinite(spec.timeoutSec) && spec.timeoutSec > 0) {
    const ms = Math.min(Math.floor(spec.timeoutSec * 1000), 2_147_483_647);
    swarmTimeoutTimer = setTimeout(() => {
      if (!swarmAbort.signal.aborted) {
        swarmAbort.abort(new Error(`Swarm timed out after ${spec.timeoutSec}s.`));
      }
      releaseAllOwnedReservations();
      void releaseAllOwnedLeases();
      notifySlotWaiters();
    }, ms);
  }

  if (options.signal?.aborted) {
    onExternalAbort();
  } else {
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  }

  const isCancelled = (): boolean => options.signal?.aborted === true || swarmAbort.signal.aborted;

  const finalizeCancelled = async (reason?: string): Promise<SwarmExecutionResult> => {
    releaseAllOwnedReservations();
    await releaseAllOwnedLeases();
    for (const worker of spec.workers) {
      const existing = resultsByWorkerId.get(worker.id);
      if (!existing || existing.status === "pending" || existing.status === "running") {
        resultsByWorkerId.set(worker.id, {
          ...(existing ?? {
            workerId: worker.id,
            role: worker.role,
            title: worker.title,
            ...(worker.round !== undefined ? { round: worker.round } : {}),
            ...(worker.debaterSlot !== undefined ? { debaterSlot: worker.debaterSlot } : {}),
            attempts: 0,
          }),
          status: "cancelled",
          completedAt: new Date(nowFn()).toISOString(),
          error: existing?.error ?? reason ?? "Swarm cancelled by caller.",
        });
      }
    }
    runStatus = "cancelled";
    completedAt = new Date(nowFn()).toISOString();
    runError = sanitizeEventText(reason ?? "Swarm cancelled by caller.");
    emitEvent({
      kind: "swarm_cancelled",
      message: runError,
    });
    persistRecord();
    return {
      record: snapshotRecord(),
      dryRun: false,
      updatedObservations: observations,
    };
  };

  const recordObservationSerialized = (
    modelId: string,
    taskClass: TaskClass,
    verified: boolean,
    obsNowIso: string,
    obsExtra: { workspaceId?: string; latencyMs?: number; tokensUsed?: number },
  ): Promise<void> => {
    const next = observationsChain.then(async () => {
      observations = recordEmpiricalOutcome(
        observations,
        modelId,
        taskClass,
        verified,
        obsNowIso,
        obsExtra,
      );
      if (options.store && !observationsPersistFailed) {
        const storeRef = options.store;
        try {
          await withVaultLock(storeRef.locksDir, "eval-observations", async () => {
            const merged = recordEmpiricalOutcome(
              storeRef.loadObservations(),
              modelId,
              taskClass,
              verified,
              obsNowIso,
              obsExtra,
            );
            storeRef.saveObservations(merged);
            observations = merged;
          });
        } catch {
          observationsPersistFailed = true;
        }
      }
    });
    observationsChain = next.catch(() => {});
    return next;
  };

  const postWorkerCompletionToHive = async (params: {
    worker: SwarmWorkerSpec;
    account: AccountRecord;
    modelId: string;
    family: ModelFamily;
    output: string;
    atMs: number;
  }): Promise<void> => {
    if (!hiveStore || !resolvedWorkspaceId || hivePersistFailed) return;
    try {
      const kind = params.worker.role === "architect" ? "interface_contract" : "fact";
      const posted = await hiveStore.post(
        {
          workspaceId: resolvedWorkspaceId,
          scope: "blackboard",
          kind,
          title: `Swarm '${swarmId}' worker '${params.worker.id}' (${params.worker.title})`.slice(
            0,
            140,
          ),
          summary: redactPotentialSecrets(params.output).slice(0, 1200),
          tags: ["swarm", spec.topology, params.worker.role, params.worker.id],
          trustTier: effectiveTrustTier,
          requireZeroDataRetention: effectiveRequireZdr,
          verificationStatus: options.verifyWorker ? "verified" : "unverified",
          provenance: {
            origin: "agent",
            runId: swarmId,
            stageId: params.worker.id,
            accountId: params.account.id,
            modelId: params.modelId,
            modelFamily: params.family,
          },
        },
        params.atMs,
      );
      if (coordinationStore) {
        const signalKind =
          params.worker.role === "architect"
            ? "contract_ready"
            : params.worker.role === "reviewer" ||
                params.worker.role === "verifier" ||
                params.worker.role === "qa" ||
                params.worker.role === "synthesizer"
              ? "verification_result"
              : "handoff_ready";
        await coordinationStore.emitSignal(
          {
            workspaceId: resolvedWorkspaceId,
            kind: signalKind,
            origin: "agent",
            fromAgentId: `swarm:${swarmId}:${sanitizeWorkerId(params.worker.id, "worker")}`.slice(
              0,
              80,
            ),
            fromRole: params.worker.role,
            fromModelFamily: params.family,
            runId: swarmId,
            stageId: params.worker.id,
            refRecordId: posted.record.id,
            idempotencyKey: `${swarmId}:${params.worker.id}:completed`,
            trustTier: effectiveTrustTier,
            requireZeroDataRetention: effectiveRequireZdr,
            summary: `Worker '${params.worker.id}' (${params.worker.role}) completed via ${params.modelId}.`,
          },
          params.atMs,
        );
      }
    } catch {
      hivePersistFailed = true;
    }
  };

  // Single-worker execution loop with pool-scoped failover, streaming deltas, reservations & leases.
  const executeSingleWorker = async (params: {
    worker: SwarmWorkerSpec;
    prompt: string;
    systemPrompt?: string;
    initialCandidate?: CandidateEvaluation | null;
    excludeFamilies?: ModelFamily[];
    allowRelaxExcludeFamilies?: boolean;
    isSynthesizer?: boolean;
    usedAccountIdsForSynth?: ReadonlySet<string>;
    failedAccountIdsForSynth?: ReadonlySet<string>;
  }): Promise<SwarmWorkerResult> => {
    const { worker, prompt, systemPrompt } = params;
    const taskClass = taskClassForWorker(worker);
    const weight = weightForWorker(worker);
    const startedAtMs = nowFn();
    const startedAtIso = new Date(startedAtMs).toISOString();

    const excludedAccountIds: string[] = [];
    const excludedAccountPools = new Set<string>();
    const excludedAccountModels = new Set<string>();

    const totalModels = getLiveAccounts().reduce((sum, a) => sum + Math.max(1, a.models.length), 0);
    const maxAttempts =
      options.maxFailoverAttempts !== undefined
        ? Math.max(1, Math.min(12, Math.floor(options.maxFailoverAttempts)))
        : Math.max(2, Math.min(totalModels + 2, 10));
    const maxSlotWaitRetries = Math.max(16, spec.workers.length * 4);

    let attempts = 0;
    let slotWaitRetries = 0;
    let lastError = "No eligible account available.";
    let lastAccount: AccountRecord | undefined;
    let lastModelId: string | undefined;
    let lastFamily: ModelFamily | undefined;
    let initialCandidate = params.initialCandidate ?? null;
    let relaxedCrossFamily = false;

    const updateWorkerState = (partial: Partial<SwarmWorkerResult>) => {
      const base: SwarmWorkerResult = (params.isSynthesizer
        ? synthesisResult
        : resultsByWorkerId.get(worker.id)) ?? {
        workerId: worker.id,
        role: worker.role,
        title: worker.title,
        ...(worker.round !== undefined ? { round: worker.round } : {}),
        ...(worker.debaterSlot !== undefined ? { debaterSlot: worker.debaterSlot } : {}),
        status: "pending",
        attempts: 0,
      };
      const updated: SwarmWorkerResult = { ...base, ...partial };
      if (params.isSynthesizer) {
        synthesisResult = updated;
      } else {
        resultsByWorkerId.set(worker.id, updated);
      }
      return updated;
    };

    if (params.isSynthesizer) {
      updateWorkerState({ status: "running", startedAt: startedAtIso });
      emitEvent({
        kind: "synthesizer_started",
        workerId: worker.id,
        role: worker.role,
        message: `Starting synthesizer stage '${worker.title}'`,
      });
      persistRecord();
    }

    for (let loop = 1; loop <= maxAttempts; loop += 1) {
      if (isCancelled()) {
        return updateWorkerState({
          status: "cancelled",
          attempts,
          completedAt: new Date(nowFn()).toISOString(),
          durationMs: Math.max(0, nowFn() - startedAtMs),
          error: "Cancelled by caller.",
        });
      }

      const tickNow = nowFn();
      const liveAccounts = getLiveAccounts();
      authBroker.reconcileClock(liveAccounts, tickNow);
      const routerOpts = buildRouterOptions(tickNow);

      let selected: CandidateEvaluation | null = null;
      let routingDecision: RoutingDecision | null = null;

      // Use pre-assigned diverse candidate on attempt 1 if still valid & available.
      if (loop === 1 && initialCandidate) {
        const initAcc = liveAccounts.find((a) => a.id === initialCandidate?.accountId);
        const initPoolId =
          initAcc && initialCandidate
            ? (initialCandidate.poolId ?? resolveModelQuotaPool(initAcc, initialCandidate.modelId))
            : undefined;
        const initExhausted = initAcc
          ? computeBurstHeadroomScore(
              initAcc,
              weight,
              tickNow,
              undefined,
              quotaReservations,
              initPoolId,
            ).exhausted
          : true;
        const initEligible =
          Boolean(initAcc) &&
          initAcc !== undefined &&
          isAccountActive(initAcc) &&
          !excludedAccountIds.includes(initAcc.id) &&
          !(initPoolId && excludedAccountPools.has(`${initAcc.id}:${initPoolId}`)) &&
          !excludedAccountModels.has(`${initAcc.id}::${initialCandidate.modelId}`) &&
          initAcc.models.includes(initialCandidate.modelId) &&
          initAcc.unsupportedModels?.includes(initialCandidate.modelId) !== true &&
          !initExhausted &&
          !isAccountUnavailable(initAcc, liveAccounts, tickNow, {
            modelId: initialCandidate.modelId,
            poolId: initPoolId,
            respectPlanLimits: options.respectPlanLimits,
          }) &&
          isAccountPoolAllowedByGuardrails(initAcc, initPoolId, liveAccounts, routerOpts, tickNow);
        const initHasSlot = Boolean(initAcc && initAcc.activeTasks < initAcc.maxConcurrency);
        if (initEligible && initHasSlot) {
          selected = initialCandidate;
          initialCandidate = null;
        } else if (
          initEligible &&
          !initHasSlot &&
          activeDispatchedCount > 0 &&
          !isCancelled() &&
          slotWaitRetries < maxSlotWaitRetries
        ) {
          // Preserve pre-planned cross-family assignment across temporary maxConcurrency contention.
          slotWaitRetries += 1;
          await waitForSlotRelease();
          loop -= 1;
          continue;
        } else {
          initialCandidate = null;
        }
      }

      if (!selected) {
        const activeExcludeFamilies = relaxedCrossFamily ? undefined : params.excludeFamilies;
        if (params.isSynthesizer) {
          routingDecision = routeSynthesizerCandidate({
            accounts: liveAccounts,
            synthWorker: worker,
            goal: spec.goal,
            trustTier: effectiveTrustTier,
            requireZeroDataRetention: effectiveRequireZdr,
            usedAccountIds: params.usedAccountIdsForSynth ?? new Set(),
            failedAccountIds: params.failedAccountIdsForSynth ?? new Set(),
            excludedAccountPools,
            excludedAccountIds,
            routerOptions: routerOpts,
          });
        } else {
          routingDecision = routeWithPreferences({
            accounts: liveAccounts,
            worker,
            goal: spec.goal,
            preset,
            trustTier: effectiveTrustTier,
            requireZeroDataRetention: effectiveRequireZdr,
            excludeFamilies: activeExcludeFamilies,
            excludeAccountIds: excludedAccountIds,
            excludedAccountPools,
            excludedAccountModels,
            routerOptions: routerOpts,
          });
        }
        selected = routingDecision.selected;

        // If cross-family review had zero alternate-family candidates available, relax as last resort.
        if (
          !selected &&
          !relaxedCrossFamily &&
          params.allowRelaxExcludeFamilies !== false &&
          params.excludeFamilies &&
          params.excludeFamilies.length > 0
        ) {
          relaxedCrossFamily = true;
          routingDecision = routeWithPreferences({
            accounts: liveAccounts,
            worker,
            goal: spec.goal,
            preset,
            trustTier: effectiveTrustTier,
            requireZeroDataRetention: effectiveRequireZdr,
            excludeAccountIds: excludedAccountIds,
            excludedAccountPools,
            excludedAccountModels,
            routerOptions: routerOpts,
          });
          selected = routingDecision.selected;
        }
      }

      const account = selected ? liveAccounts.find((a) => a.id === selected?.accountId) : undefined;

      if (!selected || !account || !isAccountActive(account)) {
        const tempContention =
          activeDispatchedCount > 0 &&
          !isCancelled() &&
          slotWaitRetries < maxSlotWaitRetries &&
          (routingDecision?.disqualified.some(
            (d) =>
              d.reasonCode === "concurrency_full" ||
              (d.reasonCode === "burst_exhausted" &&
                quotaReservations.activeCount(d.accountId, tickNow) > 0),
          ) ??
            false);
        if (tempContention) {
          slotWaitRetries += 1;
          await waitForSlotRelease();
          loop -= 1;
          continue;
        }
        lastError = routingDecision?.explanation ?? "No eligible account available for worker.";
        break;
      }

      const poolId = selected.poolId ?? resolveModelQuotaPool(account, selected.modelId);
      const family = lookupModelSpec(selected.modelId, customModels.models).family;
      lastAccount = account;
      lastModelId = selected.modelId;
      lastFamily = family;

      emitEvent({
        kind: "worker_routed",
        workerId: worker.id,
        role: worker.role,
        accountId: account.id,
        modelId: selected.modelId,
        message: `Routed ${worker.id} to ${account.label} (${selected.modelId}${poolId ? `, pool=${poolId}` : ""})`,
        data: {
          provider: account.provider,
          family,
          ...(poolId ? { poolId } : {}),
          ...(worker.round !== undefined ? { round: worker.round } : {}),
          ...(worker.debaterSlot !== undefined ? { debaterSlot: worker.debaterSlot } : {}),
          attempt: attempts + 1,
          ...(relaxedCrossFamily ? { relaxedCrossFamily: true } : {}),
        },
      });

      // Reserve concurrency slot & pool-scoped quota reservation BEFORE pacing/dispatch.
      account.activeTasks += 1;
      activeDispatchedCount += 1;
      let reservationId: string | null = null;
      let leaseHandle: ActiveLeaseHandle | null = null;
      let result: AdapterExecutionResult | null = null;
      let skippedAfterWake = false;
      let pacingAborted = false;
      let workerTimedOut = false;
      let dispatchStartedMs = 0;

      const attemptAbort = new AbortController();
      const onSwarmAbort = () => attemptAbort.abort(swarmAbort.signal.reason);
      if (swarmAbort.signal.aborted) {
        attemptAbort.abort(swarmAbort.signal.reason);
      } else {
        swarmAbort.signal.addEventListener("abort", onSwarmAbort, { once: true });
      }
      let workerTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
      if (worker.timeoutSec && Number.isFinite(worker.timeoutSec) && worker.timeoutSec > 0) {
        const timeoutMs = Math.min(Math.floor(worker.timeoutSec * 1000), 2_147_483_647);
        workerTimeoutTimer = setTimeout(() => {
          workerTimedOut = true;
          attemptAbort.abort(
            new Error(`Worker '${worker.id}' timed out after ${worker.timeoutSec}s.`),
          );
        }, timeoutMs);
      }

      try {
        if (account.quota.windows.length > 0) {
          const handle = quotaReservations.reserveForTaskWeight(
            account.id,
            weight,
            DEFAULT_RESERVATION_TTL_MS,
            tickNow,
            poolId,
          );
          reservationId = handle.id;
          ownedReservationIds.add(handle.id);
        }

        try {
          await pacer.waitForSlot(account, attemptAbort.signal);
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          if (isCancelled()) {
            pacingAborted = true;
          } else {
            skippedAfterWake = true;
            if (workerTimedOut) {
              if (!poolId) excludedAccountIds.push(account.id);
              else excludedAccountPools.add(`${account.id}:${poolId}`);
            }
          }
        }

        if (!pacingAborted && !skippedAfterWake && !isCancelled()) {
          const wakeNow = nowFn();
          if (
            !isAccountActive(account) ||
            isAccountUnavailable(account, getLiveAccounts(), wakeNow, {
              modelId: selected.modelId,
              poolId,
              respectPlanLimits: options.respectPlanLimits,
            })
          ) {
            skippedAfterWake = true;
            if (!isAccountActive(account) || !poolId) {
              excludedAccountIds.push(account.id);
            } else {
              excludedAccountPools.add(`${account.id}:${poolId}`);
            }
            lastError = `Account '${account.id}' became unavailable while waiting for pacing slot.`;
          } else {
            leaseHandle = await claimWorkerLease(worker, family);
            if (isCancelled()) {
              pacingAborted = true;
            } else {
              attempts += 1;
              dispatchStartedMs = wakeNow;
              updateWorkerState({
                status: "running",
                accountId: account.id,
                accountLabel: account.label,
                provider: account.provider,
                modelId: selected.modelId,
                family,
                startedAt: startedAtIso,
                attempts,
              });
              emitEvent({
                kind: "worker_started",
                workerId: worker.id,
                role: worker.role,
                accountId: account.id,
                modelId: selected.modelId,
                message: `Started ${worker.id} (${worker.role}) on ${account.label} (${selected.modelId})`,
                data: {
                  attempt: attempts,
                  ...(poolId ? { poolId } : {}),
                  ...(worker.round !== undefined ? { round: worker.round } : {}),
                  ...(worker.debaterSlot !== undefined ? { debaterSlot: worker.debaterSlot } : {}),
                },
              });
              persistRecord();

              const messages: CompletionMessage[] = [];
              if (systemPrompt) {
                messages.push({ role: "system", content: systemPrompt });
              }
              messages.push({ role: "user", content: prompt });

              let chunkIndex = 0;
              try {
                result = await adapters.completeStream(
                  account,
                  {
                    model: selected.modelId,
                    messages,
                  },
                  {
                    onDelta: (delta) => {
                      if (attemptAbort.signal.aborted || !delta) return;
                      const safeDelta = redactPotentialSecrets(delta);
                      emitEvent({
                        kind: "worker_output",
                        workerId: worker.id,
                        role: worker.role,
                        accountId: account.id,
                        modelId: selected.modelId,
                        message: safeDelta.slice(0, MAX_DELTA_PREVIEW_CHARS),
                        data: {
                          delta: safeDelta,
                          chunkIndex,
                          ...(params.isSynthesizer ? { isSynthesizer: true } : {}),
                        },
                      });
                      chunkIndex += 1;
                    },
                  },
                  attemptAbort.signal,
                );
              } catch (err) {
                result = {
                  ok: false,
                  error: {
                    accountId: account.id,
                    provider: account.provider,
                    modelId: selected.modelId,
                    aborted: isCancelled() || (attemptAbort.signal.aborted && !workerTimedOut),
                    ...(workerTimedOut ? { httpStatus: 504 } : {}),
                    message: workerTimedOut
                      ? `Worker '${worker.id}' timed out after ${worker.timeoutSec}s.`
                      : err instanceof Error
                        ? err.message
                        : String(err),
                  },
                };
              }
            }
          }
        }
      } finally {
        if (workerTimeoutTimer !== null) clearTimeout(workerTimeoutTimer);
        swarmAbort.signal.removeEventListener("abort", onSwarmAbort);
        if (leaseHandle) {
          await releaseLeaseHandle(leaseHandle);
        }
        if (reservationId) {
          quotaReservations.release(reservationId);
          ownedReservationIds.delete(reservationId);
        }
        account.activeTasks = Math.max(0, account.activeTasks - 1);
        activeDispatchedCount = Math.max(0, activeDispatchedCount - 1);
        notifySlotWaiters();
      }

      if (pacingAborted || isCancelled()) {
        return updateWorkerState({
          status: "cancelled",
          attempts,
          completedAt: new Date(nowFn()).toISOString(),
          durationMs: Math.max(0, nowFn() - startedAtMs),
          error: "Cancelled by caller.",
        });
      }

      if (skippedAfterWake || !result) {
        continue;
      }

      const completedNow = nowFn();

      if (result.ok) {
        if (isAccountActive(account)) {
          authBroker.recordSuccess(account, completedNow);
          if (result.response.updatedQuota) {
            account.quota = mergeQuotaSnapshot(account.quota, result.response.updatedQuota);
            trajectoryTracker.recordSnapshot(
              account.id,
              result.response.updatedQuota,
              completedNow,
            );
          }
        }

        if (options.store) {
          try {
            options.store.appendLedgerEntry(
              buildSpilloverLedgerEntry({
                account,
                modelId: selected.modelId,
                taskClass,
                promptTokens: result.response.usage.promptTokens,
                completionTokens: result.response.usage.completionTokens,
                nowMs: completedNow,
              }),
            );
          } catch {
            // Ledger write failures never fail a completed worker turn.
          }
        }

        const verified = options.verifyWorker
          ? await options.verifyWorker(worker, result.response.content)
          : true;
        const durationMs = Math.max(0, completedNow - startedAtMs);
        const obsExtra = {
          ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
          latencyMs: Math.max(1, completedNow - dispatchStartedMs),
          tokensUsed: result.response.usage.totalTokens,
        };
        await recordObservationSerialized(
          selected.modelId,
          taskClass,
          verified,
          new Date(completedNow).toISOString(),
          obsExtra,
        );

        const modelSpec = lookupModelSpec(selected.modelId, customModels.models);
        const estimatedCostUsd =
          account.billingKind === "api_payg"
            ? round4(
                (result.response.usage.totalTokens / 1_000_000) * modelSpec.paygBlendedCostPer1M,
              )
            : 0;
        const usage = {
          inputTokens: result.response.usage.promptTokens,
          outputTokens: result.response.usage.completionTokens,
          totalTokens: result.response.usage.totalTokens,
          estimatedCostUsd,
        };

        if (!verified) {
          lastError = `Worker '${worker.id}' output failed verification check.`;
          const failed = updateWorkerState({
            status: "failed",
            accountId: account.id,
            accountLabel: account.label,
            provider: account.provider,
            modelId: selected.modelId,
            family,
            completedAt: new Date(completedNow).toISOString(),
            durationMs,
            attempts,
            output: result.response.content,
            error: lastError,
            usage,
          });
          emitEvent({
            kind: "worker_failed",
            workerId: worker.id,
            role: worker.role,
            accountId: account.id,
            modelId: selected.modelId,
            message: lastError,
            data: { attempts, verificationFailed: true },
          });
          persistRecord();
          return failed;
        }

        const completed = updateWorkerState({
          status: "completed",
          accountId: account.id,
          accountLabel: account.label,
          provider: account.provider,
          modelId: selected.modelId,
          family,
          completedAt: new Date(completedNow).toISOString(),
          durationMs,
          attempts,
          output: result.response.content,
          error: undefined,
          usage,
        });

        await postWorkerCompletionToHive({
          worker,
          account,
          modelId: selected.modelId,
          family,
          output: result.response.content,
          atMs: completedNow,
        });

        emitEvent({
          kind: params.isSynthesizer ? "synthesizer_completed" : "worker_completed",
          workerId: worker.id,
          role: worker.role,
          accountId: account.id,
          modelId: selected.modelId,
          message: `${params.isSynthesizer ? "Synthesizer" : "Worker"} '${worker.id}' completed via ${account.label} (${selected.modelId})`,
          data: {
            provider: account.provider,
            family,
            ...(poolId ? { poolId } : {}),
            ...(worker.round !== undefined ? { round: worker.round } : {}),
            ...(worker.debaterSlot !== undefined ? { debaterSlot: worker.debaterSlot } : {}),
            attempts,
            durationMs,
            totalTokens: usage.totalTokens,
          },
        });
        persistRecord();
        return completed;
      }

      // Error path
      if (result.error.aborted && isCancelled()) {
        return updateWorkerState({
          status: "cancelled",
          attempts,
          completedAt: new Date(completedNow).toISOString(),
          durationMs: Math.max(0, completedNow - startedAtMs),
          error: "Cancelled by caller.",
        });
      }

      const effectiveError = workerTimedOut
        ? {
            ...result.error,
            aborted: false,
            httpStatus: 504,
            message: `Worker '${worker.id}' timed out after ${worker.timeoutSec}s.`,
          }
        : result.error;

      const stillActive = isAccountActive(account);
      const { failover, failedPoolId, poolScopedOnly } = stillActive
        ? recordFailoverWithDualPoolAwareness({
            authBroker,
            account,
            error: effectiveError,
            modelId: selected.modelId,
            weight,
            nowMs: completedNow,
            trajectoryTracker,
          })
        : {
            failover: {
              errorClass: "unknown" as const,
              action: "failover_account" as const,
              nextAccountState: account.health,
              summary: `Account '${account.id}' was removed during execution.`,
            },
            failedPoolId: poolId,
            poolScopedOnly: false,
          };
      lastError = sanitizeEventText(failover.summary);

      if (failover.action === "compact_or_fail_fast") {
        break;
      }

      if (failover.action === "reroute_capable_model") {
        excludedAccountModels.add(`${account.id}::${selected.modelId}`);
      } else if (poolScopedOnly && failedPoolId) {
        excludedAccountPools.add(`${account.id}:${failedPoolId}`);
      } else if (
        failedPoolId &&
        failover.errorClass !== "auth_expired" &&
        account.health !== "circuit_open" &&
        account.health !== "disabled"
      ) {
        excludedAccountPools.add(`${account.id}:${failedPoolId}`);
      } else {
        excludedAccountIds.push(account.id);
      }

      if (loop < maxAttempts) {
        emitEvent({
          kind: "worker_failover",
          workerId: worker.id,
          role: worker.role,
          accountId: account.id,
          modelId: selected.modelId,
          message: `Failover for ${worker.id} from ${account.label} (${selected.modelId}${failedPoolId ? `, pool=${failedPoolId}` : ""}): ${failover.summary}`,
          data: {
            fromAccountId: account.id,
            fromModelId: selected.modelId,
            ...(failedPoolId ? { fromPoolId: failedPoolId } : {}),
            poolScopedOnly,
            errorClass: failover.errorClass,
            action: failover.action,
            attempt: attempts,
          },
        });
        persistRecord();
      }
    }

    const failedNow = nowFn();
    const failedResult = updateWorkerState({
      status: "failed",
      accountId: lastAccount?.id,
      accountLabel: lastAccount?.label,
      provider: lastAccount?.provider,
      modelId: lastModelId,
      family: lastFamily,
      completedAt: new Date(failedNow).toISOString(),
      durationMs: Math.max(0, failedNow - startedAtMs),
      attempts,
      error: sanitizeEventText(lastError),
    });
    emitEvent({
      kind: "worker_failed",
      workerId: worker.id,
      role: worker.role,
      accountId: lastAccount?.id,
      modelId: lastModelId,
      message: `Worker '${worker.id}' failed after ${attempts} attempt(s): ${lastError}`,
      data: { attempts },
    });
    persistRecord();
    return failedResult;
  };

  // ---------------------------------------------------------------------------
  // EXECUTE TOPOLOGY
  // ---------------------------------------------------------------------------
  try {
    if (isCancelled()) {
      return await finalizeCancelled("Swarm cancelled before start.");
    }

    trajectoryTracker.recordPool(getLiveAccounts(), nowFn());
    runStatus = "running";
    emitEvent({
      kind: "swarm_started",
      message: `Started ${spec.topology} swarm '${swarmId}' (${spec.workers.length} workers, maxParallel=${maxParallel}, preset=${preset})`,
      data: {
        topology: spec.topology,
        workerCount: spec.workers.length,
        maxParallel,
        preset,
      },
    });
    persistRecord();

    // =========================================================================
    // TOPOLOGY 1: DAG (`composeGoal` + `executeComposedPlan` + Hive + Replan)
    // =========================================================================
    if (spec.topology === "dag") {
      const planToRun =
        initialComposedPlan ??
        composeGoal(spec.goal, getLiveAccounts(), {
          packId: options.packId,
          preset,
          trustTier: effectiveTrustTier,
          requireZeroDataRetention: effectiveRequireZdr,
          ...buildRouterOptions(nowFn()),
        });

      const workerById = new Map(spec.workers.map((w) => [w.id, w]));
      const activeStageLeases = new Map<string, ActiveLeaseHandle>();

      const handleDagStageEvent = (ev: DagStageLifecycleEvent): void => {
        if (ev.kind === "wave_started") {
          emitEvent({
            kind: "wave_started",
            message: `DAG wave ${ev.wave} started (${ev.nodeIds.length} stage(s))`,
            data: { wave: ev.wave, workerIds: ev.nodeIds, topology: "dag" },
          });
          persistRecord();
          return;
        }
        const w = workerById.get(ev.node.id);
        const role = w?.role ?? inferRoleFromTaskClass(ev.node.taskClass);
        const existing = resultsByWorkerId.get(ev.node.id) ?? {
          workerId: ev.node.id,
          role,
          title: ev.node.title,
          status: "pending" as const,
          attempts: 0,
        };

        if (ev.kind === "stage_routed") {
          emitEvent({
            kind: "worker_routed",
            workerId: ev.node.id,
            role,
            accountId: ev.account.id,
            modelId: ev.modelId,
            message: `Routed DAG stage '${ev.node.id}' -> ${ev.account.label} (${ev.modelId}${ev.poolId ? `, pool=${ev.poolId}` : ""})`,
            data: {
              family: ev.family,
              ...(ev.poolId ? { poolId: ev.poolId } : {}),
              attempt: ev.attempt,
            },
          });
        } else if (ev.kind === "stage_started") {
          resultsByWorkerId.set(ev.node.id, {
            ...existing,
            status: "running",
            accountId: ev.account.id,
            accountLabel: ev.account.label,
            provider: ev.account.provider,
            modelId: ev.modelId,
            family: ev.family,
            startedAt: existing.startedAt ?? new Date(nowFn()).toISOString(),
            attempts: ev.attempt,
          });
          emitEvent({
            kind: "worker_started",
            workerId: ev.node.id,
            role,
            accountId: ev.account.id,
            modelId: ev.modelId,
            message: `Started DAG stage '${ev.node.id}' on ${ev.account.label} (${ev.modelId})`,
            data: { attempt: ev.attempt, ...(ev.poolId ? { poolId: ev.poolId } : {}) },
          });
          persistRecord();
        } else if (ev.kind === "stage_delta") {
          const safeDelta = redactPotentialSecrets(ev.delta);
          emitEvent({
            kind: "worker_output",
            workerId: ev.node.id,
            role,
            accountId: ev.account.id,
            modelId: ev.modelId,
            message: safeDelta.slice(0, MAX_DELTA_PREVIEW_CHARS),
            data: { delta: safeDelta, chunkIndex: ev.chunkIndex },
          });
        } else if (ev.kind === "stage_failover") {
          emitEvent({
            kind: "worker_failover",
            workerId: ev.node.id,
            role,
            accountId: ev.account.id,
            modelId: ev.modelId,
            message: `Failover on DAG stage '${ev.node.id}': ${ev.reason}`,
            data: {
              fromAccountId: ev.account.id,
              fromModelId: ev.modelId,
              ...(ev.poolId ? { fromPoolId: ev.poolId } : {}),
              errorClass: ev.errorClass,
              attempt: ev.attempt,
            },
          });
          persistRecord();
        } else if (ev.kind === "stage_completed") {
          const modelSpec = lookupModelSpec(ev.modelId, customModels.models);
          const estimatedCostUsd =
            ev.account.billingKind === "api_payg"
              ? round4((ev.usage.totalTokens / 1_000_000) * modelSpec.paygBlendedCostPer1M)
              : 0;
          resultsByWorkerId.set(ev.node.id, {
            ...existing,
            status: "completed",
            accountId: ev.account.id,
            accountLabel: ev.account.label,
            provider: ev.account.provider,
            modelId: ev.modelId,
            family: ev.family,
            completedAt: new Date(nowFn()).toISOString(),
            durationMs: ev.durationMs,
            attempts: ev.attempts,
            output: ev.output,
            error: undefined,
            usage: {
              inputTokens: ev.usage.promptTokens,
              outputTokens: ev.usage.completionTokens,
              totalTokens: ev.usage.totalTokens,
              estimatedCostUsd,
            },
          });
          emitEvent({
            kind: "worker_completed",
            workerId: ev.node.id,
            role,
            accountId: ev.account.id,
            modelId: ev.modelId,
            message: `Completed DAG stage '${ev.node.id}' via ${ev.account.label} (${ev.modelId})`,
            data: {
              family: ev.family,
              ...(ev.poolId ? { poolId: ev.poolId } : {}),
              attempts: ev.attempts,
              durationMs: ev.durationMs,
              totalTokens: ev.usage.totalTokens,
            },
          });
          persistRecord();
        } else if (ev.kind === "stage_failed") {
          resultsByWorkerId.set(ev.node.id, {
            ...existing,
            status: ev.aborted || isCancelled() ? "cancelled" : "failed",
            accountId: ev.accountId ?? existing.accountId,
            modelId: ev.modelId ?? existing.modelId,
            completedAt: new Date(nowFn()).toISOString(),
            attempts: ev.attempts,
            error: sanitizeEventText(ev.error),
          });
          if (!ev.aborted && !isCancelled()) {
            emitEvent({
              kind: "worker_failed",
              workerId: ev.node.id,
              role,
              accountId: ev.accountId,
              modelId: ev.modelId,
              message: `DAG stage '${ev.node.id}' failed: ${ev.error}`,
              data: { attempts: ev.attempts },
            });
            persistRecord();
          }
        }
      };

      const getDagGuardrailAccounts = (): AccountRecord[] => {
        const live = getLiveAccounts();
        const tick = nowFn();
        const rOpts = buildRouterOptions(tick);
        const cfg = rOpts.guardrails;
        if (!cfg || !cfg.enabled) return live;
        const trafficClass: TrafficClass = rOpts.trafficClass ?? "swarm";
        const evaluation = evaluateGuardrails({
          accounts: live,
          config: cfg,
          trafficClass,
          currentSpend: rOpts.currentSpend,
          nowMs: tick,
          quotaReservations,
        });
        const hardBlockingPolicy =
          evaluation.hardBudgetExceeded &&
          (evaluation.policy === "downgrade_local" || evaluation.policy === "block_non_free")
            ? evaluation.policy
            : null;
        return live.filter((acc) => {
          if (hardBlockingPolicy && acc.billingKind !== "local_free") {
            return false;
          }
          if (hardBlockingPolicy === "block_non_free") {
            return spec.workers.some((w) => {
              const d = routeTask(
                [acc],
                {
                  promptSummary: `${w.title}: ${spec.goal}`,
                  taskClass: taskClassForWorker(w),
                  weight: weightForWorker(w),
                  preset,
                  trustTier: effectiveTrustTier,
                  requireZeroDataRetention: effectiveRequireZdr,
                  trafficClass,
                },
                rOpts,
              );
              return d.selected !== null;
            });
          }
          if (trafficClass !== "interactive" && acc.billingKind !== "local_free") {
            if (!hasPoolScopedQuota(acc)) {
              return isAccountPoolAllowedByGuardrails(acc, undefined, live, rOpts, tick);
            }
            const unsup = new Set(acc.unsupportedModels ?? []);
            const liveModels = acc.models.filter((m) => !unsup.has(m));
            if (liveModels.length > 0) {
              return liveModels.some((m) =>
                isAccountPoolAllowedByGuardrails(
                  acc,
                  resolveModelQuotaPool(acc, m),
                  live,
                  rOpts,
                  tick,
                ),
              );
            }
          }
          return true;
        });
      };

      const dagReport = await executeComposedPlan(planToRun, {
        runId: `dag-${swarmId}`,
        workspaceId: resolvedWorkspaceId,
        cwd: workspaceDir,
        hiveStore,
        coordinationStore,
        trajectoryTracker,
        quotaReservations,
        maxParallelStages: maxParallel,
        store: options.store,
        accounts: getDagGuardrailAccounts(),
        getAccounts: getDagGuardrailAccounts,
        isAccountActive,
        adapters,
        authBroker,
        pacer,
        observations,
        approvedDigests: options.approvedDigests,
        consolidateOnComplete: options.consolidateOnComplete,
        respectPlanLimits: options.respectPlanLimits,
        ...(options.allowedModels ? { allowedModels: options.allowedModels } : {}),
        nowMs: nowFn,
        signal: swarmAbort.signal,
        verifyStage: options.verifyWorker
          ? async (node, output) => {
              const w = workerById.get(node.id);
              return w ? (await options.verifyWorker?.(w, output)) !== false : true;
            }
          : undefined,
        onStageEvent: handleDagStageEvent,
        onBeforeStageDispatch: async (ctx) => {
          const w = workerById.get(ctx.node.id);
          if (!w) return;
          const handle = await claimWorkerLease(w, ctx.family);
          if (handle) {
            activeStageLeases.set(ctx.node.id, handle);
          }
        },
        onAfterStageDispatch: async (ctx) => {
          const handle = activeStageLeases.get(ctx.node.id);
          if (handle) {
            activeStageLeases.delete(ctx.node.id);
            await releaseLeaseHandle(handle);
          }
        },
      });

      observations = dagReport.updatedObservations;

      if (isCancelled()) {
        const res = await finalizeCancelled("DAG swarm cancelled by caller.");
        return { ...res, dagReport };
      }

      // Sync any unexecuted/unassigned outcomes from dagReport cleanly.
      for (const outcome of dagReport.outcomes) {
        const prev = resultsByWorkerId.get(outcome.nodeId);
        if (!prev || prev.status === "pending" || prev.status === "running") {
          const w = workerById.get(outcome.nodeId);
          const acc = outcome.accountId
            ? getLiveAccounts().find((a) => a.id === outcome.accountId)
            : undefined;
          const fam = outcome.modelId
            ? lookupModelSpec(outcome.modelId, customModels.models).family
            : undefined;
          resultsByWorkerId.set(outcome.nodeId, {
            workerId: outcome.nodeId,
            role: w?.role ?? "implementer",
            title: w?.title ?? outcome.nodeId,
            status:
              outcome.status === "completed"
                ? "completed"
                : outcome.status === "awaiting_approval"
                  ? "skipped"
                  : "failed",
            accountId: outcome.accountId,
            accountLabel: acc?.label,
            provider: acc?.provider,
            modelId: outcome.modelId,
            family: fam,
            attempts: outcome.attempts,
            output: outcome.output,
            error: outcome.error ? sanitizeEventText(outcome.error) : undefined,
          });
        }
      }

      for (const worker of spec.workers) {
        const r = resultsByWorkerId.get(worker.id);
        if (r && r.status === "pending") {
          resultsByWorkerId.set(worker.id, { ...r, status: "skipped" });
        }
      }

      if (dagReport.status === "completed") {
        runStatus = "completed";
        completedAt = new Date(nowFn()).toISOString();
        const completedResults = [...resultsByWorkerId.values()].filter(
          (r) => r.status === "completed",
        );
        const lastCompleted = completedResults[completedResults.length - 1];
        runSummary =
          lastCompleted?.output ??
          `DAG swarm '${swarmId}' completed ${completedResults.length}/${spec.workers.length} stages.`;
        emitEvent({
          kind: "swarm_completed",
          message: `DAG swarm '${swarmId}' completed (${completedResults.length}/${spec.workers.length} stages)`,
          data: { completedCount: completedResults.length, totalWorkers: spec.workers.length },
        });
        persistRecord();
        return {
          record: snapshotRecord(),
          dryRun: false,
          dagReport,
          updatedObservations: observations,
        };
      }

      runStatus = "failed";
      completedAt = new Date(nowFn()).toISOString();
      const firstFailed = dagReport.outcomes.find(
        (o) =>
          o.status === "failed" || o.status === "unassigned" || o.status === "awaiting_approval",
      );
      runError = sanitizeEventText(
        firstFailed?.error ??
          (dagReport.status === "paused_for_approval"
            ? `DAG paused awaiting human approval at stage '${firstFailed?.nodeId ?? "unknown"}'.`
            : "DAG swarm failed."),
      );
      emitEvent({
        kind: "swarm_failed",
        message: runError,
        data: { dagStatus: dagReport.status },
      });
      persistRecord();
      return {
        record: snapshotRecord(),
        dryRun: false,
        dagReport,
        ...(dagReport.handoffCapsule ? { handoffCapsule: dagReport.handoffCapsule } : {}),
        updatedObservations: observations,
      };
    }

    // =========================================================================
    // TOPOLOGY 2: FANOUT (Parallel Multi-Family + Synthesizer/Judge Stage)
    // =========================================================================
    if (spec.topology === "fanout") {
      const { assignments } = planFanoutWaveAssignments({
        workers: spec.workers,
        goal: spec.goal,
        preset,
        trustTier: effectiveTrustTier,
        requireZeroDataRetention: effectiveRequireZdr,
        crossFamily: options.crossFamily !== false,
        accounts: getLiveAccounts(),
        routerOptions: buildRouterOptions(nowFn()),
      });

      emitEvent({
        kind: "wave_started",
        message: `Fanout wave started (${spec.workers.length} workers, maxParallel=${maxParallel})`,
        data: {
          wave: 0,
          workerIds: spec.workers.map((w) => w.id),
          topology: "fanout",
          crossFamily: options.crossFamily !== false,
        },
      });
      persistRecord();

      let cursor = 0;
      let firstLaneError: unknown = null;
      const concurrency = Math.min(maxParallel, spec.workers.length);
      const plannedFamiliesByIdx = spec.workers.map(
        (w) => assignments.get(w.id)?.decision.selected?.family,
      );
      const runFanoutLane = async (): Promise<void> => {
        try {
          while (!isCancelled() && firstLaneError === null) {
            const idx = cursor;
            if (idx >= spec.workers.length) break;
            cursor += 1;
            const worker = spec.workers[idx];
            if (!worker) break;
            const initialCandidate = assignments.get(worker.id)?.decision.selected ?? null;
            const excludeFamiliesForWorker: ModelFamily[] = [];
            if (options.crossFamily !== false && initialCandidate) {
              for (let j = 0; j < idx; j += 1) {
                const priorFam = plannedFamiliesByIdx[j];
                if (
                  priorFam &&
                  priorFam !== initialCandidate.family &&
                  !excludeFamiliesForWorker.includes(priorFam)
                ) {
                  excludeFamiliesForWorker.push(priorFam);
                }
              }
            }
            await executeSingleWorker({
              worker,
              prompt: worker.prompt,
              initialCandidate,
              ...(excludeFamiliesForWorker.length > 0
                ? { excludeFamilies: excludeFamiliesForWorker, allowRelaxExcludeFamilies: true }
                : {}),
            });
          }
        } catch (err) {
          if (firstLaneError === null) {
            firstLaneError = err;
          }
          if (!swarmAbort.signal.aborted) {
            swarmAbort.abort(err);
          }
        }
      };

      await Promise.allSettled(Array.from({ length: concurrency }, () => runFanoutLane()));

      if (firstLaneError !== null) {
        runStatus = "failed";
        completedAt = new Date(nowFn()).toISOString();
        runError = sanitizeEventText(
          firstLaneError instanceof Error ? firstLaneError.message : String(firstLaneError),
        );
        emitEvent({
          kind: "swarm_failed",
          message: `Fanout swarm '${swarmId}' failed unexpectedly: ${runError}`,
        });
        persistRecord();
        throw firstLaneError;
      }

      if (isCancelled()) {
        return await finalizeCancelled("Fanout swarm cancelled by caller.");
      }

      const workerResults = spec.workers
        .map((w) => resultsByWorkerId.get(w.id))
        .filter((r): r is SwarmWorkerResult => Boolean(r));
      const completedWorkers = workerResults.filter((r) => r.status === "completed");

      if (completedWorkers.length === 0) {
        runStatus = "failed";
        completedAt = new Date(nowFn()).toISOString();
        runError = sanitizeEventText(
          workerResults.find((r) => r.error)?.error ?? "All fanout workers failed.",
        );
        emitEvent({
          kind: "swarm_failed",
          message: `Fanout swarm '${swarmId}' failed: all ${workerResults.length} worker(s) failed.`,
        });
        persistRecord();
        return {
          record: snapshotRecord(),
          dryRun: false,
          updatedObservations: observations,
        };
      }

      // Synthesizer / Judge Stage
      if (options.runSynthesizer !== false) {
        const synthWorker = buildSynthesizerWorkerSpec(spec, options);
        const synthPrompt = buildSynthesizerPrompt(spec.goal, synthWorker.prompt, workerResults);
        const usedAccountIds = new Set(
          completedWorkers.map((r) => r.accountId).filter((id): id is string => Boolean(id)),
        );
        const failedAccountIds = new Set(
          workerResults
            .filter((r) => r.status === "failed")
            .map((r) => r.accountId)
            .filter((id): id is string => Boolean(id)),
        );

        const synthRes = await executeSingleWorker({
          worker: synthWorker,
          prompt: synthPrompt,
          isSynthesizer: true,
          usedAccountIdsForSynth: usedAccountIds,
          failedAccountIdsForSynth: failedAccountIds,
        });

        if (isCancelled()) {
          return await finalizeCancelled("Fanout swarm cancelled during synthesis.");
        }

        if (synthRes.status !== "completed") {
          runStatus = "failed";
          completedAt = new Date(nowFn()).toISOString();
          runError = sanitizeEventText(synthRes.error ?? "Fanout synthesizer stage failed.");
          emitEvent({
            kind: "swarm_failed",
            message: `Fanout swarm '${swarmId}' failed in synthesizer stage: ${runError}`,
          });
          persistRecord();
          return {
            record: snapshotRecord(),
            dryRun: false,
            updatedObservations: observations,
          };
        }

        runSummary = synthRes.output;
      } else {
        runSummary = completedWorkers
          .map((r) => `[${r.workerId} / ${r.modelId ?? "unknown"}]: ${r.output ?? ""}`)
          .join("\n\n");
      }

      runStatus = "completed";
      completedAt = new Date(nowFn()).toISOString();
      const distinctFamilies = [
        ...new Set(
          completedWorkers.map((r) => r.family).filter((f): f is ModelFamily => Boolean(f)),
        ),
      ];
      emitEvent({
        kind: "swarm_completed",
        message: `Fanout swarm '${swarmId}' completed (${completedWorkers.length}/${workerResults.length} workers across ${distinctFamilies.length} family/families${synthesisResult ? ` + judge ${synthesisResult.modelId ?? ""}` : ""})`,
        data: {
          completedWorkers: completedWorkers.length,
          totalWorkers: workerResults.length,
          families: distinctFamilies,
          synthesizerModelId: synthesisResult?.modelId,
        },
      });
      persistRecord();
      return {
        record: snapshotRecord(),
        dryRun: false,
        updatedObservations: observations,
      };
    }

    // =========================================================================
    // TOPOLOGY 4: DEBATE (Multi-Round Blind Adversarial Debate + Final Judge)
    // =========================================================================
    if (spec.topology === "debate") {
      const totalRounds = spec.debateRounds ?? normalizeDebateRounds(options.debateRounds);
      const stickySeats = new Map<
        number,
        { accountId: string; modelId: string; family: ModelFamily }
      >();
      const resultsByRound = new Map<number, SwarmWorkerResult[]>();

      const markRemainingDebateWorkersSkipped = (
        fromRound: number,
        reason: string,
        onlySlot?: number,
      ): void => {
        for (const w of spec.workers) {
          const rNum = w.round ?? 1;
          if (rNum < fromRound) continue;
          if (onlySlot !== undefined && w.debaterSlot !== onlySlot) continue;
          const existing = resultsByWorkerId.get(w.id);
          if (!existing || existing.status === "pending") {
            resultsByWorkerId.set(w.id, {
              workerId: w.id,
              role: w.role,
              title: w.title,
              ...(w.round !== undefined ? { round: w.round } : {}),
              ...(w.debaterSlot !== undefined ? { debaterSlot: w.debaterSlot } : {}),
              status: "skipped",
              attempts: 0,
              error: reason,
            });
          }
        }
      };

      let roundsCompleted = 0;

      for (let round = 1; round <= totalRounds; round += 1) {
        if (isCancelled()) {
          return await finalizeCancelled(`Debate swarm cancelled before Round ${round}.`);
        }

        const roundWorkers = spec.workers.filter((w) => (w.round ?? 1) === round);

        if (round === 1) {
          const { assignments } = planFanoutWaveAssignments({
            workers: roundWorkers,
            goal: spec.goal,
            preset,
            trustTier: effectiveTrustTier,
            requireZeroDataRetention: effectiveRequireZdr,
            crossFamily: options.crossFamily !== false,
            accounts: getLiveAccounts(),
            routerOptions: buildRouterOptions(nowFn()),
          });

          emitEvent({
            kind: "wave_started",
            message: `Debate Round 1/${totalRounds} started: independent drafts (${roundWorkers.length} debaters, maxParallel=${maxParallel})`,
            data: {
              topology: "debate",
              wave: 0,
              round: 1,
              totalRounds,
              phase: "independent_draft",
              workerIds: roundWorkers.map((w) => w.id),
              crossFamily: options.crossFamily !== false,
            },
          });
          persistRecord();

          let cursor = 0;
          let firstLaneError: unknown = null;
          const concurrency = Math.min(maxParallel, roundWorkers.length);
          const plannedFamiliesByIdx = roundWorkers.map(
            (w) => assignments.get(w.id)?.decision.selected?.family,
          );
          const runRound1Lane = async (): Promise<void> => {
            try {
              while (!isCancelled() && firstLaneError === null) {
                const idx = cursor;
                if (idx >= roundWorkers.length) break;
                cursor += 1;
                const worker = roundWorkers[idx];
                if (!worker) break;
                const initialCandidate = assignments.get(worker.id)?.decision.selected ?? null;
                const excludeFamiliesForWorker: ModelFamily[] = [];
                if (options.crossFamily !== false && initialCandidate) {
                  for (let j = 0; j < idx; j += 1) {
                    const priorFam = plannedFamiliesByIdx[j];
                    if (
                      priorFam &&
                      priorFam !== initialCandidate.family &&
                      !excludeFamiliesForWorker.includes(priorFam)
                    ) {
                      excludeFamiliesForWorker.push(priorFam);
                    }
                  }
                }
                await executeSingleWorker({
                  worker,
                  prompt: worker.prompt,
                  initialCandidate,
                  ...(excludeFamiliesForWorker.length > 0
                    ? { excludeFamilies: excludeFamiliesForWorker, allowRelaxExcludeFamilies: true }
                    : {}),
                });
              }
            } catch (err) {
              if (firstLaneError === null) {
                firstLaneError = err;
              }
              if (!swarmAbort.signal.aborted) {
                swarmAbort.abort(err);
              }
            }
          };

          await Promise.allSettled(Array.from({ length: concurrency }, () => runRound1Lane()));

          if (firstLaneError !== null) {
            runStatus = "failed";
            completedAt = new Date(nowFn()).toISOString();
            runError = sanitizeEventText(
              firstLaneError instanceof Error ? firstLaneError.message : String(firstLaneError),
            );
            emitEvent({
              kind: "swarm_failed",
              message: `Debate swarm '${swarmId}' failed unexpectedly in Round 1: ${runError}`,
            });
            persistRecord();
            throw firstLaneError;
          }

          if (isCancelled()) {
            return await finalizeCancelled("Debate swarm cancelled during Round 1.");
          }

          const r1Results = roundWorkers
            .map((w) => resultsByWorkerId.get(w.id))
            .filter((r): r is SwarmWorkerResult => Boolean(r));
          resultsByRound.set(1, r1Results);

          const r1Completed = r1Results.filter((r) => r.status === "completed");
          for (const res of r1Completed) {
            if (res.debaterSlot !== undefined && res.accountId && res.modelId && res.family) {
              stickySeats.set(res.debaterSlot, {
                accountId: res.accountId,
                modelId: res.modelId,
                family: res.family,
              });
            }
          }

          if (r1Completed.length === 0) {
            if (totalRounds > 1) {
              markRemainingDebateWorkersSkipped(2, "Skipped because 0 debaters completed Round 1.");
            }
            runStatus = "failed";
            completedAt = new Date(nowFn()).toISOString();
            runError = sanitizeEventText(
              r1Results.find((r) => r.error)?.error ?? "All Round 1 debaters failed.",
            );
            emitEvent({
              kind: "swarm_failed",
              message: `Debate swarm '${swarmId}' failed: 0/${r1Results.length} Round 1 debaters completed.`,
            });
            persistRecord();
            return {
              record: snapshotRecord(),
              dryRun: false,
              updatedObservations: observations,
            };
          }

          roundsCompleted = 1;
          continue;
        }

        // Round r >= 2: Critique & Rebuttal with strict blind peer anonymization
        const priorResults = resultsByRound.get(round - 1) ?? [];
        const priorCompleted = priorResults.filter(
          (r) => r.status === "completed" && typeof r.output === "string",
        );

        if (priorCompleted.length < 2) {
          markRemainingDebateWorkersSkipped(
            round,
            "Fewer than 2 debaters survived prior round; proceeding directly to Judge.",
          );
          persistRecord();
          break;
        }

        const priorCompletedBySlot = new Map<number, SwarmWorkerResult>();
        for (const r of priorCompleted) {
          if (r.debaterSlot !== undefined) {
            priorCompletedBySlot.set(r.debaterSlot, r);
          }
        }

        const activeRoundTasks: Array<{
          worker: SwarmWorkerSpec;
          prompt: string;
          initialCandidate: CandidateEvaluation | null;
        }> = [];
        const liveAccountsAtWave = getLiveAccounts();
        const waveRouterOpts = buildRouterOptions(nowFn());

        for (const worker of roundWorkers) {
          const slot = worker.debaterSlot ?? 0;
          const selfPrior = priorCompletedBySlot.get(slot);
          if (!selfPrior) {
            markRemainingDebateWorkersSkipped(
              round,
              `Skipped because ${slot >= 1 ? anonymizeDebaterLabel(slot) : worker.id} did not complete Round ${round - 1}.`,
              worker.debaterSlot,
            );
            continue;
          }

          const peerDrafts: DebatePeerDraft[] = priorCompleted
            .filter((p) => p.debaterSlot !== slot)
            .map((p, idx) => {
              const peerSlot = p.debaterSlot ?? idx + 1;
              return {
                slot: peerSlot,
                anonymousLabel: anonymizeDebaterLabel(peerSlot),
                family: p.family,
                output: p.output ?? "",
              };
            });

          const critiquePrompt = buildDebateCritiquePrompt({
            goal: spec.goal,
            round,
            totalRounds,
            selfSlot: slot,
            selfPriorDraft: selfPrior.output ?? "",
            peerDrafts,
            selfFamily: selfPrior.family ?? stickySeats.get(slot)?.family,
          });

          const seat = stickySeats.get(slot);
          const pinnedWorker: SwarmWorkerSpec = {
            ...worker,
            ...(seat
              ? {
                  preferredAccountId: seat.accountId,
                  preferredModel: seat.modelId,
                  preferredProvider: undefined,
                }
              : {}),
          };

          const seatDecision = routeDebateSeatCandidate({
            accounts: liveAccountsAtWave,
            worker: pinnedWorker,
            seat,
            goal: spec.goal,
            preset,
            trustTier: effectiveTrustTier,
            requireZeroDataRetention: effectiveRequireZdr,
            routerOptions: waveRouterOpts,
            allowZeroActiveFallback: true,
          });

          activeRoundTasks.push({
            worker: pinnedWorker,
            prompt: critiquePrompt,
            initialCandidate: seatDecision.selected,
          });
        }

        if (activeRoundTasks.length === 0) {
          markRemainingDebateWorkersSkipped(
            round,
            "Fewer than 2 debaters survived prior round; proceeding directly to Judge.",
          );
          persistRecord();
          break;
        }

        emitEvent({
          kind: "wave_started",
          message: `Debate Round ${round}/${totalRounds} started: critiques & rebuttals (${activeRoundTasks.length} surviving debaters)`,
          data: {
            topology: "debate",
            wave: round - 1,
            round,
            totalRounds,
            phase: "critique_rebuttal",
            workerIds: activeRoundTasks.map((t) => t.worker.id),
          },
        });
        persistRecord();

        let cursor = 0;
        let firstLaneError: unknown = null;
        const concurrency = Math.min(maxParallel, activeRoundTasks.length);
        const runCritiqueLane = async (): Promise<void> => {
          try {
            while (!isCancelled() && firstLaneError === null) {
              const idx = cursor;
              if (idx >= activeRoundTasks.length) break;
              cursor += 1;
              const task = activeRoundTasks[idx];
              if (!task) break;
              await executeSingleWorker({
                worker: task.worker,
                prompt: task.prompt,
                initialCandidate: task.initialCandidate,
              });
            }
          } catch (err) {
            if (firstLaneError === null) {
              firstLaneError = err;
            }
            if (!swarmAbort.signal.aborted) {
              swarmAbort.abort(err);
            }
          }
        };

        await Promise.allSettled(Array.from({ length: concurrency }, () => runCritiqueLane()));

        if (firstLaneError !== null) {
          runStatus = "failed";
          completedAt = new Date(nowFn()).toISOString();
          runError = sanitizeEventText(
            firstLaneError instanceof Error ? firstLaneError.message : String(firstLaneError),
          );
          emitEvent({
            kind: "swarm_failed",
            message: `Debate swarm '${swarmId}' failed unexpectedly in Round ${round}: ${runError}`,
          });
          persistRecord();
          throw firstLaneError;
        }

        if (isCancelled()) {
          return await finalizeCancelled(`Debate swarm cancelled during Round ${round}.`);
        }

        const roundResults = roundWorkers
          .map((w) => resultsByWorkerId.get(w.id))
          .filter((r): r is SwarmWorkerResult => Boolean(r));
        resultsByRound.set(round, roundResults);

        const roundCompleted = roundResults.filter((r) => r.status === "completed");
        if (roundCompleted.length > 0) {
          roundsCompleted = round;
        }
        for (const res of roundCompleted) {
          if (res.debaterSlot !== undefined && res.accountId && res.modelId && res.family) {
            stickySeats.set(res.debaterSlot, {
              accountId: res.accountId,
              modelId: res.modelId,
              family: res.family,
            });
          }
        }
      }

      if (isCancelled()) {
        return await finalizeCancelled("Debate swarm cancelled before Judge stage.");
      }

      const allWorkerResults = spec.workers
        .map((w) => resultsByWorkerId.get(w.id))
        .filter((r): r is SwarmWorkerResult => Boolean(r));
      const completedWorkers = allWorkerResults.filter((r) => r.status === "completed");

      if (options.runSynthesizer !== false) {
        const synthWorker = buildSynthesizerWorkerSpec(spec, options);
        const judgePrompt = buildDebateJudgePrompt({
          goal: spec.goal,
          totalRounds,
          instruction: synthWorker.prompt,
          allWorkerResults,
        });
        const usedAccountIds = new Set(
          completedWorkers.map((r) => r.accountId).filter((id): id is string => Boolean(id)),
        );
        const failedAccountIds = new Set(
          allWorkerResults
            .filter((r) => r.status === "failed")
            .map((r) => r.accountId)
            .filter((id): id is string => Boolean(id)),
        );

        const judgeRes = await executeSingleWorker({
          worker: synthWorker,
          prompt: judgePrompt,
          isSynthesizer: true,
          usedAccountIdsForSynth: usedAccountIds,
          failedAccountIdsForSynth: failedAccountIds,
        });

        if (isCancelled()) {
          return await finalizeCancelled("Debate swarm cancelled during Judge stage.");
        }

        if (judgeRes.status !== "completed") {
          runStatus = "failed";
          completedAt = new Date(nowFn()).toISOString();
          runError = sanitizeEventText(judgeRes.error ?? "Debate Judge stage failed.");
          emitEvent({
            kind: "swarm_failed",
            message: `Debate swarm '${swarmId}' failed in Judge stage: ${runError}`,
          });
          persistRecord();
          return {
            record: snapshotRecord(),
            dryRun: false,
            updatedObservations: observations,
          };
        }

        runSummary = judgeRes.output;
      } else {
        const latestResults = resultsByRound.get(roundsCompleted) ?? completedWorkers;
        const latestCompleted = latestResults.filter((r) => r.status === "completed");
        runSummary = (latestCompleted.length > 0 ? latestCompleted : completedWorkers)
          .map(
            (r) =>
              `[R${r.round ?? 1} ${r.debaterSlot ? anonymizeDebaterLabel(r.debaterSlot) : r.workerId} / ${r.modelId ?? "unknown"}]: ${r.output ?? ""}`,
          )
          .join("\n\n");
      }

      runStatus = "completed";
      completedAt = new Date(nowFn()).toISOString();
      const distinctFamilies = [
        ...new Set(
          completedWorkers.map((r) => r.family).filter((f): f is ModelFamily => Boolean(f)),
        ),
      ];
      emitEvent({
        kind: "swarm_completed",
        message: `Debate swarm '${swarmId}' completed (${roundsCompleted}/${totalRounds} rounds, ${completedWorkers.length}/${allWorkerResults.length} worker runs across ${distinctFamilies.length} family/families${synthesisResult ? ` + judge ${synthesisResult.modelId ?? ""}` : ""})`,
        data: {
          topology: "debate",
          debateRounds: totalRounds,
          roundsCompleted,
          completedWorkers: completedWorkers.length,
          totalWorkers: allWorkerResults.length,
          families: distinctFamilies,
          synthesizerModelId: synthesisResult?.modelId,
        },
      });
      persistRecord();
      return {
        record: snapshotRecord(),
        dryRun: false,
        updatedObservations: observations,
      };
    }

    // =========================================================================
    // TOPOLOGY 3: PIPELINE (Ordered Role Chain + Handoffs + Cross-Family Review)
    // =========================================================================
    const completedPipelineResults: SwarmWorkerResult[] = [];
    const familyByStageId = new Map<string, ModelFamily>();
    let failureHandoffCapsule: HandoffCapsule | undefined;

    for (let i = 0; i < spec.workers.length; i += 1) {
      const worker = spec.workers[i];
      if (!worker) continue;

      if (isCancelled()) {
        return await finalizeCancelled(`Pipeline swarm cancelled before stage '${worker.id}'.`);
      }

      emitEvent({
        kind: "wave_started",
        message: `Pipeline stage ${i + 1}/${spec.workers.length}: ${worker.title} (${worker.role})`,
        data: { wave: i, workerIds: [worker.id], topology: "pipeline", role: worker.role },
      });
      persistRecord();

      const excludeFamilies: ModelFamily[] = [];
      let adversarialIsolation = false;
      if (worker.crossFamilyReviewOf) {
        adversarialIsolation = true;
        const targetFamily = familyByStageId.get(worker.crossFamilyReviewOf);
        if (targetFamily) {
          excludeFamilies.push(targetFamily);
        }
      }

      let stageHandoffCapsule: HandoffCapsule | undefined;
      if (i > 0 && hiveStore && resolvedWorkspaceId && !adversarialIsolation) {
        try {
          stageHandoffCapsule = await buildHandoffCapsule({
            workspaceId: resolvedWorkspaceId,
            cwd: workspaceDir,
            fromTool: "dag",
            sessionId: swarmId,
            goalOverride: `${spec.goal} — handoff into stage '${worker.id}' (${worker.role})`,
            pool: getLiveAccounts(),
            hiveStore,
            maxTrustTier: effectiveTrustTier,
            requireZeroDataRetention: effectiveRequireZdr,
            recordOnBlackboard: false,
            routerOptions: buildRouterOptions(nowFn()),
            nowMs: nowFn(),
          });
        } catch {
          // Best-effort handoff capsule; prior stage outputs are always included directly.
        }
      }

      const stagePrompt = buildPipelineStagePrompt({
        goal: spec.goal,
        worker,
        priorResults: completedPipelineResults,
        handoffCapsule: stageHandoffCapsule,
        adversarialIsolation,
      });

      const stageRes = await executeSingleWorker({
        worker,
        prompt: stagePrompt,
        excludeFamilies,
        allowRelaxExcludeFamilies: true,
      });

      if (isCancelled() || stageRes.status === "cancelled") {
        return await finalizeCancelled(`Pipeline swarm cancelled during stage '${worker.id}'.`);
      }

      if (stageRes.status !== "completed") {
        // Mark remaining downstream stages as skipped.
        for (let j = i + 1; j < spec.workers.length; j += 1) {
          const downstream = spec.workers[j];
          if (!downstream) continue;
          resultsByWorkerId.set(downstream.id, {
            workerId: downstream.id,
            role: downstream.role,
            title: downstream.title,
            status: "skipped",
            attempts: 0,
            error: `Skipped because upstream stage '${worker.id}' failed.`,
          });
        }

        if (hiveStore && resolvedWorkspaceId) {
          try {
            failureHandoffCapsule = await buildHandoffCapsule({
              workspaceId: resolvedWorkspaceId,
              cwd: workspaceDir,
              fromTool: "dag",
              sessionId: swarmId,
              goalOverride: `${spec.goal} — failed at pipeline stage '${worker.id}': ${sanitizeEventText(stageRes.error ?? "stage failed", 160)}`,
              pool: getLiveAccounts(),
              hiveStore,
              maxTrustTier: effectiveTrustTier,
              requireZeroDataRetention: effectiveRequireZdr,
              recordOnBlackboard: !hivePersistFailed,
              routerOptions: buildRouterOptions(nowFn()),
              nowMs: nowFn(),
            });
          } catch {
            // Best-effort failure handoff capsule.
          }
        }

        runStatus = "failed";
        completedAt = new Date(nowFn()).toISOString();
        runError = sanitizeEventText(
          `Pipeline stage '${worker.id}' failed: ${stageRes.error ?? "unknown error"}`,
        );
        emitEvent({
          kind: "swarm_failed",
          workerId: worker.id,
          role: worker.role,
          message: runError,
        });
        persistRecord();
        return {
          record: snapshotRecord(),
          dryRun: false,
          ...(failureHandoffCapsule ? { handoffCapsule: failureHandoffCapsule } : {}),
          updatedObservations: observations,
        };
      }

      completedPipelineResults.push(stageRes);
      if (stageRes.family) {
        familyByStageId.set(worker.id, stageRes.family);
      }
    }

    runStatus = "completed";
    completedAt = new Date(nowFn()).toISOString();
    const finalStage = completedPipelineResults[completedPipelineResults.length - 1];
    runSummary =
      finalStage?.output ??
      `Pipeline swarm '${swarmId}' completed ${completedPipelineResults.length} stage(s).`;
    emitEvent({
      kind: "swarm_completed",
      message: `Pipeline swarm '${swarmId}' completed (${completedPipelineResults.length} stages)`,
      data: {
        stageCount: completedPipelineResults.length,
        stages: completedPipelineResults.map((r) => ({
          workerId: r.workerId,
          role: r.role,
          modelId: r.modelId,
          family: r.family,
        })),
      },
    });
    persistRecord();

    return {
      record: snapshotRecord(),
      dryRun: false,
      updatedObservations: observations,
    };
  } finally {
    if (swarmTimeoutTimer !== null) clearTimeout(swarmTimeoutTimer);
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (!swarmAbort.signal.aborted) {
      swarmAbort.abort();
    }
    releaseAllOwnedReservations();
    await releaseAllOwnedLeases();
  }
}
