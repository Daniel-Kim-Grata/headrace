import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthBroker,
  HeadraceStore,
  classifyProviderError,
  createDemoPool,
  isAccountUnavailable,
  parseLimitRetryAfterMs,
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
    expect(parseLimitRetryAfterMs("resets 3:45pm", NOW)).toBeUndefined();
  });
});
