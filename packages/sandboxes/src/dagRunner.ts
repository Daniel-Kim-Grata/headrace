import { createHash } from "node:crypto";
import type { AdapterExecutionResult, AdapterRegistry } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  type ComposedNode,
  type ComposedPlan,
  type EmpiricalObservation,
  RequestPacer,
  computeTopologicalDepths,
  recordEmpiricalOutcome,
  replanRemainingNodes,
} from "@headrace/core";

export interface StageExecutionOutcome {
  nodeId: string;
  status: "completed" | "failed" | "awaiting_approval" | "unassigned";
  accountId?: string;
  modelId?: string;
  attempts: number;
  output?: string;
  error?: string;
  approvalDigest?: string;
}

export interface DagExecutionReport {
  planId: string;
  status: "completed" | "paused_for_approval" | "failed";
  plan: ComposedPlan;
  outcomes: StageExecutionOutcome[];
  updatedObservations: EmpiricalObservation[];
}

export interface ExecuteDagOptions {
  accounts: AccountRecord[];
  adapters: AdapterRegistry;
  authBroker?: AuthBroker;
  pacer?: RequestPacer;
  observations?: EmpiricalObservation[];
  /** Set of SHA-256 approval digests explicitly authorized by a human operator. */
  approvedDigests?: ReadonlySet<string>;
  /** Optional deterministic verifier callback per stage to drive empirical recalibration. */
  verifyStage?: (node: ComposedNode, output: string) => Promise<boolean>;
  nowMs?: () => number;
  signal?: AbortSignal;
}

export function computeApprovalDigest(
  plan: ComposedPlan,
  node: ComposedNode,
  priorOutputs: Record<string, string>,
): string {
  const canonical = JSON.stringify({
    planId: plan.planId,
    packId: plan.packId,
    goal: plan.goal,
    nodeId: node.id,
    dependsOn: node.dependsOn,
    dependencyDigests: node.dependsOn.map((dep) => ({
      dep,
      hash: createHash("sha256")
        .update(priorOutputs[dep] ?? "")
        .digest("hex"),
    })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Executes a ComposedPlan wave-by-wave in topological order:
 * - Enforces RequestPacer spacing and AuthBroker FSM failover across accounts.
 * - Dynamically replans remaining nodes via `replanRemainingNodes` if an account
 *   throttles or expires mid-DAG (preserving trustTier, ZDR, and cross-family rules).
 * - Pauses cleanly at `requiresHumanApproval` gates unless the exact SHA-256
 *   approval digest is authorized.
 * - Updates empirical benchmark observations based on stage verification verdicts.
 */
export async function executeComposedPlan(
  initialPlan: ComposedPlan,
  options: ExecuteDagOptions,
): Promise<DagExecutionReport> {
  const authBroker = options.authBroker ?? new AuthBroker();
  const pacer = options.pacer ?? new RequestPacer();
  const nowFn = options.nowMs ?? (() => Date.now());

  let currentPlan = initialPlan;
  let observations = [...(options.observations ?? [])];
  const outcomes: StageExecutionOutcome[] = [];
  const completedIds = new Set<string>();
  const outputsByNode: Record<string, string> = {};

  const depths = computeTopologicalDepths(currentPlan.nodes);
  const maxDepth = Math.max(0, ...depths.values());

  for (let wave = 0; wave <= maxDepth; wave += 1) {
    const waveNodeIds = currentPlan.nodes.filter((n) => depths.get(n.id) === wave).map((n) => n.id);

    for (const nodeId of waveNodeIds) {
      const node = currentPlan.nodes.find((n) => n.id === nodeId);
      if (!node) continue;

      if (node.requiresHumanApproval) {
        const digest = computeApprovalDigest(currentPlan, node, outputsByNode);
        if (!options.approvedDigests?.has(digest)) {
          outcomes.push({
            nodeId: node.id,
            status: "awaiting_approval",
            attempts: 0,
            approvalDigest: digest,
          });
          return {
            planId: currentPlan.planId,
            status: "paused_for_approval",
            plan: currentPlan,
            outcomes,
            updatedObservations: observations,
          };
        }
      }

      const depContext = node.dependsOn
        .map((dep) => `## Output of ${dep}\n${outputsByNode[dep] ?? "(empty)"}`)
        .join("\n\n");

      const stagePrompt = [
        `Goal: ${currentPlan.goal}`,
        `Stage (${node.id}): ${node.title}`,
        node.description,
        depContext ? `\nContext from prior stages:\n${depContext}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      let succeeded = false;
      let attempts = 0;
      let lastError = "No eligible account available.";
      const maxAttempts = Math.max(1, Math.min(options.accounts.length + 2, 6));

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        attempts = attempt;
        const tickNow = nowFn();
        authBroker.reconcileClock(options.accounts, tickNow);

        // Re-read the live node from currentPlan (which may have been replanned on prior failover).
        const liveNode = currentPlan.nodes.find((n) => n.id === nodeId);
        const selected = liveNode?.routing.selected;
        if (!liveNode || !selected) {
          lastError = liveNode?.routing.explanation ?? "No eligible account for stage.";
          break;
        }

        const account = options.accounts.find((a) => a.id === selected.accountId);
        if (!account) {
          lastError = `Account '${selected.accountId}' not found in pool.`;
          break;
        }

        await pacer.waitForSlot(account, options.signal, tickNow);

        account.activeTasks += 1;
        let result: AdapterExecutionResult;
        try {
          result = await options.adapters.complete(
            account,
            {
              model: selected.modelId,
              messages: [{ role: "user", content: stagePrompt }],
            },
            options.signal,
          );
        } catch (err) {
          result = {
            ok: false as const,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: selected.modelId,
              message: err instanceof Error ? err.message : String(err),
            },
          };
        } finally {
          account.activeTasks = Math.max(0, account.activeTasks - 1);
        }

        const completedNow = nowFn();

        if (result.ok) {
          authBroker.recordSuccess(account, completedNow);
          const verified = options.verifyStage
            ? await options.verifyStage(liveNode, result.response.content)
            : true;
          observations = recordEmpiricalOutcome(
            observations,
            selected.modelId,
            liveNode.taskClass,
            verified,
            new Date(completedNow).toISOString(),
          );

          if (!verified) {
            lastError = `Stage '${nodeId}' output failed verification check.`;
            outcomes.push({
              nodeId,
              status: "failed",
              accountId: account.id,
              modelId: selected.modelId,
              attempts,
              output: result.response.content,
              error: lastError,
            });
            return {
              planId: currentPlan.planId,
              status: "failed",
              plan: currentPlan,
              outcomes,
              updatedObservations: observations,
            };
          }

          outputsByNode[nodeId] = result.response.content;
          completedIds.add(nodeId);
          outcomes.push({
            nodeId,
            status: "completed",
            accountId: account.id,
            modelId: selected.modelId,
            attempts,
            output: result.response.content,
          });
          succeeded = true;
          break;
        }

        const failover = authBroker.recordError(
          account,
          { ...result.error, modelId: result.error.modelId ?? selected.modelId },
          completedNow,
        );
        lastError = failover.summary;

        if (failover.action === "compact_or_fail_fast") {
          break;
        }

        // Dynamically replan all uncompleted stages against the updated live pool!
        currentPlan = replanRemainingNodes(currentPlan, completedIds, options.accounts, {
          nowMs: completedNow,
          observations,
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(completedNow),
        });
      }

      if (!succeeded) {
        outcomes.push({
          nodeId,
          status: currentPlan.nodes.find((n) => n.id === nodeId)?.routing.selected
            ? "failed"
            : "unassigned",
          attempts,
          error: lastError,
        });
        return {
          planId: currentPlan.planId,
          status: "failed",
          plan: currentPlan,
          outcomes,
          updatedObservations: observations,
        };
      }
    }
  }

  return {
    planId: currentPlan.planId,
    status: "completed",
    plan: currentPlan,
    outcomes,
    updatedObservations: observations,
  };
}
