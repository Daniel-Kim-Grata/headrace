import { type AccountRecord, createDemoPool, redactPotentialSecrets } from "@headrace/core";
import { describe, expect, it, vi } from "vitest";
import {
  AdapterRegistry,
  OpenAICompatibleAdapter,
  parseCliQuotaPayload,
  parseHttpRateLimitHeaders,
  validateUpstreamBaseUrl,
} from "../src/index.js";

const NOW = Date.parse("2026-12-06T20:00:00.000Z");

describe("Provider adapters & zero-burn quota parsers", () => {
  it("parses OpenAI and Anthropic HTTP rate-limit headers cleanly", () => {
    const parsed = parseHttpRateLimitHeaders(
      {
        "x-ratelimit-limit-tokens": "100000",
        "x-ratelimit-remaining-tokens": "40000",
        "x-ratelimit-reset-tokens": "2m30s",
        "retry-after": "45",
      },
      NOW,
    );

    expect(parsed.retryAfterMs).toBe(45_000);
    expect(parsed.snapshot?.windows[0]?.remainingFraction).toBeCloseTo(0.4);
    expect(parsed.snapshot?.windows[0]?.resetsAt).toBe(new Date(NOW + 150_000).toISOString());
  });

  it("parses Codex and Claude CLI zero-burn quota payloads", () => {
    const codex = parseCliQuotaPayload(
      "openai",
      {
        rateLimits: {
          primary: {
            usedPercent: 20,
            windowDurationMins: 300,
            resetsAt: Math.floor((NOW + 7_200_000) / 1000),
          },
          secondary: {
            usedPercent: 0,
            windowDurationMins: 10080,
            resetsAt: Math.floor((NOW + 3 * 86_400_000) / 1000),
          },
        },
      },
      NOW,
    );
    expect(codex.windows).toHaveLength(2);
    expect(codex.windows[0]?.kind).toBe("burst_5h");
    expect(codex.windows[0]?.remainingFraction).toBe(0.8);
    expect(codex.windows[1]?.kind).toBe("weekly");
    expect(codex.windows[1]?.remainingFraction).toBe(1);

    const claude = parseCliQuotaPayload(
      "anthropic",
      {
        five_hour: { utilization: 0.35, resets_at: new Date(NOW + 10_000_000).toISOString() },
        seven_day: { utilization: 0.62, resets_at: new Date(NOW + 5 * 86_400_000).toISOString() },
      },
      NOW,
    );
    expect(claude.windows).toHaveLength(2);
    expect(claude.windows[0]?.remainingFraction).toBe(0.65);
    expect(claude.windows[1]?.remainingFraction).toBe(0.38);
  });

  it("executes OpenAI-compatible HTTP calls and captures rate-limit snapshots", async () => {
    const base = createDemoPool(NOW).find((a) => a.id === "enterprise-zdr-1");
    if (!base) throw new Error("Missing enterprise-zdr-1 demo account");
    const account = {
      ...base,
      baseUrl: "https://openrouter.ai/api/v1",
      apiKeyEnvVar: "OPENROUTER_API_KEY",
    };
    process.env.OPENROUTER_API_KEY = "test-placeholder-key";

    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl_test1",
          model: "gpt-5.3-codex",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-limit-requests": "100",
            "x-ratelimit-remaining-requests": "88",
            "x-ratelimit-reset-requests": "60s",
          },
        },
      );

    try {
      const adapter = new OpenAICompatibleAdapter({ fetchImpl: fakeFetch });
      expect(adapter.supports(account)).toBe(true);
      const result = await adapter.complete(account, {
        model: "gpt-5.3-codex",
        messages: [{ role: "user", content: "hello" }],
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.response.content).toBe("ok");
        expect(result.response.updatedQuota?.windows[0]?.remainingFraction).toBe(0.88);
      }
    } finally {
      Reflect.deleteProperty(process.env, "OPENROUTER_API_KEY");
    }
  });

  it("handles Unix epoch resets, empty headers, tighter RPM limits, and retry-after precedence safely", () => {
    const unixSec = Math.floor((NOW + 120_000) / 1000);
    const parsedEpoch = parseHttpRateLimitHeaders(
      {
        "x-ratelimit-limit-tokens": "100000",
        "x-ratelimit-remaining-tokens": "80000",
        "x-ratelimit-reset-tokens": String(unixSec),
        "x-ratelimit-limit-requests": "60",
        "x-ratelimit-remaining-requests": "0",
        "x-ratelimit-reset-requests": "2s",
        "retry-after": "120",
      },
      NOW,
    );
    // Tighter exhausted RPM window (0/60) wins over 80% TPM, and retry-after (120s) wins over 2s
    expect(parsedEpoch.snapshot?.windows[0]?.remainingFraction).toBe(0);
    expect(parsedEpoch.resetsAt).toBe(new Date(NOW + 120_000).toISOString());

    // Empty header values must not coerce to 0 exhaustion
    const emptyHeader = parseHttpRateLimitHeaders(
      {
        "x-ratelimit-limit-tokens": "1000",
        "x-ratelimit-remaining-tokens": "   ",
      },
      NOW,
    );
    expect(emptyHeader.snapshot).toBeUndefined();
  });

  it("rejects cleartext non-loopback HTTP baseUrls and embedded credentials", () => {
    expect(() => validateUpstreamBaseUrl("http://api.example.com/v1")).toThrow(/insecure/i);
    expect(() => validateUpstreamBaseUrl("https://user:pass@api.example.com/v1")).toThrow(
      /credentials/i,
    );
    expect(validateUpstreamBaseUrl("http://127.0.0.1:11434/v1").hostname).toBe("127.0.0.1");
    expect(validateUpstreamBaseUrl("https://openrouter.ai/api/v1").protocol).toBe("https:");
  });

  it("removes keys that a provider or CLI prints in an error", async () => {
    const key = `sk-or-v1-${"a1b2".repeat(12)}`;
    const account = createDemoPool(NOW)[0];
    if (!account) throw new Error("Missing demo account");
    const failure = async () => ({
      ok: false as const,
      error: {
        accountId: account.id,
        provider: account.provider,
        httpStatus: 400,
        message: `backend rejected key ${key}`,
      },
    });
    const registry = new AdapterRegistry([
      {
        name: "leaky",
        supports: () => true,
        complete: failure,
        completeStream: failure,
        probeQuota: async () => ({ ok: false, error: `bad key ${key}` }),
      },
    ]);
    const request = { model: "m", messages: [{ role: "user" as const, content: "hi" }] };
    const results = JSON.stringify([
      await registry.complete(account, request),
      await registry.completeStream(account, request, { onDelta: () => {} }),
      await registry.probeQuota(account),
    ]);
    expect(results).not.toContain(key);
    expect(results.match(/\[REDACTED\]/g)).toHaveLength(3);
  });

  it("removes a key before it shortens a long error", async () => {
    const key = `sk-or-v1-${"a1b2".repeat(12)}`;
    const account = createDemoPool(NOW)[4];
    if (!account) throw new Error("Missing demo account");
    const res = await new OpenAICompatibleAdapter({
      fetchImpl: async () => new Response(`${"x".repeat(388)} ${key}`, { status: 500 }),
    }).complete(
      { ...account, billingKind: "local_free", baseUrl: "http://127.0.0.1:1/v1" },
      { model: "m", messages: [{ role: "user", content: "hi" }] },
    );
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain("sk-or");
  });

  it.each([
    ["https://api.openai.com/v1", ["system", "user", "system", "user"]],
    ["http://127.0.0.1:1/v1", ["system", "user"]],
  ])(
    "reshapes a loosely ordered conversation only for other servers: %s",
    async (baseUrl, roles) => {
      const account = createDemoPool(NOW)[4];
      if (!account) throw new Error("Missing demo account");
      vi.stubEnv("TEST_PROVIDER_ORDER_KEY", "sk-test-0123456789abcdef");
      let sent: { messages: { role: string }[] } | undefined;
      await new OpenAICompatibleAdapter({
        fetchImpl: async (_url, init) => {
          sent = JSON.parse(String(init?.body));
          return new Response("{}", { status: 500 });
        },
      }).complete(
        { ...account, apiKeyEnvVar: "TEST_PROVIDER_ORDER_KEY", baseUrl },
        {
          model: "m",
          looseOrder: true,
          messages: (["system", "user", "system", "user"] as const).map((role, i) => ({
            role,
            content: `${i}`,
          })),
        },
      );
      vi.unstubAllEnvs();
      expect(sent?.messages.map((m) => m.role)).toEqual(roles);
    },
  );

  it("recognizes a key after an escaped newline or a color code", () => {
    const key = `sk-proj-${"a1b2".repeat(6)}`;
    expect(redactPotentialSecrets(JSON.stringify({ detail: `Incorrect key:\n${key}` }))).toBe(
      '{"detail":"Incorrect key:\\n[REDACTED]"}',
    );
    expect(redactPotentialSecrets(`\x1b[31m${key}`)).toBe("\x1b[31m[REDACTED]");
    expect(redactPotentialSecrets(`Bearer gsk_${"a1b2".repeat(8)}-tail`)).toBe("[REDACTED]");
    for (const text of ["a risk-assessment-of-the-whole-plan", "[msk-cluster-prod-us-east-1](url)"])
      expect(redactPotentialSecrets(text)).toBe(text);
  });

  it.each([
    "a1b2c3d4-e5f6-7890-abcd-ef0123456789:9f8e7d6c5b4a39281706",
    "sk-1234567890abcdefghij.9f8e7d6c5b4a39281706",
  ])("removes the whole key when only part of it has a known format: %s", async (key) => {
    const account = createDemoPool(NOW)[4];
    if (!account) throw new Error("Missing demo account");
    vi.stubEnv("TEST_PROVIDER_SCRUB_KEY", key);
    const adapter = new OpenAICompatibleAdapter({
      fetchImpl: async () => new Response(`Invalid header Bearer ${key}`, { status: 401 }),
    });
    const target: AccountRecord = {
      ...account,
      apiKeyEnvVar: "TEST_PROVIDER_SCRUB_KEY",
      baseUrl: "http://127.0.0.1:1/v1",
    };
    const request = { model: "m", messages: [{ role: "user" as const, content: "hi" }] };
    const results = JSON.stringify([
      await adapter.complete(target, request),
      await adapter.completeStream(target, request, { onDelta: () => {} }),
    ]);
    vi.unstubAllEnvs();
    expect(results.match(/Invalid header/g)).toHaveLength(2);
    expect(results).not.toContain("9f8e7d6c");
  });

  it("never falls through to MockProviderAdapter when an HTTP account is missing its API key", async () => {
    const baseAcc = createDemoPool(NOW)[4];
    if (!baseAcc) throw new Error("Missing demo account");
    const httpAccount = {
      ...baseAcc,
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnvVar: "TEST_PROVIDER_UNSET_API_KEY",
    };
    Reflect.deleteProperty(process.env, "TEST_PROVIDER_UNSET_API_KEY");

    const registry = new AdapterRegistry();
    const res = await registry.complete(httpAccount, {
      model: "gpt-5.3-codex",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.httpStatus).toBe(401);
    }
  });

  it("reports supportsResponseFormat only for adapters that forward responseFormat upstream", () => {
    const base = createDemoPool(NOW)[4];
    if (!base) throw new Error("Missing demo account");
    const registry = new AdapterRegistry();
    const openAiAcc: AccountRecord = {
      ...base,
      id: "oai-fmt",
      adapterKind: "openai_compat",
      baseUrl: "https://api.openai.com/v1",
    };
    const ollamaAcc: AccountRecord = {
      ...base,
      id: "ollama-fmt",
      adapterKind: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
    };
    const anthAcc: AccountRecord = {
      ...base,
      id: "anth-fmt",
      provider: "anthropic",
      adapterKind: "anthropic_compat",
      baseUrl: "https://api.anthropic.com",
    };
    const cliAcc: AccountRecord = {
      ...base,
      id: "cli-fmt",
      adapterKind: "codex_cli",
      baseUrl: undefined,
    };

    for (const fmt of [
      { type: "json_object" as const },
      { type: "json_schema" as const, json_schema: { name: "plan", schema: { type: "object" } } },
    ]) {
      expect(registry.supportsResponseFormat(openAiAcc, fmt)).toBe(true);
      expect(registry.supportsResponseFormat(ollamaAcc, fmt)).toBe(true);
      expect(registry.supportsResponseFormat(anthAcc, fmt)).toBe(false);
      expect(registry.supportsResponseFormat(cliAcc, fmt)).toBe(false);
    }
  });
});
