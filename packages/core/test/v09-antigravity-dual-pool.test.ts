import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  type SwarmRunRecord,
  assertSafeConfigDir,
  auditSpilloverLedger,
  buildSpilloverLedgerEntry,
  composeGoal,
  computeAccountSpilloverUrgency,
  computeBurstHeadroomScore,
  filterWindowsForPool,
  findPlanLimitedProviders,
  hasPoolScopedQuota,
  isAccountUnavailable,
  lookupModelSpec,
  mergeQuotaSnapshot,
  quotaWindowKey,
  removeAccountQuotaWindow,
  resolveModelQuotaPool,
  routeTask,
  summarizePoolSpillover,
  upsertAccountQuotaWindow,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v09-dualpool-"));
  tempDirs.push(dir);
  return dir;
}

function makeAntigravityAccount(
  id: string,
  overrides: {
    label?: string;
    geminiWeekly?: number;
    geminiWeeklyResetHours?: number;
    gemini5h?: number;
    gemini5hResetHours?: number;
    threePWeekly?: number;
    threePWeeklyResetHours?: number;
    threeP5h?: number;
    threeP5hResetHours?: number;
    health?: AccountRecord["health"];
    cooldownUntil?: string;
    models?: string[];
  } = {},
): AccountRecord {
  const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
  return {
    id,
    label: overrides.label ?? `Antigravity (${id})`,
    provider: "antigravity",
    planName: "antigravity-ultra",
    billingKind: "subscription",
    adapterKind: "agy_cli",
    useHostHome: true,
    quotaPools: {
      gemini: {
        label: "Gemini Models",
        modelPatterns: ["gemini-*"],
      },
      "3p": {
        label: "Claude and GPT models",
        modelPatterns: ["claude-*", "gpt-*"],
      },
    },
    models: overrides.models ?? [
      "gemini-4-neon-xhigh",
      "gemini-4-neon-high",
      "gemini-4-carbon-low",
      "claude-opus-5-5-high",
      "claude-sonnet-5-5-medium",
    ],
    maxConcurrency: 2,
    activeTasks: 0,
    zeroDataRetention: false,
    allowedTrustTiers: ["public", "private"],
    health: overrides.health ?? "healthy",
    cooldownUntil: overrides.cooldownUntil,
    reliabilityScore: 0.99,
    quota: {
      capturedAt: iso(0),
      source: "local_telemetry",
      windows: [
        {
          kind: "weekly",
          poolId: "gemini",
          remainingFraction: overrides.geminiWeekly ?? 0.9,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: iso((overrides.geminiWeeklyResetHours ?? 72) * HOUR_MS),
          capturedAt: iso(0),
        },
        {
          kind: "burst_5h",
          poolId: "gemini",
          remainingFraction: overrides.gemini5h ?? 0.9,
          windowDurationMs: 5 * HOUR_MS,
          resetsAt: iso((overrides.gemini5hResetHours ?? 3.5) * HOUR_MS),
          capturedAt: iso(0),
        },
        {
          kind: "weekly",
          poolId: "3p",
          remainingFraction: overrides.threePWeekly ?? 0.85,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: iso((overrides.threePWeeklyResetHours ?? 96) * HOUR_MS),
          capturedAt: iso(0),
        },
        {
          kind: "burst_5h",
          poolId: "3p",
          remainingFraction: overrides.threeP5h ?? 0.85,
          windowDurationMs: 5 * HOUR_MS,
          resetsAt: iso((overrides.threeP5hResetHours ?? 4) * HOUR_MS),
          capturedAt: iso(0),
        },
      ],
    },
  };
}

beforeEach(() => {
  vi.stubEnv("HEADRACE_RESPECT_PLAN_LIMITS", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.9.0 Antigravity dual-pool quota routing, plan limits, reservations, and trajectories", () => {
  it("resolves model quota pools by exact match, glob pattern, and implicit fallback, and filters windows cleanly", () => {
    const agy = makeAntigravityAccount("agy-1");
    agy.quotaPools = {
      special: { label: "Special Exact", models: ["gemini-pro-orchestrator-neon"] },
      gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
      "3p": { label: "3P Models", modelPatterns: ["claude-*", "gpt-*"] },
    };

    // Exact match wins over glob pattern
    expect(resolveModelQuotaPool(agy, "gemini-pro-orchestrator-neon")).toBe("special");
    expect(resolveModelQuotaPool(agy, "gemini-4-neon-xhigh")).toBe("gemini");
    expect(resolveModelQuotaPool(agy, "claude-opus-5-5-high")).toBe("3p");
    expect(resolveModelQuotaPool(agy, "openai/gpt-6.3-astra")).toBe("3p");
    expect(resolveModelQuotaPool(agy, "qwen3-coder-local")).toBeUndefined();

    // Implicit Antigravity pool inference when quotaPools is omitted but windows carry poolId
    const implicitAgy: AccountRecord = { ...agy, quotaPools: undefined };
    expect(resolveModelQuotaPool(implicitAgy, "gemini-4-neon-high")).toBe("gemini");
    expect(resolveModelQuotaPool(implicitAgy, "claude-sonnet-5-5-high")).toBe("3p");

    // filterWindowsForPool isolates scoped windows and falls back to unscoped windows
    const geminiWins = filterWindowsForPool(agy.quota.windows, "gemini");
    expect(geminiWins).toHaveLength(2);
    expect(geminiWins.every((w) => w.poolId === "gemini")).toBe(true);

    const threePWins = filterWindowsForPool(agy.quota.windows, "3p");
    expect(threePWins).toHaveLength(2);
    expect(threePWins.every((w) => w.poolId === "3p")).toBe(true);

    expect(filterWindowsForPool(agy.quota.windows, "nonexistent")).toEqual([]);
    expect(filterWindowsForPool(agy.quota.windows, undefined)).toHaveLength(4);

    // Legacy un-scoped windows remain 100% compatible
    const legacyWins = agy.quota.windows.slice(0, 2).map(({ poolId: _p, ...rest }) => rest);
    expect(filterWindowsForPool(legacyWins, "gemini")).toHaveLength(2);
    expect(filterWindowsForPool(legacyWins, undefined)).toHaveLength(2);
  });

  it("keeps Antigravity gemini pool eligible when 3p pool is exhausted, and vice versa", () => {
    const agy3pEmpty = makeAntigravityAccount("agy-1", {
      geminiWeekly: 0.92,
      gemini5h: 0.88,
      threePWeekly: 0.5,
      threeP5h: 0, // 3P burst exhausted!
    });

    const decision = routeTask(
      [agy3pEmpty],
      {
        promptSummary: "Audit architecture and design API",
        taskClass: "architecture_planning",
        preset: "quality_first",
      },
      { nowMs: NOW },
    );

    expect(decision.selected).not.toBeNull();
    expect(decision.selected?.accountId).toBe("agy-1");
    expect(decision.selected?.poolId).toBe("gemini");
    expect(decision.selected?.modelId).toMatch(/^gemini-/);
    expect(decision.disqualified).toContainEqual(
      expect.objectContaining({
        accountId: "agy-1",
        modelId: "claude-opus-5-5-high",
        reasonCode: "burst_exhausted",
      }),
    );

    // Vice versa: gemini exhausted leaves 3p Claude 5.5 models eligible!
    const agyGeminiEmpty = makeAntigravityAccount("agy-2", {
      geminiWeekly: 0.8,
      gemini5h: 0, // Gemini burst exhausted!
      threePWeekly: 0.9,
      threeP5h: 0.9,
    });
    const revDecision = routeTask(
      [agyGeminiEmpty],
      {
        promptSummary: "Review PR diff",
        taskClass: "adversarial_code_review",
      },
      { nowMs: NOW },
    );
    expect(revDecision.selected?.poolId).toBe("3p");
    expect(revDecision.selected?.modelId).toMatch(/^claude-/);
    expect(revDecision.disqualified).toContainEqual(
      expect.objectContaining({
        accountId: "agy-2",
        modelId: "gemini-4-neon-xhigh",
        reasonCode: "burst_exhausted",
      }),
    );
  });

  it("scopes plan limits by (provider, poolId) so exhausting antigravity:3p never blocks antigravity:gemini", () => {
    const agy1 = makeAntigravityAccount("agy-1", {
      geminiWeekly: 0.85,
      gemini5h: 0.85,
      threePWeekly: 0.4,
      threeP5h: 0, // Exhausted on 3p only
      threeP5hResetHours: 2,
    });
    const agy2 = makeAntigravityAccount("agy-2", {
      geminiWeekly: 0.95,
      geminiWeeklyResetHours: 24, // Urgent drain on gemini
      gemini5h: 0.95,
      threePWeekly: 1.0,
      threeP5h: 1.0,
    });
    const pool = [agy1, agy2];

    const limited = findPlanLimitedProviders(pool, NOW);
    expect(limited.has("antigravity:3p")).toBe(true);
    expect(limited.has("antigravity:gemini")).toBe(false);
    expect(limited.has("antigravity")).toBe(false);

    // isAccountUnavailable respects pool & model scope
    expect(isAccountUnavailable(agy2, pool, NOW)).toBe(false);
    expect(isAccountUnavailable(agy2, pool, NOW, { poolId: "gemini" })).toBe(false);
    expect(isAccountUnavailable(agy2, pool, NOW, { modelId: "gemini-4-neon-xhigh" })).toBe(false);
    expect(isAccountUnavailable(agy2, pool, NOW, { poolId: "3p" })).toBe(true);
    expect(isAccountUnavailable(agy2, pool, NOW, { modelId: "claude-opus-5-5-high" })).toBe(true);

    // Routing blocks agy-2's 3p models via plan_limit_reached while selecting agy-2's gemini pool!
    const decision = routeTask(
      pool,
      {
        promptSummary: "Plan distributed rollout",
        taskClass: "architecture_planning",
        preset: "drain_first",
      },
      { nowMs: NOW },
    );
    expect(decision.selected?.accountId).toBe("agy-2");
    expect(decision.selected?.poolId).toBe("gemini");
    expect(decision.disqualified).toContainEqual(
      expect.objectContaining({
        accountId: "agy-2",
        modelId: "claude-opus-5-5-high",
        reasonCode: "plan_limit_reached",
      }),
    );

    // summarizePoolSpillover still surfaces agy-2's urgent healthy gemini pool
    const summary = summarizePoolSpillover(pool, NOW);
    expect(summary.urgentDrainAccounts.map((a) => a.accountId)).toContain("agy-2");

    // When BOTH pools are exhausted on agy-1, agy-2 becomes unavailable across both pools
    for (const w of agy1.quota.windows) {
      if (w.poolId === "gemini" && w.kind === "burst_5h") w.remainingFraction = 0;
    }
    expect(isAccountUnavailable(agy2, pool, NOW)).toBe(true);
    expect(isAccountUnavailable(agy2, pool, NOW, { poolId: "gemini" })).toBe(true);
    const blockedDecision = routeTask(
      pool,
      { promptSummary: "Any task", taskClass: "backend_implementation" },
      { nowMs: NOW },
    );
    expect(blockedDecision.selected).toBeNull();
    expect(blockedDecision.explanation).toContain("antigravity (3p pool)");
    expect(blockedDecision.explanation).toContain("antigravity (gemini pool)");
  });

  it("computes independent spillover urgency and burst headroom per pool on the same account", () => {
    const agy = makeAntigravityAccount("agy-spill", {
      geminiWeekly: 0.95,
      geminiWeeklyResetHours: 18, // Critical expiring surplus on gemini!
      gemini5h: 0.9,
      threePWeekly: 0.2,
      threePWeeklyResetHours: 140, // Conserve 3p!
      threeP5h: 0.6,
    });

    const geminiUrgency = computeAccountSpilloverUrgency(agy, NOW, undefined, undefined, "gemini");
    const threePUrgency = computeAccountSpilloverUrgency(agy, NOW, undefined, undefined, "3p");
    expect(geminiUrgency.score).toBeGreaterThan(0.85);
    expect(threePUrgency.score).toBeLessThan(0.35);

    // Under drain_first, expiring gemini pool beats conserved 3p pool even on architecture_planning
    const decision = routeTask(
      [agy],
      {
        promptSummary: "Draft migration RFC",
        taskClass: "architecture_planning",
        preset: "drain_first",
      },
      { nowMs: NOW },
    );
    expect(decision.selected?.poolId).toBe("gemini");
    expect(decision.selected?.modelId).toMatch(/^gemini-/);
  });

  it("isolates QuotaReservationBook reservations by poolId while preserving legacy account-wide behavior", () => {
    const agy = makeAntigravityAccount("agy-res", {
      gemini5h: 0.5,
      threeP5h: 0.15, // Heavy reservation (0.18) will exhaust 3p, NOT gemini!
    });
    const book = new QuotaReservationBook();
    const res3p = book.reserveForTaskWeight(agy.id, "heavy", 60_000, NOW, "3p");
    expect(res3p.poolId).toBe("3p");

    expect(book.getReservedFraction(agy.id, "burst_5h", NOW, undefined, "3p")).toBe(0.18);
    expect(book.getReservedFraction(agy.id, "burst_5h", NOW, undefined, "gemini")).toBe(0);
    expect(book.getReservedFraction(agy.id, "burst_5h", NOW)).toBe(0);

    const view = book.applyToAccount(agy, NOW);
    const view3p = view.quota.windows.find((w) => w.poolId === "3p" && w.kind === "burst_5h");
    const viewGem = view.quota.windows.find((w) => w.poolId === "gemini" && w.kind === "burst_5h");
    expect(view3p?.remainingFraction).toBe(0);
    expect(viewGem?.remainingFraction).toBe(0.5);

    expect(computeBurstHeadroomScore(agy, "heavy", NOW, undefined, book, "3p").exhausted).toBe(
      true,
    );
    expect(computeBurstHeadroomScore(agy, "heavy", NOW, undefined, book, "gemini").exhausted).toBe(
      false,
    );

    const snap = book.snapshot(NOW);
    expect(snap[agy.id]?.reservedByPoolWindow?.["3p:burst_5h"]).toBe(0.18);

    const routed = routeTask(
      [agy],
      { promptSummary: "Implement module", taskClass: "backend_implementation", weight: "heavy" },
      { nowMs: NOW, quotaReservations: book },
    );
    expect(routed.selected?.poolId).toBe("gemini");
    expect(routed.disqualified).toContainEqual(
      expect.objectContaining({
        accountId: agy.id,
        modelId: "claude-opus-5-5-high",
        reasonCode: "burst_exhausted",
      }),
    );

    book.release(res3p.id);
    expect(book.activeCount(agy.id, NOW)).toBe(0);
  });

  it("tracks pool-scoped trajectories, merges dual-pool snapshots in AuthBroker, and persists/clears per-pool windows without breaking legacy state", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const broker = new AuthBroker({ lockDir: store.locksDir });
    const tracker = new QuotaTrajectoryTracker();

    const t0 = NOW - 2 * HOUR_MS;
    const t1 = NOW - HOUR_MS;
    const t2 = NOW;

    const agy = makeAntigravityAccount("agy-traj", {
      geminiWeekly: 0.9,
      threePWeekly: 0.9,
    });
    // Record 3 samples: 3p burns fast (0.9 -> 0.5 -> 0.1), gemini stays nearly idle (0.9 -> 0.89 -> 0.88)
    const snapAt = (ts: number, gemFrac: number, threePFrac: number) => ({
      capturedAt: new Date(ts).toISOString(),
      source: "local_telemetry" as const,
      windows: [
        {
          kind: "weekly" as const,
          poolId: "gemini",
          remainingFraction: gemFrac,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: new Date(NOW + 2 * DAY_MS).toISOString(),
          capturedAt: new Date(ts).toISOString(),
        },
        {
          kind: "weekly" as const,
          poolId: "3p",
          remainingFraction: threePFrac,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: new Date(NOW + 5 * DAY_MS).toISOString(),
          capturedAt: new Date(ts).toISOString(),
        },
      ],
    });

    tracker.recordSnapshot(agy.id, snapAt(t0, 0.9, 0.9), t0);
    tracker.recordSnapshot(agy.id, snapAt(t1, 0.89, 0.5), t1);
    agy.quota = snapAt(t2, 0.88, 0.1);
    tracker.recordSnapshot(agy.id, agy.quota, t2);

    const forecast = tracker.forecastAccount(agy, t2);
    expect(forecast.windows[quotaWindowKey("weekly", "gemini")]?.trajectoryState).toBe(
      "will_spillover",
    );
    expect(forecast.windows[quotaWindowKey("weekly", "3p")]?.trajectoryState).toBe(
      "will_exhaust_early",
    );

    // Partial merge of a fresher gemini burst window preserves 3p weekly and gemini weekly!
    const partial = {
      capturedAt: new Date(t2 + 60_000).toISOString(),
      source: "local_telemetry" as const,
      windows: [
        {
          kind: "burst_5h" as const,
          poolId: "gemini",
          remainingFraction: 0.77,
          windowDurationMs: 5 * HOUR_MS,
          resetsAt: new Date(NOW + 4 * HOUR_MS).toISOString(),
          capturedAt: new Date(t2 + 60_000).toISOString(),
        },
      ],
    };
    agy.quota = mergeQuotaSnapshot(agy.quota, partial);
    expect(agy.quota.windows).toHaveLength(3);
    expect(
      agy.quota.windows.find((w) => w.poolId === "3p" && w.kind === "weekly")?.remainingFraction,
    ).toBe(0.1);
    expect(
      agy.quota.windows.find((w) => w.poolId === "gemini" && w.kind === "burst_5h")
        ?.remainingFraction,
    ).toBe(0.77);

    // Persist and reload across fresh AuthBroker + QuotaTrajectoryTracker instances
    broker.markAccountMutated(agy.id, t2 + 60_000);
    await broker.saveToStore(store, [agy], tracker, t2 + 60_000);

    const reloadedBroker = new AuthBroker({ lockDir: store.locksDir });
    const reloadedTracker = new QuotaTrajectoryTracker();
    const freshAgy = makeAntigravityAccount("agy-traj");
    freshAgy.quota.windows = [];
    reloadedBroker.loadFromStore(store, [freshAgy], reloadedTracker, t2 + 120_000);

    expect(freshAgy.quota.windows).toHaveLength(3);
    const reloadedHist = reloadedTracker.exportHistory();
    expect(reloadedHist[agy.id]?.["gemini:weekly"]?.length).toBe(3);
    expect(reloadedHist[agy.id]?.["3p:weekly"]?.length).toBe(3);

    // Pool-scoped clearQuotaWindowInStore removes ONLY 3p:weekly, leaving gemini:weekly intact!
    const cleared = await reloadedBroker.clearQuotaWindowInStore(
      store,
      agy.id,
      "weekly",
      t2 + 180_000,
      "3p",
    );
    expect(cleared).toBe(true);
    const savedAfter = store.loadAuthState();
    expect(
      savedAfter?.accounts[agy.id]?.quota?.windows.some(
        (w) => w.poolId === "3p" && w.kind === "weekly",
      ),
    ).toBe(false);
    expect(
      savedAfter?.accounts[agy.id]?.quota?.windows.some(
        (w) => w.poolId === "gemini" && w.kind === "weekly",
      ),
    ).toBe(true);
    expect(savedAfter?.trajectories?.[agy.id]?.["3p:weekly"]).toBeUndefined();
    expect(savedAfter?.trajectories?.[agy.id]?.["gemini:weekly"]?.length).toBe(3);

    // Legacy poolId-less state still hydrates identically
    const legacyTracker = new QuotaTrajectoryTracker();
    legacyTracker.hydrateHistory({
      "legacy-acc": {
        weekly: [
          {
            timestampMs: t0,
            remainingFraction: 0.8,
            resetsAt: new Date(NOW + DAY_MS).toISOString(),
          },
        ],
      },
    });
    expect(legacyTracker.exportHistory()["legacy-acc"]?.weekly?.length).toBe(1);
  });

  it("supports cross-family adversarial review between gemini-4-neon-xhigh (google) and claude-opus-5-5-high (anthropic)", () => {
    // Verify catalog specs for new Antigravity + Codex models
    const neonSpec = lookupModelSpec("gemini-4-neon-xhigh");
    expect(neonSpec.provider).toBe("antigravity");
    expect(neonSpec.family).toBe("google");
    expect(neonSpec.capabilities).toContain("video");
    expect(neonSpec.capabilities).toContain("extended_thinking");

    const opusSpec = lookupModelSpec("claude-opus-5-5-high");
    expect(opusSpec.provider).toBe("antigravity");
    expect(opusSpec.family).toBe("anthropic");
    expect(opusSpec.capabilities).toContain("vision");

    const astraSpec = lookupModelSpec("gpt-6.3-astra");
    expect(astraSpec.provider).toBe("openai");
    expect(astraSpec.family).toBe("openai");
    expect(astraSpec.contextWindow).toBe(400_000);

    const agy = makeAntigravityAccount("agy-cross", {
      models: ["gemini-4-neon-xhigh", "claude-opus-5-5-high"],
      geminiWeekly: 0.9,
      threePWeekly: 0.9,
    });

    // Exclude anthropic -> selects google family gemini-4-neon-xhigh
    const googleDecision = routeTask(
      [agy],
      {
        promptSummary: "Review Claude patch adversarially",
        taskClass: "adversarial_code_review",
        excludeFamilies: ["anthropic"],
      },
      { nowMs: NOW },
    );
    expect(googleDecision.selected?.modelId).toBe("gemini-4-neon-xhigh");
    expect(googleDecision.selected?.family).toBe("google");

    // Exclude google -> selects anthropic family claude-opus-5-5-high
    const anthropicDecision = routeTask(
      [agy],
      {
        promptSummary: "Review Gemini patch adversarially",
        taskClass: "adversarial_code_review",
        excludeFamilies: ["google"],
      },
      { nowMs: NOW },
    );
    expect(anthropicDecision.selected?.modelId).toBe("claude-opus-5-5-high");
    expect(anthropicDecision.selected?.family).toBe("anthropic");

    // Auto-Composer recognizes cross-family diversity on a single dual-family Antigravity account!
    const plan = composeGoal("Ship backend payment service with adversarial review", [agy], {
      packId: "backend-cicd",
      nowMs: NOW,
    });
    expect(plan.inventory.hasCrossFamilyDiversity).toBe(true);
    expect(plan.inventory.modelFamilies).toContain("google");
    expect(plan.inventory.modelFamilies).toContain("anthropic");
    const reviewNode = plan.nodes.find((n) => n.crossFamilyReviewOf);
    const implNode = reviewNode
      ? plan.nodes.find((n) => n.id === reviewNode.crossFamilyReviewOf)
      : undefined;
    expect(reviewNode?.routing.selected?.family).toBeDefined();
    expect(implNode?.routing.selected?.family).toBeDefined();
    expect(reviewNode?.routing.selected?.family).not.toBe(implNode?.routing.selected?.family);
  });

  it("supports pool-scoped poolOps, safe configDir validation, antigravity ledger entries, and swarm run persistence", () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const agy = makeAntigravityAccount("agy-ops");

    // Pool-scoped upsert/remove in poolOps
    agy.quota = upsertAccountQuotaWindow(
      agy,
      { kind: "weekly", poolId: "3p", remainingPercent: 42, resetsIn: "3d" },
      NOW,
    );
    expect(
      agy.quota.windows.find((w) => w.kind === "weekly" && w.poolId === "3p")?.remainingFraction,
    ).toBe(0.42);
    expect(
      agy.quota.windows.find((w) => w.kind === "weekly" && w.poolId === "gemini")
        ?.remainingFraction,
    ).toBe(0.9);

    const removed3p = removeAccountQuotaWindow(agy, "weekly", NOW, "3p");
    expect(removed3p.removed).toBe(true);
    expect(removed3p.snapshot.windows.some((w) => w.kind === "weekly" && w.poolId === "3p")).toBe(
      false,
    );
    expect(
      removed3p.snapshot.windows.some((w) => w.kind === "weekly" && w.poolId === "gemini"),
    ).toBe(true);

    // Safe configDir validation (blocks subtrees, relative paths, and symlinks)
    expect(assertSafeConfigDir("~/.claude-account2", "/Users/tester")).toBe(
      "/Users/tester/.claude-account2",
    );
    expect(() => assertSafeConfigDir("../escape")).toThrow(/traversal/i);
    expect(() => assertSafeConfigDir("relative/profile")).toThrow(/absolute/i);
    expect(() => assertSafeConfigDir("/")).toThrow(/protected/i);
    expect(() => assertSafeConfigDir("/etc")).toThrow(/protected/i);
    expect(() => assertSafeConfigDir("/etc/ssh")).toThrow(/protected/i);
    expect(() => assertSafeConfigDir("/private/etc/sudoers.d")).toThrow(/protected/i);
    expect(() => assertSafeConfigDir("/System/Library")).toThrow(/protected/i);
    expect(() => assertSafeConfigDir("/Library/LaunchDaemons")).toThrow(/protected/i);
    expect(() => assertSafeConfigDir("/usr/local")).toThrow(/protected/i);
    expect(() => assertSafeConfigDir("/proc/self")).toThrow(/protected/i);
    expect(() => assertSafeConfigDir("bad\0path")).toThrow(/control/i);

    const symlinkDir = path.join(home, "profile-link");
    const targetDir = path.join(home, "real-profile");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.symlinkSync(targetDir, symlinkDir);
    expect(() => assertSafeConfigDir(symlinkDir)).toThrow(/symlink/i);

    const etcLink = path.join(home, "etc-link");
    fs.symlinkSync("/etc", etcLink);
    expect(() => assertSafeConfigDir(etcLink)).toThrow(/symlink/i);
    expect(() => assertSafeConfigDir(path.join(etcLink, "nested-nonexistent"))).toThrow(
      /protected/i,
    );

    // Dual-pool single-side window presence must NOT block sibling pool when quotaPools is omitted
    const singleSide3pOnly: AccountRecord = {
      ...makeAntigravityAccount("agy-3p-only"),
      quotaPools: undefined,
      models: ["gemini-4-neon-high", "claude-opus-5-5-high", "custom-unscoped-model"],
      quota: {
        capturedAt: new Date(NOW).toISOString(),
        source: "manual",
        windows: [
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(NOW + 2 * HOUR_MS).toISOString(),
            capturedAt: new Date(NOW).toISOString(),
          },
        ],
      },
    };
    expect(resolveModelQuotaPool(singleSide3pOnly, "gemini-4-neon-high")).toBe("gemini");
    expect(resolveModelQuotaPool(singleSide3pOnly, "claude-opus-5-5-high")).toBe("3p");
    const singleSideDecision = routeTask(
      [singleSide3pOnly],
      {
        promptSummary: "Design schema",
        taskClass: "architecture_planning",
        preferredModel: "gemini-4-neon-high",
        requireModel: true,
      },
      { nowMs: NOW },
    );
    expect(singleSideDecision.selected?.modelId).toBe("gemini-4-neon-high");
    expect(singleSideDecision.selected?.poolId).toBe("gemini");

    // Unmatched non-pool model on a dual-pool account must NOT inherit unrelated 3p exhaustion
    const unmatchedDecision = routeTask(
      [singleSide3pOnly],
      {
        promptSummary: "Custom model task",
        taskClass: "backend_implementation",
        preferredModel: "custom-unscoped-model",
        requireModel: true,
      },
      { nowMs: NOW },
    );
    expect(unmatchedDecision.selected?.modelId).toBe("custom-unscoped-model");

    // Unconfigured sibling Antigravity subscription (windows: [], no quotaPools) MUST still
    // respect antigravity:3p plan_limit_reached while keeping gemini-* eligible!
    const freshSiblingAgy: AccountRecord = {
      ...makeAntigravityAccount("agy-fresh-sibling"),
      quotaPools: undefined,
      models: ["claude-opus-4-6", "gemini-3.1-pro"],
      quota: {
        capturedAt: new Date(NOW).toISOString(),
        source: "manual",
        windows: [],
      },
    };
    const siblingPlanLimitDecision = routeTask(
      [singleSide3pOnly, freshSiblingAgy],
      {
        promptSummary: "Need Claude on sibling",
        taskClass: "adversarial_code_review",
        preferredModel: "claude-opus-4-6",
        requireModel: true,
      },
      { nowMs: NOW },
    );
    expect(siblingPlanLimitDecision.selected).toBeNull();
    expect(siblingPlanLimitDecision.disqualified).toContainEqual(
      expect.objectContaining({
        accountId: "agy-fresh-sibling",
        modelId: "claude-opus-4-6",
        reasonCode: "plan_limit_reached",
      }),
    );
    expect(
      isAccountUnavailable(freshSiblingAgy, [singleSide3pOnly, freshSiblingAgy], NOW, {
        modelId: "claude-opus-4-6",
      }),
    ).toBe(true);
    expect(
      isAccountUnavailable(freshSiblingAgy, [singleSide3pOnly, freshSiblingAgy], NOW, {
        modelId: "gemini-3.1-pro",
      }),
    ).toBe(false);

    // Ledger accepts antigravity provider cleanly
    const ledgerEntry = buildSpilloverLedgerEntry({
      account: agy,
      modelId: "gemini-4-neon-xhigh",
      taskClass: "architecture_planning",
      promptTokens: 50_000,
      completionTokens: 10_000,
      nowMs: NOW,
    });
    expect(ledgerEntry.provider).toBe("antigravity");
    const audit = auditSpilloverLedger([ledgerEntry], { accounts: [agy], nowMs: NOW });
    expect(audit.valid).toBe(true);

    // Swarm run persistence in state/swarms/
    const run1: SwarmRunRecord = {
      schemaVersion: 1,
      swarmId: "swarm-alpha-1",
      goal: "Parallel audit",
      topology: "fanout",
      status: "completed",
      preset: "balanced",
      createdAt: new Date(NOW - 60_000).toISOString(),
      updatedAt: new Date(NOW - 30_000).toISOString(),
      spec: {
        goal: "Parallel audit",
        topology: "fanout",
        workers: [
          {
            id: "w1",
            role: "reviewer",
            title: "Security review",
            prompt: "Audit auth",
          },
        ],
      },
      results: [
        {
          workerId: "w1",
          role: "reviewer",
          title: "Security review",
          status: "completed",
          provider: "antigravity",
          modelId: "gemini-4-neon-xhigh",
          attempts: 1,
          output: "No P1 findings.",
        },
      ],
      events: [
        {
          timestamp: new Date(NOW - 60_000).toISOString(),
          swarmId: "swarm-alpha-1",
          kind: "swarm_started",
          message: "Swarm launched",
        },
      ],
    };
    const run2: SwarmRunRecord = {
      ...run1,
      swarmId: "swarm-beta-2",
      updatedAt: new Date(NOW).toISOString(),
    };
    store.saveSwarmRun(run1);
    store.saveSwarmRun(run2);

    expect(store.loadSwarmRun("swarm-alpha-1")?.results[0]?.modelId).toBe("gemini-4-neon-xhigh");
    expect(store.loadSwarmRun("missing-swarm")).toBeNull();
    expect(() => store.loadSwarmRun("../etc/passwd")).toThrow();
    const listed = store.listSwarmRuns();
    expect(listed.map((r) => r.swarmId)).toEqual(["swarm-beta-2", "swarm-alpha-1"]);

    // Custom models.json accepts provider: "antigravity"
    fs.writeFileSync(
      store.customModelsPath,
      JSON.stringify({
        models: {
          "gemini-4-custom-lab": {
            id: "gemini-4-custom-lab",
            displayName: "Gemini 4 Custom Lab",
            provider: "antigravity",
            family: "google",
            contextWindow: 1_000_000,
            capabilities: ["tool_use", "vision"],
            paygBlendedCostPer1M: 5,
            latencyTier: 2,
          },
        },
      }),
    );
    const loadedCustom = store.loadCustomModels();
    expect(loadedCustom.models?.["gemini-4-custom-lab"]?.provider).toBe("antigravity");

    // Account-wide throttled_burst on agy-1 blocks sibling agy-2 across BOTH pools
    const throttledAgy1 = makeAntigravityAccount("agy-t1", {
      health: "throttled_burst",
      cooldownUntil: new Date(NOW + HOUR_MS).toISOString(),
    });
    const healthyAgy2 = makeAntigravityAccount("agy-t2");
    const limitedAll = findPlanLimitedProviders([throttledAgy1, healthyAgy2], NOW);
    expect(limitedAll.has("antigravity")).toBe(true);
    expect(
      isAccountUnavailable(healthyAgy2, [throttledAgy1, healthyAgy2], NOW, { poolId: "gemini" }),
    ).toBe(true);
    expect(
      isAccountUnavailable(healthyAgy2, [throttledAgy1, healthyAgy2], NOW, { poolId: "3p" }),
    ).toBe(true);
  });

  it("treats implicit Antigravity dual-pool accounts (omitted quotaPools + unscoped windows) as pool-scoped in routeTask() so QuotaReservationBook checks are enforced", () => {
    const implicitAgy: AccountRecord = {
      id: "agy-implicit-http",
      label: "Antigravity (Implicit)",
      provider: "antigravity",
      planName: "antigravity-ultra",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      models: ["gemini-4-neon-high", "claude-opus-5-5-high"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(NOW).toISOString(),
        source: "manual",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.15,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(NOW + 2 * HOUR_MS).toISOString(),
          },
        ],
      },
    };

    expect(hasPoolScopedQuota(implicitAgy)).toBe(true);
    expect(resolveModelQuotaPool(implicitAgy, "gemini-4-neon-high")).toBe("gemini");
    expect(resolveModelQuotaPool(implicitAgy, "claude-opus-5-5-high")).toBe("3p");

    const reservations = new QuotaReservationBook();
    // Dispatcher reserves against resolved poolId ("gemini")
    reservations.reserve(implicitAgy.id, { burst_5h: 0.14 }, 60_000, NOW, "gemini");

    // Gemini request must see the 0.14 in-flight reservation (0.15 - 0.14 = 0.01 <= BURST_HARD_FLOOR)
    const gemDecision = routeTask(
      [implicitAgy],
      {
        promptSummary: "Gemini burst check",
        taskClass: "general",
        weight: "medium",
        preferredModel: "gemini-4-neon-high",
        requireModel: true,
      },
      { nowMs: NOW, quotaReservations: reservations },
    );
    expect(gemDecision.selected).toBeNull();
    expect(
      gemDecision.disqualified.some(
        (d) => d.accountId === implicitAgy.id && d.reasonCode === "burst_exhausted",
      ),
    ).toBe(true);

    // 3p request remains isolated from gemini reservation and still routes cleanly
    const tpDecision = routeTask(
      [implicitAgy],
      {
        promptSummary: "3p pool isolation check",
        taskClass: "general",
        weight: "medium",
        preferredModel: "claude-opus-5-5-high",
        requireModel: true,
      },
      { nowMs: NOW, quotaReservations: reservations },
    );
    expect(tpDecision.selected?.accountId).toBe(implicitAgy.id);
    expect(tpDecision.selected?.modelId).toBe("claude-opus-5-5-high");
  });
});
