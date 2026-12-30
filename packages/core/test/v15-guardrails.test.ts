import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AccountRecord,
  DEFAULT_GUARDRAILS_CONFIG,
  type GuardrailsConfig,
  GuardrailsValidationError,
  HeadraceStore,
  QuotaReservationBook,
  type SpilloverLedgerEntry,
  computeCurrentSpendFromStore,
  evaluateGuardrails,
  loadGuardrailsConfig,
  resetGuardrailsConfig,
  resolveAccountReserveFloor,
  routeTask,
  saveGuardrailsConfig,
  validateGuardrailsConfig,
} from "../src/index.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const BASE_NOW = Date.parse("2026-12-29T18:00:00.000Z");

const tempDirs: string[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v15-guardrails-"));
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

function makeDualPoolAndLocalAccounts(nowMs = BASE_NOW): AccountRecord[] {
  const capturedAt = new Date(nowMs).toISOString();
  const resetsAt = new Date(nowMs + 3 * DAY_MS).toISOString();
  return [
    {
      id: "claude-primary",
      label: "Claude Max alice@corp.com /Users/alice/secret",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.18,
            windowDurationMs: 7 * DAY_MS,
            resetsAt,
          },
        ],
      },
    },
    {
      id: "antigravity-1",
      label: "Antigravity Dual-Pool",
      provider: "antigravity",
      planName: "ai-ultra",
      billingKind: "subscription",
      quotaPools: {
        gemini: { label: "Gemini", modelPatterns: ["gemini-*"] },
        "3p": { label: "Third-Party", modelPatterns: ["claude-*", "gpt-*"] },
      },
      models: ["gemini-4-neon-high", "claude-sonnet-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.82,
            windowDurationMs: 7 * DAY_MS,
            resetsAt,
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.15,
            windowDurationMs: 7 * DAY_MS,
            resetsAt,
          },
        ],
      },
    },
    {
      id: "ollama-local",
      label: "Ollama Local",
      provider: "local",
      planName: "local-ollama",
      billingKind: "local_free",
      models: ["qwen3-coder-local"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.95,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [],
      },
    },
  ];
}

describe("v1.5.0 Pillar 1 — Core Autonomous Quota & Spend Guardrails", () => {
  it("validates guardrails config strictly and rejects invalid ranges, inverted caps, prototype pollution, PII/secret keys, and >128 pool keys", () => {
    const valid = validateGuardrailsConfig({
      schemaVersion: 1,
      enabled: true,
      defaultReserveFloorPct: 20,
      providerReserveFloors: { anthropic: 25, openai: 15 },
      poolReserveFloors: {
        "antigravity:3p": 30,
        "claude-primary": 22.5,
        "antigravity-1:gemini": 0,
      },
      softDailyUsd: 25,
      hardDailyUsd: 50,
      softMonthlyUsd: 400,
      hardMonthlyUsd: 400,
      onBudgetExceeded: "downgrade_local",
    });

    expect(valid.enabled).toBe(true);
    expect(valid.defaultReserveFloorPct).toBe(20);
    expect(valid.providerReserveFloors).toEqual({ anthropic: 25, openai: 15 });
    expect(valid.poolReserveFloors).toEqual({
      "antigravity:3p": 30,
      "claude-primary": 22.5,
      "antigravity-1:gemini": 0,
    });
    expect(valid.softDailyUsd).toBe(25);
    expect(valid.hardDailyUsd).toBe(50);
    expect(valid.softMonthlyUsd).toBe(400);
    expect(valid.hardMonthlyUsd).toBe(400);
    expect(valid.onBudgetExceeded).toBe("downgrade_local");

    // Non-plain objects & unknown keys
    expect(() => validateGuardrailsConfig(null)).toThrow(GuardrailsValidationError);
    expect(() => validateGuardrailsConfig([])).toThrow(GuardrailsValidationError);
    expect(() => validateGuardrailsConfig("bad")).toThrow(GuardrailsValidationError);
    expect(() => validateGuardrailsConfig({ enabled: true, extra: 1 })).toThrow(
      GuardrailsValidationError,
    );

    // Prototype pollution keys
    expect(() => validateGuardrailsConfig(JSON.parse('{"__proto__":{"polluted":true}}'))).toThrow(
      GuardrailsValidationError,
    );
    expect(() => validateGuardrailsConfig({ constructor: {} })).toThrow(GuardrailsValidationError);
    expect(() =>
      validateGuardrailsConfig({
        poolReserveFloors: JSON.parse('{"__proto__": 20}'),
      }),
    ).toThrow(GuardrailsValidationError);
    expect(() =>
      validateGuardrailsConfig({
        providerReserveFloors: JSON.parse('{"prototype": 10}'),
      }),
    ).toThrow(GuardrailsValidationError);

    // Reserve floor bounds
    expect(() => validateGuardrailsConfig({ defaultReserveFloorPct: -1 })).toThrow(
      GuardrailsValidationError,
    );
    expect(() => validateGuardrailsConfig({ defaultReserveFloorPct: 95.1 })).toThrow(
      GuardrailsValidationError,
    );
    expect(() => validateGuardrailsConfig({ defaultReserveFloorPct: Number.NaN })).toThrow(
      GuardrailsValidationError,
    );
    expect(() =>
      validateGuardrailsConfig({ defaultReserveFloorPct: Number.POSITIVE_INFINITY }),
    ).toThrow(GuardrailsValidationError);

    // Budget cap bounds & soft > hard
    expect(() => validateGuardrailsConfig({ softDailyUsd: -5 })).toThrow(GuardrailsValidationError);
    expect(() => validateGuardrailsConfig({ hardDailyUsd: 100_001 })).toThrow(
      GuardrailsValidationError,
    );
    expect(() => validateGuardrailsConfig({ hardMonthlyUsd: 1_000_001 })).toThrow(
      GuardrailsValidationError,
    );
    expect(() => validateGuardrailsConfig({ softDailyUsd: 60, hardDailyUsd: 50 })).toThrow(
      GuardrailsValidationError,
    );
    expect(() => validateGuardrailsConfig({ softMonthlyUsd: 500, hardMonthlyUsd: 400 })).toThrow(
      GuardrailsValidationError,
    );

    // Emails, host paths, traversal, secrets, and >128 pool keys
    for (const badKey of [
      "alice@example.com",
      "/Users/alice/repo",
      "C:\\Users\\alice",
      "../escape",
      "sk-proj-1234567890abcdefghij",
      "ghp_1234567890abcdefghijklmnop",
      "a:b:c",
    ]) {
      expect(
        () => validateGuardrailsConfig({ poolReserveFloors: { [badKey]: 20 } }),
        `expected rejection for key '${badKey}'`,
      ).toThrow(GuardrailsValidationError);
    }

    const tooManyPools: Record<string, number> = {};
    for (let i = 0; i < 129; i += 1) {
      tooManyPools[`acc-${i}`] = 10;
    }
    expect(() => validateGuardrailsConfig({ poolReserveFloors: tooManyPools })).toThrow(
      GuardrailsValidationError,
    );
  });

  it("persists guardrails atomically at 0600 under vault lock, supports merge/replace/reset, and refuses symlinks before locking", async () => {
    const store = makeTempStore();
    expect(loadGuardrailsConfig(store)).toEqual(DEFAULT_GUARDRAILS_CONFIG);

    const saved = await saveGuardrailsConfig(store, {
      mode: "replace",
      enabled: true,
      defaultReserveFloorPct: 20,
      providerReserveFloors: { anthropic: 30 },
      poolReserveFloors: { "antigravity:3p": 35 },
      softDailyUsd: 10,
      hardDailyUsd: 25,
      onBudgetExceeded: "downgrade_local",
      nowMs: BASE_NOW,
    });
    expect(saved.enabled).toBe(true);
    expect(saved.updatedAt).toBe(new Date(BASE_NOW).toISOString());

    const stat = fs.lstatSync(store.guardrailsPath);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    // Zero temp files left behind
    const siblings = fs.readdirSync(store.homeDir).filter((f) => f.includes(".tmp."));
    expect(siblings).toHaveLength(0);

    // Merge updates & null clears
    const merged = await saveGuardrailsConfig(store, {
      mode: "merge",
      poolReserveFloors: { "antigravity:3p": null, "claude-primary": 15 },
      softDailyUsd: null,
      hardDailyUsd: 40,
      nowMs: BASE_NOW + 1_000,
    });
    expect(merged.enabled).toBe(true);
    expect(merged.defaultReserveFloorPct).toBe(20);
    expect(merged.providerReserveFloors).toEqual({ anthropic: 30 });
    expect(merged.poolReserveFloors).toEqual({ "claude-primary": 15 });
    expect(merged.softDailyUsd).toBeUndefined();
    expect(merged.hardDailyUsd).toBe(40);

    // Reset restores defaults
    const reset = await resetGuardrailsConfig(store, BASE_NOW + 2_000);
    expect(reset.enabled).toBe(false);
    expect(reset.onBudgetExceeded).toBe("warn");
    expect(reset.defaultReserveFloorPct).toBeUndefined();
    expect(reset.poolReserveFloors).toBeUndefined();
    expect(loadGuardrailsConfig(store).enabled).toBe(false);

    // Symlinked guardrails.json MUST be rejected before acquiring lock
    const targetOutside = path.join(store.homeDir, "outside.json");
    fs.writeFileSync(targetOutside, "{}", { mode: 0o600 });
    fs.unlinkSync(store.guardrailsPath);
    fs.symlinkSync(targetOutside, store.guardrailsPath);

    expect(() => loadGuardrailsConfig(store)).toThrow(/symlink/i);
    await expect(saveGuardrailsConfig(store, { enabled: true })).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(store.locksDir, "guardrails.lock"))).toBe(false);

    // Symlinked homeDir MUST be rejected before acquiring lock
    const realHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v15-real-"));
    tempDirs.push(realHome);
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v15-link-"));
    tempDirs.push(linkParent);
    const linkedHome = path.join(linkParent, "linked-home");
    fs.symlinkSync(realHome, linkedHome);
    const symlinkStore = new HeadraceStore(linkedHome);
    expect(() => loadGuardrailsConfig(symlinkStore)).toThrow(/symlink/i);
    await expect(saveGuardrailsConfig(symlinkStore, { enabled: true })).rejects.toThrow(/symlink/i);
  });

  it("computes UTC calendar-day and UTC calendar-month USD spend from spillover ledger (subscription + PAYG)", () => {
    const store = makeTempStore();
    const mkEntry = (overrides: Partial<SpilloverLedgerEntry>): SpilloverLedgerEntry => ({
      timestamp: new Date(BASE_NOW).toISOString(),
      accountId: "claude-primary",
      accountLabel: "Claude Max",
      provider: "anthropic",
      billingKind: "subscription",
      modelId: "claude-opus-4-6",
      taskClass: "backend_implementation",
      promptTokens: 500_000,
      completionTokens: 500_000,
      totalTokens: 1_000_000,
      spilloverUrgency: 0.7,
      paceRatio: 1.5,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 25,
      ...overrides,
    });

    // Previous month (November 2026) — excluded from both daily and monthly
    store.appendLedgerEntry(
      mkEntry({
        timestamp: "2026-11-30T23:59:59.000Z",
        estimatedAvoidedPaygUsd: 100,
      }),
    );
    // Earlier in December 2026 — included in monthly only
    store.appendLedgerEntry(
      mkEntry({
        timestamp: "2026-12-10T12:00:00.000Z",
        estimatedAvoidedPaygUsd: 14.25,
      }),
    );
    // Today (2026-12-29 UTC) subscription entry — included in both daily & monthly
    store.appendLedgerEntry(
      mkEntry({
        timestamp: "2026-12-29T01:00:00.000Z",
        estimatedAvoidedPaygUsd: 6.5,
      }),
    );
    // Today (2026-12-29 UTC) PAYG entry (estimatedAvoidedPaygUsd=0, 1M tokens of gpt-5.4 @ $9/1M)
    store.appendLedgerEntry(
      mkEntry({
        timestamp: "2026-12-29T15:00:00.000Z",
        accountId: "openai-payg",
        provider: "openai",
        billingKind: "api_payg",
        modelId: "gpt-5.4",
        totalTokens: 1_000_000,
        rescuedSpillover: false,
        estimatedAvoidedPaygUsd: 0,
      }),
    );

    const spend = computeCurrentSpendFromStore(store, BASE_NOW);
    expect(spend.dailyUsd).toBe(15.5); // 6.5 + 9.0
    expect(spend.monthlyUsd).toBe(29.75); // 14.25 + 6.5 + 9.0
  });

  it("excludes local_free ledger entries from USD spend, avoids explicit+avoided double counting, and enforces null cap rejection in replace mode", async () => {
    const store = makeTempStore();
    const mkEntry = (
      overrides: Partial<SpilloverLedgerEntry> & Record<string, unknown>,
    ): SpilloverLedgerEntry =>
      ({
        timestamp: new Date(BASE_NOW).toISOString(),
        accountId: "claude-primary",
        accountLabel: "Claude Max",
        provider: "anthropic",
        billingKind: "subscription",
        modelId: "claude-opus-4-6",
        taskClass: "backend_implementation",
        promptTokens: 500_000,
        completionTokens: 500_000,
        totalTokens: 1_000_000,
        spilloverUrgency: 0.7,
        paceRatio: 1.5,
        rescuedSpillover: true,
        estimatedAvoidedPaygUsd: 0,
        ...overrides,
      }) as SpilloverLedgerEntry;

    // local_free entries MUST always return $0 even when estimatedAvoidedPaygUsd or explicit cost is non-zero
    store.appendLedgerEntry(
      mkEntry({
        accountId: "ollama-local",
        accountLabel: "Ollama Local",
        provider: "local",
        billingKind: "local_free",
        modelId: "deepseek-r1",
        estimatedAvoidedPaygUsd: 42.5,
      }),
    );
    store.appendLedgerEntry(
      mkEntry({
        accountId: "ollama-local",
        accountLabel: "Ollama Local",
        provider: "local",
        billingKind: "local_free",
        modelId: "qwen2.5-coder:32b",
        estimatedAvoidedPaygUsd: 19.99,
        estimatedCostUsd: 12.34,
      }),
    );

    const localOnlySpend = computeCurrentSpendFromStore(store, BASE_NOW);
    expect(localOnlySpend.dailyUsd).toBe(0);
    expect(localOnlySpend.monthlyUsd).toBe(0);

    // Entry with BOTH estimatedAvoidedPaygUsd and explicit estimatedCostUsd MUST prefer explicitCost (no double count!)
    store.appendLedgerEntry(
      mkEntry({
        accountId: "claude-primary",
        billingKind: "subscription",
        estimatedAvoidedPaygUsd: 18,
        estimatedCostUsd: 12.5,
      }),
    );
    const noDoubleCountSpend = computeCurrentSpendFromStore(store, BASE_NOW);
    expect(noDoubleCountSpend.dailyUsd).toBe(12.5);
    expect(noDoubleCountSpend.monthlyUsd).toBe(12.5);

    // Replace mode and validateGuardrailsConfig() reject null budget caps consistently with reserve floors
    expect(() => validateGuardrailsConfig({ softDailyUsd: null })).toThrow(
      GuardrailsValidationError,
    );
    expect(() => validateGuardrailsConfig({ hardDailyUsd: null })).toThrow(
      GuardrailsValidationError,
    );
    await expect(
      saveGuardrailsConfig(store, { mode: "replace", enabled: true, hardDailyUsd: null }),
    ).rejects.toThrow(GuardrailsValidationError);
  });

  it("deducts in-flight quotaReservations in evaluateGuardrails() with exact parity to routeTask()", () => {
    const accounts = makeDualPoolAndLocalAccounts();
    const claude = accounts[0] as AccountRecord;
    // Set remaining to 26% with 20% reserve floor -> safe when idle, protected once 10% is reserved in-flight
    claude.quota.windows[0] = {
      kind: "weekly",
      remainingFraction: 0.26,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
    };
    const ag = accounts[1] as AccountRecord;
    // Keep antigravity:3p above 20% too so only claude-primary triggers when reserved
    ag.quota.windows[1] = {
      kind: "weekly",
      poolId: "3p",
      remainingFraction: 0.5,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
    };

    const config: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultReserveFloorPct: 20,
      onBudgetExceeded: "warn",
    };

    const reservations = new QuotaReservationBook();
    const idleEval = evaluateGuardrails({
      accounts,
      config,
      trafficClass: "swarm",
      nowMs: BASE_NOW,
      quotaReservations: reservations,
    });
    expect(idleEval.protectedPools).toHaveLength(0);

    // Reserve 10% of claude-primary's weekly window -> effective remaining = 16% <= 20% floor
    const handle = reservations.reserve("claude-primary", { weekly: 0.1 }, 60_000, BASE_NOW);

    const burstEval = evaluateGuardrails({
      accounts,
      config,
      trafficClass: "swarm",
      nowMs: BASE_NOW,
      quotaReservations: reservations,
    });
    expect(burstEval.protectedPools).toHaveLength(1);
    expect(burstEval.protectedPools[0]?.accountId).toBe("claude-primary");
    expect(burstEval.protectedPools[0]?.remainingPercent).toBe(16);

    const routeDecision = routeTask(
      accounts,
      {
        promptSummary: "Concurrent swarm task",
        taskClass: "backend_implementation",
        preferredModel: "claude-opus-4-6",
        requireModel: true,
        trafficClass: "swarm",
      },
      {
        nowMs: BASE_NOW,
        guardrails: config,
        quotaReservations: reservations,
      },
    );
    expect(routeDecision.selected).toBeNull();
    expect(
      routeDecision.disqualified.some(
        (d) => d.accountId === "claude-primary" && d.reasonCode === "guardrail_reserve_floor",
      ),
    ).toBe(true);

    reservations.release(handle.id);
  });

  it("enforces exact reserve-floor precedence (account:pool > account > provider:pool > provider > default) and exempts local_free", () => {
    const accounts = makeDualPoolAndLocalAccounts();
    const ag = accounts[1] as AccountRecord;
    const local = accounts[2] as AccountRecord;

    const fullConfig: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultReserveFloorPct: 10,
      providerReserveFloors: { antigravity: 15 },
      poolReserveFloors: {
        "antigravity:3p": 20,
        "antigravity-1": 25,
        "antigravity-1:3p": 35,
      },
      onBudgetExceeded: "warn",
    };

    // 1. accountId:poolId wins
    expect(resolveAccountReserveFloor(fullConfig, ag, "3p")).toEqual({
      floorPct: 35,
      source: "pool",
    });

    // 2. accountId wins over provider:poolId
    expect(
      resolveAccountReserveFloor(
        { ...fullConfig, poolReserveFloors: { "antigravity-1": 25, "antigravity:3p": 20 } },
        ag,
        "3p",
      ),
    ).toEqual({ floorPct: 25, source: "pool" });

    // 3. provider:poolId wins over provider
    expect(
      resolveAccountReserveFloor(
        { ...fullConfig, poolReserveFloors: { "antigravity:3p": 20 } },
        ag,
        "3p",
      ),
    ).toEqual({ floorPct: 20, source: "pool" });

    // 4. provider wins over default
    expect(
      resolveAccountReserveFloor({ ...fullConfig, poolReserveFloors: undefined }, ag, "3p"),
    ).toEqual({ floorPct: 15, source: "provider" });

    // 5. default fallback
    expect(
      resolveAccountReserveFloor(
        { schemaVersion: 1, enabled: true, defaultReserveFloorPct: 10, onBudgetExceeded: "warn" },
        ag,
        "3p",
      ),
    ).toEqual({ floorPct: 10, source: "default" });

    // local_free always returns null
    expect(resolveAccountReserveFloor(fullConfig, local)).toBeNull();
  });

  it("is 100% backward-compatible when guardrails are absent/disabled, protects interactive floors only on non-interactive traffic, and handles dual-pool Antigravity", () => {
    const pool = makeDualPoolAndLocalAccounts();
    const baseDecision = routeTask(
      pool,
      {
        promptSummary: "Build service",
        taskClass: "backend_implementation",
        preset: "balanced",
      },
      { nowMs: BASE_NOW },
    );
    const disabledDecision = routeTask(
      pool,
      {
        promptSummary: "Build service",
        taskClass: "backend_implementation",
        preset: "balanced",
        trafficClass: "swarm",
      },
      {
        nowMs: BASE_NOW,
        guardrails: {
          schemaVersion: 1,
          enabled: false,
          defaultReserveFloorPct: 90,
          hardDailyUsd: 0,
          onBudgetExceeded: "block_non_free",
        },
        currentSpend: { dailyUsd: 999, monthlyUsd: 999 },
      },
    );

    expect(baseDecision.guardrails).toBeUndefined();
    expect(disabledDecision.guardrails).toBeUndefined();
    expect(disabledDecision.selected?.accountId).toBe(baseDecision.selected?.accountId);
    expect(disabledDecision.selected?.modelId).toBe(baseDecision.selected?.modelId);

    // Reserve floor config: default 20%, antigravity:3p 25%
    const floorConfig: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultReserveFloorPct: 20,
      poolReserveFloors: { "antigravity:3p": 25 },
      onBudgetExceeded: "warn",
    };

    // Interactive traffic is EXEMPT from reserve floors: claude-primary (18%) and antigravity:3p (15%) stay eligible
    const interactive = routeTask(
      pool,
      {
        promptSummary: "Interactive feature",
        taskClass: "backend_implementation",
        preferredModel: "claude-sonnet-4-6",
        requireModel: true,
        trafficClass: "interactive",
      },
      { nowMs: BASE_NOW, guardrails: floorConfig },
    );
    expect(interactive.selected).not.toBeNull();
    expect(interactive.guardrails?.protectedPools).toHaveLength(0);
    expect(interactive.disqualified.some((d) => d.reasonCode === "guardrail_reserve_floor")).toBe(
      false,
    );

    // Swarm traffic triggers reserve floors on claude-primary (18% <= 20%) and antigravity:3p (15% <= 25%),
    // while antigravity:gemini (82% > 20%) remains routable and wins!
    const swarmDecision = routeTask(
      pool,
      {
        promptSummary: "Background swarm task",
        taskClass: "backend_implementation",
        preset: "balanced",
        trafficClass: "swarm",
      },
      { nowMs: BASE_NOW, guardrails: floorConfig },
    );

    expect(swarmDecision.selected?.accountId).toBe("antigravity-1");
    expect(swarmDecision.selected?.modelId).toBe("gemini-4-neon-high");
    expect(swarmDecision.selected?.poolId).toBe("gemini");

    const claudeDisq = swarmDecision.disqualified.find(
      (d) => d.accountId === "claude-primary" && d.reasonCode === "guardrail_reserve_floor",
    );
    const ag3pDisq = swarmDecision.disqualified.find(
      (d) =>
        d.accountId === "antigravity-1" &&
        d.modelId === "claude-sonnet-4-6" &&
        d.reasonCode === "guardrail_reserve_floor",
    );
    expect(claudeDisq).toBeDefined();
    expect(ag3pDisq).toBeDefined();

    // Zero-PII scrubbing on protectedPools[].accountLabel
    const evalJson = JSON.stringify(swarmDecision.guardrails);
    expect(evalJson).not.toContain("alice@corp.com");
    expect(evalJson).not.toContain("/Users/alice");
  });

  it("enforces soft warn, hard warn, hard downgrade_local (qualityFloor relaxation), and hard block_non_free (no qualityFloor relaxation + fail closed)", () => {
    const poolWithLocal = makeDualPoolAndLocalAccounts();
    const poolPaidOnly = poolWithLocal.filter((a) => a.billingKind !== "local_free");

    // 1. Soft breach only: warns without blocking
    const softDecision = routeTask(
      poolWithLocal,
      {
        promptSummary: "Build backend",
        taskClass: "backend_implementation",
        preset: "quality_first",
      },
      {
        nowMs: BASE_NOW,
        guardrails: {
          schemaVersion: 1,
          enabled: true,
          softDailyUsd: 10,
          hardDailyUsd: 50,
          onBudgetExceeded: "block_non_free",
        },
        currentSpend: { dailyUsd: 15, monthlyUsd: 15 },
      },
    );
    expect(softDecision.selected?.billingKind).toBe("subscription");
    expect(softDecision.guardrails?.hardBudgetExceeded).toBe(false);
    expect(softDecision.guardrails?.action).toBe("warn");
    expect(softDecision.guardrails?.breaches).toHaveLength(1);
    expect(softDecision.guardrails?.breaches[0]?.kind).toBe("soft_daily_usd");

    // 2. Hard breach under "warn": still routes normally, flags hardBudgetExceeded
    const hardWarn = routeTask(
      poolWithLocal,
      {
        promptSummary: "Build backend",
        taskClass: "backend_implementation",
        preset: "quality_first",
      },
      {
        nowMs: BASE_NOW,
        guardrails: {
          schemaVersion: 1,
          enabled: true,
          hardDailyUsd: 20,
          onBudgetExceeded: "warn",
        },
        currentSpend: { dailyUsd: 25, monthlyUsd: 25 },
      },
    );
    expect(hardWarn.selected?.billingKind).toBe("subscription");
    expect(hardWarn.guardrails?.hardBudgetExceeded).toBe(true);
    expect(hardWarn.guardrails?.action).toBe("warn");

    // 3. Hard breach under "downgrade_local" with quality_first (qualityFloor=0.80):
    // disqualifies non-free with guardrail_budget_blocked and selects local_free Ollama cleanly
    const downgrade = routeTask(
      poolWithLocal,
      {
        promptSummary: "Build backend",
        taskClass: "backend_implementation",
        preset: "quality_first",
      },
      {
        nowMs: BASE_NOW,
        guardrails: {
          schemaVersion: 1,
          enabled: true,
          hardDailyUsd: 20,
          onBudgetExceeded: "downgrade_local",
        },
        currentSpend: { dailyUsd: 25, monthlyUsd: 25 },
      },
    );
    expect(downgrade.selected?.accountId).toBe("ollama-local");
    expect(downgrade.selected?.billingKind).toBe("local_free");
    expect(downgrade.usedQualityFloorFallback).toBe(true);
    expect(downgrade.guardrails?.action).toBe("downgrade_local");
    expect(
      downgrade.disqualified.filter((d) => d.reasonCode === "guardrail_budget_blocked"),
    ).toHaveLength(2);

    // downgrade_local fails closed when no local_free account exists
    const downgradeNoLocal = routeTask(
      poolPaidOnly,
      {
        promptSummary: "Build backend",
        taskClass: "backend_implementation",
        preset: "balanced",
      },
      {
        nowMs: BASE_NOW,
        guardrails: {
          schemaVersion: 1,
          enabled: true,
          hardMonthlyUsd: 100,
          onBudgetExceeded: "downgrade_local",
        },
        currentSpend: { dailyUsd: 5, monthlyUsd: 120 },
      },
    );
    expect(downgradeNoLocal.selected).toBeNull();
    expect(
      downgradeNoLocal.disqualified.every((d) => d.reasonCode === "guardrail_budget_blocked"),
    ).toBe(true);

    // 4. Hard breach under "block_non_free" with quality_first (qualityFloor=0.80):
    // NO quality floor relaxation -> local_free below qualityFloor fails closed cleanly!
    const blockStrict = routeTask(
      poolWithLocal,
      {
        promptSummary: "Build backend",
        taskClass: "backend_implementation",
        preset: "quality_first",
      },
      {
        nowMs: BASE_NOW,
        guardrails: {
          schemaVersion: 1,
          enabled: true,
          hardDailyUsd: 20,
          onBudgetExceeded: "block_non_free",
        },
        currentSpend: { dailyUsd: 25, monthlyUsd: 25 },
      },
    );
    expect(blockStrict.selected).toBeNull();
    expect(blockStrict.usedQualityFloorFallback).toBe(false);
    expect(blockStrict.guardrails?.action).toBe("block_non_free");
    expect(
      blockStrict.disqualified.filter((d) => d.reasonCode === "guardrail_budget_blocked"),
    ).toHaveLength(2);

    // Under conserve_cost (qualityFloor=0.55), local_free qualifies without relaxation
    const blockQualifiesLocal = routeTask(
      poolWithLocal,
      {
        promptSummary: "Build backend",
        taskClass: "backend_implementation",
        preset: "conserve_cost",
      },
      {
        nowMs: BASE_NOW,
        guardrails: {
          schemaVersion: 1,
          enabled: true,
          hardDailyUsd: 20,
          onBudgetExceeded: "block_non_free",
        },
        currentSpend: { dailyUsd: 25, monthlyUsd: 25 },
      },
    );
    expect(blockQualifiesLocal.selected?.accountId).toBe("ollama-local");
    expect(blockQualifiesLocal.usedQualityFloorFallback).toBe(false);

    // Direct evaluateGuardrails sanity check
    const evalOnly = evaluateGuardrails({
      accounts: poolPaidOnly,
      config: {
        schemaVersion: 1,
        enabled: true,
        hardDailyUsd: 10,
        defaultReserveFloorPct: 20,
        onBudgetExceeded: "block_non_free",
      },
      trafficClass: "background",
      currentSpend: { dailyUsd: 12, monthlyUsd: 12 },
      nowMs: BASE_NOW,
    });
    expect(evalOnly.hardBudgetExceeded).toBe(true);
    expect(evalOnly.protectedPools.length).toBeGreaterThanOrEqual(2);
    expect(evalOnly.recommendedActions.length).toBeGreaterThanOrEqual(2);
  });
});
