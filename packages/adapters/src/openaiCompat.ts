import { randomUUID } from "node:crypto";
import type { AccountRecord } from "@headrace/core";
import { parseHttpRateLimitHeaders } from "./parsers.js";
import type { AdapterExecutionResult, CompletionRequest, ProviderAdapter } from "./types.js";

export interface OpenAICompatOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Adapter for OpenAI-compatible HTTP endpoints (OpenRouter, direct OpenAI API,
 * local Ollama/vLLM/MLX servers, or Anthropic-compatible gateways).
 * Reads API keys strictly from host process.env via `account.apiKeyEnvVar`
 * so raw keys are never stored inline in pool.json.
 */
export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly name = "openai-compat";
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  supports(account: AccountRecord): boolean {
    if (!account.baseUrl) return false;
    if (account.billingKind === "local_free") return true;
    if (account.apiKeyEnvVar && process.env[account.apiKeyEnvVar]) return true;
    return false;
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
    externalSignal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    if (!account.baseUrl) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          message: "Missing baseUrl for OpenAI-compatible account.",
        },
      };
    }

    const apiKey = account.apiKeyEnvVar ? process.env[account.apiKeyEnvVar] : undefined;
    if (account.billingKind !== "local_free" && !apiKey) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 401,
          message: `Missing environment variable '${account.apiKeyEnvVar ?? "API_KEY"}'.`,
        },
      };
    }

    const base = account.baseUrl.replace(/\/+$/, "");
    const url = `${base}/chat/completions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }

      const res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: request.model,
          messages: request.messages,
          temperature: request.temperature,
          max_tokens: request.maxTokens,
        }),
        signal: controller.signal,
      });

      const rateMeta = parseHttpRateLimitHeaders(res.headers);

      if (!res.ok) {
        const errorBody = await res.text().catch(() => "");
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: res.status,
            modelId: request.model,
            retryAfterMs: rateMeta.retryAfterMs,
            resetsAt: rateMeta.resetsAt,
            message: errorBody.slice(0, 400) || `Upstream returned HTTP ${res.status}`,
          },
        };
      }

      const data = (await res.json()) as {
        id?: string;
        model?: string;
        choices?: Array<{
          message?: { content?: string };
          finish_reason?: string;
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      const content = data.choices?.[0]?.message?.content ?? "";
      const promptTokens = data.usage?.prompt_tokens ?? 0;
      const completionTokens = data.usage?.completion_tokens ?? 0;

      return {
        ok: true,
        response: {
          id: data.id ?? `chatcmpl_${randomUUID().slice(0, 12)}`,
          model: data.model ?? request.model,
          content,
          finishReason: data.choices?.[0]?.finish_reason === "length" ? "length" : "stop",
          usage: {
            promptTokens,
            completionTokens,
            totalTokens: data.usage?.total_tokens ?? promptTokens + completionTokens,
          },
          updatedQuota: rateMeta.snapshot,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          modelId: request.model,
          message: `Network error contacting ${url}: ${message}`,
        },
      };
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
