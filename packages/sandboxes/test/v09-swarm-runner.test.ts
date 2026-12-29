import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  MockProviderAdapter,
  type ProviderAdapter,
} from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  type AuthErrorSignal,
  HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  QuotaReservationBook,
  RequestPacer,
  type SwarmEvent,
  isAccountUnavailable,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeSwarm, recordFailoverWithDualPoolAwareness } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const tempDirs: string[] = [];

function makeTempHome(prefix = "headrace-v09-swarm-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isoOffset(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

function makeFourFamilyPool(): AccountRecord[] {
  return [
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 3,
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
            remainingFraction: 0.92,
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
    },
    {
      id: "codex-pro-1",
      label: "Codex Pro #1",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["gpt-6.3-astra", "gpt-5.4"],
      maxConcurrency: 3,
      activeTasks: 0,
      minPacingMs: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: isoOffset(0),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.94,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: isoOffset(4 * HOUR_MS),
          },
          {
            kind: "weekly",
            remainingFraction: 0.9,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: isoOffset(2.5 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "gemini-pro-1",
      label: "Gemini Ultra #1",
      provider: "google",
      planName: "google-ai-ultra",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
      maxConcurrency: 3,
      activeTasks: 0,
      minPacingMs: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt: isoOffset(0),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.95,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: isoOffset(4.2 * HOUR_MS),
          },
          {
            kind: "weekly",
            remainingFraction: 0.91,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: isoOffset(2 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "ollama-local-1",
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
    },
  ];
}

function makeDualPoolAntigravityAccount(
  id = "agy-dual-1",
  overrides: {
    gemini5h?: number;
    threeP5h?: number;
    geminiWeekly?: number;
    threePWeekly?: number;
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
      gemini: { label: "Gemini Pool", modelPatterns: ["gemini-*"] },
      "3p": { label: "3P Pool", modelPatterns: ["claude-*", "gpt-*"] },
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
          remainingFraction: overrides.threeP5h ?? 0.9,
          windowDurationMs: 5 * HOUR_MS,
          resetsAt: isoOffset(3.5 * HOUR_MS),
          capturedAt: isoOffset(0),
        },
        {
          kind: "weekly",
          poolId: "3p",
          remainingFraction: overrides.threePWeekly ?? 0.9,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: isoOffset(3 * DAY_MS),
          capturedAt: isoOffset(0),
        },
        {
          kind: "burst_5h",
          poolId: "gemini",
          remainingFraction: overrides.gemini5h ?? 0.9,
          windowDurationMs: 5 * HOUR_MS,
          resetsAt: isoOffset(3.5 * HOUR_MS),
          capturedAt: isoOffset(0),
        },
        {
          kind: "weekly",
          poolId: "gemini",
          remainingFraction: overrides.geminiWeekly ?? 0.9,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: isoOffset(3 * DAY_MS),
          capturedAt: isoOffset(0),
        },
      ],
    },
  };
}

interface CallTrace {
  accountId: string;
  model: string;
  prompt: string;
}

class ProgrammableSwarmAdapter implements ProviderAdapter {
  readonly name = "programmable-swarm-test";
  readonly calls: CallTrace[] = [];
  activeConcurrent = 0;
  maxConcurrent = 0;

  constructor(
    private readonly handler: (
      account: AccountRecord,
      request: CompletionRequest,
      callbacks: CompletionStreamCallbacks | undefined,
      signal: AbortSignal | undefined,
    ) => Promise<AdapterExecutionResult>,
  ) {}

  supports(): boolean {
    return true;
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    return this.run(account, request, undefined, signal);
  }

  async completeStream(
    account: AccountRecord,
    request: CompletionRequest,
    callbacks: CompletionStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    return this.run(account, request, callbacks, signal);
  }

  private async run(
    account: AccountRecord,
    request: CompletionRequest,
    callbacks: CompletionStreamCallbacks | undefined,
    signal: AbortSignal | undefined,
  ): Promise<AdapterExecutionResult> {
    const prompt = [...request.messages].reverse().find((m) => m.role === "user")?.content ?? "";
    this.calls.push({ accountId: account.id, model: request.model, prompt });
    this.activeConcurrent += 1;
    if (this.activeConcurrent > this.maxConcurrent) {
      this.maxConcurrent = this.activeConcurrent;
    }
    try {
      return await this.handler(account, request, callbacks, signal);
    } finally {
      this.activeConcurrent = Math.max(0, this.activeConcurrent - 1);
    }
  }
}

function okResponse(model: string, content: string, promptTokens = 120, completionTokens = 80) {
  return {
    ok: true as const,
    response: {
      id: `resp_${randomUUID().slice(0, 10)}`,
      model,
      content,
      finishReason: "stop" as const,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
    },
  };
}

describe("v0.9.0 Multi-Model Swarm Orchestrator (executeSwarm)", () => {
  it("runs fanout topology in parallel across 4 distinct model families and synthesizes outputs with full provenance", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const pool = makeFourFamilyPool();
    const events: SwarmEvent[] = [];

    const adapter = new ProgrammableSwarmAdapter(async (account, req, callbacks) => {
      await new Promise((r) => setTimeout(r, 25));
      const isJudge = req.messages.some((m) =>
        m.content.includes("# Judge / Synthesis Instructions"),
      );
      const content = isJudge
        ? `Unified synthesis comparing all 4 model families (judged by ${req.model}).`
        : `Analysis from ${account.id} (${req.model}): recommend event-sourced ledger.`;

      callbacks?.onStart?.({ id: `s_${account.id}`, model: req.model });
      const mid = Math.floor(content.length / 2);
      callbacks?.onDelta(content.slice(0, mid));
      callbacks?.onDelta(content.slice(mid));
      return okResponse(req.model, content, 200, 100);
    });

    const result = await executeSwarm(
      {
        swarmId: "swarm-fanout-4fam",
        goal: "Design a multi-region payment idempotency architecture",
        topology: "fanout",
        preset: "balanced",
      },
      {
        accounts: pool,
        adapters: new AdapterRegistry([adapter]),
        store,
        fanoutCount: 4,
        crossFamily: true,
        maxParallel: 4,
        judgeModel: "claude-opus-4-6",
        onEvent: (ev) => events.push(ev),
        nowMs: () => NOW,
      },
    );

    expect(result.dryRun).toBe(false);
    expect(result.record.status).toBe("completed");
    expect(result.record.results).toHaveLength(4);
    expect(result.record.results.every((r) => r.status === "completed")).toBe(true);

    // Genuine parallel fanout across all 4 families: anthropic, openai, google, open_weights
    expect(adapter.maxConcurrent).toBeGreaterThanOrEqual(3);
    const families = new Set(result.record.results.map((r) => r.family));
    expect(families).toEqual(new Set(["anthropic", "openai", "google", "open_weights"]));

    // Synthesizer / Judge ran with requested judge model and saw all 4 workers + provenance
    expect(result.record.synthesis?.status).toBe("completed");
    expect(result.record.synthesis?.modelId).toBe("claude-opus-4-6");
    expect(result.record.summary).toContain("Unified synthesis");
    const synthCall = adapter.calls.find((c) =>
      c.prompt.includes("# Judge / Synthesis Instructions"),
    );
    expect(synthCall).toBeDefined();
    expect(synthCall?.prompt).not.toContain("[object Object]");
    for (const workerRes of result.record.results) {
      expect(synthCall?.prompt).toContain(`workerId=${workerRes.workerId}`);
      expect(synthCall?.prompt).toContain(`model=${workerRes.modelId}`);
      expect(synthCall?.prompt).toContain(`family=${workerRes.family}`);
      expect(synthCall?.prompt).toContain(`Analysis from ${workerRes.accountId}`);
    }

    // Event lifecycle & streaming deltas emitted
    const kinds = new Set(events.map((e) => e.kind));
    expect(kinds.has("swarm_started")).toBe(true);
    expect(kinds.has("wave_started")).toBe(true);
    expect(kinds.has("worker_routed")).toBe(true);
    expect(kinds.has("worker_started")).toBe(true);
    expect(kinds.has("worker_output")).toBe(true);
    expect(kinds.has("worker_completed")).toBe(true);
    expect(kinds.has("synthesizer_started")).toBe(true);
    expect(kinds.has("synthesizer_completed")).toBe(true);
    expect(kinds.has("swarm_completed")).toBe(true);

    // Persisted atomically in HeadraceStore + spillover ledger recorded for all 5 turns
    const persisted = store.loadSwarmRun("swarm-fanout-4fam");
    expect(persisted?.status).toBe("completed");
    expect(persisted?.results).toHaveLength(4);
    expect(persisted?.synthesis?.status).toBe("completed");
    const ledger = store.readLedgerEntries(50);
    expect(ledger).toHaveLength(5);
  });

  it("supports explicit tasks[] in fanout and still synthesizes surviving workers when one worker fails", async () => {
    const pool = makeFourFamilyPool().slice(0, 3);
    const adapter = new ProgrammableSwarmAdapter(async (account, req, callbacks) => {
      if (account.id === "gemini-pro-1") {
        // Trigger invalid_request (fail-fast, no retry) on one task only if it targets task 3
        if (req.messages.some((m) => m.content.includes("Audit edge case gamma"))) {
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              httpStatus: 400,
              message: "invalid_request: synthetic unrecoverable prompt error",
            },
          };
        }
      }
      const out = `Completed via ${req.model}`;
      callbacks?.onDelta(out);
      return okResponse(req.model, out);
    });

    const result = await executeSwarm(
      {
        goal: "Parallel subtask verification",
        topology: "fanout",
      },
      {
        accounts: pool,
        adapters: new AdapterRegistry([adapter]),
        tasks: ["Audit path alpha", "Audit path beta", "Audit edge case gamma"],
        crossFamily: true,
        nowMs: () => NOW,
      },
    );

    expect(result.record.status).toBe("completed");
    expect(
      result.record.results.filter((r) => r.status === "completed").length,
    ).toBeGreaterThanOrEqual(2);
    expect(result.record.synthesis?.status).toBe("completed");
  });

  it("runs pipeline topology with structured handoff capsules and enforces cross-family adversarial review", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const hiveStore = new HiveMemoryStore(store);
    const coordinationStore = new HiveCoordinationStore(store);
    const pool = makeFourFamilyPool().slice(0, 3); // anthropic, openai, google
    const events: SwarmEvent[] = [];

    // Seed workspace Hive memory so buildHandoffCapsule produces rich context
    await hiveStore.post(
      {
        workspaceId: "billing-repo",
        scope: "memory",
        kind: "decision",
        title: "Use integer cents for all invoice refund ledger amounts",
        summary:
          "All invoice refund monetary amounts must use integer cents to avoid IEEE-754 drift.",
        tags: ["billing", "invoice", "refund", "invariant"],
        trustTier: "private",
        verificationStatus: "verified",
        provenance: { origin: "human" },
      },
      NOW,
    );

    const promptsByStage = new Map<string, string>();
    const adapter = new ProgrammableSwarmAdapter(async (account, req, callbacks) => {
      const prompt = req.messages[req.messages.length - 1]?.content ?? "";
      const stageMatch = /# Current Stage: ([^\n]+)/.exec(prompt);
      const stageTitle = stageMatch?.[1] ?? "unknown";
      promptsByStage.set(stageTitle, prompt);
      const out = `Stage output for ${stageTitle} by ${account.id} (${req.model}).`;
      callbacks?.onDelta(out);
      return okResponse(req.model, out, 180, 90);
    });

    const result = await executeSwarm(
      {
        swarmId: "swarm-pipeline-1",
        goal: "Implement idempotent invoice refund endpoint",
        topology: "pipeline",
        preset: "quality_first",
        workspaceId: "billing-repo",
      },
      {
        accounts: pool,
        adapters: new AdapterRegistry([adapter]),
        store,
        hiveStore,
        coordinationStore,
        onEvent: (ev) => events.push(ev),
        nowMs: () => NOW,
      },
    );

    expect(result.record.status).toBe("completed");
    expect(result.record.results.map((r) => r.workerId)).toEqual([
      "architect",
      "implementer",
      "reviewer",
      "verifier",
    ]);
    expect(result.record.results.every((r) => r.status === "completed")).toBe(true);

    // Cross-family adversarial review enforcement: reviewer family MUST differ from implementer family
    const implRes = result.record.results.find((r) => r.workerId === "implementer");
    const revRes = result.record.results.find((r) => r.workerId === "reviewer");
    expect(implRes?.family).toBeDefined();
    expect(revRes?.family).toBeDefined();
    expect(revRes?.family).not.toBe(implRes?.family);

    // Structured handoff context passed between stages
    const implPrompt = [...promptsByStage.entries()].find(([k]) =>
      k.includes("Implementation"),
    )?.[1];
    expect(implPrompt).toContain("# Prior Stage Handoff Context");
    expect(implPrompt).toContain("Architecture & Contract Design");
    expect(implPrompt).toContain("# Structured Workspace Handoff Capsule");
    expect(implPrompt).toContain("integer cents");

    // Adversarial isolation on reviewer: includes implementation work product, omits author model identity & capsule
    const revPrompt = [...promptsByStage.entries()].find(([k]) =>
      k.includes("Cross-Family Adversarial Review"),
    )?.[1];
    expect(revPrompt).toContain("# Prior Stage Handoff Context");
    expect(revPrompt).toContain("Stage output for Implementation");
    expect(revPrompt).not.toContain("# Structured Workspace Handoff Capsule");

    // Coordination signals emitted and zero leaked leases
    expect(coordinationStore.listActiveLeases("billing-repo", NOW)).toHaveLength(0);
    const persisted = store.loadSwarmRun("swarm-pipeline-1");
    expect(persisted?.status).toBe("completed");
    expect(events.filter((e) => e.kind === "wave_started")).toHaveLength(4);
  });

  it("runs dag topology with composeGoal + executeComposedPlan, mid-run replanning on 429, Hive persistence, and HeadraceStore records", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const hiveStore = new HiveMemoryStore(store);
    const coordinationStore = new HiveCoordinationStore(store);
    const pool = makeFourFamilyPool().slice(0, 3);
    const events: SwarmEvent[] = [];

    const mockAdapter = new MockProviderAdapter({ allowAll: true });
    // Inject a mid-DAG 429 on claude-max-1 so executeComposedPlan triggers replanRemainingNodes & worker_failover
    mockAdapter.injectFault("claude-max-1", {
      provider: "anthropic",
      httpStatus: 429,
      message: "Rate limit exceeded; try again in 30 minutes",
      windowKind: "burst_5h",
    });

    const result = await executeSwarm(
      {
        swarmId: "swarm-dag-1",
        goal: "Build rate-limited webhook dispatcher with unit tests and adversarial code review",
        topology: "dag",
        preset: "quality_first",
        workspaceId: "webhook-repo",
      },
      {
        accounts: pool,
        adapters: new AdapterRegistry([mockAdapter]),
        store,
        hiveStore,
        coordinationStore,
        packId: "backend-cicd",
        maxParallel: 4,
        onEvent: (ev) => events.push(ev),
        nowMs: () => NOW,
      },
    );

    expect(result.record.status).toBe("completed");
    expect(result.dagReport?.status).toBe("completed");
    expect(result.record.results.length).toBeGreaterThanOrEqual(3);
    expect(result.record.results.every((r) => r.status === "completed")).toBe(true);

    // Failover event observed from mid-DAG 429 + replanning
    expect(events.some((e) => e.kind === "worker_failover")).toBe(true);
    expect(events.some((e) => e.kind === "swarm_completed")).toBe(true);

    // Persisted in HeadraceStore swarms list + Hive blackboard populated + zero leaked leases
    const loaded = store.loadSwarmRun("swarm-dag-1");
    expect(loaded?.status).toBe("completed");
    expect(store.listSwarmRuns().map((r) => r.swarmId)).toContain("swarm-dag-1");
    const hiveHits = hiveStore.query({
      workspaceId: "webhook-repo",
      query: "webhook dispatcher",
      nowMs: NOW,
    });
    expect(hiveHits.length).toBeGreaterThan(0);
    expect(coordinationStore.listActiveLeases("webhook-repo", NOW)).toHaveLength(0);
  });

  it("handles mid-swarm dual-pool Antigravity 3p -> gemini 429 failover without locking out the gemini pool", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const agy = makeDualPoolAntigravityAccount("agy-dual-1");
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const events: SwarmEvent[] = [];

    const adapter = new ProgrammableSwarmAdapter(async (account, req, callbacks) => {
      if (req.model === "claude-opus-5-5-high") {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: req.model,
            httpStatus: 429,
            windowKind: "burst_5h",
            message: "Antigravity 3P quota exhausted; try again in 2 hours",
          },
        };
      }
      const out = `Recovered seamlessly on ${account.id} (${req.model})!`;
      callbacks?.onDelta(out);
      return okResponse(req.model, out);
    });

    const result = await executeSwarm(
      {
        swarmId: "swarm-agy-dualpool-failover",
        goal: "Audit distributed lock safety",
        topology: "pipeline",
        workers: [
          {
            id: "audit-1",
            role: "reviewer",
            title: "Lock Safety Audit",
            prompt: "Review vault lock reclamation semantics",
            preferredModel: "claude-opus-5-5-high",
          },
        ],
      },
      {
        accounts: [agy],
        adapters: new AdapterRegistry([adapter]),
        store,
        authBroker,
        onEvent: (ev) => events.push(ev),
        nowMs: () => NOW,
      },
    );

    expect(result.record.status).toBe("completed");
    const workerRes = result.record.results[0];
    expect(workerRes?.status).toBe("completed");
    expect(workerRes?.attempts).toBe(2);
    expect(workerRes?.accountId).toBe("agy-dual-1");
    expect(workerRes?.modelId).toBe("gemini-4-neon-xhigh");
    expect(workerRes?.family).toBe("google");

    // Verify 3p pool is marked exhausted while gemini pool AND account health remain healthy!
    expect(agy.health).toBe("healthy");
    expect(
      agy.quota.windows.find((w) => w.poolId === "3p" && w.kind === "burst_5h")?.remainingFraction,
    ).toBe(0);
    expect(
      agy.quota.windows.find((w) => w.poolId === "gemini" && w.kind === "burst_5h")
        ?.remainingFraction,
    ).toBe(0.9);
    expect(isAccountUnavailable(agy, [agy], NOW, { poolId: "3p" })).toBe(true);
    expect(isAccountUnavailable(agy, [agy], NOW, { poolId: "gemini" })).toBe(false);

    // Verify worker_failover event recorded exact dual-pool metadata
    const failoverEv = events.find((e) => e.kind === "worker_failover");
    expect(failoverEv).toBeDefined();
    expect(failoverEv?.data?.fromPoolId).toBe("3p");
    expect(failoverEv?.data?.poolScopedOnly).toBe(true);
    expect(failoverEv?.data?.errorClass).toBe("rate_limit_burst");

    // Adapter call sequence: first 3p claude-opus-5-5-high, then gemini-4-neon-xhigh on same account
    expect(adapter.calls.map((c) => `${c.accountId}:${c.model}`)).toEqual([
      "agy-dual-1:claude-opus-5-5-high",
      "agy-dual-1:gemini-4-neon-xhigh",
    ]);
  });

  it("chains multi-hop failover across Antigravity 3p -> Antigravity gemini -> auth_expired account -> healthy fallback account", async () => {
    const agy = makeDualPoolAntigravityAccount("agy-1");
    const [claudeMax2, codexPro1] = makeFourFamilyPool().slice(0, 2) as [
      AccountRecord,
      AccountRecord,
    ];
    claudeMax2.id = "claude-max-2";
    claudeMax2.label = "Claude Max #2";
    // Make Claude Max #2 clearly outrank Codex Pro #1 (conserved weekly quota) so failover order
    // is deterministic: agy-1:3p -> agy-1:gemini -> claude-max-2 (401 auth_expired) -> codex-pro-1.
    claudeMax2.quota.windows = [
      {
        kind: "burst_5h",
        remainingFraction: 0.98,
        windowDurationMs: 5 * HOUR_MS,
        resetsAt: isoOffset(4 * HOUR_MS),
      },
      {
        kind: "weekly",
        remainingFraction: 0.98,
        windowDurationMs: 7 * DAY_MS,
        resetsAt: isoOffset(12 * HOUR_MS),
      },
    ];
    codexPro1.quota.windows = [
      {
        kind: "burst_5h",
        remainingFraction: 0.7,
        windowDurationMs: 5 * HOUR_MS,
        resetsAt: isoOffset(4.5 * HOUR_MS),
      },
      {
        kind: "weekly",
        remainingFraction: 0.35,
        windowDurationMs: 7 * DAY_MS,
        resetsAt: isoOffset(6 * DAY_MS),
      },
    ];
    const pool = [agy, claudeMax2, codexPro1];
    const events: SwarmEvent[] = [];

    const adapter = new ProgrammableSwarmAdapter(async (account, req, callbacks) => {
      if (account.id === "agy-1") {
        const err: AuthErrorSignal = {
          accountId: account.id,
          provider: account.provider,
          modelId: req.model,
          httpStatus: 429,
          windowKind: "burst_5h",
          message: `429 quota exhausted on ${req.model}`,
        };
        return { ok: false, error: err };
      }
      if (account.id === "claude-max-2") {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: req.model,
            httpStatus: 401,
            message:
              "401 unauthorized token expired for user@example.com sk-ant-secret12345678901234567890",
          },
        };
      }
      const out = `Completed on fallback ${account.id} (${req.model})`;
      callbacks?.onDelta(out);
      return okResponse(req.model, out);
    });

    const result = await executeSwarm(
      {
        goal: "Verify multi-hop failover chain",
        topology: "pipeline",
        workers: [
          {
            id: "w-hop",
            role: "implementer",
            title: "Multi-Hop Worker",
            prompt: "Run resilience check",
            preferredProvider: "antigravity",
            preferredModel: "claude-opus-5-5-high",
          },
        ],
      },
      {
        accounts: pool,
        adapters: new AdapterRegistry([adapter]),
        onEvent: (ev) => events.push(ev),
        nowMs: () => NOW,
      },
    );

    expect(result.record.status).toBe("completed");
    expect(result.record.results[0]?.accountId).toBe("codex-pro-1");
    expect(result.record.results[0]?.attempts).toBe(4);
    expect(adapter.calls.map((c) => `${c.accountId}:${c.model}`)).toEqual([
      "agy-1:claude-opus-5-5-high",
      "agy-1:gemini-4-neon-xhigh",
      "claude-max-2:claude-opus-4-6",
      "codex-pro-1:gpt-6.3-astra",
    ]);
    expect(agy.health).toBe("throttled_burst");
    expect(claudeMax2.health).toBe("auth_expired");

    const failoverEvents = events.filter((e) => e.kind === "worker_failover");
    expect(failoverEvents.length).toBe(3);

    // Ensure raw secrets and emails were scrubbed from all emitted & persisted events
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("user@example.com");
    expect(serialized).not.toContain("sk-ant-secret12345678901234567890");
  });

  it("cancels cleanly on AbortSignal, stopping in-flight adapters and releasing all QuotaReservationBook reservations & HiveCoordinationStore leases", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const coordinationStore = new HiveCoordinationStore(store);
    const quotaReservations = new QuotaReservationBook();
    const pacer = new RequestPacer();
    const pool = makeFourFamilyPool().slice(0, 3);
    const events: SwarmEvent[] = [];
    const controller = new AbortController();

    let startedCount = 0;
    let resolveAllStarted: (() => void) | undefined;
    const allStarted = new Promise<void>((resolve) => {
      resolveAllStarted = resolve;
    });
    let observedInFlightReservations = 0;
    let observedInFlightLeases = 0;
    let observedAborts = 0;

    const adapter = new ProgrammableSwarmAdapter(async (account, req, _callbacks, signal) => {
      startedCount += 1;
      if (startedCount === 3) {
        observedInFlightReservations = quotaReservations.activeCount(undefined, NOW);
        observedInFlightLeases = coordinationStore.listActiveLeases("cancel-repo", NOW).length;
        resolveAllStarted?.();
      }
      return new Promise<AdapterExecutionResult>((resolve) => {
        if (signal?.aborted) {
          observedAborts += 1;
          resolve({
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: req.model,
              aborted: true,
              message: "Aborted immediately.",
            },
          });
          return;
        }
        const onAbort = () => {
          observedAborts += 1;
          resolve({
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: req.model,
              aborted: true,
              message: "Aborted mid-flight.",
            },
          });
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    });

    const runPromise = executeSwarm(
      {
        swarmId: "swarm-abort-test",
        goal: "Long running fanout task to cancel mid-flight",
        topology: "fanout",
        workspaceId: "cancel-repo",
      },
      {
        accounts: pool,
        adapters: new AdapterRegistry([adapter]),
        store,
        coordinationStore,
        quotaReservations,
        pacer,
        fanoutCount: 3,
        maxParallel: 3,
        scopePathsByWorker: {
          "worker-1": ["src/alpha.ts"],
          "worker-2": ["src/beta.ts"],
          "worker-3": ["src/gamma.ts"],
        },
        signal: controller.signal,
        onEvent: (ev) => events.push(ev),
        nowMs: () => NOW,
      },
    );

    await allStarted;
    expect(observedInFlightReservations).toBe(3);
    expect(observedInFlightLeases).toBe(3);

    controller.abort(new Error("Operator pressed Ctrl+C"));
    const result = await runPromise;

    expect(result.record.status).toBe("cancelled");
    expect(result.record.synthesis).toBeUndefined();
    expect(result.record.results.every((r) => r.status === "cancelled")).toBe(true);
    expect(observedAborts).toBe(3);

    // Zero leaked reservations, zero leaked leases, zero leaked activeTasks!
    expect(quotaReservations.activeCount(undefined, NOW)).toBe(0);
    expect(coordinationStore.listActiveLeases("cancel-repo", NOW)).toHaveLength(0);
    expect(pool.every((a) => a.activeTasks === 0)).toBe(true);

    // Persisted cancellation state & emitted swarm_cancelled event
    expect(events.some((e) => e.kind === "swarm_cancelled")).toBe(true);
    expect(events.some((e) => e.kind === "synthesizer_started")).toBe(false);
    expect(store.loadSwarmRun("swarm-abort-test")?.status).toBe("cancelled");
  });

  it("supports --dry-run planning mode across fanout, pipeline, and dag without invoking providers or mutating state", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const pool = makeFourFamilyPool();
    const poolBefore = JSON.stringify(pool);
    const spyAdapter = new MockProviderAdapter({ allowAll: true });
    const events: SwarmEvent[] = [];

    // 1. Fanout dry-run (with spy adapter present — must NEVER be called)
    const fanoutDry = await executeSwarm(
      {
        goal: "Evaluate consensus algorithms",
        topology: "fanout",
        preset: "balanced",
      },
      {
        accounts: pool,
        adapters: new AdapterRegistry([spyAdapter]),
        store,
        dryRun: true,
        fanoutCount: 3,
        crossFamily: true,
        onEvent: (ev) => events.push(ev),
        nowMs: () => NOW,
      },
    );

    expect(fanoutDry.dryRun).toBe(true);
    expect(fanoutDry.record.status).toBe("completed");
    expect(fanoutDry.dryRunPlan?.workers).toHaveLength(3);
    expect(fanoutDry.dryRunPlan?.synthesizer?.modelId).toBeDefined();
    expect(fanoutDry.dryRunPlan?.modelFamilies.length).toBe(3);
    expect(fanoutDry.dryRunPlan?.totalEstimatedAvoidedPaygUsd).toBeGreaterThan(0);
    expect(fanoutDry.record.results.every((r) => r.status === "skipped" && r.attempts === 0)).toBe(
      true,
    );
    expect(spyAdapter.callLog).toHaveLength(0);
    expect(JSON.stringify(pool)).toBe(poolBefore);
    expect(store.listSwarmRuns()).toHaveLength(0);
    expect(store.readLedgerEntries(50)).toHaveLength(0);
    expect(events.some((e) => e.kind === "worker_routed" && e.data?.dryRun === true)).toBe(true);

    // 2. Pipeline dry-run (without even passing adapters!)
    const pipelineDry = await executeSwarm(
      {
        goal: "Refactor auth middleware",
        topology: "pipeline",
      },
      {
        accounts: pool,
        dryRun: true,
        nowMs: () => NOW,
      },
    );
    expect(pipelineDry.dryRun).toBe(true);
    expect(pipelineDry.dryRunPlan?.workers.map((w) => w.workerId)).toEqual([
      "architect",
      "implementer",
      "reviewer",
      "verifier",
    ]);
    const plannedImpl = pipelineDry.dryRunPlan?.workers.find((w) => w.workerId === "implementer");
    const plannedRev = pipelineDry.dryRunPlan?.workers.find((w) => w.workerId === "reviewer");
    expect(plannedImpl?.family).toBeDefined();
    expect(plannedRev?.family).toBeDefined();
    expect(plannedRev?.family).not.toBe(plannedImpl?.family);

    // 3. DAG dry-run
    const dagDry = await executeSwarm(
      {
        goal: "Ship checkout API with adversarial review",
        topology: "dag",
      },
      {
        accounts: pool,
        dryRun: true,
        packId: "backend-cicd",
        nowMs: () => NOW,
      },
    );
    expect(dagDry.dryRun).toBe(true);
    expect(dagDry.dryRunPlan?.composedPlan?.nodes.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(pool)).toBe(poolBefore);
  });

  it("validates inputs strictly, survives subscriber errors, and handles pre-aborted signals cleanly", async () => {
    const pool = makeFourFamilyPool().slice(0, 2);

    await expect(
      executeSwarm({ goal: "   ", topology: "fanout" }, { accounts: pool, dryRun: true }),
    ).rejects.toThrow(/non-empty 'goal'/i);

    await expect(
      executeSwarm(
        { swarmId: "../escape", goal: "test", topology: "fanout" },
        { accounts: pool, dryRun: true },
      ),
    ).rejects.toThrow(/Invalid swarmId/i);

    await expect(
      executeSwarm(
        { goal: "test", topology: "fanout" },
        { accounts: pool, dryRun: true, maxParallel: 17 },
      ),
    ).rejects.toThrow(/maxParallel/i);

    await expect(
      executeSwarm({ goal: "test", topology: "fanout" }, { accounts: pool }),
    ).rejects.toThrow(/options\.adapters/i);

    // Pre-aborted signal returns cancelled immediately without invoking adapters
    const preAborted = new AbortController();
    preAborted.abort();
    const mock = new MockProviderAdapter({ allowAll: true });
    const cancelledRes = await executeSwarm(
      { goal: "Pre-cancelled task", topology: "fanout" },
      {
        accounts: pool,
        adapters: new AdapterRegistry([mock]),
        signal: preAborted.signal,
        onEvent: () => {
          throw new Error("Buggy SSE subscriber");
        },
        nowMs: () => NOW,
      },
    );
    expect(cancelledRes.record.status).toBe("cancelled");
    expect(mock.callLog).toHaveLength(0);
  });

  it("supports custom pipeline stages[], skips downstream stages on unrecoverable failure, and emits a failure HandoffCapsule", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const hiveStore = new HiveMemoryStore(store);
    const pool = makeFourFamilyPool().slice(0, 3);
    const events: SwarmEvent[] = [];

    const adapter = new ProgrammableSwarmAdapter(async (account, req, callbacks) => {
      const prompt = req.messages[req.messages.length - 1]?.content ?? "";
      if (prompt.includes("Custom Build Stage")) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 400,
            message: "invalid_request: prompt schema mismatch",
          },
        };
      }
      const out = `OK via ${req.model}`;
      callbacks?.onDelta(out);
      return okResponse(req.model, out);
    });

    const result = await executeSwarm(
      {
        swarmId: "swarm-pipe-fail",
        goal: "Custom pipeline failure recovery",
        topology: "pipeline",
        workspaceId: "pipe-fail-repo",
      },
      {
        accounts: pool,
        adapters: new AdapterRegistry([adapter]),
        store,
        hiveStore,
        stages: [
          { id: "design", role: "architect", title: "Custom Design Stage" },
          { id: "build", role: "implementer", title: "Custom Build Stage" },
          { id: "audit", role: "reviewer", title: "Custom Audit Stage" },
        ],
        onEvent: (ev) => events.push(ev),
        nowMs: () => NOW,
      },
    );

    expect(result.record.status).toBe("failed");
    expect(result.record.results.map((r) => `${r.workerId}:${r.status}`)).toEqual([
      "design:completed",
      "build:failed",
      "audit:skipped",
    ]);
    expect(result.handoffCapsule).toBeDefined();
    expect(result.handoffCapsule?.workspaceId).toBe("pipe-fail-repo");
    expect(events.some((e) => e.kind === "swarm_failed")).toBe(true);
    expect(store.loadSwarmRun("swarm-pipe-fail")?.status).toBe("failed");
  });

  it("executes custom diamond DAG workers in parallel waves and cancels DAG mid-flight with full reservation & lease cleanup", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const coordinationStore = new HiveCoordinationStore(store);
    const quotaReservations = new QuotaReservationBook();
    const pool = makeFourFamilyPool().slice(0, 3);

    // 1. Diamond DAG: root -> (branch-a || branch-b) -> review (crossFamilyReviewOf branch-a)
    const diamondAdapter = new ProgrammableSwarmAdapter(async (account, req, callbacks) => {
      await new Promise((r) => setTimeout(r, 20));
      const out = `Diamond stage output from ${account.id} (${req.model})`;
      callbacks?.onDelta(out);
      return okResponse(req.model, out);
    });

    const diamondRes = await executeSwarm(
      {
        swarmId: "swarm-diamond-dag",
        goal: "Parallel diamond DAG verification",
        topology: "dag",
        workspaceId: "diamond-repo",
        workers: [
          { id: "root", role: "architect", title: "Root Spec", prompt: "Define schema" },
          {
            id: "branch-a",
            role: "implementer",
            title: "Branch A",
            prompt: "Build service A",
            dependsOn: ["root"],
          },
          {
            id: "branch-b",
            role: "implementer",
            title: "Branch B",
            prompt: "Build service B",
            dependsOn: ["root"],
          },
          {
            id: "review",
            role: "reviewer",
            title: "Cross-Family Review",
            prompt: "Audit both branches",
            dependsOn: ["branch-a", "branch-b"],
            crossFamilyReviewOf: "branch-a",
            readOnly: true,
          },
        ],
      },
      {
        accounts: pool,
        adapters: new AdapterRegistry([diamondAdapter]),
        store,
        coordinationStore,
        quotaReservations,
        maxParallel: 4,
        nowMs: () => NOW,
      },
    );

    expect(diamondRes.record.status).toBe("completed");
    expect(diamondRes.record.results.every((r) => r.status === "completed")).toBe(true);
    expect(diamondAdapter.maxConcurrent).toBeGreaterThanOrEqual(2);
    const branchA = diamondRes.record.results.find((r) => r.workerId === "branch-a");
    const review = diamondRes.record.results.find((r) => r.workerId === "review");
    expect(review?.family).not.toBe(branchA?.family);
    expect(quotaReservations.activeCount(undefined, NOW)).toBe(0);
    expect(coordinationStore.listActiveLeases("diamond-repo", NOW)).toHaveLength(0);

    // 2. Abort mid-flight during DAG wave execution
    const controller = new AbortController();
    let resolveStarted: (() => void) | undefined;
    const started = new Promise<void>((r) => {
      resolveStarted = r;
    });
    const slowDagAdapter = new ProgrammableSwarmAdapter(async (account, req, _cb, signal) => {
      resolveStarted?.();
      return new Promise<AdapterExecutionResult>((resolve) => {
        signal?.addEventListener(
          "abort",
          () => {
            resolve({
              ok: false,
              error: {
                accountId: account.id,
                provider: account.provider,
                modelId: req.model,
                aborted: true,
                message: "DAG aborted mid-flight.",
              },
            });
          },
          { once: true },
        );
      });
    });

    const abortDagPromise = executeSwarm(
      {
        swarmId: "swarm-dag-abort",
        goal: "Abortable DAG",
        topology: "dag",
        workspaceId: "diamond-abort-repo",
        workers: [
          { id: "stage-1", role: "implementer", title: "Stage 1", prompt: "Do long work" },
          {
            id: "stage-2",
            role: "verifier",
            title: "Stage 2",
            prompt: "Verify work",
            dependsOn: ["stage-1"],
          },
        ],
      },
      {
        accounts: pool,
        adapters: new AdapterRegistry([slowDagAdapter]),
        store,
        coordinationStore,
        quotaReservations,
        scopePathsByWorker: { "stage-1": ["src/dag-target.ts"] },
        signal: controller.signal,
        nowMs: () => NOW,
      },
    );

    await started;
    expect(quotaReservations.activeCount(undefined, NOW)).toBe(1);
    expect(coordinationStore.listActiveLeases("diamond-abort-repo", NOW)).toHaveLength(1);
    controller.abort();

    const abortedDagRes = await abortDagPromise;
    expect(abortedDagRes.record.status).toBe("cancelled");
    expect(quotaReservations.activeCount(undefined, NOW)).toBe(0);
    expect(coordinationStore.listActiveLeases("diamond-abort-repo", NOW)).toHaveLength(0);
    expect(pool.every((a) => a.activeTasks === 0)).toBe(true);
    expect(store.loadSwarmRun("swarm-dag-abort")?.status).toBe("cancelled");
  });

  it("queues fanout workers cleanly under maxConcurrency=1, supports DAG dual-pool 3p->gemini failover, and handles empty pools safely", async () => {
    // 1. Fanout contention queuing under maxConcurrency=1
    const singleAccount = makeFourFamilyPool()[0] as AccountRecord;
    singleAccount.maxConcurrency = 1;
    const queueAdapter = new ProgrammableSwarmAdapter(async (account, req, callbacks) => {
      await new Promise((r) => setTimeout(r, 15));
      const out = `Queued response from ${account.id} (${req.model})`;
      callbacks?.onDelta(out);
      return okResponse(req.model, out);
    });

    const queuedRes = await executeSwarm(
      {
        goal: "Queue 3 fanout workers through a single concurrency=1 account",
        topology: "fanout",
      },
      {
        accounts: [singleAccount],
        adapters: new AdapterRegistry([queueAdapter]),
        fanoutCount: 3,
        maxParallel: 3,
        nowMs: () => NOW,
      },
    );
    expect(queuedRes.record.status).toBe("completed");
    expect(queuedRes.record.results.every((r) => r.status === "completed")).toBe(true);
    expect(queuedRes.record.synthesis?.status).toBe("completed");
    expect(queueAdapter.maxConcurrent).toBe(1);
    expect(singleAccount.activeTasks).toBe(0);

    // 2. DAG dual-pool Antigravity 3p -> gemini 429 failover
    const agy = makeDualPoolAntigravityAccount("agy-dag-dual");
    const dagEvents: SwarmEvent[] = [];
    const dagDualAdapter = new ProgrammableSwarmAdapter(async (account, req, callbacks) => {
      if (req.model === "claude-opus-5-5-high") {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: req.model,
            httpStatus: 429,
            windowKind: "burst_5h",
            message: "3P burst exhausted",
          },
        };
      }
      const out = `DAG recovered on ${req.model}`;
      callbacks?.onDelta(out);
      return okResponse(req.model, out);
    });

    const dagDualRes = await executeSwarm(
      {
        goal: "Verify DAG dual-pool failover",
        topology: "dag",
        workers: [
          {
            id: "dag-3p-stage",
            role: "architect",
            title: "Architecture Spec",
            prompt: "Draft spec",
            preferredModel: "claude-opus-5-5-high",
          },
        ],
      },
      {
        accounts: [agy],
        adapters: new AdapterRegistry([dagDualAdapter]),
        onEvent: (ev) => dagEvents.push(ev),
        nowMs: () => NOW,
      },
    );
    expect(dagDualRes.record.status).toBe("completed");
    expect(dagDualRes.record.results[0]?.modelId).toBe("gemini-4-neon-xhigh");
    expect(dagDualRes.record.results[0]?.attempts).toBe(2);
    expect(agy.health).toBe("healthy");
    expect(dagEvents.some((e) => e.kind === "worker_failover")).toBe(true);

    // 3. Empty account pool fails gracefully without crashing
    const emptyRes = await executeSwarm(
      { goal: "Run with no accounts", topology: "fanout" },
      {
        accounts: [],
        adapters: new AdapterRegistry([new MockProviderAdapter({ allowAll: true })]),
        nowMs: () => NOW,
      },
    );
    expect(emptyRes.record.status).toBe("failed");
    expect(emptyRes.record.results[0]?.status).toBe("failed");
  });

  it("keeps dual-pool failover scoped under concurrent reservations, honors error.poolId, and preserves weekly windows on burst 429", () => {
    const authBroker = new AuthBroker();
    const quotaReservations = new QuotaReservationBook();

    // 1. Concurrent reservation exhausting sibling `gemini` transiently MUST NOT lock account globally on 3p 429!
    const agy = makeDualPoolAntigravityAccount("agy-res-lock", {
      gemini5h: 0.15,
      threeP5h: 0.5,
    });
    // Worker 1 holds a heavy 18% reservation on `gemini` (0.15 - 0.18 <= 0.02)
    quotaReservations.reserveForTaskWeight(agy.id, "heavy", 60_000, NOW, "gemini");
    // Caller also passes caller-local excludedAccountPools containing gemini
    const res1 = recordFailoverWithDualPoolAwareness({
      authBroker,
      account: agy,
      error: {
        accountId: agy.id,
        provider: agy.provider,
        modelId: "claude-opus-5-5-high",
        httpStatus: 429,
        windowKind: "burst_5h",
        message: "3p burst 429",
      },
      modelId: "claude-opus-5-5-high",
      weight: "heavy",
      nowMs: NOW,
      quotaReservations,
      excludedAccountPools: new Set([`${agy.id}:gemini`]),
    });
    expect(res1.poolScopedOnly).toBe(true);
    expect(res1.failedPoolId).toBe("3p");
    expect(agy.health).toBe("healthy");
    expect(agy.cooldownUntil).toBeUndefined();

    // 2. Freshly added agy_cli account without quotaPools/windows honors error.poolId and stays healthy for gemini
    const freshAgy: AccountRecord = {
      ...makeDualPoolAntigravityAccount("agy-fresh"),
      quotaPools: undefined,
      quota: { capturedAt: new Date(NOW).toISOString(), source: "manual", windows: [] },
    };
    const res2 = recordFailoverWithDualPoolAwareness({
      authBroker,
      account: freshAgy,
      error: {
        accountId: freshAgy.id,
        provider: freshAgy.provider,
        modelId: "claude-opus-5-5-high",
        httpStatus: 429,
        poolId: "3p",
        windowKind: "burst_5h",
        message: "3p burst limit",
      },
      modelId: "claude-opus-5-5-high",
      weight: "medium",
      nowMs: NOW,
    });
    expect(res2.poolScopedOnly).toBe(true);
    expect(freshAgy.health).toBe("healthy");

    // 3. Burst 429 on `3p` when only a `weekly` window exists MUST upsert `burst_5h` and NOT overwrite `weekly`!
    const weeklyOnlyAgy: AccountRecord = {
      ...makeDualPoolAntigravityAccount("agy-weekly-only"),
      quota: {
        capturedAt: new Date(NOW).toISOString(),
        source: "cli_rpc",
        windows: [
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.6,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(NOW + 5 * DAY_MS).toISOString(),
            capturedAt: new Date(NOW).toISOString(),
          },
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.9,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(NOW + 5 * DAY_MS).toISOString(),
            capturedAt: new Date(NOW).toISOString(),
          },
        ],
      },
    };
    recordFailoverWithDualPoolAwareness({
      authBroker,
      account: weeklyOnlyAgy,
      error: {
        accountId: weeklyOnlyAgy.id,
        provider: weeklyOnlyAgy.provider,
        modelId: "claude-opus-5-5-high",
        httpStatus: 429,
        windowKind: "burst_5h",
        message: "15m burst limit",
      },
      modelId: "claude-opus-5-5-high",
      weight: "medium",
      nowMs: NOW,
    });
    const threePWeekly = weeklyOnlyAgy.quota.windows.find(
      (w) => w.poolId === "3p" && w.kind === "weekly",
    );
    const threePBurst = weeklyOnlyAgy.quota.windows.find(
      (w) => w.poolId === "3p" && w.kind === "burst_5h",
    );
    expect(threePWeekly?.remainingFraction).toBe(0.6);
    expect(threePBurst?.remainingFraction).toBe(0);
  });

  it("aborts sibling fanout lanes on uncaught verifier error, preserves crossFamily under maxConcurrency contention, and respects isAccountActive TOCTOU guard", async () => {
    const home = makeTempHome("headrace-v09-fanout-err-");
    const store = new HeadraceStore(home);
    const coordinationStore = new HiveCoordinationStore(store);

    // 1. Uncaught throw inside verifyWorker aborts sibling lane cleanly with zero leaked leases/activeTasks
    const pool = makeFourFamilyPool().slice(0, 2);
    let siblingAborted = false;
    let releaseSecond!: () => void;
    const secondStarted = new Promise<void>((r) => {
      releaseSecond = r;
    });
    const laneAdapter = new ProgrammableSwarmAdapter(async (_acc, req, _cb, signal) => {
      if (req.messages.some((m) => m.content.includes("slow-sibling"))) {
        releaseSecond();
        await new Promise<void>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              siblingAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return {
          ok: false,
          error: {
            accountId: _acc.id,
            provider: _acc.provider,
            aborted: true,
            message: "aborted",
          },
        };
      }
      await secondStarted;
      return okResponse(req.model, "fast output");
    });

    await expect(
      executeSwarm(
        {
          swarmId: "swarm-lane-crash",
          goal: "Test uncaught lane error",
          topology: "fanout",
          workspaceId: "lane-crash-ws",
        },
        {
          accounts: pool,
          adapters: new AdapterRegistry([laneAdapter]),
          store,
          coordinationStore,
          tasks: ["fast-crasher", "slow-sibling"],
          maxParallel: 2,
          verifyWorker: async (worker) => {
            if (worker.prompt.includes("fast-crasher")) {
              throw new Error("Verifier exploded unexpectedly");
            }
            return true;
          },
          nowMs: () => NOW,
        },
      ),
    ).rejects.toThrow("Verifier exploded unexpectedly");

    expect(siblingAborted).toBe(true);
    expect(pool.every((a) => a.activeTasks === 0)).toBe(true);
    expect(coordinationStore.listActiveLeases("lane-crash-ws", NOW)).toHaveLength(0);
    expect(store.loadSwarmRun("swarm-lane-crash")?.status).toBe("failed");

    // 2. Fanout with crossFamily=true on dual-pool account (maxConcurrency=1) preserves distinct families!
    const dualOneSlot = makeDualPoolAntigravityAccount("agy-one-slot");
    dualOneSlot.maxConcurrency = 1;
    const seenModels: string[] = [];
    const crossAdapter = new ProgrammableSwarmAdapter(async (_acc, req) => {
      seenModels.push(req.model);
      await new Promise((r) => setTimeout(r, 15));
      return okResponse(req.model, `ran ${req.model}`);
    });
    const crossRes = await executeSwarm(
      { goal: "Cross-family on 1-slot dual-pool account", topology: "fanout" },
      {
        accounts: [dualOneSlot],
        adapters: new AdapterRegistry([crossAdapter]),
        fanoutCount: 2,
        maxParallel: 2,
        crossFamily: true,
        runSynthesizer: false,
        nowMs: () => NOW,
      },
    );
    expect(crossRes.record.status).toBe("completed");
    const families = new Set(crossRes.record.results.map((r) => r.family));
    expect(families.size).toBe(2);
    expect(seenModels.some((m) => m.startsWith("gemini-"))).toBe(true);
    expect(seenModels.some((m) => m.startsWith("claude-"))).toBe(true);

    // 3. isAccountActive / getAccounts TOCTOU guard skips an account marked deleting mid-swarm
    const twoAccounts = makeFourFamilyPool().slice(0, 2);
    const firstAccId = twoAccounts[0]?.id ?? "";
    const secondAccId = twoAccounts[1]?.id ?? "";
    const deleting = new Set<string>([firstAccId]);
    const dispatchedIds: string[] = [];
    const toctouAdapter = new ProgrammableSwarmAdapter(async (acc, req) => {
      dispatchedIds.push(acc.id);
      return okResponse(req.model, `handled by ${acc.id}`);
    });
    const toctouRes = await executeSwarm(
      { goal: "Skip deleting account", topology: "fanout" },
      {
        accounts: twoAccounts,
        getAccounts: () => twoAccounts.filter((a) => !deleting.has(a.id)),
        isAccountActive: (a) => !deleting.has(a.id),
        adapters: new AdapterRegistry([toctouAdapter]),
        fanoutCount: 1,
        runSynthesizer: false,
        nowMs: () => NOW,
      },
    );
    expect(toctouRes.record.status).toBe("completed");
    expect(dispatchedIds).toEqual([secondAccId]);
  });

  it("honors options.allowedModels during dryRun planning and fails over on per-worker timeoutSec instead of treating timeout as caller abort", async () => {
    const pool = makeFourFamilyPool();

    // 1. dryRun: true MUST enforce options.allowedModels
    const dryRes = await executeSwarm(
      { goal: "Plan with strict model allowlist", topology: "fanout" },
      {
        accounts: pool,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        dryRun: true,
        fanoutCount: 2,
        allowedModels: ["claude-sonnet-4-6"],
        runSynthesizer: false,
        nowMs: () => NOW,
      },
    );
    expect(dryRes.dryRunPlan).toBeDefined();
    expect(dryRes.dryRunPlan?.workers.length).toBe(2);
    for (const planned of dryRes.dryRunPlan?.workers ?? []) {
      expect(planned.modelId).toBe("claude-sonnet-4-6");
    }

    // 2. Per-worker timeoutSec abort triggers failover (HTTP 504) instead of caller-abort fail-fast
    const twoAccounts = pool.slice(0, 2);
    const slowAccId = twoAccounts[0]?.id ?? "";
    const fastAccId = twoAccounts[1]?.id ?? "";
    const attemptedAccountIds: string[] = [];
    const timeoutAdapter = new ProgrammableSwarmAdapter(async (acc, req, _cb, signal) => {
      attemptedAccountIds.push(acc.id);
      if (acc.id === slowAccId) {
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          ok: false,
          error: {
            accountId: acc.id,
            provider: acc.provider,
            modelId: req.model,
            aborted: true,
            message: "Aborted by signal",
          },
        };
      }
      return okResponse(req.model, `recovered on ${acc.id}`);
    });

    const events: SwarmEvent[] = [];
    const timeoutRes = await executeSwarm(
      {
        goal: "Fail over on per-worker timeout",
        topology: "fanout",
        workers: [
          {
            id: "w-timeout",
            role: "researcher",
            title: "Timeout test worker",
            prompt: "Do work quickly",
            preferredAccountId: slowAccId,
            timeoutSec: 0.08,
          },
        ],
      },
      {
        accounts: twoAccounts,
        adapters: new AdapterRegistry([timeoutAdapter]),
        runSynthesizer: false,
        onEvent: (ev) => events.push(ev),
        nowMs: () => NOW,
      },
    );

    expect(timeoutRes.record.status).toBe("completed");
    expect(attemptedAccountIds).toEqual([slowAccId, fastAccId]);
    expect(timeoutRes.record.results[0]?.status).toBe("completed");
    expect(timeoutRes.record.results[0]?.accountId).toBe(fastAccId);
    expect(events.some((e) => e.kind === "worker_failover" && e.workerId === "w-timeout")).toBe(
      true,
    );
  });
});
