import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { RequestPacer, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningGateway, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-07T20:00:00.000Z");

describe("Gateway RequestPacer reset handling", () => {
  let gw: RunningGateway | null = null;
  let tmpHome = "";

  afterEach(async () => {
    if (gw) {
      await gw.close();
      gw = null;
    }
    if (tmpHome) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      tmpHome = "";
    }
  });

  it("answers a request whose pacing wait is interrupted by pacer.reset() instead of hanging", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-pacer-reset-"));
    const accounts = createDemoPool(NOW)
      .filter((a) => a.id === "codex-pro-2")
      .map((a) => ({ ...a, minPacingMs: 60_000, maxConcurrency: 4 }));
    const account = accounts[0];
    if (!account) throw new Error("missing demo account codex-pro-2");

    const pacer = new RequestPacer();
    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      pacer,
      nowMs: () => NOW,
    });

    const send = () =>
      fetch(`${gw?.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-task-class": "backend_implementation",
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "Write idempotent Postgres upsert" }],
        }),
        signal: AbortSignal.timeout(5_000),
      });

    // First request takes the free slot and pushes the next slot 60s out.
    const first = await send();
    expect(first.status).toBe(200);

    // Second request queues behind the 60s pacing window.
    const secondPromise = send();
    const deadline = Date.now() + 3_000;
    while (pacer.getWaitMs(account) <= 60_000) {
      if (Date.now() > deadline) throw new Error("second request never queued on the pacer");
      await new Promise((r) => setTimeout(r, 10));
    }

    pacer.reset();

    const second = await secondPromise;
    expect([200, 503]).toContain(second.status);
    const body = (await second.json()) as { choices?: unknown[]; error?: { message: string } };
    if (second.status === 200) {
      expect(body.choices).toHaveLength(1);
    } else {
      expect(body.error?.message).toMatch(/pacing slot unavailable/i);
    }
    expect(account.activeTasks).toBe(0);
  });
});
