import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HeadraceStore } from "../src/store.js";
import {
  MAX_COST_OVERRIDE_ENTRIES,
  MAX_SUBSCRIPTION_COST_USD,
  SubscriptionCostValidationError,
  buildEffectiveSubscriptionCostsView,
  classifyCostTarget,
  formatSubscriptionCostsTable,
  resetSubscriptionCostOverrides,
  saveSubscriptionCostOverrides,
  setSubscriptionCostOverride,
  validateSubscriptionCostOverrides,
  validateSubscriptionCostValue,
} from "../src/subscriptionCosts.js";
import {
  DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD,
  type TelemetryHistoryPoint,
  computeSubscriptionRoiAnalytics,
  loadSubscriptionCostOverrides,
  resolveSubscriptionCostsPath,
} from "../src/telemetryHistory.js";
import type { AccountRecord } from "../src/types.js";

const BASE_NOW = Date.parse("2026-12-29T18:00:00.000Z");
const DAY_MS = 24 * 3_600_000;
const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v13-costs-core-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempStore(): HeadraceStore {
  const store = new HeadraceStore(makeTempDir());
  store.initDirs();
  return store;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeAccount(overrides: Partial<AccountRecord> & { id: string }): AccountRecord {
  return {
    id: overrides.id,
    label: overrides.label ?? overrides.id,
    provider: overrides.provider ?? "anthropic",
    planName: overrides.planName ?? "claude-max-20x",
    ...(overrides.planGroup ? { planGroup: overrides.planGroup } : {}),
    billingKind: overrides.billingKind ?? "subscription",
    adapterKind: overrides.adapterKind ?? "claude_cli",
    ...(overrides.useHostHome !== undefined ? { useHostHome: overrides.useHostHome } : {}),
    models: overrides.models ?? ["claude-opus-4-6"],
    maxConcurrency: 2,
    activeTasks: 0,
    zeroDataRetention: false,
    allowedTrustTiers: ["public", "private"],
    health: overrides.health ?? "healthy",
    reliabilityScore: 0.99,
    quota: {
      capturedAt: new Date(BASE_NOW).toISOString(),
      source: "local_telemetry",
      windows: [
        {
          kind: "weekly",
          remainingFraction: 0.6,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
        },
      ],
    },
  };
}

describe("v1.3.0 Pillar 1 — Subscription Cost Validation, Persistence & Effective View", () => {
  it("strictly validates USD values (0..10,000, finite, rounded to 2 decimals)", () => {
    expect(MAX_SUBSCRIPTION_COST_USD).toBe(10_000);
    expect(MAX_COST_OVERRIDE_ENTRIES).toBe(128);

    expect(validateSubscriptionCostValue(0, "usd")).toBe(0);
    expect(Object.is(validateSubscriptionCostValue(-0, "usd"), -0)).toBe(false);
    expect(validateSubscriptionCostValue(20, "usd")).toBe(20);
    expect(validateSubscriptionCostValue(199.994, "usd")).toBe(199.99);
    expect(validateSubscriptionCostValue(199.995, "usd")).toBe(200);
    expect(validateSubscriptionCostValue(10_000, "usd")).toBe(10_000);

    for (const bad of [
      -0.01,
      -1,
      10_000.01,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "200",
      true,
      null,
      undefined,
      {},
      [],
    ]) {
      expect(() => validateSubscriptionCostValue(bad, "usd")).toThrow(
        SubscriptionCostValidationError,
      );
    }
  });

  it("rejects prototype pollution, unknown keys, emails/paths/secrets, non-plain objects, null deletions when disabled, and >128 entries", () => {
    // Non-plain objects & arrays
    for (const bad of [null, undefined, [], "str", 123, new Date(), new Map()]) {
      expect(() => validateSubscriptionCostOverrides(bad)).toThrow(SubscriptionCostValidationError);
    }

    // Altered prototype object
    const alteredProto = Object.create({ polluted: true }) as Record<string, unknown>;
    expect(() => validateSubscriptionCostOverrides(alteredProto)).toThrow(
      SubscriptionCostValidationError,
    );

    // Unknown top-level keys
    expect(() =>
      validateSubscriptionCostOverrides({ byAccountId: { "claude-1": 200 }, extra: 1 }),
    ).toThrow(SubscriptionCostValidationError);

    // Prototype pollution via JSON.parse at top-level and nested
    expect(() =>
      validateSubscriptionCostOverrides(JSON.parse('{"__proto__":{"polluted":true}}')),
    ).toThrow(SubscriptionCostValidationError);
    expect(() =>
      validateSubscriptionCostOverrides(JSON.parse('{"byAccountId":{"__proto__":200}}')),
    ).toThrow(SubscriptionCostValidationError);
    expect(() =>
      validateSubscriptionCostOverrides(JSON.parse('{"byAccountId":{"constructor":200}}')),
    ).toThrow(SubscriptionCostValidationError);
    expect(() =>
      validateSubscriptionCostOverrides(JSON.parse('{"byPlanGroup":{"prototype":200}}')),
    ).toThrow(SubscriptionCostValidationError);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Emails, paths, secrets, whitespace, invalid providers
    expect(() =>
      validateSubscriptionCostOverrides({ byAccountId: { "alice@example.com": 100 } }),
    ).toThrow(SubscriptionCostValidationError);
    expect(() =>
      validateSubscriptionCostOverrides({ byAccountId: { "/Users/alice/claude": 100 } }),
    ).toThrow(SubscriptionCostValidationError);
    expect(() =>
      validateSubscriptionCostOverrides({
        byAccountId: { "sk-ant-api03-1234567890123456789012345": 100 },
      }),
    ).toThrow(SubscriptionCostValidationError);
    expect(() =>
      validateSubscriptionCostOverrides({ byPlanGroup: { "alice@example.com": 100 } }),
    ).toThrow(SubscriptionCostValidationError);
    expect(() =>
      validateSubscriptionCostOverrides({ byPlanGroup: { "../etc/passwd": 100 } }),
    ).toThrow(SubscriptionCostValidationError);
    expect(() => validateSubscriptionCostOverrides({ byProvider: { bogus: 100 } })).toThrow(
      SubscriptionCostValidationError,
    );

    // Null deletion only allowed when allowNullDeletions: true
    expect(() => validateSubscriptionCostOverrides({ byAccountId: { "claude-1": null } })).toThrow(
      SubscriptionCostValidationError,
    );
    expect(
      validateSubscriptionCostOverrides(
        { byAccountId: { "claude-1": null }, byProvider: { openai: 150.456 } },
        { allowNullDeletions: true },
      ),
    ).toEqual({
      byAccountId: { "claude-1": null },
      byPlanGroup: {},
      byProvider: { openai: 150.46 },
    });

    // Entry count limit (128 allowed, 129 rejected)
    const exact128: Record<string, number> = {};
    for (let i = 0; i < MAX_COST_OVERRIDE_ENTRIES; i += 1) {
      exact128[`acc-${i}`] = 20;
    }
    expect(
      Object.keys(validateSubscriptionCostOverrides({ byAccountId: exact128 }).byAccountId),
    ).toHaveLength(128);

    const over128: Record<string, number> = { ...exact128, "acc-extra": 20 };
    expect(() => validateSubscriptionCostOverrides({ byAccountId: over128 })).toThrow(
      SubscriptionCostValidationError,
    );
  });

  it("classifies CLI targets accurately across provider, planGroup, account, and explicit scope aliases", () => {
    const accounts = [
      makeAccount({ id: "claude-main", planGroup: "team-shared-group" }),
      makeAccount({ id: "codex-1", provider: "openai", planGroup: "openai:sub-abc123def456" }),
    ];

    expect(classifyCostTarget("anthropic", accounts)).toEqual({
      scope: "provider",
      key: "anthropic",
    });
    expect(classifyCostTarget("team-shared-group", accounts)).toEqual({
      scope: "planGroup",
      key: "team-shared-group",
    });
    expect(classifyCostTarget("anthropic:sub-deadbeef1234", accounts)).toEqual({
      scope: "planGroup",
      key: "anthropic:sub-deadbeef1234",
    });
    expect(classifyCostTarget("claude-main", accounts)).toEqual({
      scope: "account",
      key: "claude-main",
    });

    // Explicit scope overrides auto-detection & normalizes plan-group alias
    expect(classifyCostTarget("anthropic", accounts, "account")).toEqual({
      scope: "account",
      key: "anthropic",
    });
    expect(classifyCostTarget("custom-group", accounts, "plan-group")).toEqual({
      scope: "planGroup",
      key: "custom-group",
    });
    expect(classifyCostTarget("OPENAI", accounts, "provider")).toEqual({
      scope: "provider",
      key: "openai",
    });

    // Invalid targets / scopes
    expect(() => classifyCostTarget("alice@example.com", accounts)).toThrow(
      SubscriptionCostValidationError,
    );
    expect(() => classifyCostTarget("__proto__", accounts)).toThrow(
      SubscriptionCostValidationError,
    );
    expect(() => classifyCostTarget("not-a-provider", accounts, "provider")).toThrow(
      SubscriptionCostValidationError,
    );
  });

  it("persists atomically to canonical $HEADRACE_HOME/subscription-costs.json with 0600 perms, symlink guards, merge/replace/reset, and concurrent locking", async () => {
    const store = makeTempStore();
    const costsPath = resolveSubscriptionCostsPath(store);
    expect(costsPath).toBe(path.join(store.homeDir, "subscription-costs.json"));

    // Set via thin wrapper
    const afterSet = await setSubscriptionCostOverride(store, "account", "claude-1", 175.5);
    expect(afterSet).toEqual({
      schemaVersion: 1,
      byAccountId: { "claude-1": 175.5 },
    });
    expect(fs.existsSync(costsPath)).toBe(true);
    if (process.platform !== "win32") {
      const mode = fs.statSync(costsPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Concurrent merge writes under withVaultLock must not lose updates
    await Promise.all([
      setSubscriptionCostOverride(store, "planGroup", "openai:sub-team1", 80),
      setSubscriptionCostOverride(store, "provider", "google", 35),
      setSubscriptionCostOverride(store, "account", "claude-2", 120),
    ]);
    const loadedConcurrent = loadSubscriptionCostOverrides(store);
    expect(loadedConcurrent).toEqual({
      schemaVersion: 1,
      byAccountId: { "claude-1": 175.5, "claude-2": 120 },
      byPlanGroup: { "openai:sub-team1": 80 },
      byProvider: { google: 35 },
    });

    // Single reset deletes only target
    const afterSingleReset = await resetSubscriptionCostOverrides(store, {
      scope: "account",
      key: "claude-1",
    });
    expect(afterSingleReset).toEqual({
      schemaVersion: 1,
      byAccountId: { "claude-2": 120 },
      byPlanGroup: { "openai:sub-team1": 80 },
      byProvider: { google: 35 },
    });

    // Replace overwrites everything cleanly
    const afterReplace = await saveSubscriptionCostOverrides(store, {
      mode: "replace",
      byProvider: { anthropic: 150 },
    });
    expect(afterReplace).toEqual({
      schemaVersion: 1,
      byProvider: { anthropic: 150 },
    });

    // Full reset clears all overrides by writing {}
    const afterResetAll = await resetSubscriptionCostOverrides(store);
    expect(afterResetAll).toEqual({});
    expect(JSON.parse(fs.readFileSync(costsPath, "utf8"))).toEqual({});

    // Post-merge >128 cap enforced before touching disk
    const first100: Record<string, number> = {};
    for (let i = 0; i < 100; i += 1) first100[`a-${i}`] = 10;
    await saveSubscriptionCostOverrides(store, { mode: "replace", byAccountId: first100 });
    const extra30: Record<string, number> = {};
    for (let i = 0; i < 30; i += 1) extra30[`b-${i}`] = 10;
    await expect(
      saveSubscriptionCostOverrides(store, { mode: "merge", byAccountId: extra30 }),
    ).rejects.toThrow(SubscriptionCostValidationError);
    expect(Object.keys(loadSubscriptionCostOverrides(store).byAccountId ?? {})).toHaveLength(100);

    // Symlink target refusal
    const symStore = makeTempStore();
    const decoyTarget = path.join(makeTempDir("headrace-decoy-"), "target.json");
    fs.writeFileSync(decoyTarget, "{}", "utf8");
    fs.symlinkSync(decoyTarget, resolveSubscriptionCostsPath(symStore));
    await expect(setSubscriptionCostOverride(symStore, "provider", "openai", 20)).rejects.toThrow(
      /symlink/i,
    );
  });

  it("builds effective view with exact override priority, shared planGroup deduplication, zero-PII scrubbing, and ROI parity with telemetryHistory", async () => {
    const store = makeTempStore();
    const fakeHome = "/Users/secretuser";

    const accounts: AccountRecord[] = [
      makeAccount({
        id: "claude-primary",
        label:
          "Claude alice@example.com /Users/secretuser/.claude-work sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
        provider: "anthropic",
        planName: "claude-max-20x",
        planGroup: "anthropic:sub-shared01",
        useHostHome: true,
      }),
      makeAccount({
        id: "claude-sibling",
        label: "Claude Sibling Profile",
        provider: "anthropic",
        planName: "claude-max-20x",
        planGroup: "anthropic:sub-shared01",
      }),
      makeAccount({
        id: "codex-work",
        label: "Codex Work",
        provider: "openai",
        planName: "chatgpt-pro",
        planGroup: "openai:sub-team99",
      }),
      makeAccount({
        id: "gemini-pro",
        label: "Gemini CLI",
        provider: "google",
        planName: "google-ai-pro",
      }),
      makeAccount({
        id: "anthropic-payg",
        label: "Anthropic API PAYG",
        provider: "anthropic",
        billingKind: "api_payg",
      }),
      makeAccount({
        id: "ollama-local",
        label: "Ollama Local",
        provider: "local",
        billingKind: "local_free",
      }),
    ];

    await saveSubscriptionCostOverrides(store, {
      mode: "replace",
      byAccountId: { "claude-primary": 180 },
      byPlanGroup: { "openai:sub-team99": 90 },
      byProvider: { google: 25, anthropic: 999 },
    });

    const overrides = loadSubscriptionCostOverrides(store);
    const snapshot = buildEffectiveSubscriptionCostsView({
      accounts,
      overrides,
      nowMs: BASE_NOW,
      homeDir: fakeHome,
    });

    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.maxCostUsd).toBe(MAX_SUBSCRIPTION_COST_USD);
    expect(snapshot.defaults).toBe(DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD);

    const byId = new Map(snapshot.effective.map((e) => [e.accountId, e]));
    expect(byId.get("claude-primary")).toMatchObject({
      monthlyUsd: 180,
      costSource: "configured",
      matchedScope: "account",
      overrideKey: "claude-primary",
    });
    expect(byId.get("claude-sibling")).toMatchObject({
      monthlyUsd: 0,
      costSource: "shared_plan_group",
      matchedScope: "none",
    });
    expect(byId.get("codex-work")).toMatchObject({
      monthlyUsd: 90,
      costSource: "configured",
      matchedScope: "planGroup",
      overrideKey: "openai:sub-team99",
    });
    expect(byId.get("gemini-pro")).toMatchObject({
      monthlyUsd: 25,
      costSource: "configured",
      matchedScope: "provider",
      overrideKey: "google",
    });
    // PAYG and local_free are NOT overridden by byProvider!
    expect(byId.get("anthropic-payg")).toMatchObject({
      monthlyUsd: 0,
      costSource: "api_payg",
      matchedScope: "none",
    });
    expect(byId.get("ollama-local")).toMatchObject({
      monthlyUsd: 0,
      costSource: "local_free",
      matchedScope: "none",
    });

    // Total monthly USD: 180 + 0 (shared) + 90 + 25 + 0 (PAYG) + 0 (free) = 295
    expect(snapshot.totalMonthlyUsd).toBe(295);

    // Zero-PII check across snapshot & formatted table
    const serialized = JSON.stringify(snapshot);
    const table = formatSubscriptionCostsTable(snapshot);
    for (const secret of [
      "alice@example.com",
      "/Users/secretuser",
      "secretuser",
      "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
    ]) {
      expect(serialized).not.toContain(secret);
      expect(table).not.toContain(secret);
    }
    expect(table).toContain("Headrace Subscription Costs & Monthly Budget");
    expect(table).toContain("cfg (account)");
    expect(table).toContain("shared");
    expect(table).toContain("PAYG");
    expect(table).toContain("free");
    expect(table).toContain("Total Monthly Budget: $295.00/mo");

    // Verify 100% ROI parity with telemetryHistory.ts!
    const historyPoint: TelemetryHistoryPoint = {
      schemaVersion: 1,
      timestamp: new Date(BASE_NOW).toISOString(),
      source: "manual_sync",
      pools: accounts.map((acc) => ({
        key: acc.id,
        accountId: acc.id,
        label: acc.label,
        provider: acc.provider,
        planName: acc.planName,
        planGroup: acc.planGroup,
        billingKind: acc.billingKind,
        remainingPercent: 70,
        burnUsd24h: acc.id === "claude-primary" ? 29.5 : 0,
        turns24h: acc.id === "claude-primary" ? 15 : 0,
      })),
      totalBurnUsd24h: 29.5,
      totalTurns24h: 15,
      totalTokens24h: 100_000,
      ledgerAvoidedPaygUsd: 0,
      ledgerRescuedSpilloverUsd: 0,
      activeSessions: 1,
      stalledSessions: 0,
    };

    const report = computeSubscriptionRoiAnalytics([historyPoint], {
      days: 7,
      nowMs: BASE_NOW,
      costOverrides: loadSubscriptionCostOverrides(store),
    });
    expect(report.roi.monthlySubscriptionCostUsd).toBe(snapshot.totalMonthlyUsd);
    // 1 observed day of $295/mo => $9.833... prorated, $29.50 API value => 3.0x ROI!
    expect(report.roi.roiMultiple).toBe(3);

    // Aligned MAX_OVERRIDE_USD = 10_000 in loadSubscriptionCostOverrides drops >10_000 values
    fs.writeFileSync(
      resolveSubscriptionCostsPath(store),
      JSON.stringify({
        schemaVersion: 1,
        byAccountId: { "claude-primary": 10_001, "claude-ok": 10_000, __proto__: 50 },
      }),
      "utf8",
    );
    const reloaded = loadSubscriptionCostOverrides(store);
    expect(reloaded.byAccountId).toEqual({ "claude-ok": 10_000 });
  });

  it("maintains shared planGroup override scope parity between costs view and ROI analytics, handles case-insensitive planGroup patches, scrubs secret/PII keys, and guards symlinked homeDir", async () => {
    const home = makeTempDir();
    const store = new HeadraceStore(home);

    const sharedAccounts: AccountRecord[] = [
      makeAccount({
        id: "claude-a",
        label: "Claude A",
        provider: "anthropic",
        planName: "Claude Max",
        planGroup: "anthropic:sub-shared01",
      }),
      makeAccount({
        id: "claude-b",
        label: "Claude B",
        provider: "anthropic",
        planName: "Claude Max",
        planGroup: "anthropic:sub-shared01",
      }),
    ];

    // Provider/planGroup override $100 + per-account override on lower-burn sibling claude-b = $200
    await saveSubscriptionCostOverrides(store, {
      mode: "replace",
      byPlanGroup: { "anthropic:sub-shared01": 100 },
      byAccountId: { "claude-b": 200 },
    });

    const loaded = loadSubscriptionCostOverrides(store);
    const costsView = buildEffectiveSubscriptionCostsView({
      accounts: sharedAccounts,
      overrides: loaded,
      nowMs: BASE_NOW,
    });
    expect(costsView.totalMonthlyUsd).toBe(200);

    const historyPoint: TelemetryHistoryPoint = {
      schemaVersion: 1,
      timestamp: new Date(BASE_NOW).toISOString(),
      source: "manual_sync",
      pools: [
        {
          key: "claude-a",
          accountId: "claude-a",
          label: "Claude A",
          provider: "anthropic",
          planName: "Claude Max",
          planGroup: "anthropic:sub-shared01",
          billingKind: "subscription",
          remainingPercent: 40,
          burnUsd24h: 50,
          turns24h: 20,
        },
        {
          key: "claude-b",
          accountId: "claude-b",
          label: "Claude B",
          provider: "anthropic",
          planName: "Claude Max",
          planGroup: "anthropic:sub-shared01",
          billingKind: "subscription",
          remainingPercent: 80,
          burnUsd24h: 10,
          turns24h: 4,
        },
      ],
      totalBurnUsd24h: 60,
      totalTurns24h: 24,
      totalTokens24h: 100_000,
      ledgerAvoidedPaygUsd: 0,
      ledgerRescuedSpilloverUsd: 0,
      activeSessions: 1,
      stalledSessions: 0,
    };

    const roiReport = computeSubscriptionRoiAnalytics([historyPoint], {
      days: 7,
      nowMs: BASE_NOW,
      costOverrides: loaded,
    });
    // Exact parity: both /api/costs and /api/history pick the more-specific byAccountId ($200)
    expect(roiReport.roi.monthlySubscriptionCostUsd).toBe(200);

    // Case-insensitive byPlanGroup merge & delete removes prior mixed-case entry
    await saveSubscriptionCostOverrides(store, {
      mode: "replace",
      byPlanGroup: { "anthropic:Sub-MixedCase": 150 },
    });
    const afterUpdate = await saveSubscriptionCostOverrides(store, {
      mode: "merge",
      byPlanGroup: { "anthropic:sub-mixedcase": 175 },
    });
    expect(Object.keys(afterUpdate.byPlanGroup ?? {})).toEqual(["anthropic:sub-mixedcase"]);
    expect(afterUpdate.byPlanGroup?.["anthropic:sub-mixedcase"]).toBe(175);

    const afterDelete = await saveSubscriptionCostOverrides(store, {
      mode: "merge",
      byPlanGroup: { "ANTHROPIC:SUB-MIXEDCASE": null },
    });
    expect(afterDelete.byPlanGroup).toBeUndefined();

    // Replace mode also deduplicates case-variant byPlanGroup keys cleanly
    const afterReplaceDedup = await saveSubscriptionCostOverrides(store, {
      mode: "replace",
      byPlanGroup: { "anthropic:TeamA": 100, "anthropic:teama": 200 },
    });
    expect(Object.keys(afterReplaceDedup.byPlanGroup ?? {})).toEqual(["anthropic:teama"]);
    expect(afterReplaceDedup.byPlanGroup?.["anthropic:teama"]).toBe(200);

    // Null-prototype override object is accepted cleanly
    const nullProtoMap = Object.create(null) as Record<string, number>;
    nullProtoMap["claude-a"] = 123;
    const savedNullProto = await saveSubscriptionCostOverrides(store, {
      mode: "replace",
      byAccountId: nullProtoMap,
    });
    expect(savedNullProto.byAccountId).toEqual({ "claude-a": 123 });

    // Hand-edited secret keys on disk are dropped by loadSubscriptionCostOverrides AND snapshot sanitizer
    fs.writeFileSync(
      resolveSubscriptionCostsPath(store),
      JSON.stringify({
        schemaVersion: 1,
        byAccountId: {
          "claude-a": 120,
          "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456": 999,
        },
        byPlanGroup: {
          "anthropic:sub-shared01": 100,
          "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456": 888,
        },
      }),
      "utf8",
    );
    const loadedSafe = loadSubscriptionCostOverrides(store);
    expect(loadedSafe.byAccountId).toEqual({ "claude-a": 120 });
    expect(loadedSafe.byPlanGroup).toEqual({ "anthropic:sub-shared01": 100 });

    const directSnapshot = buildEffectiveSubscriptionCostsView({
      accounts: sharedAccounts,
      overrides: {
        byAccountId: {
          "claude-a": 120,
          "alice@example.com": 500,
          "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456": 500,
        },
      },
      nowMs: BASE_NOW,
    });
    const snapJson = JSON.stringify(directSnapshot);
    expect(snapJson).not.toContain("alice@example.com");
    expect(snapJson).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456");

    // Symlinked store.homeDir is refused by saveSubscriptionCostOverrides
    const realTargetDir = makeTempDir();
    const symlinkHome = path.join(makeTempDir(), "linked-home");
    fs.symlinkSync(realTargetDir, symlinkHome);
    const symlinkStore = new HeadraceStore(symlinkHome);
    await expect(
      saveSubscriptionCostOverrides(symlinkStore, {
        mode: "replace",
        byProvider: { anthropic: 200 },
      }),
    ).rejects.toThrow(/symlink/i);
  });
});
