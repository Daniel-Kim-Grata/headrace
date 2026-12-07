import { describe, expect, it } from "vitest";
import {
  AuthBroker,
  buildHandoffCheckpoint,
  classifyProviderError,
  createDemoPool,
} from "../src/index.js";

const NOW = Date.parse("2026-12-06T20:00:00.000Z");

describe("AuthBroker reliability & 7-state FSM", () => {
  it("serializes concurrent OAuth refreshes via single-flight lock (prevents refresh storms)", async () => {
    const broker = new AuthBroker();
    const account = createDemoPool(NOW)[0];
    if (!account) throw new Error("Missing demo account");
    let upstreamCalls = 0;

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        broker.refreshAccount(account, async () => {
          upstreamCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return {
            refreshed: true,
            tokenExpiresAt: new Date(NOW + 3_600_000).toISOString(),
          };
        }),
      ),
    );

    expect(upstreamCalls).toBe(1);
    expect(results.every((r) => r.refreshed)).toBe(true);
    expect(account.health).toBe("healthy");
  });

  it("classifies errors accurately and avoids spending task attempts on quota/auth failovers", () => {
    const broker = new AuthBroker();
    const pool = createDemoPool(NOW);
    const acc = pool[0];
    if (!acc) throw new Error("Missing demo account");

    const rateLimitAction = broker.recordError(
      acc,
      {
        accountId: acc.id,
        provider: acc.provider,
        httpStatus: 429,
        message: "Too many requests in 5h burst window",
        retryAfterMs: 600_000,
      },
      NOW,
    );
    expect(rateLimitAction.errorClass).toBe("rate_limit_burst");
    expect(rateLimitAction.consumesTaskAttempt).toBe(false);
    expect(acc.health).toBe("throttled_burst");

    // Reconcile clock after cooldown expires
    const transitions = broker.reconcileClock([acc], NOW + 601_000);
    expect(transitions).toHaveLength(1);
    expect(acc.health).toBe("healthy");

    // Invalid 400 request should NOT penalize account health and SHOULD consume attempt
    const invalidAction = broker.recordError(
      acc,
      {
        accountId: acc.id,
        provider: acc.provider,
        httpStatus: 400,
        message: "context_length_exceeded",
      },
      NOW,
    );
    expect(invalidAction.errorClass).toBe("invalid_request");
    expect(invalidAction.action).toBe("compact_or_fail_fast");
    expect(invalidAction.consumesTaskAttempt).toBe(true);
    expect(acc.health).toBe("healthy");
  });

  it("dampens provider-wide health when multiple accounts suffer 529 outages", () => {
    const broker = new AuthBroker();
    const pool = createDemoPool(NOW);
    const codexA = pool[0];
    const codexB = pool[3];
    if (!codexA || !codexB) throw new Error("Missing codex demo accounts");
    codexB.health = "healthy";

    broker.recordError(
      codexA,
      { accountId: codexA.id, provider: "openai", httpStatus: 529, message: "Overloaded" },
      NOW,
    );
    broker.recordError(
      codexB,
      { accountId: codexB.id, provider: "openai", httpStatus: 503, message: "Service unavailable" },
      NOW + 5000,
    );

    const multipliers = broker.getProviderHealthMultipliers(NOW + 10_000);
    expect(multipliers.openai).toBe(0.25);
  });

  it("opens circuit breaker after repeated failures and recovers through half-open degraded", () => {
    const broker = new AuthBroker();
    const acc = createDemoPool(NOW)[1];
    if (!acc) throw new Error("Missing demo account");

    for (let i = 0; i < 4; i += 1) {
      broker.recordError(
        acc,
        { accountId: acc.id, provider: acc.provider, httpStatus: 502, message: "Bad gateway" },
        NOW + i * 1000,
      );
    }
    expect(acc.health).toBe("circuit_open");

    broker.reconcileClock([acc], NOW + 10 * 60_000);
    expect(acc.health).toBe("degraded");

    broker.recordSuccess(acc);
    expect(acc.health).toBe("degraded");
    broker.recordSuccess(acc);
    expect(acc.health).toBe("healthy");
  });

  it("generates portable mid-task Handoff Checkpoints and classifies auth/model errors", () => {
    expect(
      classifyProviderError({
        accountId: "a",
        provider: "anthropic",
        httpStatus: 401,
        message: "invalid_grant",
      }),
    ).toBe("auth_expired");

    const chk = buildHandoffCheckpoint({
      taskId: "task-99",
      fromAccountId: "codex-pro-1",
      fromModelId: "gpt-5.3-codex",
      reason: "rate_limit_burst",
      worktreePath: "/tmp/wt/task-99",
      headSha: "abc1234",
      modifiedFiles: ["src/webhooks.ts"],
      verifiedAssertions: ["unit:idempotency"],
      failingAssertions: ["e2e:duplicate-replay"],
      remainingSteps: ["fix replay lock", "re-run held-out check"],
      nowIso: new Date(NOW).toISOString(),
    });

    expect(chk.resumeBrief).toContain("rate_limit_burst");
    expect(chk.resumeBrief).toContain("src/webhooks.ts");
    expect(chk.resumeBrief).toContain("e2e:duplicate-replay");
  });
});
