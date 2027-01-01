import { randomUUID } from "node:crypto";
import {
  type AccountRecord,
  assertSafeApiKeyEnvVarName,
  loadVaultSecret,
  redactPotentialSecrets,
} from "@headrace/core";
import { parseHttpRateLimitHeaders } from "./parsers.js";
import type {
  AdapterExecutionResult,
  CompletionMessage,
  CompletionRequest,
  CompletionStreamCallbacks,
  ProviderAdapter,
  ToolCall,
  ToolCallDelta,
} from "./types.js";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_ERROR_BODY_BYTES = 16 * 1024; // 16 KiB

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface OpenAICompatOptions {
  /** Non-streaming request deadline, and the time allowed for a stream's response headers. */
  timeoutMs?: number;
  /** Streaming: maximum silence between upstream chunks before the stream is aborted. */
  streamIdleTimeoutMs?: number;
  /** Streaming: absolute cap on a single stream's total duration. */
  maxStreamDurationMs?: number;
  /** Optional Headrace home directory used to decrypt `account.apiKeySecretRef` secrets. */
  headraceHome?: string;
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

function extractUpstreamErrorDetails(
  rawBody: string,
  scrub: (text: string) => string = (t) => t,
): { code?: string; message: string } {
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { code?: unknown; type?: unknown; message?: unknown };
      code?: unknown;
      type?: unknown;
      message?: unknown;
    };
    const errObj = parsed.error ?? parsed;
    const rawCode =
      typeof errObj.code === "string"
        ? errObj.code
        : typeof errObj.type === "string"
          ? errObj.type
          : undefined;
    const code = rawCode ? scrub(rawCode).slice(0, 128) : undefined;
    const rawMsg = typeof errObj.message === "string" ? errObj.message : rawBody;
    const message = scrub(rawMsg).slice(0, 400);
    return { code, message };
  } catch {
    return { message: scrub(rawBody).slice(0, 400) };
  }
}

function buildMessageContent(message: CompletionMessage): unknown {
  if (message.parts) {
    return message.parts.map((part) =>
      part.type === "text"
        ? part
        : { type: "image_url", image_url: { url: part.url, detail: part.detail } },
    );
  }
  return message.toolCalls?.length ? message.content || null : message.content;
}

function joinMessages(a: CompletionMessage, b: CompletionMessage): CompletionMessage {
  const joined = { ...a, content: [a.content, b.content].filter(Boolean).join("\n\n") };
  if (!a.parts && !b.parts) return joined;
  const parts = [a, b].flatMap(
    (m) => m.parts ?? (m.content ? [{ type: "text" as const, text: m.content }] : []),
  );
  return { ...joined, parts };
}

/** Leaves one system message at the start, and no two user messages or plain answers in a row. */
function toStrictOrder(messages: CompletionMessage[]): CompletionMessage[] {
  const out: CompletionMessage[] = [];
  for (const [index, original] of messages.entries()) {
    const message =
      original.role === "system" && index > 0 ? { ...original, role: "user" as const } : original;
    const last = out.at(-1);
    const isPlainAnswer = last?.role === "assistant" && !last.toolCalls;
    if (last && last.role === message.role && (message.role === "user" || isPlainAnswer)) {
      out[out.length - 1] = { ...message, ...joinMessages(last, message) };
    } else {
      out.push(message);
    }
  }
  return out;
}

/** Builds the upstream `POST /chat/completions` body. Undefined fields are left out of the JSON. */
function buildChatBody(request: CompletionRequest, upstreamHost: string): Record<string, unknown> {
  const { toolChoice } = request;
  const isOpenAi = upstreamHost === "api.openai.com";
  const messages =
    request.looseOrder && !isOpenAi ? toStrictOrder(request.messages) : request.messages;
  return {
    model: request.model,
    messages: messages.map((m) => ({
      role: m.role,
      content: buildMessageContent(m),
      tool_calls: m.toolCalls?.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      })),
      tool_call_id: m.toolCallId,
    })),
    temperature: request.temperature,
    // OpenAI's reasoning models reject `max_tokens`; most compatible servers know only that name.
    [isOpenAi ? "max_completion_tokens" : "max_tokens"]: request.maxTokens,
    tools: request.tools?.map((tool) => ({ type: "function", function: tool })),
    tool_choice:
      typeof toolChoice === "object"
        ? { type: "function", function: { name: toolChoice.name } }
        : toolChoice,
    parallel_tool_calls: request.parallelToolCalls,
    response_format: request.responseFormat,
  };
}

interface UpstreamToolCall {
  index?: unknown;
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown };
}

function hasArguments(entry: UpstreamToolCall): boolean {
  const args = entry.function?.arguments;
  return typeof args === "string" ? args.trim() !== "" : Boolean(args);
}

function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null;
  } catch {
    return false;
  }
}

/**
 * Collects tool calls from an upstream answer, whole or in pieces. Servers differ in what they
 * leave out, so a missing index or id is filled in, and nothing is passed on before the name.
 */
class ToolCallCollector {
  private readonly calls = new Map<number, ToolCall & { announced: boolean }>();
  private readonly latestByUpstreamIndex = new Map<number, number>();

  constructor(private readonly onDelta?: (delta: ToolCallDelta) => void) {}

  add(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    for (const entry of raw as Array<UpstreamToolCall | null>) {
      if (!entry || typeof entry !== "object") continue;
      const index = this.resolveIndex(entry);
      const call = this.calls.get(index) ?? { id: "", name: "", arguments: "", announced: false };
      this.calls.set(index, call);
      if (typeof entry.id === "string" && entry.id) call.id ||= entry.id;
      if (typeof entry.function?.name === "string") call.name ||= entry.function.name;
      // Some local servers send the arguments as an object.
      const args = entry.function?.arguments;
      const piece = typeof args === "string" ? args : args ? JSON.stringify(args) : "";
      call.arguments += piece;
      if (!call.name) continue;
      if (call.announced) {
        if (piece) this.onDelta?.({ index, arguments: piece });
        continue;
      }
      call.announced = true;
      call.id ||= `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      this.onDelta?.({ index, id: call.id, name: call.name, arguments: call.arguments });
    }
  }

  /** Every named call in order, or undefined when there were none. */
  result(): ToolCall[] | undefined {
    const calls = [...this.calls]
      .sort(([a], [b]) => a - b)
      .filter(([, call]) => call.announced)
      .map(([, { id, name, arguments: args }]) => ({ id, name, arguments: args }));
    return calls.length > 0 ? calls : undefined;
  }

  private resolveIndex(entry: UpstreamToolCall): number {
    const next = Math.max(-1, ...this.calls.keys()) + 1;
    const id = typeof entry.id === "string" ? entry.id : "";
    const named = Boolean(entry.function?.name);
    const known = id ? [...this.calls].find(([, call]) => call.id === id)?.[0] : undefined;
    const upstream = entry.index;
    if (typeof upstream !== "number" || !Number.isInteger(upstream) || upstream < 0) {
      // Without an index, a name starts a new call and anything else continues the last.
      return known ?? (named ? next : Math.max(next - 1, 0));
    }

    // Some servers number every parallel call 0, so an upstream index means its latest call here.
    // Others make up a new id for every piece of one call, and those pieces have no name.
    const latest = this.latestByUpstreamIndex.get(upstream);
    let index = known ?? latest ?? (this.calls.has(upstream) ? next : upstream);
    const current = this.calls.get(index);
    if (known === undefined && named && current?.name) {
      // Without an id, a repeated name can also be the next piece of the same call.
      const isNewCall = id
        ? current.id !== ""
        : entry.function?.name !== current.name ||
          (hasArguments(entry) && isJsonObject(current.arguments));
      if (isNewCall) index = next;
    }
    this.latestByUpstreamIndex.set(upstream, index);
    return index;
  }
}

function resolveFinishReason(
  raw: unknown,
  toolCalls: ToolCall[] | undefined,
): "stop" | "length" | "tool_calls" {
  if (raw === "length") return "length";
  // Some servers finish a tool call with "stop", and a client would then never run the tool.
  return toolCalls ? "tool_calls" : "stop";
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
  private readonly streamIdleTimeoutMs: number;
  private readonly maxStreamDurationMs: number;
  private readonly headraceHome?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? options.timeoutMs ?? 60_000;
    this.maxStreamDurationMs = options.maxStreamDurationMs ?? 30 * 60_000;
    this.headraceHome = options.headraceHome;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private resolveAccountApiKey(
    account: AccountRecord,
  ): { ok: true; apiKey?: string } | { ok: false; error: AdapterExecutionResult & { ok: false } } {
    const validateHeaderToken = (
      raw: string,
      sourceLabel: string,
    ):
      | { ok: true; apiKey: string }
      | { ok: false; error: AdapterExecutionResult & { ok: false } } => {
      const trimmed = raw.trim();
      // Single-line printable ASCII only (0x21..0x7e): rejects CR/LF/NUL/whitespace/non-ASCII
      // so undici Headers.append can never throw an error echoing the raw secret.
      if (!trimmed || !/^[\x21-\x7e]+$/.test(trimmed)) {
        return {
          ok: false,
          error: {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              httpStatus: 401,
              localCode: "account_misconfigured",
              message: `Configured ${sourceLabel} contains invalid HTTP Authorization header characters (single-line printable ASCII required).`,
            },
          },
        };
      }
      return { ok: true, apiKey: trimmed };
    };

    if (account.apiKeySecretRef) {
      try {
        const secret = loadVaultSecret(account.apiKeySecretRef, {
          headraceHome: this.headraceHome,
        });
        if (secret === null || !secret.trim()) {
          return {
            ok: false,
            error: {
              ok: false,
              error: {
                accountId: account.id,
                provider: account.provider,
                httpStatus: 401,
                localCode: "account_misconfigured",
                message: `Missing encrypted vault secret '${account.apiKeySecretRef}'.`,
              },
            },
          };
        }
        return validateHeaderToken(secret, `vault secret '${account.apiKeySecretRef}'`);
      } catch (err) {
        // Classify vault errors without exposing host filesystem paths into account.lastHealthMessage.
        const rawMsg = err instanceof Error ? err.message : String(err);
        let safeReason = "vault decryption failed";
        if (/master key mismatch/i.test(rawMsg)) {
          safeReason = "vault master key mismatch";
        } else if (/no vault master key/i.test(rawMsg)) {
          safeReason = "vault master key unavailable";
        } else if (/authentication failed/i.test(rawMsg)) {
          safeReason = "vault authentication tag verification failed";
        } else if (/chmod 600|group or others|owned by/i.test(rawMsg)) {
          safeReason = "vault file permissions or ownership check failed";
        } else if (/symlink/i.test(rawMsg)) {
          safeReason = "vault symlink safety check failed";
        }
        return {
          ok: false,
          error: {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              httpStatus: 401,
              localCode: "account_misconfigured",
              message: `Failed to decrypt vault secret '${account.apiKeySecretRef}': ${safeReason}.`,
            },
          },
        };
      }
    }

    let safeEnvVar: string | undefined;
    if (account.apiKeyEnvVar !== undefined) {
      try {
        safeEnvVar = assertSafeApiKeyEnvVarName(account.apiKeyEnvVar);
      } catch (err) {
        return {
          ok: false,
          error: {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              httpStatus: 401,
              localCode: "account_misconfigured",
              message: err instanceof Error ? err.message : "Invalid apiKeyEnvVar configuration.",
            },
          },
        };
      }
    }

    const rawEnvKey = safeEnvVar ? process.env[safeEnvVar] : undefined;
    if (account.billingKind !== "local_free" && !rawEnvKey) {
      return {
        ok: false,
        error: {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 401,
            localCode: "account_misconfigured",
            message: `Missing environment variable '${safeEnvVar ?? "API_KEY"}'.`,
          },
        },
      };
    }
    if (rawEnvKey !== undefined && rawEnvKey !== "") {
      return validateHeaderToken(rawEnvKey, `environment variable '${safeEnvVar ?? "API_KEY"}'`);
    }
    return { ok: true, apiKey: undefined };
  }

  private scrubSecret(message: string, apiKey?: string): string {
    // Before any shortening, since half a key no longer looks like one.
    if (!apiKey) return redactPotentialSecrets(message);
    const withoutOwnKey = (text: string) => text.split(apiKey).join("[REDACTED]");
    // The account's own key goes first, because a pattern can match only the front of it. A short
    // one ("test") goes last, because it can be part of another key.
    return apiKey.length >= 16
      ? redactPotentialSecrets(withoutOwnKey(message))
      : withoutOwnKey(redactPotentialSecrets(message));
  }

  supports(account: AccountRecord): boolean {
    // Match HTTP-configured accounts unless explicitly pinned to a CLI or mock adapter.
    if (account.adapterKind && account.adapterKind !== "openai_compat") {
      return false;
    }
    return Boolean(account.baseUrl);
  }

  supportsClientTools(): boolean {
    return true;
  }

  supportsResponseFormat(): boolean {
    return true;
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
          localCode: "account_misconfigured",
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
          localCode: "account_misconfigured",
          message: err instanceof Error ? err.message : "Invalid baseUrl.",
        },
      };
    }

    const resolvedKey = this.resolveAccountApiKey(account);
    if (!resolvedKey.ok) {
      return resolvedKey.error;
    }
    const apiKey = resolvedKey.apiKey;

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
        body: JSON.stringify(buildChatBody(request, parsedBase.hostname)),
        signal: controller.signal,
      });

      const rateMeta = parseHttpRateLimitHeaders(res.headers);

      if (!res.ok) {
        const rawError = await readBoundedText(res, MAX_ERROR_BODY_BYTES).catch(() => "");
        const details = extractUpstreamErrorDetails(rawError, (s) => this.scrubSecret(s, apiKey));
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
          message?: { content?: string | null; tool_calls?: unknown };
          finish_reason?: string;
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      const content = data.choices?.[0]?.message?.content ?? "";
      const collector = new ToolCallCollector();
      collector.add(data.choices?.[0]?.message?.tool_calls);
      const toolCalls = collector.result();
      const promptTokens = data.usage?.prompt_tokens ?? 0;
      const completionTokens = data.usage?.completion_tokens ?? 0;

      return {
        ok: true,
        response: {
          id: data.id ?? `chatcmpl_${randomUUID().slice(0, 12)}`,
          model: data.model ?? request.model,
          content,
          finishReason: resolveFinishReason(data.choices?.[0]?.finish_reason, toolCalls),
          ...(toolCalls ? { toolCalls } : {}),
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
      const message = this.scrubSecret(err instanceof Error ? err.message : String(err), apiKey);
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

  /**
   * Streams SSE deltas from an OpenAI-compatible `POST /chat/completions` endpoint
   * (`stream: true`). Enforces HTTPS/loopback-only URLs, disables redirects, caps
   * total read bytes at 8 MiB, and emits `onStart`/`onDelta` only after HTTP 200.
   */
  async completeStream(
    account: AccountRecord,
    request: CompletionRequest,
    callbacks: CompletionStreamCallbacks,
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
          localCode: "account_misconfigured",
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
          localCode: "account_misconfigured",
          message: err instanceof Error ? err.message : "Invalid baseUrl.",
        },
      };
    }

    const resolvedKey = this.resolveAccountApiKey(account);
    if (!resolvedKey.ok) {
      return resolvedKey.error;
    }
    const apiKey = resolvedKey.apiKey;

    const cleanPath = parsedBase.pathname.replace(/\/+$/, "");
    const targetUrl = `${parsedBase.origin}${cleanPath}/chat/completions`;
    const safeLogUrl = targetUrl;

    const controller = new AbortController();
    // Phase 1: deadline for the response headers. Phase 2 (once streaming): an idle timeout
    // re-armed on every chunk, under an absolute duration cap. A long but live stream is never
    // cut off by the request deadline.
    let timeoutReason: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timeoutReason = `no response within ${this.timeoutMs}ms`;
      controller.abort();
    }, this.timeoutMs);
    let durationTimer: ReturnType<typeof setTimeout> | null = null;
    const armIdleTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timeoutReason = `stream idle for ${this.streamIdleTimeoutMs}ms`;
        controller.abort();
      }, this.streamIdleTimeoutMs);
    };
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
      };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }

      const res = await this.fetchImpl(targetUrl, {
        method: "POST",
        headers,
        redirect: "error",
        body: JSON.stringify({
          ...buildChatBody(request, parsedBase.hostname),
          stream: true,
          stream_options: { include_usage: true },
        }),
        signal: controller.signal,
      });

      const rateMeta = parseHttpRateLimitHeaders(res.headers);

      if (!res.ok) {
        const rawError = await readBoundedText(res, MAX_ERROR_BODY_BYTES).catch(() => "");
        const details = extractUpstreamErrorDetails(rawError, (s) => this.scrubSecret(s, apiKey));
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

      const toolCollector = new ToolCallCollector(callbacks.onToolCallDelta);
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("application/json") || !res.body) {
        const rawJson = await readBoundedText(res, MAX_RESPONSE_BYTES);
        const data = JSON.parse(rawJson) as {
          id?: string;
          model?: string;
          choices?: Array<{
            message?: { content?: string | null; tool_calls?: unknown };
            finish_reason?: string;
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        };
        const id = data.id ?? `chatcmpl_${randomUUID().slice(0, 12)}`;
        const model = data.model ?? request.model;
        const content = data.choices?.[0]?.message?.content ?? "";
        callbacks.onStart?.({ id, model });
        if (content) callbacks.onDelta(content);
        toolCollector.add(data.choices?.[0]?.message?.tool_calls);
        const toolCalls = toolCollector.result();
        const promptTokens = data.usage?.prompt_tokens ?? 0;
        const completionTokens = data.usage?.completion_tokens ?? 0;
        return {
          ok: true,
          response: {
            id,
            model,
            content,
            finishReason: resolveFinishReason(data.choices?.[0]?.finish_reason, toolCalls),
            ...(toolCalls ? { toolCalls } : {}),
            usage: {
              promptTokens,
              completionTokens,
              totalTokens: data.usage?.total_tokens ?? promptTokens + completionTokens,
            },
            updatedQuota: rateMeta.snapshot,
          },
        };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf8");
      armIdleTimer();
      durationTimer = setTimeout(() => {
        timeoutReason = `stream exceeded the ${this.maxStreamDurationMs}ms duration cap`;
        controller.abort();
      }, this.maxStreamDurationMs);
      let sawDone = false;
      let sawFinishReason = false;
      let totalBytes = 0;
      let lineBuf = "";
      let responseId = `chatcmpl_${randomUUID().slice(0, 12)}`;
      let responseModel = request.model;
      let started = false;
      let sawValidChunk = false;
      let currentEvent = "";
      let streamError: { httpStatus?: number; code?: string; message: string } | null = null;
      let rawFinishReason: string | undefined;
      let promptTokens = 0;
      let completionTokens = 0;
      let totalTokens = 0;
      const contentParts: string[] = [];

      const ensureStarted = () => {
        if (!started) {
          started = true;
          callbacks.onStart?.({ id: responseId, model: responseModel });
        }
      };

      const processLine = (rawLine: string): boolean => {
        const line = rawLine.replace(/\r$/, "");
        if (!line) {
          currentEvent = "";
          return false;
        }
        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim().toLowerCase();
          return false;
        }
        if (!line.startsWith("data:")) return false;
        const payload = line.slice(5).trim();
        if (!payload) return false;
        if (payload === "[DONE]") {
          sawDone = true;
          return true;
        }

        let rawParsed: unknown;
        try {
          rawParsed = JSON.parse(payload);
        } catch {
          if (currentEvent === "error") {
            streamError = {
              httpStatus: 502,
              message: this.scrubSecret(payload, apiKey).slice(0, 400),
            };
            return true;
          }
          return false;
        }

        if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
          if (currentEvent === "error") {
            streamError = { httpStatus: 502, message: "Upstream SSE emitted an error event." };
            return true;
          }
          return false;
        }

        const parsed = rawParsed as {
          id?: unknown;
          model?: unknown;
          error?: unknown;
          status?: unknown;
          code?: unknown;
          type?: unknown;
          message?: unknown;
          choices?: Array<{
            delta?: { content?: unknown; tool_calls?: unknown };
            finish_reason?: unknown;
          }>;
          usage?: {
            prompt_tokens?: unknown;
            completion_tokens?: unknown;
            total_tokens?: unknown;
          };
        };

        if (currentEvent === "error" || parsed.error) {
          const errObj =
            parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
              ? (parsed.error as {
                  status?: unknown;
                  code?: unknown;
                  type?: unknown;
                  message?: unknown;
                })
              : parsed;
          const httpStatus =
            typeof errObj.status === "number"
              ? errObj.status
              : typeof errObj.code === "number" && errObj.code >= 400 && errObj.code <= 599
                ? errObj.code
                : 502;
          const rawCode =
            typeof errObj.code === "string"
              ? errObj.code
              : typeof errObj.type === "string"
                ? errObj.type
                : undefined;
          const code = rawCode ? this.scrubSecret(rawCode, apiKey).slice(0, 128) : undefined;
          const message =
            typeof errObj.message === "string"
              ? this.scrubSecret(errObj.message, apiKey).slice(0, 400)
              : typeof parsed.error === "string"
                ? this.scrubSecret(parsed.error, apiKey).slice(0, 400)
                : "Upstream SSE emitted an error event.";
          streamError = { httpStatus, code, message };
          return true;
        }

        if (typeof parsed.id === "string" && parsed.id) responseId = parsed.id;
        if (typeof parsed.model === "string" && parsed.model) responseModel = parsed.model;

        if (Array.isArray(parsed.choices)) {
          sawValidChunk = true;
        }

        const choice = parsed.choices?.[0];
        if (choice?.delta && typeof choice.delta.content === "string" && choice.delta.content) {
          ensureStarted();
          contentParts.push(choice.delta.content);
          callbacks.onDelta(choice.delta.content);
        }
        if (Array.isArray(choice?.delta?.tool_calls) && choice.delta.tool_calls.length > 0) {
          ensureStarted();
          toolCollector.add(choice.delta.tool_calls);
        }
        if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
          sawFinishReason = true;
          rawFinishReason = choice.finish_reason;
        }
        if (parsed.usage) {
          sawValidChunk = true;
          if (typeof parsed.usage.prompt_tokens === "number") {
            promptTokens = parsed.usage.prompt_tokens;
          }
          if (typeof parsed.usage.completion_tokens === "number") {
            completionTokens = parsed.usage.completion_tokens;
          }
          if (typeof parsed.usage.total_tokens === "number") {
            totalTokens = parsed.usage.total_tokens;
          }
        }
        return false;
      };

      try {
        let doneSignal = false;
        while (!doneSignal) {
          const { done, value } = await reader.read();
          if (done) break;
          armIdleTimer();
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > MAX_RESPONSE_BYTES) {
              await reader.cancel();
              throw new Error(`Upstream SSE stream exceeded ${MAX_RESPONSE_BYTES} byte limit.`);
            }
            lineBuf += decoder.decode(value, { stream: true });
            const lines = lineBuf.split("\n");
            lineBuf = lines.pop() ?? "";
            for (const line of lines) {
              if (processLine(line)) {
                doneSignal = true;
                await reader.cancel().catch(() => {});
                break;
              }
            }
          }
        }
        lineBuf += decoder.decode();
        if (!doneSignal && lineBuf.trim()) {
          processLine(lineBuf);
        }
      } finally {
        reader.releaseLock();
      }

      if (streamError) {
        const err = streamError as { httpStatus?: number; code?: string; message: string };
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: err.httpStatus,
            code: err.code ? this.scrubSecret(err.code, apiKey) : undefined,
            modelId: request.model,
            retryAfterMs: rateMeta.retryAfterMs,
            resetsAt: rateMeta.resetsAt,
            message: this.scrubSecret(err.message, apiKey),
          },
        };
      }

      if (!sawValidChunk) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            modelId: request.model,
            message: "Upstream SSE response ended without any valid completion chunks.",
          },
        };
      }

      if (!sawDone && !sawFinishReason) {
        // The upstream closed the stream without [DONE] or a finish_reason: the answer may be
        // cut off, so never report it as a complete success.
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            modelId: request.model,
            message: "Upstream SSE stream ended prematurely (no [DONE] or finish_reason).",
          },
        };
      }

      const content = contentParts.join("");
      const toolCalls = toolCollector.result();
      ensureStarted();
      const finalPrompt =
        promptTokens ||
        Math.max(1, Math.ceil(request.messages.reduce((s, m) => s + m.content.length, 0) / 4));
      const finalCompletion = completionTokens || Math.max(1, Math.ceil(content.length / 4));

      const response = {
        id: responseId,
        model: responseModel,
        content,
        finishReason: resolveFinishReason(rawFinishReason, toolCalls),
        ...(toolCalls ? { toolCalls } : {}),
        usage: {
          promptTokens: finalPrompt,
          completionTokens: finalCompletion,
          totalTokens: totalTokens || finalPrompt + finalCompletion,
        },
        updatedQuota: rateMeta.snapshot,
      };
      callbacks.onDone?.(response);

      return {
        ok: true,
        response,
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
      if (timeoutReason) {
        // No first response is treated like a network failure (e.g. a local model still
        // loading); a stall or overrun after streaming began is an upstream fault (504).
        const midStream = !timeoutReason.startsWith("no response");
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            ...(midStream ? { httpStatus: 504 } : {}),
            modelId: request.model,
            message: `Upstream stream timed out from ${safeLogUrl}: ${timeoutReason}.`,
          },
        };
      }
      const message = this.scrubSecret(err instanceof Error ? err.message : String(err), apiKey);
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          modelId: request.model,
          message: `Network error streaming from ${safeLogUrl}: ${message}`,
        },
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (durationTimer) clearTimeout(durationTimer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
