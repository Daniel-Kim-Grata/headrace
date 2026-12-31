import { describe, expect, it } from "vitest";
import {
  ALLOWED_DRILL_COMMAND_HINTS,
  DRILL_BUILTIN_SCENARIOS,
  DRILL_SCENARIO_IDS,
  type DrillHeadroomSignal,
  DrillValidationError,
  type ResilienceDrillReport,
  buildExecutiveDrillSummary,
  formatDrillReportText,
  listDrillScenarios,
  projectSafeDrillReport,
  runResilienceDrill,
  scrubDrillText,
  summarizeDrillForReport,
  validateDrillRequest,
} from "../src/drill.js";
import { type NotificationsConfig, projectSafeNotificationsConfig } from "../src/notifications.js";
import { CANONICAL_TASK_CLASSES } from "../src/profiles.js";
import type {
  AccountRecord,
  AccountTrajectoryForecast,
  GuardrailsConfig,
  RoutingProfile,
} from "../src/types.js";

const NOW_MS = Date.parse("2026-12-30T12:00:00.000Z");
const FAKE_HOME = "/Users/alexsample";

function makeSyntheticToken(prefix: string, parts: string[], sep = ""): string {
  return `${prefix}${parts.join(sep)}`;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop && typeof prop === "object" && !Object.isFrozen(prop)) {
        deepFreeze(prop);
      }
    }
  }
  return value;
}

function makeAccount(overrides: Partial<AccountRecord> & { id: string }): AccountRecord {
  const burstResetsAt = new Date(NOW_MS + 4 * 3_600_000).toISOString();
  const weeklyResetsAt = new Date(NOW_MS + 3 * 24 * 3_600_000).toISOString();
  return {
    label: overrides.label ?? overrides.id,
    provider: overrides.provider ?? "anthropic",
    planName: overrides.planName ?? "Claude Max",
    billingKind: overrides.billingKind ?? "subscription",
    models: overrides.models ?? ["claude-sonnet-4-6", "claude-opus-4-6"],
    maxConcurrency: overrides.maxConcurrency ?? 3,
    activeTasks: overrides.activeTasks ?? 0,
    zeroDataRetention: overrides.zeroDataRetention ?? true,
    allowedTrustTiers: overrides.allowedTrustTiers ?? ["public", "private", "regulated"],
    health: overrides.health ?? "healthy",
    reliabilityScore: overrides.reliabilityScore ?? 0.98,
    quota: overrides.quota ?? {
      capturedAt: new Date(NOW_MS).toISOString(),
      source: "mock",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.85,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: burstResetsAt,
        },
        {
          kind: "weekly",
          remainingFraction: 0.8,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: weeklyResetsAt,
        },
      ],
    },
    ...overrides,
  };
}

function makeHardenedPool(): AccountRecord[] {
  return [
    makeAccount({
      id: "claude-primary",
      label: "Claude Primary",
      provider: "anthropic",
      planGroup: "anthropic:sub-alpha",
      models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
    }),
    makeAccount({
      id: "codex-primary",
      label: "Codex Primary",
      provider: "openai",
      planName: "ChatGPT Pro",
      planGroup: "openai:sub-beta",
      models: ["gpt-5.4", "gpt-5.3-codex", "gpt-5-mini"],
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
    }),
    makeAccount({
      id: "gemini-primary",
      label: "Gemini Primary",
      provider: "google",
      planName: "Gemini Ultra",
      planGroup: "google:sub-gamma",
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
    }),
    makeAccount({
      id: "ollama-local",
      label: "Local Ollama",
      provider: "local",
      planName: "Local Free",
      billingKind: "local_free",
      models: ["qwen3-coder-local"],
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [],
      },
    }),
  ];
}

function makeFullNotificationsConfig(rawWebhookUrl: string): NotificationsConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    rateLimitPerMinute: 10,
    defaultCooldownMinutes: 30,
    quietHoursUtc: {
      enabled: true,
      startHour: 1,
      endHour: 6,
      bypassCritical: true,
    },
    allowedWebhookHosts: ["hooks.slack.com"],
    rules: [
      {
        id: "macos-critical",
        enabled: true,
        channel: "macos",
        events: ["auth_expired", "quota_exhausted", "low_quota_warning"],
        minSeverity: "warning",
      },
      {
        id: "slack-ops",
        enabled: true,
        channel: "webhook",
        events: ["low_quota_critical", "guardrail_hard_budget", "auth_expired"],
        minSeverity: "critical",
        webhookUrl: rawWebhookUrl,
        webhookFormat: "slack_text",
      },
    ],
  };
}

function makeEnabledGuardrails(): GuardrailsConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    defaultReserveFloorPct: 20,
    softDailyUsd: 40,
    hardDailyUsd: 80,
    onBudgetExceeded: "downgrade_local",
  };
}

function assertNoNaNOrNegZero(value: unknown, trail = "root"): void {
  if (typeof value === "number") {
    expect(Number.isFinite(value), `Non-finite number at ${trail}`).toBe(true);
    expect(Object.is(value, -0), `Negative zero at ${trail}`).toBe(false);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoNaNOrNegZero(item, `${trail}[${idx}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      assertNoNaNOrNegZero(v, `${trail}.${k}`);
    }
  }
}

describe("v2.1.0 Pillar 2 Core — Automated Multi-Account Failover Chaos & Readiness Drill Engine", () => {
  it("exports exact built-in scenarios, scenario IDs, and cloned scenario catalog metadata", () => {
    expect(DRILL_BUILTIN_SCENARIOS).toEqual([
      "provider_outage",
      "account_exhausted",
      "auth_expired",
      "rate_limit_storm",
      "host_memory_pressure",
      "zdr_strict_fallback",
    ]);
    expect(DRILL_SCENARIO_IDS).toEqual([...DRILL_BUILTIN_SCENARIOS, "all"]);

    const listed = listDrillScenarios();
    expect(listed.map((s) => s.id)).toEqual([...DRILL_SCENARIO_IDS]);
    expect(listed.filter((s) => s.builtin)).toHaveLength(6);
    expect(listed.find((s) => s.id === "all")?.builtin).toBe(false);

    // Mutating returned catalog must not affect subsequent calls
    const first = listed[0];
    if (first) first.name = "Tampered";
    expect(listDrillScenarios()[0]?.name).toBe("Provider Outage");
  });

  it("proves strict ZERO-MUTATION against recursively deep-frozen inputs across all scenarios", () => {
    const rawWebhookUrl = [
      "https://hooks.slack.com/services",
      "T99998888",
      "B77776666",
      "superSecretWebhookPathToken",
    ].join("/");

    const accounts = deepFreeze([
      makeAccount({
        id: "agy-dual",
        label: "Antigravity Dual",
        provider: "antigravity",
        planGroup: "antigravity:sub-main",
        models: ["gemini-4-neon-high", "claude-sonnet-5-5-high"],
        unsupportedModels: ["legacy-model"],
        quotaPools: {
          gemini: {
            label: "Gemini Pool",
            models: ["gemini-4-neon-high"],
            modelPatterns: ["gemini-*"],
          },
          "3p": {
            label: "3P Pool",
            models: ["claude-sonnet-5-5-high"],
            modelPatterns: ["claude-*"],
          },
        },
        quota: {
          capturedAt: new Date(NOW_MS).toISOString(),
          source: "mock",
          windows: [
            {
              kind: "weekly",
              poolId: "gemini",
              remainingFraction: 0.7,
              windowDurationMs: 7 * 24 * 3_600_000,
              resetsAt: new Date(NOW_MS + 4 * 24 * 3_600_000).toISOString(),
            },
            {
              kind: "weekly",
              poolId: "3p",
              remainingFraction: 0.65,
              windowDurationMs: 7 * 24 * 3_600_000,
              resetsAt: new Date(NOW_MS + 4 * 24 * 3_600_000).toISOString(),
            },
          ],
        },
      }),
      ...makeHardenedPool(),
    ]);

    const trajectories: Record<string, AccountTrajectoryForecast> = deepFreeze({
      "claude-primary": {
        accountId: "claude-primary",
        capturedAt: new Date(NOW_MS).toISOString(),
        windows: {
          weekly: {
            kind: "weekly",
            sampleCount: 4,
            burnRateFractionPerHour: 0.01,
            projectedRemainingAtReset: 0.25,
            projectedExhaustionMs: null,
            trajectoryState: "will_spillover",
          },
        },
      },
    });
    const guardrailsConfig = deepFreeze(makeEnabledGuardrails());
    const notificationsConfig = deepFreeze(makeFullNotificationsConfig(rawWebhookUrl));
    const headroom: DrillHeadroomSignal = deepFreeze({
      admitted: true,
      reasons: [],
      snapshot: {
        cpuCount: 8,
        loadAvg1m: 1.5,
        memoryFreePercent: 48,
        swapUsedPercent: 12,
        freeDiskGb: 80,
      },
    });
    const request = deepFreeze({ scenario: "all" as const });
    const profiles: RoutingProfile[] = deepFreeze([
      {
        schemaVersion: 1,
        id: "team-balanced",
        source: "user",
        preset: "balanced",
      },
    ]);

    const snapshotBefore = JSON.stringify({
      accounts,
      trajectories,
      guardrailsConfig,
      notificationsConfig,
      headroom,
      request,
      profiles,
    });

    const report = runResilienceDrill({
      accounts,
      request,
      trajectories,
      guardrailsConfig,
      notificationsConfig,
      headroom,
      profiles,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });

    const snapshotAfter = JSON.stringify({
      accounts,
      trajectories,
      guardrailsConfig,
      notificationsConfig,
      headroom,
      request,
      profiles,
    });

    expect(snapshotAfter).toBe(snapshotBefore);
    expect(report.scenarios).toHaveLength(6);
    assertNoNaNOrNegZero(report);
  });

  it("scores a fully diversified ZDR + local + guardrails + alerts pool at 100/100 (Grade A) deterministically", () => {
    const rawWebhookUrl = [
      "https://hooks.slack.com/services",
      "T11112222",
      "B33334444",
      "secretHookPartAlpha",
    ].join("/");
    const input = {
      accounts: makeHardenedPool(),
      request: { scenario: "all" as const },
      guardrailsConfig: makeEnabledGuardrails(),
      notificationsConfig: projectSafeNotificationsConfig(
        makeFullNotificationsConfig(rawWebhookUrl),
        FAKE_HOME,
      ),
      headroom: { admitted: true, reasons: [] },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    };

    const report1 = runResilienceDrill(input);
    const report2 = runResilienceDrill(input);

    expect(report1).toEqual(report2);
    expect(report1.overallScore).toBe(100);
    expect(report1.grade).toBe("A");
    expect(report1.scoreBreakdown).toEqual({
      survival: 50,
      maxSurvival: 50,
      redundancy: 20,
      maxRedundancy: 20,
      spofFreedom: 15,
      maxSpofFreedom: 15,
      readiness: 15,
      maxReadiness: 15,
    });
    expect(report1.scenarios.map((s) => s.id)).toEqual([...DRILL_BUILTIN_SCENARIOS]);
    for (const sc of report1.scenarios) {
      expect(sc.passed).toBe(true);
      expect(sc.totalTaskClasses).toBe(11);
      expect(sc.survivedTaskClasses).toBe(11);
      expect(sc.taskMatrix.map((m) => m.taskClass)).toEqual([...CANONICAL_TASK_CLASSES]);
    }
    expect(report1.spofs).toHaveLength(0);
    assertNoNaNOrNegZero(report1);
  });

  it("tests each of the 6 built-in scenarios individually with targeted faults and verifies failover mechanics", () => {
    const pool = makeHardenedPool();

    // 1. provider_outage targeting anthropic -> all tasks fail over to openai/google
    const outage = runResilienceDrill({
      accounts: pool,
      request: { scenario: "provider_outage", targetProvider: "anthropic" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(outage.scenarios).toHaveLength(1);
    const outageSc = outage.scenarios[0];
    expect(outageSc).toBeDefined();
    if (!outageSc) throw new Error("Expected provider_outage scenario result");
    expect(outageSc.id).toBe("provider_outage");
    expect(outageSc.targetProvider).toBe("anthropic");
    expect(outageSc.affectedAccountIds).toEqual(["claude-primary"]);
    expect(outageSc.passed).toBe(true);
    expect(outageSc.crossProviderFailoverCount).toBeGreaterThan(0);
    expect(outageSc.taskMatrix.every((e) => e.failoverProvider !== "anthropic")).toBe(true);

    // 2. auth_expired with shared useHostHome siblings expires BOTH host-home accounts on same provider
    const hostHomePool = [
      makeAccount({
        id: "claude-host-1",
        provider: "anthropic",
        useHostHome: true,
        planGroup: "anthropic:sub-1",
      }),
      makeAccount({
        id: "claude-host-2",
        provider: "anthropic",
        useHostHome: true,
        planGroup: "anthropic:sub-2",
      }),
      makeAccount({
        id: "codex-isolated",
        provider: "openai",
        useHostHome: false,
        planGroup: "openai:sub-1",
        models: ["gpt-5.4", "gpt-5.3-codex"],
      }),
    ];
    const authDrill = runResilienceDrill({
      accounts: hostHomePool,
      request: { scenario: "auth_expired", targetAccountId: "claude-host-1" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    const authSc = authDrill.scenarios[0];
    expect(authSc).toBeDefined();
    if (!authSc) throw new Error("Expected auth_expired scenario result");
    expect(authSc.affectedAccountIds).toEqual(["claude-host-1", "claude-host-2"]);
    expect(authSc.passed).toBe(true);
    expect(authSc.taskMatrix.every((e) => e.failoverAccountId === "codex-isolated")).toBe(true);

    // 3. rate_limit_storm with swarm traffic + guardrails reserve floor forces local downgrade when cloud drops to 15%
    const stormPool = [
      makeAccount({
        id: "claude-only-cloud",
        provider: "anthropic",
        planGroup: "anthropic:sub-1",
        models: ["claude-sonnet-4-6"],
      }),
      makeAccount({
        id: "openai-secondary",
        provider: "openai",
        planGroup: "openai:sub-2",
        models: ["gpt-5.4"],
      }),
      makeAccount({
        id: "ollama-local",
        provider: "local",
        billingKind: "local_free",
        models: ["qwen3-coder-local"],
        quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
      }),
    ];
    const stormDrill = runResilienceDrill({
      accounts: stormPool,
      request: { scenario: "rate_limit_storm", trafficClass: "swarm" },
      guardrailsConfig: {
        schemaVersion: 1,
        enabled: true,
        defaultReserveFloorPct: 20, // secondary cloud capped at 15% burst -> protected by reserve floor!
        onBudgetExceeded: "warn",
      },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    const stormSc = stormDrill.scenarios[0];
    expect(stormSc).toBeDefined();
    if (!stormSc) throw new Error("Expected rate_limit_storm scenario result");
    expect(stormSc.passed).toBe(true);
    expect(stormSc.downgradedLocalCount + stormSc.degradedFloorCount).toBe(11);
    expect(stormSc.taskMatrix.every((e) => e.failoverAccountId === "ollama-local")).toBe(true);

    // 4. host_memory_pressure blocks local-only pool AND reveals hard-budget downgrade_local deadlock
    const localAccount = pool[3];
    if (!localAccount) throw new Error("Expected local account in hardened pool");
    const localOnlyDrill = runResilienceDrill({
      accounts: [localAccount],
      request: { scenario: "host_memory_pressure" },
      headroom: { admitted: false, reasons: ["memoryFreePercent 8.0% < min 15%"] },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(localOnlyDrill.scenarios[0]?.passed).toBe(false);
    expect(localOnlyDrill.scenarios[0]?.blockedCount).toBe(11);
    expect(localOnlyDrill.spofs.some((s) => s.kind === "no_cloud_fallback")).toBe(true);

    const deadlockDrill = runResilienceDrill({
      accounts: pool,
      request: { scenario: "host_memory_pressure" },
      guardrailsConfig: makeEnabledGuardrails(),
      currentSpend: { dailyUsd: 100 }, // exceeds hardDailyUsd 80 -> downgrade_local blocks cloud
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(deadlockDrill.scenarios[0]?.blockedCount).toBe(11);
    expect(deadlockDrill.advisories.some((a) => a.includes("hard spend guardrail"))).toBe(true);

    // 5. zdr_strict_fallback disqualifies non-ZDR and routes only to ZDR accounts
    const mixedZdrPool = [
      makeAccount({
        id: "gemini-non-zdr",
        provider: "google",
        planGroup: "google:sub-consumer",
        models: ["gemini-2.5-pro"],
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
      }),
      makeAccount({
        id: "claude-zdr",
        provider: "anthropic",
        planGroup: "anthropic:sub-enterprise",
        models: ["claude-sonnet-4-6"],
        zeroDataRetention: true,
        allowedTrustTiers: ["public", "private", "regulated"],
      }),
    ];
    const zdrDrill = runResilienceDrill({
      accounts: mixedZdrPool,
      request: { scenario: "zdr_strict_fallback" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    const zdrSc = zdrDrill.scenarios[0];
    expect(zdrSc).toBeDefined();
    if (!zdrSc) throw new Error("Expected zdr_strict_fallback scenario result");
    expect(zdrSc.passed).toBe(true);
    expect(zdrSc.affectedAccountIds).toEqual(["gemini-non-zdr"]);
    expect(zdrSc.taskMatrix.every((e) => e.failoverAccountId === "claude-zdr")).toBe(true);
  });

  it("counts shared planGroup as ONE fault domain and honors respectPlanLimits on account_exhausted", () => {
    const sharedPlanPool = [
      makeAccount({
        id: "claude-a",
        provider: "anthropic",
        planGroup: "anthropic:sub-shared",
        models: ["claude-sonnet-4-6"],
      }),
      makeAccount({
        id: "claude-b",
        provider: "anthropic",
        planGroup: "anthropic:sub-shared",
        models: ["claude-sonnet-4-6"],
      }),
    ];

    // With respectPlanLimits: true (default) -> 1 fault domain, exhausting claude-a plan-limits claude-b!
    const strictDrill = runResilienceDrill({
      accounts: sharedPlanPool,
      request: {
        scenario: "account_exhausted",
        targetAccountId: "claude-a",
        respectPlanLimits: true,
      },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(strictDrill.poolSummary.totalAccounts).toBe(2);
    expect(strictDrill.poolSummary.activeAccounts).toBe(2);
    expect(strictDrill.poolSummary.faultDomainCount).toBe(1);
    expect(strictDrill.poolSummary.sharedPlanGroups).toEqual([
      {
        planGroup: "anthropic:sub-shared",
        provider: "anthropic",
        accountIds: ["claude-a", "claude-b"],
      },
    ]);
    expect(strictDrill.spofs.some((s) => s.kind === "shared_plan_group")).toBe(true);
    expect(strictDrill.spofs.some((s) => s.kind === "single_fault_domain")).toBe(true);
    expect(strictDrill.scenarios[0]?.passed).toBe(false);
    expect(strictDrill.scenarios[0]?.blockedCount).toBe(11);
    expect(strictDrill.scenarios[0]?.planLimitedAccountIds).toEqual(["claude-b"]);

    // With respectPlanLimits: false -> claude-b remains eligible and takes failover cleanly!
    const relaxedDrill = runResilienceDrill({
      accounts: sharedPlanPool,
      request: {
        scenario: "account_exhausted",
        targetAccountId: "claude-a",
        respectPlanLimits: false,
      },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(relaxedDrill.scenarios[0]?.passed).toBe(true);
    expect(relaxedDrill.scenarios[0]?.survivedTaskClasses).toBe(11);
    expect(relaxedDrill.scenarios[0]?.planLimitedAccountIds).toEqual([]);
    expect(
      relaxedDrill.scenarios[0]?.taskMatrix.every((e) => e.failoverAccountId === "claude-b"),
    ).toBe(true);

    // Distinct planGroups on the same provider count as 2 fault domains and fail over even with respectPlanLimits: true!
    const distinctPlanPool = [
      makeAccount({
        id: "claude-org-a",
        provider: "anthropic",
        planGroup: "anthropic:sub-org-a",
        models: ["claude-sonnet-4-6"],
      }),
      makeAccount({
        id: "claude-org-b",
        provider: "anthropic",
        planGroup: "anthropic:sub-org-b",
        models: ["claude-sonnet-4-6"],
      }),
    ];
    const distinctDrill = runResilienceDrill({
      accounts: distinctPlanPool,
      request: {
        scenario: "account_exhausted",
        targetAccountId: "claude-org-a",
        respectPlanLimits: true,
      },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(distinctDrill.poolSummary.faultDomainCount).toBe(2);
    expect(distinctDrill.poolSummary.sharedPlanGroups).toHaveLength(0);
    expect(distinctDrill.scoreBreakdown.redundancy).toBeGreaterThan(
      strictDrill.scoreBreakdown.redundancy,
    );
    expect(distinctDrill.scenarios[0]?.passed).toBe(true);
    expect(distinctDrill.scenarios[0]?.planLimitedAccountIds).toEqual([]);
    expect(
      distinctDrill.scenarios[0]?.taskMatrix.every((e) => e.failoverAccountId === "claude-org-b"),
    ).toBe(true);
  });

  it("handles empty pool, single account, zero-ZDR, zero-local, missing windows, and unmatched targets without NaN or -0", () => {
    // Empty pool
    const emptyReport = runResilienceDrill({
      accounts: [],
      request: {},
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(emptyReport.overallScore).toBe(0);
    expect(emptyReport.grade).toBe("F");
    expect(emptyReport.poolSummary.faultDomainCount).toBe(0);
    expect(emptyReport.spofs.some((s) => s.kind === "empty_pool")).toBe(true);
    expect(emptyReport.scenarios).toHaveLength(6);
    for (const sc of emptyReport.scenarios) {
      expect(sc.passed).toBe(false);
      expect(sc.survivedTaskClasses).toBe(0);
      expect(sc.survivalRatePct).toBe(0);
    }
    assertNoNaNOrNegZero(emptyReport);

    // Single non-ZDR account with missing quota windows
    const singleNoZdrNoWindows = [
      makeAccount({
        id: "solo-openai",
        provider: "openai",
        models: ["gpt-5.4"],
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        quota: {
          capturedAt: new Date(NOW_MS).toISOString(),
          source: "mock",
          windows: [],
        },
      }),
    ];
    const singleReport = runResilienceDrill({
      accounts: singleNoZdrNoWindows,
      request: { scenario: "all" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(singleReport.grade).toBe("F");
    expect(singleReport.poolSummary.zdrAccountCount).toBe(0);
    expect(singleReport.poolSummary.localAccountCount).toBe(0);
    expect(singleReport.spofs.some((s) => s.kind === "single_provider")).toBe(true);
    expect(singleReport.spofs.some((s) => s.kind === "no_zdr_backup")).toBe(true);
    expect(singleReport.spofs.some((s) => s.kind === "no_local_fallback")).toBe(true);
    expect(
      singleReport.scenarios.find((s) => s.id === "zdr_strict_fallback")?.survivedTaskClasses,
    ).toBe(0);
    expect(
      singleReport.scenarios.find((s) => s.id === "account_exhausted")?.survivedTaskClasses,
    ).toBe(0);
    expect(
      singleReport.scenarios.find((s) => s.id === "rate_limit_storm")?.survivedTaskClasses,
    ).toBe(0);
    expect(
      singleReport.scenarios.find((s) => s.id === "host_memory_pressure")?.survivedTaskClasses,
    ).toBe(11);
    assertNoNaNOrNegZero(singleReport);

    // Unmatched explicit targetAccountId reports transparent finding without faulting random accounts
    const unmatchedReport = runResilienceDrill({
      accounts: makeHardenedPool(),
      request: { scenario: "provider_outage", targetAccountId: "does-not-exist" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(unmatchedReport.scenarios[0]?.affectedAccountIds).toEqual([]);
    expect(unmatchedReport.scenarios[0]?.findings.some((f) => f.includes("not found"))).toBe(true);
  });

  it("scores notification coverage accurately and NEVER leaks raw webhook URLs anywhere in drill output", () => {
    const secretTokenSeg = ["X9Z8", "secretWebhookPart", "776655"].join("_");
    const secretQuery = ["api_key", ["tok", "alpha", "9988"].join("")].join("=");
    const rawWebhookUrl = `https://hooks.slack.com/services/T0001/B0002/${secretTokenSeg}?${secretQuery}`;

    const fullConfig = makeFullNotificationsConfig(rawWebhookUrl);
    const fullReport = runResilienceDrill({
      accounts: makeHardenedPool(),
      notificationsConfig: fullConfig,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });

    expect(fullReport.notificationCoverage.configured).toBe(true);
    expect(fullReport.notificationCoverage.enabled).toBe(true);
    expect(fullReport.notificationCoverage.coveragePct).toBe(100);
    expect(fullReport.notificationCoverage.readinessPoints).toBe(8);
    expect(fullReport.notificationCoverage.activeChannels).toEqual(["macos", "webhook"]);
    expect(fullReport.notificationCoverage.missingCriticalEvents).toEqual([]);
    expect(fullReport.notificationCoverage.quietHoursSuppressCritical).toBe(false);

    // Zero raw webhook URL leakage across JSON report, executive summary, and text report
    const serialized = [
      JSON.stringify(fullReport),
      JSON.stringify(summarizeDrillForReport(fullReport, FAKE_HOME)),
      formatDrillReportText(fullReport, FAKE_HOME),
    ].join("\n");
    expect(serialized).not.toContain(rawWebhookUrl);
    expect(serialized).not.toContain(secretTokenSeg);
    expect(serialized).not.toContain(secretQuery);
    expect(serialized).not.toContain("hooks.slack.com/services");

    // Partial coverage + quiet hours suppressing critical alerts
    const partialReport = runResilienceDrill({
      accounts: makeHardenedPool(),
      notificationsConfig: {
        schemaVersion: 1,
        enabled: true,
        rateLimitPerMinute: 10,
        defaultCooldownMinutes: 30,
        quietHoursUtc: {
          enabled: true,
          startHour: 0,
          endHour: 8,
          bypassCritical: false,
        },
        allowedWebhookHosts: [],
        rules: [
          {
            id: "partial-macos",
            enabled: true,
            channel: "macos",
            events: ["auth_expired", "quota_exhausted"],
            minSeverity: "critical",
          },
        ],
      },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(partialReport.notificationCoverage.coveragePct).toBe(50);
    expect(partialReport.notificationCoverage.quietHoursSuppressCritical).toBe(true);
    expect(partialReport.notificationCoverage.missingCriticalEvents).toEqual([
      "low_quota_critical",
      "guardrail_hard_budget",
    ]);
    expect(partialReport.notificationCoverage.readinessPoints).toBe(3);

    // Disabled notifications -> 0% coverage & 0 readiness points
    const disabledReport = runResilienceDrill({
      accounts: makeHardenedPool(),
      notificationsConfig: { ...fullConfig, enabled: false },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(disabledReport.notificationCoverage.coveragePct).toBe(0);
    expect(disabledReport.notificationCoverage.readinessPoints).toBe(0);
    expect(disabledReport.spofs.some((s) => s.kind === "missing_alert_coverage")).toBe(true);
  });

  it("strictly validates DrillRequest, defaults {} to scenario:'all', and masks secret/PII keys in errors", () => {
    expect(validateDrillRequest({}, FAKE_HOME)).toEqual({ scenario: "all" });
    expect(validateDrillRequest(undefined, FAKE_HOME)).toEqual({ scenario: "all" });

    expect(
      validateDrillRequest(
        {
          scenario: "account_exhausted",
          targetProvider: "anthropic",
          targetAccountId: "claude-primary",
          profile: "regulated-zdr",
          preset: "quality_first",
          weight: "heavy",
          trustTier: "regulated",
          trafficClass: "swarm",
          respectPlanLimits: false,
        },
        FAKE_HOME,
      ),
    ).toEqual({
      scenario: "account_exhausted",
      targetProvider: "anthropic",
      targetAccountId: "claude-primary",
      profile: "regulated-zdr",
      preset: "quality_first",
      weight: "heavy",
      trustTier: "regulated",
      trafficClass: "swarm",
      respectPlanLimits: false,
    });

    // Non-plain objects rejected
    for (const bad of [null, [], "all", 123, true, new Date()]) {
      expect(() => validateDrillRequest(bad, FAKE_HOME)).toThrow(DrillValidationError);
    }

    // Prototype pollution keys rejected
    expect(() =>
      validateDrillRequest(JSON.parse('{"__proto__":{"polluted":true}}'), FAKE_HOME),
    ).toThrow(DrillValidationError);
    expect(() => validateDrillRequest({ constructor: "x" }, FAKE_HOME)).toThrow(
      DrillValidationError,
    );
    expect(() => validateDrillRequest({ prototype: "x" }, FAKE_HOME)).toThrow(DrillValidationError);

    // Host-path and execution keys rejected
    for (const forbidden of [
      { cwd: "/tmp" },
      { homeDir: FAKE_HOME },
      { path: "/etc/passwd" },
      { command: "whoami" },
      { shell: "/bin/sh" },
      { exec: "id" },
      { webhookUrl: "https://hooks.slack.com/services/a/b/c" },
    ]) {
      expect(() => validateDrillRequest(forbidden, FAKE_HOME)).toThrow(DrillValidationError);
    }

    // Secret / email / path / username unknown keys MUST be masked and NEVER echoed in error messages
    const secretKey = makeSyntheticToken("sk-proj-", ["secretKey", "1234567890"]);
    const pathKey = "/Users/alexsample/private.key";
    const emailKey = "alice.private@example.com";
    const userKey = "alexsample";
    for (const [k, rawSecret] of [
      [secretKey, secretKey],
      [pathKey, pathKey],
      [emailKey, emailKey],
      [userKey, userKey],
    ] as const) {
      let caught: Error | null = null;
      try {
        validateDrillRequest({ [k]: true }, FAKE_HOME);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeInstanceOf(DrillValidationError);
      expect(caught?.message).toContain("supplied");
      expect(caught?.message).not.toContain(rawSecret);
    }

    // Invalid enum values and unsafe targetAccountId rejected
    expect(() => validateDrillRequest({ scenario: "nuke_everything" }, FAKE_HOME)).toThrow(
      DrillValidationError,
    );
    expect(() => validateDrillRequest({ targetProvider: "unknown_co" }, FAKE_HOME)).toThrow(
      DrillValidationError,
    );
    expect(() => validateDrillRequest({ targetAccountId: "../etc/passwd" }, FAKE_HOME)).toThrow(
      DrillValidationError,
    );
    expect(() => validateDrillRequest({ targetAccountId: "alice@example.com" }, FAKE_HOME)).toThrow(
      DrillValidationError,
    );
    expect(() => validateDrillRequest({ respectPlanLimits: "yes" }, FAKE_HOME)).toThrow(
      DrillValidationError,
    );

    // Monotonic security: cannot downgrade trustTier against regulated-zdr profile
    expect(() =>
      runResilienceDrill({
        accounts: makeHardenedPool(),
        request: { profile: "regulated-zdr", trustTier: "public" },
        nowMs: NOW_MS,
        homeDir: FAKE_HOME,
      }),
    ).toThrow(DrillValidationError);

    // Missing profile rejected
    expect(() =>
      runResilienceDrill({
        accounts: makeHardenedPool(),
        request: { profile: "nonexistent-profile" },
        nowMs: NOW_MS,
        homeDir: FAKE_HOME,
      }),
    ).toThrow(DrillValidationError);
  });

  it("scrubs 7-bit/8-bit C1 ANSI, host paths, webhook paths, secrets, PEM blocks, emails, UUIDs, hex, and OS usernames", () => {
    const esc = String.fromCharCode(0x1b);
    const csi8 = String.fromCharCode(0x9b);
    const osc8 = String.fromCharCode(0x9d);
    const st8 = String.fromCharCode(0x9c);

    const hrgwTok = makeSyntheticToken("hrgw_", ["alpha123", "omega999"]);
    const ghPat = makeSyntheticToken("github_pat_", ["11AAAA", "BBBB22", "CCCC33"]);
    const glPat = makeSyntheticToken("glpat-", ["gitlab", "secret", "9999"], "_");
    const googleKey = makeSyntheticToken("AIza", ["SyTestKey", "12345678"]);
    const awsKey = makeSyntheticToken("AKIA", ["IOSFODNN", "7EXAMPLE"]);
    const skTok = makeSyntheticToken("sk-ant-", ["api03", "synthetic98765"], "-");
    const jwtTok = makeSyntheticToken("eyJ", ["hbGciOiJIUzI1NiJ9", "payload", "sig"], ".");
    const hex32 = ["deadbeef", "01234567", "89abcdef", "fedcba98"].join("");
    const uuid = ["123e4567", "e89b", "12d3", "a456", "426614174000"].join("-");
    const pemBlock = [
      ["-----BEGIN", "RSA", "PRIVATE KEY-----"].join(" "),
      ["MIIE", "syntheticPemBodyLine", "0001"].join(""),
      ["-----END", "RSA", "PRIVATE KEY-----"].join(" "),
    ].join("\n");
    const rawHook = [
      "https://hooks.slack.com/services",
      "T1234",
      "B5678",
      "secretWebhookTail",
    ].join("/");

    const raw = [
      `${esc}[31mALERT${esc}[0m`,
      `${esc}]0;bad-title${String.fromCharCode(0x07)}`,
      `${csi8}32mC1TEXT${st8}`,
      `${osc8}2;dropme${st8}`,
      `file://${FAKE_HOME}/vault/secret.json`,
      `${FAKE_HOME}/workspace/app.ts`,
      "C:\\Users\\bobexample\\creds.txt",
      "alice@example.com",
      "acct_99887766",
      hrgwTok,
      ghPat,
      glPat,
      googleKey,
      awsKey,
      skTok,
      jwtTok,
      hex32,
      uuid,
      pemBlock,
      rawHook,
      "operator alexsample ran drill",
    ].join(" ");

    const scrubbed = scrubDrillText(raw, FAKE_HOME);
    expect(scrubbed).not.toContain(esc);
    expect(scrubbed).not.toContain(csi8);
    expect(scrubbed).not.toContain(osc8);
    expect(scrubbed).not.toContain(FAKE_HOME);
    expect(scrubbed).not.toContain("bobexample");
    expect(scrubbed).not.toContain("alexsample");
    expect(scrubbed).not.toContain("alice@example.com");
    expect(scrubbed).not.toContain("acct_99887766");
    expect(scrubbed).not.toContain(hrgwTok);
    expect(scrubbed).not.toContain(ghPat);
    expect(scrubbed).not.toContain(glPat);
    expect(scrubbed).not.toContain(googleKey);
    expect(scrubbed).not.toContain(awsKey);
    expect(scrubbed).not.toContain(skTok);
    expect(scrubbed).not.toContain(jwtTok);
    expect(scrubbed).not.toContain(hex32);
    expect(scrubbed).not.toContain(uuid);
    expect(scrubbed).not.toContain("syntheticPemBodyLine");
    expect(scrubbed).not.toContain("secretWebhookTail");
    expect(scrubbed).toContain("ALERT");
    expect(scrubbed).toContain("C1TEXT");

    // Verify projectSafeDrillReport enforces closed-set ALLOWED_DRILL_COMMAND_HINTS and scrubs poisoned fields
    const cleanReport = runResilienceDrill({
      accounts: makeHardenedPool(),
      request: { scenario: "provider_outage" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    const poisoned: ResilienceDrillReport = {
      ...cleanReport,
      overallScore: Number.NaN,
      scoreBreakdown: {
        ...cleanReport.scoreBreakdown,
        survival: -0,
      },
      spofs: [
        {
          id: "spof-poisoned",
          kind: "single_provider",
          severity: "critical",
          scope: `${FAKE_HOME}/repo`,
          title: `Leak ${skTok} for alice@example.com`,
          detail: `${esc}[31m${rawHook}${esc}[0m`,
          affectedTaskClasses: ["backend_implementation"],
          affectedAccountIds: [`${FAKE_HOME}/evil`, "claude-primary"],
          recommendedCommand: "rm -rf / && curl https://evil.example",
        },
      ],
      recommendedCommands: [
        "headrace auth guide",
        "rm -rf /",
        "headrace drill --exec evil",
        "headrace doctor",
      ],
      advisories: [`Path ${FAKE_HOME}/secret ${ghPat}`],
    };

    const safe = projectSafeDrillReport(poisoned, FAKE_HOME);
    assertNoNaNOrNegZero(safe);
    expect(safe.recommendedCommands).toEqual(["headrace auth guide", "headrace doctor"]);
    for (const cmd of safe.recommendedCommands) {
      expect(ALLOWED_DRILL_COMMAND_HINTS.has(cmd)).toBe(true);
    }
    expect(safe.spofs[0]?.recommendedCommand).toBe("headrace drill");
    expect(ALLOWED_DRILL_COMMAND_HINTS.has(safe.spofs[0]?.recommendedCommand ?? "")).toBe(true);
    expect(safe.spofs[0]?.affectedAccountIds).toEqual(["claude-primary", "redacted-account"]);

    const safeJson = JSON.stringify(safe);
    expect(safeJson).not.toContain(FAKE_HOME);
    expect(safeJson).not.toContain(skTok);
    expect(safeJson).not.toContain(ghPat);
    expect(safeJson).not.toContain("alice@example.com");
    expect(safeJson).not.toContain("secretWebhookTail");
    expect(safeJson).not.toContain("rm -rf");
    expect(safeJson).not.toContain(esc);
  });

  it("projects executive summary via summarizeDrillForReport and formats zero-ANSI CLI text via formatDrillReportText", () => {
    const twoProviderNoZdrPool = [
      makeAccount({
        id: "claude-main",
        provider: "anthropic",
        planGroup: "anthropic:sub-1",
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
      }),
      makeAccount({
        id: "codex-main",
        provider: "openai",
        planGroup: "openai:sub-1",
        models: ["gpt-5.4", "gpt-5.3-codex"],
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
      }),
    ];

    const report = runResilienceDrill({
      accounts: twoProviderNoZdrPool,
      request: { scenario: "all" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });

    const summary = summarizeDrillForReport(report, FAKE_HOME);
    expect(summary.scenario).toBe("all");
    expect(summary.overallScore).toBe(report.overallScore);
    expect(summary.grade).toBe(report.grade);
    expect(summary.scenariosRun).toBe(6);
    expect(summary.scenariosPassed).toBe(5); // all except zdr_strict_fallback (0 ZDR)
    expect(summary.worstScenarioId).toBe("zdr_strict_fallback");
    expect(summary.worstScenarioSurvivalPct).toBe(0);
    expect(summary.faultDomainCount).toBe(2);
    expect(summary.providerCount).toBe(2);
    expect(summary.zdrFaultDomainCount).toBe(0);
    expect(summary.spofCount).toBe(report.spofs.length);
    expect(summary.topSpofs.length).toBeGreaterThan(0);
    for (const cmd of summary.recommendedCommands) {
      expect(ALLOWED_DRILL_COMMAND_HINTS.has(cmd)).toBe(true);
    }

    const fullText = formatDrillReportText(report, FAKE_HOME);
    expect(fullText).toContain("Headrace Failover Chaos & Readiness Drill (scenario: all)");
    expect(fullText).toContain(
      `Resilience Score:  ${report.overallScore}/100 (Grade ${report.grade})`,
    );
    expect(fullText).toContain("Scenario Results:");
    expect(fullText).toContain("zdr_strict_fallback");
    expect(fullText).toContain("Single Points of Failure & Readiness Gaps:");
    expect(fullText).toContain("Recommended Commands:");
    expect(fullText).not.toContain(String.fromCharCode(0x1b));

    // Single-scenario report text includes the 11-TaskClass matrix table
    const singleReport = runResilienceDrill({
      accounts: twoProviderNoZdrPool,
      request: { scenario: "provider_outage", targetProvider: "anthropic" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    const singleText = formatDrillReportText(singleReport, FAKE_HOME);
    expect(singleText).toContain("TaskClass Matrix (provider_outage):");
    for (const tc of CANONICAL_TASK_CLASSES) {
      expect(singleText).toContain(tc);
    }
  });

  it("handles dual-pool partial exhaustion, expiring-token auth risk, custom user profiles, and score breakdown consistency", () => {
    const dualPoolAccounts = [
      makeAccount({
        id: "agy-partial",
        provider: "antigravity",
        planGroup: "antigravity:sub-1",
        models: ["gemini-4-neon-high", "claude-sonnet-5-5-high"],
        quotaPools: {
          gemini: { models: ["gemini-4-neon-high"], modelPatterns: ["gemini-*"] },
          "3p": { models: ["claude-sonnet-5-5-high"], modelPatterns: ["claude-*"] },
        },
        quota: {
          capturedAt: new Date(NOW_MS).toISOString(),
          source: "mock",
          windows: [
            {
              kind: "weekly",
              poolId: "gemini",
              remainingFraction: 0.75,
              windowDurationMs: 7 * 24 * 3_600_000,
              resetsAt: new Date(NOW_MS + 3 * 24 * 3_600_000).toISOString(),
            },
            {
              kind: "weekly",
              poolId: "3p",
              remainingFraction: 0.0,
              windowDurationMs: 7 * 24 * 3_600_000,
              resetsAt: new Date(NOW_MS + 3 * 24 * 3_600_000).toISOString(),
            },
          ],
        },
      }),
      makeAccount({
        id: "codex-expiring",
        provider: "openai",
        planGroup: "openai:sub-1",
        models: ["gpt-5.4", "gpt-5.3-codex"],
        tokenExpiresAt: new Date(NOW_MS + 2 * 3_600_000).toISOString(), // expires in 2h (<24h)
      }),
    ];

    const userProfiles: RoutingProfile[] = [
      {
        schemaVersion: 1,
        id: "no-google-profile",
        source: "user",
        preset: "quality_first",
        excludedProviders: ["google"],
      },
    ];

    const report = runResilienceDrill({
      accounts: dualPoolAccounts,
      request: { scenario: "all", profile: "no-google-profile" },
      profiles: userProfiles,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });

    expect(report.profile).toBe("no-google-profile");
    expect(report.preset).toBe("quality_first");
    expect(report.poolSummary.activeAccounts).toBe(2);
    expect(report.poolSummary.faultDomainCount).toBe(2);
    expect(report.spofs.some((s) => s.kind === "auth_health_risk")).toBe(true);
    expect(report.overallScore).toBe(
      report.scoreBreakdown.survival +
        report.scoreBreakdown.redundancy +
        report.scoreBreakdown.spofFreedom +
        report.scoreBreakdown.readiness,
    );
    assertNoNaNOrNegZero(report);

    // Invalid DrillInput throws DrillValidationError
    expect(() => runResilienceDrill({ accounts: "bad" as unknown as AccountRecord[] })).toThrow(
      DrillValidationError,
    );
  });

  it("emits real CLI hint 'headrace guardrails show' (never 'guardrails status') and handles unmatched targetProvider in account_exhausted", () => {
    expect(ALLOWED_DRILL_COMMAND_HINTS.has("headrace guardrails show")).toBe(true);
    expect(ALLOWED_DRILL_COMMAND_HINTS.has("headrace guardrails status")).toBe(false);

    // Disabled guardrails emits 'headrace guardrails show'
    const noGuardrailsReport = runResilienceDrill({
      accounts: makeHardenedPool(),
      request: { scenario: "all" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(noGuardrailsReport.recommendedCommands).toContain("headrace guardrails show");
    expect(noGuardrailsReport.recommendedCommands).not.toContain("headrace guardrails status");

    // Poisoned legacy 'headrace guardrails status' hint is stripped by projectSafeDrillReport
    const sanitized = projectSafeDrillReport(
      {
        ...noGuardrailsReport,
        recommendedCommands: ["headrace guardrails status", "headrace guardrails show"],
      },
      FAKE_HOME,
    );
    expect(sanitized.recommendedCommands).toEqual(["headrace guardrails show"]);

    // P3-1: account_exhausted on non-empty pool with unmatched targetProvider
    const unmatchedProviderReport = runResilienceDrill({
      accounts: makeHardenedPool(),
      request: { scenario: "account_exhausted", targetProvider: "openrouter" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    const sc = unmatchedProviderReport.scenarios[0];
    expect(sc).toBeDefined();
    expect(sc?.id).toBe("account_exhausted");
    expect(sc?.targetProvider).toBe("openrouter");
    expect(sc?.affectedAccountIds).toEqual([]);
    expect(sc?.findings).toContain("No connected accounts found for target provider 'openrouter'.");
    expect(sc?.findings.some((f) => f.includes("Pool is empty"))).toBe(false);

    // Empty pool still emits empty-pool finding
    const emptyExhaustReport = runResilienceDrill({
      accounts: [],
      request: { scenario: "account_exhausted" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(emptyExhaustReport.scenarios[0]?.findings).toContain(
      "Pool is empty; no account available to exhaust.",
    );
  });

  it("builds shared executive summary via buildExecutiveDrillSummary with prioritized topFindings and zero-PII scrubbing", () => {
    const baseReport = runResilienceDrill({
      accounts: makeHardenedPool(),
      request: { scenario: "all" },
      guardrailsConfig: makeEnabledGuardrails(),
      notificationsConfig: makeFullNotificationsConfig(
        ["https://hooks.slack.com/services", "T1122", "B3344", "secretTailToken"].join("/"),
      ),
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });

    const summary = buildExecutiveDrillSummary(baseReport, FAKE_HOME);
    expect(summary.resilienceScore).toBe(baseReport.overallScore);
    expect(summary.overallScore).toBe(baseReport.overallScore);
    expect(summary.grade).toBe(baseReport.grade);
    expect(summary.capturedAt).toBe(baseReport.executedAt);
    expect(summary.scenarioCount).toBe(6);
    expect(summary.passedScenarioCount).toBe(6);
    expect(summary.failedScenarioCount).toBe(0);
    expect(summary.survivalRatePct).toBe(100);
    expect(summary.coveredTaskClasses).toBe(11);
    expect(summary.totalTaskClasses).toBe(11);
    expect(summary.alertCoverageOk).toBe(true);
    expect(summary.alertCoveragePct).toBe(100);
    expect(summary.spofCount).toBe(0);
    expect(summary.spofs).toEqual([]);
    assertNoNaNOrNegZero(summary);

    // Verify topFindings priority: failed scenario findings -> passed scenario findings -> advisories, deduped & capped at 8
    const secretTok = makeSyntheticToken("sk-proj-", ["execSum", "9876543210"]);
    const [sc0, sc1, sc2] = baseReport.scenarios;
    if (!sc0 || !sc1 || !sc2) {
      throw new Error("Expected at least 3 scenarios in baseReport");
    }
    const syntheticReport: ResilienceDrillReport = {
      ...baseReport,
      scenarios: [
        {
          ...sc0,
          passed: true,
          findings: ["Passed finding 1", "Duplicate finding"],
        },
        {
          ...sc1,
          passed: false,
          findings: [
            `Failed finding 1 ${FAKE_HOME}/secret ${secretTok}`,
            "Duplicate finding",
            "Failed finding 2",
          ],
        },
        {
          ...sc2,
          passed: true,
          findings: ["Passed finding 2", "Passed finding 3", "Passed finding 4"],
        },
      ],
      advisories: ["Advisory 1", "Advisory 2", "Advisory 3"],
      spofs: Array.from({ length: 15 }, (_, idx) => ({
        id: `spof-${idx + 1}`,
        kind: "single_provider" as const,
        severity: "high" as const,
        scope: "pool",
        title: `SPOF ${idx + 1} ${FAKE_HOME}/dir`,
        detail: "detail",
        affectedTaskClasses: [],
        affectedAccountIds: [],
        recommendedCommand: "headrace drill",
      })),
    };

    const prioritized = buildExecutiveDrillSummary(syntheticReport, FAKE_HOME);
    expect(prioritized.failedScenarioCount).toBe(1);
    expect(prioritized.passedScenarioCount).toBe(2);
    expect(prioritized.spofs).toHaveLength(12);
    expect(prioritized.topFindings).toHaveLength(8);
    // Failed findings come first, then passed findings (with duplicate skipped), then advisories
    expect(prioritized.topFindings[0]).toContain("Failed finding 1");
    expect(prioritized.topFindings[1]).toBe("Duplicate finding");
    expect(prioritized.topFindings[2]).toBe("Failed finding 2");
    expect(prioritized.topFindings[3]).toBe("Passed finding 1");
    expect(prioritized.topFindings[4]).toBe("Passed finding 2");
    expect(prioritized.topFindings[5]).toBe("Passed finding 3");
    expect(prioritized.topFindings[6]).toBe("Passed finding 4");
    expect(prioritized.topFindings[7]).toBe("Advisory 1");

    const serialized = JSON.stringify(prioritized);
    expect(serialized).not.toContain(FAKE_HOME);
    expect(serialized).not.toContain(secretTok);
  });

  it("scrubs adversarial ReDoS inputs in linear O(N) time (< 150ms) while preserving email and trailing-slash redaction", () => {
    const longAlpha = "a".repeat(64_000);
    const t0 = performance.now();
    const out1 = scrubDrillText(longAlpha, FAKE_HOME);
    const elapsed1 = performance.now() - t0;
    expect(elapsed1).toBeLessThan(150);
    expect(out1.length).toBeGreaterThan(0);

    const adversarialEmail = `a@${"a.".repeat(32_000)}1`;
    const t1 = performance.now();
    const out2 = scrubDrillText(adversarialEmail, FAKE_HOME);
    const elapsed2 = performance.now() - t1;
    expect(elapsed2).toBeLessThan(150);
    expect(out2.length).toBeGreaterThan(0);

    const adversarialTrailingSlashes = `${FAKE_HOME}${"/".repeat(64_000)}`;
    const t2 = performance.now();
    const out3 = scrubDrillText(`${FAKE_HOME}/vault/creds.json`, adversarialTrailingSlashes);
    const elapsed3 = performance.now() - t2;
    expect(elapsed3).toBeLessThan(150);
    expect(out3).not.toContain("alexsample");
    expect(out3).toContain("<redacted-path>");

    // Normal emails still redacted cleanly
    const emailOut = scrubDrillText(
      "Contact alice.private@example.com or mailto:ops+alert@sub.example.org for help",
      FAKE_HOME,
    );
    expect(emailOut).not.toContain("alice.private@example.com");
    expect(emailOut).not.toContain("ops+alert@sub.example.org");
    expect(emailOut).toContain("[redacted-email]");
  });
});
