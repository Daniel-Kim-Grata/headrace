import { randomUUID } from "node:crypto";
import { lookupModelSpec } from "./benchmarks.js";
import {
  filterWindowsForPool,
  getQuotaWindowDurationMs,
  resolveModelQuotaPool,
} from "./quotaWindow.js";
import {
  type RouterOptions,
  UNAVAILABLE_HEALTH_STATES,
  effectiveHealthState,
  isAccountUnavailable,
  routeTask,
} from "./router.js";
import { buildSandboxLaunchSpec } from "./sandbox.js";
import type {
  AccountRecord,
  ComposedNode,
  ComposedPlan,
  ModelCapability,
  ModelFamily,
  PoolInventory,
  ProviderKind,
  RoutingPreset,
  TrustTier,
  WorkflowPackId,
} from "./types.js";
import { autoSelectWorkflowPack, getWorkflowPack } from "./workflows.js";

export interface ComposeOptions extends RouterOptions {
  packId?: WorkflowPackId;
  preset?: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  headraceHome?: string;
}

const SIMULATED_BURST_DRAIN: Record<"light" | "medium" | "heavy", number> = {
  light: 0.03,
  medium: 0.07,
  heavy: 0.14,
};

export function inventoryPoolCapabilities(
  pool: AccountRecord[],
  options: RouterOptions = {},
): PoolInventory {
  const nowMs = options.nowMs ?? Date.now();
  const providers = new Set<ProviderKind>();
  const families = new Set<ModelFamily>();
  const models = new Set<string>();
  let dispatchableAccounts = 0;
  let hasVision = false;
  let hasVideoAudio = false;
  for (const account of pool) {
    providers.add(account.provider);
    const state = effectiveHealthState(account, nowMs);
    const accountUnavailable =
      UNAVAILABLE_HEALTH_STATES.has(state) ||
      isAccountUnavailable(account, pool, nowMs, {
        respectPlanLimits: options.respectPlanLimits,
      });

    if (!accountUnavailable) {
      dispatchableAccounts += 1;
    }

    const unsupported = new Set(account.unsupportedModels ?? []);
    for (const modelId of account.models) {
      if (unsupported.has(modelId)) continue;
      models.add(modelId);
      const spec = lookupModelSpec(modelId, options.customModelCatalog);
      const modelUnavailable =
        accountUnavailable ||
        isAccountUnavailable(account, pool, nowMs, {
          modelId,
          respectPlanLimits: options.respectPlanLimits,
        });
      if (!modelUnavailable) {
        families.add(spec.family);
      }
      if (spec.capabilities.includes("vision")) hasVision = true;
      if (spec.capabilities.includes("video") && spec.capabilities.includes("audio")) {
        hasVideoAudio = true;
      }
    }
  }

  const advisories: string[] = [];
  if (dispatchableAccounts === 0) {
    advisories.push(
      "No dispatchable accounts are currently healthy; connect an account or wait for quota reset.",
    );
  }
  if (families.size === 1) {
    advisories.push(
      `Only one model family (${[...families][0]}) is active. Connect a second provider family to unlock cross-family adversarial review.`,
    );
  }
  if (!hasVision) {
    advisories.push(
      "No connected model supports vision; browser/mobile visual QA will be degraded.",
    );
  }

  return {
    connectedAccounts: pool.length,
    dispatchableAccounts,
    providers: [...providers],
    modelFamilies: [...families],
    models: [...models],
    hasCrossFamilyDiversity: families.size >= 2,
    hasMultimodalVision: hasVision,
    hasMultimodalVideoAudio: hasVideoAudio,
    advisories,
  };
}

function clonePool(pool: AccountRecord[]): AccountRecord[] {
  return pool.map((account) => ({
    ...account,
    models: [...account.models],
    unsupportedModels: account.unsupportedModels ? [...account.unsupportedModels] : undefined,
    allowedTrustTiers: [...account.allowedTrustTiers],
    quota: {
      ...account.quota,
      windows: account.quota.windows.map((w) => ({ ...w })),
    },
  }));
}

function applySimulatedDrain(
  simPool: AccountRecord[],
  accountId: string,
  weight: "light" | "medium" | "heavy",
  nowMs: number,
  modelId?: string,
): void {
  const target = simPool.find((a) => a.id === accountId);
  if (!target) return;
  const drain = SIMULATED_BURST_DRAIN[weight];
  const poolId = modelId ? resolveModelQuotaPool(target, modelId) : undefined;
  const windowsToDrain = poolId
    ? filterWindowsForPool(target.quota.windows, poolId)
    : target.quota.windows;
  for (const w of windowsToDrain) {
    const stepDrain =
      w.kind === "burst_5h"
        ? drain
        : w.kind === "weekly" || w.kind === "monthly"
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
    w.remainingFraction = Math.max(0, Math.round((baseRemaining - stepDrain) * 10_000) / 10_000);
    if (rolledOver) {
      w.resetsAt = new Date(nowMs + getQuotaWindowDurationMs(w)).toISOString();
    }
  }
}

interface DagStageLike {
  id: string;
  dependsOn: string[];
}

/**
 * Computes exact topological wave depth via memoized DFS with explicit cycle
 * detection and missing-dependency validation so out-of-order stage arrays
 * always schedule dependencies strictly before dependents.
 */
export function computeTopologicalDepths<T extends DagStageLike>(stages: T[]): Map<string, number> {
  const byId = new Map<string, T>();
  for (const stage of stages) {
    if (byId.has(stage.id)) {
      throw new Error(`Duplicate stage id '${stage.id}' in workflow DAG.`);
    }
    byId.set(stage.id, stage);
  }

  const depths = new Map<string, number>();
  const visiting = new Set<string>();

  const dfs = (id: string): number => {
    const cached = depths.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) {
      throw new Error(`Cycle detected in workflow DAG involving stage '${id}'.`);
    }

    const stage = byId.get(id);
    if (!stage) {
      throw new Error(`Unknown dependency stage '${id}' in workflow DAG.`);
    }

    visiting.add(id);
    let maxDep = -1;
    for (const dep of stage.dependsOn) {
      if (!byId.has(dep)) {
        throw new Error(`Stage '${id}' depends on unknown stage '${dep}'.`);
      }
      const d = dfs(dep);
      if (d > maxDep) maxDep = d;
    }
    visiting.delete(id);

    const depth = maxDep + 1;
    depths.set(id, depth);
    return depth;
  };

  for (const stage of stages) {
    dfs(stage.id);
  }
  return depths;
}

function routeStageWithFallbacks(params: {
  stageId: string;
  title: string;
  goal: string;
  taskClass: ComposedNode["taskClass"];
  weight: ComposedNode["weight"];
  preset: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  requiredCapabilities?: ModelCapability[];
  excludeFamilies: ModelFamily[];
  excludeAccountIds?: string[];
  simPool: AccountRecord[];
  inventory: PoolInventory;
  advisories: string[];
  routerOptions: RouterOptions;
}) {
  const {
    stageId,
    title,
    goal,
    taskClass,
    weight,
    preset,
    trustTier,
    requireZeroDataRetention,
    requiredCapabilities,
    excludeFamilies,
    excludeAccountIds,
    simPool,
    inventory,
    advisories,
    routerOptions,
  } = params;

  const tryRoute = (caps?: ModelCapability[], excluded?: ModelFamily[]) =>
    routeTask(
      simPool,
      {
        taskId: stageId,
        promptSummary: `${title}: ${goal}`,
        taskClass,
        weight,
        preset,
        requiredCapabilities: caps,
        excludeFamilies: excluded && excluded.length > 0 ? excluded : undefined,
        excludeAccountIds:
          excludeAccountIds && excludeAccountIds.length > 0 ? excludeAccountIds : undefined,
        trustTier,
        requireZeroDataRetention,
      },
      routerOptions,
    );

  let routing = tryRoute(requiredCapabilities, excludeFamilies);

  const wantsVideoOrAudio = Boolean(
    requiredCapabilities &&
      (requiredCapabilities.includes("video") || requiredCapabilities.includes("audio")),
  );

  // If video+audio was requested and the pool actually HAS video+audio, relaxing cross-family
  // preserves native multimodal fidelity rather than downgrading unnecessarily to vision-only.
  if (
    !routing.selected &&
    wantsVideoOrAudio &&
    excludeFamilies.length > 0 &&
    inventory.hasMultimodalVideoAudio
  ) {
    advisories.push(
      `Stage '${stageId}' relaxed cross-family exclusion to retain native video+audio multimodal verification.`,
    );
    routing = tryRoute(requiredCapabilities, []);
  }

  // If no eligible video+audio model exists, degrade gracefully to vision keyframes.
  if (!routing.selected && wantsVideoOrAudio) {
    advisories.push(
      `Stage '${stageId}' prefers native video+audio multimodal; falling back to vision-capable model with extracted keyframes.`,
    );
    routing = tryRoute(["vision"], excludeFamilies);
    if (!routing.selected && excludeFamilies.length > 0) {
      advisories.push(
        `Stage '${stageId}' could not enforce cross-family review (alternate families unavailable); fell back to clean fresh-context review.`,
      );
      routing = tryRoute(["vision"], []);
    }
  } else if (!routing.selected && excludeFamilies.length > 0) {
    advisories.push(
      `Stage '${stageId}' could not enforce cross-family review (alternate families unavailable); fell back to clean fresh-context review.`,
    );
    routing = tryRoute(requiredCapabilities, []);
  }

  if (!routing.selected) {
    advisories.push(
      `Stage '${stageId}' has no eligible account right now and will park until quota resets or an account is added.`,
    );
  }

  return routing;
}

/**
 * Auto-Composer: inspects connected plans, selects or uses a Workflow Pack,
 * decomposes the goal into a typed execution DAG, routes each node using
 * benchmark priors + quota-reset urgency, enforces cross-family adversarial
 * review when 2+ model families are available, and compiles zero-credential
 * Tier 0-5 sandbox launch specifications.
 */
export function composeGoal(
  goal: string,
  pool: AccountRecord[],
  options: ComposeOptions = {},
): ComposedPlan {
  const nowMs = options.nowMs ?? Date.now();
  const pack = options.packId ? getWorkflowPack(options.packId) : autoSelectWorkflowPack(goal);
  const preset: RoutingPreset = options.preset ?? pack.defaultPreset;
  const inventory = inventoryPoolCapabilities(pool, options);
  const advisories: string[] = [...inventory.advisories];

  const simPool = clonePool(pool);
  const assignedFamilyByStage = new Map<string, ModelFamily>();
  const nodes: ComposedNode[] = [];

  const depthByStage = computeTopologicalDepths(pack.stages);
  const maxDepth = Math.max(0, ...depthByStage.values());

  for (let wave = 0; wave <= maxDepth; wave += 1) {
    const waveStages = pack.stages.filter((s) => depthByStage.get(s.id) === wave);
    const waveActiveAccountIds: string[] = [];

    for (const stage of waveStages) {
      const excludeFamilies: ModelFamily[] = [];
      if (stage.crossFamilyReviewOf && inventory.hasCrossFamilyDiversity) {
        const targetFamily = assignedFamilyByStage.get(stage.crossFamilyReviewOf);
        if (targetFamily) {
          excludeFamilies.push(targetFamily);
        }
      }

      const routing = routeStageWithFallbacks({
        stageId: stage.id,
        title: stage.title,
        goal,
        taskClass: stage.taskClass,
        weight: stage.weight,
        preset,
        trustTier: options.trustTier,
        requireZeroDataRetention: options.requireZeroDataRetention,
        requiredCapabilities: stage.requiredCapabilities,
        excludeFamilies,
        simPool,
        inventory,
        advisories,
        routerOptions: options,
      });

      if (routing.selected) {
        assignedFamilyByStage.set(stage.id, routing.selected.family);
        const targetAcc = simPool.find((a) => a.id === routing.selected?.accountId);
        if (targetAcc) {
          targetAcc.activeTasks += 1;
          waveActiveAccountIds.push(targetAcc.id);
        }
        applySimulatedDrain(
          simPool,
          routing.selected.accountId,
          stage.weight,
          nowMs,
          routing.selected.modelId,
        );
      }

      const sandbox = buildSandboxLaunchSpec(stage.sandboxTier, {
        headraceHome: options.headraceHome,
        services: stage.services,
        multiPersonaContexts: stage.multiPersonaContexts,
      });

      nodes.push({
        id: stage.id,
        title: stage.title,
        description: stage.description,
        taskClass: stage.taskClass,
        weight: stage.weight,
        dependsOn: [...stage.dependsOn],
        requiredCapabilities: stage.requiredCapabilities
          ? [...stage.requiredCapabilities]
          : undefined,
        crossFamilyReviewOf: stage.crossFamilyReviewOf,
        requiresHumanApproval: stage.requiresHumanApproval === true,
        routing,
        sandbox,
      });
    }

    for (const accId of waveActiveAccountIds) {
      const targetAcc = simPool.find((a) => a.id === accId);
      if (targetAcc && targetAcc.activeTasks > 0) {
        targetAcc.activeTasks -= 1;
      }
    }
  }

  return {
    planId: `plan_${randomUUID().slice(0, 10)}`,
    createdAt: new Date(nowMs).toISOString(),
    goal,
    packId: pack.id,
    packName: pack.name,
    preset,
    trustTier: options.trustTier,
    requireZeroDataRetention: options.requireZeroDataRetention,
    inventory,
    nodes,
    advisories,
  };
}

export interface ReplanOptions extends RouterOptions {
  /** Per-stage excluded account IDs (e.g., already attempted/failed on this stage). */
  excludeAccountIdsByStage?: Record<string, string[]>;
}

/**
 * Dynamic mid-DAG replanner: preserves completed nodes and their model-family provenance,
 * while re-routing all remaining uncompleted nodes in topological wave order with full
 * preservation of trustTier, requireZeroDataRetention, requiredCapabilities, and per-stage exclusions.
 */
export function replanRemainingNodes(
  plan: ComposedPlan,
  completedNodeIds: Iterable<string>,
  updatedPool: AccountRecord[],
  options: ReplanOptions = {},
): ComposedPlan {
  const completed = new Set(completedNodeIds);
  const nowMs = options.nowMs ?? Date.now();
  const inventory = inventoryPoolCapabilities(updatedPool, options);
  const simPool = clonePool(updatedPool);
  const assignedFamilyByStage = new Map<string, ModelFamily>();
  const advisories: string[] = [...inventory.advisories];

  for (const node of plan.nodes) {
    if (completed.has(node.id) && node.routing.selected) {
      assignedFamilyByStage.set(node.id, node.routing.selected.family);
    }
  }

  const depthByStage = computeTopologicalDepths(plan.nodes);
  const maxDepth = Math.max(0, ...depthByStage.values());
  const updatedById = new Map<string, ComposedNode>();

  for (let wave = 0; wave <= maxDepth; wave += 1) {
    const waveNodes = plan.nodes.filter((n) => depthByStage.get(n.id) === wave);
    const waveActiveAccountIds: string[] = [];

    for (const node of waveNodes) {
      if (completed.has(node.id)) {
        updatedById.set(node.id, node);
        continue;
      }

      const excludeFamilies: ModelFamily[] = [];
      if (node.crossFamilyReviewOf && inventory.hasCrossFamilyDiversity) {
        const targetFamily = assignedFamilyByStage.get(node.crossFamilyReviewOf);
        if (targetFamily) excludeFamilies.push(targetFamily);
      }

      const routing = routeStageWithFallbacks({
        stageId: node.id,
        title: node.title,
        goal: plan.goal,
        taskClass: node.taskClass,
        weight: node.weight,
        preset: plan.preset,
        trustTier: plan.trustTier,
        requireZeroDataRetention: plan.requireZeroDataRetention,
        requiredCapabilities: node.requiredCapabilities,
        excludeFamilies,
        excludeAccountIds: options.excludeAccountIdsByStage?.[node.id],
        simPool,
        inventory,
        advisories,
        routerOptions: options,
      });

      if (routing.selected) {
        assignedFamilyByStage.set(node.id, routing.selected.family);
        const targetAcc = simPool.find((a) => a.id === routing.selected?.accountId);
        if (targetAcc) {
          targetAcc.activeTasks += 1;
          waveActiveAccountIds.push(targetAcc.id);
        }
        applySimulatedDrain(
          simPool,
          routing.selected.accountId,
          node.weight,
          nowMs,
          routing.selected.modelId,
        );
      }

      updatedById.set(node.id, {
        ...node,
        routing,
      });
    }

    for (const accId of waveActiveAccountIds) {
      const targetAcc = simPool.find((a) => a.id === accId);
      if (targetAcc && targetAcc.activeTasks > 0) {
        targetAcc.activeTasks -= 1;
      }
    }
  }

  return {
    ...plan,
    createdAt: new Date(nowMs).toISOString(),
    inventory,
    nodes: plan.nodes.map((n) => updatedById.get(n.id) ?? n),
    advisories,
  };
}
