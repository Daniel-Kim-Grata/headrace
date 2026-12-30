import { randomUUID } from "node:crypto";
import {
  type AccountRecord,
  type EffortLevel,
  type QuotaSnapshot,
  type QuotaWindow,
  assertSafeApiKeyEnvVarName,
  loadVaultSecret,
  redactPotentialSecrets,
} from "@headrace/core";
import { validateUpstreamBaseUrl } from "./openaiCompat.js";
import { parseHttpRateLimitHeaders } from "./parsers.js";
import type {
  AdapterExecutionResult,
  CompletionMessage,
  CompletionRequest,
  CompletionResponse,
  CompletionStreamCallbacks,
  ContentPart,
  ProviderAdapter,
  ToolCall,
} from "./types.js";

const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_ERROR_BODY_BYTES = 16 * 1024; // 16 KiB
const MINUTE_MS = 60_000;
const MAX_RESET_HORIZON_MS = 365 * 24 * 60 * 60 * 1000;

export interface AnthropicCompatOptions {
  /** Non-streaming request deadline, and the time allowed for a stream's response headers. */
  timeoutMs?: number;
  /** Streaming: maximum silence between upstream chunks before the stream is aborted. */
  streamIdleTimeoutMs?: number;
  /** Streaming: absolute cap on a single stream's total duration. */
  maxStreamDurationMs?: number;
  /** Optional Headrace home directory used to decrypt `account.apiKeySecretRef` secrets. */
  headraceHome?: string;
  /** Optional `anthropic-version` header override (defaults to `2023-06-01`). */
  anthropicVersion?: string;
  fetchImpl?: typeof fetch;
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function parseFiniteNum(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

function parseAnthropicResetMs(raw: string | null, nowMs: number): number {
  if (!raw) return nowMs + MINUTE_MS;
  const trimmed = raw.trim();
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return Math.max(nowMs, Math.min(parsed, nowMs + MAX_RESET_HORIZON_MS));
  }
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0 && secs < 1e9) {
    return Math.max(nowMs, Math.min(nowMs + Math.round(secs * 1000), nowMs + MAX_RESET_HORIZON_MS));
  }
  return nowMs + MINUTE_MS;
}

/**
 * Parses both standard Anthropic rate-limit headers (`anthropic-ratelimit-requests-*`,
 * `anthropic-ratelimit-tokens-*`) and Anthropic's granular input/output token headers
 * (`anthropic-ratelimit-input-tokens-*`, `anthropic-ratelimit-output-tokens-*`),
 * returning the tightest active remaining fraction.
 */
function parseAnthropicRateLimitHeaders(
  headers: Headers,
  nowMs = Date.now(),
): { snapshot?: QuotaSnapshot; retryAfterMs?: number; resetsAt?: string } {
  const base = parseHttpRateLimitHeaders(headers, nowMs);
  const candidates: Array<{
    remainingFraction: number;
    resetMs: number;
    remainingUnits: number;
    totalUnits: number;
  }> = [];

  for (const w of base.snapshot?.windows ?? []) {
    const resetMs = Date.parse(w.resetsAt);
    candidates.push({
      remainingFraction: w.remainingFraction,
      resetMs: Number.isFinite(resetMs) ? resetMs : nowMs + MINUTE_MS,
      remainingUnits: w.remainingUnits ?? 0,
      totalUnits: w.totalUnits ?? 0,
    });
  }

  for (const prefix of ["anthropic-ratelimit-input-tokens", "anthropic-ratelimit-output-tokens"]) {
    const limit = parseFiniteNum(headers.get(`${prefix}-limit`));
    const remaining = parseFiniteNum(headers.get(`${prefix}-remaining`));
    if (limit !== undefined && limit > 0 && remaining !== undefined) {
      candidates.push({
        remainingFraction: Math.max(0, Math.min(1, remaining / limit)),
        resetMs: parseAnthropicResetMs(headers.get(`${prefix}-reset`), nowMs),
        remainingUnits: remaining,
        totalUnits: limit,
      });
    }
  }

  if (candidates.length === 0) {
    return base;
  }

  candidates.sort((a, b) => a.remainingFraction - b.remainingFraction);
  const tightest = candidates[0];
  if (!tightest) return base;

  const win: QuotaWindow = {
    kind: "burst_5h",
    remainingFraction: Math.round(tightest.remainingFraction * 10_000) / 10_000,
    windowDurationMs: Math.max(MINUTE_MS, tightest.resetMs - nowMs),
    resetsAt: new Date(tightest.resetMs).toISOString(),
    ...(tightest.totalUnits > 0
      ? { remainingUnits: tightest.remainingUnits, totalUnits: tightest.totalUnits }
      : {}),
  };

  const retryEndMs = base.retryAfterMs !== undefined ? nowMs + base.retryAfterMs : undefined;
  const effectiveResetMs =
    retryEndMs !== undefined ? Math.max(tightest.resetMs, retryEndMs) : tightest.resetMs;

  return {
    snapshot: {
      capturedAt: new Date(nowMs).toISOString(),
      source: "http_headers",
      windows: [win],
    },
    retryAfterMs: base.retryAfterMs,
    resetsAt: new Date(effectiveResetMs).toISOString(),
  };
}

function mapAnthropicErrorStatus(errorType: string | undefined, fallback = 502): number {
  switch (errorType) {
    case "overloaded_error":
      return 529;
    case "rate_limit_error":
      return 429;
    case "authentication_error":
      return 401;
    case "permission_error":
      return 403;
    case "not_found_error":
      return 404;
    case "invalid_request_error":
    case "request_too_large":
      return 400;
    case "api_error":
      return 502;
    default:
      return fallback;
  }
}

function extractAnthropicErrorDetails(
  rawBody: string,
  scrub: (text: string) => string,
): { code?: string; message: string } {
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { type?: unknown; code?: unknown; message?: unknown };
      type?: unknown;
      code?: unknown;
      message?: unknown;
    };
    const errObj = isPlainObject(parsed.error) ? parsed.error : parsed;
    const rawCode =
      typeof errObj.type === "string"
        ? errObj.type
        : typeof errObj.code === "string"
          ? errObj.code
          : undefined;
    const code = rawCode ? scrub(rawCode).slice(0, 128) : undefined;
    const rawMsg = typeof errObj.message === "string" ? errObj.message : rawBody;
    return { code, message: scrub(rawMsg).slice(0, 400) };
  } catch {
    return { message: scrub(rawBody).slice(0, 400) };
  }
}

function resolveAnthropicMessagesUrl(parsedBase: URL): string {
  const cleanPath = parsedBase.pathname.replace(/\/+$/, "");
  if (cleanPath.endsWith("/v1/messages")) {
    return `${parsedBase.origin}${cleanPath}`;
  }
  if (cleanPath.endsWith("/v1")) {
    return `${parsedBase.origin}${cleanPath}/messages`;
  }
  return `${parsedBase.origin}${cleanPath}/v1/messages`;
}

function parseDataImageUri(url: string): { mediaType: string; data: string } | null {
  const match = /^data:(image\/[\w.+-]+);base64,(.+)$/i.exec(url);
  if (!match?.[1] || !match[2]) return null;
  return { mediaType: match[1].toLowerCase(), data: match[2] };
}

function convertContentPartToAnthropicBlock(part: ContentPart): JsonObject {
  if (part.type === "text") {
    return { type: "text", text: part.text };
  }
  const dataUri = parseDataImageUri(part.url);
  if (dataUri) {
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: dataUri.mediaType,
        data: dataUri.data,
      },
    };
  }
  return {
    type: "image",
    source: {
      type: "url",
      url: part.url,
    },
  };
}

function parseToolArgumentsObject(args: string): JsonObject {
  const trimmed = args.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainObject(parsed)) return parsed;
    return { value: parsed };
  } catch {
    return { raw_arguments: args };
  }
}

function mapEffortToAnthropicOutputConfig(
  effort?: EffortLevel,
): "low" | "medium" | "high" | "max" | undefined {
  if (!effort || effort === "none") return undefined;
  if (effort === "xhigh") return "high";
  return effort;
}

function buildAnthropicMessagesPayload(messages: CompletionMessage[]): {
  system?: string;
  messages: Array<{ role: "user" | "assistant"; content: JsonObject[] }>;
} {
  const systemParts: string[] = [];
  const out: Array<{ role: "user" | "assistant"; content: JsonObject[] }> = [];

  const appendTurn = (role: "user" | "assistant", blocks: JsonObject[]) => {
    if (blocks.length === 0) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      out.push({ role, content: [...blocks] });
    }
  };

  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content.trim()) systemParts.push(msg.content);
      continue;
    }

    if (msg.role === "tool") {
      const resultBlocks: JsonObject[] = [];
      if (msg.parts && msg.parts.length > 0) {
        for (const p of msg.parts) resultBlocks.push(convertContentPartToAnthropicBlock(p));
      } else if (msg.content) {
        resultBlocks.push({ type: "text", text: msg.content });
      }
      const isErr = msg.content.startsWith("Error: ");
      appendTurn("user", [
        {
          type: "tool_result",
          tool_use_id: msg.toolCallId ?? `tool_${randomUUID().slice(0, 8)}`,
          content: resultBlocks.length > 0 ? resultBlocks : "",
          ...(isErr ? { is_error: true } : {}),
        },
      ]);
      continue;
    }

    if (msg.role === "assistant") {
      const blocks: JsonObject[] = [];
      if (msg.content) {
        blocks.push({ type: "text", text: msg.content });
      }
      for (const call of msg.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: parseToolArgumentsObject(call.arguments),
        });
      }
      if (blocks.length === 0) {
        blocks.push({ type: "text", text: "" });
      }
      appendTurn("assistant", blocks);
      continue;
    }

    // user role
    const blocks: JsonObject[] = msg.parts
      ? msg.parts.map(convertContentPartToAnthropicBlock)
      : [{ type: "text", text: msg.content }];
    appendTurn("user", blocks);
  }

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    messages: out,
  };
}

function buildAnthropicRequestBody(request: CompletionRequest, stream: boolean): JsonObject {
  const { system, messages } = buildAnthropicMessagesPayload(request.messages);

  const thinkingActive =
    request.thinking?.type === "enabled" || request.thinking?.type === "adaptive";
  let maxTokens = request.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
  if (
    request.thinking?.type === "enabled" &&
    request.maxTokens === undefined &&
    maxTokens <= request.thinking.budgetTokens
  ) {
    maxTokens = request.thinking.budgetTokens + 1024;
  }

  const body: JsonObject = {
    model: request.model,
    max_tokens: maxTokens,
    messages,
    ...(stream ? { stream: true } : {}),
    ...(system !== undefined ? { system } : {}),
  };

  if (request.temperature !== undefined && !thinkingActive) {
    body.temperature = request.temperature;
  }
  if (request.topP !== undefined && !thinkingActive) {
    body.top_p = request.topP;
  }
  if (request.stopSequences && request.stopSequences.length > 0) {
    body.stop_sequences = request.stopSequences;
  }

  if (request.thinking) {
    if (request.thinking.type === "enabled") {
      body.thinking = {
        type: "enabled",
        budget_tokens: request.thinking.budgetTokens,
      };
    } else if (request.thinking.type === "adaptive") {
      body.thinking = { type: "adaptive" };
    } else if (request.thinking.type === "disabled") {
      body.thinking = { type: "disabled" };
    }
  }

  const mappedEffort = mapEffortToAnthropicOutputConfig(request.effort);
  if (mappedEffort) {
    body.output_config = { effort: mappedEffort };
  }

  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      input_schema: tool.parameters ?? { type: "object", properties: {} },
    }));

    const disableParallel = request.parallelToolCalls === false;
    if (request.toolChoice === "auto") {
      body.tool_choice = {
        type: "auto",
        ...(disableParallel ? { disable_parallel_tool_use: true } : {}),
      };
    } else if (request.toolChoice === "none") {
      body.tool_choice = { type: "none" };
    } else if (request.toolChoice === "required") {
      body.tool_choice = {
        type: "any",
        ...(disableParallel ? { disable_parallel_tool_use: true } : {}),
      };
    } else if (request.toolChoice && typeof request.toolChoice === "object") {
      body.tool_choice = {
        type: "tool",
        name: request.toolChoice.name,
        ...(disableParallel ? { disable_parallel_tool_use: true } : {}),
      };
    } else if (disableParallel) {
      body.tool_choice = { type: "auto", disable_parallel_tool_use: true };
    }
  }

  return body;
}

function mapStopReasonToFinishReason(
  rawStopReason: unknown,
  toolCalls: ToolCall[] | undefined,
): "stop" | "length" | "tool_calls" {
  if (rawStopReason === "max_tokens") return "length";
  if (rawStopReason === "tool_use" || (toolCalls && toolCalls.length > 0)) return "tool_calls";
  return "stop";
}

function parseNonStreamAnthropicResponse(
  rawJson: string,
  fallbackModel: string,
  updatedQuota: QuotaSnapshot | undefined,
): CompletionResponse {
  const data = JSON.parse(rawJson) as {
    id?: unknown;
    model?: unknown;
    content?: unknown;
    stop_reason?: unknown;
    stop_sequence?: unknown;
    usage?: { input_tokens?: unknown; output_tokens?: unknown };
  };

  const textParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  if (Array.isArray(data.content)) {
    for (const block of data.content) {
      if (!isPlainObject(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        const id =
          typeof block.id === "string" && block.id
            ? block.id
            : `toolu_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
        const inputStr = block.input !== undefined ? JSON.stringify(block.input) : "{}";
        toolCalls.push({ id, name: block.name, arguments: inputStr });
      }
    }
  }

  const promptTokens =
    typeof data.usage?.input_tokens === "number" && Number.isFinite(data.usage.input_tokens)
      ? Math.max(0, Math.floor(data.usage.input_tokens))
      : 0;
  const completionTokens =
    typeof data.usage?.output_tokens === "number" && Number.isFinite(data.usage.output_tokens)
      ? Math.max(0, Math.floor(data.usage.output_tokens))
      : 0;
  const stopSequence =
    typeof data.stop_sequence === "string" && data.stop_sequence.length > 0
      ? data.stop_sequence
      : undefined;

  return {
    id: typeof data.id === "string" && data.id ? data.id : `msg_${randomUUID().slice(0, 12)}`,
    model: typeof data.model === "string" && data.model ? data.model : fallbackModel,
    content: textParts.join(""),
    finishReason: mapStopReasonToFinishReason(
      data.stop_reason,
      toolCalls.length > 0 ? toolCalls : undefined,
    ),
    ...(stopSequence !== undefined ? { stopSequence } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    },
    ...(updatedQuota ? { updatedQuota } : {}),
  };
}

/**
 * Native Anthropic Messages API (`POST /v1/messages`) adapter for direct
 * `api.anthropic.com` accounts and Anthropic-compatible upstreams.
 * Enforces HTTPS/loopback-only URLs, disables redirects, sends `x-api-key` and
 * `anthropic-version`, parses `anthropic-ratelimit-*` quota headers, fails over on
 * HTTP 529 `overloaded_error`, supports native `tool_use` and SSE streaming with
 * pre-first-token failover safety, and scrubs credentials from all error paths.
 */
export class AnthropicCompatAdapter implements ProviderAdapter {
  readonly name = "anthropic-compat";
  private readonly timeoutMs: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly maxStreamDurationMs: number;
  private readonly headraceHome?: string;
  private readonly anthropicVersion: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AnthropicCompatOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? options.timeoutMs ?? 60_000;
    this.maxStreamDurationMs = options.maxStreamDurationMs ?? 30 * 60_000;
    this.headraceHome = options.headraceHome;
    this.anthropicVersion = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  supports(account: AccountRecord): boolean {
    return account.adapterKind === "anthropic_compat" && Boolean(account.baseUrl);
  }

  supportsClientTools(): boolean {
    return true;
  }

  /** `buildAnthropicRequestBody` does not forward `responseFormat`, so refuse structured-output routing here. */
  supportsResponseFormat(): boolean {
    return false;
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
              message: `Configured ${sourceLabel} contains invalid HTTP header characters (single-line printable ASCII required).`,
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
            message: `Missing environment variable '${safeEnvVar ?? "ANTHROPIC_API_KEY"}'.`,
          },
        },
      };
    }
    if (rawEnvKey !== undefined && rawEnvKey !== "") {
      return validateHeaderToken(
        rawEnvKey,
        `environment variable '${safeEnvVar ?? "ANTHROPIC_API_KEY"}'`,
      );
    }
    return { ok: true, apiKey: undefined };
  }

  private scrubSecret(message: string, apiKey?: string): string {
    if (!apiKey) return redactPotentialSecrets(message);
    const withoutOwnKey = (text: string) => text.split(apiKey).join("[REDACTED]");
    return apiKey.length >= 16
      ? redactPotentialSecrets(withoutOwnKey(message))
      : withoutOwnKey(redactPotentialSecrets(message));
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
          message: "Missing baseUrl for Anthropic-compatible account.",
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

    const targetUrl = resolveAnthropicMessagesUrl(parsedBase);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "anthropic-version": this.anthropicVersion,
      };
      if (apiKey) {
        headers["x-api-key"] = apiKey;
      }

      const res = await this.fetchImpl(targetUrl, {
        method: "POST",
        headers,
        redirect: "error",
        body: JSON.stringify(buildAnthropicRequestBody(request, false)),
        signal: controller.signal,
      });

      const rateMeta = parseAnthropicRateLimitHeaders(res.headers);

      if (!res.ok) {
        const rawError = await readBoundedText(res, MAX_ERROR_BODY_BYTES).catch(() => "");
        const details = extractAnthropicErrorDetails(rawError, (s) => this.scrubSecret(s, apiKey));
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
      const response = parseNonStreamAnthropicResponse(rawJson, request.model, rateMeta.snapshot);
      return { ok: true, response };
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
          message: `Network error contacting ${targetUrl}: ${message}`,
        },
      };
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /**
   * Streams native Anthropic Messages SSE events (`message_start`, `content_block_start`,
   * `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`, `error`).
   * Defers `onStart` until the first text or tool delta so upstream 529 `overloaded_error`
   * events emitted prior to first token fail over cleanly without corrupting the client stream.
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
          message: "Missing baseUrl for Anthropic-compatible account.",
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

    const targetUrl = resolveAnthropicMessagesUrl(parsedBase);
    const controller = new AbortController();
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
        "anthropic-version": this.anthropicVersion,
      };
      if (apiKey) {
        headers["x-api-key"] = apiKey;
      }

      const res = await this.fetchImpl(targetUrl, {
        method: "POST",
        headers,
        redirect: "error",
        body: JSON.stringify(buildAnthropicRequestBody(request, true)),
        signal: controller.signal,
      });

      const rateMeta = parseAnthropicRateLimitHeaders(res.headers);

      if (!res.ok) {
        const rawError = await readBoundedText(res, MAX_ERROR_BODY_BYTES).catch(() => "");
        const details = extractAnthropicErrorDetails(rawError, (s) => this.scrubSecret(s, apiKey));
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

      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("application/json") || !res.body) {
        const rawJson = await readBoundedText(res, MAX_RESPONSE_BYTES);
        const response = parseNonStreamAnthropicResponse(rawJson, request.model, rateMeta.snapshot);
        callbacks.onStart?.({ id: response.id, model: response.model });
        if (response.content) callbacks.onDelta(response.content);
        response.toolCalls?.forEach((call, index) => {
          callbacks.onToolCallDelta?.({ index, ...call });
        });
        callbacks.onDone?.(response);
        return { ok: true, response };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf8");
      armIdleTimer();
      durationTimer = setTimeout(() => {
        timeoutReason = `stream exceeded the ${this.maxStreamDurationMs}ms duration cap`;
        controller.abort();
      }, this.maxStreamDurationMs);

      let totalBytes = 0;
      let lineBuf = "";
      let currentEvent = "";
      let responseId = `msg_${randomUUID().slice(0, 12)}`;
      let responseModel = request.model;
      let started = false;
      let sawValidEvent = false;
      let sawMessageStop = false;
      let rawStopReason: string | undefined;
      let stopSequence: string | undefined;
      let promptTokens = 0;
      let completionTokens = 0;
      let streamError: { httpStatus: number; code?: string; message: string } | null = null;
      const textParts: string[] = [];

      let nextToolIndex = 0;
      const blockToTool = new Map<
        number,
        { toolIndex: number; id: string; name: string; arguments: string }
      >();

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

        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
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

        if (!isPlainObject(parsed)) {
          if (currentEvent === "error") {
            streamError = { httpStatus: 502, message: "Upstream SSE emitted an error event." };
            return true;
          }
          return false;
        }

        const eventType =
          typeof parsed.type === "string" ? parsed.type.trim().toLowerCase() : currentEvent;

        if (eventType === "error" || currentEvent === "error" || isPlainObject(parsed.error)) {
          const errObj = isPlainObject(parsed.error) ? parsed.error : parsed;
          const rawCode =
            typeof errObj.type === "string"
              ? errObj.type
              : typeof errObj.code === "string"
                ? errObj.code
                : undefined;
          const code = rawCode ? this.scrubSecret(rawCode, apiKey).slice(0, 128) : undefined;
          const message =
            typeof errObj.message === "string"
              ? this.scrubSecret(errObj.message, apiKey).slice(0, 400)
              : "Upstream Anthropic SSE emitted an error event.";
          streamError = {
            httpStatus: mapAnthropicErrorStatus(rawCode, 502),
            code,
            message,
          };
          return true;
        }

        if (eventType === "ping") {
          return false;
        }

        if (eventType === "message_start") {
          sawValidEvent = true;
          const msg = isPlainObject(parsed.message) ? parsed.message : undefined;
          if (typeof msg?.id === "string" && msg.id) responseId = msg.id;
          if (typeof msg?.model === "string" && msg.model) responseModel = msg.model;
          const usage = isPlainObject(msg?.usage) ? msg.usage : undefined;
          if (typeof usage?.input_tokens === "number" && Number.isFinite(usage.input_tokens)) {
            promptTokens = Math.max(0, Math.floor(usage.input_tokens));
          }
          if (typeof usage?.output_tokens === "number" && Number.isFinite(usage.output_tokens)) {
            completionTokens = Math.max(completionTokens, Math.floor(usage.output_tokens));
          }
          return false;
        }

        if (eventType === "content_block_start") {
          sawValidEvent = true;
          const blockIdx = typeof parsed.index === "number" ? parsed.index : -1;
          const cb = isPlainObject(parsed.content_block) ? parsed.content_block : undefined;
          if (cb?.type === "text" && typeof cb.text === "string" && cb.text.length > 0) {
            ensureStarted();
            textParts.push(cb.text);
            callbacks.onDelta(cb.text);
          } else if (cb?.type === "tool_use" && typeof cb.name === "string") {
            ensureStarted();
            const toolIndex = nextToolIndex;
            nextToolIndex += 1;
            const id =
              typeof cb.id === "string" && cb.id
                ? cb.id
                : `toolu_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
            const initialArgs =
              isPlainObject(cb.input) && Object.keys(cb.input).length > 0
                ? JSON.stringify(cb.input)
                : "";
            blockToTool.set(blockIdx, {
              toolIndex,
              id,
              name: cb.name,
              arguments: initialArgs,
            });
            callbacks.onToolCallDelta?.({
              index: toolIndex,
              id,
              name: cb.name,
              arguments: initialArgs,
            });
          }
          return false;
        }

        if (eventType === "content_block_delta") {
          sawValidEvent = true;
          const blockIdx = typeof parsed.index === "number" ? parsed.index : -1;
          const delta = isPlainObject(parsed.delta) ? parsed.delta : undefined;
          if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
            ensureStarted();
            textParts.push(delta.text);
            callbacks.onDelta(delta.text);
          } else if (
            delta?.type === "input_json_delta" &&
            typeof delta.partial_json === "string" &&
            delta.partial_json
          ) {
            const toolEntry = blockToTool.get(blockIdx);
            if (toolEntry) {
              ensureStarted();
              toolEntry.arguments += delta.partial_json;
              callbacks.onToolCallDelta?.({
                index: toolEntry.toolIndex,
                arguments: delta.partial_json,
              });
            }
          }
          return false;
        }

        if (eventType === "content_block_stop") {
          sawValidEvent = true;
          return false;
        }

        if (eventType === "message_delta") {
          sawValidEvent = true;
          const delta = isPlainObject(parsed.delta) ? parsed.delta : undefined;
          if (typeof delta?.stop_reason === "string" && delta.stop_reason) {
            rawStopReason = delta.stop_reason;
          }
          if (typeof delta?.stop_sequence === "string" && delta.stop_sequence.length > 0) {
            stopSequence = delta.stop_sequence;
          }
          const usage = isPlainObject(parsed.usage) ? parsed.usage : undefined;
          if (typeof usage?.input_tokens === "number" && Number.isFinite(usage.input_tokens)) {
            promptTokens = Math.max(promptTokens, Math.floor(usage.input_tokens));
          }
          if (typeof usage?.output_tokens === "number" && Number.isFinite(usage.output_tokens)) {
            completionTokens = Math.max(completionTokens, Math.floor(usage.output_tokens));
          }
          return false;
        }

        if (eventType === "message_stop") {
          sawValidEvent = true;
          sawMessageStop = true;
          return true;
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
        const err = streamError as { httpStatus: number; code?: string; message: string };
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

      if (!sawValidEvent) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            modelId: request.model,
            message: "Upstream Anthropic SSE ended without any valid message events.",
          },
        };
      }

      if (!sawMessageStop && !rawStopReason) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            modelId: request.model,
            message:
              "Upstream Anthropic SSE stream ended prematurely (no message_stop or stop_reason).",
          },
        };
      }

      const content = textParts.join("");
      const toolCalls: ToolCall[] | undefined =
        blockToTool.size > 0
          ? [...blockToTool.values()]
              .sort((a, b) => a.toolIndex - b.toolIndex)
              .map(({ id, name, arguments: args }) => ({
                id,
                name,
                arguments: args || "{}",
              }))
          : undefined;

      ensureStarted();

      const finalPrompt =
        promptTokens ||
        Math.max(1, Math.ceil(request.messages.reduce((s, m) => s + m.content.length, 0) / 4));
      const finalCompletion = completionTokens || Math.max(1, Math.ceil(content.length / 4));

      const response: CompletionResponse = {
        id: responseId,
        model: responseModel,
        content,
        finishReason: mapStopReasonToFinishReason(rawStopReason, toolCalls),
        ...(stopSequence !== undefined ? { stopSequence } : {}),
        ...(toolCalls ? { toolCalls } : {}),
        usage: {
          promptTokens: finalPrompt,
          completionTokens: finalCompletion,
          totalTokens: finalPrompt + finalCompletion,
        },
        ...(rateMeta.snapshot ? { updatedQuota: rateMeta.snapshot } : {}),
      };
      callbacks.onDone?.(response);
      return { ok: true, response };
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
        const midStream = !timeoutReason.startsWith("no response");
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            ...(midStream ? { httpStatus: 504 } : {}),
            modelId: request.model,
            message: `Upstream Anthropic stream timed out from ${targetUrl}: ${timeoutReason}.`,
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
          message: `Network error streaming from ${targetUrl}: ${message}`,
        },
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (durationTimer) clearTimeout(durationTimer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
