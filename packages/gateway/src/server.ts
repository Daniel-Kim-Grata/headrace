import { createHash, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionMessage,
} from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  type HostCapabilities,
  type QuotaSnapshot,
  type RadarReport,
  RequestPacer,
  type RoutingPreset,
  type RoutingRequest,
  type TaskClass,
  type TaskWeight,
  type TrustTier,
  UNAVAILABLE_HEALTH_STATES,
  WORKFLOW_PACKS,
  type WorkflowPackId,
  buildSpilloverLedgerEntry,
  composeGoal,
  computeAccountSpilloverUrgency,
  createDemoPool,
  effectiveHealthState,
  listWorkflowPacks,
  probeHostCapabilities,
  routeTask,
  scanStalledSessions,
  summarizePoolSpillover,
  summarizeStoreLedger,
} from "@headrace/core";
import { renderDashboardHtml } from "./dashboard.js";
import { handleMcpJsonRpcRequest, projectSafeComposedPlan } from "./mcp.js";

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9._-]{1,96}$/;

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const MAX_STICKY_SESSIONS = 1000;
const MAX_SESSION_ID_LENGTH = 128;
const PROBE_CACHE_TTL_MS = 30_000;
const RADAR_CACHE_TTL_MS = 15_000;

const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

const VALID_TASK_CLASSES = new Set<TaskClass>([
  "architecture_planning",
  "backend_implementation",
  "frontend_ui_design",
  "bug_triage_debugging",
  "adversarial_code_review",
  "browser_e2e_qa",
  "mobile_qa",
  "multimodal_creative_review",
  "copy_and_scriptwriting",
  "quant_math_modeling",
  "fast_indexing_grep",
]);

const VALID_PRESETS = new Set<RoutingPreset>([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);

const VALID_WEIGHTS = new Set<TaskWeight>(["light", "medium", "heavy"]);
const VALID_TRUST_TIERS = new Set<TrustTier>(["public", "private", "regulated"]);
const VALID_MESSAGE_ROLES = new Set<CompletionMessage["role"]>([
  "system",
  "user",
  "assistant",
  "tool",
]);

export interface GatewayOptions {
  host?: string;
  port?: number;
  headraceHome?: string;
  accounts?: AccountRecord[];
  adapters?: AdapterRegistry;
  authBroker?: AuthBroker;
  pacer?: RequestPacer;
  /** Optional custom Session Radar roots (useful for testing or custom tool homes). */
  radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  /** Optional Bearer/API token required when binding non-loopback or when configured. */
  authToken?: string;
  /** Optional deterministic clock provider for tests. */
  nowMs?: () => number;
}

export interface RunningGateway {
  server: http.Server;
  url: string;
  port: number;
  host: string;
  accounts: AccountRecord[];
  authBroker: AuthBroker;
  close(): Promise<void>;
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  return LOOPBACK_BIND_HOSTS.has(normalized);
}

function constantTimeSecretEqual(supplied: string, expected: string): boolean {
  const a = createHash("sha256").update(supplied, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function verifyRequestAuthToken(req: IncomingMessage, expectedToken: string): boolean {
  const rawAuth =
    typeof req.headers.authorization === "string" && req.headers.authorization.trim().length > 0
      ? req.headers.authorization.trim()
      : undefined;
  const rawApiKey =
    typeof req.headers["x-api-key"] === "string" && req.headers["x-api-key"].trim().length > 0
      ? req.headers["x-api-key"].trim()
      : undefined;

  let bearerOk: boolean | undefined;
  if (rawAuth !== undefined) {
    const match = /^bearer\s+(\S+)$/i.exec(rawAuth);
    bearerOk = match?.[1] ? constantTimeSecretEqual(match[1], expectedToken) : false;
  }

  let apiKeyOk: boolean | undefined;
  if (rawApiKey !== undefined) {
    apiKeyOk = constantTimeSecretEqual(rawApiKey, expectedToken);
  }

  // If both headers are present and disagree, fail closed.
  if (bearerOk !== undefined && apiKeyOk !== undefined) {
    return bearerOk && apiKeyOk;
  }
  return bearerOk === true || apiKeyOk === true;
}

function assertLoopbackAndOriginSafety(
  req: IncomingMessage,
  bindHost: string,
  actualPort: number,
  authToken?: string,
): void {
  if (authToken) {
    if (!verifyRequestAuthToken(req, authToken)) {
      throw httpError(401, "Missing or invalid gateway authentication token.");
    }
  }

  if (isLoopbackHost(bindHost)) {
    const allowedHosts = new Set([
      `127.0.0.1:${actualPort}`,
      `localhost:${actualPort}`,
      `[::1]:${actualPort}`,
      "127.0.0.1",
      "localhost",
      "[::1]",
    ]);
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host.toLowerCase() : "";
    if (!hostHeader || !allowedHosts.has(hostHeader)) {
      throw httpError(403, "Forbidden Host header (DNS rebinding guard).");
    }

    const originHeader =
      typeof req.headers.origin === "string" ? req.headers.origin.toLowerCase() : undefined;
    if (originHeader) {
      const allowedOrigins = new Set([
        `http://127.0.0.1:${actualPort}`,
        `http://localhost:${actualPort}`,
        `http://[::1]:${actualPort}`,
      ]);
      if (!allowedOrigins.has(originHeader)) {
        throw httpError(403, "Forbidden cross-origin request.");
      }
    }

    const fetchSite =
      typeof req.headers["sec-fetch-site"] === "string"
        ? req.headers["sec-fetch-site"].toLowerCase()
        : undefined;
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      throw httpError(403, "Forbidden cross-site browser request.");
    }
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType =
    typeof req.headers["content-type"] === "string"
      ? req.headers["content-type"].toLowerCase()
      : "";
  const mediaType = contentType.split(";")[0]?.trim() ?? "";
  if (mediaType !== "application/json") {
    throw httpError(415, "Content-Type must be application/json.");
  }

  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw httpError(413, "Request body exceeds 1 MiB limit.");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected JSON object payload.");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw httpError(400, `Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function parseStrictEnum<T extends string>(
  raw: unknown,
  valid: ReadonlySet<T>,
  fieldName: string,
  fallback: T,
): T {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !valid.has(raw as T)) {
    throw httpError(400, `Invalid '${fieldName}': expected one of [${[...valid].join(", ")}].`);
  }
  return raw as T;
}

function parseStrictOptionalBoolHeader(
  raw: string | string[] | undefined,
  headerName: string,
): boolean {
  if (raw === undefined) return false;
  if (typeof raw !== "string") {
    throw httpError(400, `Duplicate or malformed header '${headerName}'.`);
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw httpError(400, `Invalid header '${headerName}': expected 'true' or 'false'.`);
}

function parseStrictOptionalBoolField(raw: unknown, fieldName: string): boolean {
  if (raw === undefined) return false;
  if (typeof raw !== "boolean") {
    throw httpError(400, `Field '${fieldName}' must be a boolean.`);
  }
  return raw;
}

function parseStrictHeaderEnum<T extends string>(
  raw: string | string[] | undefined,
  valid: ReadonlySet<T>,
  headerName: string,
  fallback: T,
): T {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !valid.has(raw as T)) {
    throw httpError(
      400,
      `Invalid header '${headerName}': expected one of [${[...valid].join(", ")}].`,
    );
  }
  return raw as T;
}

function mergeQuotaSnapshot(existing: QuotaSnapshot, incoming: QuotaSnapshot): QuotaSnapshot {
  const byKind = new Map(existing.windows.map((w) => [w.kind, w]));
  for (const w of incoming.windows) {
    byKind.set(w.kind, w);
  }
  return {
    capturedAt: incoming.capturedAt,
    source: incoming.source,
    limitReached: incoming.limitReached ?? existing.limitReached,
    windows: [...byKind.values()],
  };
}

function setStickySession(map: Map<string, string>, sessionId: string, accountId: string): void {
  if (sessionId.length > MAX_SESSION_ID_LENGTH) return;
  if (map.has(sessionId)) {
    map.delete(sessionId);
  }
  map.set(sessionId, accountId);
  if (map.size > MAX_STICKY_SESSIONS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

function mapOpenAiErrorType(statusCode: number): string {
  if (statusCode === 401) return "authentication_error";
  if (statusCode === 403) return "permission_error";
  if (statusCode === 404) return "not_found_error";
  if (statusCode === 429) return "rate_limit_error";
  if (statusCode >= 500) return "server_error";
  return "invalid_request_error";
}

function mapAnthropicErrorType(statusCode: number): string {
  if (statusCode === 401) return "authentication_error";
  if (statusCode === 403) return "permission_error";
  if (statusCode === 404) return "not_found_error";
  if (statusCode === 413) return "request_too_large";
  if (statusCode === 429) return "rate_limit_error";
  if (statusCode === 503 || statusCode === 529) return "overloaded_error";
  if (statusCode >= 500) return "api_error";
  return "invalid_request_error";
}

function inferTaskClassFromMessages(messages: CompletionMessage[]): TaskClass {
  const joined = messages
    .map((m) => m.content)
    .join(" ")
    .toLowerCase();
  if (joined.includes("review") && (joined.includes("diff") || joined.includes("security"))) {
    return "adversarial_code_review";
  }
  if (joined.includes("playwright") || joined.includes("browser") || joined.includes("e2e")) {
    return "browser_e2e_qa";
  }
  if (joined.includes("ios") || joined.includes("android") || joined.includes("simulator")) {
    return "mobile_qa";
  }
  if (joined.includes("video") || joined.includes("audio") || joined.includes("frame")) {
    return "multimodal_creative_review";
  }
  if (joined.includes("css") || joined.includes("react") || joined.includes("frontend")) {
    return "frontend_ui_design";
  }
  if (joined.includes("architect") || joined.includes("rfc") || joined.includes("design doc")) {
    return "architecture_planning";
  }
  return "backend_implementation";
}

function sanitizeHeaderValue(value: string): string {
  return value
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function projectSafeAccount(account: AccountRecord) {
  return {
    id: account.id,
    label: account.label,
    provider: account.provider,
    planName: account.planName,
    billingKind: account.billingKind,
    adapterKind: account.adapterKind,
    models: account.models,
    unsupportedModels: account.unsupportedModels,
    maxConcurrency: account.maxConcurrency,
    activeTasks: account.activeTasks,
    zeroDataRetention: account.zeroDataRetention,
    allowedTrustTiers: account.allowedTrustTiers,
    health: account.health,
    reliabilityScore: account.reliabilityScore,
    cooldownUntil: account.cooldownUntil,
    quota: account.quota,
  };
}

function extractAnthropicTextContent(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw httpError(
      400,
      "Anthropic message content must be a string or a non-empty array of content blocks.",
    );
  }

  const parts: string[] = [];
  for (const block of raw) {
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      throw httpError(400, "Each Anthropic content block must be an object with a 'type' field.");
    }
    const type = (block as { type?: unknown }).type;
    if (type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text !== "string") {
        throw httpError(400, "Anthropic 'text' content block must include string 'text'.");
      }
      parts.push(text);
    } else if (type === "tool_result") {
      const content = (block as { content?: unknown }).content;
      const toolId =
        typeof (block as { tool_use_id?: unknown }).tool_use_id === "string"
          ? (block as { tool_use_id: string }).tool_use_id
          : "unknown";
      const serialized = typeof content === "string" ? content : JSON.stringify(content ?? "");
      parts.push(`[tool_result:${toolId}] ${serialized}`);
    } else if (type === "tool_use") {
      const name =
        typeof (block as { name?: unknown }).name === "string"
          ? (block as { name: string }).name
          : "unknown";
      parts.push(
        `[tool_use:${name}] ${JSON.stringify((block as { input?: unknown }).input ?? {})}`,
      );
    } else {
      throw httpError(
        400,
        `Unsupported Anthropic content block type '${String(type)}' in v0.3.0 (supported: text, tool_use, tool_result).`,
      );
    }
  }
  return parts.join("\n");
}

function parseAnthropicMessagesBody(body: Record<string, unknown>): {
  messages: CompletionMessage[];
  requestedModel?: string;
  temperature?: number;
  maxTokens?: number;
  stream: boolean;
} {
  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    throw httpError(400, "Field 'stream' must be a boolean.");
  }
  const stream = body.stream === true;

  const messages: CompletionMessage[] = [];
  if (body.system !== undefined) {
    const sysText = extractAnthropicTextContent(body.system);
    if (sysText.trim()) {
      messages.push({ role: "system", content: sysText });
    }
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw httpError(400, "Field 'messages' must be a non-empty array.");
  }

  for (const rawMsg of body.messages) {
    if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) {
      throw httpError(400, "Each Anthropic message must be an object.");
    }
    const role = (rawMsg as { role?: unknown }).role;
    if (role !== "user" && role !== "assistant") {
      throw httpError(400, "Anthropic message role must be 'user' or 'assistant'.");
    }
    const text = extractAnthropicTextContent((rawMsg as { content?: unknown }).content);
    messages.push({ role, content: text });
  }

  let temperature: number | undefined;
  if (body.temperature !== undefined) {
    if (
      typeof body.temperature !== "number" ||
      !Number.isFinite(body.temperature) ||
      body.temperature < 0 ||
      body.temperature > 1
    ) {
      throw httpError(400, "Field 'temperature' must be a finite number in [0, 1].");
    }
    temperature = body.temperature;
  }

  let maxTokens: number | undefined;
  if (body.max_tokens !== undefined) {
    if (
      typeof body.max_tokens !== "number" ||
      !Number.isInteger(body.max_tokens) ||
      body.max_tokens <= 0
    ) {
      throw httpError(400, "Field 'max_tokens' must be a positive integer.");
    }
    maxTokens = body.max_tokens;
  }

  const requestedModel =
    typeof body.model === "string" && body.model !== "auto" ? body.model : undefined;

  return { messages, requestedModel, temperature, maxTokens, stream };
}

/**
 * Starts the local-first Headrace OpenAI + Anthropic compatible HTTP gateway
 * and Control Plane. Binds strictly to 127.0.0.1 by default, guards against DNS
 * rebinding and CSRF, and refuses non-loopback binding unless an auth token is set.
 */
export async function startGateway(options: GatewayOptions = {}): Promise<RunningGateway> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 7842;

  if (options.authToken !== undefined && !options.authToken.trim()) {
    throw new Error("Gateway authToken cannot be empty or whitespace-only.");
  }
  const envToken = process.env.HEADRACE_GATEWAY_TOKEN?.trim();
  const authToken =
    options.authToken?.trim() || (envToken && envToken.length > 0 ? envToken : undefined);

  if (!isLoopbackHost(host) && !authToken) {
    throw new Error(
      `Refusing to bind Headrace gateway to non-loopback host '${host}' without an authToken or HEADRACE_GATEWAY_TOKEN.`,
    );
  }

  const store = new HeadraceStore(options.headraceHome);
  const nowFn = options.nowMs ?? (() => Date.now());
  const authBroker = options.authBroker ?? new AuthBroker({ lockDir: store.locksDir });
  const adapters =
    options.adapters ?? new AdapterRegistry(undefined, { headraceHome: options.headraceHome });
  const pacer = options.pacer ?? new RequestPacer();

  const loaded = options.accounts ?? store.loadPool();
  const accounts: AccountRecord[] = loaded.length > 0 ? loaded : createDemoPool(nowFn());
  const stickySessions = new Map<string, string>();

  let cachedProbe: { value: HostCapabilities; expiresAt: number } | null = null;
  let probeInFlight: Promise<HostCapabilities> | null = null;
  let cachedRadar: { value: RadarReport; expiresAt: number } | null = null;
  let actualPort = port;

  const getCachedProbe = async (nowMs: number): Promise<HostCapabilities> => {
    if (cachedProbe && cachedProbe.expiresAt > nowMs) {
      return cachedProbe.value;
    }
    if (!probeInFlight) {
      probeInFlight = probeHostCapabilities()
        .then((caps) => {
          cachedProbe = { value: caps, expiresAt: nowFn() + PROBE_CACHE_TTL_MS };
          return caps;
        })
        .finally(() => {
          probeInFlight = null;
        });
    }
    return probeInFlight;
  };

  const getCachedRadar = (nowMs: number): RadarReport => {
    if (cachedRadar && cachedRadar.expiresAt > nowMs) {
      return cachedRadar.value;
    }
    authBroker.reconcileClock(accounts, nowMs);
    const report = scanStalledSessions(accounts, {
      nowMs,
      scanRoots: options.radarScanRoots,
      routerOptions: {
        observations: store.loadObservations(),
        providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
      },
    });
    cachedRadar = { value: report, expiresAt: nowMs + RADAR_CACHE_TTL_MS };
    return report;
  };

  async function executeRoutedCompletion(params: {
    req: IncomingMessage;
    res: ServerResponse;
    protocol: "openai" | "anthropic";
    messages: CompletionMessage[];
    requestedModel?: string;
    temperature?: number;
    maxTokens?: number;
    stream?: boolean;
    includeUsageInStream?: boolean;
  }): Promise<void> {
    const {
      req,
      res,
      protocol,
      messages,
      requestedModel,
      temperature,
      maxTokens,
      stream = false,
      includeUsageInStream = false,
    } = params;

    const taskClass = parseStrictHeaderEnum(
      req.headers["x-headrace-task-class"],
      VALID_TASK_CLASSES,
      "x-headrace-task-class",
      inferTaskClassFromMessages(messages),
    );
    const preset = parseStrictHeaderEnum(
      req.headers["x-headrace-preset"],
      VALID_PRESETS,
      "x-headrace-preset",
      "balanced",
    );
    const weight = parseStrictHeaderEnum(
      req.headers["x-headrace-weight"],
      VALID_WEIGHTS,
      "x-headrace-weight",
      "medium",
    );
    const trustTier = parseStrictHeaderEnum(
      req.headers["x-headrace-trust-tier"],
      VALID_TRUST_TIERS,
      "x-headrace-trust-tier",
      "private",
    );
    const requireZeroDataRetention = parseStrictOptionalBoolHeader(
      req.headers["x-headrace-zero-retention"],
      "x-headrace-zero-retention",
    );
    const requireModel = parseStrictOptionalBoolHeader(
      req.headers["x-headrace-require-model"],
      "x-headrace-require-model",
    );

    const sessionId =
      typeof req.headers["x-headrace-session-id"] === "string"
        ? req.headers["x-headrace-session-id"].slice(0, MAX_SESSION_ID_LENGTH)
        : undefined;

    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once("close", onClientClose);

    const attemptedAccounts: string[] = [];
    const totalModels = accounts.reduce((acc, a) => acc + Math.max(1, a.models.length), 0);
    const maxAttempts = Math.max(1, Math.min(totalModels, 10));
    let lastErrorMessage = "No eligible account available in pool.";

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (abortController.signal.aborted) {
          return;
        }
        const tickNow = nowFn();
        authBroker.reconcileClock(accounts, tickNow);

        const decision = routeTask(
          accounts,
          {
            promptSummary: messages[messages.length - 1]?.content.slice(0, 120) ?? "",
            taskClass,
            preset,
            weight,
            trustTier,
            requireZeroDataRetention,
            preferredModel: requestedModel,
            requireModel,
            sessionId,
            stickyAccountId: sessionId ? stickySessions.get(sessionId) : undefined,
            excludeAccountIds: attemptedAccounts,
          },
          {
            nowMs: tickNow,
            observations: store.loadObservations(),
            providerHealthMultipliers: authBroker.getProviderHealthMultipliers(tickNow),
          },
        );

        if (!decision.selected) {
          lastErrorMessage = decision.explanation;
          break;
        }

        const selected = decision.selected;
        const account = accounts.find((a) => a.id === selected.accountId);
        if (!account) break;

        // Reserve concurrency slot synchronously BEFORE awaiting RequestPacer
        // so concurrent bursts can never bypass maxConcurrency.
        account.activeTasks += 1;
        let result: AdapterExecutionResult | null = null;
        let skippedAfterWake = false;
        let sseCommitted = false;
        let streamMetaId = `chatcmpl_${attempt}`;
        let streamMetaModel = selected.modelId;
        const streamCreatedSec = Math.floor(tickNow / 1000);
        const attemptHeadraceHeaders = {
          "x-headrace-account": sanitizeHeaderValue(account.id),
          "x-headrace-model": sanitizeHeaderValue(selected.modelId),
          "x-headrace-attempts": String(attempt),
          "x-headrace-score": selected.breakdown.totalScore.toFixed(3),
          "x-headrace-reason": sanitizeHeaderValue(decision.explanation),
        };

        const commitSseHeaders = (meta: { id: string; model: string }) => {
          if (sseCommitted || res.writableEnded) return;
          sseCommitted = true;
          streamMetaId = meta.id;
          streamMetaModel = meta.model;
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-content-type-options": "nosniff",
            ...attemptHeadraceHeaders,
          });
          if (protocol === "anthropic") {
            const msgId = meta.id.replace(/^chatcmpl_/, "msg_");
            res.write(
              `event: message_start\ndata: ${JSON.stringify({
                type: "message_start",
                message: {
                  id: msgId,
                  type: "message",
                  role: "assistant",
                  model: meta.model,
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 0, output_tokens: 0 },
                },
              })}\n\n`,
            );
            res.write(
              `event: content_block_start\ndata: ${JSON.stringify({
                type: "content_block_start",
                index: 0,
                content_block: { type: "text", text: "" },
              })}\n\n`,
            );
          } else {
            res.write(
              `data: ${JSON.stringify({
                id: meta.id,
                object: "chat.completion.chunk",
                created: streamCreatedSec,
                model: meta.model,
                choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
              })}\n\n`,
            );
          }
        };

        try {
          let pacingFailure: string | null = null;
          try {
            await pacer.waitForSlot(account, abortController.signal);
          } catch (pacerErr) {
            if (abortController.signal.aborted) {
              // Client disconnected; there is no one left to respond to.
              return;
            }
            // Pacer was reset (or failed) while the client is still connected: retry the
            // route within maxAttempts so the request always ends in a response.
            pacingFailure = pacerErr instanceof Error ? pacerErr.message : String(pacerErr);
          }

          if (abortController.signal.aborted) {
            return;
          }

          const wakeNow = nowFn();
          if (pacingFailure !== null) {
            skippedAfterWake = true;
            lastErrorMessage = `Pacing slot unavailable for account '${account.id}': ${pacingFailure}`;
          } else if (UNAVAILABLE_HEALTH_STATES.has(effectiveHealthState(account, wakeNow))) {
            skippedAfterWake = true;
            attemptedAccounts.push(account.id);
          } else {
            try {
              const reqPayload = {
                model: selected.modelId,
                messages,
                temperature,
                maxTokens,
              };
              if (stream) {
                result = await adapters.completeStream(
                  account,
                  reqPayload,
                  {
                    onStart: (meta) => commitSseHeaders(meta),
                    onDelta: (delta) => {
                      if (res.writableEnded || abortController.signal.aborted) return;
                      commitSseHeaders({ id: streamMetaId, model: streamMetaModel });
                      if (protocol === "anthropic") {
                        res.write(
                          `event: content_block_delta\ndata: ${JSON.stringify({
                            type: "content_block_delta",
                            index: 0,
                            delta: { type: "text_delta", text: delta },
                          })}\n\n`,
                        );
                      } else {
                        res.write(
                          `data: ${JSON.stringify({
                            id: streamMetaId,
                            object: "chat.completion.chunk",
                            created: streamCreatedSec,
                            model: streamMetaModel,
                            choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
                          })}\n\n`,
                        );
                      }
                    },
                  },
                  abortController.signal,
                );
              } else {
                result = await adapters.complete(account, reqPayload, abortController.signal);
              }
            } catch (adapterErr) {
              result = {
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  modelId: selected.modelId,
                  message: adapterErr instanceof Error ? adapterErr.message : String(adapterErr),
                },
              };
            }
          }
        } finally {
          account.activeTasks = Math.max(0, account.activeTasks - 1);
        }

        if (skippedAfterWake || !result) {
          continue;
        }

        const completedNow = nowFn();

        if (result.ok) {
          authBroker.recordSuccess(account, completedNow);
          if (result.response.updatedQuota) {
            account.quota = mergeQuotaSnapshot(account.quota, result.response.updatedQuota);
          }
          if (sessionId) {
            setStickySession(stickySessions, sessionId, account.id);
          }
          try {
            store.appendAudit({
              timestamp: new Date(completedNow).toISOString(),
              kind: "route",
              summary: decision.explanation,
              payload: {
                protocol,
                stream,
                accountId: account.id,
                modelId: selected.modelId,
                attempt,
                taskClass,
                score: selected.breakdown.totalScore,
              },
            });
            store.appendLedgerEntry(
              buildSpilloverLedgerEntry({
                account,
                modelId: selected.modelId,
                taskClass,
                promptTokens: result.response.usage.promptTokens,
                completionTokens: result.response.usage.completionTokens,
                nowMs: completedNow,
              }),
            );
          } catch {
            // Telemetry persistence failure must never hang an already-committed SSE response.
          }

          if (stream) {
            commitSseHeaders({ id: result.response.id, model: result.response.model });
            if (!res.writableEnded) {
              if (protocol === "anthropic") {
                const stopReason =
                  result.response.finishReason === "length"
                    ? "max_tokens"
                    : result.response.finishReason === "tool_calls"
                      ? "tool_use"
                      : "end_turn";
                res.write(
                  `event: content_block_stop\ndata: ${JSON.stringify({
                    type: "content_block_stop",
                    index: 0,
                  })}\n\n`,
                );
                res.write(
                  `event: message_delta\ndata: ${JSON.stringify({
                    type: "message_delta",
                    delta: { stop_reason: stopReason, stop_sequence: null },
                    // input_tokens is only known after the upstream finishes, so it is
                    // reported here rather than in message_start.
                    usage: {
                      input_tokens: result.response.usage.promptTokens,
                      output_tokens: result.response.usage.completionTokens,
                    },
                  })}\n\n`,
                );
                res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
              } else {
                res.write(
                  `data: ${JSON.stringify({
                    id: result.response.id,
                    object: "chat.completion.chunk",
                    created: streamCreatedSec,
                    model: result.response.model,
                    choices: [{ index: 0, delta: {}, finish_reason: result.response.finishReason }],
                  })}\n\n`,
                );
                if (includeUsageInStream) {
                  res.write(
                    `data: ${JSON.stringify({
                      id: result.response.id,
                      object: "chat.completion.chunk",
                      created: streamCreatedSec,
                      model: result.response.model,
                      choices: [],
                      usage: {
                        prompt_tokens: result.response.usage.promptTokens,
                        completion_tokens: result.response.usage.completionTokens,
                        total_tokens: result.response.usage.totalTokens,
                      },
                    })}\n\n`,
                  );
                }
                res.write("data: [DONE]\n\n");
              }
              res.end();
            }
            return;
          }

          const headraceHeaders = attemptHeadraceHeaders;

          if (protocol === "anthropic") {
            const stopReason =
              result.response.finishReason === "length"
                ? "max_tokens"
                : result.response.finishReason === "tool_calls"
                  ? "tool_use"
                  : "end_turn";
            const contentBlocks =
              result.response.content.length > 0
                ? [{ type: "text", text: result.response.content }]
                : [];
            sendJson(
              res,
              200,
              {
                id: result.response.id.replace(/^chatcmpl_/, "msg_"),
                type: "message",
                role: "assistant",
                model: result.response.model,
                content: contentBlocks,
                stop_reason: stopReason,
                stop_sequence: null,
                usage: {
                  input_tokens: result.response.usage.promptTokens,
                  output_tokens: result.response.usage.completionTokens,
                },
                headrace: {
                  accountId: account.id,
                  accountLabel: account.label,
                  provider: account.provider,
                  modelId: selected.modelId,
                  attempts: attempt,
                  score: selected.breakdown,
                  explanation: decision.explanation,
                },
              },
              headraceHeaders,
            );
            return;
          }

          sendJson(
            res,
            200,
            {
              id: result.response.id,
              object: "chat.completion",
              created: Math.floor(completedNow / 1000),
              model: result.response.model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: result.response.content,
                  },
                  finish_reason: result.response.finishReason,
                },
              ],
              usage: {
                prompt_tokens: result.response.usage.promptTokens,
                completion_tokens: result.response.usage.completionTokens,
                total_tokens: result.response.usage.totalTokens,
              },
              headrace: {
                accountId: account.id,
                accountLabel: account.label,
                provider: account.provider,
                modelId: selected.modelId,
                attempts: attempt,
                score: selected.breakdown,
                explanation: decision.explanation,
              },
            },
            headraceHeaders,
          );
          return;
        }

        if (result.error.aborted || abortController.signal.aborted) {
          if (sseCommitted && !res.writableEnded) res.end();
          return;
        }

        const failover = authBroker.recordError(
          account,
          { ...result.error, modelId: result.error.modelId ?? selected.modelId },
          completedNow,
        );
        lastErrorMessage = failover.summary;
        try {
          store.appendAudit({
            timestamp: new Date(completedNow).toISOString(),
            kind: "failover",
            summary: failover.summary,
            payload: {
              protocol,
              stream,
              midStream: sseCommitted,
              accountId: account.id,
              errorClass: failover.errorClass,
              action: failover.action,
              attempt,
            },
          });
        } catch {
          // Audit write failure must never hang a committed SSE stream.
        }

        // Once SSE headers/deltas are committed to the client, never failover or rewrite headers.
        if (sseCommitted) {
          if (!res.writableEnded) {
            res.write(
              `event: error\ndata: ${JSON.stringify({
                type: "error",
                error: { type: "stream_interrupted", message: failover.summary },
              })}\n\n`,
            );
            res.end();
          }
          return;
        }

        if (failover.action === "compact_or_fail_fast") {
          sendJson(res, 400, {
            type: "error",
            error: {
              message: result.error.message,
              type: "invalid_request_error",
              headrace_action: failover.action,
            },
          });
          return;
        }

        if (failover.action !== "reroute_capable_model") {
          attemptedAccounts.push(account.id);
        }
      }
    } finally {
      res.removeListener("close", onClientClose);
    }

    sendJson(res, 503, {
      type: "error",
      error: {
        message: `Headrace exhausted all eligible accounts (${attemptedAccounts.length} accounts excluded): ${lastErrorMessage}`,
        type: protocol === "anthropic" ? "overloaded_error" : "pool_exhausted",
        attempted_accounts: attemptedAccounts,
      },
    });
  }

  const server = http.createServer(async (req, res) => {
    let isAnthropicPath = false;
    let isOpenAiPath = false;
    try {
      const url = new URL(req.url ?? "/", `http://${formatHostForUrl(host)}:${actualPort}`);
      isAnthropicPath = url.pathname === "/v1/messages" || url.pathname.startsWith("/v1/messages/");
      isOpenAiPath = url.pathname.startsWith("/v1/") && !isAnthropicPath;

      assertLoopbackAndOriginSafety(req, host, actualPort, authToken);

      const method = (req.method ?? "GET").toUpperCase();
      const nowMs = nowFn();

      if (method === "GET" && url.pathname === "/") {
        const html = renderDashboardHtml();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "referrer-policy": "no-referrer",
          "content-security-policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && url.pathname === "/health") {
        authBroker.reconcileClock(accounts, nowMs);
        sendJson(res, 200, {
          status: "ok",
          service: "headrace-gateway",
          version: "0.3.0",
          accounts: accounts.length,
          summary: summarizePoolSpillover(accounts, nowMs),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/v1/models") {
        authBroker.reconcileClock(accounts, nowMs);
        const modelIds = new Set<string>(["auto"]);
        for (const acc of accounts) {
          const unsupported = new Set(acc.unsupportedModels ?? []);
          for (const m of acc.models) {
            if (!unsupported.has(m)) modelIds.add(m);
          }
        }
        sendJson(res, 200, {
          object: "list",
          data: [...modelIds].map((id) => ({
            id,
            object: "model",
            owned_by: id === "auto" ? "headrace" : "pooled-provider",
          })),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/pool/status") {
        const transitions = authBroker.reconcileClock(accounts, nowMs);
        const enriched = accounts.map((account) => {
          const spillover = computeAccountSpilloverUrgency(account, nowMs);
          return {
            account: projectSafeAccount(account),
            spilloverUrgency: spillover.score,
            windowUrgencies: spillover.metrics,
          };
        });
        sendJson(res, 200, {
          transitions,
          summary: summarizePoolSpillover(accounts, nowMs),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
          accounts: enriched,
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/radar") {
        const report = getCachedRadar(nowMs);
        sendJson(res, 200, {
          scannedAt: report.scannedAt,
          scannedFiles: report.scannedFiles,
          stalledSessions: report.stalledSessions.map((s) => ({
            ...s,
            cwd: s.cwd ? path.basename(s.cwd) : undefined,
          })),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/workflows") {
        sendJson(res, 200, { packs: listWorkflowPacks() });
        return;
      }

      if (method === "GET" && url.pathname === "/api/sandboxes/probe") {
        const caps = await getCachedProbe(nowMs);
        sendJson(res, 200, caps);
        return;
      }

      if (method === "GET" && url.pathname === "/api/audit") {
        const limit = Number(url.searchParams.get("limit") ?? "50");
        sendJson(res, 200, {
          entries: store.readRecentAudit(Number.isFinite(limit) ? Math.min(limit, 200) : 50),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/savings") {
        sendJson(res, 200, summarizeStoreLedger(store, nowMs));
        return;
      }

      if (method === "GET" && url.pathname === "/api/runs") {
        const runs = store.listDagRuns(50).map((r) => ({
          runId: r.runId,
          planId: r.planId,
          goal: r.plan.goal,
          packId: r.plan.packId,
          status: r.status,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          completedStages: r.outcomes.filter((o) => o.status === "completed").length,
          totalStages: r.plan.nodes.length,
          pendingApprovalDigest: r.outcomes.find((o) => o.status === "awaiting_approval")
            ?.approvalDigest,
        }));
        sendJson(res, 200, { runs });
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/api/runs/")) {
        let rawId: string;
        try {
          rawId = decodeURIComponent(url.pathname.slice("/api/runs/".length)).trim();
        } catch {
          throw httpError(400, "Invalid URL encoding in DAG run ID.");
        }
        if (!rawId || rawId === "." || rawId === ".." || !SAFE_RUN_ID_REGEX.test(rawId)) {
          throw httpError(400, "Invalid DAG run ID.");
        }
        const run = store.loadDagRun(rawId);
        if (!run) {
          sendJson(res, 404, { error: `DAG run '${rawId}' not found.` });
          return;
        }
        sendJson(res, 200, {
          ...run,
          plan: projectSafeComposedPlan(run.plan),
        });
        return;
      }

      if ((method === "GET" || method === "DELETE") && url.pathname === "/mcp") {
        // Streamable HTTP: no server-initiated SSE stream or session teardown is offered.
        res.setHeader("allow", "POST");
        sendJson(res, 405, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Method not allowed; use POST for MCP requests." },
        });
        return;
      }

      if (method === "POST" && url.pathname === "/mcp") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (parseErr) {
          const code =
            typeof (parseErr as { statusCode?: unknown }).statusCode === "number"
              ? (parseErr as { statusCode: number }).statusCode
              : 400;
          if (code === 413) {
            sendJson(res, 413, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Request body too large." },
            });
            return;
          }
          if (code === 415) {
            sendJson(res, 415, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Content-Type must be application/json." },
            });
            return;
          }
          const errMsg = parseErr instanceof Error ? parseErr.message : "";
          const isNotObject = errMsg.toLowerCase().includes("json object");
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: isNotObject ? -32600 : -32700,
              message: isNotObject
                ? "Invalid Request: expected a JSON object."
                : "Parse error: invalid JSON.",
            },
          });
          return;
        }
        const mcpRes = handleMcpJsonRpcRequest(body, {
          accounts,
          authBroker,
          store,
          headraceHome: options.headraceHome,
          nowMs,
          getCachedRadar,
          projectSafeAccount,
        });
        if (mcpRes.response === null) {
          res.writeHead(mcpRes.statusCode);
          res.end();
        } else {
          sendJson(res, mcpRes.statusCode, mcpRes.response);
        }
        return;
      }

      if (method === "POST" && url.pathname === "/api/route/explain") {
        const body = await readJsonBody(req);
        authBroker.reconcileClock(accounts, nowMs);

        const taskClass = parseStrictEnum(
          body.taskClass,
          VALID_TASK_CLASSES,
          "taskClass",
          "backend_implementation",
        );
        const preset = parseStrictEnum(body.preset, VALID_PRESETS, "preset", "balanced");
        const weight = parseStrictEnum(body.weight, VALID_WEIGHTS, "weight", "medium");
        const trustTier = parseStrictEnum(
          body.trustTier,
          VALID_TRUST_TIERS,
          "trustTier",
          "private",
        );
        const requireZeroDataRetention = parseStrictOptionalBoolField(
          body.requireZeroDataRetention,
          "requireZeroDataRetention",
        );
        const requireModel = parseStrictOptionalBoolField(body.requireModel, "requireModel");

        const routingRequest: RoutingRequest = {
          promptSummary:
            typeof body.promptSummary === "string" ? body.promptSummary : "Route simulation",
          taskClass,
          preset,
          weight,
          trustTier,
          preferredModel:
            typeof body.preferredModel === "string" && body.preferredModel !== "auto"
              ? body.preferredModel
              : undefined,
          requireModel,
          requireZeroDataRetention,
        };

        const decision = routeTask(accounts, routingRequest, {
          nowMs,
          observations: store.loadObservations(),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
        });
        sendJson(res, 200, decision);
        return;
      }

      if (method === "POST" && url.pathname === "/api/compose") {
        const body = await readJsonBody(req);
        const goal = typeof body.goal === "string" ? body.goal.trim() : "";
        if (!goal) {
          sendJson(res, 400, { error: "Field 'goal' is required." });
          return;
        }
        let packId: WorkflowPackId | undefined;
        if (body.packId !== undefined) {
          if (typeof body.packId !== "string" || !Object.hasOwn(WORKFLOW_PACKS, body.packId)) {
            throw httpError(400, `Unknown workflow pack '${String(body.packId)}'.`);
          }
          packId = body.packId as WorkflowPackId;
        }
        const preset =
          body.preset !== undefined
            ? parseStrictEnum(body.preset, VALID_PRESETS, "preset", "balanced")
            : undefined;
        const trustTier =
          body.trustTier !== undefined
            ? parseStrictEnum(body.trustTier, VALID_TRUST_TIERS, "trustTier", "private")
            : undefined;
        const requireZeroDataRetention = parseStrictOptionalBoolField(
          body.requireZeroDataRetention,
          "requireZeroDataRetention",
        );

        authBroker.reconcileClock(accounts, nowMs);
        const plan = composeGoal(goal, accounts, {
          nowMs,
          packId,
          preset,
          trustTier,
          requireZeroDataRetention,
          headraceHome: options.headraceHome,
          observations: store.loadObservations(),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
        });
        sendJson(res, 200, projectSafeComposedPlan(plan));
        return;
      }

      if (method === "POST" && url.pathname === "/v1/chat/completions") {
        const body = await readJsonBody(req);
        if (body.stream !== undefined && typeof body.stream !== "boolean") {
          throw httpError(400, "Field 'stream' must be a boolean.");
        }
        const stream = body.stream === true;
        const includeUsageInStream = Boolean(
          body.stream_options &&
            typeof body.stream_options === "object" &&
            (body.stream_options as { include_usage?: unknown }).include_usage === true,
        );
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          sendJson(res, 400, {
            error: {
              message: "Field 'messages' must be a non-empty array.",
              type: "invalid_request_error",
            },
          });
          return;
        }

        const messages: CompletionMessage[] = [];
        for (const rawMsg of body.messages) {
          if (
            !rawMsg ||
            typeof rawMsg !== "object" ||
            typeof (rawMsg as { role?: unknown }).role !== "string" ||
            !VALID_MESSAGE_ROLES.has((rawMsg as { role: CompletionMessage["role"] }).role) ||
            typeof (rawMsg as { content?: unknown }).content !== "string"
          ) {
            throw httpError(
              400,
              "Each message must include a valid role (system|user|assistant|tool) and string content.",
            );
          }
          messages.push({
            role: (rawMsg as { role: CompletionMessage["role"] }).role,
            content: (rawMsg as { content: string }).content,
          });
        }

        let temperature: number | undefined;
        if (body.temperature !== undefined) {
          if (
            typeof body.temperature !== "number" ||
            !Number.isFinite(body.temperature) ||
            body.temperature < 0 ||
            body.temperature > 2
          ) {
            throw httpError(400, "Field 'temperature' must be a finite number in [0, 2].");
          }
          temperature = body.temperature;
        }

        let maxTokens: number | undefined;
        if (body.max_tokens !== undefined) {
          if (
            typeof body.max_tokens !== "number" ||
            !Number.isInteger(body.max_tokens) ||
            body.max_tokens <= 0
          ) {
            throw httpError(400, "Field 'max_tokens' must be a positive integer.");
          }
          maxTokens = body.max_tokens;
        }

        const requestedModel =
          typeof body.model === "string" && body.model !== "auto" ? body.model : undefined;

        await executeRoutedCompletion({
          req,
          res,
          protocol: "openai",
          messages,
          requestedModel,
          temperature,
          maxTokens,
          stream,
          includeUsageInStream,
        });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/messages") {
        const body = await readJsonBody(req);
        const parsed = parseAnthropicMessagesBody(body);
        await executeRoutedCompletion({
          req,
          res,
          protocol: "anthropic",
          messages: parsed.messages,
          requestedModel: parsed.requestedModel,
          temperature: parsed.temperature,
          maxTokens: parsed.maxTokens,
          stream: parsed.stream,
        });
        return;
      }

      if (isAnthropicPath) {
        sendJson(res, 404, {
          type: "error",
          error: { type: "not_found_error", message: `Not found: ${method} ${url.pathname}` },
        });
        return;
      }
      if (isOpenAiPath) {
        sendJson(res, 404, {
          error: { message: `Not found: ${method} ${url.pathname}`, type: "not_found_error" },
        });
        return;
      }
      sendJson(res, 404, { error: `Not found: ${method} ${url.pathname}` });
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.end();
        }
        return;
      }
      const statusCode =
        typeof (err as { statusCode?: unknown }).statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 500;
      const message =
        statusCode < 500 && err instanceof Error ? err.message : "Internal server error.";

      if (isAnthropicPath) {
        sendJson(res, statusCode, {
          type: "error",
          error: {
            type: mapAnthropicErrorType(statusCode),
            message,
          },
        });
      } else if (isOpenAiPath) {
        // OpenAI-compatible clients expect the `{ error: { message, type } }` envelope.
        sendJson(res, statusCode, {
          error: { message, type: mapOpenAiErrorType(statusCode) },
        });
      } else {
        sendJson(res, statusCode, { error: message });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  actualPort = addr.port;
  const baseUrl = `http://${formatHostForUrl(host)}:${actualPort}`;
  let closePromise: Promise<void> | null = null;

  return {
    server,
    url: baseUrl,
    port: actualPort,
    host,
    accounts,
    authBroker,
    async close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        server.closeIdleConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
          server.closeAllConnections();
        });
      })();
      return closePromise;
    },
  };
}
