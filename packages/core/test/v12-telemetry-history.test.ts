import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AccountRecord,
  DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  SPARKLINE_BARS,
  SUBSCRIPTION_COSTS_FILENAME,
  type SpilloverLedgerSummary,
  type TelemetryHistoryPoint,
  appendTelemetryHistoryPoint,
  buildTelemetryHistoryPoint,
  computeSubscriptionRoiAnalytics,
  downsampleSeries,
  formatHistoryReport,
  loadSubscriptionCostOverrides,
  readTelemetryHistoryPoints,
  renderUnicodeSparkline,
  resolveSubscriptionMonthlyCostUsd,
  resolveTelemetryHistoryPath,
} from "../src/index.js";

const BASE_NOW = Date.parse("2026-12-29T18:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const tempDirs: string[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v12-history-core-"));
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

function makePoint(
  overrides: Partial<TelemetryHistoryPoint> & { timestamp: string },
): TelemetryHistoryPoint {
  return {
    schemaVersion: 1,
    source: "auto_sync",
    pools: [],
    totalBurnUsd24h: 0,
    totalTurns24h: 0,
    totalTokens24h: 0,
    ledgerAvoidedPaygUsd: 0,
    ledgerRescuedSpilloverUsd: 0,
    activeSessions: 0,
    stalledSessions: 0,
    ...overrides,
  };
}

describe("v1.2.0 Pillar 2 — Core Telemetry History Ring Buffer & ROI Analytics", () => {
  it("appends atomically with 0600 permissions, enforces symlink refusal, compacts at maxPoints, and skips corrupt lines", async () => {
    const store = makeTempStore();
    const historyPath = resolveTelemetryHistoryPath(store);

    // 1. Append 150 points with maxPoints=10 (compactSlack default 128 => compacts after 138 lines)
    let compactedCount = 0;
    for (let i = 0; i < 150; i += 1) {
      const res = await appendTelemetryHistoryPoint(
        store,
        makePoint({
          timestamp: new Date(BASE_NOW - (150 - i) * 5 * MINUTE_MS).toISOString(),
          totalBurnUsd24h: i * 0.5,
          totalTurns24h: i,
          pools: [
            {
              key: "claude-1",
              accountId: "claude-1",
              label: "Claude Max #1",
              provider: "anthropic",
              planName: "claude-max-20x",
              billingKind: "subscription",
              remainingPercent: Math.max(0, 100 - (i % 100)),
              burnUsd24h: i * 0.5,
              turns24h: i,
            },
          ],
        }),
        { maxPoints: 10 },
      );
      expect(res.appended).toBe(true);
      if (res.compacted) compactedCount += 1;
    }
    expect(compactedCount).toBeGreaterThanOrEqual(1);

    // Verify 0600 permissions and no leaked temp files
    const stat = fs.lstatSync(historyPath);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    const stateFiles = fs.readdirSync(path.dirname(historyPath));
    expect(stateFiles.some((f) => f.includes(".tmp."))).toBe(false);

    // Total points bounded cleanly below maxPoints + compactSlack and latest point preserved
    const afterCompact = readTelemetryHistoryPoints(store);
    expect(afterCompact.totalStoredPoints).toBeLessThanOrEqual(25);
    expect(afterCompact.totalStoredPoints).toBeGreaterThanOrEqual(10);
    const newest = afterCompact.points[afterCompact.points.length - 1];
    expect(newest?.totalTurns24h).toBe(149);

    // 2. Corrupt lines tolerated gracefully without throwing
    fs.appendFileSync(historyPath, '{truncated-corrupt-json\nnull\n{"schemaVersion":99}\n', "utf8");
    const afterCorrupt = readTelemetryHistoryPoints(store);
    expect(afterCorrupt.points).toHaveLength(afterCompact.totalStoredPoints);

    // 3. Byte-cap compaction enforces maxFileBytes ceiling
    const bigStore = makeTempStore();
    let byteCompacted = false;
    for (let i = 0; i < 40; i += 1) {
      const res = await appendTelemetryHistoryPoint(
        bigStore,
        makePoint({
          timestamp: new Date(BASE_NOW - (40 - i) * MINUTE_MS).toISOString(),
          totalBurnUsd24h: i,
          pools: [
            {
              key: "claude-1",
              accountId: "claude-1",
              label: "Claude Max Primary Account For Byte Cap Testing",
              provider: "anthropic",
              planName: "claude-max-20x",
              billingKind: "subscription",
              remainingPercent: 70,
              burnUsd24h: i,
              turns24h: i,
            },
          ],
        }),
        { maxPoints: 100, compactSlack: 500, maxFileBytes: 4096 },
      );
      if (res.compacted) byteCompacted = true;
    }
    expect(byteCompacted).toBe(true);
    expect(fs.statSync(resolveTelemetryHistoryPath(bigStore)).size).toBeLessThanOrEqual(4096);

    // 4. Symlink refusal on both append and read
    const symStore = makeTempStore();
    const realTarget = path.join(symStore.homeDir, "decoy.txt");
    fs.writeFileSync(realTarget, "decoy\n", "utf8");
    fs.symlinkSync(realTarget, resolveTelemetryHistoryPath(symStore));
    await expect(
      appendTelemetryHistoryPoint(
        symStore,
        makePoint({ timestamp: new Date(BASE_NOW).toISOString() }),
      ),
    ).rejects.toThrow(/symlink/i);
    expect(() => readTelemetryHistoryPoints(symStore)).toThrow(/symlink/i);
  });

  it("builds zero-PII snapshots splitting dual-pool accounts and scrubbing secrets, emails, UUIDs, and raw paths", async () => {
    const store = makeTempStore();
    const homeDir = "/Users/alice";

    const accounts: AccountRecord[] = [
      {
        id: "agy-ultra",
        label:
          "AGY alice@example.com /Users/alice/secret-repo sk-ant-api03-1234567890abcdef1234567890",
        provider: "antigravity",
        planName: "google-ai-ultra",
        planGroup: "antigravity:sub-aabbcc112233",
        billingKind: "subscription",
        adapterKind: "agy_cli",
        configDir: "/Users/alice/.agy-profile",
        quotaPools: {
          gemini: { label: "Gemini Pool", modelPatterns: ["gemini-*"] },
          "3p": { label: "3P Claude/GPT", modelPatterns: ["claude-*", "gpt-*"] },
        },
        models: ["gemini-3.1-pro-high", "claude-opus-4-6"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: {
          capturedAt: new Date(BASE_NOW).toISOString(),
          source: "local_telemetry",
          windows: [
            {
              kind: "weekly",
              poolId: "gemini",
              remainingFraction: 0.82,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
            },
            {
              kind: "weekly",
              poolId: "3p",
              remainingFraction: 0.45,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: new Date(BASE_NOW + 2 * DAY_MS).toISOString(),
            },
          ],
        },
      },
    ];

    const telemetry: LocalTelemetrySnapshot = {
      capturedAt: new Date(BASE_NOW).toISOString(),
      providers: [],
      activeSessions: [
        {
          provider: "antigravity",
          accountLabel: "AGY",
          sessionId: "sess-secret-11111111-2222-3333-4444-555555555555",
          cwd: "/Users/alice/private-finances",
          status: "active",
          updatedAt: new Date(BASE_NOW).toISOString(),
          source: "agy",
        },
      ],
      stalledSessions: [
        {
          sessionId: "stalled-99999999-8888-7777-6666-555555555555",
          tool: "claude",
          cwd: "/Users/alice/private-finances",
          lastActivityAt: new Date(BASE_NOW - 10 * MINUTE_MS).toISOString(),
          stopReason: "rate_limit_burst",
          detail: "Hit burst limit in /Users/alice/private-finances",
        },
      ],
      usageByModel: [
        {
          provider: "antigravity",
          accountLabel: accounts[0]?.label ?? "",
          model: "gemini-3.1-pro-high",
          inputTokens: 100_000,
          outputTokens: 20_000,
          estimatedCostUsd: 4.5,
          turns: 12,
        },
        {
          provider: "antigravity",
          accountLabel: accounts[0]?.label ?? "",
          model: "claude-opus-4-6",
          inputTokens: 200_000,
          outputTokens: 40_000,
          estimatedCostUsd: 18.25,
          turns: 20,
        },
      ],
      totalEstimatedCostUsd: 22.75,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    };

    const savings: SpilloverLedgerSummary = {
      capturedAt: new Date(BASE_NOW).toISOString(),
      entryCount: 5,
      rescuedRequestCount: 3,
      totalTokens: 50_000,
      rescuedTokens: 30_000,
      estimatedAvoidedPaygUsd: 12.5,
      estimatedRescuedSpilloverUsd: 8.75,
      byAccount: [],
    };

    const point = buildTelemetryHistoryPoint({
      accounts,
      telemetry,
      savings,
      source: "auto_sync",
      nowMs: BASE_NOW,
      homeDir,
    });

    await appendTelemetryHistoryPoint(store, point);
    const rawOnDisk = fs.readFileSync(resolveTelemetryHistoryPath(store), "utf8");

    // Zero PII, secrets, sessionIds, or raw host paths anywhere in persisted JSONL!
    expect(rawOnDisk).not.toContain("alice@example.com");
    expect(rawOnDisk).not.toContain("sk-ant-api03");
    expect(rawOnDisk).not.toContain("/Users/alice");
    expect(rawOnDisk).not.toContain("secret-repo");
    expect(rawOnDisk).not.toContain("private-finances");
    expect(rawOnDisk).not.toContain("sess-secret");
    expect(rawOnDisk).not.toContain("stalled-99999999");

    // Dual pools cleanly split with separate remaining% and model-attributed burn
    expect(point.pools).toHaveLength(2);
    const geminiPool = point.pools.find((p) => p.poolId === "gemini");
    const tpPool = point.pools.find((p) => p.poolId === "3p");
    expect(geminiPool?.key).toBe("agy-ultra:gemini");
    expect(geminiPool?.remainingPercent).toBe(82);
    expect(geminiPool?.burnUsd24h).toBe(4.5);
    expect(geminiPool?.turns24h).toBe(12);
    expect(tpPool?.key).toBe("agy-ultra:3p");
    expect(tpPool?.remainingPercent).toBe(45);
    expect(tpPool?.burnUsd24h).toBe(18.25);
    expect(tpPool?.turns24h).toBe(20);
    expect(point.activeSessions).toBe(1);
    expect(point.stalledSessions).toBe(1);
    expect(point.ledgerAvoidedPaygUsd).toBe(12.5);
    expect(point.ledgerRescuedSpilloverUsd).toBe(8.75);
  });

  it("deduplicates fixed subscription costs across dual pools AND shared planGroups while keeping distinct subscriptions additive", () => {
    const point = makePoint({
      timestamp: new Date(BASE_NOW).toISOString(),
      totalBurnUsd24h: 85,
      totalTurns24h: 80,
      pools: [
        // Two profiles sharing ONE $200/mo Claude Max planGroup
        {
          key: "claude-max-1",
          accountId: "claude-max-1",
          label: "Claude Max #1 (Host)",
          provider: "anthropic",
          planName: "claude-max-20x",
          planGroup: "anthropic:sub-shared1",
          billingKind: "subscription",
          remainingPercent: 60,
          burnUsd24h: 25,
          turns24h: 25,
        },
        {
          key: "claude-max-1-alt",
          accountId: "claude-max-1-alt",
          label: "Claude Max #1 (Work Dir)",
          provider: "anthropic",
          planName: "claude-max-20x",
          planGroup: "anthropic:sub-shared1",
          billingKind: "subscription",
          remainingPercent: 60,
          burnUsd24h: 15,
          turns24h: 15,
        },
        // Second independent $200/mo Claude Max subscription
        {
          key: "claude-max-2",
          accountId: "claude-max-2",
          label: "Claude Max #2",
          provider: "anthropic",
          planName: "claude-max-20x",
          planGroup: "anthropic:sub-second2",
          billingKind: "subscription",
          remainingPercent: 80,
          burnUsd24h: 20,
          turns24h: 15,
        },
        // Dual-pool Antigravity Ultra ($250/mo) split into gemini + 3p
        {
          key: "agy-main:gemini",
          accountId: "agy-main",
          label: "AGY (Gemini)",
          provider: "antigravity",
          planName: "google-ai-ultra",
          poolId: "gemini",
          billingKind: "subscription",
          remainingPercent: 90,
          burnUsd24h: 10,
          turns24h: 10,
        },
        {
          key: "agy-main:3p",
          accountId: "agy-main",
          label: "AGY (3P)",
          provider: "antigravity",
          planName: "google-ai-ultra",
          poolId: "3p",
          billingKind: "subscription",
          remainingPercent: 50,
          burnUsd24h: 15,
          turns24h: 15,
        },
        // Local free Ollama + PAYG API fallback
        {
          key: "ollama-local",
          accountId: "ollama-local",
          label: "Ollama Local",
          provider: "local",
          billingKind: "local_free",
          remainingPercent: null,
          burnUsd24h: 0,
          turns24h: 5,
        },
        {
          key: "anthropic-payg",
          accountId: "anthropic-payg",
          label: "Anthropic PAYG",
          provider: "anthropic",
          billingKind: "api_payg",
          remainingPercent: null,
          burnUsd24h: 12,
          turns24h: 10,
        },
      ],
    });

    const report = computeSubscriptionRoiAnalytics([point], { days: 7, nowMs: BASE_NOW });

    // Total monthly subscription cost MUST be $200 (shared #1) + $200 (#2) + $250 (agy) = $650 (NOT $1,100!)
    expect(report.roi.monthlySubscriptionCostUsd).toBe(650);

    const c1 = report.byAccount.find((a) => a.key === "claude-max-1");
    const c1Alt = report.byAccount.find((a) => a.key === "claude-max-1-alt");
    const c2 = report.byAccount.find((a) => a.key === "claude-max-2");
    const agyPools = report.byAccount.filter((a) => a.accountId === "agy-main");
    const ollama = report.byAccount.find((a) => a.key === "ollama-local");
    const payg = report.byAccount.find((a) => a.key === "anthropic-payg");

    expect(c1?.monthlySubscriptionCostUsd).toBe(200);
    expect(c1?.costSource).toBe("inferred");
    expect(c1Alt?.monthlySubscriptionCostUsd).toBe(0);
    expect(c1Alt?.costSource).toBe("shared_plan_group");
    expect(c1Alt?.roiMultiple).toBeNull();
    expect(c2?.monthlySubscriptionCostUsd).toBe(200);

    expect(agyPools).toHaveLength(2);
    expect(agyPools.filter((p) => p.monthlySubscriptionCostUsd === 250)).toHaveLength(1);
    expect(agyPools.filter((p) => p.costSource === "shared_plan_group")).toHaveLength(1);
    expect(agyPools.reduce((sum, p) => sum + p.monthlySubscriptionCostUsd, 0)).toBe(250);

    expect(ollama?.costSource).toBe("local_free");
    expect(ollama?.monthlySubscriptionCostUsd).toBe(0);
    expect(payg?.costSource).toBe("api_payg");
    expect(payg?.monthlySubscriptionCostUsd).toBe(0);
    expect(payg?.netValueSavedUsd).toBe(0);
  });

  it("deduplicates rolling 24h burn per UTC day (288 samples in 1 day != 288x burn) and applies subscription-costs.json overrides safely", () => {
    const store = makeTempStore();
    fs.writeFileSync(
      path.join(store.homeDir, SUBSCRIPTION_COSTS_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        byAccountId: { "claude-custom": 150, __proto__: 9999 },
        byPlanGroup: { "openai:sub-team": 60 },
        byProvider: { google: 30 },
      }),
      "utf8",
    );

    const overrides = loadSubscriptionCostOverrides(store);
    expect(
      resolveSubscriptionMonthlyCostUsd(
        { accountId: "claude-custom", provider: "anthropic", billingKind: "subscription" },
        overrides,
      ),
    ).toEqual({ monthlyUsd: 150, costSource: "configured" });
    expect(
      resolveSubscriptionMonthlyCostUsd(
        {
          accountId: "codex-a",
          provider: "openai",
          planGroup: "openai:sub-team",
          billingKind: "subscription",
        },
        overrides,
      ),
    ).toEqual({ monthlyUsd: 60, costSource: "configured" });
    expect(
      resolveSubscriptionMonthlyCostUsd(
        { accountId: "gemini-1", provider: "google", billingKind: "subscription" },
        overrides,
      ),
    ).toEqual({ monthlyUsd: 30, costSource: "configured" });
    expect(DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.claude_max_20x).toBe(200);

    // 288 5-min samples all within ONE UTC calendar day (2026-12-29), each reporting burnUsd24h = $25
    const dayStart = Date.parse("2026-12-29T00:00:00.000Z");
    const sameDayPoints: TelemetryHistoryPoint[] = [];
    for (let i = 0; i < 288; i += 1) {
      sameDayPoints.push(
        makePoint({
          timestamp: new Date(dayStart + i * 5 * MINUTE_MS).toISOString(),
          totalBurnUsd24h: 25,
          totalTurns24h: 40,
          pools: [
            {
              key: "claude-custom",
              accountId: "claude-custom",
              label: "Claude Custom",
              provider: "anthropic",
              billingKind: "subscription",
              remainingPercent: 75,
              burnUsd24h: 25,
              turns24h: 40,
            },
          ],
        }),
      );
    }

    const oneDayReport = computeSubscriptionRoiAnalytics(sameDayPoints, {
      days: 7,
      nowMs: dayStart + 24 * HOUR_MS,
      costOverrides: overrides,
    });

    // Must be $25 (1 UTC day peak), NEVER 288 * $25 = $7,200!
    expect(oneDayReport.sampleCount).toBe(288);
    expect(oneDayReport.roi.estimatedApiValueUsd).toBe(25);
    expect(oneDayReport.roi.monthlySubscriptionCostUsd).toBe(150);
    // Prorated 1 day of $150/mo = $5.00 => ROI = 25 / 5 = 5.0x!
    expect(oneDayReport.roi.proratedSubscriptionCostUsd).toBe(5);
    expect(oneDayReport.roi.roiMultiple).toBe(5);
    expect(oneDayReport.roi.netValueSavedUsd).toBe(20);
    expect(oneDayReport.roi.projectedMonthlyApiValueUsd).toBe(750);

    // Multi-day test: 3 distinct UTC days ($20, $30, $25) => $75 total over 3 days
    const multiDayPoints: TelemetryHistoryPoint[] = [
      makePoint({
        timestamp: "2026-12-27T12:00:00.000Z",
        totalBurnUsd24h: 20,
        pools: [
          {
            key: "claude-custom",
            accountId: "claude-custom",
            label: "Claude Custom",
            provider: "anthropic",
            billingKind: "subscription",
            remainingPercent: 80,
            burnUsd24h: 20,
            turns24h: 20,
          },
        ],
      }),
      makePoint({
        timestamp: "2026-12-28T12:00:00.000Z",
        totalBurnUsd24h: 30,
        pools: [
          {
            key: "claude-custom",
            accountId: "claude-custom",
            label: "Claude Custom",
            provider: "anthropic",
            billingKind: "subscription",
            remainingPercent: 55,
            burnUsd24h: 30,
            turns24h: 30,
          },
        ],
      }),
      makePoint({
        timestamp: "2026-12-29T12:00:00.000Z",
        totalBurnUsd24h: 25,
        pools: [
          {
            key: "claude-custom",
            accountId: "claude-custom",
            label: "Claude Custom",
            provider: "anthropic",
            billingKind: "subscription",
            remainingPercent: 40,
            burnUsd24h: 25,
            turns24h: 25,
          },
        ],
      }),
    ];
    const threeDayReport = computeSubscriptionRoiAnalytics(multiDayPoints, {
      days: 7,
      nowMs: Date.parse("2026-12-29T18:00:00.000Z"),
      costOverrides: overrides,
    });
    expect(threeDayReport.roi.estimatedApiValueUsd).toBe(75);
    expect(threeDayReport.roi.proratedSubscriptionCostUsd).toBe(15); // 3/30 * $150
    expect(threeDayReport.roi.roiMultiple).toBe(5);
    expect(threeDayReport.roi.avgWeeklyUtilizationPercent).toBe(60); // 100 - min(40) = 60%
  });

  it("detects quota resets, computes realized & projected reset waste, identifies peak UTC burn hours, downsamples series, and formats sparkline report", () => {
    const reset1 = "2026-12-28T14:00:00.000Z";
    const reset2 = "2027-01-04T14:00:00.000Z"; // +7d weekly cycle

    const points: TelemetryHistoryPoint[] = [
      // Pre-reset draining down to 40% unused before weekly reset
      makePoint({
        timestamp: "2026-12-28T12:00:00.000Z",
        totalBurnUsd24h: 10,
        totalTurns24h: 10,
        ledgerAvoidedPaygUsd: 10,
        ledgerRescuedSpilloverUsd: 4,
        pools: [
          {
            key: "claude-1",
            accountId: "claude-1",
            label: "Claude Max #1",
            provider: "anthropic",
            planName: "claude-max-20x",
            billingKind: "subscription",
            remainingPercent: 50,
            weeklyRemainingPercent: 50,
            resetsAt: reset1,
            burnUsd24h: 10,
            turns24h: 10,
          },
        ],
      }),
      makePoint({
        timestamp: "2026-12-28T13:00:00.000Z",
        totalBurnUsd24h: 12,
        totalTurns24h: 14,
        ledgerAvoidedPaygUsd: 12,
        ledgerRescuedSpilloverUsd: 5,
        pools: [
          {
            key: "claude-1",
            accountId: "claude-1",
            label: "Claude Max #1",
            provider: "anthropic",
            planName: "claude-max-20x",
            billingKind: "subscription",
            remainingPercent: 40,
            weeklyRemainingPercent: 40,
            resetsAt: reset1,
            burnUsd24h: 12,
            turns24h: 14,
          },
        ],
      }),
      // Weekly reset occurred! remainingPercent jumped 40% -> 100% and resetsAt advanced +7d
      makePoint({
        timestamp: "2026-12-28T15:00:00.000Z",
        totalBurnUsd24h: 36, // +$24 in 2h = $12/hr at hour 15Z (PEAK!)
        totalTurns24h: 44,
        ledgerAvoidedPaygUsd: 36,
        ledgerRescuedSpilloverUsd: 14,
        pools: [
          {
            key: "claude-1",
            accountId: "claude-1",
            label: "Claude Max #1",
            provider: "anthropic",
            planName: "claude-max-20x",
            billingKind: "subscription",
            remainingPercent: 100,
            weeklyRemainingPercent: 100,
            resetsAt: reset2,
            burnUsd24h: 36,
            turns24h: 44,
          },
        ],
      }),
      // Subsequent light burn on new weekly cycle (leaving high projected unused waste at next reset)
      makePoint({
        timestamp: "2026-12-28T16:00:00.000Z",
        totalBurnUsd24h: 38, // +$2 in 1h at hour 16Z
        totalTurns24h: 48,
        ledgerAvoidedPaygUsd: 38,
        ledgerRescuedSpilloverUsd: 15,
        pools: [
          {
            key: "claude-1",
            accountId: "claude-1",
            label: "Claude Max #1",
            provider: "anthropic",
            planName: "claude-max-20x",
            billingKind: "subscription",
            remainingPercent: 99.5,
            weeklyRemainingPercent: 99.5,
            resetsAt: reset2,
            burnUsd24h: 38,
            turns24h: 48,
          },
        ],
      }),
    ];

    const report = computeSubscriptionRoiAnalytics(points, {
      days: 7,
      nowMs: Date.parse("2026-12-28T17:00:00.000Z"),
    });

    expect(report.resetWaste.detectedResets).toBe(1);
    expect(report.resetWaste.avgPreResetRemainingPercent).toBe(40);
    // Realized waste: $200/mo * (7/30) * 40% = $18.67
    expect(report.resetWaste.realizedWasteUsd).toBeCloseTo(18.67, 1);
    expect(report.resetWaste.projectedWasteUsd).toBeGreaterThan(0);
    expect(report.resetWaste.totalEstimatedWasteUsd).toBeCloseTo(
      report.resetWaste.realizedWasteUsd + report.resetWaste.projectedWasteUsd,
      2,
    );
    expect(report.roi.ledgerAvoidedPaygUsdDelta).toBe(28);
    expect(report.roi.ledgerRescuedSpilloverUsdDelta).toBe(11);

    // Peak UTC burn hours: 15:00Z must be #1 ($12/hr)
    expect(report.hourlyBurnProfile).toHaveLength(24);
    expect(report.peakBurnHours.length).toBeGreaterThanOrEqual(2);
    expect(report.peakBurnHours[0]?.hourUtc).toBe(15);
    expect(report.peakBurnHours[0]?.labelUtc).toBe("15:00Z");
    expect(report.hourlyBurnProfile[15]?.isPeak).toBe(true);

    // Downsampling preserves first, last, min, and max
    const synthetic = Array.from({ length: 200 }, (_, i) => ({
      idx: i,
      val: i === 77 ? 1 : i === 133 ? 99 : 50,
    }));
    const down = downsampleSeries(synthetic, 24, (x) => x.val);
    expect(down.length).toBeLessThanOrEqual(24);
    expect(down[0]?.idx).toBe(0);
    expect(down[down.length - 1]?.idx).toBe(199);
    expect(down.some((x) => x.idx === 77 && x.val === 1)).toBe(true);
    expect(down.some((x) => x.idx === 133 && x.val === 99)).toBe(true);

    // Unicode sparkline & terminal formatter
    const spark = renderUnicodeSparkline([0, 25, 50, 75, 100], { min: 0, max: 100, width: 5 });
    expect(spark).toHaveLength(5);
    for (const ch of spark) {
      expect(SPARKLINE_BARS.includes(ch)).toBe(true);
    }

    const formatted = formatHistoryReport(report);
    expect(formatted).toContain("Headrace Telemetry History & Subscription ROI");
    expect(formatted).toContain("Claude Max #1");
    expect(formatted).toContain("15:00Z");
    expect(formatted).toContain("24h UTC Burn Profile");
    expect([...SPARKLINE_BARS].some((ch) => formatted.includes(ch))).toBe(true);

    // Empty report formatter returns friendly guidance
    const empty = computeSubscriptionRoiAnalytics([], { days: 7, nowMs: BASE_NOW });
    expect(formatHistoryReport(empty)).toContain("No telemetry history recorded yet");
  });

  it("keeps cross-provider accounts with the same planGroup cost-additive while deduplicating same-provider siblings", () => {
    const point = makePoint({
      timestamp: new Date(BASE_NOW).toISOString(),
      totalBurnUsd24h: 70,
      totalTurns24h: 60,
      pools: [
        {
          key: "claude-work-1",
          accountId: "claude-work-1",
          label: "Claude Max Work Primary",
          provider: "anthropic",
          planName: "claude-max-20x",
          planGroup: "work",
          billingKind: "subscription",
          remainingPercent: 70,
          burnUsd24h: 30,
          turns24h: 25,
        },
        {
          key: "claude-work-1-sibling",
          accountId: "claude-work-1-sibling",
          label: "Claude Max Work Sibling",
          provider: "anthropic",
          planName: "claude-max-20x",
          planGroup: "work",
          billingKind: "subscription",
          remainingPercent: 70,
          burnUsd24h: 10,
          turns24h: 10,
        },
        {
          key: "codex-work-1",
          accountId: "codex-work-1",
          label: "ChatGPT Pro Work",
          provider: "openai",
          planName: "chatgpt-pro",
          planGroup: "work",
          billingKind: "subscription",
          remainingPercent: 60,
          burnUsd24h: 30,
          turns24h: 25,
        },
      ],
    });

    const report = computeSubscriptionRoiAnalytics([point], { days: 7, nowMs: BASE_NOW });

    // Anthropic ($200) + OpenAI ($200) both tagged planGroup:"work" MUST be $400 total (not $200!),
    // while same-provider sibling claude-work-1-sibling stays deduplicated at $0.
    expect(report.roi.monthlySubscriptionCostUsd).toBe(400);

    const claudePrimary = report.byAccount.find((a) => a.key === "claude-work-1");
    const claudeSibling = report.byAccount.find((a) => a.key === "claude-work-1-sibling");
    const openaiWork = report.byAccount.find((a) => a.key === "codex-work-1");

    expect(claudePrimary?.monthlySubscriptionCostUsd).toBe(200);
    expect(claudePrimary?.costSource).toBe("inferred");
    expect(claudeSibling?.monthlySubscriptionCostUsd).toBe(0);
    expect(claudeSibling?.costSource).toBe("shared_plan_group");
    expect(openaiWork?.monthlySubscriptionCostUsd).toBe(200);
    expect(openaiWork?.costSource).toBe("inferred");
  });

  it("matches hyphenated account IDs and provider account IDs accurately in multi-account buildTelemetryHistoryPoint", () => {
    const accounts: AccountRecord[] = [
      {
        id: "claude-max-1",
        label: "Primary Anthropic Subscription",
        provider: "anthropic",
        planName: "claude-max-20x",
        billingKind: "subscription",
        adapterKind: "claude_cli",
        configDir: "/tmp/claude-1",
        models: ["claude-opus-4-6"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: {
          capturedAt: new Date(BASE_NOW).toISOString(),
          source: "local_telemetry",
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.75,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
            },
          ],
        },
      },
      {
        id: "claude-max-2",
        label: "Secondary Anthropic Subscription",
        provider: "anthropic",
        planName: "claude-max-20x",
        billingKind: "subscription",
        adapterKind: "claude_cli",
        configDir: "/tmp/claude-2",
        models: ["claude-sonnet-4-6"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.98,
        quota: {
          capturedAt: new Date(BASE_NOW).toISOString(),
          source: "local_telemetry",
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.5,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: new Date(BASE_NOW + 4 * DAY_MS).toISOString(),
            },
          ],
        },
      },
    ];

    const telemetry: LocalTelemetrySnapshot = {
      capturedAt: new Date(BASE_NOW).toISOString(),
      providers: [
        {
          provider: "anthropic",
          accountId: "claude-cli-secondary-host",
          label: "Detected Secondary Profile",
          adapterKind: "claude_cli",
          configDir: "/tmp/claude-2",
          authenticated: true,
          models: ["claude-sonnet-4-6"],
          windows: [],
        },
      ],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [
        {
          provider: "anthropic",
          accountLabel: "claude-max-1",
          model: "claude-opus-4-6",
          inputTokens: 50_000,
          outputTokens: 10_000,
          estimatedCostUsd: 11.25,
          turns: 9,
        },
        {
          provider: "anthropic",
          accountLabel: "claude-cli-secondary-host",
          model: "claude-sonnet-4-6",
          inputTokens: 30_000,
          outputTokens: 5_000,
          estimatedCostUsd: 4.75,
          turns: 6,
        },
      ],
      totalEstimatedCostUsd: 16,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    };

    const point = buildTelemetryHistoryPoint({
      accounts,
      telemetry,
      source: "manual_sync",
      nowMs: BASE_NOW,
    });

    const pool1 = point.pools.find((p) => p.accountId === "claude-max-1");
    const pool2 = point.pools.find((p) => p.accountId === "claude-max-2");

    expect(pool1?.burnUsd24h).toBe(11.25);
    expect(pool1?.turns24h).toBe(9);
    expect(pool1?.tokens24h).toBe(60_000);

    expect(pool2?.burnUsd24h).toBe(4.75);
    expect(pool2?.turns24h).toBe(6);
    expect(pool2?.tokens24h).toBe(35_000);
  });

  it("serializes concurrent multi-writer appendTelemetryHistoryPoint calls across compactions without corrupting JSONL", async () => {
    const store = makeTempStore();
    const historyPath = resolveTelemetryHistoryPath(store);
    const totalWriters = 28;
    const maxPoints = 10;
    const compactSlack = 4;

    const results = await Promise.all(
      Array.from({ length: totalWriters }, (_, idx) =>
        appendTelemetryHistoryPoint(
          store,
          makePoint({
            timestamp: new Date(BASE_NOW - (totalWriters - idx) * MINUTE_MS).toISOString(),
            totalBurnUsd24h: idx + 1,
            totalTurns24h: idx + 1,
            pools: [
              {
                key: "claude-1",
                accountId: "claude-1",
                label: "Claude Max #1",
                provider: "anthropic",
                planName: "claude-max-20x",
                billingKind: "subscription",
                remainingPercent: 100 - idx,
                burnUsd24h: idx + 1,
                turns24h: idx + 1,
              },
            ],
          }),
          { maxPoints, compactSlack },
        ),
      ),
    );

    expect(results.every((r) => r.appended)).toBe(true);
    expect(results.some((r) => r.compacted)).toBe(true);

    // Every line on disk must parse cleanly as valid JSONL with 0600 mode and no leaked temp files.
    const stat = fs.lstatSync(historyPath);
    expect(stat.mode & 0o777).toBe(0o600);
    const stateFiles = fs.readdirSync(path.dirname(historyPath));
    expect(stateFiles.some((f) => f.includes(".tmp."))).toBe(false);

    const rawLines = fs
      .readFileSync(historyPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    for (const line of rawLines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }

    const readBack = readTelemetryHistoryPoints(store);
    expect(readBack.totalStoredPoints).toBe(rawLines.length);
    expect(readBack.totalStoredPoints).toBeGreaterThanOrEqual(maxPoints);
    expect(readBack.totalStoredPoints).toBeLessThanOrEqual(maxPoints + compactSlack);

    // Newest chronological point must be preserved after concurrent compactions.
    const newest = readBack.points[readBack.points.length - 1];
    expect(newest?.timestamp).toBe(new Date(BASE_NOW - MINUTE_MS).toISOString());
    expect(newest?.totalTurns24h).toBe(totalWriters);
  });

  it("infers $200/mo for Codex promax / pro_max / pro-max / chatgpt_pro / chatgpt_promax while keeping plus / chatgpt_plus at $20/mo", () => {
    expect(DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.chatgpt_promax).toBe(200);
    expect(DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.chatgpt_pro).toBe(200);
    expect(DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.chatgpt_plus).toBe(20);

    for (const proPlan of [
      "promax",
      "pro_max",
      "pro-max",
      "pro max",
      "chatgpt_pro",
      "chatgpt-pro",
      "chatgpt_promax",
      "chatgpt-promax",
      "codex_promax",
      "pro",
      "PROMAX",
    ]) {
      expect(
        resolveSubscriptionMonthlyCostUsd({
          accountId: "codex-host",
          provider: "openai",
          planName: proPlan,
          billingKind: "subscription",
        }),
      ).toEqual({ monthlyUsd: 200, costSource: "inferred" });
    }

    for (const plusPlan of [
      "plus",
      "chatgpt_plus",
      "chatgpt-plus",
      "local-subscription",
      "production",
    ]) {
      expect(
        resolveSubscriptionMonthlyCostUsd({
          accountId: "codex-host",
          provider: "openai",
          planName: plusPlan,
          billingKind: "subscription",
        }),
      ).toEqual({ monthlyUsd: 20, costSource: "inferred" });
    }

    const codexPoint = makePoint({
      timestamp: new Date(BASE_NOW).toISOString(),
      totalBurnUsd24h: 40,
      totalTurns24h: 30,
      pools: [
        {
          key: "codex-host",
          accountId: "codex-host",
          label: "Codex (Host)",
          provider: "openai",
          planName: "promax",
          billingKind: "subscription",
          remainingPercent: 80,
          burnUsd24h: 40,
          turns24h: 30,
        },
      ],
    });
    const report = computeSubscriptionRoiAnalytics([codexPoint], { days: 7, nowMs: BASE_NOW });
    expect(report.roi.monthlySubscriptionCostUsd).toBe(200);
    expect(report.byAccount[0]?.monthlySubscriptionCostUsd).toBe(200);
    expect(report.byAccount[0]?.costSource).toBe("inferred");
  });

  it("attributes per-profile Claude usage strictly by accountLabel and falls back unlabeled rows to claude-code-primary instead of alphabetically-first secondary profile", () => {
    const makeClaudeAcc = (
      id: string,
      label: string,
      configDir: string,
      useHostHome: boolean,
      health: AccountRecord["health"] = "healthy",
    ): AccountRecord => ({
      id,
      label,
      provider: "anthropic",
      planName: "max_20x",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir,
      useHostHome,
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health,
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(BASE_NOW).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
          },
        ],
      },
    });

    // Intentionally list secondary profiles BEFORE primary (alphabetical order) to verify no order bias!
    const accounts: AccountRecord[] = [
      makeClaudeAcc(
        "claude-code-account1",
        "Claude Code (Account 1)",
        "/tmp/home/.claude-account1",
        false,
      ),
      makeClaudeAcc(
        "claude-code-account2",
        "Claude Code (Account 2)",
        "/tmp/home/.claude-account2",
        false,
      ),
      makeClaudeAcc("claude-code-primary", "Claude Code (Default)", "/tmp/home/.claude", true),
    ];

    // 1. Exact per-profile labels attribute strictly to each owning profile.
    const labeledPoint = buildTelemetryHistoryPoint({
      accounts,
      telemetry: {
        capturedAt: new Date(BASE_NOW).toISOString(),
        providers: [],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Default)",
            model: "claude-opus-4-6",
            inputTokens: 1_000_000,
            outputTokens: 200_000,
            estimatedCostUsd: 594.16,
            turns: 140,
          },
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Account 2)",
            model: "claude-sonnet-4-6",
            inputTokens: 50_000,
            outputTokens: 10_000,
            estimatedCostUsd: 12.5,
            turns: 15,
          },
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Account 1)",
            model: "claude-sonnet-4-6",
            inputTokens: 20_000,
            outputTokens: 5_000,
            estimatedCostUsd: 4.25,
            turns: 6,
          },
        ],
        totalEstimatedCostUsd: 610.91,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      },
      source: "cli_sync",
      nowMs: BASE_NOW,
    });

    expect(labeledPoint.pools.find((p) => p.accountId === "claude-code-primary")?.burnUsd24h).toBe(
      594.16,
    );
    expect(labeledPoint.pools.find((p) => p.accountId === "claude-code-account2")?.burnUsd24h).toBe(
      12.5,
    );
    expect(labeledPoint.pools.find((p) => p.accountId === "claude-code-account1")?.burnUsd24h).toBe(
      4.25,
    );

    // 2. Unlabeled / generic provider-level rows fall back to `claude-code-primary`, NOT `claude-code-account1`/`account2`.
    const unlabeledPoint = buildTelemetryHistoryPoint({
      accounts,
      telemetry: {
        capturedAt: new Date(BASE_NOW).toISOString(),
        providers: [],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [
          {
            provider: "anthropic",
            accountLabel: "",
            model: "claude-opus-4-6",
            inputTokens: 500_000,
            outputTokens: 100_000,
            estimatedCostUsd: 300,
            turns: 80,
          },
          {
            provider: "anthropic",
            accountLabel: "Claude Code",
            model: "claude-sonnet-4-6",
            inputTokens: 200_000,
            outputTokens: 40_000,
            estimatedCostUsd: 50,
            turns: 20,
          },
        ],
        totalEstimatedCostUsd: 350,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      },
      source: "cli_sync",
      nowMs: BASE_NOW,
    });

    expect(
      unlabeledPoint.pools.find((p) => p.accountId === "claude-code-primary")?.burnUsd24h,
    ).toBe(350);
    expect(
      unlabeledPoint.pools.find((p) => p.accountId === "claude-code-account2")?.burnUsd24h,
    ).toBe(0);
    expect(
      unlabeledPoint.pools.find((p) => p.accountId === "claude-code-account1")?.burnUsd24h,
    ).toBe(0);

    // 3. Explicit label for an unconfigured 3rd profile does NOT falsely attribute to primary or account2.
    const twoAccounts = accounts.filter((a) => a.id !== "claude-code-account1");
    const foreignLabelPoint = buildTelemetryHistoryPoint({
      accounts: twoAccounts,
      telemetry: {
        capturedAt: new Date(BASE_NOW).toISOString(),
        providers: [],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Account 1)",
            model: "claude-opus-4-6",
            inputTokens: 50_000,
            outputTokens: 10_000,
            estimatedCostUsd: 25,
            turns: 10,
          },
        ],
        totalEstimatedCostUsd: 25,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      },
      source: "cli_sync",
      nowMs: BASE_NOW,
    });
    expect(
      foreignLabelPoint.pools.find((p) => p.accountId === "claude-code-primary")?.burnUsd24h,
    ).toBe(0);
    expect(
      foreignLabelPoint.pools.find((p) => p.accountId === "claude-code-account2")?.burnUsd24h,
    ).toBe(0);
    expect(foreignLabelPoint.totalBurnUsd24h).toBe(25);
  });

  it("charges dual-pool subscription cost to the highest-value pool with combined subscription ROI while keeping totals 100% deduplicated", () => {
    // Mirrors live dogfood: Antigravity `3p` ($3.04) sorted alphabetically before `gemini` ($1673.08).
    const dualPoolPoint = makePoint({
      timestamp: new Date(BASE_NOW).toISOString(),
      totalBurnUsd24h: 1676.12,
      totalTurns24h: 220,
      pools: [
        {
          key: "antigravity-host:3p",
          accountId: "antigravity-host",
          label: "Antigravity (Host) (Claude and GPT models)",
          provider: "antigravity",
          planName: "local-subscription",
          poolId: "3p",
          billingKind: "subscription",
          remainingPercent: 95,
          burnUsd24h: 3.04,
          turns24h: 5,
        },
        {
          key: "antigravity-host:gemini",
          accountId: "antigravity-host",
          label: "Antigravity (Host) (Gemini Models)",
          provider: "antigravity",
          planName: "local-subscription",
          poolId: "gemini",
          billingKind: "subscription",
          remainingPercent: 40,
          burnUsd24h: 1673.08,
          turns24h: 215,
        },
      ],
    });

    const report = computeSubscriptionRoiAnalytics([dualPoolPoint], { days: 7, nowMs: BASE_NOW });

    // Totals remain 100% deduplicated and exact: $20/mo fixed cost, $1676.12 API value!
    expect(report.roi.monthlySubscriptionCostUsd).toBe(20);
    expect(report.roi.estimatedApiValueUsd).toBe(1676.12);
    const expectedCombinedRoi = Math.round((1676.12 / (20 / 30)) * 100) / 100; // 2514.18x
    expect(report.roi.roiMultiple).toBe(expectedCombinedRoi);

    const geminiRow = report.byAccount.find((a) => a.key === "antigravity-host:gemini");
    const tpRow = report.byAccount.find((a) => a.key === "antigravity-host:3p");

    // Highest-value `gemini` pool bears the $20/mo cost and shows true combined subscription ROI (not 4.6x on `3p`!).
    expect(geminiRow?.monthlySubscriptionCostUsd).toBe(20);
    expect(geminiRow?.costSource).toBe("inferred");
    expect(geminiRow?.estimatedApiValueUsd).toBe(1673.08);
    expect(geminiRow?.roiMultiple).toBe(expectedCombinedRoi);

    // Sibling `3p` pool is marked shared ($0) with null ROI and preserves its own API value without double-counting.
    expect(tpRow?.monthlySubscriptionCostUsd).toBe(0);
    expect(tpRow?.costSource).toBe("shared_plan_group");
    expect(tpRow?.estimatedApiValueUsd).toBe(3.04);
    expect(tpRow?.roiMultiple).toBeNull();

    // Shared planGroup with explicit byAccountId override on lower-burn sibling still honors the override & combined ROI.
    const sharedOverridePoint = makePoint({
      timestamp: new Date(BASE_NOW).toISOString(),
      totalBurnUsd24h: 40,
      totalTurns24h: 40,
      pools: [
        {
          key: "claude-a",
          accountId: "claude-a",
          label: "Claude A",
          provider: "anthropic",
          planName: "max_20x",
          planGroup: "anthropic:sub-shared-cfg",
          billingKind: "subscription",
          remainingPercent: 80,
          burnUsd24h: 10,
          turns24h: 10,
        },
        {
          key: "claude-b",
          accountId: "claude-b",
          label: "Claude B",
          provider: "anthropic",
          planName: "max_20x",
          planGroup: "anthropic:sub-shared-cfg",
          billingKind: "subscription",
          remainingPercent: 50,
          burnUsd24h: 30,
          turns24h: 30,
        },
      ],
    });
    const overrideReport = computeSubscriptionRoiAnalytics([sharedOverridePoint], {
      days: 7,
      nowMs: BASE_NOW,
      costOverrides: { byAccountId: { "claude-a": 150 } },
    });
    expect(overrideReport.roi.monthlySubscriptionCostUsd).toBe(150);
    const rowA = overrideReport.byAccount.find((a) => a.key === "claude-a");
    const rowB = overrideReport.byAccount.find((a) => a.key === "claude-b");
    expect(rowA?.monthlySubscriptionCostUsd).toBe(150);
    expect(rowA?.costSource).toBe("configured");
    // Combined value ($10 + $30 = $40) over prorated 1d of $150/mo ($5) => 8.0x!
    expect(rowA?.roiMultiple).toBe(8);
    expect(rowB?.monthlySubscriptionCostUsd).toBe(0);
    expect(rowB?.costSource).toBe("shared_plan_group");
    expect(rowB?.roiMultiple).toBeNull();
  });
});
