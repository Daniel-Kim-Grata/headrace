import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool, saveVaultSecret } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { MockProviderAdapter, OpenAICompatibleAdapter } from "../src/index.js";

const tempHomes: string[] = [];

function makeTempHome(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempHomes.push(dir);
  return dir;
}

afterEach(() => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.7.0 OpenAICompatibleAdapter encrypted vault secret resolution", () => {
  it("decrypts apiKeySecretRef for both complete() and completeStream() and fails closed on missing or tampered secrets", async () => {
    const home = makeTempHome("headrace-v07-adapter-");
    await saveVaultSecret("my-openai-key", "sk-vault-decrypted-999", { headraceHome: home });

    const baseAcc = createDemoPool()[0];
    if (!baseAcc) throw new Error("Missing demo account");
    const account: AccountRecord = {
      ...baseAcc,
      id: "vault-http-1",
      adapterKind: "openai_compat",
      billingKind: "api_payg",
      baseUrl: "https://api.example.test/v1",
      apiKeyEnvVar: undefined,
      apiKeySecretRef: "my-openai-key",
      models: ["gpt-5.3-codex"],
    };

    const seenAuthHeaders: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get("authorization") ?? "");
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
      if (reqBody.stream) {
        const sse = [
          'data: {"id":"cmpl_s1","model":"gpt-5.3-codex","choices":[{"delta":{"content":"stream-ok"}}]}',
          'data: {"id":"cmpl_s1","model":"gpt-5.3-codex","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}',
          "data: [DONE]",
          "",
        ].join("\n\n");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "cmpl_1",
          model: "gpt-5.3-codex",
          choices: [{ message: { content: "sync-ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const adapter = new OpenAICompatibleAdapter({ headraceHome: home, fetchImpl: mockFetch });

    const syncRes = await adapter.complete(account, {
      model: "gpt-5.3-codex",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(syncRes.ok).toBe(true);

    const deltas: string[] = [];
    const streamRes = await adapter.completeStream(
      account,
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi stream" }] },
      { onDelta: (d) => deltas.push(d) },
    );
    expect(streamRes.ok).toBe(true);
    expect(deltas.join("")).toBe("stream-ok");
    expect(seenAuthHeaders).toEqual([
      "Bearer sk-vault-decrypted-999",
      "Bearer sk-vault-decrypted-999",
    ]);

    // Missing vault secret fails closed with localCode: account_misconfigured
    const missingRes = await adapter.complete(
      { ...account, apiKeySecretRef: "nonexistent-ref" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
    );
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.error.localCode).toBe("account_misconfigured");
      expect(missingRes.error.message).toMatch(/nonexistent-ref/);
      expect(missingRes.error.message).not.toContain("sk-vault-decrypted-999");
    }

    // Tampered encrypted secret fails closed with localCode: account_misconfigured
    const secretFile = path.join(home, "vault", "secrets", "my-openai-key.enc.json");
    const envObj = JSON.parse(fs.readFileSync(secretFile, "utf8")) as { tagBase64: string };
    envObj.tagBase64 = Buffer.alloc(16, 0xaa).toString("base64");
    fs.writeFileSync(secretFile, JSON.stringify(envObj), { mode: 0o600 });

    const tamperedRes = await adapter.complete(account, {
      model: "gpt-5.3-codex",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) {
      expect(tamperedRes.error.localCode).toBe("account_misconfigured");
      expect(tamperedRes.error.message).toMatch(/Failed to decrypt vault secret/);
      // Must never leak host filesystem paths into account.lastHealthMessage
      expect(tamperedRes.error.message).not.toContain(home);
    }

    // Multiline / control-char vault secret fails closed before fetch without leaking secret value
    const multilineSecret = "sk-multiline-secret-do-not-leak\n# accidental note";
    await saveVaultSecret("multiline-key", multilineSecret, { headraceHome: home });
    const badHeaderRes = await adapter.complete(
      { ...account, apiKeySecretRef: "multiline-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
    );
    expect(badHeaderRes.ok).toBe(false);
    if (!badHeaderRes.ok) {
      expect(badHeaderRes.error.localCode).toBe("account_misconfigured");
      expect(badHeaderRes.error.message).not.toContain("sk-multiline-secret-do-not-leak");
    }
    const badStreamRes = await adapter.completeStream(
      { ...account, apiKeySecretRef: "multiline-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
      { onDelta: () => {} },
    );
    expect(badStreamRes.ok).toBe(false);
    if (!badStreamRes.ok) {
      expect(badStreamRes.error.localCode).toBe("account_misconfigured");
      expect(badStreamRes.error.message).not.toContain("sk-multiline-secret-do-not-leak");
    }

    // Defense-in-depth: unexpected fetch error echoing apiKey is scrubbed to [REDACTED]
    await saveVaultSecret("scrub-key", "sk-scrub-me-777", { headraceHome: home });
    const leakyAdapter = new OpenAICompatibleAdapter({
      headraceHome: home,
      fetchImpl: async () => {
        throw new Error("Simulated undici failure involving Bearer sk-scrub-me-777");
      },
    });
    const scrubbedSync = await leakyAdapter.complete(
      { ...account, apiKeySecretRef: "scrub-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
    );
    expect(scrubbedSync.ok).toBe(false);
    if (!scrubbedSync.ok) {
      expect(scrubbedSync.error.message).not.toContain("sk-scrub-me-777");
      expect(scrubbedSync.error.message).toContain("[REDACTED]");
    }

    // Upstream HTTP 401 JSON body echoing the Bearer secret is scrubbed on both complete() & completeStream()
    const echo401Adapter = new OpenAICompatibleAdapter({
      headraceHome: home,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "invalid_key_sk-scrub-me-777",
              message: "Invalid Authorization Bearer sk-scrub-me-777",
            },
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
    });
    const echoSync = await echo401Adapter.complete(
      { ...account, apiKeySecretRef: "scrub-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
    );
    expect(echoSync.ok).toBe(false);
    if (!echoSync.ok) {
      expect(echoSync.error.message).not.toContain("sk-scrub-me-777");
      expect(echoSync.error.code).not.toContain("sk-scrub-me-777");
      expect(echoSync.error.message).toContain("[REDACTED]");
    }
    const echoStream = await echo401Adapter.completeStream(
      { ...account, apiKeySecretRef: "scrub-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
      { onDelta: () => {} },
    );
    expect(echoStream.ok).toBe(false);
    if (!echoStream.ok) {
      expect(echoStream.error.message).not.toContain("sk-scrub-me-777");
      expect(echoStream.error.code).not.toContain("sk-scrub-me-777");
    }

    // Upstream SSE error event echoing the Bearer secret is also scrubbed
    const echoSseAdapter = new OpenAICompatibleAdapter({
      headraceHome: home,
      fetchImpl: async () =>
        new Response(
          'data: {"error":{"code":"bad_sk-scrub-me-777","message":"Rejected sk-scrub-me-777"}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    const sseErr = await echoSseAdapter.completeStream(
      { ...account, apiKeySecretRef: "scrub-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
      { onDelta: () => {} },
    );
    expect(sseErr.ok).toBe(false);
    if (!sseErr.ok) {
      expect(sseErr.error.message).not.toContain("sk-scrub-me-777");
      expect(sseErr.error.code).not.toContain("sk-scrub-me-777");
      expect(sseErr.error.message).toContain("[REDACTED]");
    }

    // Secret straddling character offset 400 is scrubbed BEFORE truncation on sync 401, stream 401, and SSE error
    const padded400 = `${"x".repeat(390)}sk-scrub-me-777 trailing`;
    const straddleHttpAdapter = new OpenAICompatibleAdapter({
      headraceHome: home,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: padded400 } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });
    const straddleSync = await straddleHttpAdapter.complete(
      { ...account, apiKeySecretRef: "scrub-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
    );
    expect(straddleSync.ok).toBe(false);
    if (!straddleSync.ok) {
      expect(straddleSync.error.message).not.toContain("sk-scrub");
      expect(straddleSync.error.message).toContain("[REDACTED]");
    }
    const straddleStream = await straddleHttpAdapter.completeStream(
      { ...account, apiKeySecretRef: "scrub-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
      { onDelta: () => {} },
    );
    expect(straddleStream.ok).toBe(false);
    if (!straddleStream.ok) {
      expect(straddleStream.error.message).not.toContain("sk-scrub");
      expect(straddleStream.error.message).toContain("[REDACTED]");
    }
    const straddleSseAdapter = new OpenAICompatibleAdapter({
      headraceHome: home,
      fetchImpl: async () =>
        new Response(`data: ${JSON.stringify({ error: { message: padded400 } })}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const straddleSse = await straddleSseAdapter.completeStream(
      { ...account, apiKeySecretRef: "scrub-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
      { onDelta: () => {} },
    );
    expect(straddleSse.ok).toBe(false);
    if (!straddleSse.ok) {
      expect(straddleSse.error.message).not.toContain("sk-scrub");
      expect(straddleSse.error.message).toContain("[REDACTED]");
    }

    // Raw non-JSON HTTP 401 and raw non-JSON SSE `event: error` also scrub pre-truncation,
    // and oversized upstream error.code is length-capped at 128 chars after scrubbing.
    const rawStraddle = `RAW_ERR ${"x".repeat(382)}sk-scrub-me-777 trailing`;
    const rawNonJson401Adapter = new OpenAICompatibleAdapter({
      headraceHome: home,
      fetchImpl: async () =>
        new Response(rawStraddle, {
          status: 401,
          headers: { "content-type": "text/plain" },
        }),
    });
    const raw401Res = await rawNonJson401Adapter.complete(
      { ...account, apiKeySecretRef: "scrub-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
    );
    expect(raw401Res.ok).toBe(false);
    if (!raw401Res.ok) {
      expect(raw401Res.error.message).not.toContain("sk-scrub");
      expect(raw401Res.error.message).toContain("[REDACTED]");
    }

    const rawNonJsonSseAdapter = new OpenAICompatibleAdapter({
      headraceHome: home,
      fetchImpl: async () =>
        new Response(`event: error\ndata: ${rawStraddle}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const rawSseRes = await rawNonJsonSseAdapter.completeStream(
      { ...account, apiKeySecretRef: "scrub-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
      { onDelta: () => {} },
    );
    expect(rawSseRes.ok).toBe(false);
    if (!rawSseRes.ok) {
      expect(rawSseRes.error.message).not.toContain("sk-scrub");
      expect(rawSseRes.error.message).toContain("[REDACTED]");
    }

    const longCodeAdapter = new OpenAICompatibleAdapter({
      headraceHome: home,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: `code_${"z".repeat(300)}_sk-scrub-me-777`,
              message: "err",
            },
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
    });
    const longCodeRes = await longCodeAdapter.complete(
      { ...account, apiKeySecretRef: "scrub-key" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
    );
    expect(longCodeRes.ok).toBe(false);
    if (!longCodeRes.ok) {
      expect(longCodeRes.error.code).toBeDefined();
      expect((longCodeRes.error.code ?? "").length).toBeLessThanOrEqual(128);
      expect(longCodeRes.error.code).not.toContain("sk-scrub");
    }

    // buildVaultLoginPlan accurately identifies encrypted vault secret accounts
    const { buildVaultLoginPlan } = await import("../src/vaultAuth.js");
    expect(() => buildVaultLoginPlan({ ...account, apiKeySecretRef: "scrub-key" })).toThrow(
      /encrypted vault secret 'scrub-key'/,
    );

    // Defense-in-depth: sensitive host env vars (HEADRACE_VAULT_KEY, AWS_SECRET_ACCESS_KEY, GITHUB_TOKEN)
    // are rejected before fetch as localCode: account_misconfigured
    let sensitiveFetchCalled = false;
    const sensitiveGuardAdapter = new OpenAICompatibleAdapter({
      headraceHome: home,
      fetchImpl: async () => {
        sensitiveFetchCalled = true;
        return new Response("{}", { status: 200 });
      },
    });
    const sensitiveRes = await sensitiveGuardAdapter.complete(
      {
        ...account,
        apiKeySecretRef: undefined,
        apiKeyEnvVar: "HEADRACE_VAULT_KEY",
      },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
    );
    expect(sensitiveRes.ok).toBe(false);
    expect(sensitiveFetchCalled).toBe(false);
    if (!sensitiveRes.ok) {
      expect(sensitiveRes.error.localCode).toBe("account_misconfigured");
    }

    // MockProviderAdapter.supports() fails closed when adapterKind is non-mock or any real endpoint/cred is set
    const mockAdapter = new MockProviderAdapter();
    expect(
      mockAdapter.supports({
        ...baseAcc,
        adapterKind: "mock",
        baseUrl: undefined,
        apiKeyEnvVar: undefined,
        apiKeySecretRef: undefined,
      }),
    ).toBe(true);
    expect(
      mockAdapter.supports({
        ...baseAcc,
        adapterKind: "openai_compat",
        baseUrl: undefined,
        apiKeyEnvVar: undefined,
        apiKeySecretRef: undefined,
        quota: { capturedAt: new Date().toISOString(), source: "mock", windows: [] },
      }),
    ).toBe(false);
    expect(
      mockAdapter.supports({
        ...baseAcc,
        adapterKind: "codex_cli",
        baseUrl: undefined,
        quota: { capturedAt: new Date().toISOString(), source: "mock", windows: [] },
      }),
    ).toBe(false);
    expect(
      mockAdapter.supports({
        ...baseAcc,
        adapterKind: "mock",
        apiKeyEnvVar: "OPENAI_API_KEY",
      }),
    ).toBe(false);
    expect(
      mockAdapter.supports({
        ...baseAcc,
        adapterKind: "mock",
        apiKeySecretRef: "my-openai-key",
      }),
    ).toBe(false);
  });
});
