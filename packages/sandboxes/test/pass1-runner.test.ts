import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { type AccountRecord, RequestPacer, composeGoal, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_SANDBOX_TIMEOUT_SEC,
  executeComposedPlan,
  resolveSandboxTimeoutMs,
  runContainerVerification,
} from "../src/index.js";

const NOW = Date.parse("2026-12-07T23:00:00.000Z");

/** Rejects the first pacing wait as if `reset()` had been called mid-wait. */
class ResetOncePacer extends RequestPacer {
  resets = 0;

  override async waitForSlot(
    account: Pick<AccountRecord, "id" | "minPacingMs">,
    signal?: AbortSignal,
  ): Promise<number> {
    if (this.resets === 0) {
      this.resets += 1;
      throw new Error("RequestPacer reset while waiting for pacing slot.");
    }
    return super.waitForSlot(account, signal);
  }
}

describe("Runner robustness", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("retries a DAG stage after a pacer reset instead of failing the whole run", async () => {
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const plan = composeGoal("Produce mobile app release with StoreKit QA", accounts, {
      nowMs: NOW,
      packId: "mobile-app-qa",
    });
    const pacer = new ResetOncePacer();
    const res = await executeComposedPlan(plan, {
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      pacer,
      nowMs: () => NOW,
    });
    expect(pacer.resets).toBe(1);
    expect(res.status).not.toBe("failed");
    expect(res.outcomes[0]?.status).toBe("completed");
  });

  it("still fails fast when the caller aborts during pacing", async () => {
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const plan = composeGoal("Produce mobile app release with StoreKit QA", accounts, {
      nowMs: NOW,
      packId: "mobile-app-qa",
    });
    const controller = new AbortController();
    controller.abort();
    const res = await executeComposedPlan(plan, {
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
      signal: controller.signal,
    });
    expect(res.status).toBe("failed");
  });

  it("rejects sandbox timeouts that would fire immediately", async () => {
    expect(resolveSandboxTimeoutMs(undefined, 600)).toBe(600_000);
    expect(resolveSandboxTimeoutMs(1.5, 600)).toBe(1_500);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_SANDBOX_TIMEOUT_SEC + 1]) {
      expect(() => resolveSandboxTimeoutMs(bad, 600)).toThrow(/Invalid sandbox timeoutSec/);
    }

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-timeout-validate-"));
    const checkout = path.join(tmpDir, "repo");
    fs.mkdirSync(checkout);
    await expect(
      runContainerVerification({
        runtimeBinary: "/nonexistent-runtime",
        image: "node:22-alpine",
        checkoutDir: checkout,
        command: ["true"],
        headraceHome: path.join(tmpDir, "home"),
        timeoutSec: 0,
      }),
    ).rejects.toThrow(/Invalid sandbox timeoutSec/);
  });
});
