import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ALERT_THRESHOLDS,
  GUARDRAIL_DAILY_EPISODE_KEY,
  GUARDRAIL_MONTHLY_EPISODE_KEY,
  QuotaAlertEngine,
  VALID_ALERT_KINDS,
  acknowledgeAlertInState,
  evaluateRunwayAlerts,
  formatAlertsTable,
  projectSafeAlertRecord,
} from "../src/alerts.js";
import {
  type ArenaRunRecord,
  formatArenaComparisonTable,
  projectSafeArenaRecord,
  selectArenaContestants,
  selectArenaJudge,
} from "../src/arena.js";
import { HeadraceStore } from "../src/store.js";
import type { AccountRecord, GuardrailsConfig, PoolRunwayReport } from "../src/types.js";

const BASE_NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v16-alerts-arena-core-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeEmptyRunway(nowMs = BASE_NOW): PoolRunwayReport {
  return {
    capturedAt: new Date(nowMs).toISOString(),
    windowHours: 24,
    entries: [],
    summary: {
      surplusExpiringCount: 0,
      onPaceCount: 0,
      burningFastCount: 0,
      exhaustedCount: 0,
      topAction: null,
    },
  };
}

function makePool(nowMs = BASE_NOW): AccountRecord[] {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  return [
    {
      id: "claude-low",
      label: "Claude Max alice@example.com /Users/alice/.claude",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-aaaa1111",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.18,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(3 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "gemini-high",
      label: "Gemini Ultra",
      provider: "google",
      planName: "gemini-ultra",
      planGroup: "google:sub-bbbb2222",
      billingKind: "subscription",
      adapterKind: "gemini_cli",
      models: ["gemini-2.5-pro"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.72,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(4 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "codex-high",
      label: "Codex Pro",
      provider: "openai",
      planName: "chatgpt-pro",
      planGroup: "openai:sub-cccc3333",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(4 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "ollama-local",
      label: "Ollama Local",
      provider: "local",
      planName: "ollama",
      billingKind: "local_free",
      adapterKind: "ollama",
      models: ["qwen3-coder-local"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.96,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [],
      },
    },
  ];
}

describe("v1.6.0 Pillar 1 — Core Arena Guardrail Defaults & Safe Projection", () => {
  it("defaults direct selectArenaContestants and selectArenaJudge to trafficClass='arena' when guardrails are enabled", () => {
    const pool = makePool();
    const reserveConfig: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultReserveFloorPct: 25,
      onBudgetExceeded: "warn",
    };

    // Direct core call WITHOUT trafficClass explicitly set: claude-low (18% <= 25%) MUST be protected!
    const contestantsRes = selectArenaContestants(pool, {
      count: 3,
      preset: "quality_first",
      routerOptions: {
        guardrails: reserveConfig,
      },
      nowMs: BASE_NOW,
    });
    expect(contestantsRes.contestants).toHaveLength(3);
    expect(contestantsRes.contestants.some((c) => c.accountId === "claude-low")).toBe(false);

    // Explicit trafficClass="interactive" override still exempts reserve floors if caller asks
    const interactiveRes = selectArenaContestants(pool, {
      accounts: ["claude-low", "gemini-high"],
      preset: "quality_first",
      routerOptions: {
        guardrails: reserveConfig,
        trafficClass: "interactive",
      },
      nowMs: BASE_NOW,
    });
    expect(interactiveRes.contestants.map((c) => c.accountId)).toContain("claude-low");

    // Direct selectArenaJudge WITHOUT trafficClass explicitly set: claude-low MUST NOT be picked as 3rd-family judge!
    const judgeRes = selectArenaJudge(
      pool,
      [
        { accountId: "gemini-high", modelId: "gemini-2.5-pro", family: "google" },
        { accountId: "codex-high", modelId: "gpt-5.3-codex", family: "openai" },
      ],
      {
        routerOptions: {
          guardrails: reserveConfig,
        },
        nowMs: BASE_NOW,
      },
    );
    expect(judgeRes).not.toBeNull();
    expect(judgeRes?.account.id).toBe("ollama-local");
    expect(judgeRes?.account.id).not.toBe("claude-low");
  });

  it("enforces hard budget caps in direct selectArenaContestants and selectArenaJudge under downgrade_local and block_non_free", () => {
    const pool = makePool();
    const downgradeConfig: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      hardDailyUsd: 20,
      onBudgetExceeded: "downgrade_local",
    };

    const downgradedContestants = selectArenaContestants(pool, {
      count: 2,
      preset: "quality_first",
      routerOptions: {
        guardrails: downgradeConfig,
        currentSpend: { dailyUsd: 25, monthlyUsd: 25 },
      },
      nowMs: BASE_NOW,
    });
    expect(downgradedContestants.contestants.length).toBeGreaterThanOrEqual(1);
    expect(downgradedContestants.contestants.every((c) => c.accountId === "ollama-local")).toBe(
      true,
    );

    const downgradedJudge = selectArenaJudge(
      pool,
      [
        { accountId: "gemini-high", modelId: "gemini-2.5-pro", family: "google" },
        { accountId: "codex-high", modelId: "gpt-5.3-codex", family: "openai" },
      ],
      {
        routerOptions: {
          guardrails: downgradeConfig,
          currentSpend: { dailyUsd: 25, monthlyUsd: 25 },
        },
        nowMs: BASE_NOW,
      },
    );
    expect(downgradedJudge?.account.id).toBe("ollama-local");

    // Pool with NO local_free account under block_non_free -> 0 contestants and null judge
    const nonFreeOnly = pool.filter((a) => a.billingKind !== "local_free");
    const blockConfig: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      hardDailyUsd: 20,
      onBudgetExceeded: "block_non_free",
    };
    const blockedContestants = selectArenaContestants(nonFreeOnly, {
      count: 2,
      routerOptions: {
        guardrails: blockConfig,
        currentSpend: { dailyUsd: 25, monthlyUsd: 25 },
      },
      nowMs: BASE_NOW,
    });
    expect(blockedContestants.contestants).toHaveLength(0);

    const blockedJudge = selectArenaJudge(
      nonFreeOnly,
      [
        { accountId: "gemini-high", modelId: "gemini-2.5-pro", family: "google" },
        { accountId: "codex-high", modelId: "gpt-5.3-codex", family: "openai" },
      ],
      {
        routerOptions: {
          guardrails: blockConfig,
          currentSpend: { dailyUsd: 25, monthlyUsd: 25 },
        },
        nowMs: BASE_NOW,
      },
    );
    expect(blockedJudge).toBeNull();
  });

  it("projects ArenaRunRecord.guardrails safely with zero PII, host paths, or secret tokens", () => {
    const dirtyRecord: ArenaRunRecord = {
      schemaVersion: 1,
      arenaId: "arena_guard01",
      createdAt: new Date(BASE_NOW).toISOString(),
      completedAt: new Date(BASE_NOW + 500).toISOString(),
      status: "completed",
      dryRun: false,
      prompt: "Compare options",
      promptHash: "0123456789abcdef",
      taskClass: "backend_implementation",
      preset: "balanced",
      weight: "medium",
      trustTier: "private",
      requireZeroDataRetention: false,
      plan: [],
      contestants: [],
      guardrails: {
        evaluatedAt: new Date(BASE_NOW).toISOString(),
        enabled: true,
        trafficClass: "arena",
        policy: "downgrade_local",
        currentSpend: { dailyUsd: 25, monthlyUsd: 40 },
        breaches: [
          {
            kind: "hard_daily_usd",
            severity: "hard",
            currentUsd: 25,
            limitUsd: 20,
            policy: "downgrade_local",
            message:
              "Daily cap hit for alice@corp.io at /Users/alice/work file:///Users/alice/secret hrgw_secret1234567890",
          },
        ],
        protectedPools: [
          {
            accountId: "claude-low",
            accountLabel:
              "Claude alice@corp.io acct_12345678 sk-ant-api03-secretsecretsecretsecret /home/bob/app",
            provider: "anthropic",
            remainingPercent: 18,
            reserveFloorPct: 25,
            source: "default",
          },
        ],
        hardBudgetExceeded: true,
        action: "downgrade_local",
        recommendedActions: [
          "Check C:\\Users\\alice\\cfg or 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        ],
      },
      winners: {},
      advisories: [],
      totalDurationMs: 500,
      totalEstimatedApiEquivalentUsd: 0,
      totalEstimatedAvoidedPaygUsd: 0,
    };

    const safe = projectSafeArenaRecord(dirtyRecord, "/Users/alice");
    const serialized = JSON.stringify(safe);
    expect(safe.guardrails?.enabled).toBe(true);
    expect(safe.guardrails?.hardBudgetExceeded).toBe(true);
    expect(safe.promptHash).toBe("0123456789abcdef");
    expect(serialized).not.toContain("alice@corp.io");
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain("/home/bob");
    expect(serialized).not.toContain("C:\\\\Users\\\\alice");
    expect(serialized).not.toContain("file://");
    expect(serialized).not.toContain("hrgw_secret");
    expect(serialized).not.toContain("acct_12345678");
    expect(serialized).not.toContain("sk-ant-api03");
    expect(serialized).not.toContain(
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
  });

  it("strips 7-bit CSI/OSC/DCS/ESC and 8-bit C1 ANSI sequences across arena guardrails, outputs, winners, and table; scrubs winner tokens; and never falls back to raw accountId", () => {
    const ESC = String.fromCharCode(0x1b);
    const BEL = String.fromCharCode(0x07);
    const C0_NUL = String.fromCharCode(0x00);
    const DEL = String.fromCharCode(0x7f);
    const CSI8 = "\u009b";
    const OSC8 = "\u009d";
    const ST8 = "\u009c";
    const DCS8 = "\u0090";
    const NEL8 = "\u0085";
    const HEX64 = "deadbeefcafebabe0123456789abcdefdeadbeefcafebabe0123456789abcdef";

    const hostileRecord: ArenaRunRecord = {
      schemaVersion: 1,
      arenaId: `arena_ansi01${ESC}[31m${CSI8}2J`,
      createdAt: new Date(BASE_NOW).toISOString(),
      completedAt: new Date(BASE_NOW + 600).toISOString(),
      status: "completed",
      dryRun: false,
      prompt: `Prompt ${ESC}[31mRED${ESC}[0m\nLine2 ${OSC8}0;c1title${ST8}${ESC}]8;;https://evil.test${BEL}click${ESC}]8;;${BEL}`,
      promptHash: "0123456789abcdef",
      taskClass: "backend_implementation",
      preset: "balanced",
      weight: "medium",
      trustTier: "private",
      requireZeroDataRetention: false,
      plan: [
        {
          slotIndex: 0,
          accountId: `${ESC}[31m${CSI8}0m`,
          accountLabel: `${ESC}]0;plan_osc${ESC}\\${OSC8}0;c1plan${BEL}`,
          provider: "anthropic",
          family: "anthropic",
          modelId: "claude-opus-4-6",
          billingKind: "subscription",
          selectionReason: `Pick ${ESC}P1$r${ESC}\\ ${DCS8}c1dcs${ST8} ${ESC}M ok`,
          evalScore: 0.9,
          spilloverUrgency: 0.2,
          estimatedPaygCostPer1M: 15,
        },
      ],
      contestants: [
        {
          slotIndex: 0,
          accountId: "hr_raw_contestant_secret99",
          accountLabel: `${ESC}[31m${ESC}[0m`,
          provider: "anthropic",
          family: "anthropic",
          modelId: "claude-opus-4-6",
          billingKind: "subscription",
          status: "completed",
          output: `Hello ${ESC}[31mRED${ESC}[0m ${ESC}]8;;https://evil.test${BEL}link${ESC}]8;;${BEL}\r\nSecond ${CSI8}32mGREEN${CSI8}0m ${OSC8}0;c1bel${BEL}${OSC8}0;c1st${ESC}\\${NEL8}${C0_NUL}${DEL}clean`,
          startedAt: new Date(BASE_NOW).toISOString(),
          completedAt: new Date(BASE_NOW + 400).toISOString(),
          durationMs: 400,
          ttftMs: 90,
          queueWaitMs: 0,
          streamingNative: true,
          tokensPerSec: 45,
          usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
          estimatedApiEquivalentUsd: 0.001,
          estimatedAvoidedPaygUsd: 0.001,
          quotaImpact: {
            beforeRemainingPercent: 70,
            afterRemainingPercent: 69,
            deltaPercent: -1,
            spilloverUrgency: 0.1,
            paceRatio: 0.5,
            rescuedSpillover: false,
            billingKind: "subscription",
          },
        },
        {
          slotIndex: 1,
          accountId: `${ESC}[2J${CSI8}31m`,
          accountLabel: `${OSC8}0;onlyansi${ST8}`,
          provider: "google",
          family: "google",
          modelId: "gemini-2.5-pro",
          billingKind: "subscription",
          status: "failed",
          error: `Boom ${ESC}[31m${CSI8}2J file:///Users/alice/err.log hrgw_errtoken123456`,
          startedAt: new Date(BASE_NOW).toISOString(),
          completedAt: new Date(BASE_NOW + 200).toISOString(),
          durationMs: 200,
          ttftMs: null,
          queueWaitMs: 0,
          streamingNative: false,
          tokensPerSec: null,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          estimatedApiEquivalentUsd: 0,
          estimatedAvoidedPaygUsd: 0,
          quotaImpact: {
            beforeRemainingPercent: 80,
            afterRemainingPercent: 80,
            deltaPercent: 0,
            spilloverUrgency: 0.1,
            paceRatio: 0.5,
            rescuedSpillover: false,
            billingKind: "subscription",
          },
        },
      ],
      guardrails: {
        evaluatedAt: new Date(BASE_NOW).toISOString(),
        enabled: true,
        trafficClass: "arena",
        policy: "downgrade_local",
        currentSpend: { dailyUsd: 25, monthlyUsd: 40 },
        breaches: [
          {
            kind: "hard_daily_usd",
            severity: "hard",
            currentUsd: 25,
            limitUsd: 20,
            policy: "downgrade_local",
            message: `${ESC}[31mHard cap${ESC}[0m ${ESC}]0;breach_osc${BEL} ${CSI8}2J ${OSC8}0;c1breach${ST8} reached`,
          },
        ],
        protectedPools: [
          {
            accountId: "hr_raw_pool_secret12345",
            accountLabel: `${ESC}[31m${CSI8}0m`,
            provider: "anthropic",
            remainingPercent: 18,
            reserveFloorPct: 25,
            source: "default",
          },
          {
            accountId: `${ESC}[31m${OSC8}0;emptyid${ST8}`,
            accountLabel: `${ESC}]0;emptylabel${BEL}`,
            provider: "openai",
            remainingPercent: 15,
            reserveFloorPct: 25,
            source: "default",
          },
        ],
        hardBudgetExceeded: true,
        action: "downgrade_local",
        recommendedActions: [
          `${ESC}P+q544e${ESC}\\Use local ${CSI8}32mollama${CSI8}0m ${DCS8}c1act${ST8} now`,
        ],
      },
      winners: {
        fastest: {
          contestantIndex: 0,
          accountId: "hrgw_badge_acct_secret99",
          accountLabel: `Winner hr_win_secret1234 hrgw_win_tok5678 ${HEX64} file:///Users/alice/win.txt ${ESC}[31m${CSI8}2J`,
          modelId: "claude-opus-4-6",
          family: "anthropic",
          metric: `400ms file:///C:/Users/alice/secret.key hr_metric_tok888 ${HEX64} ${ESC}]8;;https://evil.test${BEL}fast${ESC}]8;;${BEL}`,
          value: 400,
        },
        bestValue: {
          contestantIndex: 1,
          accountId: `${ESC}[31m${CSI8}0m`,
          accountLabel: `${OSC8}0;blank_winner${ST8}`,
          modelId: "gemini-2.5-pro",
          family: "google",
          metric: `1.20 (${OSC8}0;c1metric${BEL}local)`,
          value: 1.2,
        },
      },
      advisories: [`Advisory ${ESC}[31mwarn${ESC}[0m ${OSC8}0;adv_osc${ESC}\\ ok`],
      totalDurationMs: 600,
      totalEstimatedApiEquivalentUsd: 0.001,
      totalEstimatedAvoidedPaygUsd: 0.001,
    };

    const safe = projectSafeArenaRecord(hostileRecord, "/Users/alice");
    const serialized = JSON.stringify(safe);
    const fullTable = formatArenaComparisonTable(hostileRecord, {
      full: true,
      homeDir: "/Users/alice",
    });
    const compactTable = formatArenaComparisonTable(hostileRecord, {
      full: false,
      homeDir: "/Users/alice",
    });

    // Preserve multiline newline in contestant output while stripping CR/ANSI/C1
    expect(safe.contestants[0]?.output).toContain("\n");
    expect(safe.contestants[0]?.output).toContain("Hello RED link");
    expect(safe.contestants[0]?.output).toContain("Second GREEN clean");

    // Empty-label fallbacks must NEVER leak raw unsanitized accountId or ANSI
    expect(safe.guardrails?.protectedPools[0]?.accountLabel).toBe("[REDACTED]");
    expect(safe.guardrails?.protectedPools[0]?.accountId).toBe("[REDACTED]");
    expect(safe.guardrails?.protectedPools[1]?.accountLabel).toBe("account");
    expect(safe.guardrails?.protectedPools[1]?.accountId).toBe("account");
    expect(safe.contestants[0]?.accountLabel).toBe("[REDACTED]");
    expect(safe.contestants[1]?.accountLabel).toBe("account");
    expect(safe.winners.bestValue?.accountLabel).toBe("account");
    expect(safe.winners.bestValue?.accountId).toBe("account");

    // Verify ZERO ANSI/C1/C0/OSC payloads/secrets/paths in projected JSON AND both tables
    for (const surface of [serialized, fullTable, compactTable]) {
      expect(surface).not.toContain(ESC);
      expect(surface).not.toContain(CSI8);
      expect(surface).not.toContain(OSC8);
      expect(surface).not.toContain(ST8);
      expect(surface).not.toContain(DCS8);
      expect(surface).not.toContain(NEL8);
      expect(surface).not.toContain(BEL);
      expect(surface).not.toContain(C0_NUL);
      expect(surface).not.toContain(DEL);
      for (const forbidden of [
        "evil.test",
        "c1title",
        "c1plan",
        "plan_osc",
        "c1dcs",
        "c1bel",
        "c1st",
        "onlyansi",
        "breach_osc",
        "c1breach",
        "emptyid",
        "emptylabel",
        "c1act",
        "blank_winner",
        "c1metric",
        "adv_osc",
        "31m",
        "32m",
        "2J",
        "hr_raw_contestant_secret99",
        "hrgw_errtoken123456",
        "hr_raw_pool_secret12345",
        "hrgw_badge_acct_secret99",
        "hr_win_secret1234",
        "hrgw_win_tok5678",
        "hr_metric_tok888",
        HEX64,
        "file://",
        "/Users/alice",
        "C:/Users/alice",
      ]) {
        expect(surface).not.toContain(forbidden);
      }
    }
    expect(fullTable).toContain("Hello RED link");
    expect(fullTable).toContain("Second GREEN clean");
  });
});

describe("v1.6.0 Pillar 1 — Core Guardrail Budget Alert Episodes", () => {
  it("registers guardrail_soft_budget and guardrail_hard_budget in VALID_ALERT_KINDS and emits zero noise when disabled or omitted", () => {
    expect(VALID_ALERT_KINDS.has("guardrail_soft_budget")).toBe(true);
    expect(VALID_ALERT_KINDS.has("guardrail_hard_budget")).toBe(true);

    const runway = makeEmptyRunway(BASE_NOW);

    // Omitted guardrails -> 0 alerts, 0 transitions
    const omitted = evaluateRunwayAlerts(runway, null, DEFAULT_ALERT_THRESHOLDS, BASE_NOW, {
      currentSpend: { dailyUsd: 999, monthlyUsd: 9999 },
    });
    expect(omitted.activeAlerts).toHaveLength(0);
    expect(omitted.transitions).toHaveLength(0);

    // Disabled guardrails -> 0 alerts, 0 transitions even with caps exceeded
    const disabled = evaluateRunwayAlerts(runway, null, DEFAULT_ALERT_THRESHOLDS, BASE_NOW, {
      guardrails: {
        schemaVersion: 1,
        enabled: false,
        softDailyUsd: 10,
        hardDailyUsd: 20,
        softMonthlyUsd: 50,
        hardMonthlyUsd: 100,
        onBudgetExceeded: "block_non_free",
      },
      currentSpend: { dailyUsd: 500, monthlyUsd: 5000 },
    });
    expect(disabled.activeAlerts).toHaveLength(0);
    expect(disabled.transitions).toHaveLength(0);
  });

  it("fires soft alerts, deduplicates preserving ack, escalates soft -> hard superseding ack, resolves on disable/cap raise, and re-fires across UTC midnight & month rollover", () => {
    const config: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      softDailyUsd: 10,
      hardDailyUsd: 20,
      softMonthlyUsd: 100,
      hardMonthlyUsd: 200,
      onBudgetExceeded: "downgrade_local",
    };

    // 1. Trigger soft daily + soft monthly budget alerts
    const t1 = Date.parse("2026-12-31T18:00:00.000Z");
    const r1 = evaluateRunwayAlerts(makeEmptyRunway(t1), null, DEFAULT_ALERT_THRESHOLDS, t1, {
      guardrails: config,
      currentSpend: { dailyUsd: 12, monthlyUsd: 120 },
    });
    expect(r1.activeAlerts).toHaveLength(2);
    expect(r1.notifyTransitions).toHaveLength(2);

    const dailySoft = r1.activeAlerts.find((a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY);
    const monthlySoft = r1.activeAlerts.find((a) => a.episodeKey === GUARDRAIL_MONTHLY_EPISODE_KEY);
    expect(dailySoft).toBeDefined();
    expect(monthlySoft).toBeDefined();
    expect(dailySoft?.kind).toBe("guardrail_soft_budget");
    expect(dailySoft?.severity).toBe("warning");
    expect(dailySoft?.accountId).toBe("guardrails");
    expect(dailySoft?.accountLabel).toBe("Spend Guardrails");
    expect(dailySoft?.provider).toBe("custom");
    expect(dailySoft?.windowKind).toBe("daily");
    expect(dailySoft?.resetsAt).toBe("2027-01-01T00:00:00.000Z");
    expect(monthlySoft?.kind).toBe("guardrail_soft_budget");
    expect(monthlySoft?.severity).toBe("warning");
    expect(monthlySoft?.windowKind).toBe("monthly");
    expect(monthlySoft?.resetsAt).toBe("2027-01-01T00:00:00.000Z");

    // 2. Acknowledge dailySoft, then repeat tick inside same UTC day -> deduplicates & preserves ack!
    const acked = acknowledgeAlertInState(r1.state, dailySoft?.id ?? "", t1 + 60_000);
    expect(acked.changed).toBe(true);

    const t2 = t1 + 10 * 60_000;
    const r2 = evaluateRunwayAlerts(
      makeEmptyRunway(t2),
      acked.state,
      DEFAULT_ALERT_THRESHOLDS,
      t2,
      {
        guardrails: config,
        currentSpend: { dailyUsd: 15, monthlyUsd: 125 },
      },
    );
    expect(r2.transitions).toHaveLength(0);
    expect(r2.notifyTransitions).toHaveLength(0);
    const dailyDedup = r2.activeAlerts.find((a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY);
    expect(dailyDedup?.id).toBe(dailySoft?.id);
    expect(dailyDedup?.status).toBe("acknowledged");
    expect(dailyDedup?.occurrenceCount).toBe(2);

    // 3. Escalate daily soft -> daily hard -> supersedes prior ack and notifies!
    const t3 = t1 + 20 * 60_000;
    const r3 = evaluateRunwayAlerts(makeEmptyRunway(t3), r2.state, DEFAULT_ALERT_THRESHOLDS, t3, {
      guardrails: config,
      currentSpend: { dailyUsd: 24, monthlyUsd: 134 },
    });
    const dailyHard = r3.activeAlerts.find((a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY);
    expect(dailyHard?.kind).toBe("guardrail_hard_budget");
    expect(dailyHard?.severity).toBe("critical");
    expect(dailyHard?.status).toBe("active");
    expect(dailyHard?.id).not.toBe(dailySoft?.id);
    expect(r3.notifyTransitions).toHaveLength(1);
    expect(r3.notifyTransitions[0]?.type).toBe("alert_escalated");
    expect(r3.notifyTransitions[0]?.previousAlertId).toBe(dailySoft?.id);
    expect(r3.notifyTransitions[0]?.previousKind).toBe("guardrail_soft_budget");
    expect(r3.state.history.find((h) => h.id === dailySoft?.id)?.supersededById).toBe(
      dailyHard?.id,
    );

    // 4. Ack both alerts, then cross UTC midnight AND UTC month rollover (2027-01-01T00:05:00Z)!
    const ackDailyHard = acknowledgeAlertInState(r3.state, dailyHard?.id ?? "", t3 + 1000);
    const ackBoth = acknowledgeAlertInState(ackDailyHard.state, monthlySoft?.id ?? "", t3 + 2000);

    const tRollover = Date.parse("2027-01-01T00:05:00.000Z");
    const rRollover = evaluateRunwayAlerts(
      makeEmptyRunway(tRollover),
      ackBoth.state,
      DEFAULT_ALERT_THRESHOLDS,
      tRollover,
      {
        guardrails: config,
        currentSpend: { dailyUsd: 22, monthlyUsd: 110 },
      },
    );
    const newDaily = rRollover.activeAlerts.find(
      (a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY,
    );
    const newMonthly = rRollover.activeAlerts.find(
      (a) => a.episodeKey === GUARDRAIL_MONTHLY_EPISODE_KEY,
    );
    expect(newDaily?.id).not.toBe(dailyHard?.id);
    expect(newDaily?.status).toBe("active");
    expect(newDaily?.resetsAt).toBe("2027-01-02T00:00:00.000Z");
    expect(newMonthly?.id).not.toBe(monthlySoft?.id);
    expect(newMonthly?.status).toBe("active");
    expect(newMonthly?.resetsAt).toBe("2027-02-01T00:00:00.000Z");
    expect(rRollover.notifyTransitions).toHaveLength(2);
    expect(rRollover.notifyTransitions.every((tr) => tr.type === "alert_triggered")).toBe(true);

    // 5. Raising caps resolves daily lane cleanly while monthly remains open
    const tCapRaised = tRollover + 10 * 60_000;
    const rCapRaised = evaluateRunwayAlerts(
      makeEmptyRunway(tCapRaised),
      rRollover.state,
      DEFAULT_ALERT_THRESHOLDS,
      tCapRaised,
      {
        guardrails: { ...config, softDailyUsd: 50, hardDailyUsd: 100 },
        currentSpend: { dailyUsd: 22, monthlyUsd: 110 },
      },
    );
    expect(rCapRaised.activeAlerts).toHaveLength(1);
    expect(rCapRaised.activeAlerts[0]?.episodeKey).toBe(GUARDRAIL_MONTHLY_EPISODE_KEY);
    expect(rCapRaised.transitions.some((tr) => tr.type === "alert_resolved")).toBe(true);

    // 6. Disabling guardrails cleanly resolves ALL previously open guardrail episodes with 0 notify transitions
    const tDisabled = tCapRaised + 5 * 60_000;
    const rDisabled = evaluateRunwayAlerts(
      makeEmptyRunway(tDisabled),
      rCapRaised.state,
      DEFAULT_ALERT_THRESHOLDS,
      tDisabled,
      {
        guardrails: { ...config, enabled: false },
        currentSpend: { dailyUsd: 999, monthlyUsd: 9999 },
      },
    );
    expect(rDisabled.activeAlerts).toHaveLength(0);
    expect(rDisabled.notifyTransitions).toHaveLength(0);
    expect(rDisabled.transitions).toHaveLength(1);
    expect(rDisabled.transitions[0]?.type).toBe("alert_resolved");
    expect(rDisabled.transitions[0]?.alert.episodeKey).toBe(GUARDRAIL_MONTHLY_EPISODE_KEY);
  });

  it("respects reemitCooldownMs within same UTC day, persists cleanly in QuotaAlertEngine, and enforces zero-PII/injection safety", () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();

    const config: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      softDailyUsd: 10,
      hardDailyUsd: 25,
      onBudgetExceeded: "warn",
    };

    const engine = new QuotaAlertEngine({
      store,
      thresholds: { reemitCooldownMs: 3_600_000 },
    });

    // Trigger soft daily at T0
    const e1 = engine.evaluate(makeEmptyRunway(BASE_NOW), {
      nowMs: BASE_NOW,
      guardrails: config,
      currentSpend: { dailyUsd: 12, monthlyUsd: 12 },
    });
    expect(e1.activeAlerts).toHaveLength(1);
    expect(e1.notifyTransitions).toHaveLength(1);

    // Resolve at T0 + 5m (cap temporarily raised)
    const e2 = engine.evaluate(makeEmptyRunway(BASE_NOW + 5 * 60_000), {
      nowMs: BASE_NOW + 5 * 60_000,
      guardrails: { ...config, softDailyUsd: 20 },
      currentSpend: { dailyUsd: 12, monthlyUsd: 12 },
    });
    expect(e2.activeAlerts).toHaveLength(0);

    // Re-trigger at T0 + 10m inside SAME UTC day (within 1h cooldown) -> active alert created, notification suppressed!
    const e3 = engine.evaluate(makeEmptyRunway(BASE_NOW + 10 * 60_000), {
      nowMs: BASE_NOW + 10 * 60_000,
      guardrails: config,
      currentSpend: { dailyUsd: 12, monthlyUsd: 12 },
    });
    expect(e3.activeAlerts).toHaveLength(1);
    expect(e3.transitions).toHaveLength(1);
    expect(e3.transitions[0]?.shouldNotify).toBe(false);
    expect(e3.notifyTransitions).toHaveLength(0);

    // Reload engine from disk -> guardrail alert persists intact and renders cleanly in table
    const engineReloaded = new QuotaAlertEngine({ store });
    const listed = engineReloaded.list({ status: "open" });
    expect(listed.alerts).toHaveLength(1);
    expect(listed.alerts[0]?.kind).toBe("guardrail_soft_budget");
    const table = formatAlertsTable(listed, { homeDir: home });
    expect(table).toContain("guardrail_soft_budget");
    expect(table).toContain("Spend Guardrails");

    // Verify projectSafeAlertRecord strips PII, tokens, control chars, host paths & injection characters
    const first = listed.alerts[0];
    expect(first).toBeDefined();
    if (!first) return;
    const poisoned = projectSafeAlertRecord(
      {
        ...first,
        title:
          'Hard cap\r\n" & do shell script "id" for alice@corp.io /Users/alice/.headrace file:///Users/alice/x',
        message:
          "Token hr_1234567890abcd hrgw_9988776655443322 sk-proj-1234567890abcdefghij acct_12345678 0123456789abcdef0123456789abcdef",
        recommendedAction:
          "Inspect C:\\Users\\alice\\secrets and 550e8400-e29b-41d4-a716-446655440000",
      },
      "/Users/alice",
    );
    const out = JSON.stringify(poisoned);
    expect(out).not.toContain("alice@corp.io");
    expect(out).not.toContain("/Users/alice");
    expect(out).not.toContain("C:\\\\Users\\\\alice");
    expect(out).not.toContain("file://");
    expect(out).not.toContain("hr_1234567890abcd");
    expect(out).not.toContain("hrgw_9988776655443322");
    expect(out).not.toContain("sk-proj-1234567890");
    expect(out).not.toContain("acct_12345678");
    expect(out).not.toContain("0123456789abcdef0123456789abcdef");
    expect(out).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(poisoned.title).not.toMatch(/[\r\n\0]/);

    // Full 7-bit CSI/OSC/DCS/ESC + 8-bit C1 CSI/OSC/ST/control stripping across alerts & table
    const ESC = String.fromCharCode(0x1b);
    const BEL = String.fromCharCode(0x07);
    const CSI8 = "\u009b";
    const OSC8 = "\u009d";
    const ST8 = "\u009c";
    const DCS8 = "\u0090";
    const NEL8 = "\u0085";

    const ansiAlert = projectSafeAlertRecord(
      {
        ...first,
        accountId: `${ESC}[31m${OSC8}0;id_osc${ST8}`,
        accountLabel: `${CSI8}2J${ESC}]8;;https://evil.test${BEL}${ESC}]8;;${BEL}`,
        title: `${ESC}[31mBudget${ESC}[0m ${ESC}]0;win_title${ESC}\\ ${CSI8}32malert${CSI8}0m`,
        message: `Spend ${OSC8}0;c1_msg${BEL}${OSC8}0;c1_st${ESC}\\ ${ESC}P1$r${ESC}\\ ${DCS8}c1dcs${ST8}${NEL8}over cap`,
        recommendedAction: `${ESC}MShift to local ${ESC}]8;;https://phish.test${BEL}now${ESC}]8;;${BEL}`,
        shiftTargets: [`ollama ${CSI8}31mlocal${CSI8}0m`],
      },
      home,
    );
    const ansiTable = formatAlertsTable([ansiAlert], {
      homeDir: home,
      emptyMessage: `${ESC}[31mnone`,
    });
    const emptyTable = formatAlertsTable([], {
      emptyMessage: `${ESC}[31mNo alerts${ESC}[0m ${OSC8}0;empty_osc${ST8}`,
    });

    expect(ansiAlert.accountId).toBe("account");
    expect(ansiAlert.accountLabel).toBe("account");
    expect(ansiAlert.title).toBe("Budget alert");
    expect(ansiAlert.message).toBe("Spend over cap");
    expect(ansiAlert.recommendedAction).toBe("Shift to local now");
    expect(ansiAlert.shiftTargets).toEqual(["ollama local"]);
    expect(emptyTable).toBe("No alerts");

    for (const surface of [JSON.stringify(ansiAlert), ansiTable, emptyTable]) {
      expect(surface).not.toContain(ESC);
      expect(surface).not.toContain(CSI8);
      expect(surface).not.toContain(OSC8);
      expect(surface).not.toContain(ST8);
      expect(surface).not.toContain(DCS8);
      expect(surface).not.toContain(NEL8);
      expect(surface).not.toContain(BEL);
      for (const leak of [
        "id_osc",
        "evil.test",
        "win_title",
        "c1_msg",
        "c1_st",
        "c1dcs",
        "phish.test",
        "empty_osc",
        "31m",
        "32m",
        "2J",
      ]) {
        expect(surface).not.toContain(leak);
      }
    }
  });
});
