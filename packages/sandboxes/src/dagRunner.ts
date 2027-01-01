import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AdapterExecutionResult, AdapterRegistry } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  type AuthErrorSignal,
  type CompiledContextPacket,
  type ComposedNode,
  type ComposedPlan,
  type ConsolidationReport,
  type EmpiricalObservation,
  type FailoverAction,
  type GuardrailCurrentSpend,
  type GuardrailsConfig,
  type HandoffCapsule,
  type HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  type HiveScopeLease,
  type HiveSearchHit,
  type HiveSignal,
  type ModelFamily,
  type PersistedDagRun,
  QuotaReservationBook,
  type QuotaSnapshot,
  QuotaTrajectoryTracker,
  type QuotaWindow,
  type QuotaWindowKind,
  RequestPacer,
  type RouterOptions,
  type TaskWeight,
  type TrafficClass,
  VaultLockTimeoutError,
  assertSafeWorkspaceId,
  buildHandoffCapsule,
  buildSpilloverLedgerEntry,
  compileStageContext,
  computeBurstHeadroomScore,
  computeCurrentSpendFromStore,
  computePoolTightestRemainingFraction,
  computeTopologicalDepths,
  consolidateHiveMemory,
  evaluateGuardrails,
  hasPoolScopedQuota,
  isAccountUnavailable,
  isIsolatedFromAdversarialReview,
  loadGuardrailsConfig,
  lookupModelSpec,
  mergeQuotaSnapshot,
  normalizePoolId,
  peekVaultLockRecord,
  reclaimVaultLockIf,
  recordEmpiricalOutcome,
  redactPotentialSecrets,
  replanRemainingNodes,
  resolveAccountReserveFloor,
  resolveModelQuotaPool,
  resolveWorkspaceId,
  withVaultLock,
} from "@headrace/core";

export interface PoolAwareFailoverResult {
  failover: FailoverAction;
  failedPoolId?: string;
  /** True when the failure only exhausted a single quota pool and sibling pools remain healthy. */
  poolScopedOnly: boolean;
}

/**
 * Records an adapter execution error through `AuthBroker`, preserving sibling
 * quota pools (e.g. Antigravity `gemini` pool) when a pool-scoped 429/quota limit
 * exhausts only one pool (e.g. Antigravity `3p` pool) on a dual-pool account.
 */
export function recordFailoverWithDualPoolAwareness(params: {
  authBroker: AuthBroker;
  account: AccountRecord;
  error: AuthErrorSignal & { poolId?: string };
  modelId: string;
  weight: TaskWeight;
  nowMs: number;
  quotaReservations?: QuotaReservationBook;
  trajectoryTracker?: QuotaTrajectoryTracker;
  excludedAccountPools?: ReadonlySet<string>;
}): PoolAwareFailoverResult {
  const { authBroker, account, error, modelId, weight, nowMs, trajectoryTracker } = params;

  const failedPoolId = normalizePoolId(error.poolId) ?? resolveModelQuotaPool(account, modelId);
  const prevHealth = account.health;
  const prevCooldown = account.cooldownUntil;

  const failover = authBroker.recordError(
    account,
    { ...error, modelId: error.modelId ?? modelId },
    nowMs,
  );

  if (
    failedPoolId &&
    (failover.errorClass === "rate_limit_burst" || failover.errorClass === "rate_limit_weekly")
  ) {
    const targetKind: QuotaWindowKind =
      failover.errorClass === "rate_limit_weekly" ? "weekly" : "burst_5h";
    // Match only windows of the exact same `targetKind` so a burst 429 never overwrites a weekly window.
    const existingWin = account.quota.windows.find(
      (w) => normalizePoolId(w.poolId) === failedPoolId && w.kind === targetKind,
    );
    const existingCapMs = existingWin?.capturedAt
      ? Date.parse(existingWin.capturedAt)
      : Date.parse(account.quota.capturedAt);
    const effectiveCapMs =
      Number.isFinite(existingCapMs) && existingCapMs >= nowMs ? existingCapMs + 1 : nowMs;
    const capIso = new Date(effectiveCapMs).toISOString();
    const defaultDurationMs = targetKind === "weekly" ? 7 * 24 * 3_600_000 : 5 * 3_600_000;
    const resetsAt =
      failover.cooldownUntil ??
      error.resetsAt ??
      existingWin?.resetsAt ??
      new Date(nowMs + (targetKind === "weekly" ? 3_600_000 : 15 * 60_000)).toISOString();

    const exhaustedWin: QuotaWindow = {
      kind: targetKind,
      poolId: failedPoolId,
      remainingFraction: 0,
      windowDurationMs: existingWin?.windowDurationMs ?? defaultDurationMs,
      resetsAt,
      capturedAt: capIso,
    };

    const rateLimitSnap: QuotaSnapshot = {
      capturedAt: capIso,
      source: "rate_limit_event",
      windows: [exhaustedWin],
    };
    account.quota = mergeQuotaSnapshot(account.quota, rateLimitSnap);
    trajectoryTracker?.recordSnapshot(account.id, rateLimitSnap, nowMs);

    const allPools = new Set<string>();
    if (account.quotaPools) {
      for (const k of Object.keys(account.quotaPools)) {
        const safe = normalizePoolId(k);
        if (safe) allPools.add(safe);
      }
    }
    for (const w of account.quota.windows) {
      const safe = normalizePoolId(w.poolId);
      if (safe) allPools.add(safe);
    }
    for (const m of account.models) {
      const resolved = resolveModelQuotaPool(account, m);
      if (resolved) allPools.add(resolved);
    }

    // Decide account-wide lockout strictly from durable quota state (never transient
    // in-flight quotaReservations or caller-local excludedAccountPools).
    let hasHealthySiblingPool = false;
    for (const siblingPool of allPools) {
      if (siblingPool === failedPoolId) continue;
      const siblingModels = account.models.filter(
        (m) =>
          resolveModelQuotaPool(account, m) === siblingPool &&
          account.unsupportedModels?.includes(m) !== true,
      );
      if (siblingModels.length === 0) continue;
      const siblingHeadroom = computeBurstHeadroomScore(
        account,
        weight,
        nowMs,
        undefined,
        undefined,
        siblingPool,
      );
      if (!siblingHeadroom.exhausted) {
        hasHealthySiblingPool = true;
        break;
      }
    }

    if (hasHealthySiblingPool && prevHealth !== "disabled" && prevHealth !== "auth_expired") {
      account.health = prevHealth;
      account.cooldownUntil = prevCooldown;
      account.lastHealthMessage = `Pool '${failedPoolId}' throttled until ${resetsAt}; sibling pool(s) remain active.`;
      authBroker.markAccountMutated(account.id, nowMs);
      return {
        failover: {
          ...failover,
          nextAccountState: account.health,
          summary: `${account.label} pool '${failedPoolId}' hit ${failover.errorClass} (resets ${resetsAt}); sibling pool(s) remain eligible.`,
        },
        failedPoolId,
        poolScopedOnly: true,
      };
    }
  }

  return {
    failover,
    failedPoolId,
    poolScopedOnly: false,
  };
}

export type DagStageLifecycleEvent =
  | {
      kind: "wave_started";
      wave: number;
      nodeIds: string[];
    }
  | {
      kind: "stage_routed";
      node: ComposedNode;
      account: AccountRecord;
      modelId: string;
      family: ModelFamily;
      poolId?: string;
      attempt: number;
    }
  | {
      kind: "stage_started";
      node: ComposedNode;
      account: AccountRecord;
      modelId: string;
      family: ModelFamily;
      poolId?: string;
      attempt: number;
    }
  | {
      kind: "stage_delta";
      node: ComposedNode;
      account: AccountRecord;
      modelId: string;
      delta: string;
      chunkIndex: number;
    }
  | {
      kind: "stage_failover";
      node: ComposedNode;
      account: AccountRecord;
      modelId: string;
      poolId?: string;
      errorClass: string;
      reason: string;
      attempt: number;
    }
  | {
      kind: "stage_completed";
      node: ComposedNode;
      account: AccountRecord;
      modelId: string;
      family: ModelFamily;
      poolId?: string;
      output: string;
      usage: { promptTokens: number; completionTokens: number; totalTokens: number };
      durationMs: number;
      attempts: number;
    }
  | {
      kind: "stage_failed";
      node: ComposedNode;
      accountId?: string;
      modelId?: string;
      error: string;
      attempts: number;
      aborted: boolean;
    };

export type StageCompiledContextMeta = Pick<
  CompiledContextPacket,
  | "estimatedTokens"
  | "tokenBudget"
  | "includedRecordIds"
  | "compactedDependencies"
  | "excludedForIsolationCount"
  | "excludedForTrustTierCount"
  | "adversarialIsolationActive"
> & {
  zdrTainted?: boolean;
};

export interface StageExecutionOutcome {
  nodeId: string;
  status: "completed" | "failed" | "awaiting_approval" | "unassigned";
  accountId?: string;
  modelId?: string;
  attempts: number;
  output?: string;
  error?: string;
  approvalDigest?: string;
  compiledContext?: StageCompiledContextMeta;
}

export interface DagExecutionReport {
  runId: string;
  planId: string;
  workspaceId?: string;
  status: "completed" | "paused_for_approval" | "failed";
  plan: ComposedPlan;
  outcomes: StageExecutionOutcome[];
  updatedObservations: EmpiricalObservation[];
  handoffCapsule?: HandoffCapsule;
  consolidation?: ConsolidationReport;
}

export interface ExecuteDagOptions {
  /** Optional persistent run ID (defaults to `dag-<random>`). */
  runId?: string;
  /** Optional repo-scoped Hive workspace ID (derived from `cwd` when omitted). */
  workspaceId?: string;
  /** Optional repository directory used to derive `workspaceId` and git staleness checks. */
  cwd?: string;
  /** Optional HiveMemoryStore for ContextCompiler retrieval and automatic blackboard capture. */
  hiveStore?: HiveMemoryStore;
  /** Optional HiveCoordinationStore for turn-boundary peer deltas and stage lifecycle signals. */
  coordinationStore?: HiveCoordinationStore;
  /** Optional QuotaTrajectoryTracker for burn-velocity-aware dynamic replanning. */
  trajectoryTracker?: QuotaTrajectoryTracker;
  /** Optional shared QuotaReservationBook so parallel DAG stages and concurrent callers never over-book burst windows. */
  quotaReservations?: QuotaReservationBook;
  /** Maximum independent stages to execute concurrently within a topological wave (integer in [1, 16]; default `1`). */
  maxParallelStages?: number;
  /** Override per-stage ContextCompiler token budget. */
  contextTokenBudget?: number;
  /** Automatically post stage completions and `failed_attempt` diagnostics to Hive Blackboard (default true when hiveStore/workspaceId is active). */
  captureToBlackboard?: boolean;
  /** Generate a structured HandoffCapsule when a stage fails (default true when hiveStore/workspaceId is active). */
  captureHandoffOnFailure?: boolean;
  /** Optional post-DAG Hive Memory Consolidation hook ("local" | "spillover" | "auto" | boolean). */
  consolidateOnComplete?: boolean | "local" | "spillover" | "auto";
  /** Optional HeadraceStore for crash-safe stage-by-stage persistence and ledger recording. */
  store?: HeadraceStore;
  accounts: AccountRecord[];
  /** Optional live pool getter so concurrent DELETE mutations take effect immediately (TOCTOU guard). */
  getAccounts?: () => AccountRecord[];
  /** Optional live account-membership guard checked before dispatch and before mutating auth/quota state. */
  isAccountActive?: (account: AccountRecord) => boolean;
  adapters: AdapterRegistry;
  authBroker?: AuthBroker;
  pacer?: RequestPacer;
  observations?: EmpiricalObservation[];
  /** Prior outcomes from a paused run to resume cleanly without re-executing completed stages. */
  resumeFrom?: { outcomes: StageExecutionOutcome[] };
  /** Set of SHA-256 approval digests explicitly authorized by a human operator. */
  approvedDigests?: ReadonlySet<string>;
  /** Optional deterministic verifier callback per stage to drive empirical recalibration. */
  verifyStage?: (node: ComposedNode, output: string) => Promise<boolean>;
  /** Optional real-time stage lifecycle observer (used by Swarm Orchestrator / SSE streaming). */
  onStageEvent?: (event: DagStageLifecycleEvent) => void;
  /** Optional async hook called right before dispatching a stage attempt (e.g. claiming Hive scope leases). */
  onBeforeStageDispatch?: (ctx: {
    node: ComposedNode;
    account: AccountRecord;
    modelId: string;
    family: ModelFamily;
    poolId?: string;
    attempt: number;
  }) => Promise<void>;
  /** Optional async cleanup hook called in `finally` after every stage attempt (e.g. releasing Hive scope leases). */
  onAfterStageDispatch?: (ctx: {
    node: ComposedNode;
    account: AccountRecord;
    modelId: string;
    family: ModelFamily;
    poolId?: string;
    attempt: number;
  }) => Promise<void>;
  /** Whether to respect provider plan limits during dynamic replanning (defaults to router default). */
  respectPlanLimits?: boolean;
  /** Optional model ID allowlist applied during dynamic replanning. */
  allowedModels?: readonly string[];
  /** Optional static autonomous guardrails configuration applied during DAG execution and replanning. */
  guardrails?: GuardrailsConfig;
  /** Optional live guardrails configuration getter evaluated dynamically before dispatch and replanning. */
  getGuardrailsConfig?: () => GuardrailsConfig | undefined;
  /** Optional static UTC spend snapshot for guardrail budget checks. */
  currentSpend?: GuardrailCurrentSpend;
  /** Optional live UTC spend getter (invoked only when guardrails are enabled). */
  getCurrentSpend?: (nowMs?: number) => GuardrailCurrentSpend | undefined;
  /** Traffic class for guardrail reserve-floor checks (defaults to `"swarm"` when guardrails are active). */
  trafficClass?: TrafficClass;
  nowMs?: () => number;
  signal?: AbortSignal;
  /** Original creation time to keep when resuming a persisted run. */
  createdAt?: string;
}

export function computeApprovalDigest(
  plan: ComposedPlan,
  node: ComposedNode,
  priorOutputs: Record<string, string>,
): string {
  const sortedDeps = [...node.dependsOn].sort();
  const canonical = JSON.stringify({
    planId: plan.planId,
    packId: plan.packId,
    goal: plan.goal,
    nodeId: node.id,
    dependsOn: sortedDeps,
    dependencyDigests: sortedDeps.map((dep) => ({
      dep,
      present: Object.hasOwn(priorOutputs, dep),
      hash: createHash("sha256")
        .update(priorOutputs[dep] ?? "")
        .digest("hex"),
    })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Executes a ComposedPlan wave-by-wave in topological order:
 * - Enforces RequestPacer spacing, activeTasks reservation, and AuthBroker FSM failover.
 * - Excludes failed accounts per stage and dynamically replans remaining nodes via
 *   `replanRemainingNodes` (preserving trustTier, ZDR, capabilities, and cross-family rules).
 * - Supports deterministic resume via `resumeFrom` so human approval gates verify the
 *   exact dependency outputs approved by the operator without re-running upstream stages.
 * - Takes no run lock: for persisted runs that other processes may resume, use
 *   `startPersistedDagRun` / `resumeDagRun` / `approveAndResumeDagRun`, which do.
 */
export async function executeComposedPlan(
  initialPlan: ComposedPlan,
  options: ExecuteDagOptions,
): Promise<DagExecutionReport> {
  const authBroker = options.authBroker ?? new AuthBroker();
  const pacer = options.pacer ?? new RequestPacer();
  const nowFn = options.nowMs ?? (() => Date.now());
  const getLiveAccounts = (): AccountRecord[] =>
    options.getAccounts ? options.getAccounts() : options.accounts;
  const isAccountActive = (account: AccountRecord): boolean =>
    options.isAccountActive
      ? options.isAccountActive(account)
      : getLiveAccounts().includes(account);
  const runId = options.runId ?? `dag-${randomUUID().slice(0, 10)}`;
  const createdAt = options.createdAt ?? new Date(nowFn()).toISOString();
  // Real wall clock, deliberately not `nowFn`: `resumeDagRun --force` compares it with the
  // start time of whatever process holds `ownerPid` later on.
  const ownerSinceMs = Date.now();

  const resolvedWorkspaceId = options.workspaceId
    ? assertSafeWorkspaceId(options.workspaceId)
    : options.cwd
      ? resolveWorkspaceId(options.cwd)
      : options.hiveStore
        ? "default-workspace"
        : undefined;
  const hiveStore =
    options.hiveStore ??
    (options.store && resolvedWorkspaceId ? new HiveMemoryStore(options.store) : undefined);
  const coordinationStore =
    options.coordinationStore ??
    (options.store && resolvedWorkspaceId ? new HiveCoordinationStore(options.store) : undefined);
  const trajectoryTracker = options.trajectoryTracker ?? new QuotaTrajectoryTracker();
  const quotaReservations = options.quotaReservations ?? new QuotaReservationBook();
  const maxParallelStages = options.maxParallelStages ?? 1;
  if (
    typeof maxParallelStages !== "number" ||
    !Number.isInteger(maxParallelStages) ||
    maxParallelStages < 1 ||
    maxParallelStages > 16
  ) {
    throw new Error("Invalid ExecuteDagOptions.maxParallelStages: must be an integer in [1, 16].");
  }
  const customModels = options.store?.loadCustomModels() ?? {};
  trajectoryTracker.recordPool(getLiveAccounts(), nowFn());
  const captureToBlackboard = options.captureToBlackboard !== false && Boolean(hiveStore);
  const captureHandoffOnFailure = options.captureHandoffOnFailure !== false && Boolean(hiveStore);
  // Track coordination signal cursors per (stageRole, allowZdr) so role-directed, ZDR-only,
  // or budget-clipped signals are never silently dropped for subsequent stages.
  const coordCursorByScope = new Map<string, number>();

  const resolveDagGuardrailRouterOptions = (
    atMs: number,
  ): Pick<RouterOptions, "guardrails" | "currentSpend" | "trafficClass"> => {
    const guardrails =
      options.getGuardrailsConfig?.() ??
      options.guardrails ??
      (options.store && typeof options.store.guardrailsPath === "string"
        ? loadGuardrailsConfig(options.store)
        : undefined);
    if (!guardrails) {
      return options.trafficClass ? { trafficClass: options.trafficClass } : {};
    }
    const trafficClass: TrafficClass = options.trafficClass ?? "swarm";
    const currentSpend = guardrails.enabled
      ? (options.getCurrentSpend?.(atMs) ??
        options.currentSpend ??
        (options.store && typeof options.store.iterateLedgerEntries === "function"
          ? computeCurrentSpendFromStore(options.store, atMs)
          : undefined))
      : undefined;
    return {
      guardrails,
      trafficClass,
      ...(currentSpend ? { currentSpend } : {}),
    };
  };

  const isStageBlockedByGuardrails = (
    account: AccountRecord,
    poolId: string | undefined,
    belowQualityFloor: boolean,
    allAccounts: readonly AccountRecord[],
    routerOpts: Pick<RouterOptions, "guardrails" | "currentSpend" | "trafficClass">,
    atMs: number,
    includeReservations = true,
  ): boolean => {
    const cfg = routerOpts.guardrails;
    if (!cfg || !cfg.enabled) return false;
    const trafficClass: TrafficClass = routerOpts.trafficClass ?? "swarm";
    const reservations = includeReservations ? quotaReservations : undefined;
    const evaluation = evaluateGuardrails({
      accounts: allAccounts,
      config: cfg,
      trafficClass,
      currentSpend: routerOpts.currentSpend,
      nowMs: atMs,
      quotaReservations: reservations,
    });
    if (evaluation.hardBudgetExceeded) {
      if (evaluation.policy === "downgrade_local" && account.billingKind !== "local_free") {
        return true;
      }
      if (
        evaluation.policy === "block_non_free" &&
        (account.billingKind !== "local_free" || belowQualityFloor)
      ) {
        return true;
      }
    }
    if (trafficClass !== "interactive" && account.billingKind !== "local_free") {
      const effectivePoolId = hasPoolScopedQuota(account) ? poolId : undefined;
      const resolvedFloor = resolveAccountReserveFloor(cfg, account, effectivePoolId);
      if (resolvedFloor && resolvedFloor.floorPct > 0) {
        const strictUnscoped = hasPoolScopedQuota(account) && effectivePoolId === undefined;
        const tightest = computePoolTightestRemainingFraction(
          account,
          effectivePoolId,
          atMs,
          reservations,
          strictUnscoped,
        );
        if (tightest !== null) {
          const remPct = Math.round(tightest * 10_000) / 100;
          if (remPct <= resolvedFloor.floorPct) {
            return true;
          }
        }
      }
    }
    return false;
  };

  let currentPlan = initialPlan;
  let observations = [...(options.observations ?? options.store?.loadObservations() ?? [])];
  const outcomes: StageExecutionOutcome[] = [];
  const completedIds = new Set<string>();
  const outputsByNode: Record<string, string> = Object.create(null);
  const zdrTaintedNodes = new Set<string>();
  const approvedList = [...(options.approvedDigests ?? [])];
  let observationsPersistFailed = false;
  let hivePersistFailed = false;

  const persistRun = (status: PersistedDagRun["status"]) => {
    if (!options.store) return;
    options.store.saveDagRun({
      schemaVersion: 1,
      runId,
      planId: currentPlan.planId,
      ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
      createdAt,
      updatedAt: new Date(nowFn()).toISOString(),
      status,
      plan: currentPlan,
      outcomes: outcomes.map((o) => ({ ...o })),
      approvedDigests: approvedList,
      ...(status === "running" ? { ownerPid: process.pid, ownerSinceMs } : {}),
    });
  };

  const recordStageFailureToHive = async (params: {
    node: ComposedNode;
    error: string;
    accountId?: string;
    modelId?: string;
    requireZdr?: boolean;
    atMs: number;
  }): Promise<HandoffCapsule | undefined> => {
    if (!hiveStore || !resolvedWorkspaceId) return undefined;
    const effectiveTrustTier = currentPlan.trustTier ?? "private";
    const planRequireZdr =
      params.requireZdr === true ||
      currentPlan.requireZeroDataRetention === true ||
      effectiveTrustTier === "regulated";
    if (captureToBlackboard && !hivePersistFailed) {
      try {
        const failedPost = await hiveStore.post(
          {
            workspaceId: resolvedWorkspaceId,
            scope: "blackboard",
            kind: "failed_attempt",
            title: `Stage '${params.node.id}' failed (${runId})`.slice(0, 140),
            summary: redactPotentialSecrets(params.error).slice(0, 1200),
            tags: ["dag", "failed-stage", params.node.id, params.node.taskClass],
            trustTier: effectiveTrustTier,
            requireZeroDataRetention: planRequireZdr,
            verificationStatus: "verified",
            provenance: {
              origin: "dag",
              runId,
              stageId: params.node.id,
              accountId: params.accountId,
              modelId: params.modelId,
              modelFamily: params.modelId
                ? lookupModelSpec(params.modelId, customModels.models).family
                : undefined,
            },
          },
          params.atMs,
        );
        if (coordinationStore) {
          await coordinationStore.emitSignal(
            {
              workspaceId: resolvedWorkspaceId,
              kind: "blocker",
              origin: "dag",
              fromAgentId: `dag:${runId}:${params.node.id}`,
              fromRole: params.node.taskClass,
              fromModelFamily: params.modelId
                ? lookupModelSpec(params.modelId, customModels.models).family
                : undefined,
              runId,
              stageId: params.node.id,
              refRecordId: failedPost.record.id,
              idempotencyKey: `${runId}:${params.node.id}:failed`,
              trustTier: effectiveTrustTier,
              requireZeroDataRetention: planRequireZdr,
              summary: `Stage '${params.node.id}' blocked: ${redactPotentialSecrets(params.error).slice(0, 220)}`,
            },
            params.atMs,
          );
        }
      } catch {
        hivePersistFailed = true;
      }
    }
    if (!captureHandoffOnFailure) return undefined;
    try {
      return await buildHandoffCapsule({
        workspaceId: resolvedWorkspaceId,
        cwd: options.cwd,
        fromTool: "dag",
        sessionId: runId,
        goalOverride: `${currentPlan.goal} — failed at stage '${params.node.id}': ${redactPotentialSecrets(params.error).slice(0, 140)}`,
        pool: getLiveAccounts(),
        hiveStore,
        maxTrustTier: effectiveTrustTier,
        requireZeroDataRetention: planRequireZdr,
        recordOnBlackboard: captureToBlackboard && !hivePersistFailed,
        routerOptions: {
          observations,
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(params.atMs),
          quotaReservations,
          ...resolveDagGuardrailRouterOptions(params.atMs),
        },
        nowMs: params.atMs,
      });
    } catch {
      return undefined;
    }
  };

  for (const prev of options.resumeFrom?.outcomes ?? []) {
    if (prev.status === "completed") {
      completedIds.add(prev.nodeId);
      outputsByNode[prev.nodeId] = prev.output ?? "";
      if (prev.compiledContext?.zdrTainted) {
        zdrTaintedNodes.add(prev.nodeId);
      }
      outcomes.push({ ...prev });
    }
  }

  // Validate DAG topology BEFORE persisting "running" so invalid graphs never strand a run.
  const depths = computeTopologicalDepths(currentPlan.nodes);
  const maxDepth = Math.max(0, ...depths.values());

  persistRun("running");

  const inFlightNodeIds = new Set<string>();
  let activeDispatchedCount = 0;
  let waveAborted = false;
  let slotWaiters: Array<() => void> = [];
  let observationsChain: Promise<void> = Promise.resolve();

  const notifySlotWaiters = (): void => {
    const waiters = slotWaiters;
    slotWaiters = [];
    for (const wake of waiters) {
      wake();
    }
  };

  const waitForSlotRelease = (signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve) => {
      if (signal?.aborted || waveAborted || activeDispatchedCount <= 0) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", done);
        const idx = slotWaiters.indexOf(done);
        if (idx >= 0) slotWaiters.splice(idx, 1);
        resolve();
      };
      slotWaiters.push(done);
      signal?.addEventListener("abort", done, { once: true });
    });

  const recordStageObservationSerialized = (
    nodeId: string,
    modelId: string,
    taskClass: ComposedPlan["nodes"][number]["taskClass"],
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
        } catch (err) {
          observationsPersistFailed = true;
          process.emitWarning(
            `Could not persist evaluation observations from stage '${nodeId}' on; this run keeps them in memory only: ${(err as Error).message}`,
            { code: "HEADRACE_OBSERVATIONS_NOT_SAVED" },
          );
        }
      }
    });
    observationsChain = next.catch(() => {});
    return next;
  };

  type StageRunResult = { ok: true } | { ok: false; handoffCapsule?: HandoffCapsule };

  const buildPreserveIdsForReplan = (currentStageId: string): Set<string> => {
    const preserved = new Set<string>(completedIds);
    for (const activeId of inFlightNodeIds) {
      if (activeId !== currentStageId) {
        preserved.add(activeId);
      }
    }
    return preserved;
  };

  const executeSingleStage = async (
    nodeId: string,
    pendingWaveNodeCount: number,
    wavePacingSignal: AbortSignal,
    abortWave: () => void,
  ): Promise<StageRunResult> => {
    const node = currentPlan.nodes.find((n) => n.id === nodeId);
    if (!node) return { ok: true };

    inFlightNodeIds.add(nodeId);
    try {
      let succeeded = false;
      let dispatchAttempts = 0;
      let slotWaitRetries = 0;
      let lastError = "No eligible account available.";
      let lastCompiledMeta: StageCompiledContextMeta | undefined;
      let lastStageZdrTainted = false;
      let lastAccountId: string | undefined;
      let lastModelId: string | undefined;
      const excludedAccountIds: string[] = [];
      const upstreamZdrTainted = node.dependsOn.some((dep) => zdrTaintedNodes.has(dep));
      const totalModels = getLiveAccounts().reduce(
        (sum, a) => sum + Math.max(1, a.models.length),
        0,
      );
      const maxLoops = Math.max(1, Math.min(totalModels + 2, 10));
      const maxSlotWaitRetries = Math.max(16, pendingWaveNodeCount * (maxLoops + 2));

      for (let loop = 1; loop <= maxLoops; loop += 1) {
        if (waveAborted) {
          if (dispatchAttempts === 0) {
            return { ok: false };
          }
          break;
        }
        if (options.signal?.aborted) {
          abortWave();
          lastError = "Stage aborted by caller.";
          outcomes.push({
            nodeId,
            status: "failed",
            attempts: dispatchAttempts,
            error: lastError,
            ...(lastCompiledMeta ? { compiledContext: lastCompiledMeta } : {}),
          });
          return { ok: false };
        }
        const tickNow = nowFn();
        const liveAccounts = getLiveAccounts();
        authBroker.reconcileClock(liveAccounts, tickNow);
        const guardrailRouterOpts = resolveDagGuardrailRouterOptions(tickNow);

        let liveNode = currentPlan.nodes.find((n) => n.id === nodeId);
        let selected = liveNode?.routing.selected ?? null;
        let account = selected ? liveAccounts.find((a) => a.id === selected?.accountId) : undefined;

        const selectedPoolId =
          account && selected
            ? (selected.poolId ?? resolveModelQuotaPool(account, selected.modelId))
            : undefined;
        const quotaExhausted =
          account && liveNode
            ? computeBurstHeadroomScore(
                account,
                liveNode.weight,
                tickNow,
                undefined,
                quotaReservations,
                selectedPoolId,
              ).exhausted
            : false;
        const effectiveTrustTier = currentPlan.trustTier ?? "private";
        const requireZdr =
          currentPlan.requireZeroDataRetention === true ||
          effectiveTrustTier === "regulated" ||
          upstreamZdrTainted;
        const policyViolated = account
          ? (requireZdr && !account.zeroDataRetention) ||
            !account.allowedTrustTiers.includes(effectiveTrustTier)
          : false;
        const guardrailViolated =
          account && selected
            ? isStageBlockedByGuardrails(
                account,
                selectedPoolId,
                selected.belowQualityFloor === true,
                liveAccounts,
                guardrailRouterOpts,
                tickNow,
              )
            : false;

        const needsFreshPlan =
          !selected ||
          !account ||
          !isAccountActive(account) ||
          excludedAccountIds.includes(account.id) ||
          !account.models.includes(selected.modelId) ||
          account.unsupportedModels?.includes(selected.modelId) === true ||
          policyViolated ||
          guardrailViolated ||
          quotaExhausted ||
          isAccountUnavailable(account, liveAccounts, tickNow, {
            modelId: selected.modelId,
            poolId: selectedPoolId,
            respectPlanLimits: options.respectPlanLimits,
          }) ||
          account.activeTasks >= account.maxConcurrency;

        if (needsFreshPlan) {
          const planForReplan =
            requireZdr && !currentPlan.requireZeroDataRetention
              ? { ...currentPlan, requireZeroDataRetention: true }
              : currentPlan;
          currentPlan = replanRemainingNodes(
            planForReplan,
            buildPreserveIdsForReplan(nodeId),
            liveAccounts,
            {
              nowMs: tickNow,
              observations,
              customModelCatalog: customModels.models,
              customBenchmarkPriors: customModels.benchmarkPriors,
              workspaceId: resolvedWorkspaceId,
              trajectories: trajectoryTracker.forecastPool(liveAccounts, tickNow),
              providerHealthMultipliers: authBroker.getProviderHealthMultipliers(tickNow),
              quotaReservations,
              respectPlanLimits: options.respectPlanLimits,
              ...(options.allowedModels ? { allowedModels: options.allowedModels } : {}),
              ...guardrailRouterOpts,
              excludeAccountIdsByStage: { [nodeId]: excludedAccountIds },
            },
          );
          liveNode = currentPlan.nodes.find((n) => n.id === nodeId);
          selected = liveNode?.routing.selected ?? null;
          account = selected ? liveAccounts.find((a) => a.id === selected?.accountId) : undefined;
        }

        if (!liveNode || !selected || !account || !isAccountActive(account)) {
          const tempContention =
            activeDispatchedCount > 0 &&
            !waveAborted &&
            !options.signal?.aborted &&
            slotWaitRetries < maxSlotWaitRetries &&
            (liveNode?.routing.disqualified.some(
              (d) =>
                d.reasonCode === "concurrency_full" ||
                ((d.reasonCode === "burst_exhausted" ||
                  d.reasonCode === "guardrail_reserve_floor") &&
                  quotaReservations.activeCount(d.accountId, tickNow) > 0),
            ) ??
              false);
          if (tempContention) {
            slotWaitRetries += 1;
            await waitForSlotRelease(options.signal);
            if (waveAborted) {
              if (dispatchAttempts === 0) {
                return { ok: false };
              }
              break;
            }
            loop -= 1;
            continue;
          }
          if (waveAborted && dispatchAttempts === 0) {
            return { ok: false };
          }
          lastError = liveNode?.routing.explanation ?? "No eligible account for stage.";
          break;
        }

        lastAccountId = account.id;
        lastModelId = selected.modelId;

        let reviewedAuthorFamily: ModelFamily | undefined;
        let reviewedAuthorAccountId: string | undefined;
        if (liveNode.crossFamilyReviewOf) {
          const reviewedOutcome = outcomes.find(
            (o) => o.nodeId === liveNode.crossFamilyReviewOf && o.status === "completed",
          );
          const reviewedPlanNode = currentPlan.nodes.find(
            (n) => n.id === liveNode?.crossFamilyReviewOf,
          );
          reviewedAuthorAccountId =
            reviewedOutcome?.accountId ?? reviewedPlanNode?.routing.selected?.accountId;
          if (reviewedOutcome?.modelId) {
            reviewedAuthorFamily = lookupModelSpec(
              reviewedOutcome.modelId,
              customModels.models,
            ).family;
          } else if (reviewedPlanNode?.routing.selected?.family) {
            reviewedAuthorFamily = reviewedPlanNode.routing.selected.family;
          }
        }

        const reviewerFamily = lookupModelSpec(selected.modelId, customModels.models).family;
        // Sticky ZDR Hive records may ONLY enter a DAG stage when the stage/plan enforces ZDR
        // end-to-end AND the selected account is ZDR-capable, preventing ZDR taint laundering
        // into downstream non-ZDR stages or non-ZDR blackboard captures.
        const allowZdrHiveRecords = requireZdr && account.zeroDataRetention;
        let hiveHits: HiveSearchHit[] | undefined;
        let preFilteredIsolationCount = 0;
        let preFilteredTrustCount = 0;
        if (hiveStore && resolvedWorkspaceId) {
          try {
            const stageRef = liveNode;
            const reviewerAccId = account.id;
            hiveHits = hiveStore.query({
              workspaceId: resolvedWorkspaceId,
              query: `${currentPlan.goal} ${liveNode.title} ${liveNode.description}`,
              maxTrustTier: effectiveTrustTier,
              allowZeroDataRetention: true,
              includeStale: true,
              includeQuarantined: false,
              filter: (rec) => {
                if (
                  !allowZdrHiveRecords &&
                  (rec.requireZeroDataRetention === true || rec.trustTier === "regulated")
                ) {
                  preFilteredTrustCount += 1;
                  return false;
                }
                if (
                  stageRef.crossFamilyReviewOf &&
                  isIsolatedFromAdversarialReview(
                    rec,
                    stageRef,
                    runId,
                    reviewedAuthorFamily,
                    reviewedAuthorAccountId,
                    reviewerFamily,
                    reviewerAccId,
                  )
                ) {
                  preFilteredIsolationCount += 1;
                  return false;
                }
                return true;
              },
              limit: 16,
              nowMs: tickNow,
            });
          } catch {
            hiveHits = undefined;
          }
        }

        const coordScopeKey = `${liveNode.taskClass}:${allowZdrHiveRecords ? "zdr" : "std"}`;
        const prevCoordCursor = coordCursorByScope.get(coordScopeKey) ?? 0;
        let peerLeases: HiveScopeLease[] | undefined;
        let unreadSignals: HiveSignal[] | undefined;
        let polledDeltaCursor = prevCoordCursor;
        if (coordinationStore && resolvedWorkspaceId && !liveNode.crossFamilyReviewOf) {
          try {
            const delta = coordinationStore.pollDelta({
              workspaceId: resolvedWorkspaceId,
              agentId: `dag:${runId}:${liveNode.id}`,
              role: liveNode.taskClass,
              sinceSeq: prevCoordCursor,
              maxTrustTier: effectiveTrustTier,
              allowZeroDataRetention: allowZdrHiveRecords,
              includeQuarantined: false,
              limit: 8,
              nowMs: tickNow,
            });
            peerLeases = delta.activePeerLeases;
            unreadSignals = delta.signals;
            polledDeltaCursor = delta.cursor;
          } catch {
            // Best-effort peer coordination delta; never block stage dispatch.
          }
        }

        const compiled = compileStageContext({
          goal: currentPlan.goal,
          runId,
          stage: liveNode,
          targetModelId: selected.modelId,
          reviewerAccountId: account.id,
          trustTier: effectiveTrustTier,
          accountZeroDataRetention: allowZdrHiveRecords,
          customModelCatalog: customModels.models,
          dependencies: liveNode.dependsOn.map((dep) => {
            const depOutcome = outcomes.find((o) => o.nodeId === dep && o.status === "completed");
            return {
              nodeId: dep,
              output: Object.hasOwn(outputsByNode, dep)
                ? (outputsByNode[dep] ?? "(empty)")
                : "(empty)",
              authorModelId: depOutcome?.modelId,
              authorFamily: depOutcome?.modelId
                ? lookupModelSpec(depOutcome.modelId, customModels.models).family
                : undefined,
            };
          }),
          hiveHits,
          peerLeases,
          unreadSignals,
          reviewedAuthorFamily,
          reviewedAuthorAccountId,
          tokenBudget: options.contextTokenBudget,
        });
        const stagePrompt = compiled.prompt;
        const stageZdrTainted = requireZdr || compiled.includedZeroDataRetentionRecord === true;
        lastStageZdrTainted = stageZdrTainted;
        lastCompiledMeta = {
          estimatedTokens: compiled.estimatedTokens,
          tokenBudget: compiled.tokenBudget,
          includedRecordIds: compiled.includedRecordIds,
          compactedDependencies: compiled.compactedDependencies,
          excludedForIsolationCount: compiled.excludedForIsolationCount + preFilteredIsolationCount,
          excludedForTrustTierCount: compiled.excludedForTrustTierCount + preFilteredTrustCount,
          adversarialIsolationActive: compiled.adversarialIsolationActive,
          ...(stageZdrTainted ? { zdrTainted: true } : {}),
        };

        account.activeTasks += 1;
        activeDispatchedCount += 1;
        const dispatchPoolId = selected.poolId ?? resolveModelQuotaPool(account, selected.modelId);
        const dispatchFamily = lookupModelSpec(selected.modelId, customModels.models).family;
        const emitStageEvent = (ev: DagStageLifecycleEvent) => {
          if (!options.onStageEvent) return;
          try {
            options.onStageEvent(ev);
          } catch {
            // Observer errors must never break DAG execution.
          }
        };
        emitStageEvent({
          kind: "stage_routed",
          node: liveNode,
          account,
          modelId: selected.modelId,
          family: dispatchFamily,
          poolId: dispatchPoolId,
          attempt: dispatchAttempts + 1,
        });
        let stageReservation: ReturnType<QuotaReservationBook["reserveForTaskWeight"]> | null =
          null;
        let result: AdapterExecutionResult | null = null;
        let abortedDuringPacing = false;
        let cancelledByWaveAbort = false;
        let skippedAfterWake = false;
        let dispatchStartedMs = 0;
        let beforeHookRan = false;
        const hookCtx = {
          node: liveNode,
          account,
          modelId: selected.modelId,
          family: dispatchFamily,
          poolId: dispatchPoolId,
          attempt: dispatchAttempts + 1,
        };

        try {
          stageReservation =
            account.quota.windows.length > 0
              ? quotaReservations.reserveForTaskWeight(
                  account.id,
                  liveNode.weight,
                  300_000,
                  tickNow,
                  dispatchPoolId,
                )
              : null;
          let pacingFailed = false;
          try {
            await pacer.waitForSlot(account, wavePacingSignal);
          } catch (err) {
            if (options.signal?.aborted) {
              lastError = err instanceof Error ? err.message : String(err);
              abortedDuringPacing = true;
            } else if (waveAborted) {
              cancelledByWaveAbort = true;
            } else {
              // Pacer reset (not a caller or wave abort): retry the stage within its attempt budget,
              // matching the gateway, instead of failing the whole run.
              lastError = err instanceof Error ? err.message : String(err);
              pacingFailed = true;
            }
          }

          if (!abortedDuringPacing && !cancelledByWaveAbort && !pacingFailed && !waveAborted) {
            const wakeNow = nowFn();
            const wakeLiveAccounts = getLiveAccounts();
            const wakeGuardrailRouterOpts = resolveDagGuardrailRouterOptions(wakeNow);
            const wakeGuardrailBlocked = isStageBlockedByGuardrails(
              account,
              dispatchPoolId,
              selected.belowQualityFloor === true,
              wakeLiveAccounts,
              wakeGuardrailRouterOpts,
              wakeNow,
              false,
            );
            if (
              !isAccountActive(account) ||
              wakeGuardrailBlocked ||
              isAccountUnavailable(account, wakeLiveAccounts, wakeNow, {
                modelId: selected.modelId,
                poolId: dispatchPoolId,
                respectPlanLimits: options.respectPlanLimits,
              })
            ) {
              skippedAfterWake = true;
              if (!wakeGuardrailBlocked && (!isAccountActive(account) || !dispatchPoolId)) {
                excludedAccountIds.push(account.id);
              }
              lastError = wakeGuardrailBlocked
                ? `Account '${account.id}' became blocked by guardrails while waiting for pacing slot.`
                : `Account '${account.id}' became unavailable while waiting for pacing slot.`;
            } else {
              dispatchAttempts += 1;
              hookCtx.attempt = dispatchAttempts;
              dispatchStartedMs = wakeNow;
              if (options.onBeforeStageDispatch) {
                await options.onBeforeStageDispatch(hookCtx);
                beforeHookRan = true;
              }
              emitStageEvent({
                kind: "stage_started",
                node: liveNode,
                account,
                modelId: selected.modelId,
                family: dispatchFamily,
                poolId: dispatchPoolId,
                attempt: dispatchAttempts,
              });
              try {
                if (options.onStageEvent) {
                  let chunkIndex = 0;
                  const stageNodeRef = liveNode;
                  const stageAccRef = account;
                  const stageModelRef = selected.modelId;
                  result = await options.adapters.completeStream(
                    account,
                    {
                      model: selected.modelId,
                      messages: [{ role: "user", content: stagePrompt }],
                    },
                    {
                      onDelta: (delta) => {
                        emitStageEvent({
                          kind: "stage_delta",
                          node: stageNodeRef,
                          account: stageAccRef,
                          modelId: stageModelRef,
                          delta,
                          chunkIndex,
                        });
                        chunkIndex += 1;
                      },
                    },
                    options.signal,
                  );
                } else {
                  result = await options.adapters.complete(
                    account,
                    {
                      model: selected.modelId,
                      messages: [{ role: "user", content: stagePrompt }],
                    },
                    options.signal,
                  );
                }
              } catch (err) {
                result = {
                  ok: false,
                  error: {
                    accountId: account.id,
                    provider: account.provider,
                    modelId: selected.modelId,
                    aborted: options.signal?.aborted === true,
                    message: err instanceof Error ? err.message : String(err),
                  },
                };
              }
            }
          } else if (!abortedDuringPacing && !pacingFailed && waveAborted) {
            cancelledByWaveAbort = true;
          }
        } finally {
          if (beforeHookRan && options.onAfterStageDispatch) {
            try {
              await options.onAfterStageDispatch(hookCtx);
            } catch {
              // Cleanup hook errors must never leak reservations or activeTasks.
            }
          }
          if (stageReservation) quotaReservations.release(stageReservation.id);
          account.activeTasks = Math.max(0, account.activeTasks - 1);
          activeDispatchedCount = Math.max(0, activeDispatchedCount - 1);
        }

        if (abortedDuringPacing) {
          abortWave();
          emitStageEvent({
            kind: "stage_failed",
            node: liveNode,
            accountId: account.id,
            modelId: selected.modelId,
            error: lastError,
            attempts: dispatchAttempts,
            aborted: true,
          });
          outcomes.push({
            nodeId,
            status: "failed",
            attempts: dispatchAttempts,
            error: lastError,
            ...(lastCompiledMeta ? { compiledContext: lastCompiledMeta } : {}),
          });
          return { ok: false };
        }

        if (cancelledByWaveAbort) {
          if (dispatchAttempts === 0) {
            return { ok: false };
          }
          break;
        }

        if (skippedAfterWake || !result) {
          notifySlotWaiters();
          continue;
        }

        const completedNow = nowFn();

        if (result.ok) {
          if (!liveNode.crossFamilyReviewOf && unreadSignals !== undefined) {
            const includedSeqs = compiled.includedSignalSeqs ?? [];
            let consumedCursor = prevCoordCursor;
            if (unreadSignals.length === 0) {
              consumedCursor = polledDeltaCursor;
            } else if (includedSeqs.length >= unreadSignals.length) {
              consumedCursor = polledDeltaCursor;
            } else if (includedSeqs.length > 0) {
              consumedCursor = Math.max(...includedSeqs);
            }
            const currentCursor = coordCursorByScope.get(coordScopeKey) ?? 0;
            if (consumedCursor > currentCursor) {
              coordCursorByScope.set(coordScopeKey, consumedCursor);
            }
          }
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
                  taskClass: liveNode.taskClass,
                  promptTokens: result.response.usage.promptTokens,
                  completionTokens: result.response.usage.completionTokens,
                  nowMs: completedNow,
                }),
              );
            } catch {
              // A ledger write failure must not fail a stage that already completed.
            }
          }
          const verified = options.verifyStage
            ? await options.verifyStage(liveNode, result.response.content)
            : true;
          const obsNowIso = new Date(completedNow).toISOString();
          const stageLatencyMs =
            dispatchStartedMs > 0 ? Math.max(1, completedNow - dispatchStartedMs) : undefined;
          const obsExtra = {
            ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
            ...(stageLatencyMs !== undefined ? { latencyMs: stageLatencyMs } : {}),
            tokensUsed: result.response.usage.totalTokens,
          };
          await recordStageObservationSerialized(
            nodeId,
            selected.modelId,
            liveNode.taskClass,
            verified,
            obsNowIso,
            obsExtra,
          );

          if (!verified) {
            abortWave();
            lastError = `Stage '${nodeId}' output failed verification check.`;
            emitStageEvent({
              kind: "stage_failed",
              node: liveNode,
              accountId: account.id,
              modelId: selected.modelId,
              error: lastError,
              attempts: dispatchAttempts,
              aborted: false,
            });
            outcomes.push({
              nodeId,
              status: "failed",
              accountId: account.id,
              modelId: selected.modelId,
              attempts: dispatchAttempts,
              output: result.response.content,
              error: lastError,
              ...(lastCompiledMeta ? { compiledContext: lastCompiledMeta } : {}),
            });
            const handoffCapsule = await recordStageFailureToHive({
              node: liveNode,
              error: lastError,
              accountId: account.id,
              modelId: selected.modelId,
              requireZdr: stageZdrTainted,
              atMs: completedNow,
            });
            return { ok: false, ...(handoffCapsule ? { handoffCapsule } : {}) };
          }

          outputsByNode[nodeId] = result.response.content;
          if (stageZdrTainted) {
            zdrTaintedNodes.add(nodeId);
          }
          completedIds.add(nodeId);
          outcomes.push({
            nodeId,
            status: "completed",
            accountId: account.id,
            modelId: selected.modelId,
            attempts: dispatchAttempts,
            output: result.response.content,
            ...(lastCompiledMeta ? { compiledContext: lastCompiledMeta } : {}),
          });
          emitStageEvent({
            kind: "stage_completed",
            node: liveNode,
            account,
            modelId: selected.modelId,
            family: dispatchFamily,
            poolId: dispatchPoolId,
            output: result.response.content,
            usage: result.response.usage,
            durationMs: Math.max(0, completedNow - dispatchStartedMs),
            attempts: dispatchAttempts,
          });
          if (!waveAborted) {
            persistRun("running");
          }
          notifySlotWaiters();

          if (hiveStore && resolvedWorkspaceId && captureToBlackboard && !hivePersistFailed) {
            try {
              const recordKind =
                liveNode.taskClass === "architecture_planning" ? "interface_contract" : "fact";
              const posted = await hiveStore.post(
                {
                  workspaceId: resolvedWorkspaceId,
                  scope: "blackboard",
                  kind: recordKind,
                  title: `Stage '${liveNode.id}' (${liveNode.title})`.slice(0, 140),
                  summary: redactPotentialSecrets(result.response.content).slice(0, 1200),
                  tags: ["dag", liveNode.id, liveNode.taskClass],
                  trustTier: effectiveTrustTier,
                  requireZeroDataRetention: stageZdrTainted,
                  verificationStatus: options.verifyStage ? "verified" : "unverified",
                  provenance: {
                    origin: "dag",
                    runId,
                    stageId: liveNode.id,
                    accountId: account.id,
                    modelId: selected.modelId,
                    modelFamily: lookupModelSpec(selected.modelId, customModels.models).family,
                  },
                },
                completedNow,
              );
              if (coordinationStore) {
                await coordinationStore.emitSignal(
                  {
                    workspaceId: resolvedWorkspaceId,
                    kind:
                      liveNode.taskClass === "architecture_planning"
                        ? "contract_ready"
                        : "verification_result",
                    origin: "dag",
                    fromAgentId: `dag:${runId}:${liveNode.id}`,
                    fromRole: liveNode.taskClass,
                    fromModelFamily: lookupModelSpec(selected.modelId, customModels.models).family,
                    runId,
                    stageId: liveNode.id,
                    refRecordId: posted.record.id,
                    idempotencyKey: `${runId}:${liveNode.id}:completed`,
                    trustTier: effectiveTrustTier,
                    requireZeroDataRetention: stageZdrTainted,
                    summary: `Stage '${liveNode.id}' (${liveNode.title}) completed (${selected.modelId}).`,
                  },
                  completedNow,
                );
              }
            } catch {
              hivePersistFailed = true;
            }
          }

          succeeded = true;
          break;
        }

        if (result.error.aborted || options.signal?.aborted) {
          abortWave();
          emitStageEvent({
            kind: "stage_failed",
            node: liveNode,
            accountId: account.id,
            modelId: selected.modelId,
            error: result.error.message,
            attempts: dispatchAttempts,
            aborted: true,
          });
          outcomes.push({
            nodeId,
            status: "failed",
            attempts: dispatchAttempts,
            error: result.error.message,
            ...(lastCompiledMeta ? { compiledContext: lastCompiledMeta } : {}),
          });
          return { ok: false };
        }

        const stillActive = isAccountActive(account);
        const { failover, failedPoolId, poolScopedOnly } = stillActive
          ? recordFailoverWithDualPoolAwareness({
              authBroker,
              account,
              error: result.error,
              modelId: selected.modelId,
              weight: liveNode.weight,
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
              failedPoolId: dispatchPoolId,
              poolScopedOnly: false,
            };
        lastError = failover.summary;

        if (waveAborted || failover.action === "compact_or_fail_fast") {
          break;
        }

        emitStageEvent({
          kind: "stage_failover",
          node: liveNode,
          account,
          modelId: selected.modelId,
          poolId: failedPoolId ?? dispatchPoolId,
          errorClass: failover.errorClass,
          reason: failover.summary,
          attempt: dispatchAttempts,
        });

        if (failover.action !== "reroute_capable_model" && !poolScopedOnly) {
          excludedAccountIds.push(account.id);
        }

        if (loop < maxLoops) {
          const planForErrorReplan =
            (requireZdr || stageZdrTainted) && !currentPlan.requireZeroDataRetention
              ? { ...currentPlan, requireZeroDataRetention: true }
              : currentPlan;
          const replanPool = getLiveAccounts();
          const errorGuardrailRouterOpts = resolveDagGuardrailRouterOptions(completedNow);
          currentPlan = replanRemainingNodes(
            planForErrorReplan,
            buildPreserveIdsForReplan(nodeId),
            replanPool,
            {
              nowMs: completedNow,
              observations,
              customModelCatalog: customModels.models,
              customBenchmarkPriors: customModels.benchmarkPriors,
              workspaceId: resolvedWorkspaceId,
              trajectories: trajectoryTracker.forecastPool(replanPool, completedNow),
              providerHealthMultipliers: authBroker.getProviderHealthMultipliers(completedNow),
              quotaReservations,
              respectPlanLimits: options.respectPlanLimits,
              ...(options.allowedModels ? { allowedModels: options.allowedModels } : {}),
              ...errorGuardrailRouterOpts,
              excludeAccountIdsByStage: { [nodeId]: excludedAccountIds },
            },
          );
          notifySlotWaiters();
        }
      }

      if (!succeeded) {
        if (waveAborted && dispatchAttempts === 0) {
          return { ok: false };
        }
        abortWave();
        if (options.onStageEvent) {
          try {
            options.onStageEvent({
              kind: "stage_failed",
              node,
              accountId: lastAccountId,
              modelId: lastModelId,
              error: lastError,
              attempts: dispatchAttempts,
              aborted: options.signal?.aborted === true,
            });
          } catch {
            // Observer errors must never mask stage outcomes.
          }
        }
        outcomes.push({
          nodeId,
          status: dispatchAttempts === 0 ? "unassigned" : "failed",
          attempts: dispatchAttempts,
          error: lastError,
          ...(lastCompiledMeta ? { compiledContext: lastCompiledMeta } : {}),
        });
        const handoffCapsule = await recordStageFailureToHive({
          node,
          error: lastError,
          accountId: lastAccountId,
          modelId: lastModelId,
          requireZdr: lastStageZdrTainted || upstreamZdrTainted,
          atMs: nowFn(),
        });
        return { ok: false, ...(handoffCapsule ? { handoffCapsule } : {}) };
      }

      return { ok: true };
    } catch (err) {
      abortWave();
      throw err;
    } finally {
      inFlightNodeIds.delete(nodeId);
      notifySlotWaiters();
    }
  };

  try {
    for (let wave = 0; wave <= maxDepth; wave += 1) {
      const pendingWaveNodeIds = currentPlan.nodes
        .filter((n) => depths.get(n.id) === wave && !completedIds.has(n.id))
        .map((n) => n.id);
      if (pendingWaveNodeIds.length === 0) continue;

      // Check human approval gates deterministically before launching parallel siblings in this wave.
      for (const nodeId of pendingWaveNodeIds) {
        const node = currentPlan.nodes.find((n) => n.id === nodeId);
        if (!node || !node.requiresHumanApproval) continue;
        const digest = computeApprovalDigest(currentPlan, node, outputsByNode);
        if (!options.approvedDigests?.has(digest)) {
          outcomes.push({
            nodeId: node.id,
            status: "awaiting_approval",
            attempts: 0,
            approvalDigest: digest,
          });
          persistRun("paused_for_approval");
          return {
            runId,
            planId: currentPlan.planId,
            ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
            status: "paused_for_approval",
            plan: currentPlan,
            outcomes,
            updatedObservations: observations,
          };
        }
      }

      const workerCount = Math.min(maxParallelStages, pendingWaveNodeIds.length);
      if (options.onStageEvent) {
        try {
          options.onStageEvent({
            kind: "wave_started",
            wave,
            nodeIds: [...pendingWaveNodeIds],
          });
        } catch {
          // Observer errors must never break wave execution.
        }
      }
      let cursor = 0;
      let waveFailed = false;
      let firstThrownError: unknown;
      let hasThrownError = false;
      let firstFailureCapsule: HandoffCapsule | undefined;

      const wavePacingAbort = new AbortController();
      const onCallerAbort = () => wavePacingAbort.abort();
      if (options.signal?.aborted) {
        wavePacingAbort.abort();
      } else {
        options.signal?.addEventListener("abort", onCallerAbort, { once: true });
      }
      const abortWave = (): void => {
        waveAborted = true;
        if (!wavePacingAbort.signal.aborted) {
          wavePacingAbort.abort();
        }
        notifySlotWaiters();
      };

      const runWorker = async (): Promise<void> => {
        while (!waveFailed && !waveAborted) {
          const nextIdx = cursor;
          if (nextIdx >= pendingWaveNodeIds.length) break;
          cursor += 1;
          const stageId = pendingWaveNodeIds[nextIdx];
          if (!stageId) break;
          try {
            const res = await executeSingleStage(
              stageId,
              pendingWaveNodeIds.length,
              wavePacingAbort.signal,
              abortWave,
            );
            if (!res.ok) {
              if (!firstFailureCapsule && res.handoffCapsule) {
                firstFailureCapsule = res.handoffCapsule;
              }
              waveFailed = true;
              abortWave();
            }
          } catch (err) {
            if (!hasThrownError) {
              firstThrownError = err;
              hasThrownError = true;
            }
            waveFailed = true;
            abortWave();
          }
        }
      };

      try {
        if (workerCount <= 1) {
          await runWorker();
        } else {
          await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        }
      } finally {
        options.signal?.removeEventListener("abort", onCallerAbort);
      }

      if (hasThrownError) {
        throw firstThrownError;
      }

      if (waveFailed) {
        persistRun("failed");
        return {
          runId,
          planId: currentPlan.planId,
          ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
          status: "failed",
          plan: currentPlan,
          outcomes,
          updatedObservations: observations,
          ...(firstFailureCapsule ? { handoffCapsule: firstFailureCapsule } : {}),
        };
      }
    }
  } catch (err) {
    persistRun("failed");
    throw err;
  }

  persistRun("completed");

  let consolidation: ConsolidationReport | undefined;
  if (options.consolidateOnComplete && hiveStore && resolvedWorkspaceId && !hivePersistFailed) {
    const mode =
      typeof options.consolidateOnComplete === "string" ? options.consolidateOnComplete : "auto";
    const finalTrustTier = currentPlan.trustTier ?? "private";
    const finalRequireZdr =
      currentPlan.requireZeroDataRetention === true ||
      finalTrustTier === "regulated" ||
      zdrTaintedNodes.size > 0;
    try {
      consolidation = await consolidateHiveMemory({
        workspaceId: resolvedWorkspaceId,
        hiveStore,
        store: options.store,
        repoDir: options.cwd,
        mode,
        maxTrustTier: finalTrustTier,
        requireZeroDataRetention: finalRequireZdr,
        accounts: getLiveAccounts(),
        authBroker,
        quotaReservations,
        nowMs: nowFn(),
        signal: options.signal,
        completer: async (accountId, modelId, messages, sig) => {
          const acc = getLiveAccounts().find((a) => a.id === accountId);
          if (!acc || !isAccountActive(acc)) {
            return { ok: false, error: `Account '${accountId}' not found.` };
          }
          if (acc.activeTasks >= acc.maxConcurrency) {
            return { ok: false, error: `Account '${accountId}' is at concurrency capacity.` };
          }
          const startMs = nowFn();
          const poolId = resolveModelQuotaPool(acc, modelId);
          acc.activeTasks += 1;
          let consRes: ReturnType<QuotaReservationBook["reserveForTaskWeight"]> | null = null;
          try {
            consRes =
              acc.quota.windows.length > 0
                ? quotaReservations.reserveForTaskWeight(acc.id, "light", 300_000, startMs, poolId)
                : null;
            await pacer.waitForSlot(acc, sig);
            if (
              !isAccountActive(acc) ||
              isAccountUnavailable(acc, getLiveAccounts(), nowFn(), {
                modelId,
                poolId,
                respectPlanLimits: options.respectPlanLimits,
              })
            ) {
              return { ok: false, error: `Account '${accountId}' became unavailable.` };
            }
            const res = await options.adapters.complete(acc, { model: modelId, messages }, sig);
            const doneMs = nowFn();
            if (res.ok) {
              if (isAccountActive(acc)) {
                authBroker.recordSuccess(acc, doneMs);
                if (res.response.updatedQuota) {
                  acc.quota = mergeQuotaSnapshot(acc.quota, res.response.updatedQuota);
                  trajectoryTracker.recordSnapshot(acc.id, res.response.updatedQuota, doneMs);
                }
              }
              return {
                ok: true,
                content: res.response.content,
                promptTokens: res.response.usage.promptTokens,
                completionTokens: res.response.usage.completionTokens,
              };
            }
            if (isAccountActive(acc)) {
              recordFailoverWithDualPoolAwareness({
                authBroker,
                account: acc,
                error: { ...res.error, modelId: res.error.modelId ?? modelId },
                modelId,
                weight: "light",
                nowMs: doneMs,
                trajectoryTracker,
              });
            }
            return { ok: false, error: res.error.message };
          } catch (e) {
            return { ok: false, error: e instanceof Error ? e.message : String(e) };
          } finally {
            if (consRes) quotaReservations.release(consRes.id);
            acc.activeTasks = Math.max(0, acc.activeTasks - 1);
          }
        },
      });
    } catch {
      // Post-DAG consolidation is best-effort and must never fail a completed DAG run.
    }
  }

  return {
    runId,
    planId: currentPlan.planId,
    ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
    status: "completed",
    plan: currentPlan,
    outcomes,
    updatedObservations: observations,
    ...(consolidation ? { consolidation } : {}),
  };
}

/**
 * Loads a persisted DAG run from HeadraceStore under a cross-process lock,
 * verifies the exact SHA-256 approval digest for its pending human approval
 * gate, and resumes execution without re-running completed upstream stages.
 */
export async function approveAndResumeDagRun(
  store: HeadraceStore,
  runId: string,
  approvalDigest: string,
  options: Omit<ExecuteDagOptions, "runId" | "store" | "resumeFrom" | "approvedDigests">,
): Promise<DagExecutionReport> {
  return withRunLock(store, runId, async () => {
    const existing = store.loadDagRun(runId);
    if (!existing) {
      throw new Error(`Persisted DAG run '${runId}' not found.`);
    }
    if (existing.status !== "paused_for_approval") {
      throw new Error(
        `DAG run '${runId}' is in status '${existing.status}' and is not awaiting human approval.`,
      );
    }
    const pending = existing.outcomes.find((o) => o.status === "awaiting_approval");
    if (!pending?.approvalDigest) {
      throw new Error(`DAG run '${runId}' has no pending approval digest.`);
    }
    if (pending.approvalDigest !== approvalDigest.trim()) {
      throw new Error(
        `Approval digest mismatch for run '${runId}' stage '${pending.nodeId}'. Check it with 'headrace runs show ${runId}'.`,
      );
    }

    const approvedSet = new Set<string>([...existing.approvedDigests, pending.approvalDigest]);
    return executeComposedPlan(existing.plan, {
      ...options,
      workspaceId: options.workspaceId ?? existing.workspaceId,
      runId: existing.runId,
      store,
      createdAt: existing.createdAt,
      resumeFrom: { outcomes: existing.outcomes },
      approvedDigests: approvedSet,
    });
  });
}

/** Run IDs currently executing in this process (guards same-process double execution). */
const activeRunIds = new Set<string>();

/**
 * Run locks must outlive long runs: a holder's lock is only reclaimed early when its PID is
 * dead (vaultLock's dead-PID check) or, with `--force`, when that PID is proven to have been
 * reused by a process started after the lock was taken; never merely because a run is long.
 */
const RUN_LOCK_OPTIONS = { staleMs: 7 * 24 * 60 * 60 * 1000 };

/** Margin a PID's start time must exceed the recorded event by to count as reused. */
const PID_REUSE_MARGIN_MS = 2_000;

/** Parses `ps -o etime=` output (`[[dd-]hh:]mm:ss`) into whole seconds. */
export function parsePsElapsedSeconds(text: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  const total =
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3_600 +
    Number(minutes) * 60 +
    Number(seconds);
  return Number.isFinite(total) ? total : null;
}

/**
 * Start time of a local process in epoch ms, or null if it cannot be determined. Used only to
 * prove that a PID was reused (its current process started after the recorded event).
 *
 * On Linux it is read from /proc (see {@link parseProcStartMs}). `self` reads /proc/self, which
 * is always this process even when /proc belongs to another PID namespace; other PIDs are read
 * only when /proc is this namespace's, else the result is null (no `ps`, which reads the same
 * /proc). On other platforms it is derived from the process's elapsed run time (`ps -o etime=`)
 * rather than its printed start
 * date, so no time-zone or locale interpretation is involved. `now` is read before `ps` runs and
 * `etime` truncates to whole seconds, so the `ps` result is never earlier than the true start
 * minus the spawn latency and never more than 1s later than it; the /proc result is up to 1s
 * early and never late. Both errors stay inside the 2s reuse margin.
 */
function processStartTimeMs(pid: number, opts: { self?: boolean } = {}): number | null {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    // /proc/<pid> is trusted only if /proc is this PID namespace's (/proc/self resolves to this
    // process's own PID): a parent namespace's procfs shows this process under another number,
    // and /proc/<pid> there is an unrelated process. `ps` reads the same /proc, so there is no
    // fallback either. /proc/self itself is always this process, so it needs no such check.
    if (!opts.self && !procIsThisPidNamespace()) return null;
    const fromProc = linuxProcStartMs(opts.self ? "self" : pid);
    // For this process, an unusable /proc/self entry (unparseable, or a start in the future)
    // is not second-guessed with `ps`, which reads the same kernel data: fail closed.
    if (fromProc !== null || opts.self) return fromProc;
  }
  const nowMs = Date.now();
  const res = spawnSync(
    fs.existsSync("/bin/ps") ? "/bin/ps" : "ps",
    ["-o", "etime=", "-p", String(pid)],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C", LANG: "C" },
      timeout: 5_000,
    },
  );
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  const elapsedSec = parsePsElapsedSeconds(res.stdout);
  return elapsedSec === null ? null : nowMs - elapsedSec * 1_000;
}

/**
 * Computes a Linux process's start time from `/proc/<pid>/stat` (field 22, clock ticks since
 * boot; USER_HZ is 100 on Linux) and the boot time in `/proc/stat` (`btime`, whole seconds,
 * truncated, so the result is at most 1s early and never late). Null if unparseable.
 */
export function parseProcStartMs(pidStatText: string, procStatText: string): number | null {
  const close = pidStatText.lastIndexOf(")");
  if (close < 0) return null;
  // Fields after "(comm)" start at field 3 (state); starttime is field 22.
  const fields = pidStatText
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const startTicks = Number(fields[19]);
  const btimeLine = procStatText.split("\n").find((line) => line.startsWith("btime "));
  const btimeSec = Number(btimeLine?.slice("btime ".length).trim());
  if (!Number.isSafeInteger(startTicks) || startTicks < 0) return null;
  if (!Number.isSafeInteger(btimeSec) || btimeSec <= 0) return null;
  return btimeSec * 1_000 + startTicks * 10;
}

/** Linux: whether the mounted /proc belongs to this process's PID namespace. */
function procIsThisPidNamespace(): boolean {
  try {
    return fs.readlinkSync("/proc/self") === String(process.pid);
  } catch {
    return false;
  }
}

/**
 * Rejects a computed start time that lies in the future: the inputs do not match (e.g. a
 * different USER_HZ or a virtualised btime), so refuse rather than report a late start.
 */
export function plausibleStartMs(startMs: number | null, nowMs: number): number | null {
  return startMs !== null && startMs <= nowMs ? startMs : null;
}

/** Linux only: start time from /proc, so recovery works in images without `ps`. */
function linuxProcStartMs(pid: number | "self"): number | null {
  try {
    const startMs = parseProcStartMs(
      fs.readFileSync(`/proc/${pid}/stat`, "utf8"),
      fs.readFileSync("/proc/stat", "utf8"),
    );
    return plausibleStartMs(startMs, Date.now());
  } catch {
    return null;
  }
}

let cachedOwnStartMs: number | undefined;

/** Where this process's own start time comes from on this platform, for error messages. */
const OWN_START_SOURCE_HINT =
  process.platform === "linux"
    ? "is /proc/self readable?"
    : process.platform === "win32"
      ? "process start times are not supported on Windows"
      : "is `ps` available?";

/**
 * This process's start time, measured like any other PID's (/proc on Linux, else `ps -o
 * etime=`; both keep counting across system suspend). On macOS it falls back to
 * `process.uptime()`, which is process-wide (also in worker threads) and counts sleep there;
 * on Linux that clock excludes suspend, so there is no fallback and an unknown start is null.
 * Only measured values are cached.
 */
function ownProcessStartMs(): number | null {
  if (cachedOwnStartMs !== undefined) return cachedOwnStartMs;
  const measured = processStartTimeMs(process.pid, { self: true });
  if (measured !== null) {
    cachedOwnStartMs = measured;
    return measured;
  }
  return process.platform === "darwin" ? Date.now() - process.uptime() * 1_000 : null;
}

type PidReuseVerdict = { reused: true } | { reused: false; reason: string };

/**
 * Whether `pid` provably no longer belongs to the process that recorded it at `recordedAtMs`:
 * it is dead, it is this process (a restarted container reusing the PID while this process is
 * not running the run), or its current process started after the record. An unknown start time
 * is "not proven", so `--force` fails closed.
 */
function pidReuseVerdict(
  pid: number | undefined,
  recordedAtMs: number,
  recordedEvent = "the lock was taken",
): PidReuseVerdict {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return { reused: true };
  if (pid === process.pid) {
    // A restarted container can hand this process the PID of a crashed one; that record was
    // written before this process started. A record written after this process started came
    // from inside this process (another worker thread or module copy) and may be live.
    const ownStartMs = ownProcessStartMs();
    if (ownStartMs === null) {
      return {
        reused: false,
        reason: `the record carries this process's PID (${pid}) and this process's start time could not be determined (${OWN_START_SOURCE_HINT})`,
      };
    }
    if (Number.isFinite(recordedAtMs) && recordedAtMs < ownStartMs - PID_REUSE_MARGIN_MS) {
      return { reused: true };
    }
    return {
      reused: false,
      reason: `the record was written by this process (${pid}) since it started, possibly from another thread`,
    };
  }
  if (!isLocalPidAlive(pid)) return { reused: true };
  if (!Number.isFinite(recordedAtMs)) {
    return { reused: false, reason: `process ${pid} is alive and the record has no usable time` };
  }
  const startedAt = processStartTimeMs(pid);
  if (startedAt === null) {
    return {
      reused: false,
      reason: `process ${pid} is alive and its start time could not be determined`,
    };
  }
  if (startedAt > recordedAtMs + PID_REUSE_MARGIN_MS) return { reused: true };
  return {
    reused: false,
    reason: `process ${pid} is alive and has been running since before ${recordedEvent}`,
  };
}

/**
 * For `--force`: removes the run's lock file only if its holder PID was provably reused since
 * the lock was taken, then lets the normal lock acquisition proceed. The removal goes through
 * vaultLock's guarded compare-and-unlink, so a live holder, or a holder that replaced the
 * inspected lock in the meantime, is never removed.
 */
function takeOverReusedRunLock(store: HeadraceStore, runId: string): void {
  let refusal: string | undefined;
  let heldHere = false;
  try {
    reclaimVaultLockIf(store.locksDir, `dag-run-${runId}`, (record) => {
      const verdict = pidReuseVerdict(record.pid, record.acquiredAtMs);
      if (!verdict.reused) {
        refusal = verdict.reason;
        heldHere = record.pid === process.pid;
      }
      return verdict.reused;
    });
  } catch (err) {
    throw new Error(
      `Cannot inspect the lock for DAG run '${runId}': ${(err as Error).message.replace(/\.$/, "")}. Remove it manually only if no Headrace process is running this run.`,
    );
  }
  if (refusal) {
    throw new Error(
      heldHere
        ? `DAG run '${runId}' may still be executing in this process (${refusal}); refusing --force.`
        : `DAG run '${runId}' is held by a live process (${refusal}); refusing --force. Stop that process first.`,
    );
  }
}

/** PID recorded in a run's lock file, if it can be read. */
function runLockHolderPid(store: HeadraceStore, runId: string): number | undefined {
  return peekVaultLockRecord(store.locksDir, `dag-run-${runId}`)?.pid;
}

async function withRunLock<T>(
  store: HeadraceStore,
  runId: string,
  fn: () => Promise<T>,
  opts: { force?: boolean } = {},
): Promise<T> {
  if (activeRunIds.has(runId)) {
    throw new Error(`DAG run '${runId}' is already executing in this process.`);
  }
  activeRunIds.add(runId);
  try {
    if (opts.force) {
      takeOverReusedRunLock(store, runId);
    }
    return await withVaultLock(store.locksDir, `dag-run-${runId}`, fn, RUN_LOCK_OPTIONS);
  } catch (err) {
    // Only the run's own lock gets run-lock advice; other lock failures (e.g. a stage's
    // observations lock) pass through unchanged.
    if (err instanceof VaultLockTimeoutError && err.accountId === `dag-run-${runId}`) {
      if (err.detail) {
        // The lock file exists but cannot be read; neither waiting nor --force can help.
        throw new Error(`DAG run '${runId}' cannot take its run lock: ${err.detail}`);
      }
      if (runLockHolderPid(store, runId) === process.pid) {
        const remedy =
          ownProcessStartMs() === null
            ? `This process's start time cannot be determined (${OWN_START_SOURCE_HINT}), so --force cannot prove the latter either.`
            : `In the latter case 'headrace runs resume ${runId} --force' can take the run over (it refuses if this process may be running it).`;
        throw new Error(
          `DAG run '${runId}' is locked under this process's own PID: either another thread or module copy of this process is running it, or a crashed process before a container restart had the same PID. ${remedy}`,
        );
      }
      throw new Error(
        `DAG run '${runId}' is locked by another Headrace process. If that process crashed and its PID now belongs to an unrelated process, 'headrace runs resume ${runId} --force' can take the run over (it refuses while the original process is alive).`,
      );
    }
    throw err;
  } finally {
    activeRunIds.delete(runId);
  }
}

function isLocalPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Starts a new persisted DAG run while holding its run lock, so a concurrent `resumeDagRun`
 * or `approveAndResumeDagRun` on the same run cannot execute it twice.
 */
export async function startPersistedDagRun(
  store: HeadraceStore,
  plan: ComposedPlan,
  options: Omit<ExecuteDagOptions, "runId" | "store" | "resumeFrom" | "createdAt">,
): Promise<DagExecutionReport> {
  const runId = `dag-${randomUUID().slice(0, 10)}`;
  return withRunLock(store, runId, () => executeComposedPlan(plan, { ...options, runId, store }));
}

/**
 * Resumes a persisted run that failed, or that was left "running" by a process that is no
 * longer alive (crash, kill, Ctrl-C), reusing every completed stage and every digest that was
 * already approved. Runs waiting for approval use `approveAndResumeDagRun` instead.
 */
export async function resumeDagRun(
  store: HeadraceStore,
  runId: string,
  options: Omit<
    ExecuteDagOptions,
    "runId" | "store" | "resumeFrom" | "approvedDigests" | "createdAt"
  > & {
    /**
     * Take over a run whose recorded owner PID now belongs to an unrelated process (the PID
     * was reused after a crash). The takeover is refused unless that process provably started
     * after the run's lock/last update, so a live original owner is never displaced.
     */
    force?: boolean;
  },
): Promise<DagExecutionReport> {
  const { force, ...execOptions } = options;
  return withRunLock(
    store,
    runId,
    async () => {
      const existing = store.loadDagRun(runId);
      if (!existing) {
        throw new Error(`Persisted DAG run '${runId}' not found.`);
      }
      if (existing.status === "completed") {
        throw new Error(`DAG run '${runId}' already completed.`);
      }
      if (existing.status === "paused_for_approval") {
        throw new Error(
          `DAG run '${runId}' is waiting for approval; use 'headrace runs approve ${runId} --digest <sha256>'.`,
        );
      }
      if (existing.status === "running" && existing.ownerPid) {
        const ownerPid = existing.ownerPid;
        // `ownerSinceMs` is real wall-clock time; records without it (written by development
        // builds before it existed) only count as abandoned when their PID is dead.
        const ownerSinceMs = existing.ownerSinceMs ?? Number.NaN;
        if (ownerPid === process.pid) {
          // Same PID as this process: either a restarted container inherited it (the record
          // predates this process) or another thread / module copy here is running it now.
          const verdict = pidReuseVerdict(ownerPid, ownerSinceMs, "it took the run");
          if (!verdict.reused) {
            throw new Error(
              `DAG run '${runId}' may still be executing in this process (${verdict.reason}); not resuming it twice.`,
            );
          }
        } else if (isLocalPidAlive(ownerPid)) {
          if (!force) {
            throw new Error(
              `DAG run '${runId}' is still running in process ${ownerPid}; not resuming it twice. If that process is gone and its PID was reused, pass --force.`,
            );
          }
          const verdict = pidReuseVerdict(ownerPid, ownerSinceMs, "it took the run");
          if (!verdict.reused) {
            throw new Error(
              `DAG run '${runId}' is still being executed by a live process (${verdict.reason}); refusing --force.`,
            );
          }
        }
      }
      return executeComposedPlan(existing.plan, {
        ...execOptions,
        workspaceId: execOptions.workspaceId ?? existing.workspaceId,
        runId: existing.runId,
        store,
        createdAt: existing.createdAt,
        resumeFrom: { outcomes: existing.outcomes },
        approvedDigests: new Set(existing.approvedDigests),
      });
    },
    { force },
  );
}
