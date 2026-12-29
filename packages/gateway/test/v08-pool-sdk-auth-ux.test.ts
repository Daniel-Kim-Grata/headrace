import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { AdapterRegistry, MockProviderAdapter, type ProviderAdapter } from "@headrace/adapters";
import { type AccountRecord, HeadraceStore, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { renderDashboardHtml, startGateway } from "../src/index.js";

function rawHttpStatus(
  port: number,
  reqPath: string,
  headers: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: reqPath, method: "GET", headers },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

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

  it("supports persisted Pool CRUD, enforces HTTP credential/ZDR boundaries, transactional PATCH, clearWindow & disable persistence, and 409 guards", async () => {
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
    let holdProbe = false;
    let releaseProbe!: () => void;
    let probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let markEnteredProbe!: () => void;
    let enteredProbe = new Promise<void>((resolve) => {
      markEnteredProbe = resolve;
    });

    const slowMock: ProviderAdapter = new MockProviderAdapter();
    const orig = slowMock.complete.bind(slowMock);
    slowMock.complete = async (acc, req) => {
      if (acc.id === "live-custom-1") {
        markEnteredInFlight();
        await inFlightGate;
      }
      return orig(acc, req);
    };
    slowMock.probeQuota = async (acc: AccountRecord) => {
      if (holdProbe && acc.id === "live-custom-1") {
        markEnteredProbe();
        await probeGate;
      }
      return { ok: true as const, quota: acc.quota };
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
          adapterKind: "mock",
          models: ["gpt-5.3-codex"],
          apiKey: "sk-never-send-over-http",
        }),
      });
      expect(rawSecretRes.status).toBe(400);

      // Security P1: HTTP POST forbids openai_compat, baseUrl, apiKeyEnvVar, apiKeySecretRef, and zeroDataRetention: true (403)
      for (const forbiddenPayload of [
        {
          id: "exfil-1",
          provider: "custom",
          adapterKind: "openai_compat",
          baseUrl: "http://127.0.0.1:19999",
          apiKeyEnvVar: "HEADRACE_VAULT_KEY",
          models: ["exfil-probe"],
        },
        {
          id: "exfil-2",
          provider: "custom",
          adapterKind: "openai_compat",
          models: ["exfil-probe"],
        },
        {
          id: "exfil-3",
          provider: "openai",
          adapterKind: "mock",
          apiKeySecretRef: "my-secret",
          models: ["gpt-5-mini"],
        },
        {
          id: "zdr-hijack",
          provider: "openai",
          adapterKind: "mock",
          models: ["gpt-5-mini"],
          zeroDataRetention: true,
        },
      ]) {
        const res = await fetch(`${gw.url}/api/pool/accounts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(forbiddenPayload),
        });
        expect(res.status).toBe(403);
      }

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
        }),
      });
      expect(createRes.status).toBe(201);

      // Duplicate ID returns 409 Conflict (never silently overwrites existing account)
      const dupRes = await fetch(`${gw.url}/api/pool/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "live-custom-1",
          provider: "openai",
          adapterKind: "mock",
          models: ["gpt-5.4-custom-hold"],
        }),
      });
      expect(dupRes.status).toBe(409);

      // PATCH rejects raw secrets (400) and privileged fields (403)
      const patchRawSecret = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, apiKey: "sk-forbidden" }),
      });
      expect(patchRawSecret.status).toBe(400);

      const patchZdr = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, zeroDataRetention: true }),
      });
      expect(patchZdr.status).toBe(403);

      const patchVaultDir = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, vaultDir: "../escape" }),
      });
      expect(patchVaultDir.status).toBe(403);

      // Update weekly + burst_5h quota windows via PATCH -> drives high spillover urgency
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

      const burstRes = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          quotaUpdate: { kind: "burst_5h", remainingPercent: 85, resetsIn: "3h" },
        }),
      });
      expect(burstRes.status).toBe(200);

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

      // Record a 429 throttle onto live-custom-1 and persist, then disable -> stale cooldown must not leak
      const liveAcc = gw.accounts.find((a) => a.id === "live-custom-1");
      if (!liveAcc) throw new Error("expected live-custom-1");
      gw.authBroker.recordError(
        liveAcc,
        {
          accountId: "live-custom-1",
          provider: "openai",
          httpStatus: 429,
          message: "Rate limited burst",
        },
        NOW,
      );
      await gw.persistAuthStateNow();

      const pauseRes = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(pauseRes.status).toBe(200);
      expect(((await pauseRes.json()) as { account: AccountRecord }).account.health).toBe(
        "disabled",
      );

      // Transactional PATCH: invalid quotaUpdate returns 400 and leaves disabled health,
      // quota windows, pool.json, and auth-state.json completely untouched!
      const authBeforeInvalid = store.loadAuthState();
      const badPatchRes = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          clearWindow: "weekly",
          quotaUpdate: { kind: "weekly", remainingPercent: 150 },
        }),
      });
      expect(badPatchRes.status).toBe(400);
      expect(liveAcc.health).toBe("disabled");
      expect(liveAcc.quota.windows.some((w) => w.kind === "weekly")).toBe(true);
      expect(store.loadAuthState()).toEqual(authBeforeInvalid);

      const modelsWhilePaused = (await (await fetch(`${gw.url}/v1/models`)).json()) as {
        data: Array<{ id: string }>;
      };
      expect(modelsWhilePaused.data.some((m) => m.id === "gpt-5.4-custom-hold")).toBe(false);

      // Combined PATCH { enabled: true, quotaUpdate } persists BOTH health AND new quota/trajectory
      // into auth-state.json even under a frozen test clock!
      const enableWithQuotaRes = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          quotaUpdate: { kind: "weekly", remainingPercent: 90, resetsIn: "2d" },
        }),
      });
      expect(enableWithQuotaRes.status).toBe(200);
      expect(((await enableWithQuotaRes.json()) as { account: AccountRecord }).account.health).toBe(
        "healthy",
      );
      const authAfterEnableQuota = store.loadAuthState();
      const savedWeeklyAfterEnable = authAfterEnableQuota?.accounts[
        "live-custom-1"
      ]?.quota?.windows.find((w) => w.kind === "weekly");
      expect(savedWeeklyAfterEnable?.remainingFraction).toBeCloseTo(0.9, 5);
      expect(authAfterEnableQuota?.trajectories?.["live-custom-1"]?.weekly?.length).toBeGreaterThan(
        0,
      );

      // Clear weekly window via PATCH -> permanently removes weekly from BOTH pool.json & auth-state.json
      const clearWeeklyRes = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clearWindow: "weekly" }),
      });
      expect(clearWeeklyRes.status).toBe(200);

      // Disable again to also test clean disabled reload (no stale cooldown/throttle message)
      const pauseForRestart = await fetch(`${gw.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(pauseForRestart.status).toBe(200);
    } finally {
      await gw.close();
    }

    // Restart gateway on same headraceHome -> weekly must STAY cleared, burst_5h preserved,
    // and disabled state must NOT inherit stale throttle cooldown/message!
    const gw2 = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      adapters: new AdapterRegistry([slowMock]),
      nowMs: () => NOW + 10_000,
    });
    try {
      const status = (await (await fetch(`${gw2.url}/api/pool/status`)).json()) as {
        poolAdminMode: string;
        accounts: Array<{
          account: {
            id: string;
            health: string;
            cooldownUntil?: string;
            lastHealthMessage?: string;
            quota: { windows: Array<{ kind: string }> };
          };
        }>;
      };
      expect(status.poolAdminMode).toBe("open_loopback");
      const persisted = status.accounts.find((a) => a.account.id === "live-custom-1");
      expect(persisted).toBeDefined();
      expect(persisted?.account.health).toBe("disabled");
      expect(persisted?.account.cooldownUntil).toBeUndefined();
      const hydratedDisabled = gw2.accounts.find((a) => a.id === "live-custom-1");
      expect(hydratedDisabled?.health).toBe("disabled");
      expect(hydratedDisabled?.cooldownUntil).toBeUndefined();
      expect(hydratedDisabled?.lastHealthMessage).toBe("Disabled by operator");
      expect(persisted?.account.quota.windows.some((w) => w.kind === "weekly")).toBe(false);
      expect(persisted?.account.quota.windows.some((w) => w.kind === "burst_5h")).toBe(true);

      // Re-enable live-custom-1 and verify DELETE returns 409 while probePoolNow() is in flight,
      // AND a concurrent PATCH { clearWindow: "weekly" } during probePoolNow() is NOT resurrected
      // when the pre-clear probe resolves!
      expect(
        (
          await fetch(`${gw2.url}/api/pool/accounts/live-custom-1`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              enabled: true,
              quotaUpdate: { kind: "weekly", remainingPercent: 80, resetsIn: "2d" },
            }),
          })
        ).status,
      ).toBe(200);

      const preClearSnapshot = structuredClone(
        gw2.accounts.find((a) => a.id === "live-custom-1")?.quota,
      );
      if (!preClearSnapshot) throw new Error("expected preClearSnapshot");
      slowMock.probeQuota = async (acc: AccountRecord) => {
        if (holdProbe && acc.id === "live-custom-1") {
          markEnteredProbe();
          await probeGate;
          // Return pre-clear snapshot containing weekly window
          return { ok: true as const, quota: preClearSnapshot };
        }
        return { ok: true as const, quota: acc.quota };
      };

      holdProbe = true;
      probeGate = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      enteredProbe = new Promise<void>((resolve) => {
        markEnteredProbe = resolve;
      });
      const probePromise = gw2.probePoolNow();
      await enteredProbe;

      const probeConflictDel = await fetch(`${gw2.url}/api/pool/accounts/live-custom-1`, {
        method: "DELETE",
      });
      expect(probeConflictDel.status).toBe(409);

      // Clear weekly while probe is still suspended mid-flight
      const concurrentClear = await fetch(`${gw2.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clearWindow: "weekly" }),
      });
      expect(concurrentClear.status).toBe(200);

      holdProbe = false;
      releaseProbe();
      await probePromise;

      // Weekly must NOT be resurrected by the stale pre-clear probe result
      const afterStaleProbe = gw2.accounts.find((a) => a.id === "live-custom-1");
      expect(afterStaleProbe?.quota.windows.some((w) => w.kind === "weekly")).toBe(false);

      // PATCH { enabled: false, resetHealth: true } on a throttled account must NEVER expose
      // transient healthy state and must persist disabled cleanly with cleared unsupportedModels
      if (!afterStaleProbe) throw new Error("expected afterStaleProbe");
      afterStaleProbe.health = "throttled_burst";
      afterStaleProbe.unsupportedModels = ["stale-model"];
      const disableAndReset = await fetch(`${gw2.url}/api/pool/accounts/live-custom-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false, resetHealth: true }),
      });
      expect(disableAndReset.status).toBe(200);
      expect(afterStaleProbe.health).toBe("disabled");
      expect(afterStaleProbe.unsupportedModels).toBeUndefined();
      expect(afterStaleProbe.lastHealthMessage).toBe("Disabled by operator");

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

  it("validates generated Dashboard inline script syntax and guards DELETE TOCTOU against concurrent dispatch", async () => {
    // 1. Validate Dashboard inline JS syntax cleanly via vm.Script + key session-hygiene hooks
    const html = renderDashboardHtml();
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match?.[1]).toBeTruthy();
    expect(
      () => new vm.Script(match?.[1] ?? "", { filename: "dashboard-inline.js" }),
    ).not.toThrow();
    expect(html).toContain("activeChatAbort");
    expect(html).toContain("sessionSeq");
    expect(html).toContain("handleAuthExpired");

    // 2. DELETE TOCTOU guard: while DELETE is suspended at persistPoolSnapshot (waiting on pool-state lock),
    //    concurrent /v1/chat/completions must NOT route onto the deleting account!
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    const demo = createDemoPool(NOW);
    const seed0 = demo[0];
    if (!seed0) throw new Error("expected demo seed");
    const targetAcc: AccountRecord = {
      ...structuredClone(seed0),
      id: "toctou-target",
      models: ["toctou-only-model"],
      health: "healthy",
    };
    store.savePool([targetAcc]);

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });
    try {
      // Hold the pool-state lock externally for 150ms so DELETE yields inside persistPoolSnapshot
      const { acquireVaultLock } = await import("@headrace/core");
      const heldLock = await acquireVaultLock(store.locksDir, "pool-state", { timeoutMs: 2_000 });
      try {
        const deletePromise = fetch(`${gw.url}/api/pool/accounts/toctou-target`, {
          method: "DELETE",
        });
        // Give DELETE a moment to enter withPoolMutation, mark deletingAccountIds, and wait on lock
        await new Promise((r) => setTimeout(r, 40));

        // Concurrent request targeting toctou-only-model must NOT dispatch onto the deleting account!
        const concurrentChat = await fetch(`${gw.url}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-headrace-require-model": "true",
          },
          body: JSON.stringify({
            model: "toctou-only-model",
            messages: [{ role: "user", content: "Must not route to deleting account" }],
          }),
        });
        expect(concurrentChat.status).toBe(503);

        heldLock.release();
        const delRes = await deletePromise;
        expect(delRes.status).toBe(200);
      } catch (err) {
        heldLock.release();
        throw err;
      }
    } finally {
      await gw.close();
    }
  });

  it("enforces loopback GET / DNS-rebinding/CSRF guards, non-loopback 401, and two-layer adminToken privilege separation", async () => {
    const home = makeTempHome();
    const authToken = "b".repeat(64);
    const adminToken = "c".repeat(64);
    const pool = createDemoPool(NOW);

    // Boot rejects identical authToken & adminToken
    await expect(
      startGateway({
        host: "127.0.0.1",
        port: 0,
        headraceHome: home,
        accounts: pool,
        authToken,
        adminToken: authToken,
        nowMs: () => NOW,
      }),
    ).rejects.toThrow(/distinct/i);

    // 1. Authenticated loopback WITHOUT adminToken -> cli_only pool admin mode
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: structuredClone(pool),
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

      // Loopback GET / STILL enforces Host, Origin, and Sec-Fetch-Site DNS-rebinding/CSRF guards
      expect(await rawHttpStatus(gw.port, "/", { host: `evil.example:${gw.port}` })).toBe(403);
      expect(
        await rawHttpStatus(gw.port, "/", {
          host: `127.0.0.1:${gw.port}`,
          origin: "http://evil.example",
        }),
      ).toBe(403);
      expect(
        await rawHttpStatus(gw.port, "/", {
          host: `127.0.0.1:${gw.port}`,
          "sec-fetch-site": "cross-site",
        }),
      ).toBe(403);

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

      const poolStatus = (await (
        await fetch(`${gw.url}/api/pool/status`, {
          headers: { authorization: `Bearer ${authToken}` },
        })
      ).json()) as { poolAdminMode: string };
      expect(poolStatus.poolAdminMode).toBe("cli_only");

      // Unauthenticated pool POST returns 401
      expect(
        (
          await fetch(`${gw.url}/api/pool/accounts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              id: "unauth-acc",
              provider: "openai",
              adapterKind: "mock",
              models: ["gpt-5-mini"],
            }),
          })
        ).status,
      ).toBe(401);

      // Inference authToken ALONE cannot administer the pool (403 cli_only)
      expect(
        (
          await fetch(`${gw.url}/api/pool/accounts`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({
              id: "infer-priv-esc",
              provider: "openai",
              adapterKind: "mock",
              models: ["gpt-5-mini"],
            }),
          })
        ).status,
      ).toBe(403);
    } finally {
      await gw.close();
    }

    // 2. Authenticated gateway WITH distinct adminToken -> requires X-Headrace-Admin-Token
    const gwAdmin = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: structuredClone(pool),
      authToken,
      adminToken,
      nowMs: () => NOW,
    });
    try {
      const status = (await (
        await fetch(`${gwAdmin.url}/api/pool/status`, {
          headers: { authorization: `Bearer ${authToken}` },
        })
      ).json()) as { poolAdminMode: string };
      expect(status.poolAdminMode).toBe("admin_token");

      // Missing or wrong admin token -> 403
      expect(
        (
          await fetch(`${gwAdmin.url}/api/pool/accounts`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({
              id: "admin-acc-1",
              provider: "openai",
              adapterKind: "mock",
              models: ["gpt-5-mini"],
            }),
          })
        ).status,
      ).toBe(403);

      // Distinct admin token succeeds (201), while still enforcing Layer 1 (openai_compat -> 403)
      expect(
        (
          await fetch(`${gwAdmin.url}/api/pool/accounts`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${authToken}`,
              "x-headrace-admin-token": adminToken,
            },
            body: JSON.stringify({
              id: "admin-acc-1",
              provider: "openai",
              adapterKind: "mock",
              models: ["gpt-5-mini"],
            }),
          })
        ).status,
      ).toBe(201);

      expect(
        (
          await fetch(`${gwAdmin.url}/api/pool/accounts`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${authToken}`,
              "x-headrace-admin-token": adminToken,
            },
            body: JSON.stringify({
              id: "admin-openai-blocked",
              provider: "custom",
              adapterKind: "openai_compat",
              baseUrl: "https://api.example.test/v1",
              models: ["gpt-5-mini"],
            }),
          })
        ).status,
      ).toBe(403);
    } finally {
      await gwAdmin.close();
    }

    // 3. Non-loopback bind enforces 401 even on GET / (no static shell exemption)
    const gwNonLoopback = await startGateway({
      host: "0.0.0.0",
      port: 0,
      headraceHome: home,
      accounts: structuredClone(pool),
      authToken,
      nowMs: () => NOW,
    });
    try {
      expect(
        await rawHttpStatus(gwNonLoopback.port, "/", { host: `127.0.0.1:${gwNonLoopback.port}` }),
      ).toBe(401);
      expect(
        await rawHttpStatus(gwNonLoopback.port, "/", {
          host: `127.0.0.1:${gwNonLoopback.port}`,
          authorization: `Bearer ${authToken}`,
        }),
      ).toBe(200);
    } finally {
      await gwNonLoopback.close();
    }
  });

  it("blocks Hive consolidation TOCTOU during DELETE, rejects stale pre-PATCH updatedQuota, drains mutations on close(), and recovers Dashboard chat button on Lock", async () => {
    // 1. DELETE TOCTOU vs POST /v1/hive/consolidate + close() mutation drain + 503 shutdown gating
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    const demo = createDemoPool(NOW);
    const seed0 = demo[0];
    if (!seed0) throw new Error("expected demo seed");
    const expiringAcc: AccountRecord = {
      ...structuredClone(seed0),
      id: "cons-delete-target",
      billingKind: "subscription",
      health: "healthy",
      models: ["gpt-5.3-codex"],
      quota: {
        capturedAt: new Date(NOW).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 1,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: new Date(NOW + 24 * 3_600_000).toISOString(),
          },
          {
            kind: "burst_5h",
            remainingFraction: 1,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
          },
        ],
      },
    };
    store.savePool([expiringAcc]);

    let completeCalledForTarget = 0;
    const mock = new MockProviderAdapter();
    const origComplete = mock.complete.bind(mock);
    mock.complete = async (acc, req) => {
      if (acc.id === "cons-delete-target") {
        completeCalledForTarget += 1;
      }
      return origComplete(acc, req);
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      adapters: new AdapterRegistry([mock]),
      nowMs: () => NOW,
    });
    const { acquireVaultLock } = await import("@headrace/core");
    try {
      // Seed 2 verified blackboard facts so Phase 2 spillover consolidation would normally run
      for (let i = 1; i <= 2; i += 1) {
        const postRes = await fetch(`${gw.url}/v1/hive/blackboard`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: "cons-race-ws",
            kind: "fact",
            title: `Invariant ${i}`,
            summary: `Verified invariant detail ${i} for consolidation test.`,
            verificationStatus: "verified",
          }),
        });
        expect(postRes.status).toBe(201);
      }

      const heldLock = await acquireVaultLock(store.locksDir, "pool-state", { timeoutMs: 2_000 });
      try {
        const delPromise = fetch(`${gw.url}/api/pool/accounts/cons-delete-target`, {
          method: "DELETE",
        });
        await new Promise((r) => setTimeout(r, 40));

        // Concurrent Hive consolidation MUST NOT see or dispatch onto the deleting account
        const consRes = await fetch(`${gw.url}/v1/hive/consolidate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspaceId: "cons-race-ws", mode: "spillover" }),
        });
        expect(consRes.status).toBe(200);
        const consBody = (await consRes.json()) as { llmConsolidationRan: boolean };
        expect(consBody.llmConsolidationRan).toBe(false);
        expect(completeCalledForTarget).toBe(0);

        heldLock.release();
        expect((await delPromise).status).toBe(200);
        expect(gw.trajectoryTracker.exportHistory()["cons-delete-target"]).toBeUndefined();
      } catch (err) {
        heldLock.release();
        throw err;
      }

      // 2. Stale pre-PATCH updatedQuota returned by an in-flight completion MUST NOT resurrect a cleared window
      const addRes = await fetch(`${gw.url}/api/pool/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "stale-quota-acc",
          provider: "openai",
          adapterKind: "mock",
          billingKind: "subscription",
          models: ["stale-quota-model"],
        }),
      });
      expect(addRes.status).toBe(201);
      expect(
        (
          await fetch(`${gw.url}/api/pool/accounts/stale-quota-acc`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              quotaUpdate: { kind: "weekly", remainingPercent: 80, resetsIn: "2d" },
            }),
          })
        ).status,
      ).toBe(200);

      let markEnteredChat!: () => void;
      const enteredChat = new Promise<void>((resolve) => {
        markEnteredChat = resolve;
      });
      let releaseChat!: () => void;
      const chatGate = new Promise<void>((resolve) => {
        releaseChat = resolve;
      });
      const preClearQuota = structuredClone(
        gw.accounts.find((a) => a.id === "stale-quota-acc")?.quota,
      );
      if (!preClearQuota) throw new Error("expected preClearQuota");
      mock.complete = async (acc, req) => {
        if (acc.id === "stale-quota-acc") {
          markEnteredChat();
          await chatGate;
          const baseRes = await origComplete(acc, req);
          if (baseRes.ok) {
            return { ok: true, response: { ...baseRes.response, updatedQuota: preClearQuota } };
          }
          return baseRes;
        }
        return origComplete(acc, req);
      };

      const inFlightChat = fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-require-model": "true",
        },
        body: JSON.stringify({
          model: "stale-quota-model",
          messages: [{ role: "user", content: "In-flight stale quota test" }],
        }),
      });
      await enteredChat;

      // Clear weekly while completion is mid-flight
      expect(
        (
          await fetch(`${gw.url}/api/pool/accounts/stale-quota-acc`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ clearWindow: "weekly" }),
          })
        ).status,
      ).toBe(200);

      releaseChat();
      expect((await inFlightChat).status).toBe(200);
      await gw.persistAuthStateNow();

      const liveAfterStale = gw.accounts.find((a) => a.id === "stale-quota-acc");
      expect(liveAfterStale?.quota.windows.some((w) => w.kind === "weekly")).toBe(false);
      const authAfterStale = store.loadAuthState();
      expect(
        authAfterStale?.accounts["stale-quota-acc"]?.quota?.windows.some(
          (w) => w.kind === "weekly",
        ),
      ).toBeFalsy();

      // 2b. POST /api/route/explain resolves virtual routing aliases and rejects malformed/requireModel aliases
      const explainVirtualRes = await fetch(`${gw.url}/api/route/explain`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ preferredModel: "headrace/drain_first" }),
      });
      expect(explainVirtualRes.status).toBe(200);
      const explainVirtual = (await explainVirtualRes.json()) as {
        selected?: { accountId: string };
      };
      expect(explainVirtual.selected?.accountId).toBe("stale-quota-acc");

      expect(
        (
          await fetch(`${gw.url}/api/route/explain`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ preferredModel: "headrace/not_a_real_alias" }),
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${gw.url}/api/route/explain`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              preferredModel: "headrace/drain_first",
              requireModel: true,
            }),
          })
        ).status,
      ).toBe(400);

      // 2c. MCP headrace_route_task resolves virtual routing aliases and rejects malformed ones
      const mcpRouteRes = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "headrace_route_task",
            arguments: {
              promptSummary: "Virtual alias route over MCP",
              preferredModel: "headrace/drain_first",
            },
          },
        }),
      });
      expect(mcpRouteRes.status).toBe(200);
      const mcpRouteBody = (await mcpRouteRes.json()) as {
        result?: { structuredContent?: { selected?: { accountId: string } } };
      };
      expect(mcpRouteBody.result?.structuredContent?.selected?.accountId).toBe("stale-quota-acc");

      const mcpBadRouteRes = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "headrace_route_task",
            arguments: {
              promptSummary: "Malformed alias over MCP",
              preferredModel: "headrace/not_a_real_alias",
            },
          },
        }),
      });
      expect(mcpBadRouteRes.status).toBe(200);
      const mcpBadRouteBody = (await mcpBadRouteRes.json()) as { error?: { code: number } };
      expect(mcpBadRouteBody.error?.code).toBe(-32602);

      // 3. gw.close() drains in-flight pool mutation before resolving and gates new mutations with 503
      const closeLock = await acquireVaultLock(store.locksDir, "pool-state", { timeoutMs: 2_000 });
      let closeResolved = false;
      try {
        const pendingAdd = fetch(`${gw.url}/api/pool/accounts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "drain-on-close-acc",
            provider: "openai",
            adapterKind: "mock",
            models: ["gpt-5-mini"],
          }),
        });
        await new Promise((r) => setTimeout(r, 40));
        const closePromise = gw.close().then(() => {
          closeResolved = true;
        });
        await new Promise((r) => setTimeout(r, 40));
        expect(closeResolved).toBe(false);

        const shuttingDownPost = await fetch(`${gw.url}/api/pool/accounts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "rejected-during-close",
            provider: "openai",
            adapterKind: "mock",
            models: ["gpt-5-mini"],
          }),
        }).catch(() => null);
        if (shuttingDownPost) {
          expect(shuttingDownPost.status).toBe(503);
        }

        closeLock.release();
        await Promise.all([pendingAdd.catch(() => null), closePromise]);
        expect(closeResolved).toBe(true);
        expect(store.loadPool().some((a) => a.id === "drain-on-close-acc")).toBe(true);
      } catch (err) {
        closeLock.release();
        throw err;
      }
    } finally {
      await gw.close();
    }

    // 4. Behavioral Dashboard VM test: locking mid-chat aborts fetch, clears sensitive fields,
    //    and resets #chat-send-btn so it is NOT stuck disabled ("Routing...")!
    const html = renderDashboardHtml();
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch?.[1]).toBeTruthy();

    interface MockEl {
      id: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      style: Record<string, string>;
      options: MockEl[];
      children: MockEl[];
      childElementCount: number;
      listeners: Record<string, Array<(ev: unknown) => void>>;
      append: (...nodes: MockEl[]) => void;
      replaceChildren: () => void;
      addEventListener: (ev: string, fn: (e: unknown) => void) => void;
      remove: () => void;
    }
    const elements = new Map<string, MockEl>();
    const makeEl = (id = ""): MockEl => {
      const node: MockEl = {
        id,
        value: "",
        checked: false,
        disabled: false,
        textContent: "",
        style: {},
        options: [],
        children: [],
        get childElementCount() {
          return this.children.length;
        },
        listeners: {},
        append(...nodes: MockEl[]) {
          this.children.push(...nodes);
          this.options.push(...nodes);
        },
        replaceChildren() {
          this.children.length = 0;
          this.options.length = 0;
        },
        addEventListener(ev: string, fn: (e: unknown) => void) {
          this.listeners[ev] ??= [];
          this.listeners[ev].push(fn);
        },
        remove() {},
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl(id);
    for (const id of [
      "auth-banner",
      "auth-banner-msg",
      "auth-unlock-row",
      "auth-token-input",
      "auth-unlock-btn",
      "lock-gateway-btn",
      "pool-admin-bar",
      "pool-admin-msg",
      "admin-token-input",
      "admin-token-set-btn",
      "admin-token-clear-btn",
      "pool-add-box",
      "pool-action-out",
      "kpis",
      "pool-list",
      "host-headroom-strip",
      "savings-trend-strip",
      "runs-strip",
      "compose-output",
      "hive-summary",
      "hive-coord-panel",
      "hive-output",
      "hive-action-out",
      "hive-workspaces-list",
      "hive-workspace",
      "chat-model",
      "chat-class",
      "chat-stream",
      "chat-prompt",
      "chat-send-btn",
      "chat-provenance",
      "chat-output",
      "route-output",
      "connect-target",
      "connect-output",
      "connect-copy-btn",
      "export-csv-link",
      "probe-pool-btn",
      "add-acc-btn",
      "add-acc-provider",
      "add-acc-adapter",
      "route-btn",
      "compose-btn",
      "hive-search-btn",
      "hive-post-btn",
      "hive-consolidate-btn",
      "hive-handoff-btn",
    ]) {
      getEl(id);
    }
    getEl("chat-model").value = "auto";
    getEl("chat-stream").checked = false;
    getEl("connect-target").value = "env";
    getEl("add-acc-provider").value = "openai";
    getEl("add-acc-adapter").value = "mock";
    getEl("add-acc-billing").value = "subscription";

    let capturedChatSignal: AbortSignal | undefined;
    const probeResolvers: Array<() => void> = [];
    const addResolvers: Array<() => void> = [];
    const mockFetch = async (url: string, init?: { signal?: AbortSignal; method?: string }) => {
      if (url === "/v1/chat/completions") {
        capturedChatSignal = init?.signal;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        });
      }
      if (url === "/api/auth/probe") {
        return new Promise((resolve) => {
          probeResolvers.push(() =>
            resolve({
              ok: false,
              status: 503,
              headers: new Headers(),
              json: async () => ({ error: "temporary probe failure" }),
            }),
          );
        });
      }
      if (url === "/api/pool/accounts" && init?.method === "POST") {
        return new Promise((resolve) => {
          addResolvers.push(() =>
            resolve({
              ok: false,
              status: 409,
              headers: new Headers(),
              json: async () => ({ error: "duplicate id" }),
            }),
          );
        });
      }
      return {
        ok: false,
        status: 401,
        headers: new Headers(),
        json: async () => ({ error: "Unauthorized" }),
      };
    };

    const ctx = vm.createContext({
      document: {
        getElementById: getEl,
        createElement: () => makeEl(),
        body: makeEl("body"),
      },
      window: { location: { origin: "http://127.0.0.1:7842" } },
      navigator: {},
      fetch: mockFetch,
      AbortController,
      TextDecoder,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      console,
    });
    vm.runInContext(scriptMatch?.[1] ?? "", ctx);
    await new Promise((r) => setTimeout(r, 20));

    // Populate user-typed drafts after initial load, then trigger sendPlaygroundChat while fetch stays pending
    getEl("chat-prompt").value = "Live prompt in flight";
    getEl("admin-token-input").value = "unsubmitted-admin-secret";
    getEl("hive-action-out").textContent = "Sensitive handoff prompt";
    getEl("hive-action-out").style.display = "block";

    getEl("chat-send-btn").listeners.click?.[0]?.({});
    expect(getEl("chat-send-btn").disabled).toBe(true);
    expect(getEl("chat-send-btn").textContent).toBe("Routing...");
    expect(capturedChatSignal?.aborted).toBe(false);

    // Click Lock Session mid-chat
    getEl("lock-gateway-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));

    expect(capturedChatSignal?.aborted).toBe(true);
    expect(getEl("chat-send-btn").disabled).toBe(false);
    expect(getEl("chat-send-btn").textContent).toBe("Send Routed Prompt");
    expect(getEl("chat-prompt").value).toBe("");
    expect(getEl("admin-token-input").value).toBe("");
    expect(getEl("hive-action-out").textContent).toBe("");
    expect(getEl("hive-action-out").style.display).toBe("none");

    // 5. Stale Session 1 probe/add completion MUST NOT prematurely unlock Session 2's active buttons
    getEl("probe-pool-btn").listeners.click?.[0]?.({});
    expect(getEl("probe-pool-btn").disabled).toBe(true);
    expect(getEl("probe-pool-btn").textContent).toBe("Probing...");
    // Lock increments sessionSeq and resets button
    getEl("lock-gateway-btn").listeners.click?.[0]?.({});
    expect(getEl("probe-pool-btn").disabled).toBe(false);
    // Start Session 2 probe
    getEl("probe-pool-btn").listeners.click?.[0]?.({});
    expect(getEl("probe-pool-btn").disabled).toBe(true);
    expect(getEl("probe-pool-btn").textContent).toBe("Probing...");
    expect(probeResolvers.length).toBe(2);
    // Resolve stale Session 1 probe: Session 2 button must STAY disabled
    probeResolvers[0]?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(getEl("probe-pool-btn").disabled).toBe(true);
    expect(getEl("probe-pool-btn").textContent).toBe("Probing...");
    // Resolve Session 2 probe: button now resets cleanly
    probeResolvers[1]?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(getEl("probe-pool-btn").disabled).toBe(false);
    expect(getEl("probe-pool-btn").textContent).toBe("Probe Auth & Quota");

    // Repeat for addPoolAccount (#add-acc-btn)
    getEl("add-acc-id").value = "vm-add-1";
    getEl("add-acc-models").value = "gpt-5-mini";
    getEl("add-acc-btn").listeners.click?.[0]?.({});
    expect(getEl("add-acc-btn").disabled).toBe(true);
    getEl("lock-gateway-btn").listeners.click?.[0]?.({});
    expect(getEl("add-acc-btn").disabled).toBe(false);
    getEl("add-acc-id").value = "vm-add-2";
    getEl("add-acc-models").value = "gpt-5-mini";
    getEl("add-acc-btn").listeners.click?.[0]?.({});
    expect(getEl("add-acc-btn").disabled).toBe(true);
    expect(addResolvers.length).toBe(2);
    addResolvers[0]?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(getEl("add-acc-btn").disabled).toBe(true);
    addResolvers[1]?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(getEl("add-acc-btn").disabled).toBe(false);
  });
});
