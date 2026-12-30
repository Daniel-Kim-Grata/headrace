import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type ArenaRunRecord,
  CalibrationValidationError,
  DEFAULT_CALIBRATION_MIN_SAMPLES,
  DEFAULT_CALIBRATION_WINDOW_DAYS,
  type EmpiricalObservation,
  HeadraceStore,
  LEDGER_SAMPLE_WEIGHT,
  MAX_LEDGER_EFFECTIVE_TRIALS_PER_PAIR,
  type SpilloverLedgerEntry,
  type SwarmRunRecord,
  type TaskClass,
  applyStoreCalibration,
  computeCalibrationFromRecords,
  computePercentile,
  computeStoreCalibration,
  formatCalibrationTable,
  projectSafeCalibrationReport,
  resetStoreCalibration,
  routeTask,
  validateCalibrationFilter,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";

const BASE_NOW = Date.parse("2026-12-29T18:00:00.000Z");
const DAY_MS = 86_400_000;
const tempDirs: string[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v14-cal-core-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeArenasFile(store: HeadraceStore, runs: ArenaRunRecord[]): void {
  fs.mkdirSync(path.dirname(store.arenasPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    store.arenasPath,
    JSON.stringify(
      { schemaVersion: 1, updatedAt: new Date(BASE_NOW).toISOString(), runs },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

function makeArenaRun(opts: {
  arenaId: string;
  taskClass: TaskClass;
  completedAtMs: number;
  dryRun?: boolean;
  prompt?: string;
  contestants: Array<{
    slotIndex: number;
    modelId: string;
    status: "completed" | "failed" | "timed_out" | "dry_run";
    durationMs: number;
    totalTokens: number;
    judgeScore?: number;
    output?: string;
    error?: string;
    accountLabel?: string;
  }>;
  winnerSlotIndex?: number;
  judgeStatus?: "completed" | "skipped" | "failed";
}): ArenaRunRecord {
  const createdIso = new Date(opts.completedAtMs - 2_000).toISOString();
  const completedIso = new Date(opts.completedAtMs).toISOString();
  const judgeScores = opts.contestants
    .filter((c) => typeof c.judgeScore === "number")
    .map((c, idx) => ({
      label: ["A", "B", "C", "D"][idx] ?? "A",
      contestantIndex: c.slotIndex,
      accountId: `acc-${c.slotIndex}`,
      modelId: c.modelId,
      accuracy: c.judgeScore ?? 0,
      completeness: c.judgeScore ?? 0,
      clarity: c.judgeScore ?? 0,
      conciseness: c.judgeScore ?? 0,
      overallScore: c.judgeScore ?? 0,
      rationale:
        "SECRET_RATIONALE alice@example.com /Users/alice/secret sk-proj-1234567890abcdef12345",
    }));

  return {
    schemaVersion: 1,
    arenaId: opts.arenaId,
    createdAt: createdIso,
    completedAt: completedIso,
    status: opts.dryRun ? "dry_run" : "completed",
    dryRun: opts.dryRun === true,
    prompt: opts.prompt ?? "SECRET_PROMPT_TEXT alice@example.com /Users/alice/repo",
    promptHash: "abc123",
    taskClass: opts.taskClass,
    preset: "balanced",
    weight: "medium",
    trustTier: "private",
    requireZeroDataRetention: false,
    plan: [],
    contestants: opts.contestants.map((c) => ({
      slotIndex: c.slotIndex,
      accountId: `acc-${c.slotIndex}`,
      accountLabel: c.accountLabel ?? `Account ${c.slotIndex} alice@example.com`,
      provider: "openai",
      family: "openai",
      modelId: c.modelId,
      billingKind: "subscription",
      status: c.status,
      output: c.output ?? "SECRET_OUTPUT sk-proj-1234567890abcdef12345",
      ...(c.error ? { error: c.error } : {}),
      startedAt: createdIso,
      completedAt: completedIso,
      durationMs: c.durationMs,
      ttftMs: 120,
      queueWaitMs: 0,
      streamingNative: true,
      tokensPerSec: 40,
      usage: {
        promptTokens: Math.floor(c.totalTokens / 2),
        completionTokens: Math.ceil(c.totalTokens / 2),
        totalTokens: c.totalTokens,
      },
      estimatedApiEquivalentUsd: 0.01,
      estimatedAvoidedPaygUsd: 0.01,
      quotaImpact: {
        beforeRemainingPercent: 80,
        afterRemainingPercent: 79,
        deltaPercent: -1,
        spilloverUrgency: 0.5,
        paceRatio: 1.0,
        rescuedSpillover: false,
        billingKind: "subscription",
      },
    })),
    ...(judgeScores.length > 0 || opts.judgeStatus
      ? {
          judge: {
            status: opts.judgeStatus ?? "completed",
            judgeCrossFamily: true,
            blindOrder: [],
            scores: judgeScores,
            ...(opts.winnerSlotIndex !== undefined
              ? { winnerContestantIndex: opts.winnerSlotIndex }
              : {}),
            verdictSummary: "SECRET_VERDICT /Users/alice/private",
          },
        }
      : {}),
    winners: {},
    advisories: [],
    totalDurationMs: 2_000,
    totalEstimatedApiEquivalentUsd: 0.02,
    totalEstimatedAvoidedPaygUsd: 0.02,
  };
}

function makeSwarmRun(opts: {
  swarmId: string;
  completedAtMs: number;
  dryRun?: boolean;
  workers: Array<{
    workerId: string;
    role:
      | "architect"
      | "implementer"
      | "reviewer"
      | "qa"
      | "researcher"
      | "verifier"
      | "synthesizer";
    taskClass?: TaskClass;
    modelId: string;
    status: "completed" | "failed" | "skipped" | "cancelled";
    durationMs?: number;
    totalTokens?: number;
    isSynthesis?: boolean;
  }>;
}): SwarmRunRecord {
  const iso = new Date(opts.completedAtMs).toISOString();
  const nonSynth = opts.workers.filter((w) => !w.isSynthesis);
  const synth = opts.workers.find((w) => w.isSynthesis);

  return {
    schemaVersion: 1,
    swarmId: opts.swarmId,
    goal: "SECRET_GOAL alice@example.com /Users/alice/secret-project",
    topology: "fanout",
    status: "completed",
    preset: "balanced",
    createdAt: iso,
    updatedAt: iso,
    completedAt: iso,
    spec: {
      goal: "SECRET_GOAL",
      topology: "fanout",
      workspacePath: "/Users/alice/secret-project",
      ...(opts.dryRun ? { metadata: { dryRun: "true" } } : {}),
      workers: nonSynth.map((w) => ({
        id: w.workerId,
        role: w.role,
        title: `Worker ${w.workerId}`,
        prompt: "SECRET_WORKER_PROMPT",
        ...(w.taskClass ? { taskClass: w.taskClass } : {}),
      })),
      ...(synth
        ? {
            synthesizer: {
              id: synth.workerId,
              role: synth.role,
              title: "Judge Synthesizer",
              prompt: "SECRET_SYNTH_PROMPT",
              ...(synth.taskClass ? { taskClass: synth.taskClass } : {}),
            },
          }
        : {}),
    },
    results: nonSynth.map((w) => ({
      workerId: w.workerId,
      role: w.role,
      title: `Worker ${w.workerId}`,
      status: w.status,
      accountId: "acc-swarm",
      accountLabel: "Swarm Account alice@example.com",
      provider: "anthropic",
      modelId: w.modelId,
      family: "anthropic",
      startedAt: iso,
      completedAt: iso,
      durationMs: w.durationMs ?? 1500,
      attempts: 1,
      output: "SECRET_SWARM_OUTPUT sk-ant-1234567890abcdef12345",
      ...(w.status === "failed" ? { error: "SECRET_ERROR /Users/alice/fail" } : {}),
      ...(w.totalTokens !== undefined ? { usage: { totalTokens: w.totalTokens } } : {}),
    })),
    ...(synth
      ? {
          synthesis: {
            workerId: synth.workerId,
            role: synth.role,
            title: "Judge Synthesizer",
            status: synth.status,
            accountId: "acc-synth",
            accountLabel: "Synth Account alice@example.com",
            provider: "google",
            modelId: synth.modelId,
            family: "google",
            startedAt: iso,
            completedAt: iso,
            durationMs: synth.durationMs ?? 900,
            attempts: 1,
            output: "SECRET_SYNTH_OUTPUT",
            ...(synth.totalTokens !== undefined
              ? { usage: { totalTokens: synth.totalTokens } }
              : {}),
          },
        }
      : {}),
    events: [],
  };
}

function makeLedgerEntry(opts: {
  timestampMs: number;
  modelId: string;
  taskClass: TaskClass;
  totalTokens: number;
}): SpilloverLedgerEntry {
  return {
    timestamp: new Date(opts.timestampMs).toISOString(),
    accountId: "acc-ledger",
    accountLabel: "Ledger Account alice@example.com /Users/alice",
    provider: "openai",
    billingKind: "subscription",
    modelId: opts.modelId,
    taskClass: opts.taskClass,
    promptTokens: Math.floor(opts.totalTokens / 2),
    completionTokens: Math.ceil(opts.totalTokens / 2),
    totalTokens: opts.totalTokens,
    spilloverUrgency: 0.6,
    paceRatio: 1.2,
    rescuedSpillover: false,
    estimatedAvoidedPaygUsd: 0.01,
  };
}

function makeTestPool(nowMs = BASE_NOW): AccountRecord[] {
  const resetsAt = new Date(nowMs + 4 * DAY_MS).toISOString();
  const capturedAt = new Date(nowMs).toISOString();
  return [
    {
      id: "openai-acc",
      label: "OpenAI Sub",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      models: ["gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "manual",
        windows: [
          { kind: "weekly", remainingFraction: 0.75, windowDurationMs: 7 * DAY_MS, resetsAt },
        ],
      },
    },
    {
      id: "google-acc",
      label: "Google Sub",
      provider: "google",
      planName: "gemini-ultra",
      billingKind: "subscription",
      models: ["gemini-2.5-pro"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "manual",
        windows: [
          { kind: "weekly", remainingFraction: 0.75, windowDurationMs: 7 * DAY_MS, resetsAt },
        ],
      },
    },
  ];
}

describe("v1.4.0 Pillar 2 — Core Empirical Model Auto-Calibration", () => {
  it("lists Arena runs via HeadraceStore.listArenaRuns(), recovers from corrupt JSON, and blocks symlinks", () => {
    const store = makeTempStore();
    expect(store.listArenaRuns()).toEqual([]);

    const older = makeArenaRun({
      arenaId: "arena-old",
      taskClass: "backend_implementation",
      completedAtMs: BASE_NOW - 10_000,
      contestants: [
        {
          slotIndex: 0,
          modelId: "gpt-5.4",
          status: "completed",
          durationMs: 1200,
          totalTokens: 500,
        },
      ],
    });
    const newer = makeArenaRun({
      arenaId: "arena-new",
      taskClass: "backend_implementation",
      completedAtMs: BASE_NOW - 1_000,
      contestants: [
        {
          slotIndex: 0,
          modelId: "gpt-5.4",
          status: "completed",
          durationMs: 900,
          totalTokens: 450,
        },
      ],
    });
    writeArenasFile(store, [older, newer]);

    const listed = store.listArenaRuns(10);
    expect(listed.map((r) => r.arenaId)).toEqual(["arena-new", "arena-old"]);

    // Corrupt JSON recovers cleanly
    fs.writeFileSync(store.arenasPath, "{not valid json", { mode: 0o600 });
    expect(store.listArenaRuns()).toEqual([]);

    // Symlinked arenas.json throws
    const outsidePath = path.join(store.homeDir, "outside-arenas.json");
    fs.writeFileSync(outsidePath, "{}", { mode: 0o600 });
    fs.unlinkSync(store.arenasPath);
    fs.symlinkSync(outsidePath, store.arenasPath);
    expect(() => store.listArenaRuns()).toThrow(/symlink/i);
  });

  it("computes deterministic linear-interpolated percentiles and validates filter parameters strictly", () => {
    expect(computePercentile([], 50)).toBeNull();
    expect(computePercentile([420], 50)).toBe(420);
    expect(computePercentile([420], 95)).toBe(420);
    // [100, 200, 300, 400]: p50 => idx 1.5 => 250; p95 => idx 2.85 => 385
    expect(computePercentile([100, 200, 300, 400], 50)).toBe(250);
    expect(computePercentile([100, 200, 300, 400], 95)).toBe(385);

    expect(validateCalibrationFilter({})).toEqual({
      minSamples: DEFAULT_CALIBRATION_MIN_SAMPLES,
      windowDays: DEFAULT_CALIBRATION_WINDOW_DAYS,
    });
    expect(
      validateCalibrationFilter({
        minSamples: "5",
        windowDays: 14,
        modelId: "openai/gpt-5.4",
        taskClass: "backend_implementation",
      }),
    ).toEqual({
      minSamples: 5,
      windowDays: 14,
      modelId: "openai/gpt-5.4",
      taskClass: "backend_implementation",
    });

    const badFilters: Array<Parameters<typeof validateCalibrationFilter>[0]> = [
      { minSamples: 0 },
      { minSamples: 101 },
      { minSamples: 2.5 },
      { minSamples: "3abc" },
      { minSamples: null },
      { windowDays: 0 },
      { windowDays: 366 },
      { windowDays: "nope" },
      { taskClass: "not_a_real_class" },
      { modelId: "alice@example.com" },
      { modelId: "/Users/alice/secret" },
      { modelId: "Users/alice/secret" },
      { modelId: "sk-proj-1234567890abcdefghij" },
      { modelId: "__proto__" },
      { modelId: "   " },
    ];
    for (const bad of badFilters) {
      expect(() => validateCalibrationFilter(bad)).toThrow(CalibrationValidationError);
    }
  });

  it("aggregates Arena, Swarm, and Ledger outcomes with ±2500ms dedup, bounded ledger credit, window cutoff, and exact routeTask math", () => {
    const t0 = BASE_NOW - 10_000;
    const arenaRuns: ArenaRunRecord[] = [
      // Dry-run must be skipped
      makeArenaRun({
        arenaId: "arena-dry",
        taskClass: "backend_implementation",
        completedAtMs: t0,
        dryRun: true,
        contestants: [
          {
            slotIndex: 0,
            modelId: "gpt-5.4",
            status: "dry_run",
            durationMs: 10,
            totalTokens: 100,
          },
        ],
      }),
      // Expired run (outside 7d window) must be skipped
      makeArenaRun({
        arenaId: "arena-expired",
        taskClass: "backend_implementation",
        completedAtMs: BASE_NOW - 10 * DAY_MS,
        contestants: [
          {
            slotIndex: 0,
            modelId: "gpt-5.4",
            status: "failed",
            durationMs: 9000,
            totalTokens: 100,
            judgeScore: 1,
          },
        ],
      }),
      // Judged Arena #1: gemini wins 9.5 vs gpt-5.4 3.0
      makeArenaRun({
        arenaId: "arena-1",
        taskClass: "backend_implementation",
        completedAtMs: t0,
        winnerSlotIndex: 1,
        contestants: [
          {
            slotIndex: 0,
            modelId: "gpt-5.4",
            status: "completed",
            durationMs: 2000,
            totalTokens: 1000,
            judgeScore: 3.0,
          },
          {
            slotIndex: 1,
            modelId: "gemini-2.5-pro",
            status: "completed",
            durationMs: 1000,
            totalTokens: 900,
            judgeScore: 9.5,
          },
        ],
      }),
      // Judged Arena #2: tie 9.0 vs 9.0 -> both get a win; gpt timed_out gets 0 success
      makeArenaRun({
        arenaId: "arena-2",
        taskClass: "backend_implementation",
        completedAtMs: t0 + 1_000,
        contestants: [
          {
            slotIndex: 0,
            modelId: "gpt-5.4",
            status: "timed_out",
            durationMs: 5000,
            totalTokens: 0,
            judgeScore: 0,
          },
          {
            slotIndex: 1,
            modelId: "gemini-2.5-pro",
            status: "completed",
            durationMs: 1200,
            totalTokens: 950,
            judgeScore: 9.5,
          },
        ],
      }),
      // Unjudged Arena #3: gemini completes (0.75 weight)
      makeArenaRun({
        arenaId: "arena-3",
        taskClass: "backend_implementation",
        completedAtMs: t0 + 2_000,
        judgeStatus: "skipped",
        contestants: [
          {
            slotIndex: 0,
            modelId: "gemini-2.5-pro",
            status: "completed",
            durationMs: 1600,
            totalTokens: 850,
          },
        ],
      }),
    ];

    const swarmRuns: SwarmRunRecord[] = [
      // Dry-run swarm must be skipped
      makeSwarmRun({
        swarmId: "swarm-dry",
        completedAtMs: t0,
        dryRun: true,
        workers: [
          {
            workerId: "w1",
            role: "implementer",
            modelId: "gpt-5.4",
            status: "completed",
            durationMs: 100,
            totalTokens: 200,
          },
        ],
      }),
      // Real swarm: gpt-5.4 fails as implementer, gemini succeeds as reviewer (default role mapping!)
      makeSwarmRun({
        swarmId: "swarm-1",
        completedAtMs: t0 + 3_000,
        workers: [
          {
            workerId: "w1",
            role: "implementer",
            modelId: "gpt-5.4",
            status: "failed",
            durationMs: 4000,
            totalTokens: 300,
          },
          {
            workerId: "w2",
            role: "implementer",
            taskClass: "backend_implementation",
            modelId: "gemini-2.5-pro",
            status: "completed",
            durationMs: 2200,
            totalTokens: 1100,
          },
          {
            workerId: "synth",
            role: "synthesizer",
            modelId: "claude-opus-4-6",
            status: "completed",
            durationMs: 800,
            totalTokens: 400,
            isSynthesis: true,
          },
        ],
      }),
    ];

    // Ledger entries:
    // - Entry 1 duplicates arena-1 gemini-2.5-pro within ±2500ms (+1200ms) -> DEDUPED!
    // - Entry 2 duplicates swarm-1 gemini-2.5-pro within ±2500ms (-500ms) -> DEDUPED!
    // - Entry 3 is genuine separate ledger completion (>2500ms away) -> COUNTED!
    // - 50 ledger entries for claude-sonnet-4-6 verify MAX_LEDGER_EFFECTIVE_TRIALS_PER_PAIR cap!
    const ledgerEntries: SpilloverLedgerEntry[] = [
      makeLedgerEntry({
        timestampMs: t0 + 1_200,
        modelId: "gemini-2.5-pro",
        taskClass: "backend_implementation",
        totalTokens: 900,
      }),
      makeLedgerEntry({
        timestampMs: t0 + 2_500,
        modelId: "gemini-2.5-pro",
        taskClass: "backend_implementation",
        totalTokens: 1100,
      }),
      makeLedgerEntry({
        timestampMs: t0 + 9_000,
        modelId: "gemini-2.5-pro",
        taskClass: "backend_implementation",
        totalTokens: 900,
      }),
      ...Array.from({ length: 50 }, (_, idx) =>
        makeLedgerEntry({
          timestampMs: BASE_NOW - 60_000 - idx * 5_000,
          modelId: "claude-sonnet-4-6",
          taskClass: "fast_indexing_grep",
          totalTokens: 500 + idx,
        }),
      ),
    ];

    const report = computeCalibrationFromRecords({
      arenaRuns,
      swarmRuns,
      ledgerEntries,
      options: { windowDays: 7, minSamples: 3, nowMs: BASE_NOW },
    });

    expect(report.summary.arenaRunsScanned).toBe(3);
    expect(report.summary.swarmRunsScanned).toBe(1);
    expect(report.summary.ledgerEntriesScanned).toBe(53);

    const gemini = report.entries.find(
      (e) => e.modelId === "gemini-2.5-pro" && e.taskClass === "backend_implementation",
    );
    expect(gemini).toBeDefined();
    // 3 arena + 1 swarm + 1 non-duplicate ledger = 5 total samples
    expect(gemini?.totalSamples).toBe(5);
    expect(gemini?.sources).toEqual({
      arenaTrials: 3,
      arenaJudgedTrials: 2,
      arenaWins: 2,
      arenaAvgJudgeScore: 9.5,
      swarmTrials: 1,
      swarmSuccesses: 1,
      swarmFailures: 0,
      ledgerCompletions: 1,
    });
    expect(gemini?.arenaWinRate).toBe(1);
    expect(gemini?.failureRate).toBe(0);
    // Effective trials: 1 + 1 + 0.75 + 1 + 0.25 = 4.0
    // Effective successes: 0.95 + 0.95 + 0.75 + 1.0 + 0.25 = 3.90
    expect(gemini?.effectiveTrials).toBe(4);
    expect(gemini?.effectiveSuccesses).toBe(3.9);
    // Latencies: [1000, 1200, 1600, 2200] -> p50 = 1400, p95 = 2110
    expect(gemini?.latencySamples).toBe(4);
    expect(gemini?.p50LatencyMs).toBe(1400);
    expect(gemini?.p95LatencyMs).toBe(2110);
    expect(gemini?.eligible).toBe(true);
    expect(gemini?.qualityDelta).toBeGreaterThan(0);

    const gpt = report.entries.find(
      (e) => e.modelId === "gpt-5.4" && e.taskClass === "backend_implementation",
    );
    expect(gpt).toBeDefined();
    expect(gpt?.totalSamples).toBe(3); // 2 arena + 1 swarm
    // 1 timed_out arena + 1 failed swarm = 2 failures out of 3 execution trials
    expect(gpt?.failureRate).toBe(0.6667);
    expect(gpt?.arenaWinRate).toBe(0);
    expect(gpt?.qualityDelta).toBeLessThan(0);

    // Claude synthesizer (1 sample < minSamples=3) is ineligible and NOT in proposedObservations
    const synth = report.entries.find(
      (e) => e.modelId === "claude-opus-4-6" && e.taskClass === "architecture_planning",
    );
    expect(synth?.totalSamples).toBe(1);
    expect(synth?.eligible).toBe(false);
    expect(
      report.proposedObservations.find((o) => o.modelId === "claude-opus-4-6"),
    ).toBeUndefined();

    // Ledger effective cap verified: 50 * 0.25 = 12.5 capped at MAX_LEDGER_EFFECTIVE_TRIALS_PER_PAIR (10)
    const sonnet = report.entries.find(
      (e) => e.modelId === "claude-sonnet-4-6" && e.taskClass === "fast_indexing_grep",
    );
    expect(sonnet?.sources.ledgerCompletions).toBe(50);
    expect(sonnet?.effectiveTrials).toBe(
      Math.min(MAX_LEDGER_EFFECTIVE_TRIALS_PER_PAIR, 50 * LEDGER_SAMPLE_WEIGHT),
    );
    expect(sonnet?.effectiveTrials).toBe(10);

    // Exact 4-decimal parity with routeTask()
    const pool = makeTestPool(BASE_NOW);
    const baselineDecision = routeTask(
      pool,
      {
        promptSummary: "Implement feature",
        taskClass: "backend_implementation",
        preset: "quality_first",
      },
      { nowMs: BASE_NOW },
    );
    const baseGpt = baselineDecision.rankedCandidates.find((c) => c.modelId === "gpt-5.4");
    const baseGemini = baselineDecision.rankedCandidates.find(
      (c) => c.modelId === "gemini-2.5-pro",
    );
    expect(baseGpt?.breakdown.evalScore).toBe(gpt?.priorScore);
    expect(baseGemini?.breakdown.evalScore).toBe(gemini?.priorScore);

    const calibratedDecision = routeTask(
      pool,
      {
        promptSummary: "Implement feature",
        taskClass: "backend_implementation",
        preset: "quality_first",
      },
      { nowMs: BASE_NOW, observations: report.proposedObservations },
    );
    const calGpt = calibratedDecision.rankedCandidates.find((c) => c.modelId === "gpt-5.4");
    const calGemini = calibratedDecision.rankedCandidates.find(
      (c) => c.modelId === "gemini-2.5-pro",
    );
    expect(calGpt?.breakdown.evalScore).toBe(gpt?.calibratedScore);
    expect(calGemini?.breakdown.evalScore).toBe(gemini?.calibratedScore);
  });

  it("applies calibration atomically (0600), preserves workspace observations in merge mode, shifts routeTask() winner, and resets cleanly", async () => {
    const store = makeTempStore();
    const pool = makeTestPool(BASE_NOW);

    // Baseline: gpt-5.4 (0.92) beats gemini-2.5-pro (0.88) on backend_implementation
    const beforeDecision = routeTask(
      pool,
      {
        promptSummary: "Build API endpoint",
        taskClass: "backend_implementation",
        preset: "quality_first",
      },
      { nowMs: BASE_NOW, observations: store.loadObservations() },
    );
    expect(beforeDecision.selected?.modelId).toBe("gpt-5.4");

    // Seed workspace-scoped observation and untouched global observation to verify merge preservation
    const existingSeed: EmpiricalObservation[] = [
      {
        modelId: "claude-opus-4-6",
        taskClass: "copy_and_scriptwriting",
        trials: 5,
        successes: 5,
        updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
      },
      {
        modelId: "gemini-2.5-pro",
        taskClass: "backend_implementation",
        trials: 4,
        successes: 4,
        updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
        workspaceId: "my-repo-ws",
      },
    ];
    store.saveObservations(existingSeed);

    // Seed 6 Arena runs where gemini-2.5-pro dominates (9.8/10) and gpt-5.4 repeatedly fails (0/10)
    const runs: ArenaRunRecord[] = Array.from({ length: 6 }, (_, i) =>
      makeArenaRun({
        arenaId: `arena-shift-${i}`,
        taskClass: "backend_implementation",
        completedAtMs: BASE_NOW - (6 - i) * 5_000,
        winnerSlotIndex: 1,
        contestants: [
          {
            slotIndex: 0,
            modelId: "gpt-5.4",
            status: "failed",
            durationMs: 3000,
            totalTokens: 200,
            judgeScore: 0,
          },
          {
            slotIndex: 1,
            modelId: "gemini-2.5-pro",
            status: "completed",
            durationMs: 1100,
            totalTokens: 800,
            judgeScore: 9.8,
          },
        ],
      }),
    );
    writeArenasFile(store, runs);

    // Dry-run does not modify disk or append audit
    const dryRes = await applyStoreCalibration(store, { dryRun: true, nowMs: BASE_NOW });
    expect(dryRes.applied).toBe(false);
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.appliedCount).toBe(2);
    expect(store.loadObservations()).toHaveLength(2);
    expect(store.readRecentAudit()).toHaveLength(0);

    // Merge apply persists atomically with 0600 permissions, preserves workspace & untouched global
    const applyRes = await applyStoreCalibration(store, { mode: "merge", nowMs: BASE_NOW });
    expect(applyRes.applied).toBe(true);
    expect(applyRes.dryRun).toBe(false);
    expect(applyRes.mode).toBe("merge");
    expect(applyRes.appliedCount).toBe(2);
    expect(applyRes.totalObservationsCount).toBe(4);
    expect(applyRes.report.summary.proposedUpdates).toBe(0);
    expect(applyRes.report.entries.every((e) => e.alreadyApplied)).toBe(true);

    if (process.platform !== "win32") {
      expect(fs.statSync(store.observationsPath).mode & 0o777).toBe(0o600);
    }

    const persisted = store.loadObservations();
    expect(
      persisted.find(
        (o) => o.modelId === "claude-opus-4-6" && o.taskClass === "copy_and_scriptwriting",
      ),
    ).toBeDefined();
    expect(persisted.find((o) => o.workspaceId === "my-repo-ws")).toBeDefined();

    // Audit log recorded "calibrate" entry with zero PII
    const audits = store.readRecentAudit(10);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.kind).toBe("calibrate");
    expect(audits[0]?.payload.action).toBe("apply");

    // routeTask() winner MUST NOW SHIFT from gpt-5.4 to gemini-2.5-pro!
    const afterApplyDecision = routeTask(
      pool,
      {
        promptSummary: "Build API endpoint",
        taskClass: "backend_implementation",
        preset: "quality_first",
      },
      { nowMs: BASE_NOW, observations: persisted },
    );
    expect(afterApplyDecision.selected?.modelId).toBe("gemini-2.5-pro");

    // Replace mode drops untouched global pair (claude-opus-4-6) but still keeps workspace-scoped observation
    const replaceRes = await applyStoreCalibration(store, { mode: "replace", nowMs: BASE_NOW });
    expect(replaceRes.totalObservationsCount).toBe(3); // 2 global calibrated + 1 workspace-scoped
    const afterReplace = store.loadObservations();
    expect(afterReplace.find((o) => o.modelId === "claude-opus-4-6")).toBeUndefined();
    expect(afterReplace.find((o) => o.workspaceId === "my-repo-ws")).toBeDefined();

    // Scoped reset removes only gpt-5.4
    const scopedReset = await resetStoreCalibration(store, {
      modelId: "gpt-5.4",
      taskClass: "backend_implementation",
      nowMs: BASE_NOW,
    });
    expect(scopedReset.removedCount).toBe(1);
    expect(scopedReset.remainingCount).toBe(2);

    // Global reset removes everything and restores baseline routeTask() winner (gpt-5.4)
    const fullReset = await resetStoreCalibration(store, { nowMs: BASE_NOW });
    expect(fullReset.removedCount).toBe(2);
    expect(fullReset.remainingCount).toBe(0);

    const afterResetDecision = routeTask(
      pool,
      {
        promptSummary: "Build API endpoint",
        taskClass: "backend_implementation",
        preset: "quality_first",
      },
      { nowMs: BASE_NOW, observations: store.loadObservations() },
    );
    expect(afterResetDecision.selected?.modelId).toBe("gpt-5.4");
  });

  it("enforces strict zero-PII isolation, drops hostile modelIds, refuses symlinked eval-overrides, and formats clean ASCII tables", async () => {
    const store = makeTempStore();
    const hostileArena = makeArenaRun({
      arenaId: "arena-pii",
      taskClass: "adversarial_code_review",
      completedAtMs: BASE_NOW - 5_000,
      prompt:
        "SUPER_SECRET_PROMPT bob@company.com /Users/bob/private-repo sk-proj-9999999999abcdefghij",
      contestants: [
        {
          slotIndex: 0,
          modelId: "gpt-5.4",
          status: "completed",
          durationMs: 1250,
          totalTokens: 700,
          judgeScore: 8.5,
          accountLabel: "bob@company.com /Users/bob/.codex",
          output: "SECRET_OUT sk-ant-abcdef123456789012345",
        },
        // Hostile model IDs MUST be dropped silently
        {
          slotIndex: 1,
          modelId: "bob@company.com",
          status: "completed",
          durationMs: 1000,
          totalTokens: 500,
          judgeScore: 9.0,
        },
        {
          slotIndex: 2,
          modelId: "/Users/bob/secret-model",
          status: "completed",
          durationMs: 1000,
          totalTokens: 500,
          judgeScore: 9.0,
        },
        {
          slotIndex: 3,
          modelId: "sk-proj-9999999999abcdefghij",
          status: "completed",
          durationMs: 1000,
          totalTokens: 500,
          judgeScore: 9.0,
        },
      ],
    });
    writeArenasFile(store, [hostileArena]);

    const report = computeStoreCalibration(store, { minSamples: 1, nowMs: BASE_NOW });
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]?.modelId).toBe("gpt-5.4");

    const serializedReport = JSON.stringify(report);
    const table = formatCalibrationTable(report);
    for (const secret of [
      "bob@company.com",
      "alice@example.com",
      "/Users/bob",
      "/Users/alice",
      "sk-proj-",
      "sk-ant-",
      "SECRET_PROMPT",
      "SECRET_OUT",
      "SECRET_RATIONALE",
      "SECRET_VERDICT",
    ]) {
      expect(serializedReport).not.toContain(secret);
      expect(table).not.toContain(secret);
    }

    // ASCII table has zero ANSI escape sequences
    expect(table).not.toContain("\x1b");
    expect(table).toContain("gpt-5.4");
    expect(table).toContain("adversarial_code_review");

    // projectSafeCalibrationReport strips unexpected fields and unsafe model IDs
    const firstEntry = report.entries[0];
    expect(firstEntry).toBeDefined();
    if (!firstEntry) throw new Error("expected first entry");
    const poisoned = {
      ...report,
      entries: [
        { ...firstEntry, leakedPrompt: "SECRET_PROMPT" } as never,
        { ...firstEntry, modelId: "alice@example.com" },
      ],
    };
    const safeProjected = projectSafeCalibrationReport(poisoned);
    expect(safeProjected.entries).toHaveLength(1);
    expect(JSON.stringify(safeProjected)).not.toContain("SECRET_PROMPT");
    expect(JSON.stringify(safeProjected)).not.toContain("alice@example.com");

    // Symlinked eval-overrides.json MUST be refused on apply & reset
    const externalTarget = path.join(store.homeDir, "external.json");
    fs.writeFileSync(externalTarget, "[]", { mode: 0o600 });
    fs.symlinkSync(externalTarget, store.observationsPath);
    await expect(applyStoreCalibration(store, { minSamples: 1, nowMs: BASE_NOW })).rejects.toThrow(
      /symlink/i,
    );
    await expect(resetStoreCalibration(store, { nowMs: BASE_NOW })).rejects.toThrow(/symlink/i);
  });

  it("respects custom benchmark priors from $HEADRACE_HOME/models.json in priorScore and calibratedScore", () => {
    const store = makeTempStore();
    fs.writeFileSync(
      store.customModelsPath,
      JSON.stringify(
        {
          benchmarkPriors: {
            "gpt-5.4": { backend_implementation: 0.7 },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    writeArenasFile(store, [
      makeArenaRun({
        arenaId: "custom-prior-1",
        taskClass: "backend_implementation",
        completedAtMs: BASE_NOW - 3_000,
        winnerSlotIndex: 0,
        contestants: [
          {
            slotIndex: 0,
            modelId: "gpt-5.4",
            status: "completed",
            durationMs: 900,
            totalTokens: 500,
            judgeScore: 9.6,
          },
        ],
      }),
    ]);

    const report = computeStoreCalibration(store, { minSamples: 1, nowMs: BASE_NOW });
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]?.priorScore).toBe(0.7);
    expect(report.entries[0]?.calibratedScore).toBeGreaterThan(0.7);
    const customModels = store.loadCustomModels();
    const routed = routeTask(
      makeTestPool(BASE_NOW),
      { promptSummary: "Test custom prior", taskClass: "backend_implementation" },
      {
        nowMs: BASE_NOW,
        observations: report.proposedObservations,
        customBenchmarkPriors: customModels.benchmarkPriors,
      },
    );
    const gptCandidate = routed.rankedCandidates.find((c) => c.modelId === "gpt-5.4");
    expect(gptCandidate?.breakdown.evalScore).toBe(report.entries[0]?.calibratedScore);
  });

  it("rejects symlinked $HEADRACE_HOME/vault -> outsideDir before creating any lock outside home", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v14-cal-sym-home-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v14-cal-sym-out-"));
    tempDirs.push(homeDir, outsideDir);

    const store = new HeadraceStore(homeDir);
    writeArenasFile(store, [
      makeArenaRun({
        arenaId: "sym-vault-arena-1",
        taskClass: "backend_implementation",
        completedAtMs: BASE_NOW - 2_000,
        winnerSlotIndex: 0,
        contestants: [
          {
            slotIndex: 0,
            modelId: "gemini-2.5-pro",
            status: "completed",
            durationMs: 1000,
            totalTokens: 700,
            judgeScore: 9.5,
          },
        ],
      }),
    ]);
    fs.symlinkSync(outsideDir, path.join(homeDir, "vault"));

    await expect(applyStoreCalibration(store, { minSamples: 1, nowMs: BASE_NOW })).rejects.toThrow(
      /symlink/i,
    );
    expect(fs.readdirSync(outsideDir)).toEqual([]);

    await expect(resetStoreCalibration(store, { nowMs: BASE_NOW })).rejects.toThrow(/symlink/i);
    expect(fs.readdirSync(outsideDir)).toEqual([]);
  });

  it("recovers cleanly from non-array {} eval-overrides.json on compute, apply, and reset", async () => {
    const store = makeTempStore();
    writeArenasFile(store, [
      makeArenaRun({
        arenaId: "non-array-arena-1",
        taskClass: "backend_implementation",
        completedAtMs: BASE_NOW - 2_000,
        winnerSlotIndex: 0,
        contestants: [
          {
            slotIndex: 0,
            modelId: "gemini-2.5-pro",
            status: "completed",
            durationMs: 950,
            totalTokens: 650,
            judgeScore: 9.4,
          },
        ],
      }),
    ]);

    fs.writeFileSync(store.observationsPath, "{}", { mode: 0o600 });

    const computed = computeStoreCalibration(store, { minSamples: 1, nowMs: BASE_NOW });
    expect(computed.entries).toHaveLength(1);
    expect(computed.summary.appliedOverridesCount).toBe(0);

    const dryApply = await applyStoreCalibration(store, {
      dryRun: true,
      minSamples: 1,
      nowMs: BASE_NOW,
    });
    expect(dryApply.applied).toBe(false);
    expect(dryApply.appliedCount).toBe(1);
    expect(dryApply.totalObservationsCount).toBe(1);

    const applied = await applyStoreCalibration(store, {
      mode: "merge",
      minSamples: 1,
      nowMs: BASE_NOW,
    });
    expect(applied.applied).toBe(true);
    expect(applied.appliedCount).toBe(1);
    expect(applied.totalObservationsCount).toBe(1);
    expect(Array.isArray(store.loadObservations())).toBe(true);
    expect(store.loadObservations()).toHaveLength(1);

    // Filtered reset also recovers cleanly when eval-overrides.json is {}
    fs.writeFileSync(store.observationsPath, "{}", { mode: 0o600 });
    const filteredReset = await resetStoreCalibration(store, {
      modelId: "gemini-2.5-pro",
      nowMs: BASE_NOW,
    });
    expect(filteredReset.removedCount).toBe(0);
    expect(filteredReset.remainingCount).toBe(0);
    expect(store.loadObservations()).toEqual([]);

    // Global reset also recovers cleanly when eval-overrides.json is {}
    fs.writeFileSync(store.observationsPath, "{}", { mode: 0o600 });
    const globalReset = await resetStoreCalibration(store, { nowMs: BASE_NOW });
    expect(globalReset.removedCount).toBe(0);
    expect(globalReset.remainingCount).toBe(0);
    expect(store.loadObservations()).toEqual([]);
  });

  it("sanitizes or drops poisoned eval-overrides.json entries (unsafe modelId, host-path workspaceId, extra fields) on apply and reset", async () => {
    const store = makeTempStore();
    writeArenasFile(store, [
      makeArenaRun({
        arenaId: "poison-arena-1",
        taskClass: "backend_implementation",
        completedAtMs: BASE_NOW - 2_000,
        winnerSlotIndex: 0,
        contestants: [
          {
            slotIndex: 0,
            modelId: "gpt-5.4",
            status: "completed",
            durationMs: 1100,
            totalTokens: 700,
            judgeScore: 9.2,
          },
        ],
      }),
    ]);

    const poisonedPayload = [
      {
        modelId: "claude-opus-4-6",
        taskClass: "copy_and_scriptwriting",
        trials: 5,
        successes: 5,
        updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
        workspaceId: "safe-repo-ws",
      },
      {
        modelId: "/Users/alice/evil-model",
        taskClass: "backend_implementation",
        trials: 5,
        successes: 5,
        updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
      },
      {
        modelId: "alice@example.com",
        taskClass: "backend_implementation",
        trials: 5,
        successes: 5,
        updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
      },
      {
        modelId: "claude-sonnet-4-6",
        taskClass: "fast_indexing_grep",
        trials: 4,
        successes: 4,
        updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
        workspaceId: "/Users/alice/secret-repo",
        leakedPrompt: "SECRET_POISON_PAYLOAD",
      },
      {
        modelId: "gemini-2.5-pro",
        taskClass: "architecture_planning",
        trials: 3,
        successes: 3,
        updatedAt: "/Users/alice/bad-timestamp",
        workspaceId: "../etc",
      },
    ];
    fs.writeFileSync(store.observationsPath, JSON.stringify(poisonedPayload, null, 2), {
      mode: 0o600,
    });

    const applyRes = await applyStoreCalibration(store, {
      mode: "merge",
      minSamples: 1,
      nowMs: BASE_NOW,
    });
    expect(applyRes.applied).toBe(true);

    const rawPersisted = fs.readFileSync(store.observationsPath, "utf8");
    for (const forbidden of [
      "/Users/alice",
      "evil-model",
      "alice@example.com",
      "../etc",
      "SECRET_POISON_PAYLOAD",
      "leakedPrompt",
      "bad-timestamp",
    ]) {
      expect(rawPersisted).not.toContain(forbidden);
    }

    const persisted = store.loadObservations();
    // Unsafe modelId entries dropped
    expect(persisted.find((o) => o.modelId === "/Users/alice/evil-model")).toBeUndefined();
    expect(persisted.find((o) => o.modelId === "alice@example.com")).toBeUndefined();
    // Valid workspace-scoped observation preserved
    const safeWs = persisted.find(
      (o) => o.modelId === "claude-opus-4-6" && o.taskClass === "copy_and_scriptwriting",
    );
    expect(safeWs?.workspaceId).toBe("safe-repo-ws");
    // Host-path / traversal workspaceId stripped instead of re-persisted
    const sanitizedSonnet = persisted.find(
      (o) => o.modelId === "claude-sonnet-4-6" && o.taskClass === "fast_indexing_grep",
    );
    expect(sanitizedSonnet).toBeDefined();
    expect(sanitizedSonnet?.workspaceId).toBeUndefined();
    const sanitizedGemini = persisted.find(
      (o) => o.modelId === "gemini-2.5-pro" && o.taskClass === "architecture_planning",
    );
    expect(sanitizedGemini).toBeDefined();
    expect(sanitizedGemini?.workspaceId).toBeUndefined();
    expect(sanitizedGemini?.updatedAt).toBe(new Date(0).toISOString());
    // Newly calibrated entry persisted
    expect(
      persisted.find((o) => o.modelId === "gpt-5.4" && o.taskClass === "backend_implementation"),
    ).toBeDefined();

    // Filtered reset also sanitizes/drops poisoned entries before saving
    fs.writeFileSync(store.observationsPath, JSON.stringify(poisonedPayload, null, 2), {
      mode: 0o600,
    });
    const resetRes = await resetStoreCalibration(store, {
      modelId: "claude-sonnet-4-6",
      nowMs: BASE_NOW,
    });
    expect(resetRes.removedCount).toBe(1);
    const rawAfterReset = fs.readFileSync(store.observationsPath, "utf8");
    expect(rawAfterReset).not.toContain("/Users/alice");
    expect(rawAfterReset).not.toContain("alice@example.com");
    expect(rawAfterReset).not.toContain("../etc");
    expect(rawAfterReset).not.toContain("SECRET_POISON_PAYLOAD");
  });

  it("formats >=10s p50/p95 latencies cleanly in seconds without truncating units and dedups failed token-consuming swarm workers", () => {
    const store = makeTempStore();
    const swarm = makeSwarmRun({
      swarmId: "swarm-v141-lat",
      completedAtMs: BASE_NOW - 60_000,
      workers: [
        {
          workerId: "w-1",
          role: "implementer",
          taskClass: "backend_implementation",
          modelId: "gpt-5.4",
          status: "completed",
          durationMs: 18_194,
          totalTokens: 1200,
        },
        {
          workerId: "w-2",
          role: "implementer",
          taskClass: "backend_implementation",
          modelId: "gpt-5.4",
          status: "completed",
          durationMs: 26_999,
          totalTokens: 1300,
        },
        {
          workerId: "w-3",
          role: "implementer",
          taskClass: "backend_implementation",
          modelId: "gpt-5.4",
          status: "failed",
          durationMs: 14_000,
          totalTokens: 600,
        },
      ],
    });
    store.saveSwarmRun(swarm);
    // Matching ledger entry within +-2500ms for the failed token-consuming worker must dedup!
    store.appendLedgerEntry(
      makeLedgerEntry({
        timestampMs: BASE_NOW - 59_500,
        modelId: "gpt-5.4",
        taskClass: "backend_implementation",
        totalTokens: 600,
      }),
    );

    const report = computeStoreCalibration(store, { minSamples: 1, nowMs: BASE_NOW });
    const entry = report.entries.find(
      (e) => e.modelId === "gpt-5.4" && e.taskClass === "backend_implementation",
    );
    expect(entry).toBeDefined();
    // 3 swarm samples (2 ok + 1 failed), 0 double-counted ledger samples
    expect(entry?.sources.swarmTrials).toBe(3);
    expect(entry?.sources.ledgerCompletions).toBe(0);
    expect(entry?.totalSamples).toBe(3);

    const table = formatCalibrationTable(report);
    expect(table).toContain("22.6/26.6s");
    expect(table).not.toMatch(/\d+\/\d+m(\s|$)/);
  });
});
