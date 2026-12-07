import { createDemoPool } from "@headrace/core";
import { describe, expect, it } from "vitest";
import {
  OpenAICompatibleAdapter,
  parseCliQuotaPayload,
  parseHttpRateLimitHeaders,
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
    const account = createDemoPool(NOW).find((a) => a.id === "openrouter-payg");
    if (!account) throw new Error("Missing openrouter-payg demo account");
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
});
