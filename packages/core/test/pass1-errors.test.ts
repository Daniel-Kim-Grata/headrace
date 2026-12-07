import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthBroker, classifyProviderError, createDemoPool } from "../src/index.js";

const NOW = Date.parse("2026-12-07T23:00:00.000Z");

function account() {
  const base = createDemoPool(NOW)[0];
  if (!base) throw new Error("missing demo account");
  return { ...base, health: "healthy" as const, reliabilityScore: 0.9 };
}

describe("Local-condition error classes", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("classifies adapter codes before HTTP status", () => {
    expect(
      classifyProviderError({
        accountId: "a",
        provider: "google",
        httpStatus: 500,
        localCode: "account_misconfigured",
        message: "system policies override the deny-all policy",
      }),
    ).toBe("account_misconfigured");
    expect(
      classifyProviderError({
        accountId: "a",
        provider: "openai",
        httpStatus: 502,
        localCode: "empty_response",
        message: "Codex CLI produced no assistant response.",
      }),
    ).toBe("empty_response");
    // An upstream-supplied `code` with the same text is untrusted and changes nothing.
    expect(
      classifyProviderError({
        accountId: "a",
        provider: "openai",
        httpStatus: 500,
        code: "empty_response",
        message: "x",
      }),
    ).toBe("provider_outage");
    expect(
      classifyProviderError({
        accountId: "a",
        provider: "openai",
        httpStatus: 401,
        code: "account_misconfigured",
        message: "x",
      }),
    ).toBe("auth_expired");
    // Without the code, a 502 is still a provider outage.
    expect(
      classifyProviderError({ accountId: "a", provider: "openai", httpStatus: 502, message: "x" }),
    ).toBe("provider_outage");
  });

  it("reroutes misconfigured accounts and empty answers without outage penalties", () => {
    const broker = new AuthBroker();
    const acc = account();
    for (let i = 0; i < 5; i += 1) {
      const misconfigured = broker.recordError(
        acc,
        {
          accountId: acc.id,
          provider: acc.provider,
          httpStatus: 500,
          localCode: "account_misconfigured",
          message: "bad local config",
        },
        NOW,
      );
      expect(misconfigured.action).toBe("failover_immediately");
      expect(misconfigured.operatorAlert).toMatch(/bad local config/);
      const empty = broker.recordError(
        acc,
        {
          accountId: acc.id,
          provider: acc.provider,
          httpStatus: 502,
          localCode: "empty_response",
          message: "no assistant text",
        },
        NOW,
      );
      expect(empty.action).toBe("failover_immediately");
      expect(empty.consumesTaskAttempt).toBe(true);
    }
    // Misconfiguration cools the account down, but there is no reliability cut or outage signal.
    expect(acc.health).toBe("circuit_open");
    expect(acc.reliabilityScore).toBe(0.9);
    expect(broker.getProviderHealthMultipliers(NOW)[acc.provider]).toBeUndefined();
  });

  it("takes an account that keeps returning empty answers out of rotation", () => {
    const broker = new AuthBroker();
    const acc = account();
    const empty = () =>
      broker.recordError(
        acc,
        {
          accountId: acc.id,
          provider: acc.provider,
          httpStatus: 502,
          localCode: "empty_response",
          message: "no assistant text",
        },
        NOW,
      );
    empty();
    expect(acc.health).toBe("healthy");
    empty();
    expect(acc.health).toBe("degraded");
    empty();
    empty();
    expect(acc.health).toBe("circuit_open");
    expect(acc.cooldownUntil).toBeDefined();
    // Still no provider-wide dampening or reliability cut.
    expect(acc.reliabilityScore).toBe(0.9);
    expect(broker.getProviderHealthMultipliers(NOW)[acc.provider]).toBeUndefined();
  });

  it("treats an unusable refresh-lock directory as retryable, not as expired auth", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-lock-unavailable-"));
    const realDir = path.join(tmpDir, "real");
    fs.mkdirSync(realDir);
    const lockDir = path.join(tmpDir, "locks");
    fs.symlinkSync(realDir, lockDir); // acquireVaultLock refuses symlinked lock dirs

    const broker = new AuthBroker({ lockDir });
    const acc = account();
    let refreshRan = false;
    const res = await broker.refreshAccount(acc, async () => {
      refreshRan = true;
      return { refreshed: true };
    });
    expect(res.refreshed).toBe(false);
    expect(res.retryable).toBe(true);
    expect(refreshRan).toBe(false);
    expect(acc.health).toBe("healthy");

    // A refreshFn that genuinely fails still marks the account auth_expired.
    const plain = new AuthBroker();
    const acc2 = account();
    const failed = await plain.refreshAccount(acc2, async () => {
      throw new Error("invalid_grant");
    });
    expect(failed.refreshed).toBe(false);
    expect(acc2.health).toBe("auth_expired");
  });
});
