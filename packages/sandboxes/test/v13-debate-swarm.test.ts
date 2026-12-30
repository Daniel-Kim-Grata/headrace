import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  type ProviderAdapter,
} from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  HiveCoordinationStore,
  QuotaReservationBook,
  RequestPacer,
  type SwarmEvent,
  type SwarmWorkerResult,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DEBATE_ROUNDS,
  MAX_DEBATE_JUDGE_ENTRY_CHARS,
  MAX_DEBATE_PEER_DRAFT_CHARS,
  MAX_DEBATE_ROUNDS,
  MIN_DEBATE_ROUNDS,
  anonymizeDebaterLabel,
  buildDebateCritiquePrompt,
  buildDebateJudgePrompt,
  buildDebateRound1Prompt,
  buildDebateWorkers,
  buildSwarmSpec,
  executeSwarm,
  normalizeDebateRounds,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const tempDirs: string[] = [];

function makeTempHome(prefix = "headrace-v13-debate-"): string {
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

function makeThreeFamilyPool(): AccountRecord[] {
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
      id: "gemini-ultra-1",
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

interface RecordedCall {
  accountId: string;
  provider: string;
  model: string;
  prompt: string;
}

function makeRecordingRegistry(
  handler: (
    account: AccountRecord,
    req: CompletionRequest,
    callIndex: number,
    signal?: AbortSignal,
  ) => Promise<AdapterExecutionResult> | AdapterExecutionResult,
): { adapters: AdapterRegistry; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const adapter: ProviderAdapter = {
    name: "v13-debate-mock-adapter",
    supports: () => true,
    async complete(account, req, signal) {
      const idx = calls.length;
      const prompt = req.messages.map((m) => m.content).join("\n");
      calls.push({ accountId: account.id, provider: account.provider, model: req.model, prompt });
      return handler(account, req, idx, signal);
    },
    async completeStream(
      account: AccountRecord,
      req: CompletionRequest,
      callbacks?: CompletionStreamCallbacks,
      signal?: AbortSignal,
    ) {
      const idx = calls.length;
      const prompt = req.messages.map((m) => m.content).join("\n");
      calls.push({ accountId: account.id, provider: account.provider, model: req.model, prompt });
      const res = await handler(account, req, idx, signal);
      if (res.ok && callbacks?.onDelta) {
        callbacks.onDelta(res.response.content);
      }
      return res;
    },
  };
  return { adapters: new AdapterRegistry([adapter]), calls };
}

function okResponse(
  account: AccountRecord,
  model: string,
  content: string,
): AdapterExecutionResult {
  return {
    ok: true,
    response: {
      id: `resp-${account.id}-${model}`,
      model,
      content,
      finishReason: "stop",
      usage: { promptTokens: 400, completionTokens: 250, totalTokens: 650 },
    },
  };
}

describe("v1.3.0 Pillar 2 — debateSwarm unit helpers", () => {
  it("validates debate rounds strictly and defaults undefined to 2", () => {
    expect(DEFAULT_DEBATE_ROUNDS).toBe(2);
    expect(MIN_DEBATE_ROUNDS).toBe(1);
    expect(MAX_DEBATE_ROUNDS).toBe(4);
    expect(normalizeDebateRounds(undefined)).toBe(2);
    for (const valid of [1, 2, 3, 4]) {
      expect(normalizeDebateRounds(valid)).toBe(valid);
    }
    for (const invalid of [0, -1, 5, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "2", null, {}]) {
      expect(() => normalizeDebateRounds(invalid)).toThrow(/integer between 1 and 4/i);
    }
  });

  it("anonymizes debater slots 1..26 cleanly", () => {
    expect(anonymizeDebaterLabel(1)).toBe("Debater A");
    expect(anonymizeDebaterLabel(2)).toBe("Debater B");
    expect(anonymizeDebaterLabel(3)).toBe("Debater C");
    expect(anonymizeDebaterLabel(26)).toBe("Debater Z");
    expect(anonymizeDebaterLabel(0)).toBe("Debater A");
    expect(anonymizeDebaterLabel(99)).toBe("Debater Z");
  });

  it("materializes K*R debate workers preserving base worker preferences and wiring dependencies", () => {
    const workers = buildDebateWorkers({
      goal: "Design a zero-downtime migration plan",
      debaterCount: 3,
      rounds: 3,
      baseWorkers: [
        {
          id: "seat-1",
          role: "researcher",
          title: "Seat 1",
          prompt: "Focus on lock contention during backfill",
          preferredModel: "claude-opus-4-6",
          preferredProvider: "anthropic",
          preferredAccountId: "claude-max-1",
          effort: "high",
          timeoutSec: 90,
          maxTurns: 4,
          taskClass: "architecture_planning",
          weight: "heavy",
        },
        {
          id: "seat-2",
          role: "researcher",
          title: "Seat 2",
          prompt: "Design a zero-downtime migration plan",
          preferredModel: "gpt-6.3-astra",
          preferredProvider: "openai",
          effort: "medium",
        },
      ],
    });

    expect(workers).toHaveLength(6); // 2 debaters * 3 rounds
    expect(workers.map((w) => w.id)).toEqual([
      "debate-r1-d1",
      "debate-r1-d2",
      "debate-r2-d1",
      "debate-r2-d2",
      "debate-r3-d1",
      "debate-r3-d2",
    ]);

    const r1d1 = workers[0];
    expect(r1d1?.role).toBe("researcher");
    expect(r1d1?.round).toBe(1);
    expect(r1d1?.debaterSlot).toBe(1);
    expect(r1d1?.title).toBe("Round 1 Draft — Debater A");
    expect(r1d1?.readOnly).toBe(true);
    expect(r1d1?.dependsOn).toBeUndefined();
    expect(r1d1?.preferredModel).toBe("claude-opus-4-6");
    expect(r1d1?.preferredProvider).toBe("anthropic");
    expect(r1d1?.preferredAccountId).toBe("claude-max-1");
    expect(r1d1?.effort).toBe("high");
    expect(r1d1?.timeoutSec).toBe(90);
    expect(r1d1?.maxTurns).toBe(4);
    expect(r1d1?.taskClass).toBe("architecture_planning");
    expect(r1d1?.weight).toBe("heavy");
    expect(r1d1?.prompt).toContain("Focus on lock contention during backfill");
    expect(r1d1?.prompt).toContain("Proposal");
    expect(r1d1?.prompt).toContain("Key Assumptions & Trade-offs");
    expect(r1d1?.prompt).toContain("Risks & Edge Cases");
    expect(r1d1?.prompt).toContain("Verification Criteria");

    const r2d1 = workers[2];
    expect(r2d1?.role).toBe("reviewer");
    expect(r2d1?.round).toBe(2);
    expect(r2d1?.debaterSlot).toBe(1);
    expect(r2d1?.dependsOn).toEqual(["debate-r1-d1", "debate-r1-d2"]);
    expect(r2d1?.title).toBe("Round 2 Critique & Rebuttal — Debater A");
    expect(r2d1?.preferredModel).toBe("claude-opus-4-6");

    const r3d2 = workers[5];
    expect(r3d2?.round).toBe(3);
    expect(r3d2?.debaterSlot).toBe(2);
    expect(r3d2?.dependsOn).toEqual(["debate-r2-d1", "debate-r2-d2"]);
    expect(r3d2?.preferredModel).toBe("gpt-6.3-astra");
  });

  it("enforces blind anonymization, cross-family peer ordering, secret redaction, and char budgets in critique prompts", () => {
    const oversized = `${"A".repeat(MAX_DEBATE_PEER_DRAFT_CHARS + 1200)} sk-ant-api03-supersecretvalue123456789012345678901234567890`;
    const prompt = buildDebateCritiquePrompt({
      goal: "Choose a distributed lock algorithm",
      round: 2,
      totalRounds: 3,
      selfSlot: 1,
      selfFamily: "anthropic",
      selfPriorDraft: "Use lease fencing tokens with sk-proj-secret123456789012345678901234567890",
      peerDrafts: [
        {
          slot: 2,
          anonymousLabel: "claude-opus-4-6 (LEAK ATTEMPT)",
          family: "anthropic",
          output: "Same-family peer argument",
        },
        {
          slot: 3,
          anonymousLabel: "Debater C",
          family: "openai",
          output: oversized,
        },
        {
          slot: 4,
          anonymousLabel: "Debater D",
          family: "google",
          output: "Cross-family Google peer argument",
        },
      ],
    });

    // Strict blind anonymization: ZERO model/provider/family names in prompt
    for (const forbidden of [
      "claude-opus-4-6",
      "LEAK ATTEMPT",
      "anthropic",
      "openai",
      "google",
      "gpt-",
      "gemini-",
      "sk-ant-api03-supersecretvalue",
      "sk-proj-secret1234567890",
    ]) {
      expect(prompt).not.toContain(forbidden);
    }

    // Cross-family peers (Debater C [openai] & Debater D [google]) appear BEFORE same-family Debater B!
    const idxC = prompt.indexOf("## Debater C (Round 1)");
    const idxD = prompt.indexOf("## Debater D (Round 1)");
    const idxB = prompt.indexOf("## Debater B (Round 1)");
    expect(idxC).toBeGreaterThan(-1);
    expect(idxD).toBeGreaterThan(idxC);
    expect(idxB).toBeGreaterThan(idxD);

    // Budget enforced on oversized peer draft
    const cSection = prompt.slice(idxC, idxD);
    expect(cSection.length).toBeLessThanOrEqual(MAX_DEBATE_PEER_DRAFT_CHARS + 120);

    // Structured critique sections demanded
    expect(prompt).toContain("Blind Spots & Flaws in Peer Proposals");
    expect(prompt).toContain("Edge Cases & Concurrency/Security Risks");
    expect(prompt).toContain("Rebuttal & Concessions");
    expect(prompt).toContain("Revised Position");
  });

  it("builds Judge prompt with anonymized transcript and revealed Provenance & Round Matrix only at the end", () => {
    const oversizedOut = `${"X".repeat(MAX_DEBATE_JUDGE_ENTRY_CHARS + 1000)} sk-ant-api03-secretvalue123456789012345678901234567890`;
    const results: SwarmWorkerResult[] = [
      {
        workerId: "debate-r1-d1",
        role: "researcher",
        title: "Round 1 Draft — Debater A",
        round: 1,
        debaterSlot: 1,
        status: "completed",
        accountId: "claude-max-1",
        accountLabel: "Claude Max alice@example.com",
        provider: "anthropic",
        modelId: "claude-opus-4-6",
        family: "anthropic",
        durationMs: 120,
        attempts: 1,
        output: oversizedOut,
      },
      {
        workerId: "debate-r1-d2",
        role: "researcher",
        title: "Round 1 Draft — Debater B",
        round: 1,
        debaterSlot: 2,
        status: "completed",
        accountId: "codex-pro-1",
        accountLabel: "Codex Pro #1",
        provider: "openai",
        modelId: "gpt-6.3-astra",
        family: "openai",
        durationMs: 95,
        attempts: 1,
        output: "Draft B argument on monotonic clocks",
      },
      {
        workerId: "debate-r2-d1",
        role: "reviewer",
        title: "Round 2 Critique & Rebuttal — Debater A",
        round: 2,
        debaterSlot: 1,
        status: "completed",
        accountId: "claude-max-1",
        accountLabel: "Claude Max alice@example.com",
        provider: "anthropic",
        modelId: "claude-opus-4-6",
        family: "anthropic",
        durationMs: 140,
        attempts: 1,
        output: "Round 2 critique from A",
      },
    ];

    const judgePrompt = buildDebateJudgePrompt({
      goal: "Design monotonic lease renewals",
      totalRounds: 2,
      instruction: "Render the final verdict.",
      allWorkerResults: results,
    });

    // 4 required Judge sections
    expect(judgePrompt).toContain("Battle-Tested Consensus Answer");
    expect(judgePrompt).toContain("Blind Spots & Edge Cases Caught in Debate");
    expect(judgePrompt).toContain("Dissent Log");
    expect(judgePrompt).toContain("Provenance & Round Matrix");

    const matrixIdx = judgePrompt.indexOf("# Provenance & Round Matrix (Judge Reference)");
    expect(matrixIdx).toBeGreaterThan(-1);

    const beforeMatrix = judgePrompt.slice(0, matrixIdx);
    const matrixSection = judgePrompt.slice(matrixIdx);

    // Transcript before matrix does NOT expose model IDs, account labels, or raw secrets
    expect(beforeMatrix).not.toContain("claude-opus-4-6");
    expect(beforeMatrix).not.toContain("gpt-6.3-astra");
    expect(beforeMatrix).not.toContain("Codex Pro #1");
    expect(beforeMatrix).not.toContain("sk-ant-api03-secretvalue");
    expect(beforeMatrix).toContain("## Round 1 — Independent Drafts");
    expect(beforeMatrix).toContain("## Round 2 — Critiques & Rebuttals");

    // Matrix reveals provenance mapping & scrubs email PII from accountLabel
    expect(matrixSection).toContain("Debater A");
    expect(matrixSection).toContain("claude-opus-4-6");
    expect(matrixSection).toContain("gpt-6.3-astra");
    expect(matrixSection).toContain("anthropic");
    expect(matrixSection).toContain("openai");
    expect(matrixSection).toContain("120ms");
    expect(matrixSection).not.toContain("alice@example.com");

    // Entry truncation enforced
    expect(beforeMatrix.length).toBeLessThan(MAX_DEBATE_JUDGE_ENTRY_CHARS + 2_500);
  });

  it("buildDebateRound1Prompt formats clean independent-position prompt", () => {
    const prompt = buildDebateRound1Prompt("Evaluate Raft vs Paxos", "Debater B");
    expect(prompt).toContain("Debater B");
    expect(prompt).toContain("Evaluate Raft vs Paxos");
    expect(prompt).toContain("Verification Criteria");
  });
});

describe("v1.3.0 Pillar 2 — executeSwarm debate topology", () => {
  it("runs a 2-round cross-family live debate with strict blind peer anonymization, seat continuity, SSE wave events, and Judge synthesis", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const accounts = makeThreeFamilyPool();
    const events: SwarmEvent[] = [];

    const { adapters, calls } = makeRecordingRegistry((account, req) => {
      const prompt = req.messages.map((m) => m.content).join("\n");
      if (prompt.includes("# Judge / Synthesis Instructions")) {
        return okResponse(
          account,
          req.model,
          "## Battle-Tested Consensus Answer\nUse Raft with fencing tokens.\n## Provenance & Round Matrix\nComplete.",
        );
      }
      if (prompt.includes("Round 2 of 2")) {
        return okResponse(
          account,
          req.model,
          `R2 critique-token-${account.id}: challenged peer flaws and revised.`,
        );
      }
      return okResponse(
        account,
        req.model,
        `R1 unique-draft-marker-from-slot-${account.id === "claude-max-1" ? "alpha" : account.id === "codex-pro-1" ? "beta" : "gamma"}`,
      );
    });

    const res = await executeSwarm(
      {
        goal: "Design a multi-region leader election service",
        topology: "debate",
        preset: "balanced",
      },
      {
        accounts,
        adapters,
        store,
        fanoutCount: 3,
        debateRounds: 2,
        nowMs: () => NOW,
        onEvent: (ev) => events.push(ev),
      },
    );

    expect(res.dryRun).toBe(false);
    expect(res.record.status).toBe("completed");
    expect(res.record.topology).toBe("debate");
    expect(res.record.spec.debateRounds).toBe(2);
    expect(res.record.results).toHaveLength(6); // 3 debaters * 2 rounds
    expect(res.record.synthesis?.status).toBe("completed");
    expect(res.record.summary).toContain("Battle-Tested Consensus Answer");

    // Verify Round 1 dispatched across 3 distinct model families
    const r1Results = res.record.results.filter((r) => r.round === 1);
    const r2Results = res.record.results.filter((r) => r.round === 2);
    expect(r1Results).toHaveLength(3);
    expect(r2Results).toHaveLength(3);
    expect(new Set(r1Results.map((r) => r.family)).size).toBe(3);

    // Verify seat continuity: each debaterSlot kept its exact Round 1 (accountId, modelId) in Round 2
    for (const slot of [1, 2, 3]) {
      const r1 = r1Results.find((r) => r.debaterSlot === slot);
      const r2 = r2Results.find((r) => r.debaterSlot === slot);
      expect(r1?.status).toBe("completed");
      expect(r2?.status).toBe("completed");
      expect(r2?.accountId).toBe(r1?.accountId);
      expect(r2?.modelId).toBe(r1?.modelId);
      expect(r2?.family).toBe(r1?.family);
    }

    // Verify STRICT BLIND ANONYMIZATION on EVERY Round 2 prompt sent to the adapter
    const r2Calls = calls.filter((c) => c.prompt.includes("Round 2 of 2"));
    expect(r2Calls).toHaveLength(3);
    const forbiddenIdentityLeakStrings = [
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "gpt-6.3-astra",
      "gpt-5.4",
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "qwen3-coder-local",
      "claude-max-1",
      "codex-pro-1",
      "gemini-ultra-1",
      "ollama-local-1",
      "Claude Max #1",
      "Codex Pro #1",
      "Gemini Ultra #1",
      "anthropic",
      "openai",
      "google",
    ];
    for (const c of r2Calls) {
      for (const leak of forbiddenIdentityLeakStrings) {
        expect(c.prompt).not.toContain(leak);
      }
      // Must reference anonymized peer labels
      expect(c.prompt).toMatch(/## Debater [ABC] \(Round 1\)/);
      expect(c.prompt).toContain("# Your Previous Position");
    }

    // Verify Judge call received both Round 1 & Round 2 transcript + Provenance matrix
    const judgeCall = calls.find((c) => c.prompt.includes("# Judge / Synthesis Instructions"));
    expect(judgeCall).toBeDefined();
    expect(judgeCall?.prompt).toContain("## Round 1 — Independent Drafts");
    expect(judgeCall?.prompt).toContain("## Round 2 — Critiques & Rebuttals");
    expect(judgeCall?.prompt).toContain("# Provenance & Round Matrix (Judge Reference)");

    // Verify wave_started SSE metadata
    const waveEvents = events.filter((e) => e.kind === "wave_started");
    expect(waveEvents).toHaveLength(2);
    expect(waveEvents[0]?.data).toMatchObject({
      topology: "debate",
      wave: 0,
      round: 1,
      totalRounds: 2,
      phase: "independent_draft",
    });
    expect(waveEvents[1]?.data).toMatchObject({
      topology: "debate",
      wave: 1,
      round: 2,
      totalRounds: 2,
      phase: "critique_rebuttal",
    });

    // Verify atomic store persistence preserved round & debaterSlot
    const loaded = store.loadSwarmRun(res.record.swarmId);
    expect(loaded).not.toBeNull();
    expect(loaded?.topology).toBe("debate");
    expect(loaded?.spec.debateRounds).toBe(2);
    expect(loaded?.results.every((r) => r.round !== undefined && r.debaterSlot !== undefined)).toBe(
      true,
    );
  });

  it("runs a 3-round debate feeding Round 2 critiques into Round 3 blindly before Judge", async () => {
    const accounts = makeThreeFamilyPool();
    const { adapters, calls } = makeRecordingRegistry((account, req) => {
      const prompt = req.messages.map((m) => m.content).join("\n");
      if (prompt.includes("# Judge / Synthesis Instructions")) {
        return okResponse(account, req.model, "Final 3-round Judge verdict");
      }
      if (prompt.includes("Round 3 of 3")) {
        return okResponse(account, req.model, `R3-final-rebuttal-${account.provider}`);
      }
      if (prompt.includes("Round 2 of 3")) {
        return okResponse(account, req.model, `R2-critique-marker-${account.id.slice(0, 3)}`);
      }
      return okResponse(account, req.model, "R1-draft-marker");
    });

    const res = await executeSwarm(
      { goal: "Architect a multi-tenant ledger", topology: "debate" },
      { accounts, adapters, fanoutCount: 3, debateRounds: 3, nowMs: () => NOW },
    );

    expect(res.record.status).toBe("completed");
    expect(res.record.results).toHaveLength(9); // 3 * 3
    expect(res.record.results.every((r) => r.status === "completed")).toBe(true);

    const r3Calls = calls.filter((c) => c.prompt.includes("Round 3 of 3"));
    expect(r3Calls).toHaveLength(3);
    for (const c of r3Calls) {
      // Round 3 sees Round 2 critiques, NOT raw Round 1 marker
      expect(c.prompt).toContain("R2-critique-marker-");
      expect(c.prompt).not.toContain("R1-draft-marker");
      expect(c.prompt).not.toContain("claude-opus-4-6");
      expect(c.prompt).not.toContain("gpt-6.3-astra");
      expect(c.prompt).not.toContain("gemini-2.5-pro");
    }
  });

  it("handles mid-debate HTTP 429 failover cleanly in Round 2 while keeping other debaters sticky", async () => {
    const accounts = makeThreeFamilyPool();
    const events: SwarmEvent[] = [];
    let failedSeatAccountId: string | undefined;
    let injected429 = false;

    const { adapters } = makeRecordingRegistry((account, req) => {
      const prompt = req.messages.map((m) => m.content).join("\n");
      if (prompt.includes("# Judge / Synthesis Instructions")) {
        return okResponse(account, req.model, "Judge verdict after failover");
      }
      if (prompt.includes("Round 1 (Independent Position)")) {
        if (prompt.includes("You are **Debater A**")) {
          failedSeatAccountId = account.id;
        }
        return okResponse(
          account,
          req.model,
          `Round 1 output from ${prompt.includes("Debater A") ? "A" : prompt.includes("Debater B") ? "B" : "C"}`,
        );
      }
      if (prompt.includes("Round 2 of 2") && !injected429 && account.id === failedSeatAccountId) {
        injected429 = true;
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: req.model,
            httpStatus: 429,
            message: "HTTP 429 burst rate limit exceeded",
          },
        };
      }
      return okResponse(account, req.model, "Round 2 critique succeeded");
    });

    const res = await executeSwarm(
      { goal: "Compare CRDTs vs OT", topology: "debate" },
      {
        accounts,
        adapters,
        fanoutCount: 3,
        debateRounds: 2,
        nowMs: () => NOW,
        onEvent: (ev) => events.push(ev),
      },
    );

    expect(injected429).toBe(true);
    expect(res.record.status).toBe("completed");
    expect(events.some((e) => e.kind === "worker_failover" && e.workerId === "debate-r2-d1")).toBe(
      true,
    );

    const r1d1 = res.record.results.find((r) => r.workerId === "debate-r1-d1");
    const r2d1 = res.record.results.find((r) => r.workerId === "debate-r2-d1");
    expect(r2d1?.status).toBe("completed");
    expect(r2d1?.attempts).toBeGreaterThanOrEqual(2);
    expect(r2d1?.accountId).not.toBe(r1d1?.accountId);

    // Debater B and C kept their Round 1 seats
    const r1d2 = res.record.results.find((r) => r.workerId === "debate-r1-d2");
    const r2d2 = res.record.results.find((r) => r.workerId === "debate-r2-d2");
    expect(r2d2?.accountId).toBe(r1d2?.accountId);
  });

  it("skips Round 2 and proceeds directly to Judge when fewer than 2 debaters survive Round 1", async () => {
    const accounts = makeThreeFamilyPool();
    const { adapters, calls } = makeRecordingRegistry((account, req) => {
      const prompt = req.messages.map((m) => m.content).join("\n");
      if (prompt.includes("# Judge / Synthesis Instructions")) {
        return okResponse(account, req.model, "Judge synthesized from single survivor");
      }
      if (prompt.includes("You are **Debater A**")) {
        return okResponse(account, req.model, "Only surviving Round 1 draft");
      }
      // Debater B and C fail fast via context_length / unrecoverable error
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          modelId: req.model,
          httpStatus: 400,
          message: "context_length_exceeded: maximum context length exceeded",
        },
      };
    });

    const res = await executeSwarm(
      { goal: "Analyze degraded survival", topology: "debate" },
      { accounts, adapters, fanoutCount: 3, debateRounds: 2, nowMs: () => NOW },
    );

    expect(res.record.status).toBe("completed");
    const r2Results = res.record.results.filter((r) => r.round === 2);
    expect(r2Results).toHaveLength(3);
    for (const r of r2Results) {
      expect(r.status).toBe("skipped");
      expect(r.error).toContain("Fewer than 2 debaters survived prior round");
    }
    // Zero Round 2 calls sent to adapter; Judge DID execute
    expect(calls.filter((c) => c.prompt.includes("Round 2 of 2"))).toHaveLength(0);
    expect(res.record.synthesis?.status).toBe("completed");
    expect(res.record.summary).toBe("Judge synthesized from single survivor");
  });

  it("skips only the failed debater slot in Round 2 when 2 of 3 debaters survive Round 1, and supports runSynthesizer: false", async () => {
    const accounts = makeThreeFamilyPool();
    const { adapters, calls } = makeRecordingRegistry((account, req) => {
      const prompt = req.messages.map((m) => m.content).join("\n");
      if (prompt.includes("You are **Debater C**")) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: req.model,
            httpStatus: 400,
            message: "context_length_exceeded: slot 3 failed",
          },
        };
      }
      if (prompt.includes("Round 2 of 2")) {
        return okResponse(account, req.model, "Round 2 survivor critique");
      }
      return okResponse(account, req.model, "Round 1 survivor draft");
    });

    const res = await executeSwarm(
      { goal: "Partial survival debate", topology: "debate" },
      {
        accounts,
        adapters,
        fanoutCount: 3,
        debateRounds: 2,
        runSynthesizer: false,
        nowMs: () => NOW,
      },
    );

    expect(res.record.status).toBe("completed");
    expect(res.record.synthesis).toBeUndefined();
    expect(res.record.summary).toContain("[R2 Debater A");
    expect(res.record.summary).toContain("[R2 Debater B");

    expect(res.record.results.find((r) => r.workerId === "debate-r1-d3")?.status).toBe("failed");
    expect(res.record.results.find((r) => r.workerId === "debate-r2-d3")?.status).toBe("skipped");
    expect(res.record.results.find((r) => r.workerId === "debate-r2-d1")?.status).toBe("completed");
    expect(res.record.results.find((r) => r.workerId === "debate-r2-d2")?.status).toBe("completed");

    const r2Calls = calls.filter((c) => c.prompt.includes("Round 2 of 2"));
    expect(r2Calls).toHaveLength(2);
    for (const c of r2Calls) {
      expect(c.prompt).not.toContain("## Debater C");
    }
  });

  it("fails cleanly without invoking Judge when 0 Round 1 debaters complete", async () => {
    const accounts = makeThreeFamilyPool();
    const { adapters, calls } = makeRecordingRegistry((account, req) => ({
      ok: false,
      error: {
        accountId: account.id,
        provider: account.provider,
        modelId: req.model,
        httpStatus: 400,
        message: "context_length_exceeded: prompt too large",
      },
    }));

    const res = await executeSwarm(
      { goal: "All fail scenario", topology: "debate" },
      { accounts, adapters, fanoutCount: 2, debateRounds: 2, nowMs: () => NOW },
    );

    expect(res.record.status).toBe("failed");
    expect(res.record.synthesis).toBeUndefined();
    expect(calls.some((c) => c.prompt.includes("# Judge / Synthesis Instructions"))).toBe(false);
    const r2Results = res.record.results.filter((r) => r.round === 2);
    expect(r2Results.every((r) => r.status === "skipped")).toBe(true);
  });

  it("handles AbortSignal cancellation cleanly between Round 1 and Round 2, releasing reservations and leases", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const accounts = makeThreeFamilyPool();
    const reservations = new QuotaReservationBook();
    const coordStore = new HiveCoordinationStore(store);
    const abortController = new AbortController();
    const events: SwarmEvent[] = [];

    let r1Completed = 0;
    const { adapters, calls } = makeRecordingRegistry((account, req) => {
      r1Completed += 1;
      if (r1Completed >= 2) {
        abortController.abort(new Error("User cancelled between rounds"));
      }
      return okResponse(account, req.model, "Round 1 draft complete");
    });

    const res = await executeSwarm(
      { goal: "Cancel between debate rounds", topology: "debate", workspaceId: "ws-debate-cancel" },
      {
        accounts,
        adapters,
        store,
        quotaReservations: reservations,
        coordinationStore: coordStore,
        fanoutCount: 2,
        debateRounds: 2,
        signal: abortController.signal,
        nowMs: () => NOW,
        onEvent: (ev) => events.push(ev),
      },
    );

    expect(res.record.status).toBe("cancelled");
    expect(events.some((e) => e.kind === "swarm_cancelled")).toBe(true);
    expect(calls.filter((c) => c.prompt.includes("Round 2 of 2"))).toHaveLength(0);
    expect(res.record.synthesis).toBeUndefined();

    const r2Results = res.record.results.filter((r) => r.round === 2);
    expect(r2Results.every((r) => r.status === "cancelled")).toBe(true);

    // Zero leaked quota reservations or coordination leases
    for (const acc of accounts) {
      expect(reservations.activeCount(acc.id, NOW)).toBe(0);
    }
    const activeLeases = coordStore.listActiveLeases("ws-debate-cancel", NOW);
    expect(activeLeases).toHaveLength(0);
  });

  it("simulates multi-round debate in dryRun with cross-family Round 1, sticky Round 2..R seats, simulated drain fallback, and Judge", async () => {
    const accounts = makeThreeFamilyPool();
    // Make gemini account nearly drained so Round 1 drains it and Round 2 falls back cleanly
    const geminiBurst = accounts[2]?.quota.windows[0];
    if (geminiBurst) geminiBurst.remainingFraction = 0.05;

    const res = await executeSwarm(
      { goal: "Dry-run debate planning", topology: "debate", preset: "balanced" },
      {
        accounts,
        dryRun: true,
        fanoutCount: 3,
        debateRounds: 3,
        nowMs: () => NOW,
      },
    );

    expect(res.dryRun).toBe(true);
    expect(res.record.status).toBe("completed");
    expect(res.dryRunPlan).toBeDefined();
    expect(res.dryRunPlan?.topology).toBe("debate");
    expect(res.dryRunPlan?.debateRounds).toBe(3);
    expect(res.dryRunPlan?.workers).toHaveLength(9); // 3 debaters * 3 rounds
    expect(res.dryRunPlan?.synthesizer).toBeDefined();
    expect(res.dryRunPlan?.modelFamilies.length).toBeGreaterThanOrEqual(3);
    expect(res.dryRunPlan?.totalEstimatedAvoidedPaygUsd).toBeGreaterThan(0);

    // Preserves round & debaterSlot on record.results and planned workers
    for (let r = 1; r <= 3; r += 1) {
      for (let slot = 1; slot <= 3; slot += 1) {
        const result = res.record.results.find((x) => x.workerId === `debate-r${r}-d${slot}`);
        expect(result).toBeDefined();
        expect(result?.round).toBe(r);
        expect(result?.debaterSlot).toBe(slot);
      }
    }

    // Healthy Round 1 seats (slot 1 & 2) stayed pinned in Round 2
    const r1d1 = res.dryRunPlan?.workers.find((w) => w.workerId === "debate-r1-d1");
    const r2d1 = res.dryRunPlan?.workers.find((w) => w.workerId === "debate-r2-d1");
    expect(r2d1?.accountId).toBe(r1d1?.accountId);
    expect(r2d1?.modelId).toBe(r1d1?.modelId);
  });

  it("rejects invalid debateRounds and debateRounds on non-debate topologies", async () => {
    const accounts = makeThreeFamilyPool();
    expect(() =>
      buildSwarmSpec(
        { goal: "Invalid rounds", topology: "debate", debateRounds: 5 },
        { accounts, nowMs: () => NOW },
      ),
    ).toThrow(/integer between 1 and 4/i);

    expect(() =>
      buildSwarmSpec(
        { goal: "Rounds on fanout", topology: "fanout", debateRounds: 2 },
        { accounts, nowMs: () => NOW },
      ),
    ).toThrow(/only supported when topology is 'debate'/i);

    await expect(
      executeSwarm(
        { goal: "Zero rounds", topology: "debate" },
        { accounts, dryRun: true, debateRounds: 0, nowMs: () => NOW },
      ),
    ).rejects.toThrow(/integer between 1 and 4/i);
  });

  it("caps oversized selfPriorDraft (>4500 chars) and redacts secrets in Judge failed-worker errors", () => {
    const hugeSelfDraft = `PREFIX_SELF ${"A".repeat(6000)} sk-ant-api03-secretvalue12345678901234567890`;
    const critiquePrompt = buildDebateCritiquePrompt({
      goal: "Test draft bounds",
      round: 2,
      totalRounds: 2,
      selfSlot: 1,
      selfPriorDraft: hugeSelfDraft,
      peerDrafts: [
        {
          slot: 2,
          anonymousLabel: "Debater B",
          family: "openai",
          output: "Peer position concise.",
        },
      ],
      selfFamily: "anthropic",
    });
    expect(critiquePrompt.length).toBeLessThan(7000);
    expect(critiquePrompt).not.toContain("sk-ant-api03-secretvalue12345678901234567890");
    expect(critiquePrompt).toContain("PREFIX_SELF");

    const judgePrompt = buildDebateJudgePrompt({
      goal: "Judge secret error scrubbing",
      totalRounds: 2,
      instruction: "Synthesize final answer.",
      allWorkerResults: [
        {
          workerId: "debate-r1-d1",
          role: "researcher",
          title: "Round 1 Draft — Debater A",
          round: 1,
          debaterSlot: 1,
          status: "completed",
          accountId: "acc-1",
          accountLabel: "Acc 1",
          provider: "anthropic",
          modelId: "claude-opus-4-6",
          family: "anthropic",
          attempts: 1,
          output: "Solid proposal.",
        },
        {
          workerId: "debate-r1-d2",
          role: "researcher",
          title: "Round 1 Draft — Debater B",
          round: 1,
          debaterSlot: 2,
          status: "failed",
          accountId: "acc-2",
          accountLabel: "Acc 2",
          provider: "openai",
          modelId: "gpt-5.3-codex",
          family: "openai",
          attempts: 1,
          error: "Upstream failed with key sk-proj-supersecretkeyvalue12345678901234",
        },
      ],
    });
    expect(judgePrompt).not.toContain("sk-proj-supersecretkeyvalue12345678901234");
  });
});
