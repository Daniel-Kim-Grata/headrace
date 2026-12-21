import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { type AccountRecord, HeadraceStore, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-21T18:00:00.000Z");
const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v08-gw-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.8.0 Gateway Pool CRUD, Modern OpenAI/Anthropic SDK Compat & Loopback Auth Shell", () => {
  it("supports virtual routing aliases, developer role, structured content arrays, and max_completion_tokens", async () => {
    const home = makeTempHome();
    const pool = createDemoPool(NOW);
    const capturedCalls: Array<{
      model: string;
      messages: Array<{ role: string; content: string }>;
      maxTokens?: number;
    }> = [];
    const mock = new MockProviderAdapter();
    const origComplete = mock.complete.bind(mock);
    mock.complete = async (account, request) => {
      capturedCalls.push({
        model: request.model,
        messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
        maxTokens: request.maxTokens,
      });
      return origComplete(account, request);
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: pool,
      adapters: new AdapterRegistry([mock]),
      nowMs: () => NOW,
    });
    try {
      // 1. /v1/models lists virtual smart routing aliases + concrete pool models
      const modelsRes = await fetch(`${gw.url}/v1/models`);
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as {
        data: Array<{ id: string; owned_by: string }>;
      };
      expect(
        modelsJson.data.some((m) => m.id === "headrace/drain_first" && m.owned_by === "headrace"),
      ).toBe(true);
      expect(
        modelsJson.data.some((m) => m.id === "headrace/quality_first" && m.owned_by === "headrace"),
      ).toBe(true);
      expect(
        modelsJson.data.some((m) => m.id === "gpt-5.3-codex" && m.owned_by === "pooled-provider"),
      ).toBe(true);

      // 2. OpenAI developer role + content array + max_completion_tokens + virtual alias
      const chatRes = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "headrace/drain_first/adversarial_code_review",
          max_completion_tokens: 512,
          messages: [
            { role: "developer", content: [{ type: "text", text: "Be strict and concise." }] },
            {
              role: "user",
              content: [
                { type: "text", text: "Audit this lock release." },
                { type: "input_text", text: "Check TOCTOU." },
              ],
            },
          ],
        }),
      });
      expect(chatRes.status).toBe(200);
      expect(chatRes.headers.get("x-headrace-preset")).toBe("drain_first");
      expect(chatRes.headers.get("x-headrace-task-class")).toBe("adversarial_code_review");
      expect(chatRes.headers.get("x-headrace-spillover-urgency")).toBeTruthy();
      expect(capturedCalls).toHaveLength(1);
      expect(capturedCalls[0]?.messages[0]).toEqual({
        role: "system",
        content: "Be strict and concise.",
      });
      expect(capturedCalls[0]?.messages[1]?.content).toBe(
        "Audit this lock release.\nCheck TOCTOU.",
      );
      expect(capturedCalls[0]?.maxTokens).toBe(512);

      // 3. Explicit X-Headrace-Preset header overrides virtual alias preset
      const overrideRes = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-preset": "quality_first",
        },
        body: JSON.stringify({
          model: "headrace/drain_first",
          messages: [{ role: "user", content: "Plan architecture" }],
        }),
      });
      expect(overrideRes.status).toBe(200);
      expect(overrideRes.headers.get("x-headrace-preset")).toBe("quality_first");

      // 4. Reject invalid headrace/* virtual alias, conflicting max_tokens, unsupported content part, require-model+virtual
      const badAlias = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "headrace/does_not_exist",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(badAlias.status).toBe(400);

      const conflictTokens = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          max_tokens: 100,
          max_completion_tokens: 200,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(conflictTokens.status).toBe(400);

      const badPart = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [
            { role: "user", content: [{ type: "image_url", url: "https://example.com/a.png" }] },
          ],
        }),
      });
      expect(badPart.status).toBe(400);

      const badRequireModel = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-require-model": "true",
        },
        body: JSON.stringify({
          model: "headrace/drain_first",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(badRequireModel.status).toBe(400);

      // 5. Anthropic /v1/messages honors virtual aliases and returns Anthropic error envelope on bad alias
      const anthRes = await fetch(`${gw.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "headrace/quality_first",
          max_tokens: 256,
          messages: [{ role: "user", content: "Review security posture" }],
        }),
      });
      expect(anthRes.status).toBe(200);
      expect(anthRes.headers.get("x-headrace-preset")).toBe("quality_first");

      const anthBad = await fetch(`${gw.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "headrace/unknown_mode",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(anthBad.status).toBe(400);
      const anthBadBody = (await anthBad.json()) as { type: string; error: { type: string } };
      expect(anthBadBody.type).toBe("error");
      expect(anthBadBody.error.type).toBe("invalid_request_error");
    } finally {
      await gw.close();
    }
  });

  it("supports persisted Pool CRUD (POST/PATCH/DELETE), blocks raw secrets, and guards in-flight DELETE with 409", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(NOW));

    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    let markEnteredInFlight!: () => void;
    const enteredInFlight = new Promise<void>((resolve) => {
      markEnteredInFlight = resolve;
    });
    const slowMock = new MockProviderAdapter();
    const orig = slowMock.complete.bind(slowMock);
    slowMock.complete = async (acc, req) => {
      if (acc.id === "live-custom-1") {
        markEnteredInFlight();
        await inFlightGate;
      }
      return orig(acc, req);
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      adapters: new AdapterRegistry([slowMock]),
      nowMs: () => NOW,
    });
    try {
      // Raw secret fields are rejected with HTTP 400
      const rawSecretRes = await fetch(`${gw.url}/api/pool/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "bad-secret-acc",
          provider: "openai",
          adapterKind: "openai_compat",
          baseUrl: "https://api.openai.com/v1",
          models: ["gpt-5.3-codex"],
          apiKey: "sk-never-send-over-http",
        }),
      });
      expect(rawSecretRes.status).toBe(400);

      // Create new mock account via POST /api/pool/accounts
      const createRes = await fetch(`${gw.url}/api/pool/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "live-custom-1",
          label: "Live Custom Sub",
          provider: "openai",
          adapterKind: "mock",
          billingKind: "subscription",
          planName: "chatgpt-pro-custom",
          models: ["gpt-5.4-custom-hold"],
          zeroDataRetention: true,
        }),
      });
      expect(createRes.status).toBe(201);

      // Update quota window via PATCH -> drives high spillover urgency
      const quotaRes = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          quotaUpdate: { kind: "weekly", remainingPercent: 100, resetsIn: "1d" },
        }),
      });
      expect(quotaRes.status).toBe(200);
      const quotaBody = (await quotaRes.json()) as { spilloverUrgency: number };
      expect(quotaBody.spilloverUrgency).toBeGreaterThan(0.8);

      // Start an in-flight request pinned exclusively to live-custom-1 and verify DELETE returns 409
      const inFlightReq = fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-require-model": "true",
        },
        body: JSON.stringify({
          model: "gpt-5.4-custom-hold",
          messages: [{ role: "user", content: "Hold slot" }],
        }),
      });
      await enteredInFlight;

      const conflictDel = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "DELETE",
      });
      expect(conflictDel.status).toBe(409);

      releaseInFlight();
      const finishedChat = await inFlightReq;
      expect(finishedChat.status).toBe(200);

      // Pause & re-enable via PATCH
      const pauseRes = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(pauseRes.status).toBe(200);
      expect(((await pauseRes.json()) as { account: AccountRecord }).account.health).toBe(
        "disabled",
      );

      const modelsWhilePaused = (await (await fetch(`${gw.url}/v1/models`)).json()) as {
        data: Array<{ id: string }>;
      };
      expect(modelsWhilePaused.data.some((m) => m.id === "gpt-5.4-custom-hold")).toBe(false);

      const enableRes = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, resetHealth: true }),
      });
      expect(enableRes.status).toBe(200);
      expect(((await enableRes.json()) as { account: AccountRecord }).account.health).toBe(
        "healthy",
      );
    } finally {
      await gw.close();
    }

    // Restart gateway on same headraceHome -> live-custom-1 & its manual quota survived restart!
    const gw2 = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      nowMs: () => NOW + 10_000,
    });
    try {
      const status = (await (await fetch(`${gw2.url}/api/pool/status`)).json()) as {
        accounts: Array<{ account: { id: string; quota: { windows: Array<{ kind: string }> } } }>;
      };
      const persisted = status.accounts.find((a) => a.account.id === "live-custom-1");
      expect(persisted).toBeDefined();
      expect(persisted?.account.quota.windows.some((w) => w.kind === "weekly")).toBe(true);

      // Now delete cleanly
      const delRes = await fetch(`${gw2.url}/api/pool/accounts/live-custom-1`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);
      expect(store.loadPool().some((a) => a.id === "live-custom-1")).toBe(false);
    } finally {
      await gw2.close();
    }
  });

  it("serves zero-data static Dashboard shell on authenticated loopback GET / while enforcing 401 on all API/MCP/v1 routes", async () => {
    const home = makeTempHome();
    const authToken = "b".repeat(64);
    const pool = createDemoPool(NOW);
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: pool,
      authToken,
      nowMs: () => NOW,
    });
    try {
      // Loopback GET / returns static HTML shell with unlock input and ZERO account/secret data
      const rootRes = await fetch(`${gw.url}/`);
      expect(rootRes.status).toBe(200);
      const html = await rootRes.text();
      expect(html).toContain('id="auth-token-input"');
      expect(html).toContain('id="auth-unlock-btn"');
      expect(html).not.toContain(authToken);
      expect(html).not.toContain("codex-pro-2");

      // Every API/data/health/MCP route STILL returns 401 without Bearer token
      for (const route of ["/health", "/api/pool/status", "/v1/models", "/api/runs"]) {
        expect((await fetch(`${gw.url}${route}`)).status).toBe(401);
        expect(
          (
            await fetch(`${gw.url}${route}`, {
              headers: { authorization: `Bearer ${authToken}` },
            })
          ).status,
        ).toBe(200);
      }

      // Mutations require Bearer auth
      const unauthPost = await fetch(`${gw.url}/api/pool/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "unauth-acc",
          provider: "openai",
          adapterKind: "mock",
          models: ["gpt-5-mini"],
        }),
      });
      expect(unauthPost.status).toBe(401);
    } finally {
      await gw.close();
    }
  });
});
