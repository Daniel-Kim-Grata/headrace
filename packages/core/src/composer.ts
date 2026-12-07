import { randomUUID } from "node:crypto";
import { lookupModelSpec } from "./benchmarks.js";
import { type RouterOptions, routeTask } from "./router.js";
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
    const unavailable =
      account.health === "disabled" ||
      account.health === "auth_expired" ||
      ((account.health === "throttled_burst" ||
        account.health === "throttled_weekly" ||
        account.health === "circuit_open") &&
        (!account.cooldownUntil || Date.parse(account.cooldownUntil) > nowMs));

    if (!unavailable) {
      dispatchableAccounts += 1;
    }

    const unsupported = new Set(account.unsupportedModels ?? []);
    for (const modelId of account.models) {
      if (unsupported.has(modelId)) continue;
      models.add(modelId);
      const spec = lookupModelSpec(modelId, options.customModelCatalog);
      if (!unavailable) {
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
): void {
  const target = simPool.find((a) => a.id === accountId);
  if (!target) return;
  const drain = SIMULATED_BURST_DRAIN[weight];
  for (const w of target.quota.windows) {
    if (w.kind === "burst_5h") {
      w.remainingFraction = Math.max(0, w.remainingFraction - drain);
    } else if (w.kind === "weekly" || w.kind === "monthly") {
      w.remainingFraction = Math.max(0, w.remainingFraction - drain * 0.25);
    }
  }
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

  // Group stages into topological depth waves so sibling stages running in parallel
  // accurately simulate concurrent slot occupancy before releasing for the next wave.
  const depthByStage = new Map<string, number>();
  for (const stage of pack.stages) {
    const depDepths = stage.dependsOn.map((dep) => depthByStage.get(dep) ?? 0);
    depthByStage.set(stage.id, depDepths.length > 0 ? Math.max(...depDepths) + 1 : 0);
  }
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

      let requiredCapabilities: ModelCapability[] | undefined = stage.requiredCapabilities;
      let routing = routeTask(
        simPool,
        {
          taskId: stage.id,
          promptSummary: `${stage.title}: ${goal}`,
          taskClass: stage.taskClass,
          weight: stage.weight,
          preset,
          requiredCapabilities,
          excludeFamilies: excludeFamilies.length > 0 ? excludeFamilies : undefined,
          trustTier: options.trustTier,
          requireZeroDataRetention: options.requireZeroDataRetention,
        },
        options,
      );

      // Graceful capability downgrade if audio/video native multimodal isn't connected yet.
      if (
        !routing.selected &&
        requiredCapabilities &&
        (requiredCapabilities.includes("video") || requiredCapabilities.includes("audio"))
      ) {
        advisories.push(
          `Stage '${stage.id}' prefers native video+audio multimodal; falling back to vision-capable model with extracted keyframes.`,
        );
        requiredCapabilities = ["vision"];
        routing = routeTask(
          simPool,
          {
            taskId: stage.id,
            promptSummary: `${stage.title}: ${goal}`,
            taskClass: stage.taskClass,
            weight: stage.weight,
            preset,
            requiredCapabilities,
            excludeFamilies: excludeFamilies.length > 0 ? excludeFamilies : undefined,
            trustTier: options.trustTier,
            requireZeroDataRetention: options.requireZeroDataRetention,
          },
          options,
        );
      }

      // If strict cross-family exclusion yielded no healthy account (e.g., all other families throttled),
      // relax exclusion cleanly with an explicit advisory instead of deadlocking the plan.
      if (!routing.selected && excludeFamilies.length > 0) {
        advisories.push(
          `Stage '${stage.id}' could not enforce cross-family review (alternate families unavailable); fell back to clean fresh-context review.`,
        );
        routing = routeTask(
          simPool,
          {
            taskId: stage.id,
            promptSummary: `${stage.title}: ${goal}`,
            taskClass: stage.taskClass,
            weight: stage.weight,
            preset,
            requiredCapabilities,
            trustTier: options.trustTier,
            requireZeroDataRetention: options.requireZeroDataRetention,
          },
          options,
        );
      }

      if (routing.selected) {
        assignedFamilyByStage.set(stage.id, routing.selected.family);
        const targetAcc = simPool.find((a) => a.id === routing.selected?.accountId);
        if (targetAcc) {
          targetAcc.activeTasks += 1;
          waveActiveAccountIds.push(targetAcc.id);
        }
        applySimulatedDrain(simPool, routing.selected.accountId, stage.weight);
      } else {
        advisories.push(
          `Stage '${stage.id}' has no eligible account right now and will park until quota resets or an account is added.`,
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
        crossFamilyReviewOf: stage.crossFamilyReviewOf,
        requiresHumanApproval: stage.requiresHumanApproval === true,
        routing,
        sandbox,
      });
    }

    // Release simulated concurrency slots after the wave completes.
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
    inventory,
    nodes,
    advisories,
  };
}

/**
 * Dynamic mid-DAG replanner: preserves completed nodes and their model-family provenance
 * while re-routing all remaining uncompleted nodes against updated live pool telemetry.
 */
export function replanRemainingNodes(
  plan: ComposedPlan,
  completedNodeIds: Iterable<string>,
  updatedPool: AccountRecord[],
  options: RouterOptions = {},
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

  const nextNodes: ComposedNode[] = plan.nodes.map((node) => {
    if (completed.has(node.id)) {
      return node;
    }
    const excludeFamilies: ModelFamily[] = [];
    if (node.crossFamilyReviewOf && inventory.hasCrossFamilyDiversity) {
      const targetFamily = assignedFamilyByStage.get(node.crossFamilyReviewOf);
      if (targetFamily) excludeFamilies.push(targetFamily);
    }

    let routing = routeTask(
      simPool,
      {
        taskId: node.id,
        promptSummary: `${node.title}: ${plan.goal}`,
        taskClass: node.taskClass,
        weight: node.weight,
        preset: plan.preset,
        excludeFamilies: excludeFamilies.length > 0 ? excludeFamilies : undefined,
      },
      options,
    );

    if (!routing.selected && excludeFamilies.length > 0) {
      advisories.push(
        `Replan relaxed cross-family constraint on '${node.id}' due to pool exhaustion.`,
      );
      routing = routeTask(
        simPool,
        {
          taskId: node.id,
          promptSummary: `${node.title}: ${plan.goal}`,
          taskClass: node.taskClass,
          weight: node.weight,
          preset: plan.preset,
        },
        options,
      );
    }

    if (routing.selected) {
      assignedFamilyByStage.set(node.id, routing.selected.family);
      applySimulatedDrain(simPool, routing.selected.accountId, node.weight);
    }

    return {
      ...node,
      routing,
    };
  });

  return {
    ...plan,
    createdAt: new Date(nowMs).toISOString(),
    inventory,
    nodes: nextNodes,
    advisories,
  };
}
