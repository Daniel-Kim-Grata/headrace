import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningGateway, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-06T20:00:00.000Z");

describe("Headrace local HTTP gateway & automatic failover", () => {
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

  it("serves dashboard, pool status, route simulation, and Auto-Composer endpoints", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-gw-"));
    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts: createDemoPool(NOW),
      nowMs: () => NOW,
    });

    const dash = await fetch(`${gw.url}/`);
    expect(dash.status).toBe(200);
    expect(await dash.text()).toContain("Headrace");

    const models = (await (await fetch(`${gw.url}/v1/models`)).json()) as {
      data: Array<{ id: string }>;
    };
    expect(models.data.some((m) => m.id === "auto")).toBe(true);
    expect(models.data.some((m) => m.id === "gpt-5.3-codex")).toBe(true);

    const composeRes = await fetch(`${gw.url}/api/compose`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "Test iOS Simulator paywall and Android AVD" }),
    });
    expect(composeRes.status).toBe(200);
    const plan = (await composeRes.json()) as { packId: string; nodes: unknown[] };
    expect(plan.packId).toBe("mobile-app-qa");
    expect(plan.nodes.length).toBeGreaterThanOrEqual(4);
  });

  it("transparently fails over across 429 burst and 401 auth errors in a single /v1/chat/completions call", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-failover-"));
    const mock = new MockProviderAdapter();
    // Script faults on the top two candidates for backend_implementation
    mock.injectFault("codex-pro-2", {
      provider: "openai",
      httpStatus: 429,
      message: "5h rolling burst window exhausted",
      retryAfterMs: 900_000,
    });
    mock.injectFault("gemini-pro-1", {
      provider: "google",
      httpStatus: 401,
      message: "OAuth session expired; re-authenticate",
    });

    const accounts = createDemoPool(NOW);
    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts,
      adapters: new AdapterRegistry([mock]),
      nowMs: () => NOW,
    });

    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-task-class": "backend_implementation",
      },
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: "Write idempotent Postgres upsert" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-headrace-attempts")).toBe("3");
    expect(res.headers.get("x-headrace-account")).toBe("claude-max-1");

    const codex2 = accounts.find((a) => a.id === "codex-pro-2");
    const gemini1 = accounts.find((a) => a.id === "gemini-pro-1");
    expect(codex2?.health).toBe("throttled_burst");
    expect(gemini1?.health).toBe("auth_expired");
    expect(codex2?.activeTasks).toBe(0);
    expect(gemini1?.activeTasks).toBe(0);
  });

  it("fails fast on 400 invalid_request without burning through backup accounts", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-400-"));
    const mock = new MockProviderAdapter();
    mock.injectFault("codex-pro-2", {
      provider: "openai",
      httpStatus: 400,
      message: "maximum context length exceeded",
    });

    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts: createDemoPool(NOW),
      adapters: new AdapterRegistry([mock]),
      nowMs: () => NOW,
    });

    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: "Huge invalid payload" }],
      }),
    });

    expect(res.status).toBe(400);
    expect(mock.callLog).toHaveLength(1);
  });
});
