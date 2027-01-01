import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  type ProviderAdapter,
} from "@headrace/adapters";
import {
  type AccountRecord,
  type ComposedPlan,
  type GuardrailCurrentSpend,
  type GuardrailsConfig,
  composeGoal,
  routeTask,
} from "@headrace/core";
import { describe, expect, it } from "vitest";
import { executeComposedPlan, executeSwarm } from "../src/index.js";

const NOW = Date.parse("2026-12-29T19:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function isoOffset(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

function makeSingleStagePlan(plan: ComposedPlan, stageId: string): ComposedPlan {
  const firstNode = plan.nodes[0];
  if (!firstNode) {
    throw new Error("Expected composeGoal() to produce at least one node.");
  }
  return {
    ...plan,
    nodes: [
      {
        ...firstNode,
        id: stageId,
        dependsOn: [],
        requiresHumanApproval: false,
      },
    ],
  };
}

function makeDualPoolAntigravityAccount(
  id = "agy-dual-1",
  overrides: {
    threeP5h?: number;
    threePWeekly?: number;
    gemini5h?: number;
    geminiWeekly?: number;
  } = {},
): AccountRecord {
  return {
    id,
    label: `Antigravity Dual-Pool (${id})`,
    provider: "antigravity",
    planName: "antigravity-ultra",
    billingKind: "subscription",
    adapterKind: "mock",
    useHostHome: true,
    quotaPools: {
      "3p": { label: "3P Pool", modelPatterns: ["claude-*", "gpt-*"] },
      gemini: { label: "Gemini Pool", modelPatterns: ["gemini-*"] },
    },
    models: ["claude-opus-5-5-high", "gemini-4-neon-xhigh"],
    maxConcurrency: 2,
    activeTasks: 0,
    minPacingMs: 0,
    zeroDataRetention: false,
    allowedTrustTiers: ["public", "private"],
    health: "healthy",
    reliabilityScore: 0.99,
    quota: {
      capturedAt: isoOffset(0),
      source: "mock",
      windows: [
        {
          kind: "burst_5h",
          poolId: "3p",
          remainingFraction: overrides.threeP5h ?? 0.6,
          windowDurationMs: 5 * HOUR_MS,
          resetsAt: isoOffset(2 * HOUR_MS),
          capturedAt: isoOffset(0),
        },
        {
          kind: "weekly",
          poolId: "3p",
          remainingFraction: overrides.threePWeekly ?? 0.75,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: isoOffset(1 * DAY_MS),
          capturedAt: isoOffset(0),
        },
        {
          kind: "burst_5h",
          poolId: "gemini",
          remainingFraction: overrides.gemini5h ?? 0.8,
          windowDurationMs: 5 * HOUR_MS,
          resetsAt: isoOffset(4.5 * HOUR_MS),
          capturedAt: isoOffset(0),
        },
        {
          kind: "weekly",
          poolId: "gemini",
          remainingFraction: overrides.geminiWeekly ?? 0.8,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: isoOffset(6 * DAY_MS),
          capturedAt: isoOffset(0),
        },
      ],
    },
  };
}

function makeClaudeSubscriptionAccount(id = "claude-sub-1"): AccountRecord {
  return {
    id,
    label: `Claude Max (${id})`,
    provider: "anthropic",
    planName: "claude-max-20x",
    billingKind: "subscription",
    adapterKind: "mock",
    models: ["claude-opus-4-6"],
    maxConcurrency: 2,
    activeTasks: 0,
    minPacingMs: 0,
    zeroDataRetention: false,
    allowedTrustTiers: ["public", "private"],
    health: "healthy",
    reliabilityScore: 0.99,
    quota: {
      capturedAt: isoOffset(0),
      source: "mock",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.9,
          windowDurationMs: 5 * HOUR_MS,
          resetsAt: isoOffset(4 * HOUR_MS),
        },
        {
          kind: "weekly",
          remainingFraction: 0.85,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: isoOffset(3 * DAY_MS),
        },
      ],
    },
  };
}

function makeWeakLocalAccount(id = "ollama-local-1"): AccountRecord {
  return {
    id,
    label: "Ollama Local",
    provider: "local",
    planName: "ollama-local",
    billingKind: "local_free",
    adapterKind: "mock",
    models: ["qwen3-coder-local"],
    maxConcurrency: 4,
    activeTasks: 0,
    minPacingMs: 0,
    zeroDataRetention: true,
    allowedTrustTiers: ["public", "private", "regulated"],
    health: "healthy",
    reliabilityScore: 0.96,
    quota: {
      capturedAt: isoOffset(0),
      source: "mock",
      windows: [],
    },
  };
}

interface DispatchedCall {
  accountId: string;
  modelId: string;
  prompt: string;
}

function makeScriptedAdapterRegistry(
  handler: (
    account: AccountRecord,
    request: CompletionRequest,
    callIndex: number,
  ) => AdapterExecutionResult,
): { adapters: AdapterRegistry; calls: DispatchedCall[] } {
  const calls: DispatchedCall[] = [];
  const adapter: ProviderAdapter = {
    name: "scripted-dag-guardrails-test",
    supports: () => true,
    async complete(account, request) {
      const idx = calls.length;
      const prompt = request.messages.map((m) => m.content).join("\n");
      calls.push({ accountId: account.id, modelId: request.model, prompt });
      return handler(account, request, idx);
    },
    async completeStream(account, request, callbacks: CompletionStreamCallbacks) {
      const idx = calls.length;
      const prompt = request.messages.map((m) => m.content).join("\n");
      calls.push({ accountId: account.id, modelId: request.model, prompt });
      const res = handler(account, request, idx);
      if (res.ok) {
        callbacks.onDelta(res.response.content);
      }
      return res;
    },
  };
  const adapters = new AdapterRegistry([adapter]);
  return { adapters, calls };
}

function okResult(
  account: AccountRecord,
  modelId: string,
  content: string,
  updatedQuota?: AccountRecord["quota"],
): AdapterExecutionResult {
  return {
    ok: true,
    response: {
      id: `resp-${account.id}-${modelId}`,
      model: modelId,
      content,
      finishReason: "stop",
      usage: { promptTokens: 200, completionTokens: 150, totalTokens: 350 },
      ...(updatedQuota ? { updatedQuota } : {}),
    },
  };
}

describe("v1.5.0 Live DAG & Fanout Guardrail Enforcement", () => {
  it("Test 1: Dual-pool Antigravity mid-DAG reserve floor forces Wave 1 replan off protected 3p onto gemini and also guards failover replans", async () => {
    const guardrails: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      poolReserveFloors: {
        "antigravity:3p": 25,
      },
      onBudgetExceeded: "warn",
    };

    const dagSpec = {
      swarmId: "dag-dual-pool-floor",
      goal: "Implement and verify dual-pool reserve floor replanning",
      topology: "dag" as const,
      preset: "balanced" as const,
      workers: [
        {
          id: "wave0-impl",
          role: "implementer" as const,
          title: "Wave 0 Implementation",
          prompt: "Build the core service.",
          taskClass: "backend_implementation" as const,
          weight: "medium" as const,
        },
        {
          id: "wave1-followup",
          role: "implementer" as const,
          title: "Wave 1 Follow-up",
          prompt: "Extend the core service with follow-up logic.",
          taskClass: "backend_implementation" as const,
          weight: "medium" as const,
          dependsOn: ["wave0-impl"],
        },
      ],
    };

    // Prove non-vacuously that initial planning assigns BOTH Wave 0 and Wave 1 onto 3p before Wave 0 drains 3p.
    const dryPlan = await executeSwarm(dagSpec, {
      accounts: [
        makeDualPoolAntigravityAccount("agy-dual-1", {
          threeP5h: 0.6,
          threePWeekly: 0.75,
          gemini5h: 0.8,
          geminiWeekly: 0.8,
        }),
      ],
      dryRun: true,
      getGuardrailsConfig: () => guardrails,
      trafficClass: "swarm",
      nowMs: () => NOW,
    });
    expect(
      dryPlan.dryRunPlan?.workers.map((w) => `${w.workerId}:${w.modelId}:${w.poolId}`),
    ).toEqual(["wave0-impl:claude-opus-5-5-high:3p", "wave1-followup:claude-opus-5-5-high:3p"]);

    const agy = makeDualPoolAntigravityAccount("agy-dual-1", {
      threeP5h: 0.6,
      threePWeekly: 0.75,
      gemini5h: 0.8,
      geminiWeekly: 0.8,
    });

    const { adapters, calls } = makeScriptedAdapterRegistry((account, request, idx) => {
      if (idx === 0) {
        // Wave 0 drains antigravity:3p down to 20% (<= 25% reserve floor) while gemini stays at 80%.
        return okResult(account, request.model, "wave-0 implementation complete", {
          capturedAt: isoOffset(5_000),
          source: "live_header",
          windows: [
            {
              kind: "burst_5h",
              poolId: "3p",
              remainingFraction: 0.2,
              windowDurationMs: 5 * HOUR_MS,
              resetsAt: isoOffset(2 * HOUR_MS),
              capturedAt: isoOffset(5_000),
            },
            {
              kind: "weekly",
              poolId: "3p",
              remainingFraction: 0.7,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: isoOffset(1 * DAY_MS),
              capturedAt: isoOffset(5_000),
            },
            {
              kind: "burst_5h",
              poolId: "gemini",
              remainingFraction: 0.8,
              windowDurationMs: 5 * HOUR_MS,
              resetsAt: isoOffset(4.5 * HOUR_MS),
              capturedAt: isoOffset(5_000),
            },
            {
              kind: "weekly",
              poolId: "gemini",
              remainingFraction: 0.8,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: isoOffset(6 * DAY_MS),
              capturedAt: isoOffset(5_000),
            },
          ],
        });
      }
      return okResult(account, request.model, "wave-1 verification complete");
    });

    const result = await executeSwarm(dagSpec, {
      accounts: [agy],
      adapters,
      getGuardrailsConfig: () => guardrails,
      trafficClass: "swarm",
      nowMs: () => NOW,
    });

    expect(result.record.status).toBe("completed");
    expect(calls).toHaveLength(2);
    // Wave 0 used 3p before drain; Wave 1 MUST NOT dispatch onto protected 3p and MUST replan onto gemini.
    expect(calls[0]).toMatchObject({
      accountId: "agy-dual-1",
      modelId: "claude-opus-5-5-high",
    });
    expect(calls[1]).toMatchObject({
      accountId: "agy-dual-1",
      modelId: "gemini-4-neon-xhigh",
    });
    const wave1Outcome = result.dagReport?.outcomes.find((o) => o.nodeId === "wave1-followup");
    expect(wave1Outcome?.status).toBe("completed");
    expect(wave1Outcome?.modelId).toBe("gemini-4-neon-xhigh");
    expect(calls.filter((c, i) => i > 0 && c.modelId === "claude-opus-5-5-high")).toHaveLength(0);

    // Also verify the error-failover replanRemainingNodes() call site respects dual-pool reserve floors.
    const claudePrimary = makeClaudeSubscriptionAccount("claude-primary");
    const agyDrained3p = makeDualPoolAntigravityAccount("agy-dual-2", {
      threeP5h: 0.2,
      threePWeekly: 0.7,
      gemini5h: 0.85,
      geminiWeekly: 0.85,
    });

    // Confirm non-vacuously that without guardrails, 3p would beat gemini on agy-dual-2.
    const unguardedRoute = routeTask(
      [agyDrained3p],
      {
        promptSummary: "Failover stage",
        taskClass: "architecture_planning",
        weight: "medium",
        preset: "balanced",
      },
      { nowMs: NOW },
    );
    expect(unguardedRoute.selected?.modelId).toBe("claude-opus-5-5-high");
    expect(unguardedRoute.selected?.poolId).toBe("3p");

    const failoverRegistry = makeScriptedAdapterRegistry((account, request) => {
      if (account.id === "claude-primary") {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: request.model,
            httpStatus: 503,
            message: "Upstream transient outage",
          },
        };
      }
      return okResult(account, request.model, "failover succeeded on gemini pool");
    });

    const failoverPlan = makeSingleStagePlan(
      composeGoal("Failover safely off protected 3p pool", [claudePrimary], {
        packId: "backend-cicd",
        preset: "balanced",
        nowMs: NOW,
      }),
      "single-stage",
    );

    const failoverReport = await executeComposedPlan(failoverPlan, {
      accounts: [claudePrimary, agyDrained3p],
      adapters: failoverRegistry.adapters,
      guardrails,
      trafficClass: "swarm",
      nowMs: () => NOW,
    });

    expect(failoverReport.status).toBe("completed");
    expect(failoverRegistry.calls.map((c) => `${c.accountId}:${c.modelId}`)).toEqual([
      "claude-primary:claude-opus-4-6",
      "agy-dual-2:gemini-4-neon-xhigh",
    ]);
  });

  it("Test 2: block_non_free mid-DAG spend breach fails closed on Wave 1 (both paid and pre-planned belowQualityFloor local_free) without relaxing quality floor", async () => {
    const guardrails: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      hardDailyUsd: 10,
      onBudgetExceeded: "block_non_free",
    };

    const wave0Worker = {
      id: "wave0-impl",
      role: "implementer" as const,
      title: "Wave 0 Implementation",
      prompt: "Write implementation.",
      taskClass: "backend_implementation" as const,
      weight: "medium" as const,
    };
    const wave1Worker = {
      id: "wave1-review",
      role: "reviewer" as const,
      title: "Wave 1 Adversarial Review",
      prompt: "Perform adversarial code review.",
      taskClass: "adversarial_code_review" as const,
      weight: "medium" as const,
      dependsOn: ["wave0-impl"],
    };
    const wave2Worker = {
      id: "wave2-index",
      role: "researcher" as const,
      title: "Wave 2 Fast Indexing",
      prompt: "Index changed symbols.",
      taskClass: "fast_indexing_grep" as const,
      weight: "light" as const,
      dependsOn: ["wave1-review"],
    };

    const baseSpec = {
      swarmId: "dag-block-non-free",
      goal: "Implement feature then run adversarial code review",
      topology: "dag" as const,
      preset: "quality_first" as const, // qualityFloor = 0.80; qwen3-coder-local adversarial_code_review = 0.66 (< 0.80), fast_indexing_grep = 0.90 (>= 0.80)
      workers: [wave0Worker, wave1Worker, wave2Worker],
    };

    // Subcase 2A: Wave 1 initially planned on paid account claude-sub-1; Wave 0 breaches hardDailyUsd.
    let currentSpend: GuardrailCurrentSpend = { dailyUsd: 2, monthlyUsd: 2 };
    const dryPaidPlan = await executeSwarm(baseSpec, {
      accounts: [makeClaudeSubscriptionAccount("claude-sub-1"), makeWeakLocalAccount()],
      dryRun: true,
      getGuardrailsConfig: () => guardrails,
      getCurrentSpend: () => currentSpend,
      trafficClass: "swarm",
      nowMs: () => NOW,
    });
    expect(
      dryPaidPlan.dryRunPlan?.workers.find((w) => w.workerId === "wave1-review")?.accountId,
    ).toBe("claude-sub-1");

    const regA = makeScriptedAdapterRegistry((account, request) => {
      // Wave 0 pushes UTC spend past hardDailyUsd ($10).
      currentSpend = { dailyUsd: 15, monthlyUsd: 15 };
      return okResult(account, request.model, "wave-0 implementation done");
    });

    const resultA = await executeSwarm(baseSpec, {
      accounts: [makeClaudeSubscriptionAccount("claude-sub-1"), makeWeakLocalAccount()],
      adapters: regA.adapters,
      getGuardrailsConfig: () => guardrails,
      getCurrentSpend: () => currentSpend,
      trafficClass: "swarm",
      nowMs: () => NOW,
    });

    expect(resultA.record.status).toBe("failed");
    expect(resultA.dagReport?.status).toBe("failed");
    expect(regA.calls).toHaveLength(1);
    expect(regA.calls[0]).toMatchObject({
      accountId: "claude-sub-1",
      modelId: "claude-opus-4-6",
    });
    const wave1OutcomeA = resultA.dagReport?.outcomes.find((o) => o.nodeId === "wave1-review");
    expect(wave1OutcomeA?.status).toBe("unassigned");
    expect(wave1OutcomeA?.attempts).toBe(0);
    expect(wave1OutcomeA?.error).toContain("block_non_free");
    expect(regA.calls.some((c) => c.accountId === "ollama-local-1")).toBe(false);

    // Subcase 2B: Wave 1 has crossFamilyReviewOf so it is PRE-PLANNED onto belowQualityFloor local_free
    // before spend crosses hardDailyUsd; once Wave 0 breaches hardDailyUsd, needsFreshPlan MUST catch
    // selected.belowQualityFloor === true and fail closed without dispatching onto ollama-local-1.
    const crossFamilySpec = {
      ...baseSpec,
      swarmId: "dag-block-non-free-preplanned-local",
      workers: [
        wave0Worker,
        {
          ...wave1Worker,
          crossFamilyReviewOf: "wave0-impl",
        },
        wave2Worker,
      ],
    };

    let crossSpend: GuardrailCurrentSpend = { dailyUsd: 2, monthlyUsd: 2 };
    const dryCrossPlan = await executeSwarm(crossFamilySpec, {
      accounts: [makeClaudeSubscriptionAccount("claude-sub-1"), makeWeakLocalAccount()],
      dryRun: true,
      getGuardrailsConfig: () => guardrails,
      getCurrentSpend: () => crossSpend,
      trafficClass: "swarm",
      nowMs: () => NOW,
    });
    expect(
      dryCrossPlan.dryRunPlan?.workers.find((w) => w.workerId === "wave1-review")?.accountId,
    ).toBe("ollama-local-1");
    expect(
      dryCrossPlan.dryRunPlan?.composedPlan?.nodes.find((n) => n.id === "wave1-review")?.routing
        .selected?.belowQualityFloor,
    ).toBe(true);

    const regB = makeScriptedAdapterRegistry((account, request) => {
      crossSpend = { dailyUsd: 15, monthlyUsd: 15 };
      return okResult(account, request.model, "wave-0 done");
    });
    const resultB = await executeSwarm(crossFamilySpec, {
      accounts: [makeClaudeSubscriptionAccount("claude-sub-1"), makeWeakLocalAccount()],
      adapters: regB.adapters,
      getGuardrailsConfig: () => guardrails,
      getCurrentSpend: () => crossSpend,
      trafficClass: "swarm",
      nowMs: () => NOW,
    });

    expect(resultB.record.status).toBe("failed");
    expect(resultB.dagReport?.status).toBe("failed");
    expect(regB.calls).toHaveLength(1);
    expect(regB.calls[0]?.accountId).toBe("claude-sub-1");
    expect(regB.calls.some((c) => c.accountId === "ollama-local-1")).toBe(false);
    const wave1OutcomeB = resultB.dagReport?.outcomes.find((o) => o.nodeId === "wave1-review");
    expect(wave1OutcomeB?.status).toBe("unassigned");
    expect(wave1OutcomeB?.attempts).toBe(0);
    expect(wave1OutcomeB?.error).toContain("block_non_free");
  });

  it("Test 3: downgrade_local mid-DAG spend breach cleanly replans and executes Wave 1 on local_free", async () => {
    const claude = makeClaudeSubscriptionAccount("claude-sub-1");
    const ollama = makeWeakLocalAccount("ollama-local-1");
    const guardrails: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      hardDailyUsd: 10,
      onBudgetExceeded: "downgrade_local",
    };

    let currentSpend: GuardrailCurrentSpend = { dailyUsd: 2, monthlyUsd: 2 };
    const { adapters, calls } = makeScriptedAdapterRegistry((account, request, idx) => {
      if (idx === 0) {
        // Wave 0 crosses hardDailyUsd ($10).
        currentSpend = { dailyUsd: 15, monthlyUsd: 15 };
        return okResult(account, request.model, "wave-0 implementation done");
      }
      return okResult(account, request.model, "wave-1 local review done");
    });

    const result = await executeSwarm(
      {
        swarmId: "dag-downgrade-local",
        goal: "Implement feature then downgrade review to local_free on budget cap",
        topology: "dag",
        preset: "quality_first",
        workers: [
          {
            id: "wave0-impl",
            role: "implementer",
            title: "Wave 0 Implementation",
            prompt: "Write implementation.",
            taskClass: "backend_implementation",
            weight: "medium",
          },
          {
            id: "wave1-review",
            role: "reviewer",
            title: "Wave 1 Adversarial Review",
            prompt: "Perform adversarial code review.",
            taskClass: "adversarial_code_review",
            weight: "medium",
            dependsOn: ["wave0-impl"],
          },
        ],
      },
      {
        accounts: [claude, ollama],
        adapters,
        getGuardrailsConfig: () => guardrails,
        getCurrentSpend: () => currentSpend,
        trafficClass: "swarm",
        nowMs: () => NOW,
      },
    );

    expect(result.record.status).toBe("completed");
    expect(result.dagReport?.status).toBe("completed");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      accountId: "claude-sub-1",
      modelId: "claude-opus-4-6",
    });
    expect(calls[1]).toMatchObject({
      accountId: "ollama-local-1",
      modelId: "qwen3-coder-local",
    });
    const wave1Outcome = result.dagReport?.outcomes.find((o) => o.nodeId === "wave1-review");
    expect(wave1Outcome?.status).toBe("completed");
    expect(wave1Outcome?.accountId).toBe("ollama-local-1");
    expect(wave1Outcome?.modelId).toBe("qwen3-coder-local");
  });

  it("Test 4: Fanout mid-wave block_non_free rejects a pre-planned belowQualityFloor local_free initialCandidate once spend crosses hardDailyUsd", async () => {
    const guardrails: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      hardDailyUsd: 10,
      onBudgetExceeded: "block_non_free",
    };

    const fanoutSpec = {
      swarmId: "fanout-midwave-block-non-free",
      goal: "Run cross-family adversarial reviews under hard budget cap",
      topology: "fanout" as const,
      preset: "quality_first" as const,
      workers: [
        {
          id: "reviewer-1",
          role: "reviewer" as const,
          title: "Reviewer 1",
          prompt: "Audit PR diff for security bugs.",
          taskClass: "adversarial_code_review" as const,
          weight: "medium" as const,
        },
        {
          id: "reviewer-2",
          role: "reviewer" as const,
          title: "Reviewer 2",
          prompt: "Audit PR diff for concurrency bugs.",
          taskClass: "adversarial_code_review" as const,
          weight: "medium" as const,
        },
      ],
    };

    // Prove non-vacuously that initial wave planning pre-assigns reviewer-2 onto ollama-local-1
    // (belowQualityFloor: true via cross-family diversity while spend is below hardDailyUsd).
    const dryFanout = await executeSwarm(fanoutSpec, {
      accounts: [makeClaudeSubscriptionAccount("claude-sub-1"), makeWeakLocalAccount()],
      dryRun: true,
      maxParallel: 1,
      crossFamily: true,
      runSynthesizer: false,
      getGuardrailsConfig: () => guardrails,
      getCurrentSpend: () => ({ dailyUsd: 2, monthlyUsd: 2 }),
      trafficClass: "swarm",
      nowMs: () => NOW,
    });
    expect(
      dryFanout.dryRunPlan?.workers.map((w) => `${w.workerId}:${w.accountId}:${w.modelId}`),
    ).toEqual([
      "reviewer-1:claude-sub-1:claude-opus-4-6",
      "reviewer-2:ollama-local-1:qwen3-coder-local",
    ]);

    let currentSpend: GuardrailCurrentSpend = { dailyUsd: 2, monthlyUsd: 2 };
    const { adapters, calls } = makeScriptedAdapterRegistry((account, request) => {
      // Worker 1 pushes UTC spend across hardDailyUsd before Worker 2 dispatches.
      currentSpend = { dailyUsd: 15, monthlyUsd: 15 };
      return okResult(account, request.model, "reviewer-1 completed");
    });

    const result = await executeSwarm(fanoutSpec, {
      accounts: [makeClaudeSubscriptionAccount("claude-sub-1"), makeWeakLocalAccount()],
      adapters,
      maxParallel: 1,
      crossFamily: true,
      runSynthesizer: false,
      getGuardrailsConfig: () => guardrails,
      getCurrentSpend: () => currentSpend,
      trafficClass: "swarm",
      nowMs: () => NOW,
    });

    // Worker 1 completed on claude-sub-1; Worker 2 MUST NOT execute its pre-planned belowQualityFloor ollama-local-1 candidate!
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      accountId: "claude-sub-1",
      modelId: "claude-opus-4-6",
    });
    expect(calls.some((c) => c.accountId === "ollama-local-1")).toBe(false);

    const w1 = result.record.results.find((r) => r.workerId === "reviewer-1");
    const w2 = result.record.results.find((r) => r.workerId === "reviewer-2");
    expect(w1?.status).toBe("completed");
    expect(w2?.status).toBe("failed");
    expect(w2?.attempts).toBe(0);
    expect(w2?.error).toContain("block_non_free");
  });

  it("skips getCurrentSpend when guardrails are disabled and exempts interactive traffic from reserve floors", async () => {
    const agyLow3p = makeDualPoolAntigravityAccount("agy-low-3p", {
      threeP5h: 0.15,
      threePWeekly: 0.6,
      gemini5h: 0.85,
      geminiWeekly: 0.85,
    });

    let spendCalls = 0;
    const disabledReg = makeScriptedAdapterRegistry((account, request) =>
      okResult(account, request.model, "ok"),
    );
    const oneStagePlan = makeSingleStagePlan(
      composeGoal("Quick interactive task", [agyLow3p], {
        packId: "backend-cicd",
        preset: "balanced",
        nowMs: NOW,
      }),
      "stage-disabled",
    );

    const disabledReport = await executeComposedPlan(oneStagePlan, {
      accounts: [agyLow3p],
      adapters: disabledReg.adapters,
      guardrails: {
        schemaVersion: 1,
        enabled: false,
        poolReserveFloors: { "antigravity:3p": 25 },
        hardDailyUsd: 1,
        onBudgetExceeded: "block_non_free",
      },
      getCurrentSpend: () => {
        spendCalls += 1;
        return { dailyUsd: 999, monthlyUsd: 999 };
      },
      nowMs: () => NOW,
    });
    expect(disabledReport.status).toBe("completed");
    expect(spendCalls).toBe(0);

    // Interactive traffic is exempt from reserve floors even when guardrails are enabled.
    const interactiveReg = makeScriptedAdapterRegistry((account, request) =>
      okResult(account, request.model, "ok interactive"),
    );
    const agyOnly3p: AccountRecord = {
      ...makeDualPoolAntigravityAccount("agy-only-3p", { threeP5h: 0.15, threePWeekly: 0.6 }),
      models: ["claude-opus-5-5-high"],
    };
    const interactiveSingle = makeSingleStagePlan(
      composeGoal("Interactive 3p task", [agyOnly3p], {
        packId: "backend-cicd",
        preset: "balanced",
        nowMs: NOW,
      }),
      "stage-interactive",
    );

    const interactiveReport = await executeComposedPlan(interactiveSingle, {
      accounts: [agyOnly3p],
      adapters: interactiveReg.adapters,
      guardrails: {
        schemaVersion: 1,
        enabled: true,
        poolReserveFloors: { "antigravity:3p": 25 },
        onBudgetExceeded: "warn",
      },
      trafficClass: "interactive",
      nowMs: () => NOW,
    });
    expect(interactiveReport.status).toBe("completed");
    expect(interactiveReg.calls).toHaveLength(1);
    expect(interactiveReg.calls[0]?.modelId).toBe("claude-opus-5-5-high");
  });

  it("waits on transient guardrail_reserve_floor in-flight reservations during parallel DAG waves instead of aborting the wave", async () => {
    // 30% burst remaining with 25% reserve floor: 1 medium task reserves 8% -> 22% <= 25%
    // Stage 2 must wait on slot release rather than failing immediately & aborting Stage 1!
    const acc: AccountRecord = {
      ...makeDualPoolAntigravityAccount("agy-tight-burst", {
        threeP5h: 0.3,
        threePWeekly: 0.85,
        gemini5h: 0.3,
        geminiWeekly: 0.85,
      }),
      models: ["claude-opus-5-5-high"],
      maxConcurrency: 2,
    };
    const basePlan = composeGoal("Parallel tight burst wave", [acc], {
      packId: "backend-cicd",
      preset: "balanced",
      nowMs: NOW,
    });
    const firstStage = basePlan.nodes[0];
    if (!firstStage) throw new Error("expected first stage");
    const parallelPlan = {
      ...basePlan,
      nodes: [
        { ...firstStage, id: "stage-a", dependsOn: [], weight: "medium" as const },
        { ...firstStage, id: "stage-b", dependsOn: [], weight: "medium" as const },
      ],
    };

    const reg = makeScriptedAdapterRegistry(async (account, request) => {
      await new Promise((r) => setTimeout(r, 25));
      return okResult(account, request.model, `done:${request.model}`);
    });

    const report = await executeComposedPlan(parallelPlan, {
      accounts: [acc],
      adapters: reg.adapters,
      maxParallelStages: 2,
      guardrails: {
        schemaVersion: 1,
        enabled: true,
        poolReserveFloors: { "antigravity:3p": 25 },
        onBudgetExceeded: "warn",
      },
      trafficClass: "swarm",
      nowMs: () => NOW,
    });

    expect(report.status).toBe("completed");
    expect(reg.calls).toHaveLength(2);
  });

  it("re-checks live guardrails after pacing wake in fanout swarms and blocks hard-budget-breached dispatches", async () => {
    const paidAcc: AccountRecord = {
      ...makeDualPoolAntigravityAccount("paid-paced", {
        threeP5h: 0.9,
        threePWeekly: 0.9,
      }),
      models: ["claude-opus-5-5-high"],
      maxConcurrency: 2,
      minPacingMs: 30,
    };
    let currentDailyUsd = 0;
    const reg = makeScriptedAdapterRegistry(async (account, request) => {
      // Worker 1 pushes daily spend over hardDailyUsd before Worker 2 finishes pacing!
      currentDailyUsd = 100;
      return okResult(account, request.model, "worker1-done");
    });

    const res = await executeSwarm(
      {
        goal: "Two paced fanout workers under hard budget",
        topology: "fanout",
        preset: "balanced",
        workers: [
          { id: "w-1", role: "implementer", title: "Worker 1", prompt: "First" },
          { id: "w-2", role: "implementer", title: "Worker 2", prompt: "Second" },
        ],
      },
      {
        accounts: [paidAcc],
        adapters: reg.adapters,
        maxParallel: 2,
        guardrails: {
          schemaVersion: 1,
          enabled: true,
          hardDailyUsd: 50,
          onBudgetExceeded: "block_non_free",
        },
        getCurrentSpend: () => ({ dailyUsd: currentDailyUsd, monthlyUsd: currentDailyUsd }),
        trafficClass: "swarm",
      },
    );

    // Worker 1 succeeded; Worker 2 woke from pacing, saw spend=100 > 50, and refused to dispatch onto paidAcc!
    expect(reg.calls).toHaveLength(1);
    const w1 = res.record.results.find((r) => r.workerId === "w-1");
    const w2 = res.record.results.find((r) => r.workerId === "w-2");
    expect(w1?.status).toBe("completed");
    expect(w2?.status).toBe("failed");
  });
});
