import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  HiveMemoryStore,
  assertSafePlanGroup,
  classifyProviderError,
  consolidateHiveMemory,
  createDemoPool,
  findPlanLimitedProviders,
  isAccountUnavailable,
  normalizePlanGroup,
  parseLimitRetryAfterMs,
  resolvePlanGroupScope,
  resolvePlanLimitScopeKey,
  routeTask,
  summarizePoolSpillover,
} from "../src/index.js";

const NOW = Date.parse("2026-12-27T00:00:00.000Z");
const HOUR_MS = 3_600_000;
const REQUEST = { promptSummary: "x", taskClass: "backend_implementation" } as const;

/** The demo pool with one of its two ChatGPT plans at its limit for the next hour. */
function limitedPool() {
  const pool = createDemoPool(NOW);
  const limited = pool.find((a) => a.id === "codex-pro-1");
  const sibling = pool.find((a) => a.id === "codex-pro-2");
  if (!limited || !sibling) throw new Error("missing demo account");
  limited.health = "throttled_burst";
  limited.cooldownUntil = new Date(NOW + HOUR_MS).toISOString();
  return { pool, limited, sibling };
}

describe("plan limits", () => {
  beforeEach(() => {
    vi.stubEnv("HEADRACE_RESPECT_PLAN_LIMITS", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stops at a provider's plan limit instead of moving to a second subscription", () => {
    const { pool, sibling } = limitedPool();
    const decision = routeTask(pool, REQUEST, { nowMs: NOW });
    expect(decision.selected?.accountId).toBe("gemini-pro-1");
    expect(decision.disqualified).toContainEqual(
      expect.objectContaining({ accountId: "codex-pro-2", reasonCode: "plan_limit_reached" }),
    );
    // An API key at the same provider is billed per use, so it stays available.
    expect(decision.rankedCandidates.map((c) => c.accountId)).toContain("enterprise-zdr-1");
    // Work that was already assigned stops as well, and nothing advises draining the plan.
    expect(isAccountUnavailable(sibling, pool, NOW)).toBe(true);
    expect(
      summarizePoolSpillover(pool, NOW).urgentDrainAccounts.map((a) => a.accountId),
    ).not.toContain("codex-pro-2");
  });

  it("lifts the block when the limit resets", () => {
    const { pool } = limitedPool();
    expect(routeTask(pool, REQUEST, { nowMs: NOW + HOUR_MS }).selected?.accountId).toBe(
      "codex-pro-2",
    );
  });

  it("leaves both plans in rotation while neither is at its limit", () => {
    expect(routeTask(createDemoPool(NOW), REQUEST, { nowMs: NOW }).selected?.accountId).toBe(
      "codex-pro-2",
    );
  });

  it.each(["false", " FALSE ", "0", "off", "no"])("can be turned off with %j", (setting) => {
    vi.stubEnv("HEADRACE_RESPECT_PLAN_LIMITS", setting);
    const { pool, sibling } = limitedPool();
    expect(routeTask(pool, REQUEST, { nowMs: NOW }).selected?.accountId).toBe("codex-pro-2");
    expect(isAccountUnavailable(sibling, pool, NOW)).toBe(false);
    // The option wins over the environment.
    expect(
      routeTask(pool, REQUEST, { nowMs: NOW, respectPlanLimits: true }).selected?.accountId,
    ).toBe("gemini-pro-1");
  });

  it.each(["", "true", "flase"])("stays on with %j", (setting) => {
    vi.stubEnv("HEADRACE_RESPECT_PLAN_LIMITS", setting);
    const { pool } = limitedPool();
    expect(routeTask(pool, REQUEST, { nowMs: NOW }).selected?.accountId).toBe("gemini-pro-1");
  });

  it("counts a spent quota window as a limit before the provider reports one", () => {
    const { pool, limited } = limitedPool();
    limited.health = "healthy";
    limited.cooldownUntil = undefined;
    for (const w of limited.quota.windows) if (w.kind === "burst_5h") w.remainingFraction = 0;
    const openai = pool.filter((a) => a.provider === "openai");
    const decision = routeTask(openai, REQUEST, { nowMs: NOW });
    expect(decision.selected?.billingKind).toBe("api_payg");
    expect(decision.disqualified.map((d) => [d.accountId, d.reasonCode])).toEqual([
      ["codex-pro-2", "plan_limit_reached"],
      ["codex-pro-1", "burst_exhausted"],
    ]);
  });
});

describe("plan limits and unrelated accounts", () => {
  it("treats two custom services as separate providers", () => {
    const { pool, sibling, limited } = limitedPool();
    sibling.provider = "custom";
    limited.provider = "custom";
    expect(isAccountUnavailable(sibling, pool, NOW)).toBe(false);
  });

  it("names the provider and the last reset when nothing else is left", () => {
    const { limited, sibling } = limitedPool();
    sibling.health = "throttled_burst";
    sibling.cooldownUntil = new Date(NOW + 5 * HOUR_MS).toISOString();
    const decision = routeTask([limited, sibling], REQUEST, { nowMs: NOW });
    expect(decision.selected).toBeNull();
    expect(decision.explanation).toContain(
      "The openai subscriptions are at a plan limit until 2026-12-27T05:00:00.000Z.",
    );
  });
});

describe("resets from another process", () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-resets-"));
  });

  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it("clears a lockout older than the reset, never a newer one", async () => {
    const store = new HeadraceStore(home);
    const pool = createDemoPool(NOW).slice(0, 1);
    const [account] = pool;
    if (!account) throw new Error("missing demo account");
    const gateway = new AuthBroker({ lockDir: store.locksDir });
    const cli = () => new AuthBroker({ lockDir: store.locksDir });
    const unauthorized = {
      accountId: account.id,
      provider: account.provider,
      httpStatus: 401,
      message: "bad key",
    };

    gateway.recordError(account, unauthorized, NOW);
    await cli().resetAccountsInStore(store, [account.id], NOW + 1_000);
    expect(gateway.adoptExternalResets(store, pool, undefined, NOW + 2_000)).toEqual([account.id]);
    expect(account.health).toBe("healthy");

    await cli().resetAccountsInStore(store, [account.id], NOW + 3_000);
    gateway.recordError(account, unauthorized, NOW + 4_000);
    expect(gateway.adoptExternalResets(store, pool, undefined, NOW + 5_000)).toEqual([]);
    expect(account.health).toBe("auth_expired");
  });
});

describe("messages from the Claude and Codex command lines", () => {
  const classify = (message: string, httpStatus?: number) =>
    classifyProviderError({ accountId: "a", provider: "anthropic", message, httpStatus });

  it.each([
    ["You've hit your session limit · resets 3:45pm", "rate_limit_burst"],
    ["You've hit your weekly limit", "rate_limit_weekly"],
    ["You've hit your org's monthly spend limit", "rate_limit_weekly"],
    ["You've hit your team's shared budget", "rate_limit_weekly"],
    ["5-hour limit reached ∙ resets 3pm", "rate_limit_burst"],
    ["Weekly limit reached ∙ resets Oct 6", "rate_limit_weekly"],
    ["You're out of usage credits", "rate_limit_weekly"],
    ["You're out of extra usage · resets 3pm", "rate_limit_weekly"],
    ["Opus limit reached ∙ resets 3pm", "rate_limit_burst"],
    ["Server is temporarily limiting requests (not your usage limit)", "provider_outage"],
    ["Prompt is too long", "invalid_request"],
    ["Context limit reached · /clear to continue", "invalid_request"],
    ["Codex ran out of room in the model's context window", "invalid_request"],
    ["Invalid API key", "auth_expired"],
    ["API Error: 401 Invalid authentication credentials", "auth_expired"],
  ])("classifies %j as %s", (message, expected) => {
    expect(classify(message)).toBe(expected);
  });

  it("does not sign an account out over one blocked prompt", () => {
    expect(classify("Your input was flagged by moderation", 403)).toBe("invalid_request");
    expect(classify("Forbidden", 403)).toBe("auth_expired");
    expect(classify("Your account has been flagged", 403)).toBe("auth_expired");
  });

  it("reads a wait from the message only when it is unambiguous", () => {
    expect(parseLimitRetryAfterMs("Try again in 3 days 4 hours.", NOW)).toBe(76 * 3_600_000);
    expect(parseLimitRetryAfterMs(`usage limit reached|${NOW / 1000 + 60}`, NOW)).toBe(60_000);
    expect(parseLimitRetryAfterMs("resets soon", NOW)).toBeUndefined();
    expect(
      parseLimitRetryAfterMs("5-hour limit, resets in 2h. Weekly limit resets Jan 3 (UTC)", NOW),
    ).toBeUndefined();
    expect(parseLimitRetryAfterMs("resets 3pm (Not/AZone)", NOW)).toBeUndefined();
    // The minute on the clock has just passed, so the reset is due now, not tomorrow.
    expect(parseLimitRetryAfterMs("weekly limit · resets 11:59pm (UTC)", NOW + 20_000)).toBe(
      undefined,
    );
    expect(parseLimitRetryAfterMs("weekly limit · resets Dec 26 (UTC)", NOW + 1)).toBeUndefined();
    // Eleven hours away: a session limit never lasts that long, so the time must be stale.
    expect(parseLimitRetryAfterMs("session limit · resets 11am (UTC)", NOW)).toBeUndefined();
  });

  // NOW is midnight UTC on Dec 27, which is 4pm on Dec 26 in Los Angeles.
  it.each([
    ["session limit · resets 3:45am (UTC)", 3.75],
    ["session limit · resets 7pm (America/Los_Angeles)", 3],
    ["session limit · resets 12am (America/New_York)", 5],
    ["weekly limit · resets 11am (UTC)", 11],
    ["weekly limit · resets Jan 3, 9am (UTC)", 7 * 24 + 9],
    ["weekly limit · resets Jan 3 at 9am (America/Los_Angeles)", 7 * 24 + 17],
    ["weekly limit · resets Dec 28 (UTC)", 48],
    ["daily limit reached · resets 11am (UTC)", 11],
    ["monthly spend limit · resets Feb 1 (UTC)", 37 * 24],
    ["usage limit. Try again at 1:30 PM (UTC)", 13.5],
    ["usage limit. Try again later. Your limit resets Jan 3, 9am (UTC)", 7 * 24 + 9],
    ["usage limit. Try again at Jan 3rd, 2027 9:00 AM (UTC)", 7 * 24 + 9],
  ])("reads the reset time in %j", (message, hours) => {
    expect(parseLimitRetryAfterMs(message, NOW)).toBe(hours * HOUR_MS);
  });

  it("reads a reset time without a zone as this machine's time", () => {
    const now = new Date(2026, 11, 27, 10, 0).getTime();
    expect(parseLimitRetryAfterMs("session limit · resets 12:30pm", now)).toBe(2.5 * HOUR_MS);
  });

  it("keeps a second subscription out until the time the CLI named", () => {
    const pool = createDemoPool(NOW).filter((a) => a.provider === "openai");
    const [first, second] = pool;
    if (!first || !second) throw new Error("missing demo account");
    Object.assign(second, { health: "healthy", cooldownUntil: undefined });
    new AuthBroker().recordError(
      first,
      {
        accountId: first.id,
        provider: first.provider,
        message: "You've hit your weekly limit · resets Dec 29, 9am (UTC)",
      },
      NOW,
    );
    const at = (hours: number) => routeTask(pool, REQUEST, { nowMs: NOW + hours * HOUR_MS });
    expect(at(56).selected?.billingKind).toBe("api_payg");
    expect(at(58).selected?.billingKind).toBe("subscription");
  });
});

describe("multi-subscription planGroup isolation (v0.9.1)", () => {
  beforeEach(() => {
    vi.stubEnv("HEADRACE_RESPECT_PLAN_LIMITS", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function makeClaudeMaxAccount(
    id: string,
    opts: {
      label?: string;
      planGroup?: string;
      weeklyRemaining?: number;
      burstRemaining?: number;
      weeklyResetHours?: number;
      health?: AccountRecord["health"];
      cooldownUntil?: string;
    } = {},
  ): AccountRecord {
    const iso = (deltaMs: number) => new Date(NOW + deltaMs).toISOString();
    return {
      id,
      label: opts.label ?? id,
      provider: "anthropic",
      planName: "max_20x",
      ...(opts.planGroup !== undefined ? { planGroup: opts.planGroup } : {}),
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: opts.health ?? "healthy",
      cooldownUntil: opts.cooldownUntil,
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: opts.burstRemaining ?? 0.9,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
          {
            kind: "weekly",
            remainingFraction: opts.weeklyRemaining ?? 0.9,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: iso((opts.weeklyResetHours ?? 36) * HOUR_MS),
          },
        ],
      },
    };
  }

  it("allows automatic spillover to a second subscription with a distinct planGroup when primary hits wk 0%", () => {
    const primary = makeClaudeMaxAccount("claude-code-primary", {
      label: "Claude Max Personal",
      planGroup: "anthropic:sub-111111111111",
      weeklyRemaining: 0,
      burstRemaining: 0.5,
    });
    const secondary = makeClaudeMaxAccount("claude-code-account2", {
      label: "Claude Max Grata",
      planGroup: "anthropic:sub-222222222222",
      weeklyRemaining: 0.92,
      weeklyResetHours: 24,
      burstRemaining: 0.95,
    });
    const pool = [primary, secondary];

    const limited = findPlanLimitedProviders(pool, NOW);
    expect(limited.has(resolvePlanLimitScopeKey(primary))).toBe(true);
    expect(limited.has("group/anthropic/anthropic:sub-111111111111")).toBe(true);
    expect(limited.has(resolvePlanLimitScopeKey(secondary))).toBe(false);
    expect(limited.has("anthropic:sub-111111111111")).toBe(false);
    expect(limited.has("anthropic")).toBe(false);

    expect(isAccountUnavailable(primary, pool, NOW)).toBe(true);
    expect(isAccountUnavailable(secondary, pool, NOW)).toBe(false);

    const decision = routeTask(pool, REQUEST, { nowMs: NOW });
    expect(decision.selected?.accountId).toBe("claude-code-account2");
    expect(decision.disqualified).toContainEqual(
      expect.objectContaining({
        accountId: "claude-code-primary",
        reasonCode: "burst_exhausted",
      }),
    );
    expect(decision.disqualified.some((d) => d.accountId === "claude-code-account2")).toBe(false);

    const spillover = summarizePoolSpillover(pool, NOW);
    expect(spillover.urgentDrainAccounts.map((a) => a.accountId)).toContain("claude-code-account2");
  });

  it("still blocks sibling directories that share the SAME planGroup", () => {
    const dirA = makeClaudeMaxAccount("claude-code-primary", {
      label: "Claude Dir A",
      planGroup: "anthropic:sub-aaaaaaaaaaaa",
      weeklyRemaining: 0,
    });
    const dirB = makeClaudeMaxAccount("claude-code-mirror", {
      label: "Claude Dir B (Same Org)",
      planGroup: "anthropic:sub-aaaaaaaaaaaa",
      weeklyRemaining: 0.85,
      weeklyResetHours: 24,
    });
    const pool = [dirA, dirB];

    expect(isAccountUnavailable(dirB, pool, NOW)).toBe(true);
    const decision = routeTask(pool, REQUEST, { nowMs: NOW });
    expect(decision.selected).toBeNull();
    expect(decision.disqualified).toContainEqual(
      expect.objectContaining({
        accountId: "claude-code-mirror",
        reasonCode: "plan_limit_reached",
      }),
    );
    expect(decision.explanation).toContain("The anthropic subscriptions are at a plan limit until");
    expect(decision.explanation).not.toContain("anthropic:sub-aaaaaaaaaaaa");
    expect(
      summarizePoolSpillover(pool, NOW).urgentDrainAccounts.map((a) => a.accountId),
    ).not.toContain("claude-code-mirror");
  });

  it("combines planGroup with poolId cleanly on dual-pool accounts and preserves provider fallback when planGroup is omitted", () => {
    const iso = (deltaMs: number) => new Date(NOW + deltaMs).toISOString();
    const makeAgy = (id: string, planGroup: string, threeP5h: number): AccountRecord => ({
      id,
      label: id,
      provider: "antigravity",
      planName: "ultra",
      planGroup,
      billingKind: "subscription",
      adapterKind: "agy_cli",
      quotaPools: {
        gemini: { label: "Gemini", modelPatterns: ["gemini-*"] },
        "3p": { label: "3P", modelPatterns: ["claude-*"] },
      },
      models: ["gemini-4-neon-xhigh", "claude-opus-5-5-high"],
      maxConcurrency: 2,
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
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.9,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(4 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: threeP5h,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(2 * HOUR_MS),
          },
        ],
      },
    });

    const agyOrg1A = makeAgy("agy-org1-a", "antigravity:sub-111111111111", 0);
    const agyOrg1B = makeAgy("agy-org1-b", "antigravity:sub-111111111111", 0.9);
    const agyOrg2 = makeAgy("agy-org2", "antigravity:sub-222222222222", 0.9);
    const pool = [agyOrg1A, agyOrg1B, agyOrg2];

    const limited = findPlanLimitedProviders(pool, NOW);
    expect(limited.has(resolvePlanLimitScopeKey(agyOrg1A, "3p"))).toBe(true);
    expect(limited.has("group/antigravity/antigravity:sub-111111111111/3p")).toBe(true);
    expect(limited.has(resolvePlanLimitScopeKey(agyOrg2, "3p"))).toBe(false);
    expect(limited.has("antigravity:sub-111111111111:3p")).toBe(false);

    // Same org: 3p blocked, gemini still eligible
    expect(isAccountUnavailable(agyOrg1B, pool, NOW, { poolId: "3p" })).toBe(true);
    expect(isAccountUnavailable(agyOrg1B, pool, NOW, { poolId: "gemini" })).toBe(false);
    // Distinct org: BOTH 3p and gemini stay eligible!
    expect(isAccountUnavailable(agyOrg2, pool, NOW, { poolId: "3p" })).toBe(false);
    expect(isAccountUnavailable(agyOrg2, pool, NOW, { poolId: "gemini" })).toBe(false);

    // Accounts without planGroup preserve legacy provider-wide fallback
    const legacy1 = makeClaudeMaxAccount("legacy-1", { weeklyRemaining: 0 });
    const legacy2 = makeClaudeMaxAccount("legacy-2", { weeklyRemaining: 0.9 });
    expect(isAccountUnavailable(legacy2, [legacy1, legacy2], NOW)).toBe(true);

    // Strict planGroup slug validation (including rejecting leading punctuation)
    expect(assertSafePlanGroup("anthropic:sub-a1b2c3d4e5f6")).toBe("anthropic:sub-a1b2c3d4e5f6");
    expect(normalizePlanGroup("  openai:org_1.2-3  ")).toBe("openai:org_1.2-3");
    expect(normalizePlanGroup("has spaces")).toBeUndefined();
    expect(normalizePlanGroup("__proto__")).toBeUndefined();
    expect(normalizePlanGroup("a".repeat(65))).toBeUndefined();
    expect(normalizePlanGroup(".bad")).toBeUndefined();
    expect(normalizePlanGroup(":bad")).toBeUndefined();
    expect(normalizePlanGroup("-bad")).toBeUndefined();
    expect(normalizePlanGroup("_bad")).toBeUndefined();
    expect(normalizePlanGroup(".")).toBeUndefined();
    expect(normalizePlanGroup("..")).toBeUndefined();
    expect(normalizePlanGroup(":::")).toBeUndefined();
    expect(() => assertSafePlanGroup("bad/slash")).toThrow(/Plan group/i);
    expect(() => assertSafePlanGroup(".bad")).toThrow(/Plan group/i);
    expect(() => assertSafePlanGroup(":bad")).toThrow(/Plan group/i);
    expect(() => assertSafePlanGroup("-bad")).toThrow(/Plan group/i);
  });

  it("prevents ungrouped poolId exhaustion from colliding with a grouped victim's planGroup across all routing and consolidation entrypoints (v1.0.0 P2 fix)", async () => {
    const iso = (deltaMs: number) => new Date(NOW + deltaMs).toISOString();

    // Attacker creates an ungrouped anthropic subscription and exhausts a custom poolId
    // crafted to match the victim's planGroup suffix ("sub-111111111111").
    const attacker: AccountRecord = {
      id: "attacker-ungrouped",
      label: "Ungrouped Anthropic",
      provider: "anthropic",
      planName: "pro",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      quotaPools: {
        "sub-111111111111": { label: "Spoofed Pool", modelPatterns: ["claude-*"] },
      },
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "manual",
        windows: [
          {
            kind: "weekly",
            poolId: "sub-111111111111",
            remainingFraction: 0,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: iso(24 * HOUR_MS),
          },
        ],
      },
    };

    const victim = makeClaudeMaxAccount("claude-victim-grouped", {
      label: "Claude Max Victim",
      planGroup: "anthropic:sub-111111111111",
      weeklyRemaining: 0.92,
      weeklyResetHours: 18,
      burstRemaining: 0.95,
    });

    // Verify scope keys live in completely disjoint namespaces
    expect(resolvePlanLimitScopeKey(attacker, "sub-111111111111")).toBe(
      "anthropic:sub-111111111111",
    );
    expect(resolvePlanLimitScopeKey(victim)).toBe("group/anthropic/anthropic:sub-111111111111");
    expect(resolvePlanGroupScope(victim)).toBe("group/anthropic/anthropic:sub-111111111111");

    const pool = [attacker, victim];

    // 1. findPlanLimitedProviders
    const limited = findPlanLimitedProviders(pool, NOW);
    expect(limited.has("anthropic:sub-111111111111")).toBe(true);
    expect(limited.has("group/anthropic/anthropic:sub-111111111111")).toBe(false);

    // 2. isAccountUnavailable
    expect(isAccountUnavailable(victim, pool, NOW)).toBe(false);
    expect(isAccountUnavailable(victim, pool, NOW, { modelId: "claude-opus-4-6" })).toBe(false);

    // 3. routeTask
    const decision = routeTask(pool, REQUEST, { nowMs: NOW });
    expect(decision.selected?.accountId).toBe("claude-victim-grouped");
    expect(decision.disqualified.some((d) => d.accountId === "claude-victim-grouped")).toBe(false);

    // 4. summarizePoolSpillover
    const spillover = summarizePoolSpillover(pool, NOW);
    expect(spillover.urgentDrainAccounts.map((a) => a.accountId)).toContain(
      "claude-victim-grouped",
    );

    // 5. consolidateHiveMemory
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-p2-collision-"));
    try {
      const store = new HeadraceStore(tmpDir);
      const hiveStore = new HiveMemoryStore(store);
      await hiveStore.post(
        {
          workspaceId: "ws-p2",
          kind: "fact",
          title: "Disjoint namespace for planGroup keys",
          summary: "Ungrouped provider:poolId keys must never collide with grouped keys.",
          trustTier: "public",
          provenance: { origin: "agent" },
        },
        NOW - 2_000,
      );
      await hiveStore.post(
        {
          workspaceId: "ws-p2",
          kind: "fact",
          title: "Verify consolidation isolates plan scopes",
          summary: "Grouped victim remains eligible for spillover consolidation.",
          trustTier: "public",
          provenance: { origin: "agent" },
        },
        NOW - 1_000,
      );

      const seenAccounts: string[] = [];
      const report = await consolidateHiveMemory({
        workspaceId: "ws-p2",
        hiveStore,
        store,
        mode: "spillover",
        accounts: pool,
        completer: async (accountId) => {
          seenAccounts.push(accountId);
          return {
            ok: true,
            promptTokens: 100,
            completionTokens: 40,
            content: JSON.stringify({ memories: [] }),
          };
        },
        nowMs: NOW,
      });
      expect(seenAccounts).toEqual(["claude-victim-grouped"]);
      expect(report.llmConsolidationRan).toBe(true);
      expect(report.spilloverAccountId).toBe("claude-victim-grouped");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("prevents grouped accounts with planGroup matching 'antigravity:3p' or 'openai' from colliding with ungrouped providers/pools", () => {
    const iso = (deltaMs: number) => new Date(NOW + deltaMs).toISOString();

    const groupedAntigravity: AccountRecord = {
      id: "agy-grouped-spoof",
      label: "Grouped Antigravity",
      provider: "antigravity",
      planName: "ultra",
      planGroup: "antigravity:3p",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      models: ["claude-opus-5-5-high", "gemini-4-neon-xhigh"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "throttled_burst",
      cooldownUntil: iso(2 * HOUR_MS),
      reliabilityScore: 0.99,
      quota: { capturedAt: iso(0), source: "manual", windows: [] },
    };

    const ungroupedAntigravity: AccountRecord = {
      id: "agy-ungrouped-victim",
      label: "Ungrouped Antigravity",
      provider: "antigravity",
      planName: "ultra",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      quotaPools: {
        gemini: { label: "Gemini", modelPatterns: ["gemini-*"] },
        "3p": { label: "3P", modelPatterns: ["claude-*"] },
      },
      models: ["claude-opus-5-5-high", "gemini-4-neon-xhigh"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "manual",
        windows: [
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.9,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.9,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
        ],
      },
    };

    const agyPool = [groupedAntigravity, ungroupedAntigravity];
    const agyLimited = findPlanLimitedProviders(agyPool, NOW);
    expect(agyLimited.has("group/antigravity/antigravity:3p")).toBe(true);
    expect(agyLimited.has("antigravity:3p")).toBe(false);
    expect(isAccountUnavailable(ungroupedAntigravity, agyPool, NOW, { poolId: "3p" })).toBe(false);
    expect(
      routeTask(
        agyPool,
        { ...REQUEST, preferredModel: "claude-opus-5-5-high", requireModel: true },
        { nowMs: NOW },
      ).selected?.accountId,
    ).toBe("agy-ungrouped-victim");

    // Grouped account with planGroup: "openai" must not collide with ungrouped openai subscription
    const groupedOpenAi: AccountRecord = {
      id: "openai-grouped-spoof",
      label: "Grouped OpenAI",
      provider: "openai",
      planName: "pro",
      planGroup: "openai",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "throttled_weekly",
      cooldownUntil: iso(12 * HOUR_MS),
      reliabilityScore: 0.99,
      quota: { capturedAt: iso(0), source: "manual", windows: [] },
    };

    const ungroupedOpenAi: AccountRecord = {
      ...groupedOpenAi,
      id: "openai-ungrouped-victim",
      label: "Ungrouped OpenAI",
      planGroup: undefined,
      health: "healthy",
      cooldownUntil: undefined,
      quota: {
        capturedAt: iso(0),
        source: "manual",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: iso(24 * HOUR_MS),
          },
        ],
      },
    };

    const openaiPool = [groupedOpenAi, ungroupedOpenAi];
    const openaiLimited = findPlanLimitedProviders(openaiPool, NOW);
    expect(openaiLimited.has("group/openai/openai")).toBe(true);
    expect(openaiLimited.has("openai")).toBe(false);
    expect(isAccountUnavailable(ungroupedOpenAi, openaiPool, NOW)).toBe(false);
    expect(routeTask(openaiPool, REQUEST, { nowMs: NOW }).selected?.accountId).toBe(
      "openai-ungrouped-victim",
    );

    // Reverse direction: ungrouped openai exhausted must not block grouped openai with planGroup: "openai"
    const ungroupedExhausted: AccountRecord = {
      ...ungroupedOpenAi,
      id: "openai-ungrouped-spent",
      health: "throttled_weekly",
      cooldownUntil: iso(12 * HOUR_MS),
    };
    const groupedHealthy: AccountRecord = {
      ...groupedOpenAi,
      id: "openai-grouped-healthy",
      health: "healthy",
      cooldownUntil: undefined,
      quota: ungroupedOpenAi.quota,
    };
    expect(isAccountUnavailable(groupedHealthy, [ungroupedExhausted, groupedHealthy], NOW)).toBe(
      false,
    );
    expect(
      routeTask([ungroupedExhausted, groupedHealthy], REQUEST, { nowMs: NOW }).selected?.accountId,
    ).toBe("openai-grouped-healthy");
  });

  it("enforces same-org planGroup limits and allows distinct-org spillover in consolidateHiveMemory", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-consol-plan-"));
    try {
      const store = new HeadraceStore(tmpDir);
      const hiveStore = new HiveMemoryStore(store);
      await hiveStore.post(
        {
          workspaceId: "ws-plan",
          kind: "fact",
          title: "Keep token budgets isolated per org",
          summary: "Use SHA-256 planGroup fingerprints for multi-subscription failover.",
          trustTier: "public",
          provenance: { origin: "agent" },
        },
        NOW - 2_000,
      );
      await hiveStore.post(
        {
          workspaceId: "ws-plan",
          kind: "fact",
          title: "Verify spillover honors org boundaries",
          summary: "Exhausted org A must block org A siblings while permitting org B failover.",
          trustTier: "public",
          provenance: { origin: "agent" },
        },
        NOW - 1_000,
      );

      const exhaustedPrimary = makeClaudeMaxAccount("claude-org1-a", {
        planGroup: "anthropic:sub-aaaaaaaaaaaa",
        weeklyRemaining: 0,
        weeklyResetHours: 12,
      });
      const sameOrgSibling = makeClaudeMaxAccount("claude-org1-b", {
        planGroup: "anthropic:sub-aaaaaaaaaaaa",
        weeklyRemaining: 0.9,
        weeklyResetHours: 12,
      });
      const distinctOrg = makeClaudeMaxAccount("claude-org2", {
        planGroup: "anthropic:sub-bbbbbbbbbbbb",
        weeklyRemaining: 0.9,
        weeklyResetHours: 12,
      });

      const seenAccounts: string[] = [];
      const completer = async (accountId: string) => {
        seenAccounts.push(accountId);
        return {
          ok: true,
          promptTokens: 120,
          completionTokens: 40,
          content: JSON.stringify({ memories: [] }),
        };
      };

      // Same-org sibling MUST be skipped when primary hits wk 0%
      const blockedReport = await consolidateHiveMemory({
        workspaceId: "ws-plan",
        hiveStore,
        store,
        mode: "spillover",
        accounts: [exhaustedPrimary, sameOrgSibling],
        completer,
        nowMs: NOW,
      });
      expect(seenAccounts).toEqual([]);
      expect(blockedReport.llmConsolidationRan).toBe(false);

      // Distinct-org subscription MUST be eligible for spillover consolidation
      const allowedReport = await consolidateHiveMemory({
        workspaceId: "ws-plan",
        hiveStore,
        store,
        mode: "spillover",
        accounts: [exhaustedPrimary, sameOrgSibling, distinctOrg],
        completer,
        nowMs: NOW,
      });
      expect(seenAccounts).toEqual(["claude-org2"]);
      expect(allowedReport.llmConsolidationRan).toBe(true);
      expect(allowedReport.spilloverAccountId).toBe("claude-org2");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
