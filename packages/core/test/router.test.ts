import { describe, expect, it } from "vitest";
import {
  type AccountRecord,
  computeEvalScore,
  computeWindowUrgency,
  createDemoPool,
  recordEmpiricalOutcome,
  routeTask,
  summarizePoolSpillover,
} from "../src/index.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse("2026-12-06T20:00:00.000Z");

describe("Reset-urgency & spillover routing engine", () => {
  it("computes high spillover urgency when 100% weekly quota resets in 3 days vs 6.8 days", () => {
    const urgent = computeWindowUrgency(
      {
        kind: "weekly",
        remainingFraction: 1.0,
        windowDurationMs: 7 * DAY_MS,
        resetsAt: new Date(NOW + 3 * DAY_MS).toISOString(),
      },
      NOW,
    );
    const fresh = computeWindowUrgency(
      {
        kind: "weekly",
        remainingFraction: 1.0,
        windowDurationMs: 7 * DAY_MS,
        resetsAt: new Date(NOW + 6.8 * DAY_MS).toISOString(),
      },
      NOW,
    );
    const burningFast = computeWindowUrgency(
      {
        kind: "weekly",
        remainingFraction: 0.3,
        windowDurationMs: 7 * DAY_MS,
        resetsAt: new Date(NOW + 5 * DAY_MS).toISOString(),
      },
      NOW,
    );

    expect(urgent.paceRatio).toBeGreaterThan(2.3);
    expect(urgent.riskLevel).toBe("critical");
    expect(urgent.urgencyScore).toBeGreaterThan(0.9);

    expect(fresh.riskLevel).toBe("normal");
    expect(urgent.urgencyScore).toBeGreaterThan(fresh.urgencyScore + 0.3);

    expect(burningFast.riskLevel).toBe("conserve");
    expect(burningFast.urgencyScore).toBeLessThan(0.25);
  });

  it("prioritizes expiring Codex Pro surplus over conserved Claude Max for backend implementation", () => {
    const pool = createDemoPool(NOW);
    const decision = routeTask(
      pool,
      {
        promptSummary: "Refactor Postgres webhook idempotency layer",
        taskClass: "backend_implementation",
        weight: "heavy",
        preset: "balanced",
      },
      { nowMs: NOW },
    );

    expect(decision.selected).not.toBeNull();
    expect(decision.selected?.accountId).toBe("codex-pro-2");
    expect(decision.selected?.modelId).toBe("gpt-5.3-codex");
    expect(decision.explanation).toContain("drain urgency");

    const throttledDisq = decision.disqualified.find((d) => d.accountId === "codex-pro-1");
    expect(throttledDisq?.reasonCode).toBe("health_unavailable");
  });

  it("routes multimodal creative sensory review to Gemini Pro surplus", () => {
    const pool = createDemoPool(NOW);
    const decision = routeTask(
      pool,
      {
        promptSummary: "Inspect rendered video frames and narration audio cues",
        taskClass: "multimodal_creative_review",
        requiredCapabilities: ["vision", "audio", "video"],
      },
      { nowMs: NOW },
    );

    expect(decision.selected?.accountId).toBe("gemini-pro-1");
    expect(decision.selected?.modelId).toBe("gemini-2.5-pro");
  });

  it("strictly blocks non-ZDR accounts for regulated / zero-retention tasks", () => {
    const pool = createDemoPool(NOW);
    const decision = routeTask(
      pool,
      {
        promptSummary: "Audit regulated PHI endpoint",
        taskClass: "adversarial_code_review",
        trustTier: "regulated",
        requireZeroDataRetention: true,
      },
      { nowMs: NOW },
    );

    expect(decision.selected).not.toBeNull();
    expect(decision.selected?.accountId).not.toBe("gemini-pro-1");
    const geminiDisq = decision.disqualified.find((d) => d.accountId === "gemini-pro-1");
    expect(geminiDisq?.reasonCode).toBe("trust_tier_denied");
  });

  it("preserves prompt-cache sticky affinity above stickyFloor and yields once burst runs thin", () => {
    const makePair = (burstA: number): AccountRecord[] => [
      {
        id: "acc-a",
        label: "Acc A",
        provider: "anthropic",
        planName: "claude-max",
        billingKind: "subscription",
        models: ["claude-sonnet-4-6"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: true,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 1,
        quota: {
          capturedAt: new Date(NOW).toISOString(),
          source: "mock",
          windows: [
            {
              kind: "burst_5h",
              remainingFraction: burstA,
              windowDurationMs: 5 * HOUR_MS,
              resetsAt: new Date(NOW + 3 * HOUR_MS).toISOString(),
            },
            {
              kind: "weekly",
              remainingFraction: 0.6,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: new Date(NOW + 4 * DAY_MS).toISOString(),
            },
          ],
        },
      },
      {
        id: "acc-b",
        label: "Acc B",
        provider: "anthropic",
        planName: "claude-max",
        billingKind: "subscription",
        models: ["claude-sonnet-4-6"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: true,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 1,
        quota: {
          capturedAt: new Date(NOW).toISOString(),
          source: "mock",
          windows: [
            {
              kind: "burst_5h",
              remainingFraction: 0.9,
              windowDurationMs: 5 * HOUR_MS,
              resetsAt: new Date(NOW + 4 * HOUR_MS).toISOString(),
            },
            {
              kind: "weekly",
              remainingFraction: 0.65,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: new Date(NOW + 4 * DAY_MS).toISOString(),
            },
          ],
        },
      },
    ];

    const sticky = routeTask(
      makePair(0.5),
      {
        promptSummary: "Follow-up turn",
        taskClass: "frontend_ui_design",
        sessionId: "sess-1",
        stickyAccountId: "acc-a",
      },
      { nowMs: NOW },
    );
    expect(sticky.selected?.accountId).toBe("acc-a");
    expect(sticky.selected?.breakdown.cacheAffinity).toBe(1);

    const yielded = routeTask(
      makePair(0.06),
      {
        promptSummary: "Follow-up turn when burst low",
        taskClass: "frontend_ui_design",
        sessionId: "sess-1",
        stickyAccountId: "acc-a",
      },
      { nowMs: NOW },
    );
    expect(yielded.selected?.accountId).toBe("acc-b");
  });

  it("recalibrates benchmark scores from local empirical pass/fail outcomes", () => {
    const prior = computeEvalScore("gpt-5-mini", "backend_implementation", []);
    let obs = recordEmpiricalOutcome([], "gpt-5-mini", "backend_implementation", true);
    for (let i = 0; i < 7; i += 1) {
      obs = recordEmpiricalOutcome(obs, "gpt-5-mini", "backend_implementation", true);
    }
    const boosted = computeEvalScore("gpt-5-mini", "backend_implementation", obs);
    expect(boosted).toBeGreaterThan(prior + 0.1);
  });

  it("auto-releases throttled accounts once cooldownUntil has passed and summarizes urgent pools", () => {
    const pool = createDemoPool(NOW);
    const future = NOW + 2 * HOUR_MS;
    const summary = summarizePoolSpillover(pool, future);
    expect(summary.throttledAccounts).toBe(0);
    expect(summary.urgentDrainAccounts.map((a) => a.accountId)).toContain("codex-pro-2");
  });

  it("treats expired reset windows as freshly reset (not critical 20x urgency) and blocks auth_refreshing", () => {
    const expired = computeWindowUrgency(
      {
        kind: "weekly",
        remainingFraction: 0.5,
        windowDurationMs: 7 * DAY_MS,
        resetsAt: new Date(NOW - 60_000).toISOString(),
      },
      NOW,
    );
    expect(expired.remainingFraction).toBe(1);
    expect(expired.paceRatio).toBe(1);
    expect(expired.urgencyScore).toBe(0.5);
    expect(expired.riskLevel).toBe("normal");

    const pool = createDemoPool(NOW);
    const codex2 = pool.find((a) => a.id === "codex-pro-2");
    if (!codex2) throw new Error("missing codex-pro-2");
    codex2.health = "auth_refreshing";

    const decision = routeTask(
      pool,
      { promptSummary: "Test refreshing exclusion", taskClass: "backend_implementation" },
      { nowMs: NOW },
    );
    expect(decision.selected?.accountId).not.toBe("codex-pro-2");
    expect(decision.disqualified.find((d) => d.accountId === "codex-pro-2")?.reasonCode).toBe(
      "health_unavailable",
    );
  });

  it("enforces zero_retention_required independently on private trust tier and disqualifies exhausted credits", () => {
    const pool = createDemoPool(NOW);
    const decision = routeTask(
      pool,
      {
        promptSummary: "Private task with ZDR required",
        taskClass: "multimodal_creative_review",
        trustTier: "private",
        requireZeroDataRetention: true,
      },
      { nowMs: NOW },
    );
    expect(decision.disqualified.find((d) => d.accountId === "gemini-pro-1")?.reasonCode).toBe(
      "zero_retention_required",
    );

    const baseAcc = pool[0];
    if (!baseAcc) throw new Error("missing demo account");
    const creditOnly: AccountRecord = {
      ...baseAcc,
      id: "credit-empty",
      label: "Empty Credits",
      billingKind: "prepaid_credits",
      quota: {
        capturedAt: new Date(NOW).toISOString(),
        source: "manual",
        windows: [
          {
            kind: "credits",
            remainingFraction: 0,
            windowDurationMs: 30 * DAY_MS,
            resetsAt: new Date(NOW + 10 * DAY_MS).toISOString(),
          },
        ],
      },
    };
    const creditDecision = routeTask(
      [creditOnly],
      { promptSummary: "Credit test", taskClass: "backend_implementation" },
      { nowMs: NOW },
    );
    expect(creditDecision.selected).toBeNull();
    expect(creditDecision.disqualified[0]?.reasonCode).toBe("burst_exhausted");
  });
});
