import { randomUUID } from "node:crypto";
import type { AccountRecord } from "@headrace/core";
import { parseHttpRateLimitHeaders } from "./parsers.js";
import type { AdapterExecutionResult, CompletionRequest, ProviderAdapter } from "./types.js";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_ERROR_BODY_BYTES = 16 * 1024; // 16 KiB

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface OpenAICompatOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function validateUpstreamBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid baseUrl format.");
  }

  if (parsed.username || parsed.password) {
    throw new Error("Upstream baseUrl must not embed credentials.");
  }

  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp =
    parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());

  if (!isHttps && !isLoopbackHttp) {
    throw new Error(
      `Refusing insecure upstream protocol '${parsed.protocol}' for non-loopback host '${parsed.hostname}'.`,
    );
  }

  return parsed;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Upstream response exceeded ${maxBytes} byte limit.`);
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`Upstream response exceeded ${maxBytes} byte limit.`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(
    chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
  ).toString("utf8");
}

function extractUpstreamErrorDetails(rawBody: string): { code?: string; message: string } {
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { code?: unknown; type?: unknown; message?: unknown };
      code?: unknown;
      type?: unknown;
      message?: unknown;
    };
    const errObj = parsed.error ?? parsed;
    const code =
      typeof errObj.code === "string"
        ? errObj.code
        : typeof errObj.type === "string"
          ? errObj.type
          : undefined;
    const message =
      typeof errObj.message === "string" ? errObj.message.slice(0, 400) : rawBody.slice(0, 400);
    return { code, message };
  } catch {
    return { message: rawBody.slice(0, 400) };
  }
}

/**
 * Adapter for OpenAI-compatible HTTP endpoints (OpenRouter, direct OpenAI API,
 * local Ollama/vLLM/MLX servers, or Anthropic-compatible gateways).
 * Enforces HTTPS (allowing HTTP strictly for loopback), disables redirects,
 * bounds upstream response reads, and never stores raw keys inline.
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
    // Match HTTP-configured accounts unless explicitly pinned to a CLI or mock adapter.
    if (account.adapterKind && account.adapterKind !== "openai_compat") {
      return false;
    }
    return Boolean(account.baseUrl);
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
    externalSignal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    if (externalSignal?.aborted) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          modelId: request.model,
          aborted: true,
          message: "Request aborted by caller before dispatch.",
        },
      };
    }

    if (!account.baseUrl) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 401,
          code: "account_misconfigured",
          message: "Missing baseUrl for OpenAI-compatible account.",
        },
      };
    }

    let parsedBase: URL;
    try {
      parsedBase = validateUpstreamBaseUrl(account.baseUrl);
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 401,
          code: "account_misconfigured",
          message: err instanceof Error ? err.message : "Invalid baseUrl.",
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

    const cleanPath = parsedBase.pathname.replace(/\/+$/, "");
    const targetUrl = `${parsedBase.origin}${cleanPath}/chat/completions`;
    const safeLogUrl = `${parsedBase.origin}${cleanPath}/chat/completions`;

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

      const res = await this.fetchImpl(targetUrl, {
        method: "POST",
        headers,
        redirect: "error",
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
        const rawError = await readBoundedText(res, MAX_ERROR_BODY_BYTES).catch(() => "");
        const details = extractUpstreamErrorDetails(rawError);
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: res.status,
            code: details.code,
            modelId: request.model,
            retryAfterMs: rateMeta.retryAfterMs,
            resetsAt: rateMeta.resetsAt,
            message: details.message || `Upstream returned HTTP ${res.status}`,
          },
        };
      }

      const rawJson = await readBoundedText(res, MAX_RESPONSE_BYTES);
      const data = JSON.parse(rawJson) as {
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
      if (externalSignal?.aborted) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: request.model,
            aborted: true,
            message: "Request aborted by caller.",
          },
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          modelId: request.model,
          message: `Network error contacting ${safeLogUrl}: ${message}`,
        },
      };
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
