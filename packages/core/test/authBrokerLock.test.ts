import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthBroker, createDemoPool } from "../src/index.js";

const NOW = Date.parse("2026-12-07T20:00:00.000Z");

describe("AuthBroker cross-process refresh lock contention", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("keeps the prior health state (not auth_expired) when another holder outlasts the lock timeout", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-broker-lock-"));
    const lockDir = path.join(tmpDir, "locks");
    const base = createDemoPool(NOW)[0];
    if (!base) throw new Error("missing demo account");

    // Two brokers model two processes sharing one vault lock directory.
    const holder = new AuthBroker({ lockDir });
    const waiter = new AuthBroker({ lockDir, lockOptions: { timeoutMs: 150, pollIntervalMs: 10 } });
    const accA = { ...base, health: "healthy" as const };
    const accB = { ...base, health: "healthy" as const };

    let releaseHolder: () => void = () => {};
    const holderGate = new Promise<void>((r) => {
      releaseHolder = r;
    });
    let holderEntered: () => void = () => {};
    const entered = new Promise<void>((r) => {
      holderEntered = r;
    });
    const holderRun = holder.refreshAccount(accA, async () => {
      holderEntered();
      await holderGate;
      return { refreshed: true, tokenExpiresAt: new Date(NOW + 3_600_000).toISOString() };
    });
    await entered;

    let waiterRefreshRan = false;
    const waited = await waiter.refreshAccount(accB, async () => {
      waiterRefreshRan = true;
      return { refreshed: true };
    });

    expect(waited.refreshed).toBe(false);
    expect(waited.retryable).toBe(true);
    expect(waiterRefreshRan).toBe(false);
    expect(accB.health).toBe("healthy");

    releaseHolder();
    const held = await holderRun;
    expect(held.refreshed).toBe(true);
    expect(accA.health).toBe("healthy");
    expect(fs.existsSync(path.join(lockDir, `${base.id}.lock`))).toBe(false);
  });
});
