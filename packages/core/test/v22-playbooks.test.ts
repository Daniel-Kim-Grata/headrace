import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthHealthSupervisorReport } from "../src/authHealth.js";
import type { ResilienceDrillReport } from "../src/drill.js";
import type { EfficiencyReport } from "../src/efficiency.js";
import type { ForecastReport } from "../src/forecast.js";
import { loadGuardrailsConfig, saveGuardrailsConfig } from "../src/guardrails.js";
import {
  MAX_NOTIFICATION_RULES,
  type NotificationsConfig,
  loadNotificationsConfig,
  saveNotificationsConfig,
} from "../src/notifications.js";
import {
  ALLOWED_PLAYBOOK_COMMAND_HINTS,
  PLAYBOOK_BURN_FAST_DEFAULT_RESERVE_FLOOR_PCT,
  PLAYBOOK_BURN_FAST_PROVIDER_RESERVE_FLOOR_PCT,
  PLAYBOOK_EXHAUSTED_PROVIDER_RESERVE_FLOOR_PCT,
  PLAYBOOK_FAILOVER_ALERT_RULE_ID,
  PLAYBOOK_IDS,
  type PlaybookApplyResult,
  PlaybookError,
  type PlaybookEvaluationInput,
  type PlaybookPreview,
  type PlaybooksOverview,
  applyPlaybook,
  assertValidPlaybookId,
  evaluatePlaybooks,
  formatPlaybookPreviewText,
  formatPlaybooksText,
  isPlaybookId,
  listPlaybookDefinitions,
  previewPlaybook,
  projectSafePlaybookApplyResult,
  projectSafePlaybookOverview,
  projectSafePlaybookPreview,
  scrubPlaybookText,
} from "../src/playbooks.js";
import { HeadraceStore } from "../src/store.js";
import type { AccountRecord, GuardrailsConfig } from "../src/types.js";
import { withVaultLock } from "../src/vaultLock.js";

const NOW_MS = Date.parse("2026-12-31T12:00:00.000Z");
const FAKE_HOME = "/Users/alexsample";
const tempDirs: string[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v22-playbooks-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

function joinChunks(chunks: readonly string[], sep = ""): string {
  return chunks.join(sep);
}

function makeSlackWebhookUrl(tag = "hookA"): string {
  return joinChunks(
    ["https://hooks", ".slack.com", "/services/", "T11223344/", "B55667788/", "tok_", tag, "_9988"],
    "",
  );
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

function hasUnexpectedControlChar(value: string, allowNewlines = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (allowNewlines && code === 0x0a) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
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

function makeAccount(overrides: Partial<AccountRecord> & { id: string }): AccountRecord {
  const burstResetsAt = new Date(NOW_MS + 3.5 * 3_600_000).toISOString();
  const weeklyResetsAt = new Date(NOW_MS + 3.5 * 24 * 3_600_000).toISOString();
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
          remainingFraction: 0.7,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: burstResetsAt,
        },
        {
          kind: "weekly",
          remainingFraction: 0.52,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: weeklyResetsAt,
        },
      ],
    },
    ...overrides,
  };
}

function makeHardenedHealthyAccounts(): AccountRecord[] {
  return [
    makeAccount({
      id: "claude-primary",
      label: "Claude Primary",
      provider: "anthropic",
      planGroup: "anthropic:sub-alpha",
      models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
    }),
    makeAccount({
      id: "codex-primary",
      label: "Codex Primary",
      provider: "openai",
      planName: "ChatGPT Pro",
      planGroup: "openai:sub-beta",
      models: ["gpt-5.4", "gpt-5.3-codex", "gpt-5-mini"],
    }),
    makeAccount({
      id: "gemini-primary",
      label: "Gemini Primary",
      provider: "google",
      planName: "Gemini Ultra",
      planGroup: "google:sub-gamma",
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    }),
    makeAccount({
      id: "ollama-local",
      label: "Local Ollama",
      provider: "local",
      planName: "Local Free",
      billingKind: "local_free",
      models: ["qwen3-coder-local"],
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [],
      },
    }),
  ];
}

function makeFullCoveredNotificationsConfig(webhookUrl: string): NotificationsConfig {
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
        events: ["auth_expired", "quota_exhausted"],
        minSeverity: "warning",
      },
      {
        id: "slack-ops",
        enabled: true,
        channel: "webhook",
        events: ["low_quota_critical", "guardrail_hard_budget"],
        minSeverity: "critical",
        webhookUrl,
        webhookFormat: "slack_text",
      },
    ],
  };
}

function makeBurningAccounts(): AccountRecord[] {
  return [
    makeAccount({
      id: "claude-burn",
      label: "Claude Burn",
      provider: "anthropic",
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.14,
            windowDurationMs: 7 * 24 * 3_600_000,
            // 5.5 days still left after burning 86% -> strongly burning_fast
            resetsAt: new Date(NOW_MS + 5.5 * 24 * 3_600_000).toISOString(),
          },
        ],
      },
    }),
    makeAccount({
      id: "codex-exhausted",
      label: "Codex Exhausted",
      provider: "openai",
      planName: "ChatGPT Plus",
      health: "throttled_weekly",
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.01,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: new Date(NOW_MS + 4 * 24 * 3_600_000).toISOString(),
          },
        ],
      },
    }),
  ];
}

function makeMockEfficiencyReport(overrides?: Partial<EfficiencyReport>): EfficiencyReport {
  return {
    schemaVersion: 1,
    generatedAt: new Date(NOW_MS).toISOString(),
    hours: 24,
    totals: {
      turns: 20,
      inputTokens: 100_000,
      outputTokens: 12_000,
      cacheReadTokens: 20_000,
      cacheCreationTokens: 30_000,
      totalPromptInputTokens: 150_000,
      cacheHitPct: 13.3,
      grossCacheSavingsUsd: 0.2,
      cacheCreationOverheadUsd: 0.55,
      netCacheSavingsUsd: -0.35,
      estimatedUncachedWasteUsd: 2.4,
    },
    byProvider: [],
    byRepo: [],
    stickyRouting: {
      windowMs: 24 * 3_600_000,
      evaluatedRequests: 12,
      stickyHits: 6,
      stickySwitches: 4,
      stickyMisses: 2,
      hitRatePct: 50,
      recentSwitches: [],
    },
    hotspots: [
      {
        kind: "repo",
        label: "repo-alpha",
        providers: ["anthropic", "openai"],
        switches: 4,
        turns: 12,
        cacheHitPct: 18,
        detail: "Switched between Anthropic and OpenAI mid-session.",
      },
    ],
    advisories: [
      {
        code: "low_cache_hit_rate",
        severity: "warn",
        message: "Cache hit rate dropped below 20%.",
      },
    ],
    ...overrides,
  };
}

function expectPlaybookError(fn: () => unknown, statusCode: 400 | 404 | 409): PlaybookError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(PlaybookError);
    const pbErr = err as PlaybookError;
    expect(pbErr.statusCode).toBe(statusCode);
    return pbErr;
  }
  throw new Error(`Expected PlaybookError(${statusCode}) but no error was thrown.`);
}

async function expectPlaybookErrorAsync(
  fn: () => Promise<unknown>,
  statusCode: 400 | 404 | 409,
): Promise<PlaybookError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(PlaybookError);
    const pbErr = err as PlaybookError;
    expect(pbErr.statusCode).toBe(statusCode);
    return pbErr;
  }
  throw new Error(`Expected PlaybookError(${statusCode}) but promise resolved.`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2.2.0 Phase 1C — Core Operational Playbooks Engine", () => {
  it("exports closed 6-playbook catalog, cloned definitions, and strict ID validation (400 vs 404)", () => {
    expect(PLAYBOOK_IDS).toEqual([
      "drain_expiring_surplus",
      "mitigate_burn_fast",
      "remediate_auth_expiry",
      "close_failover_spof",
      "reclaim_rollover_waste",
      "boost_cache_efficiency",
    ]);

    const defs = listPlaybookDefinitions();
    expect(defs.map((d) => d.id)).toEqual([...PLAYBOOK_IDS]);
    expect(defs.filter((d) => d.actionMode === "safe_config").map((d) => d.id)).toEqual([
      "mitigate_burn_fast",
      "close_failover_spof",
    ]);
    expect(defs.find((d) => d.id === "remediate_auth_expiry")?.actionMode).toBe("manual");

    // Mutating returned definitions must not mutate internal catalog
    if (defs[0]) {
      defs[0].title = "Tampered";
      defs[0].defaultCommands.push("rm -rf /");
    }
    const freshDefs = listPlaybookDefinitions();
    expect(freshDefs[0]?.title).not.toBe("Tampered");
    expect(freshDefs[0]?.defaultCommands).not.toContain("rm -rf /");

    // isPlaybookId
    for (const id of PLAYBOOK_IDS) {
      expect(isPlaybookId(id)).toBe(true);
      expect(assertValidPlaybookId(id, FAKE_HOME)).toBe(id);
    }
    expect(isPlaybookId("unknown_playbook")).toBe(false);
    expect(isPlaybookId("__proto__")).toBe(false);
    expect(isPlaybookId("constructor")).toBe(false);
    expect(isPlaybookId("prototype")).toBe(false);
    expect(isPlaybookId(null)).toBe(false);
    expect(isPlaybookId(42)).toBe(false);

    // 400 invalid syntax / control chars / prototype keys
    for (const bad of [
      "",
      "   ",
      " mitigate_burn_fast",
      "mitigate_burn_fast ",
      "MITIGATE_BURN_FAST",
      "../mitigate_burn_fast",
      "mitigate\nfast",
      "mitigate\u001b[31mfast",
      "__proto__",
      "constructor",
      "prototype",
      "CONSTRUCTOR",
      123 as unknown as string,
      null as unknown as string,
    ]) {
      expectPlaybookError(() => assertValidPlaybookId(bad, FAKE_HOME), 400);
    }

    // 404 valid syntax but unknown ID
    const err404 = expectPlaybookError(
      () => assertValidPlaybookId("unknown_ops_playbook", FAKE_HOME),
      404,
    );
    expect(err404.code).toBe("playbook_not_found");
    expect(err404.playbookId).toBeUndefined();

    // 404 must NEVER echo secret-like or host-username IDs
    const syntheticHrSecret = joinChunks(["hr_", "a1b2c3d4", "e5f6g7h8"]);
    const secret404 = expectPlaybookError(
      () => assertValidPlaybookId(syntheticHrSecret, FAKE_HOME),
      404,
    );
    expect(secret404.message).not.toContain(syntheticHrSecret);

    const user404 = expectPlaybookError(() => assertValidPlaybookId("alexsample", FAKE_HOME), 404);
    expect(user404.message).not.toContain("alexsample");
  });

  it("proves strict ZERO-MUTATION on deep-frozen inputs and deterministic output across repeated calls", () => {
    const rawWebhook = makeSlackWebhookUrl("frozen");
    const frozenInput: PlaybookEvaluationInput = deepFreeze({
      accounts: [
        ...makeBurningAccounts(),
        makeAccount({
          id: "agy-dual",
          label: "Antigravity Dual",
          provider: "antigravity",
          models: ["gemini-4-neon-high", "claude-sonnet-5-5-high"],
          quotaPools: {
            gemini: { label: "Gemini", models: ["gemini-4-neon-high"] },
            "3p": { label: "3P", models: ["claude-sonnet-5-5-high"] },
          },
          quota: {
            capturedAt: new Date(NOW_MS).toISOString(),
            source: "mock",
            windows: [
              {
                kind: "weekly",
                poolId: "gemini",
                remainingFraction: 0.82,
                windowDurationMs: 7 * 24 * 3_600_000,
                resetsAt: new Date(NOW_MS + 5 * 3_600_000).toISOString(),
              },
              {
                kind: "weekly",
                poolId: "3p",
                remainingFraction: 0.12,
                windowDurationMs: 7 * 24 * 3_600_000,
                resetsAt: new Date(NOW_MS + 5 * 24 * 3_600_000).toISOString(),
              },
            ],
          },
        }),
      ],
      guardrailsConfig: {
        schemaVersion: 1,
        enabled: false,
        onBudgetExceeded: "warn",
      },
      notificationsConfig: {
        schemaVersion: 1,
        enabled: false,
        rateLimitPerMinute: 10,
        defaultCooldownMinutes: 30,
        allowedWebhookHosts: ["hooks.slack.com"],
        rules: [
          {
            id: "cli-slack",
            enabled: true,
            channel: "webhook",
            events: ["low_quota_warning"],
            minSeverity: "warning",
            webhookUrl: rawWebhook,
            webhookFormat: "slack_text",
          },
        ],
      },
      efficiency: makeMockEfficiencyReport(),
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });

    const first = evaluatePlaybooks(frozenInput);
    const second = evaluatePlaybooks(frozenInput);
    expect(second).toEqual(first);
    assertNoNaNOrNegZero(first);

    expect(first.schemaVersion).toBe(1);
    expect(first.total).toBe(6);
    expect(first.applicable + first.satisfied).toBe(first.total);
    expect(first.autoApplicable + first.manualOnly + first.advisoryOnly).toBe(first.applicable);

    // Zero trace of raw webhook URL anywhere in overview or any preview
    const serializedOverview = JSON.stringify(first);
    expect(serializedOverview).not.toContain(rawWebhook);
    expect(serializedOverview).not.toContain("tok_frozen_9988");

    for (const id of PLAYBOOK_IDS) {
      const preview = previewPlaybook(id, frozenInput);
      expect(preview.playbook.id).toBe(id);
      expect(JSON.stringify(preview)).not.toContain("tok_frozen_9988");
      assertNoNaNOrNegZero(preview);
    }
  });

  it("evaluates all 6 playbooks accurately across triggered and satisfied scenarios", () => {
    // 1. Empty input -> all 6 satisfied
    const emptyOverview = evaluatePlaybooks({ nowMs: NOW_MS, homeDir: FAKE_HOME });
    expect(emptyOverview.total).toBe(6);
    expect(emptyOverview.satisfied).toBe(6);
    expect(emptyOverview.applicable).toBe(0);
    expect(emptyOverview.autoApplicable).toBe(0);

    // 2. drain_expiring_surplus: high remaining quota resetting soon triggers advisory_only; local_free ignored
    const surplusAccounts: AccountRecord[] = [
      makeAccount({
        id: "claude-surplus",
        label: "Claude Surplus",
        provider: "anthropic",
        quota: {
          capturedAt: new Date(NOW_MS).toISOString(),
          source: "mock",
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.78,
              windowDurationMs: 7 * 24 * 3_600_000,
              resetsAt: new Date(NOW_MS + 6 * 3_600_000).toISOString(),
            },
          ],
        },
      }),
      makeAccount({
        id: "ollama-free",
        label: "Ollama Local",
        provider: "local",
        billingKind: "local_free",
        quota: {
          capturedAt: new Date(NOW_MS).toISOString(),
          source: "mock",
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.99,
              windowDurationMs: 7 * 24 * 3_600_000,
              resetsAt: new Date(NOW_MS + 2 * 3_600_000).toISOString(),
            },
          ],
        },
      }),
    ];
    const surplusPreview = previewPlaybook("drain_expiring_surplus", {
      accounts: surplusAccounts,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(surplusPreview.playbook.status).toBe("advisory_only");
    expect(surplusPreview.playbook.severity).toBe("high");
    expect(surplusPreview.canApply).toBe(false);
    expect(surplusPreview.conflictReason).toBe("advisory_only");
    expect(surplusPreview.plannedDiff).toBeNull();
    expect(surplusPreview.playbook.findings).toHaveLength(1);
    expect(surplusPreview.playbook.findings[0]?.affectedAccountIds).toEqual(["claude-surplus"]);

    // 3. mitigate_burn_fast: applicable when burning + guardrails disabled, satisfied when stricter guardrails set
    const burnPreview = previewPlaybook("mitigate_burn_fast", {
      accounts: makeBurningAccounts(),
      guardrailsConfig: { schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(burnPreview.playbook.status).toBe("applicable");
    expect(burnPreview.playbook.severity).toBe("critical");
    expect(burnPreview.canApply).toBe(true);
    expect(burnPreview.conflictReason).toBeNull();
    expect(burnPreview.plannedDiff?.target).toBe("guardrails");
    expect(burnPreview.plannedDiff?.monotonic).toBe(true);
    expect(burnPreview.plannedDiff?.hasChanges).toBe(true);
    const burnAfter = burnPreview.plannedDiff?.after as {
      enabled: boolean;
      defaultReserveFloorPct: number | null;
      providerReserveFloors: Partial<Record<string, number>>;
    };
    expect(burnAfter.enabled).toBe(true);
    expect(burnAfter.defaultReserveFloorPct).toBe(PLAYBOOK_BURN_FAST_DEFAULT_RESERVE_FLOOR_PCT);
    expect(burnAfter.providerReserveFloors.anthropic).toBe(
      PLAYBOOK_BURN_FAST_PROVIDER_RESERVE_FLOOR_PCT,
    );
    expect(burnAfter.providerReserveFloors.openai).toBe(
      PLAYBOOK_EXHAUSTED_PROVIDER_RESERVE_FLOOR_PCT,
    );

    // Monotonic baseline check: global default 35% already exceeds 25%/30%, so no provider override should lower it
    const strictBurnPreview = previewPlaybook("mitigate_burn_fast", {
      accounts: makeBurningAccounts(),
      guardrailsConfig: {
        schemaVersion: 1,
        enabled: true,
        defaultReserveFloorPct: 35,
        onBudgetExceeded: "block_non_free",
      },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(strictBurnPreview.playbook.status).toBe("satisfied");
    expect(strictBurnPreview.canApply).toBe(false);
    expect(strictBurnPreview.conflictReason).toBe("already_satisfied");
    expect(strictBurnPreview.plannedDiff?.hasChanges).toBe(false);

    // 4. remediate_auth_expiry: manual_only for expired / expiring / quarantined credentials
    const authReport: AuthHealthSupervisorReport = {
      schemaVersion: 1,
      generatedAt: new Date(NOW_MS).toISOString(),
      summary: {
        total: 3,
        healthy: 1,
        expiringSoon: 1,
        authExpired: 1,
        degraded: 0,
        offline: 0,
        noModels: 0,
        needsAttention: 2,
      },
      entries: [
        {
          accountId: "claude-expired",
          label: "Claude Expired",
          provider: "anthropic",
          status: "auth_expired",
          effectiveHealth: "auth_expired",
          authMode: "oauth",
          needsProactiveRefresh: true,
          summary: "OAuth token expired; re-login required.",
          recommendedCommands: ["headrace auth login"],
        },
        {
          accountId: "codex-expiring",
          label: "Codex Expiring",
          provider: "openai",
          status: "expiring_soon",
          effectiveHealth: "healthy",
          authMode: "oauth",
          needsProactiveRefresh: true,
          summary: "Token expires within 4 hours.",
          recommendedCommands: ["headrace auth check"],
        },
        {
          accountId: "gemini-ok",
          label: "Gemini OK",
          provider: "google",
          status: "healthy",
          effectiveHealth: "healthy",
          authMode: "oauth",
          needsProactiveRefresh: false,
          summary: "Healthy.",
          recommendedCommands: [],
        },
      ],
    };
    const authPreview = previewPlaybook("remediate_auth_expiry", {
      authHealth: authReport,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(authPreview.playbook.status).toBe("manual_only");
    expect(authPreview.playbook.severity).toBe("critical");
    expect(authPreview.canApply).toBe(false);
    expect(authPreview.conflictReason).toBe("manual_only");
    expect(authPreview.plannedDiff).toBeNull();
    expect(authPreview.playbook.findings).toHaveLength(2);
    expect(authPreview.playbook.findings[0]?.affectedAccountIds).toEqual(["claude-expired"]);

    // 5. close_failover_spof: satisfied on hardened pool + full notifications, advisory_only on single provider + full notifications
    const rawWebhook = makeSlackWebhookUrl("hardened");
    const fullNotif = makeFullCoveredNotificationsConfig(rawWebhook);

    const hardenedSpof = previewPlaybook("close_failover_spof", {
      accounts: makeHardenedHealthyAccounts(),
      guardrailsConfig: {
        schemaVersion: 1,
        enabled: true,
        defaultReserveFloorPct: 20,
        onBudgetExceeded: "downgrade_local",
      },
      notificationsConfig: fullNotif,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(hardenedSpof.playbook.status).toBe("satisfied");
    expect(hardenedSpof.canApply).toBe(false);
    expect(hardenedSpof.conflictReason).toBe("already_satisfied");
    expect(hardenedSpof.playbook.findings).toHaveLength(0);

    const singleProviderCovered = previewPlaybook("close_failover_spof", {
      accounts: [makeAccount({ id: "solo-claude", provider: "anthropic" })],
      notificationsConfig: fullNotif,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(singleProviderCovered.playbook.status).toBe("advisory_only");
    expect(singleProviderCovered.playbook.effectiveActionMode).toBe("advisory");
    expect(singleProviderCovered.canApply).toBe(false);
    expect(singleProviderCovered.conflictReason).toBe("advisory_only");
    expect(singleProviderCovered.plannedDiff).toBeNull();
    expect(singleProviderCovered.playbook.findings.length).toBeGreaterThan(0);

    // 6. reclaim_rollover_waste: idle / under-utilized paid subscription triggers advisory_only
    const wasteForecast: ForecastReport = {
      schemaVersion: 1,
      generatedAt: new Date(NOW_MS).toISOString(),
      horizonDays: 30,
      windowDays: 30,
      totals: {
        billingUnitCount: 1,
        paidBillingUnitCount: 1,
        monthlySubscriptionCostUsd: 200,
        projectedMonthlySpendUsd: 200,
        projectedRolloverWasteUsd: 160,
        projectedRolloverWastePct: 80,
        estimatedPaygAvoidedUsd: 40,
        netSubscriptionRoiUsd: -160,
        idleUnitCount: 1,
        underUtilizedUnitCount: 0,
        overSaturatedUnitCount: 0,
      },
      billingUnits: [
        {
          billingUnitKey: "anthropic:max-idle",
          label: "Claude Max Idle",
          provider: "anthropic",
          planName: "Claude Max",
          billingKind: "subscription",
          accountIds: ["claude-idle"],
          health: "healthy",
          monthlyCostUsd: 200,
          costSource: "catalog_default",
          remainingPercent: 95,
          hoursUntilReset: 48,
          exhaustionEtaHours: null,
          projectedRolloverWastePct: 80,
          projectedRolloverWasteUsd: 160,
          tierStatus: "idle",
          recommendation: "Shift workloads or downgrade tier.",
        },
      ],
      advisories: [],
    };
    const wastePreview = previewPlaybook("reclaim_rollover_waste", {
      forecast: wasteForecast,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(wastePreview.playbook.status).toBe("advisory_only");
    expect(wastePreview.playbook.severity).toBe("high");
    expect(wastePreview.canApply).toBe(false);
    expect(wastePreview.conflictReason).toBe("advisory_only");
    expect(wastePreview.playbook.findings).toHaveLength(1);
    expect(wastePreview.playbook.findings[0]?.affectedAccountIds).toEqual(["claude-idle"]);

    // 7. boost_cache_efficiency: low hit rate + sticky churn triggers advisory_only; healthy cache is satisfied
    const badCachePreview = previewPlaybook("boost_cache_efficiency", {
      efficiency: makeMockEfficiencyReport(),
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(badCachePreview.playbook.status).toBe("advisory_only");
    expect(badCachePreview.playbook.severity).toBe("high");
    expect(badCachePreview.canApply).toBe(false);
    expect(badCachePreview.conflictReason).toBe("advisory_only");
    expect(badCachePreview.playbook.findings.length).toBeGreaterThanOrEqual(3);

    const healthyCachePreview = previewPlaybook("boost_cache_efficiency", {
      efficiency: makeMockEfficiencyReport({
        totals: {
          turns: 30,
          inputTokens: 10_000,
          outputTokens: 5_000,
          cacheReadTokens: 180_000,
          cacheCreationTokens: 10_000,
          totalPromptInputTokens: 200_000,
          cacheHitPct: 90,
          grossCacheSavingsUsd: 4.5,
          cacheCreationOverheadUsd: 0.2,
          netCacheSavingsUsd: 4.3,
          estimatedUncachedWasteUsd: 0,
        },
        stickyRouting: {
          windowMs: 24 * 3_600_000,
          evaluatedRequests: 25,
          stickyHits: 24,
          stickySwitches: 0,
          stickyMisses: 1,
          hitRatePct: 96,
          recentSwitches: [],
        },
        hotspots: [],
        advisories: [],
      }),
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(healthyCachePreview.playbook.status).toBe("satisfied");
    expect(healthyCachePreview.canApply).toBe(false);
    expect(healthyCachePreview.conflictReason).toBe("already_satisfied");
  });

  it("applyPlaybook enforces 404/400/409 with ZERO disk writes for unknown, manual, advisory, satisfied, and max-rule states", async () => {
    const store = makeTempStore();
    expect(fs.existsSync(store.guardrailsPath)).toBe(false);
    expect(fs.existsSync(store.notificationsPath)).toBe(false);

    // 404 unknown ID -> zero disk writes
    await expectPlaybookErrorAsync(
      () => applyPlaybook("nonexistent_playbook", { nowMs: NOW_MS }, store),
      404,
    );

    // 400 invalid ID / prototype key / invalid store -> zero disk writes
    await expectPlaybookErrorAsync(() => applyPlaybook("__proto__", { nowMs: NOW_MS }, store), 400);
    await expectPlaybookErrorAsync(
      () => applyPlaybook("mitigate_burn_fast", { nowMs: NOW_MS }, {} as unknown as HeadraceStore),
      400,
    );

    // 409 manual_only -> zero disk writes
    const authErr = await expectPlaybookErrorAsync(
      () =>
        applyPlaybook(
          "remediate_auth_expiry",
          {
            accounts: [makeAccount({ id: "claude-exp", health: "auth_expired" })],
            nowMs: NOW_MS,
          },
          store,
        ),
      409,
    );
    expect(authErr.conflictReason).toBe("manual_only");

    // 409 advisory_only playbooks -> zero disk writes
    for (const advId of [
      "drain_expiring_surplus",
      "reclaim_rollover_waste",
      "boost_cache_efficiency",
    ] as const) {
      const err = await expectPlaybookErrorAsync(
        () =>
          applyPlaybook(
            advId,
            {
              accounts: [
                makeAccount({
                  id: "claude-surp",
                  quota: {
                    capturedAt: new Date(NOW_MS).toISOString(),
                    source: "mock",
                    windows: [
                      {
                        kind: "weekly",
                        remainingFraction: 0.85,
                        windowDurationMs: 7 * 24 * 3_600_000,
                        resetsAt: new Date(NOW_MS + 4 * 3_600_000).toISOString(),
                      },
                    ],
                  },
                }),
              ],
              efficiency: makeMockEfficiencyReport(),
              nowMs: NOW_MS,
            },
            store,
          ),
        409,
      );
      expect(["advisory_only", "already_satisfied"]).toContain(err.conflictReason);
    }

    // 409 mitigate_burn_fast when healthy (already_satisfied) -> zero disk writes
    const healthyBurnErr = await expectPlaybookErrorAsync(
      () =>
        applyPlaybook(
          "mitigate_burn_fast",
          { accounts: makeHardenedHealthyAccounts(), nowMs: NOW_MS },
          store,
        ),
      409,
    );
    expect(healthyBurnErr.conflictReason).toBe("already_satisfied");

    expect(fs.existsSync(store.guardrailsPath)).toBe(false);
    expect(fs.existsSync(store.notificationsPath)).toBe(false);

    // 409 close_failover_spof when MAX_NOTIFICATION_RULES (16) webhook rules exist & missing critical events
    const maxRules: NotificationsConfig["rules"] = [];
    for (let i = 1; i <= MAX_NOTIFICATION_RULES; i += 1) {
      maxRules.push({
        id: `webhook-slot-${i}`,
        enabled: true,
        channel: "webhook",
        events: ["low_quota_warning"],
        minSeverity: "warning",
        webhookUrl: makeSlackWebhookUrl(`slot${i}`),
        webhookFormat: "slack_text",
      });
    }
    await saveNotificationsConfig(
      store,
      {
        enabled: false,
        allowedWebhookHosts: ["hooks.slack.com"],
        rules: maxRules,
      },
      { mode: "replace", nowMs: NOW_MS },
    );
    const rawBeforeMax = fs.readFileSync(store.notificationsPath, "utf8");

    const maxErr = await expectPlaybookErrorAsync(
      () =>
        applyPlaybook(
          "close_failover_spof",
          { accounts: [makeAccount({ id: "solo-acc" })], nowMs: NOW_MS + 1_000 },
          store,
        ),
      409,
    );
    expect(maxErr.conflictReason).toBe("no_safe_mutation");
    expect(fs.readFileSync(store.notificationsPath, "utf8")).toBe(rawBeforeMax);
  });

  it("applyPlaybook('mitigate_burn_fast') performs strictly monotonic guardrails tightening, preserves stricter values, and is idempotent", async () => {
    // Part A: Fresh store -> enables guardrails and sets default=20%, anthropic=25%, openai=30%
    const storeA = makeTempStore();
    const burning = makeBurningAccounts();

    const appliedA = await applyPlaybook(
      "mitigate_burn_fast",
      { accounts: burning, nowMs: NOW_MS },
      storeA,
    );
    expect(appliedA.applied).toBe(true);
    expect(appliedA.target).toBe("guardrails");
    expect(appliedA.playbookId).toBe("mitigate_burn_fast");
    expect(appliedA.changes.length).toBe(4);

    const diskA = loadGuardrailsConfig(storeA);
    expect(diskA.enabled).toBe(true);
    expect(diskA.defaultReserveFloorPct).toBe(PLAYBOOK_BURN_FAST_DEFAULT_RESERVE_FLOOR_PCT);
    expect(diskA.providerReserveFloors?.anthropic).toBe(
      PLAYBOOK_BURN_FAST_PROVIDER_RESERVE_FLOOR_PCT,
    );
    expect(diskA.providerReserveFloors?.openai).toBe(PLAYBOOK_EXHAUSTED_PROVIDER_RESERVE_FLOOR_PCT);

    // Re-applying immediately must fail with 409 (already_satisfied) and ZERO disk writes
    const bytesAfterA = fs.readFileSync(storeA.guardrailsPath, "utf8");
    const repeatErr = await expectPlaybookErrorAsync(
      () =>
        applyPlaybook("mitigate_burn_fast", { accounts: burning, nowMs: NOW_MS + 5_000 }, storeA),
      409,
    );
    expect(repeatErr.conflictReason).toBe("already_satisfied");
    expect(fs.readFileSync(storeA.guardrailsPath, "utf8")).toBe(bytesAfterA);

    // Part B: Pre-existing STRICTER disk settings are NEVER weakened (even if caller passes stale weaker guardrailsConfig)
    const storeB = makeTempStore();
    await saveGuardrailsConfig(storeB, {
      mode: "replace",
      enabled: false,
      defaultReserveFloorPct: 35,
      providerReserveFloors: { anthropic: 12, openai: 45, google: 50 },
      poolReserveFloors: { "claude-burn": 42 },
      softDailyUsd: 15,
      hardDailyUsd: 40,
      onBudgetExceeded: "block_non_free",
      nowMs: NOW_MS - 60_000,
    });

    const appliedB = await applyPlaybook(
      "mitigate_burn_fast",
      {
        accounts: burning,
        // Intentionally pass stale weaker config to verify authoritative disk load wins
        guardrailsConfig: {
          schemaVersion: 1,
          enabled: false,
          defaultReserveFloorPct: 5,
          onBudgetExceeded: "warn",
        },
        nowMs: NOW_MS,
      },
      storeB,
    );
    expect(appliedB.applied).toBe(true);
    expect(appliedB.changes.map((c) => c.field)).toEqual([
      "enabled",
      "providerReserveFloors.anthropic",
    ]);

    const diskB = loadGuardrailsConfig(storeB);
    expect(diskB.enabled).toBe(true);
    // Stricter default 35% preserved (NOT lowered to 20%)
    expect(diskB.defaultReserveFloorPct).toBe(35);
    // Weaker explicit anthropic 12% tightened monotonically to 25%
    expect(diskB.providerReserveFloors?.anthropic).toBe(
      PLAYBOOK_BURN_FAST_PROVIDER_RESERVE_FLOOR_PCT,
    );
    // Stricter openai 45% and unrelated google 50% untouched
    expect(diskB.providerReserveFloors?.openai).toBe(45);
    expect(diskB.providerReserveFloors?.google).toBe(50);
    // Pool floors, USD caps, and breach policy completely preserved
    expect(diskB.poolReserveFloors).toEqual({ "claude-burn": 42 });
    expect(diskB.softDailyUsd).toBe(15);
    expect(diskB.hardDailyUsd).toBe(40);
    expect(diskB.onBudgetExceeded).toBe("block_non_free");

    // Part C: Disk already enabled + stricter -> stale caller config still rejected with 409 & zero writes
    const bytesB = fs.readFileSync(storeB.guardrailsPath, "utf8");
    const staleErr = await expectPlaybookErrorAsync(
      () =>
        applyPlaybook(
          "mitigate_burn_fast",
          {
            accounts: burning,
            guardrailsConfig: { schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" },
            nowMs: NOW_MS + 10_000,
          },
          storeB,
        ),
      409,
    );
    expect(staleErr.conflictReason).toBe("already_satisfied");
    expect(fs.readFileSync(storeB.guardrailsPath, "utf8")).toBe(bytesB);
  });

  it("applyPlaybook('close_failover_spof') adds macOS critical rule + enables notifications while NEVER touching, deleting, or leaking existing webhook rules/secrets", async () => {
    const store = makeTempStore();
    const secretWebhookUrl = makeSlackWebhookUrl("secretOps");

    // Deliberately collide the existing CLI webhook rule ID with PLAYBOOK_FAILOVER_ALERT_RULE_ID
    // to prove the engine picks a separate non-colliding macOS rule ID instead of overwriting!
    await saveNotificationsConfig(
      store,
      {
        enabled: false,
        rateLimitPerMinute: 12,
        defaultCooldownMinutes: 45,
        quietHoursUtc: {
          enabled: true,
          startHour: 2,
          endHour: 7,
          bypassCritical: false,
        },
        allowedWebhookHosts: ["hooks.slack.com"],
        rules: [
          {
            id: PLAYBOOK_FAILOVER_ALERT_RULE_ID,
            enabled: true,
            channel: "webhook",
            events: ["low_quota_warning"],
            minSeverity: "warning",
            webhookUrl: secretWebhookUrl,
            webhookFormat: "slack_text",
            label: "Operator Slack Hook",
          },
        ],
      },
      { mode: "replace", nowMs: NOW_MS - 30_000 },
    );

    const applied = await applyPlaybook(
      "close_failover_spof",
      { accounts: makeHardenedHealthyAccounts(), nowMs: NOW_MS },
      store,
    );

    expect(applied.applied).toBe(true);
    expect(applied.target).toBe("notifications");
    expect(applied.playbookId).toBe("close_failover_spof");

    const beforeSnap = applied.before as {
      enabled: boolean;
      webhookRuleCount: number;
      macosRuleCount: number;
      criticalCoveragePct: number;
      quietHoursSuppressCritical: boolean;
    };
    const afterSnap = applied.after as {
      enabled: boolean;
      webhookRuleCount: number;
      macosRuleCount: number;
      criticalCoveragePct: number;
      quietHoursSuppressCritical: boolean;
      managedRuleId: string | null;
    };
    expect(beforeSnap.enabled).toBe(false);
    expect(beforeSnap.webhookRuleCount).toBe(1);
    expect(beforeSnap.macosRuleCount).toBe(0);
    expect(beforeSnap.quietHoursSuppressCritical).toBe(true);

    expect(afterSnap.enabled).toBe(true);
    expect(afterSnap.webhookRuleCount).toBe(1);
    expect(afterSnap.macosRuleCount).toBe(1);
    expect(afterSnap.criticalCoveragePct).toBe(100);
    expect(afterSnap.quietHoursSuppressCritical).toBe(false);
    expect(afterSnap.managedRuleId).toBe(`${PLAYBOOK_FAILOVER_ALERT_RULE_ID}-macos`);

    // ZERO webhook URL or secret token leakage in returned PlaybookApplyResult
    const serialized = JSON.stringify(applied);
    expect(serialized).not.toContain(secretWebhookUrl);
    expect(serialized).not.toContain("tok_secretOps_9988");
    expect(serialized).not.toContain("hooks.slack.com");
    expect(serialized).not.toContain("webhookUrl");

    // Verify authoritative on-disk config preserved the exact CLI webhook rule & secret untouched
    const persisted = loadNotificationsConfig(store);
    expect(persisted.enabled).toBe(true);
    expect(persisted.rateLimitPerMinute).toBe(12);
    expect(persisted.defaultCooldownMinutes).toBe(45);
    expect(persisted.allowedWebhookHosts).toEqual(["hooks.slack.com"]);
    expect(persisted.quietHoursUtc).toEqual({
      enabled: true,
      startHour: 2,
      endHour: 7,
      bypassCritical: true,
    });
    expect(persisted.rules).toHaveLength(2);

    const webhookRule = persisted.rules.find((r) => r.channel === "webhook");
    expect(webhookRule).toBeDefined();
    expect(webhookRule?.id).toBe(PLAYBOOK_FAILOVER_ALERT_RULE_ID);
    expect(webhookRule?.webhookUrl).toBe(secretWebhookUrl);
    expect(webhookRule?.events).toEqual(["low_quota_warning"]);
    expect(webhookRule?.label).toBe("Operator Slack Hook");

    const macosRule = persisted.rules.find((r) => r.channel === "macos");
    expect(macosRule).toBeDefined();
    expect(macosRule?.id).toBe(`${PLAYBOOK_FAILOVER_ALERT_RULE_ID}-macos`);
    expect(macosRule?.enabled).toBe(true);
    expect(macosRule?.webhookUrl).toBeUndefined();
    expect(new Set(macosRule?.events)).toEqual(
      new Set(["auth_expired", "quota_exhausted", "low_quota_critical", "guardrail_hard_budget"]),
    );

    // Second apply must fail with 409 (already_satisfied on hardened pool) and ZERO disk writes
    const bytesAfter = fs.readFileSync(store.notificationsPath, "utf8");
    const secondErr = await expectPlaybookErrorAsync(
      () =>
        applyPlaybook(
          "close_failover_spof",
          { accounts: makeHardenedHealthyAccounts(), nowMs: NOW_MS + 10_000 },
          store,
        ),
      409,
    );
    expect(secondErr.conflictReason).toBe("already_satisfied");
    expect(fs.readFileSync(store.notificationsPath, "utf8")).toBe(bytesAfter);

    // Second apply with a single-provider structural SPOF must fail with 409 (advisory_only) and ZERO disk writes
    const spofErr = await expectPlaybookErrorAsync(
      () =>
        applyPlaybook(
          "close_failover_spof",
          { accounts: [makeAccount({ id: "solo-claude" })], nowMs: NOW_MS + 20_000 },
          store,
        ),
      409,
    );
    expect(spofErr.conflictReason).toBe("advisory_only");
    expect(fs.readFileSync(store.notificationsPath, "utf8")).toBe(bytesAfter);
  });

  it("applyPlaybook('close_failover_spof') monotonically upgrades an existing partial macOS rule without weakening its stricter severity or dropping extra events", async () => {
    const store = makeTempStore();
    await saveNotificationsConfig(
      store,
      {
        enabled: true,
        allowedWebhookHosts: [],
        rules: [
          {
            id: PLAYBOOK_FAILOVER_ALERT_RULE_ID,
            enabled: false,
            channel: "macos",
            events: ["surplus_expiring", "auth_expired"],
            minSeverity: "warning",
            cooldownMinutes: 15,
            label: "Custom Ops MacOS Rule",
          },
        ],
      },
      { mode: "replace", nowMs: NOW_MS - 10_000 },
    );

    const applied = await applyPlaybook("close_failover_spof", { nowMs: NOW_MS }, store);
    expect(applied.applied).toBe(true);

    const persisted = loadNotificationsConfig(store);
    expect(persisted.enabled).toBe(true);
    expect(persisted.rules).toHaveLength(1);
    const rule = persisted.rules[0];
    expect(rule?.id).toBe(PLAYBOOK_FAILOVER_ALERT_RULE_ID);
    expect(rule?.enabled).toBe(true);
    expect(rule?.channel).toBe("macos");
    // Stricter (more sensitive) minSeverity "warning" preserved instead of loosening to "critical"
    expect(rule?.minSeverity).toBe("warning");
    expect(rule?.cooldownMinutes).toBe(15);
    expect(rule?.label).toBe("Custom Ops MacOS Rule");
    expect(rule?.events).toContain("surplus_expiring");
    expect(rule?.events).toContain("auth_expired");
    expect(rule?.events).toContain("quota_exhausted");
    expect(rule?.events).toContain("low_quota_critical");
    expect(rule?.events).toContain("guardrail_hard_budget");
  });

  it("rejects prototype pollution (__proto__, constructor, prototype) and forbidden host/exec keys without leaking secrets in error messages", async () => {
    const store = makeTempStore();

    // Top-level __proto__, constructor, prototype
    const protoTop = JSON.parse('{"__proto__": {"polluted": true}}') as PlaybookEvaluationInput;
    const ctorTop = JSON.parse(
      '{"constructor": {"prototype": {"x": 1}}}',
    ) as PlaybookEvaluationInput;
    const prototypeTop = JSON.parse('{"prototype": {"x": 1}}') as PlaybookEvaluationInput;

    for (const payload of [protoTop, ctorTop, prototypeTop]) {
      expectPlaybookError(() => evaluatePlaybooks(payload), 400);
      expectPlaybookError(() => previewPlaybook("mitigate_burn_fast", payload), 400);
      await expectPlaybookErrorAsync(
        () => applyPlaybook("mitigate_burn_fast", payload, store),
        400,
      );
    }

    // Deeply nested __proto__ under a secret-looking key must throw 400 AND never echo the secret key
    const secretKey = joinChunks(["sk-", "live_", "98765432", "abcdef"]);
    const nestedProto = JSON.parse('{"__proto__": {"admin": true}}') as Record<string, unknown>;
    const nestedInput = {
      homeDir: FAKE_HOME,
      guardrailsConfig: {
        schemaVersion: 1,
        enabled: true,
        onBudgetExceeded: "warn",
        poolReserveFloors: {
          [secretKey]: nestedProto,
        },
      },
    } as unknown as PlaybookEvaluationInput;

    const nestedErr = expectPlaybookError(() => evaluatePlaybooks(nestedInput), 400);
    expect(nestedErr.message).not.toContain(secretKey);

    // Nested prototype key inside array element
    const arrProtoInput = {
      accounts: [JSON.parse('{"id": "a1", "constructor": {"x": 1}}')],
    } as unknown as PlaybookEvaluationInput;
    expectPlaybookError(() => evaluatePlaybooks(arrProtoInput), 400);

    // Forbidden host/exec/secret top-level keys
    for (const forbiddenKey of [
      "cwd",
      "home",
      "path",
      "command",
      "shell",
      "exec",
      "webhookUrl",
      "apiKey",
      "token",
      "secret",
      "unknownExtraField",
    ]) {
      const bad = { [forbiddenKey]: "value" } as unknown as PlaybookEvaluationInput;
      const err = expectPlaybookError(() => evaluatePlaybooks(bad), 400);
      if (["webhookUrl", "apiKey", "token", "secret"].includes(forbiddenKey)) {
        expect(err.message).not.toContain(forbiddenKey);
      }
    }

    // Verify Object.prototype was not polluted
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it("scrubs ANSI/C1, PEM blocks, webhook URLs, host/temp paths, emails, tokens, UUIDs, hex, and OS usernames — and enforces closed-command allowlist and tamper-resistant projections", () => {
    const slackUrl = makeSlackWebhookUrl("scrubTest");
    const discordUrl = joinChunks([
      "https://discord",
      ".com/api/",
      "webhooks/",
      "1234567890/",
      "discTok_998877",
    ]);
    const credUrl = joinChunks(["https://ops:", "passWord99@", "api.example.com", "/v1/hook"]);
    const queryUrl = joinChunks(["https://example.com", "/cb?api_key=", "myKey12345"]);
    const tokens = [
      joinChunks(["hr_", "11223344", "55667788"]),
      joinChunks(["hrgw_", "aabbccdd", "eeff0011"]),
      joinChunks(["sk-", "proj-", "99887766", "55443322"]),
      joinChunks(["ghp_", "AbCdEfGh", "IjKlMnOp", "QrStUvWx"]),
      joinChunks(["github_pat_", "12345678", "90abcdef", "123456"]),
      joinChunks(["AIza", "SyAbCdEf", "GhIjKlMn", "OpQrStUv"]),
      joinChunks(["AKIA", "12345678", "ABCDEFGH"]),
      joinChunks(["glpat-", "abc12345", "def67890"]),
      joinChunks(["xoxb-", "12345678", "-90abcdef"]),
      joinChunks(["ya29.", "AbCdEfGh", "IjKlMnOp", "QrStUv"]),
      joinChunks(["xai-", "12345678", "90abcdef", "123456"]),
      joinChunks(["gsk_", "12345678", "90abcdef", "123456"]),
      joinChunks(["hf_", "12345678", "90abcdef", "123456"]),
      joinChunks(["eyJ", "hbGciOiJI", "UzI1NiJ9", ".eyJzdWIi", "OiIxMjM0In0", ".sigPart99"]),
      joinChunks(["01234567", "89abcdef", "01234567", "89abcdef"]),
      joinChunks(["123e4567", "-e89b-12d3", "-a456-", "426614174000"]),
      "acct_tenant7788",
      "alice.operator@example.com",
    ];
    const pemBlock = joinChunks(
      [
        "-----BEGIN RSA ",
        "PRIVATE KEY-----\n",
        "MIIBOgIBAAJ",
        "BALeakedBody\n",
        "-----END RSA ",
        "PRIVATE KEY-----",
      ],
      "",
    );

    const hostile = [
      "\u001b[31mRED\u001b[0m",
      "\u001b]0;evil-osc\u0007",
      "\u009b32mC1CSI\u009b0m",
      "\u009d0;c1-osc\u009c",
      "\u0090dcs-seq\u009c",
      slackUrl,
      discordUrl,
      credUrl,
      queryUrl,
      pemBlock,
      `${FAKE_HOME}/.headrace/vault.json`,
      "/private/var/folders/ab/cd/T/temp.txt",
      "/tmp/headrace-debug.log",
      "~/secrets/env.local",
      "file:///home/bob/private.key",
      "C:\\Users\\charlie\\config.json",
      "Operator alexsample ran playbooks",
      `Authorization: Bearer ${joinChunks(["bearerTok_", "99887766", "55443322"])}`,
      ...tokens,
    ].join(" ");

    const clean = scrubPlaybookText(hostile, FAKE_HOME);
    expect(hasUnexpectedControlChar(clean, false)).toBe(false);
    expect(clean).not.toContain("tok_scrubTest_9988");
    expect(clean).not.toContain("discTok_998877");
    expect(clean).not.toContain("passWord99");
    expect(clean).not.toContain("myKey12345");
    expect(clean).not.toContain("BALeakedBody");
    expect(clean).not.toContain("alexsample");
    expect(clean).not.toContain("/Users/");
    expect(clean).not.toContain("/tmp/");
    expect(clean).not.toContain("C:\\Users");
    expect(clean).not.toContain("alice.operator@example.com");
    expect(clean).not.toContain("evil-osc");
    expect(clean).not.toContain("c1-osc");
    expect(clean).not.toContain("dcs-seq");
    expect(clean).not.toContain("bearerTok_");
    for (const tok of tokens) {
      expect(clean, `token leaked: ${tok.slice(0, 8)}`).not.toContain(tok);
    }

    // Tampered preview/overview/apply projections enforce canonical actionMode, closed command allowlist, and zero PII
    const tamperedOverview: PlaybooksOverview = {
      schemaVersion: 1,
      evaluatedAt: "not-a-date",
      total: 99,
      applicable: 99,
      satisfied: 0,
      autoApplicable: 99,
      manualOnly: 0,
      advisoryOnly: 0,
      playbooks: [
        {
          id: "remediate_auth_expiry",
          title: "Spoofed Title",
          category: "auth",
          summary: "Spoofed Summary",
          // Attempt to tamper manual playbook into auto-applicable!
          status: "applicable",
          actionMode: "safe_config",
          effectiveActionMode: "safe_config",
          canApply: true,
          conflictReason: null,
          severity: "critical",
          rationale: `Failed for alexsample at ${slackUrl} with ${tokens[0]}`,
          findings: [
            {
              id: "f1",
              severity: "critical",
              scope: `${FAKE_HOME}/vault`,
              title: "\u001b[31mAuth expired for alice.operator@example.com\u001b[0m",
              detail: `Webhook ${slackUrl} failed`,
              affectedAccountIds: ["alice@example.com", "alexsample", "claude-safe"],
              affectedProviders: ["anthropic", "evil_provider" as never],
            },
          ],
          plannedDiff: {
            target: "guardrails",
            monotonic: true,
            hasChanges: true,
            summary: "Tampered diff",
            changes: [{ field: "enabled", before: false, after: true, reason: "tamper" }],
            before: {
              enabled: false,
              defaultReserveFloorPct: null,
              providerReserveFloors: {},
              poolFloorCount: 0,
              hasDailyCaps: false,
              hasMonthlyCaps: false,
              onBudgetExceeded: "warn",
            },
            after: {
              enabled: true,
              defaultReserveFloorPct: 20,
              providerReserveFloors: {},
              poolFloorCount: 0,
              hasDailyCaps: false,
              hasMonthlyCaps: false,
              onBudgetExceeded: "warn",
            },
          },
          recommendedCommands: ["rm -rf /", "curl https://evil.example", "headrace auth check"],
        },
      ],
    };

    const safeOverview = projectSafePlaybookOverview(tamperedOverview, FAKE_HOME);
    expect(safeOverview.playbooks).toHaveLength(1);
    const pb = safeOverview.playbooks[0];
    expect(pb?.actionMode).toBe("manual");
    expect(pb?.status).toBe("manual_only");
    expect(pb?.canApply).toBe(false);
    expect(pb?.plannedDiff).toBeNull();
    expect(pb?.recommendedCommands).toEqual(["headrace auth check"]);
    for (const cmd of pb?.recommendedCommands ?? []) {
      expect(ALLOWED_PLAYBOOK_COMMAND_HINTS.has(cmd)).toBe(true);
    }
    expect(pb?.findings[0]?.affectedAccountIds).toEqual(["claude-safe", "redacted-account"]);
    expect(pb?.findings[0]?.affectedProviders).toEqual(["anthropic"]);

    const safeJson = JSON.stringify(safeOverview);
    expect(safeJson).not.toContain("alexsample");
    expect(safeJson).not.toContain("tok_scrubTest_9988");
    expect(safeJson).not.toContain("alice.operator@example.com");
    expect(safeJson).not.toContain("rm -rf");

    // Tampered PlaybookPreview + PlaybookApplyResult projection
    const tamperedEntry = tamperedOverview.playbooks[0];
    expect(tamperedEntry).toBeDefined();
    if (!tamperedEntry) throw new Error("Missing tampered entry");
    const tamperedPreview: PlaybookPreview = {
      schemaVersion: 1,
      evaluatedAt: new Date(NOW_MS).toISOString(),
      playbook: tamperedEntry,
      canApply: true,
      conflictReason: null,
      plannedDiff: tamperedEntry.plannedDiff,
      recommendedCommands: ["sh -c evil"],
    };
    const safePreview = projectSafePlaybookPreview(tamperedPreview, FAKE_HOME);
    expect(safePreview.canApply).toBe(false);
    expect(safePreview.plannedDiff).toBeNull();
    expect(safePreview.recommendedCommands).toEqual(["headrace auth check"]);

    const tamperedApply: PlaybookApplyResult = {
      schemaVersion: 1,
      appliedAt: new Date(NOW_MS).toISOString(),
      playbookId: "close_failover_spof",
      title: "Spoof",
      applied: true,
      target: "guardrails",
      summary: `Updated ${slackUrl} for alexsample`,
      changes: [{ field: "enabled", before: false, after: true, reason: `token ${tokens[2]}` }],
      before: {
        enabled: false,
        ruleCount: 1,
        enabledRuleCount: 1,
        macosRuleCount: 0,
        webhookRuleCount: 1,
        coveredCriticalEvents: [],
        missingCriticalEvents: ["auth_expired"],
        criticalCoveragePct: 0,
        quietHoursSuppressCritical: false,
        managedRuleId: joinChunks(["hr_", "11223344", "55667788"]),
      },
      after: {
        enabled: true,
        ruleCount: 2,
        enabledRuleCount: 2,
        macosRuleCount: 1,
        webhookRuleCount: 1,
        coveredCriticalEvents: ["auth_expired"],
        missingCriticalEvents: [],
        criticalCoveragePct: 100,
        quietHoursSuppressCritical: false,
        managedRuleId: "constructor",
      },
      recommendedCommands: ["evil-cmd"],
    };
    const safeApply = projectSafePlaybookApplyResult(tamperedApply, FAKE_HOME);
    expect(safeApply.target).toBe("notifications");
    expect((safeApply.before as { managedRuleId: string | null }).managedRuleId).toBeNull();
    expect((safeApply.after as { managedRuleId: string | null }).managedRuleId).toBeNull();
    expect(JSON.stringify(safeApply)).not.toContain("tok_scrubTest_9988");
    expect(JSON.stringify(safeApply)).not.toContain("alexsample");

    // CLI formatters produce clean, zero-ANSI, zero-PII output
    const overviewText = formatPlaybooksText(safeOverview, FAKE_HOME);
    const previewText = formatPlaybookPreviewText(safePreview, FAKE_HOME);
    expect(overviewText).toContain("Headrace Operational Playbooks");
    expect(previewText).toContain("Playbook Preview:");
    for (const rendered of [overviewText, previewText]) {
      expect(hasUnexpectedControlChar(rendered, true)).toBe(false);
      expect(rendered).not.toContain("alexsample");
      expect(rendered).not.toContain("tok_scrubTest_9988");
      expect(rendered).not.toContain("rm -rf");
    }
  });

  it("enforces linear O(N) scrubPlaybookText performance (<100ms) under adversarial ReDoS inputs", () => {
    const adversarialInputs: Array<{ label: string; text: string; homeDir?: string }> = [
      {
        label: "unterminated-csi",
        text: `\u001b[${"0;".repeat(25_000)}tail`,
      },
      {
        label: "unterminated-osc",
        text: `\u001b]0;${"a".repeat(60_000)}`,
      },
      {
        label: "unterminated-c1-osc",
        text: `\u009d0;${"b".repeat(60_000)}`,
      },
      {
        label: "trailing-slashes-homedir",
        text: "clean operational text",
        homeDir: `${FAKE_HOME}${"/".repeat(50_000)}`,
      },
      {
        label: "trailing-url-punctuation",
        text: `https://example.com/status${".".repeat(50_000)}`,
      },
      {
        label: "credential-url-no-at",
        text: `https://operator:${"a".repeat(50_000)}`,
      },
      {
        label: "email-backtracking-dots",
        text: `a@${"a1.".repeat(15_000)}!`,
      },
      {
        label: "email-backtracking-local",
        text: `${"a.".repeat(25_000)}!`,
      },
      {
        label: "hex-run-no-boundary",
        text: `${"deadbeef".repeat(8_000)}z`,
      },
      {
        label: "whitespace-collapse",
        text: `${" ".repeat(35_000)}status${" ".repeat(35_000)}`,
      },
      {
        label: "repeated-pem-headers",
        text: "-----BEGIN RSA PRIVATE KEY-----".repeat(3_000),
      },
      {
        label: "long-bearer-token",
        text: `Bearer ${"x".repeat(50_000)}`,
      },
    ];

    for (const tc of adversarialInputs) {
      const start = performance.now();
      const out = scrubPlaybookText(tc.text, tc.homeDir ?? FAKE_HOME);
      const elapsedMs = performance.now() - start;
      expect(typeof out).toBe("string");
      expect(
        elapsedMs,
        `ReDoS guard exceeded 100ms for ${tc.label}: ${elapsedMs.toFixed(2)}ms`,
      ).toBeLessThan(100);
    }
  });

  it("handles drill-only input for close_failover_spof without leaking raw webhook info", () => {
    const mockDrill = {
      schemaVersion: 1,
      generatedAt: new Date(NOW_MS).toISOString(),
      scenario: "all",
      readinessScore: 60,
      readinessGrade: "C",
      totalAccounts: 2,
      activeAccounts: 2,
      scenarios: [],
      spofs: [
        {
          id: "spof-single-provider",
          kind: "single_provider",
          severity: "high",
          scope: "anthropic",
          title: "Single cloud provider active",
          detail: "Only Anthropic accounts are configured.",
          affectedAccountIds: ["claude-1"],
          recommendedCommand: "headrace discover --apply",
        },
        {
          id: "spof-missing-alerts",
          kind: "missing_alert_coverage",
          severity: "medium",
          scope: "notifications",
          title: "Notifications disabled",
          detail: "Enable notifications.",
          affectedAccountIds: [],
          recommendedCommand: "headrace notify status",
        },
      ],
      notificationCoverage: {
        enabled: false,
        totalRules: 1,
        enabledRules: 1,
        activeChannels: ["webhook"],
        coveredCriticalEvents: ["auth_expired"],
        missingCriticalEvents: ["quota_exhausted", "low_quota_critical", "guardrail_hard_budget"],
        coveragePct: 0,
        quietHoursSuppressCritical: false,
        readinessPoints: 0,
      },
      recommendations: [],
    } as unknown as ResilienceDrillReport;

    const preview = previewPlaybook("close_failover_spof", {
      drill: mockDrill,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(preview.playbook.status).toBe("applicable");
    expect(preview.canApply).toBe(true);
    expect(preview.plannedDiff?.target).toBe("notifications");
    expect(preview.plannedDiff?.hasChanges).toBe(true);
    expect(preview.playbook.findings.some((f) => f.id === "failover-missing-critical-alerts")).toBe(
      true,
    );
    expect(preview.playbook.findings.some((f) => f.id === "failover-spof-single-provider")).toBe(
      true,
    );
  });

  it("enables notifications at MAX_NOTIFICATION_RULES when existing webhook rules already cover all 4 critical events without touching any webhook URL", async () => {
    const store = makeTempStore();
    const expectedUrls = new Map<string, string>();
    const rules: NotificationsConfig["rules"] = [];
    const criticalSet = [
      "auth_expired",
      "quota_exhausted",
      "low_quota_critical",
      "guardrail_hard_budget",
    ] as const;

    for (let i = 1; i <= MAX_NOTIFICATION_RULES; i += 1) {
      const id = `hook-full-${i}`;
      const url = makeSlackWebhookUrl(`full${i}`);
      expectedUrls.set(id, url);
      rules.push({
        id,
        enabled: true,
        channel: "webhook",
        events: i === 1 ? [...criticalSet] : ["low_quota_warning"],
        minSeverity: "critical",
        webhookUrl: url,
        webhookFormat: "slack_text",
      });
    }

    await saveNotificationsConfig(
      store,
      {
        enabled: false,
        allowedWebhookHosts: ["hooks.slack.com"],
        rules,
      },
      { mode: "replace", nowMs: NOW_MS - 5_000 },
    );

    const applied = await applyPlaybook("close_failover_spof", { nowMs: NOW_MS }, store);
    expect(applied.applied).toBe(true);
    expect(applied.changes.map((c) => c.field)).toEqual(["enabled"]);

    const persisted = loadNotificationsConfig(store);
    expect(persisted.enabled).toBe(true);
    expect(persisted.rules).toHaveLength(MAX_NOTIFICATION_RULES);
    for (const rule of persisted.rules) {
      expect(rule.channel).toBe("webhook");
      expect(rule.webhookUrl).toBe(expectedUrls.get(rule.id));
    }
    const serialized = JSON.stringify(applied);
    for (const url of expectedUrls.values()) {
      expect(serialized).not.toContain(url);
    }
  });

  it("never writes lower provider overrides when defaultReserveFloorPct already exceeds burn targets, and renders plannedDiff cleanly in CLI text", async () => {
    const store = makeTempStore();
    await saveGuardrailsConfig(store, {
      mode: "replace",
      enabled: false,
      defaultReserveFloorPct: 35,
      onBudgetExceeded: "warn",
      nowMs: NOW_MS - 1_000,
    });

    const burning = makeBurningAccounts();
    const preview = previewPlaybook("mitigate_burn_fast", {
      accounts: burning,
      guardrailsConfig: loadGuardrailsConfig(store),
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(preview.canApply).toBe(true);
    expect(preview.plannedDiff?.changes.map((c) => c.field)).toEqual(["enabled"]);

    const overview = evaluatePlaybooks({
      accounts: burning,
      guardrailsConfig: loadGuardrailsConfig(store),
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    const overviewText = formatPlaybooksText(overview, FAKE_HOME);
    const previewText = formatPlaybookPreviewText(preview, FAKE_HOME);
    expect(overviewText).toContain("[apply ready]");
    expect(overviewText).toContain("Diff:");
    expect(previewText).toContain("Planned Monotonic Diff (target: guardrails):");
    expect(previewText).toContain("enabled: false -> true");
    expect(hasUnexpectedControlChar(overviewText, true)).toBe(false);
    expect(hasUnexpectedControlChar(previewText, true)).toBe(false);

    const applied = await applyPlaybook(
      "mitigate_burn_fast",
      { accounts: burning, nowMs: NOW_MS },
      store,
    );
    expect(applied.applied).toBe(true);
    const disk = loadGuardrailsConfig(store);
    expect(disk.enabled).toBe(true);
    expect(disk.defaultReserveFloorPct).toBe(35);
    expect(disk.providerReserveFloors).toBeUndefined();
  });

  it("does not emit duplicate findings from forecast billing units for dual-pool accounts already flagged by runway", () => {
    const dualPoolAccount = makeAccount({
      id: "agy-dual",
      label: "Antigravity Dual",
      provider: "antigravity",
      models: ["gemini-4-neon-high", "claude-sonnet-5-5-high"],
      quotaPools: {
        gemini: { label: "Gemini", models: ["gemini-4-neon-high"] },
        "3p": { label: "3P", models: ["claude-sonnet-5-5-high"] },
      },
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.85,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: new Date(NOW_MS + 4 * 3_600_000).toISOString(),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.08,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: new Date(NOW_MS + 5 * 24 * 3_600_000).toISOString(),
          },
        ],
      },
    });

    const surplus = previewPlaybook("drain_expiring_surplus", {
      accounts: [dualPoolAccount],
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(surplus.playbook.findings).toHaveLength(1);
    expect(surplus.playbook.findings[0]?.scope).toBe("antigravity:agy-dual:gemini");

    const burn = previewPlaybook("mitigate_burn_fast", {
      accounts: [dualPoolAccount],
      guardrailsConfig: { schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" },
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(burn.playbook.findings).toHaveLength(1);
    expect(burn.playbook.findings[0]?.scope).toBe("antigravity:agy-dual:3p");
  });

  it("excludes operator-disabled accounts (health === 'disabled') from evaluateRemediateAuthExpiry", () => {
    const disabledOnlyPool = [
      makeAccount({
        id: "claude-disabled",
        label: "Disabled Claude",
        provider: "anthropic",
        health: "disabled",
      }),
      makeAccount({
        id: "codex-healthy",
        label: "Healthy Codex",
        provider: "openai",
        health: "healthy",
      }),
    ];

    const previewDisabledOnly = previewPlaybook("remediate_auth_expiry", {
      accounts: disabledOnlyPool,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(previewDisabledOnly.playbook.status).toBe("satisfied");
    expect(previewDisabledOnly.playbook.severity).toBe("info");
    expect(previewDisabledOnly.playbook.findings).toEqual([]);

    const mixedPool = [
      ...disabledOnlyPool,
      makeAccount({
        id: "gemini-expired",
        label: "Expired Gemini",
        provider: "google",
        health: "auth_expired",
      }),
    ];
    const previewMixed = previewPlaybook("remediate_auth_expiry", {
      accounts: mixedPool,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });
    expect(previewMixed.playbook.status).toBe("manual_only");
    expect(previewMixed.playbook.findings).toHaveLength(1);
    expect(previewMixed.playbook.findings[0]?.affectedAccountIds).toEqual(["gemini-expired"]);
  });

  it("prevents cross-process TOCTOU races in applyPlaybook('mitigate_burn_fast') and applyPlaybook('close_failover_spof')", async () => {
    // 1. mitigate_burn_fast: concurrent raise while waiting for the guardrails vault lock MUST NOT be weakened.
    const guardStore = makeTempStore();
    await saveGuardrailsConfig(guardStore, {
      mode: "replace",
      enabled: false,
      defaultReserveFloorPct: 10,
      onBudgetExceeded: "warn",
      nowMs: NOW_MS - 10_000,
    });
    const burning = makeBurningAccounts();

    let releaseGuardLock!: () => void;
    const guardLockHeld = new Promise<void>((resolve) => {
      releaseGuardLock = resolve;
    });
    let guardLockEntered!: () => void;
    const waitGuardLockEntered = new Promise<void>((resolve) => {
      guardLockEntered = resolve;
    });

    const concurrentGuardWriter = withVaultLock(guardStore.locksDir, "guardrails", async () => {
      guardLockEntered();
      await guardLockHeld;
      // Simulate concurrent PUT /api/guardrails raising floors while applyPlaybook waits on lock.
      fs.writeFileSync(
        guardStore.guardrailsPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            enabled: true,
            defaultReserveFloorPct: 40,
            providerReserveFloors: { anthropic: 50, openai: 55 },
            onBudgetExceeded: "warn",
            updatedAt: new Date(NOW_MS - 500).toISOString(),
          },
          null,
          2,
        ),
        "utf8",
      );
    });
    await waitGuardLockEntered;

    const burnApplyPromise = applyPlaybook(
      "mitigate_burn_fast",
      { accounts: burning, nowMs: NOW_MS },
      guardStore,
    );
    await new Promise((r) => setTimeout(r, 25));
    releaseGuardLock();
    await concurrentGuardWriter;

    const guardConflict = await expectPlaybookErrorAsync(() => burnApplyPromise, 409);
    expect(guardConflict.conflictReason).toBe("already_satisfied");
    const afterGuardDisk = loadGuardrailsConfig(guardStore);
    expect(afterGuardDisk.enabled).toBe(true);
    expect(afterGuardDisk.defaultReserveFloorPct).toBe(40);
    expect(afterGuardDisk.providerReserveFloors?.anthropic).toBe(50);
    expect(afterGuardDisk.providerReserveFloors?.openai).toBe(55);

    // 2. close_failover_spof: concurrent quietHoursUtc edit while waiting on notifications vault lock is preserved in one atomic write.
    const notifStore = makeTempStore();
    const webhookSecret = makeSlackWebhookUrl("toctouHook");
    await saveNotificationsConfig(
      notifStore,
      {
        enabled: false,
        quietHoursUtc: { enabled: true, startHour: 22, endHour: 6, bypassCritical: false },
        allowedWebhookHosts: ["hooks.slack.com"],
        rules: [
          {
            id: "ops-webhook",
            enabled: true,
            channel: "webhook",
            events: ["low_quota_warning"],
            minSeverity: "warning",
            webhookUrl: webhookSecret,
            webhookFormat: "slack_text",
          },
        ],
      },
      { mode: "replace", nowMs: NOW_MS - 10_000 },
    );

    let releaseNotifLock!: () => void;
    const notifLockHeld = new Promise<void>((resolve) => {
      releaseNotifLock = resolve;
    });
    let notifLockEntered!: () => void;
    const waitNotifLockEntered = new Promise<void>((resolve) => {
      notifLockEntered = resolve;
    });

    const concurrentNotifWriter = withVaultLock(notifStore.locksDir, "notifications", async () => {
      notifLockEntered();
      await notifLockHeld;
      const current = JSON.parse(fs.readFileSync(notifStore.notificationsPath, "utf8")) as Record<
        string,
        unknown
      >;
      // Operator concurrently changes quiet hours window to 23..7 before applyPlaybook enters lock.
      current.quietHoursUtc = {
        enabled: true,
        startHour: 23,
        endHour: 7,
        bypassCritical: false,
      };
      fs.writeFileSync(notifStore.notificationsPath, JSON.stringify(current, null, 2), "utf8");
    });
    await waitNotifLockEntered;

    const spofApplyPromise = applyPlaybook(
      "close_failover_spof",
      { accounts: makeHardenedHealthyAccounts(), nowMs: NOW_MS },
      notifStore,
    );
    await new Promise((r) => setTimeout(r, 25));
    releaseNotifLock();
    await concurrentNotifWriter;

    const spofResult = await spofApplyPromise;
    expect(spofResult.applied).toBe(true);
    const persistedNotif = loadNotificationsConfig(notifStore);
    expect(persistedNotif.enabled).toBe(true);
    expect(persistedNotif.quietHoursUtc).toEqual({
      enabled: true,
      startHour: 23,
      endHour: 7,
      bypassCritical: true,
    });
    expect(persistedNotif.rules.find((r) => r.id === "ops-webhook")?.webhookUrl).toBe(
      webhookSecret,
    );
    expect(persistedNotif.rules.some((r) => r.channel === "macos" && r.enabled)).toBe(true);

    // 3. Concurrent double applyPlaybook('close_failover_spof') serializes cleanly: 1 succeeds, 1 throws 409.
    const raceStore = makeTempStore();
    const settled = await Promise.allSettled([
      applyPlaybook(
        "close_failover_spof",
        { accounts: makeHardenedHealthyAccounts(), nowMs: NOW_MS },
        raceStore,
      ),
      applyPlaybook(
        "close_failover_spof",
        { accounts: makeHardenedHealthyAccounts(), nowMs: NOW_MS + 10 },
        raceStore,
      ),
    ]);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rejErr = (rejected[0] as PromiseRejectedResult).reason as PlaybookError;
    expect(rejErr).toBeInstanceOf(PlaybookError);
    expect(rejErr.statusCode).toBe(409);
    expect(rejErr.conflictReason).toBe("already_satisfied");
  });

  it("scrubs IPv6 bracketed webhook/credentialed URLs and single-token HTTP userinfo URLs in O(N) time", () => {
    const ipv6Webhook =
      "http://[::1]:7842/api/webhooks/slack-secret-123456?token=my_super_secret_val";
    const ipv6Cred = "http://user:pass@[::1]:7842/secret?token=abc123456";
    const wrappedIpv6 = "[http://[::1]:7842/admin?token=wrapped_secret_99]";
    const singleTokenIp = "https://mySecretToken123@127.0.0.1:7842/admin";
    const singleTokenLocalhost = "https://mySecretToken123@localhost";
    const singleTokenIpv6 = "https://mySecretToken123@[::1]:7842/admin";

    const sIpv6Webhook = scrubPlaybookText(ipv6Webhook, FAKE_HOME);
    expect(sIpv6Webhook).toBe("[REDACTED_WEBHOOK_URL]");
    expect(sIpv6Webhook).not.toContain("slack-secret-123456");
    expect(sIpv6Webhook).not.toContain("my_super_secret_val");

    const sIpv6Cred = scrubPlaybookText(ipv6Cred, FAKE_HOME);
    expect(sIpv6Cred).toBe("http://[::1]:7842/[REDACTED_PATH]");
    expect(sIpv6Cred).not.toContain("user:pass");
    expect(sIpv6Cred).not.toContain("abc123456");

    const sWrapped = scrubPlaybookText(wrappedIpv6, FAKE_HOME);
    expect(sWrapped).toBe("[http://[::1]:7842/[REDACTED_PATH]]");
    expect(sWrapped).not.toContain("wrapped_secret_99");

    const sSingleIp = scrubPlaybookText(singleTokenIp, FAKE_HOME);
    expect(sSingleIp).toBe("https://127.0.0.1:7842/[REDACTED_PATH]");
    expect(sSingleIp).not.toContain("mySecretToken123");

    const sSingleLocal = scrubPlaybookText(singleTokenLocalhost, FAKE_HOME);
    expect(sSingleLocal).toBe("https://localhost");
    expect(sSingleLocal).not.toContain("mySecretToken123");

    const sSingleIpv6 = scrubPlaybookText(singleTokenIpv6, FAKE_HOME);
    expect(sSingleIpv6).toBe("https://[::1]:7842/[REDACTED_PATH]");
    expect(sSingleIpv6).not.toContain("mySecretToken123");

    // Clean non-secret URL stays intact.
    expect(scrubPlaybookText("See https://docs.example.com/guide.", FAKE_HOME)).toBe(
      "See https://docs.example.com/guide.",
    );

    const t0 = performance.now();
    scrubPlaybookText(`http://[::1]${"]".repeat(30_000)}`, FAKE_HOME);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("scrubs non-HTTP credentialed URIs, comma/semicolon URLs, fragment/prefixed secret params, and Authorization Basic/Digest/Token headers in O(N) time", () => {
    // 1. Non-HTTP credentialed URIs (redacted before EMAIL_REGEX).
    expect(
      scrubPlaybookText("postgres://admin:SuperSecretPass@127.0.0.1:5432/prod", FAKE_HOME),
    ).toBe("postgres://[REDACTED]@127.0.0.1:5432/prod");
    expect(scrubPlaybookText("postgresql://dbuser:DbSecret@db.internal:5432/app", FAKE_HOME)).toBe(
      "postgresql://[REDACTED]@db.internal:5432/app",
    );
    expect(scrubPlaybookText("redis://:RedisPass99@127.0.0.1:6379/0", FAKE_HOME)).toBe(
      "redis://[REDACTED]@127.0.0.1:6379/0",
    );
    expect(scrubPlaybookText("rediss://onlyTok99@cache.internal:6380/0", FAKE_HOME)).toBe(
      "rediss://[REDACTED]@cache.internal:6380/0",
    );
    expect(scrubPlaybookText("mongodb+srv://dbuser:DbSecret@cluster.internal/app", FAKE_HOME)).toBe(
      "mongodb+srv://[REDACTED]@cluster.internal/app",
    );
    expect(scrubPlaybookText("mysql://root:RootPw123@127.0.0.1:3306/main", FAKE_HOME)).toBe(
      "mysql://[REDACTED]@127.0.0.1:3306/main",
    );
    expect(scrubPlaybookText("amqps://guest:AmqpPw@broker.internal:5671/vhost", FAKE_HOME)).toBe(
      "amqps://[REDACTED]@broker.internal:5671/vhost",
    );
    expect(scrubPlaybookText("wss://streamTok@stream.internal/events", FAKE_HOME)).toBe(
      "wss://[REDACTED]@stream.internal/events",
    );
    expect(scrubPlaybookText("ws://sockTok123@127.0.0.1:8080/live", FAKE_HOME)).toBe(
      "ws://[REDACTED]@127.0.0.1:8080/live",
    );

    // 2. Comma/semicolon inside URLs must NOT truncate before secret query/path; trailing ','/';' preserved.
    const commaUrl = scrubPlaybookText(
      "Fetched https://api.example.com/v1/items/a,b;c?token=secretVal99, next https://docs.example.com/a,b;c;",
      FAKE_HOME,
    );
    expect(commaUrl).toBe(
      "Fetched https://api.example.com/[REDACTED_PATH], next https://docs.example.com/a,b;c;",
    );
    expect(commaUrl).not.toContain("secretVal99");

    const semiSecret = scrubPlaybookText(
      "Hit https://api.example.com/path;jsessionid=xyz?api_key=semiSecret42; retry",
      FAKE_HOME,
    );
    expect(semiSecret).toBe("Hit https://api.example.com/[REDACTED_PATH]; retry");
    expect(semiSecret).not.toContain("semiSecret42");

    // 3. URL fragment tokens (#access_token=, #id_token=, #refresh-token=) and prefixed/hyphenated secret query params.
    const secretUrls = [
      "https://app.example.com/cb#access_token=fragAccessTok99",
      "https://app.example.com/cb#id_token=fragIdTok88",
      "https://app.example.com/cb#refresh-token=fragRefTok77",
      "https://api.example.com/v1?x-api-key=xApiVal11",
      "https://api.example.com/v1?x_api_key=xApiVal22",
      "https://api.example.com/v1?api-key=apiKeyVal33",
      "https://api.example.com/v1?foo=1&client_secret=cliSec44",
      "https://api.example.com/v1?foo=1&client-secret=cliSec55",
      "https://api.example.com/v1?private-key=privKey77",
      "https://api.example.com/v1?private_key=privKey78",
      "https://api.example.com/v1?session_token=sessTok88",
      "https://api.example.com/v1?oauth_token=oauthTok99",
      "https://api.example.com/v1?auth-token=authTok00",
    ];
    for (const u of secretUrls) {
      const scrubbed = scrubPlaybookText(`Redirect ${u}, done`, FAKE_HOME);
      expect(scrubbed).toMatch(
        /^Redirect https:\/\/(?:app|api)\.example\.com\/\[REDACTED_PATH\], done$/,
      );
      expect(scrubbed).not.toContain("=");
    }
    expect(
      scrubPlaybookText(
        "Redirect https://api.example.com/v1?webhook-secret=whSec66, done",
        FAKE_HOME,
      ),
    ).toBe("Redirect [REDACTED_WEBHOOK_URL], done");
    // Benign URL with fragment/query remains untouched.
    expect(
      scrubPlaybookText("See https://docs.example.com/guide?page=2#section-overview.", FAKE_HOME),
    ).toBe("See https://docs.example.com/guide?page=2#section-overview.");

    // 4. Authorization / Proxy-Authorization Basic, Digest, Token credentials.
    const basicCred = ["dXNl", "cjpw", "YXNz", "MTIz"].join("");
    expect(scrubPlaybookText(`Authorization: Basic ${basicCred}`, FAKE_HOME)).toBe(
      "Authorization: Basic [REDACTED]",
    );
    expect(scrubPlaybookText(`Proxy-Authorization: Basic ${basicCred}`, FAKE_HOME)).toBe(
      "Proxy-Authorization: Basic [REDACTED]",
    );
    expect(scrubPlaybookText("authorization:\tDigest\tdigestSecret99", FAKE_HOME)).toBe(
      "authorization: Digest [REDACTED]",
    );
    expect(scrubPlaybookText("Authorization: Token myTokenVal99", FAKE_HOME)).toBe(
      "Authorization: Token [REDACTED]",
    );

    // 5. Linear O(N) performance on adversarial inputs.
    const tStart = performance.now();
    scrubPlaybookText(
      `Authorization: Basic ${" ".repeat(20_000)} x ${"postgres://u".repeat(3_000)} https://example.com/${",".repeat(15_000)}?x-api-key=abc`,
      FAKE_HOME,
    );
    expect(performance.now() - tStart).toBeLessThan(100);
  });
});
