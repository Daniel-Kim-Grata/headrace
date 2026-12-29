import { describe, expect, it } from "vitest";
import {
  type AccountRecord,
  type AccountTrajectoryForecast,
  type LocalTelemetrySnapshot,
  type PoolRunwayReport,
  type QuotaWindow,
  type SpilloverLedgerSummary,
  buildUsageReportPayload,
  computePoolRunwayReport,
  computeWindowRunway,
  projectSafePoolRunwayReport,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function iso(deltaMs: number): string {
  return new Date(NOW + deltaMs).toISOString();
}

function makeAccount(id: string, overrides: Partial<AccountRecord> = {}): AccountRecord {
  return {
    id,
    label: overrides.label ?? id,
    provider: overrides.provider ?? "anthropic",
    planName: overrides.planName ?? "max_20x",
    billingKind: overrides.billingKind ?? "subscription",
    adapterKind: overrides.adapterKind ?? "claude_cli",
    models: overrides.models ?? ["claude-opus-4-6", "claude-sonnet-4-6"],
    maxConcurrency: overrides.maxConcurrency ?? 2,
    activeTasks: overrides.activeTasks ?? 0,
    zeroDataRetention: overrides.zeroDataRetention ?? false,
    allowedTrustTiers: overrides.allowedTrustTiers ?? ["public", "private"],
    health: overrides.health ?? "healthy",
    reliabilityScore: overrides.reliabilityScore ?? 0.99,
    quota: overrides.quota ?? {
      capturedAt: iso(0),
      source: "local_telemetry",
      windows: [],
    },
    ...(overrides.planGroup !== undefined ? { planGroup: overrides.planGroup } : {}),
    ...(overrides.quotaPools !== undefined ? { quotaPools: overrides.quotaPools } : {}),
    ...(overrides.cooldownUntil !== undefined ? { cooldownUntil: overrides.cooldownUntil } : {}),
  };
}

describe("v1.0.0 computeWindowRunway", () => {
  it("resets rolled-over windows to 100% remaining, idle, and on_pace", () => {
    const win: QuotaWindow = {
      kind: "weekly",
      poolId: "gemini",
      remainingFraction: 0.05,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: iso(-60_000),
    };
    const res = computeWindowRunway(win, { nowMs: NOW });
    expect(res).toEqual({
      kind: "weekly",
      poolId: "gemini",
      remainingFraction: 1,
      remainingPercent: 100,
      resetsAt: win.resetsAt,
      hoursUntilReset: 168,
      windowDurationHours: 168,
      burnRateFractionPerHour: 0,
      burnRateSource: "idle",
      projectedHoursToExhaustion: null,
      projectedRemainingAtReset: 1,
      paceRatio: 1,
      paceStatus: "on_pace",
    });
  });

  it("classifies exhausted windows from remaining <= 0.02 and matching throttled accountHealth", () => {
    const lowWin: QuotaWindow = {
      kind: "weekly",
      remainingFraction: 0.02,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: iso(36 * HOUR_MS),
    };
    const resLow = computeWindowRunway(lowWin, { nowMs: NOW });
    expect(resLow.paceStatus).toBe("exhausted");
    expect(resLow.projectedHoursToExhaustion).toBe(0);
    expect(resLow.projectedRemainingAtReset).toBe(0);

    const burstWin: QuotaWindow = {
      kind: "burst_5h",
      remainingFraction: 0.4,
      windowDurationMs: 5 * HOUR_MS,
      resetsAt: iso(2 * HOUR_MS),
    };
    const weeklyWin: QuotaWindow = {
      kind: "weekly",
      remainingFraction: 0.85,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: iso(24 * HOUR_MS),
    };

    // throttled_burst exhausts burst_5h without falsifying weekly window
    expect(
      computeWindowRunway(burstWin, { nowMs: NOW, accountHealth: "throttled_burst" }).paceStatus,
    ).toBe("exhausted");
    expect(
      computeWindowRunway(weeklyWin, { nowMs: NOW, accountHealth: "throttled_burst" }).paceStatus,
    ).toBe("surplus_expiring");

    // throttled_weekly exhausts all windows
    expect(
      computeWindowRunway(burstWin, { nowMs: NOW, accountHealth: "throttled_weekly" }).paceStatus,
    ).toBe("exhausted");
    expect(
      computeWindowRunway(weeklyWin, { nowMs: NOW, accountHealth: "throttled_weekly" }).paceStatus,
    ).toBe("exhausted");

    // Rolled-over windows MUST still report exhausted when accountHealth throttles that window
    const rolledOverWeekly: QuotaWindow = {
      kind: "weekly",
      remainingFraction: 0.05,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: iso(-60_000),
    };
    const rolledWeeklyRes = computeWindowRunway(rolledOverWeekly, {
      nowMs: NOW,
      accountHealth: "throttled_weekly",
    });
    expect(rolledWeeklyRes.paceStatus).toBe("exhausted");
    expect(rolledWeeklyRes.projectedHoursToExhaustion).toBe(0);
    expect(rolledWeeklyRes.projectedRemainingAtReset).toBe(0);
    expect(rolledWeeklyRes.remainingFraction).toBe(0.05);

    const rolledOverBurst: QuotaWindow = {
      kind: "burst_5h",
      remainingFraction: 0,
      windowDurationMs: 5 * HOUR_MS,
      resetsAt: iso(-60_000),
    };
    const rolledBurstRes = computeWindowRunway(rolledOverBurst, {
      nowMs: NOW,
      accountHealth: "throttled_burst",
    });
    expect(rolledBurstRes.paceStatus).toBe("exhausted");
    expect(rolledBurstRes.projectedHoursToExhaustion).toBe(0);
    expect(rolledBurstRes.projectedRemainingAtReset).toBe(0);
    expect(rolledBurstRes.remainingFraction).toBe(0);
  });

  it("prefers multi-sample trajectory burn rate over window_elapsed and flags burning_fast", () => {
    const win: QuotaWindow = {
      kind: "weekly",
      remainingFraction: 0.5,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: iso(100 * HOUR_MS),
    };
    const res = computeWindowRunway(win, {
      nowMs: NOW,
      trajectory: {
        kind: "weekly",
        sampleCount: 4,
        burnRateFractionPerHour: 0.02,
        projectedRemainingAtReset: 0,
        projectedExhaustionMs: 25 * HOUR_MS,
        trajectoryState: "will_exhaust_early",
      },
    });
    expect(res.burnRateSource).toBe("trajectory");
    expect(res.burnRateFractionPerHour).toBe(0.02);
    expect(res.projectedHoursToExhaustion).toBe(25);
    expect(res.projectedRemainingAtReset).toBe(0);
    expect(res.paceStatus).toBe("burning_fast");
  });

  it("applies 0.5 idle decay on window_elapsed when recentTurns === 0 and usageWindowHours >= 24 && elapsedHours > 24", () => {
    // 45% burned over 48h elapsed (120h left): raw rate 0.45/48 = 0.009375/h -> 58.67h runway (< 102h) = burning_fast
    // With 0.5 idle decay: rate = 0.0046875/h -> 117.33h runway (>= 102h) = on_pace!
    const win: QuotaWindow = {
      kind: "weekly",
      remainingFraction: 0.55,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: iso(120 * HOUR_MS),
    };
    const activeRes = computeWindowRunway(win, {
      nowMs: NOW,
      recentTurns: 12,
      usageWindowHours: 24,
    });
    expect(activeRes.burnRateSource).toBe("window_elapsed");
    expect(activeRes.burnRateFractionPerHour).toBeCloseTo(0.45 / 48, 5);
    expect(activeRes.paceStatus).toBe("burning_fast");

    const idleRes = computeWindowRunway(win, {
      nowMs: NOW,
      recentTurns: 0,
      usageWindowHours: 24,
    });
    expect(idleRes.burnRateSource).toBe("window_elapsed");
    expect(idleRes.burnRateFractionPerHour).toBeCloseTo((0.45 / 48) * 0.5, 5);
    expect(idleRes.projectedHoursToExhaustion).toBeCloseTo(117.33, 1);
    expect(idleRes.paceStatus).toBe("on_pace");
  });

  it("classifies surplus_expiring and fresh idle on_pace accurately", () => {
    const expiringWin: QuotaWindow = {
      kind: "weekly",
      remainingFraction: 0.88,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: iso(24 * HOUR_MS),
    };
    const expRes = computeWindowRunway(expiringWin, { nowMs: NOW });
    expect(expRes.paceStatus).toBe("surplus_expiring");
    expect(expRes.projectedRemainingAtReset).toBeGreaterThan(0.8);
    expect(expRes.paceRatio).toBeGreaterThan(1.3);

    const freshWin: QuotaWindow = {
      kind: "weekly",
      remainingFraction: 1,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: iso(168 * HOUR_MS),
    };
    const freshRes = computeWindowRunway(freshWin, { nowMs: NOW });
    expect(freshRes.burnRateSource).toBe("idle");
    expect(freshRes.burnRateFractionPerHour).toBe(0);
    expect(freshRes.projectedHoursToExhaustion).toBeNull();
    expect(freshRes.paceStatus).toBe("on_pace");
  });
});

describe("v1.0.0 computePoolRunwayReport", () => {
  it("expands dual-pool Antigravity accounts, splits usageByModel per pool, and promotes urgent burst_5h over on_pace weekly", () => {
    const agy = makeAccount("antigravity-local", {
      label: "Antigravity Ultra",
      provider: "antigravity",
      planName: "ultra",
      planGroup: "antigravity:sub-111111111111",
      adapterKind: "agy_cli",
      quotaPools: {
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        "3p": { label: "Claude & GPT", modelPatterns: ["claude-*", "gpt-*"] },
      },
      models: ["gemini-4-neon-xhigh", "claude-opus-5-5-high"],
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.9,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(30 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.95,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(4 * HOUR_MS),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.6,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(100 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.12,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3.5 * HOUR_MS),
          },
        ],
      },
    });

    const trajectories: Record<string, AccountTrajectoryForecast> = {
      "antigravity-local": {
        accountId: "antigravity-local",
        capturedAt: iso(0),
        windows: {
          "3p:burst_5h": {
            kind: "burst_5h",
            poolId: "3p",
            sampleCount: 3,
            burnRateFractionPerHour: 0.2,
            projectedRemainingAtReset: 0,
            projectedExhaustionMs: 0.6 * HOUR_MS,
            trajectoryState: "will_exhaust_early",
          },
        },
      },
    };

    const telemetry: LocalTelemetrySnapshot = {
      capturedAt: iso(0),
      providers: [
        {
          provider: "antigravity",
          adapterKind: "agy_cli",
          accountId: "antigravity-local",
          label: "Antigravity Ultra",
          installed: true,
          authenticated: true,
          models: ["gemini-4-neon-xhigh", "claude-opus-5-5-high"],
          windows: agy.quota.windows,
          activeSessions: [],
          usage: [],
          advisories: [],
        },
        // Discovered authenticated provider not yet in pool accounts (with PII in label to test scrubbing)
        {
          provider: "google",
          adapterKind: "gemini_cli",
          accountId: "gemini-cli-local",
          label: "Gemini CLI alice@example.com",
          installed: true,
          authenticated: true,
          planTier: "ai-pro",
          models: ["gemini-2.5-pro"],
          windows: [
            {
              kind: "daily",
              remainingFraction: 0.92,
              windowDurationMs: DAY_MS,
              resetsAt: iso(8 * HOUR_MS),
            },
          ],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
      ],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [
        {
          provider: "antigravity",
          accountLabel: "Antigravity Ultra",
          model: "gemini-4-neon-xhigh",
          inputTokens: 100_000,
          outputTokens: 20_000,
          estimatedCostUsd: 1.2,
          turns: 10,
        },
        {
          provider: "antigravity",
          accountLabel: "Antigravity Ultra",
          model: "claude-opus-5-5-high",
          inputTokens: 200_000,
          outputTokens: 40_000,
          thinkingTokens: 10_000,
          estimatedCostUsd: 4.8,
          turns: 25,
        },
      ],
      totalEstimatedCostUsd: 6,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    };

    const report = computePoolRunwayReport({
      accounts: [agy],
      telemetry,
      trajectories,
      windowHours: 24,
      nowMs: NOW,
    });

    // 2 dual-pool entries + 1 discovered authenticated provider
    expect(report.entries).toHaveLength(3);

    const geminiEntry = report.entries.find(
      (e) => e.accountId === "antigravity-local" && e.poolId === "gemini",
    );
    const threePEntry = report.entries.find(
      (e) => e.accountId === "antigravity-local" && e.poolId === "3p",
    );
    const discoveredEntry = report.entries.find((e) => e.accountId === "gemini-cli-local");

    expect(geminiEntry).toBeDefined();
    expect(geminiEntry?.poolLabel).toBe("Gemini Models");
    expect(geminiEntry?.paceStatus).toBe("surplus_expiring");
    expect(geminiEntry?.recentUsage.turns).toBe(10);
    expect(geminiEntry?.recentUsage.totalTokens).toBe(120_000);
    expect(geminiEntry?.recentUsage.tokensPerHour).toBe(5_000);
    expect(geminiEntry?.recentUsage.usdPerHour).toBe(0.05);

    // 3p weekly is on_pace, while 3p burst_5h is burning_fast -> burst_5h promoted!
    expect(threePEntry).toBeDefined();
    expect(threePEntry?.poolLabel).toBe("Claude & GPT");
    expect(threePEntry?.primaryWindowKind).toBe("burst_5h");
    expect(threePEntry?.paceStatus).toBe("burning_fast");
    expect(threePEntry?.projectedHoursToExhaustion).toBe(0.6);
    expect(threePEntry?.recentUsage.turns).toBe(25);
    expect(threePEntry?.recentUsage.totalTokens).toBe(250_000);
    // Sibling pool gemini + discovered google are valid surplus_expiring shiftTargets!
    expect(threePEntry?.shiftTargets).toEqual(["gemini-cli-local", "antigravity-local:gemini"]);

    // Discovered provider label must scrub PII email
    expect(discoveredEntry).toBeDefined();
    expect(discoveredEntry?.label).not.toContain("alice@example.com");
    expect(discoveredEntry?.paceStatus).toBe("surplus_expiring");

    expect(report.summary.burningFastCount).toBe(1);
    expect(report.summary.surplusExpiringCount).toBe(2);
    expect(report.summary.exhaustedCount).toBe(0);
    expect(report.summary.onPaceCount).toBe(0);
    expect(report.summary.topAction).toContain("Antigravity Ultra (Claude & GPT)");
  });

  it("computes planGroup-respecting shiftTargets prioritizing surplus_expiring then highest remaining", () => {
    const org1Exhausted = makeAccount("claude-org1-a", {
      label: "Claude Org 1A",
      provider: "anthropic",
      planGroup: "anthropic:sub-111111111111",
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(20 * HOUR_MS),
          },
        ],
      },
    });
    const org1Sibling = makeAccount("claude-org1-b", {
      label: "Claude Org 1B (Same Plan)",
      provider: "anthropic",
      planGroup: "anthropic:sub-111111111111",
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.98,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(20 * HOUR_MS),
          },
        ],
      },
    });
    const org2Surplus = makeAccount("claude-org2", {
      label: "Claude Org 2",
      provider: "anthropic",
      planGroup: "anthropic:sub-222222222222",
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(24 * HOUR_MS),
          },
        ],
      },
    });
    const codexHigh = makeAccount("codex-high", {
      label: "Codex High",
      provider: "openai",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.95,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(160 * HOUR_MS),
          },
        ],
      },
    });
    const codexLow = makeAccount("codex-low", {
      label: "Codex Low",
      provider: "openai",
      adapterKind: "codex_cli",
      planGroup: "openai:sub-333333333333",
      models: ["gpt-5.3-codex"],
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(120 * HOUR_MS),
          },
        ],
      },
    });

    const report = computePoolRunwayReport({
      accounts: [org1Exhausted, org1Sibling, org2Surplus, codexHigh, codexLow],
      nowMs: NOW,
    });

    const exhaustedEntry = report.entries.find((e) => e.accountId === "claude-org1-a");
    expect(exhaustedEntry?.paceStatus).toBe("exhausted");
    // Same-org sibling MUST NOT be suggested; surplus_expiring org2 ranks #1, then highest remaining codex-high #2 (capped at 2)
    expect(exhaustedEntry?.shiftTargets).toEqual(["claude-org2", "codex-high"]);
    expect(exhaustedEntry?.shiftTargets).not.toContain("claude-org1-b");
    expect(report.summary.exhaustedCount).toBe(1);
    expect(report.summary.topAction).toContain("Claude Org 1A");
    expect(report.summary.topAction).toContain("Exhausted");
  });

  it("keeps actively throttled_weekly and throttled_burst accounts exhausted even when window resetsAt rolled over", () => {
    const throttledWeeklyStale = makeAccount("claude-throttled-weekly", {
      label: "Claude Weekly Throttled",
      provider: "anthropic",
      planGroup: "anthropic:sub-weekly-throttled",
      health: "throttled_weekly",
      cooldownUntil: iso(12 * HOUR_MS),
      quota: {
        capturedAt: iso(-2 * HOUR_MS),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.01,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(-30 * 60_000),
          },
        ],
      },
    });

    const throttledBurstStale = makeAccount("codex-throttled-burst", {
      label: "Codex Burst Throttled",
      provider: "openai",
      adapterKind: "codex_cli",
      planGroup: "openai:sub-burst-throttled",
      models: ["gpt-5.3-codex"],
      health: "throttled_burst",
      cooldownUntil: iso(2 * HOUR_MS),
      quota: {
        capturedAt: iso(-2 * HOUR_MS),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(-15 * 60_000),
          },
          {
            kind: "weekly",
            remainingFraction: 0.9,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(20 * HOUR_MS),
          },
        ],
      },
    });

    const healthyTarget = makeAccount("claude-healthy-backup", {
      label: "Claude Healthy Backup",
      provider: "anthropic",
      planGroup: "anthropic:sub-healthy-backup",
      health: "healthy",
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(24 * HOUR_MS),
          },
        ],
      },
    });

    const expiredCooldownAccount = makeAccount("codex-recovered", {
      label: "Codex Recovered",
      provider: "openai",
      adapterKind: "codex_cli",
      planGroup: "openai:sub-recovered",
      models: ["gpt-5.3-codex"],
      health: "throttled_weekly",
      cooldownUntil: iso(-10 * 60_000),
      quota: {
        capturedAt: iso(-2 * HOUR_MS),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.02,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(-10 * 60_000),
          },
        ],
      },
    });

    const report = computePoolRunwayReport({
      accounts: [throttledWeeklyStale, throttledBurstStale, healthyTarget, expiredCooldownAccount],
      nowMs: NOW,
    });

    const weeklyEntry = report.entries.find((e) => e.accountId === "claude-throttled-weekly");
    expect(weeklyEntry?.health).toBe("throttled_weekly");
    expect(weeklyEntry?.paceStatus).toBe("exhausted");
    expect(weeklyEntry?.projectedHoursToExhaustion).toBe(0);
    expect(weeklyEntry?.projectedRemainingAtReset).toBe(0);
    expect(weeklyEntry?.shiftTargets).toContain("claude-healthy-backup");

    const burstEntry = report.entries.find((e) => e.accountId === "codex-throttled-burst");
    expect(burstEntry?.health).toBe("throttled_burst");
    expect(burstEntry?.paceStatus).toBe("exhausted");
    expect(burstEntry?.projectedHoursToExhaustion).toBe(0);
    expect(burstEntry?.projectedRemainingAtReset).toBe(0);
    expect(burstEntry?.shiftTargets).toContain("claude-healthy-backup");

    // Once cooldownUntil has passed and the window rolled over, account recovers to healthy on_pace
    const recoveredEntry = report.entries.find((e) => e.accountId === "codex-recovered");
    expect(recoveredEntry?.health).toBe("healthy");
    expect(recoveredEntry?.paceStatus).toBe("on_pace");
    expect(recoveredEntry?.remainingFraction).toBe(1);

    expect(report.summary.exhaustedCount).toBe(2);
    expect(report.summary.surplusExpiringCount).toBe(1);
    expect(report.summary.onPaceCount).toBe(1);
  });

  it("excludes accounts with 0 models and discovered local providers with 0 installed models from shiftTargets", () => {
    const exhaustedClaude = makeAccount("claude-empty-check", {
      label: "Claude Exhausted",
      provider: "anthropic",
      planGroup: "anthropic:sub-empty-check",
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(18 * HOUR_MS),
          },
        ],
      },
    });
    const configuredEmpty = makeAccount("codex-zero-models", {
      label: "Codex Empty",
      provider: "openai",
      adapterKind: "codex_cli",
      models: [],
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.95,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(24 * HOUR_MS),
          },
        ],
      },
    });
    const staleLocalAccount = makeAccount("ollama-stale", {
      label: "Ollama Stale",
      provider: "local",
      billingKind: "local_free",
      adapterKind: "ollama",
      models: ["qwen2.5-coder:32b"],
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [],
      },
    });
    const readyBackup = makeAccount("codex-ready", {
      label: "Codex Ready",
      provider: "openai",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.7,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(120 * HOUR_MS),
          },
        ],
      },
    });

    const telemetryWithEmptyLocal: LocalTelemetrySnapshot = {
      capturedAt: iso(0),
      providers: [
        // Matches staleLocalAccount, reporting 0 installed models right now
        {
          provider: "local",
          adapterKind: "ollama",
          accountId: "ollama-stale",
          label: "Ollama Stale",
          installed: true,
          authenticated: true,
          models: [],
          windows: [],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
        // Discovered local provider not in pool with 0 installed models
        {
          provider: "local",
          adapterKind: "ollama",
          accountId: "ollama-local",
          label: "Ollama (Local)",
          installed: true,
          authenticated: true,
          models: [],
          windows: [],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
      ],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [],
      totalEstimatedCostUsd: 0,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    };

    const reportWithoutModels = computePoolRunwayReport({
      accounts: [exhaustedClaude, configuredEmpty, staleLocalAccount, readyBackup],
      telemetry: telemetryWithEmptyLocal,
      nowMs: NOW,
    });

    const exhaustedEntry = reportWithoutModels.entries.find(
      (e) => e.accountId === "claude-empty-check",
    );
    expect(exhaustedEntry?.shiftTargets).toEqual(["codex-ready"]);
    expect(exhaustedEntry?.shiftTargets).not.toContain("ollama-local");
    expect(exhaustedEntry?.shiftTargets).not.toContain("ollama-stale");
    expect(exhaustedEntry?.shiftTargets).not.toContain("codex-zero-models");
    expect(exhaustedEntry?.recommendedAction).not.toContain("Ollama (Local)");
    expect(exhaustedEntry?.recommendedAction).toContain("Codex Ready");

    const emptyLocalEntry = reportWithoutModels.entries.find((e) => e.accountId === "ollama-local");
    expect(emptyLocalEntry).toBeDefined();
    expect(emptyLocalEntry?.recommendedAction).toMatch(/no local models installed/i);

    // Once ollama-local has an installed model, it becomes eligible as a shiftTarget again
    const telemetryWithInstalledLocal: LocalTelemetrySnapshot = {
      ...telemetryWithEmptyLocal,
      providers: [
        {
          provider: "local",
          adapterKind: "ollama",
          accountId: "ollama-local",
          label: "Ollama (Local)",
          installed: true,
          authenticated: true,
          models: ["qwen2.5-coder:32b"],
          windows: [],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
      ],
    };

    const reportWithModels = computePoolRunwayReport({
      accounts: [exhaustedClaude, readyBackup],
      telemetry: telemetryWithInstalledLocal,
      nowMs: NOW,
    });
    const exhaustedWithOllama = reportWithModels.entries.find(
      (e) => e.accountId === "claude-empty-check",
    );
    expect(exhaustedWithOllama?.shiftTargets).toEqual(["codex-ready", "ollama-local"]);
  });
});

describe("v1.0.0 projectSafePoolRunwayReport and buildUsageReportPayload", () => {
  it("scrubs emails, UUIDs, secrets, and local home paths and normalizes planGroup", () => {
    const dirty: PoolRunwayReport = {
      capturedAt: iso(0),
      windowHours: 24,
      entries: [
        {
          accountId: "claude-code-primary",
          label: "Claude jane@acme.io /Users/alice/.claude sk-ant-secret1234567890abcdef",
          provider: "anthropic",
          planGroup: ".bad/plan",
          poolId: "3p",
          poolLabel: "Pool org_12345678 /home/bob/secrets",
          billingKind: "subscription",
          health: "healthy",
          primaryWindowKind: "weekly",
          remainingFraction: 0.9,
          hoursUntilReset: 24,
          projectedHoursToExhaustion: null,
          projectedRemainingAtReset: 0.9,
          burnRateFractionPerHour: 0,
          paceStatus: "surplus_expiring",
          recentUsage: {
            windowHours: 24,
            turns: 2,
            totalTokens: 1000,
            estimatedCostUsd: 0.05,
            tokensPerHour: 41.67,
            usdPerHour: 0.0021,
          },
          windows: [],
          recommendedAction:
            "Shift /Users/alice/work for jane@acme.io (550e8400-e29b-41d4-a716-446655440000)",
        },
        {
          accountId: "claude-code-secondary",
          label: "Claude Work",
          provider: "anthropic",
          planGroup: "  anthropic:sub-abcdef012345  ",
          billingKind: "subscription",
          health: "healthy",
          remainingFraction: 0.5,
          hoursUntilReset: 84,
          projectedHoursToExhaustion: null,
          projectedRemainingAtReset: 0.5,
          burnRateFractionPerHour: 0,
          paceStatus: "on_pace",
          recentUsage: {
            windowHours: 24,
            turns: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
            tokensPerHour: 0,
            usdPerHour: 0,
          },
          windows: [],
          recommendedAction: "On pace.",
        },
      ],
      summary: {
        surplusExpiringCount: 1,
        onPaceCount: 1,
        burningFastCount: 0,
        exhaustedCount: 0,
        topAction: "Check /Users/alice/.claude for jane@acme.io",
      },
    };

    const safe = projectSafePoolRunwayReport(dirty, "/Users/alice");
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain("jane@acme.io");
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain("/home/bob");
    expect(serialized).not.toContain("org_12345678");
    expect(serialized).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(serialized).not.toContain("sk-ant-secret1234567890abcdef");
    expect(safe.entries[0]?.planGroup).toBeUndefined();
    expect(safe.entries[1]?.planGroup).toBe("anthropic:sub-abcdef012345");
    expect(safe.summary.topAction).toContain("~/.claude");
  });

  it("builds 100% backwards-compatible /api/usage payload with scrubbed runway and optional providerFilter", () => {
    const safeTelemetry: LocalTelemetrySnapshot = {
      capturedAt: iso(0),
      providers: [
        {
          provider: "anthropic",
          adapterKind: "claude_cli",
          accountId: "claude-code-primary",
          label: "Claude Max",
          installed: true,
          authenticated: true,
          planTier: "max_20x",
          models: ["claude-opus-4-6"],
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.85,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(24 * HOUR_MS),
            },
          ],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
        {
          provider: "openai",
          adapterKind: "codex_cli",
          accountId: "codex-pro-1",
          label: "Codex Pro",
          installed: true,
          authenticated: true,
          planTier: "pro",
          models: ["gpt-5.3-codex"],
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.01,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(12 * HOUR_MS),
            },
          ],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
      ],
      activeSessions: [
        {
          provider: "anthropic",
          accountLabel: "Claude Max",
          sessionId: "sess-a",
          status: "active",
          updatedAt: iso(0),
          source: "claude",
        },
        {
          provider: "openai",
          accountLabel: "Codex Pro",
          sessionId: "sess-o",
          status: "active",
          updatedAt: iso(0),
          source: "codex",
        },
      ],
      stalledSessions: [
        {
          sessionId: "stalled-c",
          tool: "claude",
          lastActivityAt: iso(-HOUR_MS),
          stopReason: "rate_limit_burst",
          detail: "hit limit",
        },
      ],
      usageByModel: [
        {
          provider: "anthropic",
          accountLabel: "Claude Max",
          model: "claude-opus-4-6",
          inputTokens: 10_000,
          outputTokens: 2_000,
          thinkingTokens: 500,
          cacheReadTokens: 1_000,
          cacheCreationTokens: 500,
          estimatedCostUsd: 0.42,
          turns: 4,
        },
        {
          provider: "openai",
          accountLabel: "Codex Pro",
          model: "gpt-5.3-codex",
          inputTokens: 20_000,
          outputTokens: 5_000,
          estimatedCostUsd: 0.88,
          turns: 8,
        },
      ],
      totalEstimatedCostUsd: 1.3,
      ollamaModels: [],
      ollamaLoadedModels: [{ name: "qwen3-coder:32b" }],
      advisories: ["All good"],
    };

    const savings: SpilloverLedgerSummary = {
      capturedAt: iso(0),
      entryCount: 5,
      rescuedRequestCount: 3,
      totalTokens: 50_000,
      rescuedTokens: 30_000,
      estimatedAvoidedPaygUsd: 2.5,
      estimatedRescuedSpilloverUsd: 1.5,
      byAccount: [
        {
          accountId: "claude-code-primary",
          accountLabel: "Claude Max",
          provider: "anthropic",
          billingKind: "subscription",
          requests: 3,
          rescuedRequests: 2,
          totalTokens: 30_000,
          rescuedTokens: 20_000,
          estimatedAvoidedPaygUsd: 1.5,
          estimatedRescuedSpilloverUsd: 1.0,
        },
        {
          accountId: "codex-pro-1",
          accountLabel: "Codex Pro",
          provider: "openai",
          billingKind: "subscription",
          requests: 2,
          rescuedRequests: 1,
          totalTokens: 20_000,
          rescuedTokens: 10_000,
          estimatedAvoidedPaygUsd: 1.0,
          estimatedRescuedSpilloverUsd: 0.5,
        },
      ],
    };

    const runway = computePoolRunwayReport({
      accounts: [],
      telemetry: safeTelemetry,
      windowHours: 24,
      nowMs: NOW,
    });

    // Unfiltered matches /api/usage contract + runway
    const full = buildUsageReportPayload({
      safeTelemetry,
      savings,
      runway,
      windowHours: 24,
    });
    expect(full.capturedAt).toBe(safeTelemetry.capturedAt);
    expect(full.windowHours).toBe(24);
    expect(full.totals).toEqual({
      inputTokens: 30_000,
      outputTokens: 7_000,
      thinkingTokens: 500,
      cacheReadTokens: 1_000,
      cacheCreationTokens: 500,
      totalLocalTokens: 39_000,
      localEstimatedCostUsd: 1.3,
      ledgerEntryCount: 5,
      ledgerTotalTokens: 50_000,
      ledgerRescuedRequests: 3,
      ledgerRescuedTokens: 30_000,
      estimatedAvoidedPaygUsd: 2.5,
      estimatedRescuedSpilloverUsd: 1.5,
    });
    expect(full.byProvider).toHaveLength(2);
    expect(full.byModel).toHaveLength(2);
    expect(full.liveQuotas).toHaveLength(2);
    expect(full.activeSessions).toHaveLength(2);
    expect(full.stalledSessions).toHaveLength(1);
    expect(full.ollamaLoadedModels).toHaveLength(1);
    expect(full.advisories).toEqual(["All good"]);
    expect(full.runway.entries).toHaveLength(2);
    expect(full.runway.summary.exhaustedCount).toBe(1);
    expect(full.runway.summary.surplusExpiringCount).toBe(1);

    // Filtered by providerFilter = "anthropic"
    const onlyAnthropic = buildUsageReportPayload({
      safeTelemetry,
      savings,
      runway,
      windowHours: 24,
      providerFilter: "anthropic",
    });
    expect(onlyAnthropic.totals.inputTokens).toBe(10_000);
    expect(onlyAnthropic.totals.totalLocalTokens).toBe(14_000);
    expect(onlyAnthropic.totals.localEstimatedCostUsd).toBe(0.42);
    expect(onlyAnthropic.totals.ledgerEntryCount).toBe(3);
    expect(onlyAnthropic.totals.estimatedAvoidedPaygUsd).toBe(1.5);
    expect(onlyAnthropic.byProvider.map((p) => p.provider)).toEqual(["anthropic"]);
    expect(onlyAnthropic.byModel.map((m) => m.provider)).toEqual(["anthropic"]);
    expect(onlyAnthropic.liveQuotas.map((q) => q.provider)).toEqual(["anthropic"]);
    expect(onlyAnthropic.activeSessions.map((s) => s.provider)).toEqual(["anthropic"]);
    expect(onlyAnthropic.stalledSessions).toHaveLength(1);
    expect(onlyAnthropic.ollamaLoadedModels).toEqual([]);
    expect(onlyAnthropic.runway.entries.map((e) => e.provider)).toEqual(["anthropic"]);
    expect(onlyAnthropic.runway.summary.surplusExpiringCount).toBe(1);
    expect(onlyAnthropic.runway.summary.exhaustedCount).toBe(0);
    expect(onlyAnthropic.runway.summary.topAction).toContain("Claude Max");
  });
});
