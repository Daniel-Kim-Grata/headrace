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

  it("blocks DNS rebinding, cross-origin CSRF, non-JSON POST, and fail-open privacy headers", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-sec-"));
    const accounts = createDemoPool(NOW);
    // Include non-ASCII characters in label to verify safe header sanitization
    if (accounts[0]) accounts[0].label = "Codex Pro #2 — Surplus 🚀";

    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });

    // Dashboard has clickjacking & CSP headers
    const dash = await fetch(`${gw.url}/`);
    expect(dash.headers.get("x-frame-options")).toBe("DENY");
    expect(dash.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");

    // Cross-origin CSRF rejected
    const csrf = await fetch(`${gw.url}/api/route/explain`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ taskClass: "backend_implementation" }),
    });
    expect(csrf.status).toBe(403);

    // Non-JSON Content-Type rejected (blocks CORS simple POST)
    const plain = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(plain.status).toBe(415);

    // Invalid trustTier fails closed with 400 (never silently falls back to 'private')
    const badTrust = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-trust-tier": "REGULATED",
      },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "PHI" }] }),
    });
    expect(badTrust.status).toBe(400);

    // Valid ZDR + non-ASCII label succeeds with sanitized ASCII header
    const okRes = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-task-class": "multimodal_creative_review",
        "x-headrace-zero-retention": "true",
      },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "Inspect" }] }),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("x-headrace-account")).not.toBe("gemini-pro-1");
    expect(okRes.headers.get("x-headrace-reason")).toMatch(/^[\x20-\x7e]+$/);

    // Non-loopback bind without authToken is refused
    await expect(startGateway({ host: "0.0.0.0", port: 0, headraceHome: tmpHome })).rejects.toThrow(
      /non-loopback/i,
    );
  });

  it("reroutes model_unsupported to sibling models on a single-account pool", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-model-reroute-"));
    const singleAccount = createDemoPool(NOW)[0];
    if (!singleAccount) throw new Error("missing demo account");
    const mock = new MockProviderAdapter();
    mock.injectFault(singleAccount.id, {
      provider: "openai",
      httpStatus: 404,
      code: "model_not_found",
      modelId: "gpt-5.3-codex",
      message: "model_not_found: gpt-5.3-codex",
    });

    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts: [singleAccount],
      adapters: new AdapterRegistry([mock]),
      nowMs: () => NOW,
    });

    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-headrace-attempts")).toBe("2");
    expect(res.headers.get("x-headrace-model")).toBe("gpt-5.4");
  });

  it("fails over cleanly when a primary HTTP account has a misconfigured insecure baseUrl", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-misconfig-"));
    const accounts = createDemoPool(NOW);
    const badAcc = accounts[0];
    if (!badAcc) throw new Error("missing demo account");
    badAcc.baseUrl = "http://insecure.example.com/v1";

    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts,
      nowMs: () => NOW,
    });

    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-headrace-account")).not.toBe(badAcc.id);
    // A local configuration fault is not an auth failure: the account cools down (auto-recovers)
    // instead of being marked as needing re-authentication.
    expect(badAcc.health).toBe("circuit_open");
    expect(badAcc.lastHealthMessage).toMatch(/misconfigured/i);
  });

  it("supports Anthropic /v1/messages with content blocks, x-api-key auth, failover, and sanitized /api/radar", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-anthropic-"));
    const radarDir = path.join(tmpHome, "fake-claude-sessions");
    fs.mkdirSync(radarDir, { recursive: true });
    fs.writeFileSync(
      path.join(radarDir, "stalled-1.jsonl"),
      `${JSON.stringify({ cwd: "/Users/secret/private-repo", type: "rate_limit_event", message: "hit your limit 429" })}\n`,
    );

    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const mock = new MockProviderAdapter();
    mock.injectFault("codex-pro-2", {
      provider: "openai",
      httpStatus: 429,
      message: "5h limit reached",
    });

    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts,
      adapters: new AdapterRegistry([mock]),
      authToken: "secret-gw-token",
      radarScanRoots: [{ tool: "claude", dir: radarDir }],
      nowMs: () => NOW,
    });

    // Missing token -> 401 with Anthropic error envelope
    const unauth = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 256,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(unauth.status).toBe(401);
    const unauthBody = (await unauth.json()) as { type: string; error: { type: string } };
    expect(unauthBody.type).toBe("error");
    expect(unauthBody.error.type).toBe("authentication_error");

    // Bare Authorization token without Bearer prefix -> 401
    const bareAuth = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "secret-gw-token",
      },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 256,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(bareAuth.status).toBe(401);

    // Invalid non-boolean stream field rejected with 400 Anthropic error envelope
    const streamReq = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "secret-gw-token",
      },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 256,
        stream: "yes",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(streamReq.status).toBe(400);
    const streamErr = (await streamReq.json()) as { type: string; error: { type: string } };
    expect(streamErr.type).toBe("error");
    expect(streamErr.error.type).toBe("invalid_request_error");

    // Valid x-api-key + Anthropic content blocks -> 200 with failover
    const ok = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "secret-gw-token",
        "x-headrace-task-class": "backend_implementation",
      },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 256,
        system: "Be concise.",
        messages: [{ role: "user", content: [{ type: "text", text: "Fix webhook lock" }] }],
      }),
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      type: string;
      role: string;
      content: Array<{ type: string; text: string }>;
      usage: { input_tokens: number; output_tokens: number };
    };
    expect(body.type).toBe("message");
    expect(body.role).toBe("assistant");
    expect(body.content[0]?.type).toBe("text");
    expect(body.usage.input_tokens).toBeGreaterThan(0);
    expect(ok.headers.get("x-headrace-attempts")).toBe("2");

    // /api/radar exposes basename only (never full /Users/... path)
    const radarRes = await fetch(`${gw.url}/api/radar`, {
      headers: { authorization: "Bearer secret-gw-token" },
    });
    expect(radarRes.status).toBe(200);
    const radar = (await radarRes.json()) as {
      stalledSessions: Array<{ sessionId: string; cwd?: string }>;
    };
    expect(radar.stalledSessions[0]?.sessionId).toBe("stalled-1");
    expect(radar.stalledSessions[0]?.cwd).toBe("private-repo");
  });
});
