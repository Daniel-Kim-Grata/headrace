import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionMessage,
  assertSafeModelId,
} from "@headrace/adapters";
import {
  type AccountBillingKind,
  type AccountHealthState,
  type AccountRecord,
  type AdapterKind,
  AuthBroker,
  type ConsolidationCompleter,
  HEADRACE_VERSION,
  HEADRACE_VIRTUAL_MODELS,
  HIVE_LEASE_MODES,
  HIVE_MEMORY_KINDS,
  HIVE_RECORD_KINDS,
  HIVE_SIGNAL_KINDS,
  HandoffSessionNotFoundError,
  HeadraceStore,
  HiveCoordinationStore,
  type HiveLeaseMode,
  type HiveMemoryKind,
  HiveMemoryStore,
  HiveNotFoundError,
  type HiveRecordKind,
  type HiveScope,
  type HiveScopeLease,
  type HiveSignal,
  type HiveSignalKind,
  type HiveSourceOrigin,
  HiveValidationError,
  type HiveVerificationStatus,
  type HiveWorkspaceSummary,
  type HostCapabilities,
  type ModelCapability,
  type ModelFamily,
  type ProviderKind,
  QuotaReservationBook,
  type QuotaSnapshot,
  QuotaTrajectoryTracker,
  type QuotaWindowKind,
  type RadarReport,
  type RefreshResult,
  RequestPacer,
  type RoutingPreset,
  type RoutingRequest,
  SPILLOVER_LEDGER_CSV_HEADER,
  type SpilloverSeriesBucketKind,
  type TaskClass,
  type TaskWeight,
  type TrustTier,
  VALID_QUOTA_WINDOW_KINDS,
  VaultLockTimeoutError,
  WORKFLOW_PACKS,
  type WorkflowPackId,
  assertSafeAccountId,
  assertSafeRecordId,
  assertSafeWorkspaceId,
  auditStoreLedger,
  buildHandoffCapsule,
  buildSpilloverLedgerEntry,
  buildSpilloverTimeSeries,
  classifyProviderError,
  composeGoal,
  computeAccountSpilloverUrgency,
  consolidateHiveMemory,
  createDemoPool,
  formatSpilloverLedgerCsvRow,
  isAccountUnavailable,
  isTrustTierAllowed,
  listWorkflowPacks,
  lookupModelSpec,
  mergeQuotaSnapshot,
  parseVirtualModelAlias,
  probeHostCapabilities,
  removeAccountQuotaWindow,
  routeTask,
  sanitizeRelatedFiles,
  scanStalledSessions,
  scopePathsOverlap,
  summarizePoolSpillover,
  summarizeStoreLedger,
  upsertAccountQuotaWindow,
  withVaultLock,
} from "@headrace/core";
import { evaluateHostHeadroom, probeHostHeadroom } from "@headrace/sandboxes";
import {
  AnthropicBlockWriter,
  type ParsedCompletionBody,
  anthropicStopReason,
  formatAnthropicContent,
  formatOpenAiMessage,
  formatOpenAiToolCallDelta,
  hasImages,
  parseAnthropicMessagesBody,
  parseOpenAiChatBody,
} from "./completionProtocols.js";
import { renderDashboardHtml } from "./dashboard.js";
import { httpError } from "./httpError.js";
import {
  type HiveLiveEvent,
  type SanitizedHostHeadroomReport,
  handleMcpJsonRpcRequest,
  projectSafeComposedPlan,
} from "./mcp.js";

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9._-]{1,96}$/;

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
// A coding agent resends its whole conversation each turn, which passes 1 MiB in ordinary use.
const MAX_COMPLETION_BODY_BYTES = 32 * 1024 * 1024; // 32 MiB
const MAX_POOL_ACCOUNTS = 64;
const MAX_STICKY_SESSIONS = 1000;
const MAX_SESSION_ID_LENGTH = 128;
const MAX_HIVE_SSE_SUBSCRIBERS = 64;
const MAX_SSE_BUFFER_BYTES = 256 * 1024; // 256 KiB per-subscriber backpressure ceiling
const HIVE_SSE_HEARTBEAT_MS = 15_000;
const PROBE_CACHE_TTL_MS = 30_000;
const RADAR_CACHE_TTL_MS = 15_000;
const HEADROOM_CACHE_TTL_MS = 5_000;
const AUTH_PERSIST_DEBOUNCE_MS = 250;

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
const VALID_HIVE_SCOPES = new Set<HiveScope | "all">(["all", "blackboard", "memory"]);
const VALID_HIVE_POST_SCOPES = new Set<HiveScope>(["blackboard", "memory"]);
const VALID_HIVE_VERIFICATION = new Set<HiveVerificationStatus>([
  "verified",
  "unverified",
  "quarantined",
]);
const VALID_HIVE_ORIGINS = new Set<HiveSourceOrigin>(["agent", "sandbox", "radar"]);
const VALID_MODEL_FAMILIES = new Set<ModelFamily>([
  "openai",
  "anthropic",
  "google",
  "open_weights",
]);
const VALID_HANDOFF_TOOLS = new Set<"claude" | "codex" | "dag" | "manual">([
  "claude",
  "codex",
  "dag",
  "manual",
]);
const VALID_CONSOLIDATE_MODES = new Set<"auto" | "local" | "spillover">([
  "auto",
  "local",
  "spillover",
]);
const VALID_PROVIDERS = new Set<ProviderKind>([
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "local",
  "custom",
]);
const VALID_ADAPTERS = new Set<AdapterKind>([
  "openai_compat",
  "codex_cli",
  "claude_cli",
  "gemini_cli",
  "mock",
]);
const VALID_BILLING_KINDS = new Set<AccountBillingKind>([
  "subscription",
  "prepaid_credits",
  "api_payg",
  "local_free",
]);
const FORBIDDEN_RAW_SECRET_FIELDS = new Set([
  "apiKey",
  "api_key",
  "secret",
  "token",
  "accessToken",
  "refreshToken",
  "password",
]);
const FORBIDDEN_HTTP_POOL_PRIVILEGED_FIELDS = new Set([
  "baseUrl",
  "apiKeyEnvVar",
  "apiKeySecretRef",
  "allowedTrustTiers",
  "vaultDir",
]);

export type PoolAdminMode = "open_loopback" | "admin_token" | "cli_only";
export interface GatewayOptions {
  host?: string;
  port?: number;
  headraceHome?: string;
  accounts?: AccountRecord[];
  /** Serve synthetic demo accounts when no pool is saved. Defaults to false. */
  demoPool?: boolean;
  adapters?: AdapterRegistry;
  authBroker?: AuthBroker;
  pacer?: RequestPacer;
  /** Optional custom Session Radar roots (useful for testing or custom tool homes). */
  radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  /** Optional Bearer/API token required when binding non-loopback or when configured. */
  authToken?: string;
  /** Optional dedicated pool-administration token (`X-Headrace-Admin-Token`), distinct from `authToken`. Required to enable HTTP pool mutations when `authToken` is active or when bound non-loopback. */
  adminToken?: string;
  /** Persist AuthBroker runtime FSM & quota trajectories to `$HEADRACE_HOME/state/auth-state.json`. Defaults to true when `headraceHome` is provided or pool is loaded from disk. */
  persistAuthState?: boolean;
  /** Persist HTTP pool mutations to `$HEADRACE_HOME/pool.json`. Defaults to true only when the pool was loaded from disk (`!options.accounts`). */
  persistPoolState?: boolean;
  /** Optional periodic zero-burn quota + proactive refresh interval in ms (0 disables). */
  probeIntervalMs?: number;
  /** Optional proactive OAuth refresh callback invoked when an account crosses 70% token TTL. */
  refreshAccountFn?: (account: AccountRecord) => Promise<RefreshResult>;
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
  hiveStore: HiveMemoryStore;
  coordStore: HiveCoordinationStore;
  trajectoryTracker: QuotaTrajectoryTracker;
  quotaReservations: QuotaReservationBook;
  persistAuthStateNow(): Promise<void>;
  probePoolNow(): Promise<{ probed: number; refreshed: number; transitions: string[] }>;
  close(): Promise<void>;
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Whether an entry of a hand-edited pool file has the fields that routing cannot do without. */
function isUsableAccount(account: AccountRecord | null): boolean {
  return (
    typeof account?.id === "string" &&
    typeof account.provider === "string" &&
    typeof account.billingKind === "string" &&
    Array.isArray(account.models) &&
    account.models.every((m) => typeof m === "string") &&
    Array.isArray(account.allowedTrustTiers) &&
    Array.isArray(account.quota?.windows) &&
    account.quota.windows.every((w) => typeof w === "object" && w !== null)
  );
}

/** Tells "this model takes no images" from a problem with this one image, which no model would take. */
function saysModelIsBlind(message: string): boolean {
  return (
    /image input|image_url|\bvision\b|multi-?modal|at most 0 image|(?:support|accept)\w*[^.]{0,40}\bimages?\b|\bimages?\b[^.]{0,40}support/i.test(
      message,
    ) && !/\bformats?\b|decod|corrupt|too large|safety|policy/i.test(message)
  );
}

/** Without these counters every limit check passes, so an entry that lacks them runs one task at a time. */
const MISSING_ACCOUNT_FIELDS = {
  activeTasks: 0,
  maxConcurrency: 1,
  reliabilityScore: 1,
  health: "healthy",
} as const;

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

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const contentType =
    typeof req.headers["content-type"] === "string"
      ? req.headers["content-type"].toLowerCase()
      : "";
  const mediaType = contentType.split(";")[0]?.trim() ?? "";
  if (mediaType !== "application/json") {
    throw httpError(415, "Content-Type must be application/json.");
  }

  const tooLarge = () =>
    httpError(413, `Request body exceeds ${maxBytes / (1024 * 1024)} MiB limit.`);
  // Refusing before the first read leaves the socket open, so the client gets this answer.
  if (Number(req.headers["content-length"]) > maxBytes) throw tooLarge();

  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw tooLarge();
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

function parseStrictOptionalBoolField(raw: unknown, fieldName: string, fallback = false): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== "boolean") {
    throw httpError(400, `Field '${fieldName}' must be a boolean.`);
  }
  return raw;
}

function parseStrictQueryBool(raw: string | null, paramName: string, fallback: boolean): boolean {
  if (raw === null) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw httpError(400, `Query parameter '${paramName}' must be 'true' or 'false'.`);
}

function parseSafeHttpWorkspaceField(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw httpError(400, `Field '${fieldName}' must be a string.`);
  }
  try {
    return assertSafeWorkspaceId(raw);
  } catch (err) {
    throw httpError(400, err instanceof Error ? err.message : `Invalid '${fieldName}'.`);
  }
}

function parseSafeHttpWorkspaceAndRepo(body: {
  workspaceId?: unknown;
  repoId?: unknown;
}): { workspaceId: string; repoId: string } {
  const ws = parseSafeHttpWorkspaceField(body.workspaceId, "workspaceId");
  const repo = parseSafeHttpWorkspaceField(body.repoId, "repoId");
  const workspaceId = ws ?? repo ?? "default-workspace";
  return { workspaceId, repoId: repo ?? workspaceId };
}

function parseStrictOptionalStringField(
  raw: unknown,
  fieldName: string,
  maxLen: number,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw httpError(400, `Field '${fieldName}' must be a string.`);
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function parseStrictStringArrayField(
  raw: unknown,
  fieldName: string,
  maxItems = 32,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw httpError(400, `Field '${fieldName}' must be an array of strings.`);
  }
  return (raw as string[]).slice(0, maxItems);
}

function parseStrictKindsField(raw: unknown, fieldName = "kinds"): HiveRecordKind[] | undefined {
  const list = parseStrictStringArrayField(raw, fieldName, 20);
  if (!list) return undefined;
  for (const k of list) {
    if (!HIVE_RECORD_KINDS.has(k as HiveRecordKind)) {
      throw httpError(400, `Invalid Hive record kind '${k}' in '${fieldName}'.`);
    }
  }
  return list as HiveRecordKind[];
}

function assertNoHostPathFields(body: Record<string, unknown>): void {
  if (Object.hasOwn(body, "cwd") || Object.hasOwn(body, "repoDir")) {
    throw httpError(400, "Host filesystem paths ('cwd' / 'repoDir') are not accepted over HTTP.");
  }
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

const TASK_CLASS_WORDS: ReadonlyArray<[TaskClass, RegExp]> = [
  ["browser_e2e_qa", /\b(?:playwright|cypress|browsers?|e2e|end-to-end)\b/],
  ["mobile_qa", /\b(?:ios|android|simulator|xcode)\b/],
  ["multimodal_creative_review", /\b(?:videos?|audio|footage|storyboards?|keyframes?)\b/],
  ["frontend_ui_design", /\b(?:css|react|front-?end)\b/],
  ["architecture_planning", /\b(?:architect(?:s|ure|ural)?|rfcs?|design docs?)\b/],
];

/**
 * Guesses the task class from what the user last asked. Matches whole words, so "axios" is not
 * "ios" and "framework" is not video work, and ignores the system prompt, where coding agents
 * mention every kind of task on every request.
 */
export function inferTaskClassFromMessages(messages: readonly CompletionMessage[]): TaskClass {
  const lastUser = messages.findLast((m) => m.role === "user" && m.content.trim() !== "");
  const text = (lastUser?.content ?? "").toLowerCase();
  if (/\breview\b/.test(text) && /\b(?:diff|security)\b/.test(text)) {
    return "adversarial_code_review";
  }
  return TASK_CLASS_WORDS.find(([, words]) => words.test(text))?.[0] ?? "backend_implementation";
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

  if (options.adminToken !== undefined && !options.adminToken.trim()) {
    throw new Error("Gateway adminToken cannot be empty or whitespace-only.");
  }
  const envAdminToken = process.env.HEADRACE_ADMIN_TOKEN?.trim();
  const adminToken =
    options.adminToken?.trim() ||
    (envAdminToken && envAdminToken.length > 0 ? envAdminToken : undefined);
  if (adminToken && authToken && constantTimeSecretEqual(adminToken, authToken)) {
    throw new Error(
      "Gateway adminToken must be distinct from inference authToken to preserve pool administration privilege separation.",
    );
  }

  if (!isLoopbackHost(host) && !authToken) {
    throw new Error(
      `Refusing to bind Headrace gateway to non-loopback host '${host}' without an authToken or HEADRACE_GATEWAY_TOKEN.`,
    );
  }

  const poolAdminMode: PoolAdminMode = adminToken
    ? "admin_token"
    : !isLoopbackHost(host) || authToken
      ? "cli_only"
      : "open_loopback";

  const assertPoolAdminAuthorized = (req: IncomingMessage): void => {
    if (adminToken) {
      const supplied =
        typeof req.headers["x-headrace-admin-token"] === "string"
          ? req.headers["x-headrace-admin-token"].trim()
          : "";
      if (!supplied || !constantTimeSecretEqual(supplied, adminToken)) {
        throw httpError(
          403,
          "Pool administration requires a valid X-Headrace-Admin-Token header (distinct from inference authToken).",
        );
      }
      return;
    }
    if (!isLoopbackHost(host)) {
      throw httpError(
        403,
        "HTTP pool mutations are disabled on non-loopback binds without a dedicated adminToken (configure HEADRACE_ADMIN_TOKEN / --admin-token-file or use the local CLI).",
      );
    }
    if (authToken) {
      throw httpError(
        403,
        "HTTP pool mutations are disabled when gateway authToken is active without a separate adminToken (inference tokens cannot administer the pool; configure HEADRACE_ADMIN_TOKEN / --admin-token-file or use 'headrace pool ...').",
      );
    }
  };

  const store = new HeadraceStore(options.headraceHome);
  const hiveStore = new HiveMemoryStore(store);
  const coordStore = new HiveCoordinationStore(store);
  const trajectoryTracker = new QuotaTrajectoryTracker();
  const quotaReservations = new QuotaReservationBook();
  const nowFn = options.nowMs ?? (() => Date.now());
  const authBroker = options.authBroker ?? new AuthBroker({ lockDir: store.locksDir });
  const adapters =
    options.adapters ?? new AdapterRegistry(undefined, { headraceHome: options.headraceHome });
  const pacer = options.pacer ?? new RequestPacer();

  // An empty pool stays empty: answering real clients with synthetic demo text looks like success.
  const loaded = options.accounts ?? store.loadPool();
  const accounts: AccountRecord[] =
    loaded.length === 0 && options.demoPool === true ? createDemoPool(nowFn()) : loaded;
  const persistAuthState =
    options.persistAuthState ?? Boolean(options.headraceHome || !options.accounts);
  const persistPoolState = options.persistPoolState ?? !options.accounts;
  const stickySessions = new Map<string, string>();
  const inFlightProbeAccountIds = new Set<string>();
  const deletingAccountIds = new Set<string>();
  const activeAccountsView = (): AccountRecord[] =>
    deletingAccountIds.size === 0
      ? accounts
      : accounts.filter((a) => !deletingAccountIds.has(a.id));
  const accountQuotaMutationGen = new Map<string, number>();
  const bumpQuotaMutationGen = (accountId: string): void => {
    accountQuotaMutationGen.set(accountId, (accountQuotaMutationGen.get(accountId) ?? 0) + 1);
  };
  let lastPoolMutationMs = 0;
  let poolMutationChain: Promise<void> = Promise.resolve();
  let poolMutationDepth = 0;

  const fileStamp = (file: string): string => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : "";
  };
  const followsSavedPool = options.accounts === undefined && accounts === loaded;
  let lastAuthStateStamp = "";
  let lastPoolStamp = followsSavedPool ? fileStamp(store.poolPath) : "";

  const withPoolMutation = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (closingGateway) {
      throw httpError(503, "Gateway is shutting down.");
    }
    const prev = poolMutationChain;
    let release!: () => void;
    poolMutationChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    poolMutationDepth += 1;
    try {
      if (closingGateway) {
        throw httpError(503, "Gateway is shutting down.");
      }
      return await fn();
    } finally {
      poolMutationDepth = Math.max(0, poolMutationDepth - 1);
      release();
    }
  };

  const persistPoolSnapshot = async (
    snapshotAccounts: readonly AccountRecord[] = accounts,
  ): Promise<void> => {
    if (!persistPoolState) return;
    store.initDirs();
    await withVaultLock(
      store.locksDir,
      "pool-state",
      async () => {
        // Never persist transient activeTasks counts into pool.json.
        store.savePool(snapshotAccounts.map((a) => ({ ...a, activeTasks: 0 })));
        if (followsSavedPool) {
          lastPoolStamp = fileStamp(store.poolPath);
        }
      },
      { timeoutMs: 5_000 },
    );
  };

  if (persistAuthState) {
    try {
      authBroker.loadFromStore(store, accounts, trajectoryTracker, nowFn());
    } catch {
      // Corrupt or unreadable auth-state must never prevent gateway boot; fresh state will overwrite cleanly.
    }
  }
  trajectoryTracker.recordPool(accounts, nowFn());

  // Debounced, serialized auth-state persistence so rapid failover bursts coalesce into clean atomic writes.
  let authPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let authPersistInFlight: Promise<void> | null = null;
  let authPersistDirty = false;
  let closingGateway = false;

  const persistAuthStateNow = async (): Promise<void> => {
    if (!persistAuthState) return;
    if (authPersistTimer) {
      clearTimeout(authPersistTimer);
      authPersistTimer = null;
    }
    authPersistDirty = true;
    while (authPersistInFlight) {
      await authPersistInFlight;
      if (!authPersistDirty && !authPersistInFlight) return;
    }
    const runLoop = async () => {
      while (authPersistDirty) {
        authPersistDirty = false;
        try {
          await authBroker.saveToStore(store, accounts, trajectoryTracker, nowFn());
        } catch {
          // Best-effort persistence: never crash live request serving.
        }
      }
    };
    authPersistInFlight = runLoop().finally(() => {
      authPersistInFlight = null;
    });
    await authPersistInFlight;
  };

  const scheduleAuthStatePersist = (): void => {
    if (!persistAuthState || closingGateway) return;
    authPersistDirty = true;
    if (authPersistTimer) return;
    authPersistTimer = setTimeout(() => {
      authPersistTimer = null;
      void persistAuthStateNow();
    }, AUTH_PERSIST_DEBOUNCE_MS);
    authPersistTimer.unref();
  };

  // A repaired account (`auth login`, `auth reset`) returns to rotation without a restart. The file
  // is read only after it changed.
  const adoptExternalResets = (): void => {
    if (!persistAuthState || poolMutationDepth > 0) return;
    try {
      const stamp = fileStamp(store.authStatePath);
      if (!stamp || stamp === lastAuthStateStamp) return;
      lastAuthStateStamp = stamp;
      authBroker.adoptExternalResets(store, activeAccountsView(), trajectoryTracker, nowFn());
    } catch {
      // An unreadable state file must not stop requests on the remaining accounts.
    }
  };

  // `pool add` joins a running gateway the same way. Accounts that are already loaded keep their
  // live state, so a changed definition still needs a restart.
  const adoptAddedAccounts = (): void => {
    if (!followsSavedPool || poolMutationDepth > 0) return;
    try {
      const stamp = fileStamp(store.poolPath);
      if (!stamp || stamp === lastPoolStamp) return;
      lastPoolStamp = stamp;
      const known = new Set(accounts.map((a) => a.id));
      const added = store
        .loadPool()
        .filter((a) => isUsableAccount(a) && !known.has(a.id) && !deletingAccountIds.has(a.id))
        .map((a) => Object.assign({ ...MISSING_ACCOUNT_FIELDS }, a));
      if (added.length === 0) return;
      accounts.push(...added);
      trajectoryTracker.recordPool(added, nowFn());
      if (persistAuthState) authBroker.loadFromStore(store, added, trajectoryTracker, nowFn());
    } catch {
      // A half-written pool file leaves the accounts already in use alone.
    }
  };

  // Single-flight zero-burn quota + proactive auth refresh supervisor.
  let probePoolInFlight: Promise<{
    probed: number;
    refreshed: number;
    transitions: string[];
  }> | null = null;

  const isActiveHealthForProbeError = (health: AccountHealthState): boolean =>
    health !== "disabled" && health !== "auth_expired" && health !== "auth_refreshing";
  const isDisabledHealth = (health: AccountHealthState): boolean => health === "disabled";

  const probePoolNow = async (): Promise<{
    probed: number;
    refreshed: number;
    transitions: string[];
  }> => {
    if (probePoolInFlight) return probePoolInFlight;
    probePoolInFlight = (async () => {
      const tickMs = nowFn();
      adoptAddedAccounts();
      adoptExternalResets();
      const visibleAccounts = activeAccountsView();
      const transitions = authBroker.reconcileClock(visibleAccounts, tickMs);
      let probed = 0;
      let refreshed = 0;
      let authStateChanged = false;

      const probeSnapshot = [...visibleAccounts];
      const isCurrentActiveAccount = (target: AccountRecord): boolean =>
        !closingGateway &&
        !deletingAccountIds.has(target.id) &&
        accounts.includes(target) &&
        !isDisabledHealth(target.health);

      for (const account of probeSnapshot) {
        if (closingGateway) break;
        if (!isCurrentActiveAccount(account)) continue;

        inFlightProbeAccountIds.add(account.id);
        try {
          const refreshFn = options.refreshAccountFn;
          let attemptedProactiveRefresh = false;
          let refreshDeferred = false;
          if (
            refreshFn &&
            isActiveHealthForProbeError(account.health) &&
            authBroker.needsProactiveRefresh(account, account.tokenIssuedAt, nowFn())
          ) {
            const prevHealth = account.health;
            attemptedProactiveRefresh = true;
            const refreshRes = await authBroker.refreshAccount(
              account,
              () => refreshFn(account),
              nowFn,
            );
            if (!accounts.includes(account)) continue;
            if (refreshRes.refreshed) {
              refreshed += 1;
              authStateChanged = true;
            } else if (refreshRes.retryable) {
              refreshDeferred = true;
            } else {
              // Persist terminal auth_expired transitions too, not just successes.
              authStateChanged = true;
              if (account.health !== prevHealth && !isDisabledHealth(account.health)) {
                transitions.push(`${account.id}: ${prevHealth} -> ${account.health}`);
              }
            }
            if (!isCurrentActiveAccount(account)) continue;
            if (!isActiveHealthForProbeError(account.health)) continue;
          }

          if (account.billingKind === "api_payg" || account.billingKind === "local_free") continue;
          if (account.health === "auth_refreshing" || !isCurrentActiveAccount(account)) continue;
          // A Codex run may be refreshing the login file that a probe would also read and write.
          if (account.adapterKind === "codex_cli" && account.activeTasks > 0) continue;
          try {
            const genBeforeProbe = accountQuotaMutationGen.get(account.id) ?? 0;
            const quotaRes = await adapters.probeQuota(account, 8_000);
            if (!isCurrentActiveAccount(account)) continue;
            if (quotaRes.ok) {
              if ((accountQuotaMutationGen.get(account.id) ?? 0) !== genBeforeProbe) {
                continue;
              }
              const doneMs = nowFn();
              account.quota = mergeQuotaSnapshot(account.quota, quotaRes.quota);
              account.lastProbedAt = new Date(doneMs).toISOString();
              trajectoryTracker.recordSnapshot(account.id, quotaRes.quota, doneMs);
              probed += 1;
            } else {
              const canActOnProbeAuthErr = isActiveHealthForProbeError(account.health);
              if (
                canActOnProbeAuthErr &&
                classifyProviderError({
                  accountId: account.id,
                  provider: account.provider,
                  message: quotaRes.error,
                }) === "auth_expired"
              ) {
                // Zero-burn probe detected an expired/signed-out session before live traffic hit it:
                // attempt self-healing refresh once if configured, otherwise quarantine as auth_expired.
                const prevHealth = account.health;
                if (refreshFn && !attemptedProactiveRefresh) {
                  const healRes = await authBroker.refreshAccount(
                    account,
                    () => refreshFn(account),
                    nowFn,
                  );
                  if (!accounts.includes(account) || deletingAccountIds.has(account.id)) continue;
                  if (healRes.refreshed) {
                    refreshed += 1;
                    authStateChanged = true;
                    if (
                      isCurrentActiveAccount(account) &&
                      isActiveHealthForProbeError(account.health)
                    ) {
                      const genBeforeRetryProbe = accountQuotaMutationGen.get(account.id) ?? 0;
                      const retryProbe = await adapters.probeQuota(account, 8_000);
                      if (!isCurrentActiveAccount(account)) continue;
                      if (retryProbe.ok) {
                        if (
                          (accountQuotaMutationGen.get(account.id) ?? 0) !== genBeforeRetryProbe
                        ) {
                          continue;
                        }
                        const retryMs = nowFn();
                        account.quota = mergeQuotaSnapshot(account.quota, retryProbe.quota);
                        account.lastProbedAt = new Date(retryMs).toISOString();
                        trajectoryTracker.recordSnapshot(account.id, retryProbe.quota, retryMs);
                        probed += 1;
                      } else if (
                        isActiveHealthForProbeError(account.health) &&
                        classifyProviderError({
                          accountId: account.id,
                          provider: account.provider,
                          message: retryProbe.error,
                        }) === "auth_expired"
                      ) {
                        // Refresh resolved ok, yet the provider still rejects the vault as unauthenticated:
                        // quarantine as auth_expired to prevent infinite refresh loops.
                        const postHealHealth = account.health;
                        authBroker.recordError(
                          account,
                          {
                            accountId: account.id,
                            provider: account.provider,
                            message: retryProbe.error,
                          },
                          nowFn(),
                        );
                        authStateChanged = true;
                        if (account.health !== postHealHealth) {
                          transitions.push(`${account.id}: ${postHealHealth} -> ${account.health}`);
                        }
                      }
                    }
                  } else if (!healRes.retryable) {
                    authStateChanged = true;
                    if (account.health !== prevHealth && !isDisabledHealth(account.health)) {
                      transitions.push(`${account.id}: ${prevHealth} -> ${account.health}`);
                    }
                  }
                } else if (!refreshDeferred) {
                  authBroker.recordError(
                    account,
                    {
                      accountId: account.id,
                      provider: account.provider,
                      message: quotaRes.error,
                    },
                    nowFn(),
                  );
                  authStateChanged = true;
                  if (account.health !== prevHealth) {
                    transitions.push(`${account.id}: ${prevHealth} -> ${account.health}`);
                  }
                }
              }
            }
          } catch {
            // Zero-burn probe errors are non-fatal; account keeps last known snapshot.
          }
        } finally {
          inFlightProbeAccountIds.delete(account.id);
        }
      }

      if (probed > 0 || refreshed > 0 || authStateChanged || transitions.length > 0) {
        scheduleAuthStatePersist();
      }
      return { probed, refreshed, transitions };
    })().finally(() => {
      probePoolInFlight = null;
    });
    return probePoolInFlight;
  };

  let backgroundProbeTimer: ReturnType<typeof setInterval> | null = null;
  if (
    typeof options.probeIntervalMs === "number" &&
    Number.isFinite(options.probeIntervalMs) &&
    options.probeIntervalMs >= 1_000
  ) {
    backgroundProbeTimer = setInterval(() => {
      if (!closingGateway) {
        void probePoolNow();
      }
    }, Math.floor(options.probeIntervalMs));
    backgroundProbeTimer.unref();
  }

  // Zero-token real-time SSE hub for cross-agent coordination & blackboard updates.
  interface HiveSseSubscriber {
    res: ServerResponse;
    workspaceId: string;
    agentId?: string;
    role?: string;
    focusFiles: string[];
    maxTrustTier: TrustTier;
    allowZeroDataRetention: boolean;
    includeQuarantined: boolean;
  }
  const hiveSseSubscribers = new Set<HiveSseSubscriber>();
  let hiveSseHeartbeat: ReturnType<typeof setInterval> | null = null;

  const dropSseSubscriber = (sub: HiveSseSubscriber, destroy = false): void => {
    hiveSseSubscribers.delete(sub);
    if (destroy) {
      try {
        sub.res.destroy();
      } catch {
        // Ignore teardown errors.
      }
    }
    if (hiveSseSubscribers.size === 0 && hiveSseHeartbeat) {
      clearInterval(hiveSseHeartbeat);
      hiveSseHeartbeat = null;
    }
  };

  const safeWriteSse = (sub: HiveSseSubscriber, payload: string): boolean => {
    if (sub.res.writableEnded || sub.res.destroyed) {
      dropSseSubscriber(sub);
      return false;
    }
    if (sub.res.writableLength > MAX_SSE_BUFFER_BYTES) {
      // Evict stalled/slow consumers so unbounded write buffering can never OOM the gateway.
      dropSseSubscriber(sub, true);
      return false;
    }
    try {
      sub.res.write(payload);
      return true;
    } catch {
      dropSseSubscriber(sub, true);
      return false;
    }
  };

  const ensureSseHeartbeat = () => {
    if (hiveSseHeartbeat || hiveSseSubscribers.size === 0) return;
    hiveSseHeartbeat = setInterval(() => {
      for (const sub of [...hiveSseSubscribers]) {
        safeWriteSse(sub, ": keepalive\n\n");
      }
    }, HIVE_SSE_HEARTBEAT_MS);
    hiveSseHeartbeat.unref();
  };

  const broadcastHiveEvent = (event: HiveLiveEvent): void => {
    if (hiveSseSubscribers.size === 0) return;
    for (const sub of [...hiveSseSubscribers]) {
      if (sub.res.writableEnded || sub.res.destroyed) {
        dropSseSubscriber(sub);
        continue;
      }
      if (sub.workspaceId !== event.workspaceId) continue;

      if (event.type === "hive_signal") {
        const sig = event.signal;
        if (sig.quarantined && !sub.includeQuarantined) continue;
        if (!isTrustTierAllowed(sig.trustTier, sub.maxTrustTier)) continue;
        if (
          (sig.requireZeroDataRetention || sig.trustTier === "regulated") &&
          !sub.allowZeroDataRetention
        ) {
          continue;
        }
        if (sub.agentId && sig.fromAgentId === sub.agentId) continue;
        const isDirected = Boolean(sig.toAgentId || sig.toRole);
        const hasScopedTarget = Boolean(sub.agentId || sub.role || sub.focusFiles.length > 0);
        const matchesFocus =
          !isDirected &&
          sub.focusFiles.length > 0 &&
          sig.scopeFiles.length > 0 &&
          sub.focusFiles.some((f) => sig.scopeFiles.some((sf) => scopePathsOverlap(f, sf)));
        const relevant =
          (sub.agentId && sig.toAgentId === sub.agentId) ||
          (sub.role && sig.toRole === sub.role) ||
          matchesFocus ||
          (!isDirected &&
            (!hasScopedTarget ||
              sig.kind === "blocker" ||
              sig.kind === "contract_ready" ||
              sig.kind === "file_conflict"));
        if (!relevant) continue;
        safeWriteSse(sub, `id: ${sig.seq}\nevent: hive_signal\ndata: ${JSON.stringify(sig)}\n\n`);
      } else if (event.type === "hive_lease") {
        const leaseQuarantined = event.lease?.quarantined ?? event.quarantined ?? false;
        const leaseTier: TrustTier = event.lease?.trustTier ?? event.trustTier ?? "private";
        const leaseRequiresZdr =
          event.lease?.requireZeroDataRetention === true ||
          event.requireZeroDataRetention === true ||
          leaseTier === "regulated";
        if (leaseQuarantined && !sub.includeQuarantined) continue;
        if (!isTrustTierAllowed(leaseTier, sub.maxTrustTier)) continue;
        if (leaseRequiresZdr && !sub.allowZeroDataRetention) continue;
        safeWriteSse(
          sub,
          `event: hive_lease\ndata: ${JSON.stringify({
            action: event.action,
            workspaceId: event.workspaceId,
            ...(event.lease ? { lease: event.lease } : {}),
            ...(event.leaseId ? { leaseId: event.leaseId } : {}),
          })}\n\n`,
        );
      } else if (event.type === "hive_blackboard") {
        const rec = event.record;
        if (rec.verificationStatus === "quarantined" && !sub.includeQuarantined) continue;
        if (!isTrustTierAllowed(rec.trustTier, sub.maxTrustTier)) continue;
        if (
          (rec.requireZeroDataRetention || rec.trustTier === "regulated") &&
          !sub.allowZeroDataRetention
        ) {
          continue;
        }
        safeWriteSse(
          sub,
          `event: hive_blackboard\ndata: ${JSON.stringify({
            action: event.action,
            workspaceId: event.workspaceId,
            record: rec,
          })}\n\n`,
        );
      }
    }
  };

  const summarizeHiveStatus = (atMs: number) => {
    const ids = hiveStore.listWorkspaces(50);
    const workspaces: HiveWorkspaceSummary[] = ids.map((id) =>
      hiveStore.summarize(id, {
        nowMs: atMs,
        maxTrustTier: "private",
        allowZeroDataRetention: false,
      }),
    );
    let activeBlackboardCount = 0;
    let activeMemoryCount = 0;
    let quarantinedCount = 0;
    for (const w of workspaces) {
      activeBlackboardCount += w.activeBlackboardCount;
      activeMemoryCount += w.activeMemoryCount;
      quarantinedCount += w.quarantinedCount;
    }
    return {
      totalWorkspaces: workspaces.length,
      activeBlackboardCount,
      activeMemoryCount,
      quarantinedCount,
      workspaces,
    };
  };

  const consolidationCompleter: ConsolidationCompleter = async (
    accountId,
    modelId,
    messages,
    signal,
  ) => {
    const account = accounts.find((a) => a.id === accountId);
    if (!account || deletingAccountIds.has(account.id)) {
      return { ok: false, error: `Account '${accountId}' not found.` };
    }
    if (account.activeTasks >= account.maxConcurrency) {
      return { ok: false, error: `Account '${accountId}' is at concurrency capacity.` };
    }
    account.activeTasks += 1;
    const consolidationRes =
      account.quota.windows.length > 0
        ? quotaReservations.reserveForTaskWeight(account.id, "light", 300_000, nowFn())
        : null;
    try {
      await pacer.waitForSlot(account, signal);
      if (
        !accounts.includes(account) ||
        deletingAccountIds.has(account.id) ||
        isAccountUnavailable(account, activeAccountsView(), nowFn())
      ) {
        return { ok: false, error: `Account '${accountId}' became unavailable.` };
      }
      const genBeforeDispatch = accountQuotaMutationGen.get(account.id) ?? 0;
      const res = await adapters.complete(account, { model: modelId, messages }, signal);
      const doneMs = nowFn();
      const stillActiveInPool = accounts.includes(account) && !deletingAccountIds.has(account.id);
      if (res.ok) {
        if (stillActiveInPool) {
          authBroker.recordSuccess(account, doneMs);
          if (
            res.response.updatedQuota &&
            (accountQuotaMutationGen.get(account.id) ?? 0) === genBeforeDispatch
          ) {
            account.quota = mergeQuotaSnapshot(account.quota, res.response.updatedQuota);
            trajectoryTracker.recordSnapshot(account.id, res.response.updatedQuota, doneMs);
          }
          scheduleAuthStatePersist();
        }
        return {
          ok: true,
          content: res.response.content,
          promptTokens: res.response.usage.promptTokens,
          completionTokens: res.response.usage.completionTokens,
        };
      }
      if (stillActiveInPool) {
        authBroker.recordError(
          account,
          { ...res.error, modelId: res.error.modelId ?? modelId },
          doneMs,
        );
        scheduleAuthStatePersist();
      }
      return { ok: false, error: res.error.message };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (consolidationRes) quotaReservations.release(consolidationRes.id);
      account.activeTasks = Math.max(0, account.activeTasks - 1);
    }
  };

  let cachedProbe: { value: HostCapabilities; expiresAt: number } | null = null;
  let probeInFlight: Promise<HostCapabilities> | null = null;
  let cachedRadar: { value: RadarReport; expiresAt: number } | null = null;
  let cachedHeadroom: { value: SanitizedHostHeadroomReport; expiresAt: number } | null = null;
  let actualPort = port;

  const getCachedHostHeadroom = (nowMs: number): SanitizedHostHeadroomReport => {
    if (cachedHeadroom && cachedHeadroom.expiresAt > nowMs) {
      return cachedHeadroom.value;
    }
    const snap = probeHostHeadroom(os.tmpdir(), nowMs);
    const { diskPath: _omittedHostPath, ...safeSnapshot } = snap;
    const evaluation = evaluateHostHeadroom(safeSnapshot);
    const report: SanitizedHostHeadroomReport = {
      snapshot: safeSnapshot,
      evaluation: {
        admitted: evaluation.admitted,
        reasons: evaluation.reasons,
      },
    };
    cachedHeadroom = { value: report, expiresAt: nowMs + HEADROOM_CACHE_TTL_MS };
    return report;
  };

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
    const visibleAccounts = activeAccountsView();
    authBroker.reconcileClock(visibleAccounts, nowMs);
    const report = scanStalledSessions(visibleAccounts, {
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
    body: ParsedCompletionBody;
    includeUsageInStream?: boolean;
  }): Promise<void> {
    const { req, res, protocol, body, includeUsageInStream = false } = params;
    const { messages, requestedModel, virtualPreset, virtualTaskClass, isVirtualModel, stream } =
      body;
    const needsVision = hasImages(messages);
    // Tools, response formats and images all need an account that exchanges more than text.
    const needsClientTools = Boolean(body.tools || body.responseFormat || needsVision);
    const requiredCapabilities: ModelCapability[] = [
      ...(body.tools ? (["tool_use"] as const) : []),
      ...(body.responseFormat ? (["structured_output"] as const) : []),
      ...(needsVision ? (["vision"] as const) : []),
    ];

    const taskClass = parseStrictHeaderEnum(
      req.headers["x-headrace-task-class"],
      VALID_TASK_CLASSES,
      "x-headrace-task-class",
      virtualTaskClass ?? inferTaskClassFromMessages(messages),
    );
    const preset = parseStrictHeaderEnum(
      req.headers["x-headrace-preset"],
      VALID_PRESETS,
      "x-headrace-preset",
      virtualPreset ?? "balanced",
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
    if (requireModel && isVirtualModel) {
      throw httpError(
        400,
        "Header 'x-headrace-require-model: true' requires a concrete model ID, not a virtual routing alias.",
      );
    }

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
    const initialAccounts = activeAccountsView();
    const totalModels = initialAccounts.reduce((acc, a) => acc + Math.max(1, a.models.length), 0);
    const maxAttempts = Math.max(1, Math.min(totalModels, 10));
    let lastErrorMessage = "No eligible account available in pool.";
    /** Models that refused this request's image, by account. Nothing outlasts the request. */
    const blindModels = new Map<string, string[]>();
    let imageRefusal: string | undefined;

    if (initialAccounts.length === 0) {
      res.removeListener("close", onClientClose);
      const message =
        "No accounts are connected. Add one with 'headrace pool add', or try 'headrace serve --demo' for synthetic answers.";
      sendJson(res, 503, {
        type: "error",
        error: { message, type: protocol === "anthropic" ? "api_error" : "no_accounts" },
      });
      return;
    }

    if (needsClientTools && !initialAccounts.some((a) => adapters.supportsClientTools(a))) {
      res.removeListener("close", onClientClose);
      // Answering in plain text would look like success to an agent that waits for a tool call.
      throw httpError(
        400,
        "This request uses tools, images or a response format, and no connected account can carry them. " +
          "Codex, Claude and Gemini logins only exchange text here. " +
          "Add an API key or a local server with 'headrace pool add --adapter openai_compat'.",
      );
    }

    if (needsVision) {
      const { models: catalog } = store.loadCustomModels();
      const seesImages = initialAccounts.some(
        (a) =>
          adapters.supportsClientTools(a) &&
          a.models.some((m) => {
            const { capabilities } = lookupModelSpec(m, catalog);
            return (
              requiredCapabilities.every((c) => capabilities.includes(c)) &&
              !(requireModel && requestedModel && m !== requestedModel)
            );
          }),
      );
      if (!seesImages) {
        res.removeListener("close", onClientClose);
        throw httpError(
          400,
          "This request has an image, and no connected API key or local server has a model that is " +
            "known to read images and fits the rest of the request. Add one that does. If yours " +
            "does, give it the 'vision' capability in models.json (see the README).",
        );
      }
    }

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (abortController.signal.aborted) {
          return;
        }
        const tickNow = nowFn();
        const visibleAccounts = activeAccountsView();
        authBroker.reconcileClock(visibleAccounts, tickNow);

        const customModels = store.loadCustomModels();
        const decision = routeTask(
          visibleAccounts.map((a) => {
            const blind = blindModels.get(a.id);
            return blind
              ? { ...a, unsupportedModels: [...(a.unsupportedModels ?? []), ...blind] }
              : a;
          }),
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
            excludeAccountIds:
              deletingAccountIds.size > 0
                ? [...attemptedAccounts, ...deletingAccountIds]
                : attemptedAccounts,
            requireClientTools: needsClientTools,
            requiredCapabilities,
          },
          {
            nowMs: tickNow,
            supportsClientTools: (a) => adapters.supportsClientTools(a),
            observations: store.loadObservations(),
            customModelCatalog: customModels.models,
            customBenchmarkPriors: customModels.benchmarkPriors,
            trajectories: trajectoryTracker.forecastPool(visibleAccounts, tickNow),
            providerHealthMultipliers: authBroker.getProviderHealthMultipliers(tickNow),
            quotaReservations,
          },
        );

        if (!decision.selected) {
          lastErrorMessage = decision.explanation;
          break;
        }

        const selected = decision.selected;
        const account = accounts.find((a) => a.id === selected.accountId);
        if (!account || deletingAccountIds.has(account.id)) break;

        // Reserve concurrency slot and estimated fractional quota synchronously BEFORE awaiting
        // RequestPacer so concurrent bursts never bypass maxConcurrency or thundering-herd a near-empty burst window.
        account.activeTasks += 1;
        const quotaRes =
          account.quota.windows.length > 0
            ? quotaReservations.reserveForTaskWeight(account.id, weight, 300_000, tickNow)
            : null;
        let completedNow = tickNow;
        let result: AdapterExecutionResult | null = null;
        let skippedAfterWake = false;
        let sseCommitted = false;
        let streamMetaId = `chatcmpl_${attempt}`;
        let streamMetaModel = selected.modelId;
        const streamCreatedSec = Math.floor(tickNow / 1000);
        const attemptHeadraceHeaders = {
          "x-headrace-account": sanitizeHeaderValue(account.id),
          "x-headrace-model": sanitizeHeaderValue(selected.modelId),
          "x-headrace-preset": preset,
          "x-headrace-task-class": taskClass,
          "x-headrace-attempts": String(attempt),
          "x-headrace-score": selected.breakdown.totalScore.toFixed(3),
          "x-headrace-spillover-urgency": selected.breakdown.spilloverUrgency.toFixed(2),
          "x-headrace-reason": sanitizeHeaderValue(decision.explanation),
        };

        const anthropicBlocks = new AnthropicBlockWriter((event, data) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        });
        const writeOpenAiDelta = (delta: Record<string, unknown>) => {
          res.write(
            `data: ${JSON.stringify({
              id: streamMetaId,
              object: "chat.completion.chunk",
              created: streamCreatedSec,
              model: streamMetaModel,
              choices: [{ index: 0, delta, finish_reason: null }],
            })}\n\n`,
          );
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
          let genBeforeDispatch = accountQuotaMutationGen.get(account.id) ?? 0;
          if (pacingFailure !== null) {
            skippedAfterWake = true;
            lastErrorMessage = `Pacing slot unavailable for account '${account.id}': ${pacingFailure}`;
          } else if (
            !accounts.includes(account) ||
            deletingAccountIds.has(account.id) ||
            isAccountUnavailable(account, activeAccountsView(), wakeNow)
          ) {
            skippedAfterWake = true;
            attemptedAccounts.push(account.id);
          } else {
            genBeforeDispatch = accountQuotaMutationGen.get(account.id) ?? 0;
            try {
              const reqPayload = {
                model: selected.modelId,
                messages,
                temperature: body.temperature,
                maxTokens: body.maxTokens,
                tools: body.tools,
                toolChoice: body.toolChoice,
                parallelToolCalls: body.parallelToolCalls,
                responseFormat: body.responseFormat,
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
                      if (protocol === "anthropic") anthropicBlocks.text(delta);
                      else writeOpenAiDelta({ content: delta });
                    },
                    onToolCallDelta: (delta) => {
                      if (res.writableEnded || abortController.signal.aborted) return;
                      commitSseHeaders({ id: streamMetaId, model: streamMetaModel });
                      if (protocol === "anthropic") anthropicBlocks.toolCall(delta);
                      else writeOpenAiDelta({ tool_calls: [formatOpenAiToolCallDelta(delta)] });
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
          if (result?.ok) {
            completedNow = nowFn();
            const stillActiveInPool =
              accounts.includes(account) && !deletingAccountIds.has(account.id);
            if (stillActiveInPool) {
              authBroker.recordSuccess(account, completedNow);
              if (
                result.response.updatedQuota &&
                (accountQuotaMutationGen.get(account.id) ?? 0) === genBeforeDispatch
              ) {
                account.quota = mergeQuotaSnapshot(account.quota, result.response.updatedQuota);
                trajectoryTracker.recordSnapshot(
                  account.id,
                  result.response.updatedQuota,
                  completedNow,
                );
              }
              scheduleAuthStatePersist();
              if (sessionId) {
                setStickySession(stickySessions, sessionId, account.id);
              }
            }
          }
        } finally {
          if (quotaRes) quotaReservations.release(quotaRes.id);
          account.activeTasks = Math.max(0, account.activeTasks - 1);
        }

        if (skippedAfterWake || !result) {
          continue;
        }

        if (!result.ok) {
          completedNow = nowFn();
        }

        if (result.ok) {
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
                anthropicBlocks.finish();
                res.write(
                  `event: message_delta\ndata: ${JSON.stringify({
                    type: "message_delta",
                    delta: {
                      stop_reason: anthropicStopReason(result.response),
                      stop_sequence: null,
                    },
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
            sendJson(
              res,
              200,
              {
                id: result.response.id.replace(/^chatcmpl_/, "msg_"),
                type: "message",
                role: "assistant",
                model: result.response.model,
                content: formatAnthropicContent(result.response),
                stop_reason: anthropicStopReason(result.response),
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
                  message: formatOpenAiMessage(result.response),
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
        scheduleAuthStatePersist();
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

        if (
          needsVision &&
          failover.errorClass === "invalid_request" &&
          saysModelIsBlind(result.error.message)
        ) {
          // Whether a model reads images can be a guess from its name, so try the next one.
          imageRefusal = result.error.message;
          blindModels.set(account.id, [...(blindModels.get(account.id) ?? []), selected.modelId]);
          continue;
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

    if (imageRefusal !== undefined && attemptedAccounts.length === 0) {
      sendJson(res, 400, {
        type: "error",
        error: { message: imageRefusal, type: "invalid_request_error" },
      });
      return;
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
      const target = req.url ?? "/";
      const base = `http://${formatHostForUrl(host)}:${actualPort}`;
      // "//x" is a path here, not another host.
      const href = target.startsWith("/") ? `${base}${target}` : target;
      if (!URL.canParse(href, base)) throw httpError(400, "Invalid request URL.");
      const url = new URL(href, base);
      isAnthropicPath = url.pathname === "/v1/messages" || url.pathname.startsWith("/v1/messages/");
      isOpenAiPath = url.pathname.startsWith("/v1/") && !isAnthropicPath;

      const method = (req.method ?? "GET").toUpperCase();
      // On loopback hosts only, `GET /` serves the zero-data static Dashboard shell so
      // local browsers can enter a Bearer token in-memory when `--require-auth` is active.
      // DNS-rebinding Host/Origin/Sec-Fetch-Site guards still apply, non-loopback binds
      // still require auth on `GET /`, and all API/MCP/v1/health routes always require auth.
      const allowLoopbackDashboardShell =
        method === "GET" && url.pathname === "/" && isLoopbackHost(host);
      assertLoopbackAndOriginSafety(
        req,
        host,
        actualPort,
        allowLoopbackDashboardShell ? undefined : authToken,
      );
      if (!allowLoopbackDashboardShell) {
        adoptAddedAccounts();
        adoptExternalResets();
      }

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
        const visibleAccounts = activeAccountsView();
        authBroker.reconcileClock(visibleAccounts, nowMs);
        sendJson(res, 200, {
          status: "ok",
          service: "headrace-gateway",
          version: HEADRACE_VERSION,
          accounts: visibleAccounts.length,
          hiveWorkspaces: hiveStore.listWorkspaces(50).length,
          summary: summarizePoolSpillover(visibleAccounts, nowMs),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/v1/models") {
        const visibleAccounts = activeAccountsView();
        authBroker.reconcileClock(visibleAccounts, nowMs);
        const virtualSet = new Set<string>(HEADRACE_VIRTUAL_MODELS);
        const modelIds = new Set<string>(HEADRACE_VIRTUAL_MODELS);
        for (const acc of visibleAccounts) {
          if (acc.health === "disabled") continue;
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
            owned_by: virtualSet.has(id) ? "headrace" : "pooled-provider",
          })),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/pool/status") {
        const visibleAccounts = activeAccountsView();
        const transitions = authBroker.reconcileClock(visibleAccounts, nowMs);
        const trajectories = trajectoryTracker.forecastPool(visibleAccounts, nowMs);
        const enriched = visibleAccounts.map((account) => {
          const spillover = computeAccountSpilloverUrgency(
            account,
            nowMs,
            trajectories[account.id],
          );
          return {
            account: projectSafeAccount(account),
            spilloverUrgency: spillover.score,
            windowUrgencies: spillover.metrics,
            trajectory: trajectories[account.id],
          };
        });
        sendJson(res, 200, {
          transitions,
          poolAdminMode,
          summary: summarizePoolSpillover(visibleAccounts, nowMs, trajectories),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
          authDiagnostics: authBroker.getDiagnostics(visibleAccounts, nowMs),
          trajectories,
          accounts: enriched,
          hive: summarizeHiveStatus(nowMs),
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/pool/accounts") {
        assertPoolAdminAuthorized(req);
        const body = await readJsonBody(req);
        for (const key of Object.keys(body)) {
          if (FORBIDDEN_RAW_SECRET_FIELDS.has(key)) {
            throw httpError(400, `Field '${key}' is forbidden over HTTP: never send raw secrets.`);
          }
          if (FORBIDDEN_HTTP_POOL_PRIVILEGED_FIELDS.has(key)) {
            throw httpError(
              403,
              `Field '${key}' cannot be configured over HTTP (prevents credential exfiltration and SSRF); use the local CLI 'headrace pool add'.`,
            );
          }
        }

        let id: string;
        try {
          id = assertSafeAccountId(typeof body.id === "string" ? body.id : "");
        } catch (err) {
          throw httpError(400, err instanceof Error ? err.message : "Invalid account ID.");
        }

        const provider = parseStrictEnum(body.provider, VALID_PROVIDERS, "provider", "openai");
        const defaultAdapter: AdapterKind =
          provider === "anthropic"
            ? "claude_cli"
            : provider === "google"
              ? "gemini_cli"
              : provider === "openai"
                ? "codex_cli"
                : "openai_compat";
        const adapterKind = parseStrictEnum(
          body.adapterKind,
          VALID_ADAPTERS,
          "adapterKind",
          defaultAdapter,
        );
        if (adapterKind === "openai_compat") {
          throw httpError(
            403,
            "Registering 'openai_compat' accounts over HTTP is forbidden (prevents host env/vault exfiltration and SSRF); use the local CLI 'headrace pool add'.",
          );
        }

        const zeroDataRetention = parseStrictOptionalBoolField(
          body.zeroDataRetention,
          "zeroDataRetention",
          false,
        );
        if (zeroDataRetention) {
          throw httpError(
            403,
            "Enabling 'zeroDataRetention' (regulated trust tier) over HTTP is forbidden; register ZDR accounts via the local CLI 'headrace pool add --zero-retention'.",
          );
        }

        if (!Array.isArray(body.models) || body.models.length === 0 || body.models.length > 32) {
          throw httpError(400, "Field 'models' must be an array of 1..32 model ID strings.");
        }
        const models: string[] = [];
        for (const rawM of body.models) {
          if (typeof rawM !== "string" || !rawM.trim()) {
            throw httpError(400, "Every entry in 'models' must be a non-empty string.");
          }
          const m = rawM.trim();
          try {
            assertSafeModelId(m);
          } catch (err) {
            throw httpError(400, err instanceof Error ? err.message : `Invalid model ID '${m}'.`);
          }
          if (!models.includes(m)) models.push(m);
        }

        const isCli =
          adapterKind === "codex_cli" ||
          adapterKind === "claude_cli" ||
          adapterKind === "gemini_cli";
        const defaultBilling: AccountBillingKind =
          provider === "local" ? "local_free" : isCli ? "subscription" : "api_payg";
        const billingKind = parseStrictEnum(
          body.billingKind,
          VALID_BILLING_KINDS,
          "billingKind",
          defaultBilling,
        );
        const label = parseStrictOptionalStringField(body.label, "label", 120) ?? id;
        const planName =
          parseStrictOptionalStringField(body.planName, "planName", 80) ??
          (isCli ? `${provider}-subscription` : billingKind);

        // Codex refreshes one auth.json per login; OpenAI advises against sharing it across jobs.
        let maxConcurrency = adapterKind === "codex_cli" ? 1 : 2;
        if (body.maxConcurrency !== undefined) {
          if (
            typeof body.maxConcurrency !== "number" ||
            !Number.isInteger(body.maxConcurrency) ||
            body.maxConcurrency < 1 ||
            body.maxConcurrency > 32
          ) {
            throw httpError(400, "Field 'maxConcurrency' must be an integer in 1..32.");
          }
          maxConcurrency = body.maxConcurrency;
        }
        let minPacingMs = isCli ? 1200 : 0;
        if (body.minPacingMs !== undefined) {
          if (
            typeof body.minPacingMs !== "number" ||
            !Number.isInteger(body.minPacingMs) ||
            body.minPacingMs < 0 ||
            body.minPacingMs > 600_000
          ) {
            throw httpError(400, "Field 'minPacingMs' must be an integer in 0..600000.");
          }
          minPacingMs = body.minPacingMs;
        }

        const result = await withPoolMutation(async () => {
          const mutNow = Math.max(nowFn(), lastPoolMutationMs);
          const existingClash = accounts.find((a) => a.id.toLowerCase() === id.toLowerCase());
          if (existingClash) {
            throw httpError(
              409,
              existingClash.id === id
                ? `Account '${id}' already exists; use PATCH to update or DELETE to remove it first.`
                : `Account '${existingClash.id}' already exists; choose an id that differs by more than case.`,
            );
          }
          if (accounts.length >= MAX_POOL_ACCOUNTS) {
            throw httpError(
              400,
              `Pool has reached maximum limit of ${MAX_POOL_ACCOUNTS} accounts.`,
            );
          }

          const record: AccountRecord = {
            id,
            label,
            provider,
            planName,
            billingKind,
            adapterKind,
            vaultDir: isCli ? id : undefined,
            models,
            maxConcurrency,
            activeTasks: 0,
            minPacingMs,
            zeroDataRetention: false,
            allowedTrustTiers: ["public", "private"],
            health: "healthy",
            reliabilityScore: 0.98,
            quota: {
              capturedAt: new Date(mutNow).toISOString(),
              source: adapterKind === "mock" ? "mock" : isCli ? "cli_rpc" : "manual",
              windows: [],
            },
          };

          const nextAccounts = [...accounts, record];
          await persistPoolSnapshot(nextAccounts);

          accounts.push(record);
          lastPoolMutationMs = mutNow + 1;
          trajectoryTracker.clearAccount(record.id);
          if (persistAuthState) {
            await authBroker.resetAccountsInStore(store, [record.id], mutNow);
          } else {
            authBroker.resetAccountHealth(record, mutNow, false);
          }
          return { record, replaced: false, totalAccounts: accounts.length };
        });

        sendJson(res, 201, {
          account: projectSafeAccount(result.record),
          replaced: result.replaced,
          totalAccounts: result.totalAccounts,
        });
        return;
      }

      if (
        (method === "PATCH" || method === "DELETE") &&
        url.pathname.startsWith("/api/pool/accounts/")
      ) {
        assertPoolAdminAuthorized(req);
        let rawAccId: string;
        try {
          rawAccId = decodeURIComponent(url.pathname.slice("/api/pool/accounts/".length));
        } catch {
          throw httpError(400, "Invalid URL encoding in account ID.");
        }
        let accountId: string;
        try {
          accountId = assertSafeAccountId(rawAccId);
        } catch (err) {
          throw httpError(400, err instanceof Error ? err.message : "Invalid account ID.");
        }

        if (method === "DELETE") {
          const delResult = await withPoolMutation(async () => {
            const mutNow = Math.max(nowFn(), lastPoolMutationMs);
            const idx = accounts.findIndex((a) => a.id === accountId);
            const target = idx >= 0 ? accounts[idx] : undefined;
            if (!target) {
              throw httpError(404, `Account '${accountId}' not found.`);
            }
            if (
              target.activeTasks > 0 ||
              quotaReservations.activeCount(target.id, mutNow) > 0 ||
              inFlightProbeAccountIds.has(target.id)
            ) {
              throw httpError(
                409,
                `Account '${accountId}' has active in-flight tasks, probes, or reservations; cannot remove right now.`,
              );
            }
            const nextAccounts = accounts.filter((_, i) => i !== idx);
            // Synchronously block new dispatch/probes BEFORE yielding at persistPoolSnapshot so
            // no in-flight task or probe can start on `target` during disk I/O (TOCTOU guard).
            deletingAccountIds.add(target.id);
            try {
              await persistPoolSnapshot(nextAccounts);

              const liveIdx = accounts.indexOf(target);
              if (liveIdx >= 0) {
                accounts.splice(liveIdx, 1);
              }
              lastPoolMutationMs = mutNow + 1;
              for (const [sid, aid] of stickySessions.entries()) {
                if (aid === accountId) stickySessions.delete(sid);
              }
              accountQuotaMutationGen.delete(accountId);
              trajectoryTracker.clearAccount(accountId);
              authBroker.clearAccountInMemory(accountId);
              if (persistAuthState) {
                await authBroker.resetAccountsInStore(store, [accountId], mutNow);
              }
              return { deleted: accountId, totalAccounts: accounts.length };
            } finally {
              deletingAccountIds.delete(target.id);
            }
          });
          sendJson(res, 200, delResult);
          return;
        }

        // PATCH /api/pool/accounts/:id
        const body = await readJsonBody(req);
        for (const key of Object.keys(body)) {
          if (FORBIDDEN_RAW_SECRET_FIELDS.has(key)) {
            throw httpError(400, `Field '${key}' is forbidden over HTTP: never send raw secrets.`);
          }
          if (
            FORBIDDEN_HTTP_POOL_PRIVILEGED_FIELDS.has(key) ||
            key === "zeroDataRetention" ||
            key === "adapterKind"
          ) {
            throw httpError(
              403,
              `Field '${key}' cannot be modified over HTTP; use the local CLI 'headrace pool add'.`,
            );
          }
        }
        if (
          body.enabled === undefined &&
          body.resetHealth === undefined &&
          body.quotaUpdate === undefined &&
          body.clearWindow === undefined
        ) {
          throw httpError(
            400,
            "PATCH requires at least one of: 'enabled', 'resetHealth', 'quotaUpdate', or 'clearWindow'.",
          );
        }
        if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
          throw httpError(400, "Field 'enabled' must be a boolean.");
        }
        if (body.resetHealth !== undefined && typeof body.resetHealth !== "boolean") {
          throw httpError(400, "Field 'resetHealth' must be a boolean.");
        }
        if (body.clearWindow !== undefined) {
          if (
            typeof body.clearWindow !== "string" ||
            !VALID_QUOTA_WINDOW_KINDS.has(body.clearWindow as QuotaWindowKind)
          ) {
            throw httpError(
              400,
              `Field 'clearWindow' must be one of: ${[...VALID_QUOTA_WINDOW_KINDS].join(", ")}.`,
            );
          }
        }
        let validatedQuotaUpdate:
          | {
              kind: QuotaWindowKind;
              remainingPercent?: number;
              remainingFraction?: number;
              resetsIn?: string;
              resetsAt?: string;
              windowDurationMs?: number;
            }
          | undefined;
        if (body.quotaUpdate !== undefined) {
          if (
            !body.quotaUpdate ||
            typeof body.quotaUpdate !== "object" ||
            Array.isArray(body.quotaUpdate)
          ) {
            throw httpError(400, "Field 'quotaUpdate' must be a JSON object.");
          }
          const qu = body.quotaUpdate as Record<string, unknown>;
          if (qu.remainingPercent !== undefined && typeof qu.remainingPercent !== "number") {
            throw httpError(400, "Field 'quotaUpdate.remainingPercent' must be a number.");
          }
          if (qu.remainingFraction !== undefined && typeof qu.remainingFraction !== "number") {
            throw httpError(400, "Field 'quotaUpdate.remainingFraction' must be a number.");
          }
          if (qu.resetsIn !== undefined && typeof qu.resetsIn !== "string") {
            throw httpError(400, "Field 'quotaUpdate.resetsIn' must be a string.");
          }
          if (qu.resetsAt !== undefined && typeof qu.resetsAt !== "string") {
            throw httpError(400, "Field 'quotaUpdate.resetsAt' must be a string.");
          }
          if (qu.windowDurationMs !== undefined && typeof qu.windowDurationMs !== "number") {
            throw httpError(400, "Field 'quotaUpdate.windowDurationMs' must be a number.");
          }
          validatedQuotaUpdate = {
            kind: qu.kind as QuotaWindowKind,
            remainingPercent: qu.remainingPercent,
            remainingFraction: qu.remainingFraction,
            resetsIn: qu.resetsIn,
            resetsAt: qu.resetsAt,
            windowDurationMs: qu.windowDurationMs,
          };
        }

        const patchResult = await withPoolMutation(async () => {
          const baseNow = Math.max(nowFn(), lastPoolMutationMs);
          const account = accounts.find((a) => a.id === accountId);
          if (!account) {
            throw httpError(404, `Account '${accountId}' not found.`);
          }

          const needsStoreReset = body.enabled === true || body.resetHealth === true;
          const mutNow = baseNow;
          const postResetNow = needsStoreReset ? baseNow + 1 : baseNow;

          // Pure candidate computation & validation BEFORE any live mutation or disk write.
          const candidate: AccountRecord = structuredClone(account);
          if (body.enabled === false) {
            candidate.health = "disabled";
            candidate.cooldownUntil = undefined;
            candidate.lastHealthMessage = "Disabled by operator";
          } else if (body.enabled === true) {
            candidate.health = "healthy";
            candidate.cooldownUntil = undefined;
            candidate.lastHealthMessage = undefined;
            candidate.unsupportedModels = undefined;
            candidate.reliabilityScore = Math.max(
              Number.isFinite(candidate.reliabilityScore) ? candidate.reliabilityScore : 0.98,
              0.95,
            );
          }

          if (body.resetHealth === true) {
            if (body.enabled === true || candidate.health !== "disabled") {
              candidate.health = "healthy";
            }
            candidate.cooldownUntil = undefined;
            if (body.enabled !== false) {
              candidate.lastHealthMessage = undefined;
            }
            candidate.unsupportedModels = undefined;
            candidate.reliabilityScore = Math.max(
              Number.isFinite(candidate.reliabilityScore) ? candidate.reliabilityScore : 0.98,
              0.95,
            );
          }

          if (typeof body.clearWindow === "string") {
            const cleared = removeAccountQuotaWindow(
              candidate,
              body.clearWindow as QuotaWindowKind,
              postResetNow,
            );
            candidate.quota = cleared.snapshot;
          }

          if (validatedQuotaUpdate) {
            try {
              candidate.quota = upsertAccountQuotaWindow(
                candidate,
                validatedQuotaUpdate,
                postResetNow,
              );
            } catch (err) {
              throw httpError(400, err instanceof Error ? err.message : "Invalid 'quotaUpdate'.");
            }
          }

          // Bump quota mutation generation BEFORE awaiting pool.json persistence so any
          // concurrent probe/completion resolving during the lock await cannot merge stale
          // quota or overwrite a patched window in auth-state.json.
          if (typeof body.clearWindow === "string" || validatedQuotaUpdate || needsStoreReset) {
            bumpQuotaMutationGen(account.id);
          }

          // Persist pool.json FIRST so a lock timeout or I/O error never diverges in-memory state.
          const nextAccounts = accounts.map((a) => (a.id === accountId ? candidate : a));
          await persistPoolSnapshot(nextAccounts);

          // Commit ALL in-memory transitions synchronously BEFORE any auth-state disk awaits
          // so live state never diverges from pool.json and `{ enabled: false, resetHealth: true }`
          // never transiently exposes `health: "healthy"` to concurrent requests or probes.
          lastPoolMutationMs = postResetNow + 1;

          if (body.enabled === false) {
            account.health = "disabled";
            account.cooldownUntil = undefined;
            account.lastHealthMessage = "Disabled by operator";
            if (needsStoreReset) {
              authBroker.resetAccountHealth(account, mutNow, true);
              trajectoryTracker.clearAccount(account.id);
            }
            authBroker.markAccountDisabled(account, postResetNow);
          } else if (needsStoreReset) {
            authBroker.resetAccountHealth(account, mutNow, body.enabled !== true);
            trajectoryTracker.clearAccount(account.id);
          }

          if (typeof body.clearWindow === "string") {
            const clearKind = body.clearWindow as QuotaWindowKind;
            account.quota = removeAccountQuotaWindow(account, clearKind, postResetNow).snapshot;
            trajectoryTracker.clearWindow(account.id, clearKind);
            bumpQuotaMutationGen(account.id);
          }
          if (validatedQuotaUpdate) {
            account.quota = upsertAccountQuotaWindow(account, validatedQuotaUpdate, postResetNow);
            const updatedWin = account.quota.windows.find(
              (w) => w.kind === validatedQuotaUpdate.kind,
            );
            if (updatedWin) {
              trajectoryTracker.recordSnapshot(
                account.id,
                { ...account.quota, windows: [{ ...updatedWin }] },
                postResetNow,
              );
            }
            bumpQuotaMutationGen(account.id);
          }

          if (persistAuthState) {
            if (needsStoreReset) {
              try {
                await authBroker.resetAccountsInStore(store, [account.id], mutNow);
              } finally {
                if (body.enabled === false) {
                  authBroker.markAccountDisabled(account, postResetNow);
                }
              }
            }
            if (typeof body.clearWindow === "string") {
              await authBroker.clearQuotaWindowInStore(
                store,
                account.id,
                body.clearWindow as QuotaWindowKind,
                postResetNow,
              );
            }
            await persistAuthStateNow();
          }

          const traj = trajectoryTracker.forecastPool(accounts, postResetNow)[account.id];
          const spillover = computeAccountSpilloverUrgency(account, postResetNow, traj);
          return {
            account: projectSafeAccount(account),
            spilloverUrgency: spillover.score,
            windowUrgencies: spillover.metrics,
            trajectory: traj,
          };
        });

        sendJson(res, 200, patchResult);
        return;
      }

      if (method === "GET" && url.pathname === "/api/auth/health") {
        const visibleAccounts = activeAccountsView();
        const transitions = authBroker.reconcileClock(visibleAccounts, nowMs);
        sendJson(res, 200, {
          persisted: persistAuthState,
          transitions,
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
          diagnostics: authBroker.getDiagnostics(visibleAccounts, nowMs),
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/auth/probe") {
        await readJsonBody(req);
        const probeResult = await probePoolNow();
        await persistAuthStateNow();
        const visibleAccounts = activeAccountsView();
        const postProbeNow = nowFn();
        sendJson(res, 200, {
          ...probeResult,
          diagnostics: authBroker.getDiagnostics(visibleAccounts, postProbeNow),
          trajectories: trajectoryTracker.forecastPool(visibleAccounts, postProbeNow),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/routing/trajectories") {
        const visibleAccounts = activeAccountsView();
        authBroker.reconcileClock(visibleAccounts, nowMs);
        const trajectories = trajectoryTracker.forecastPool(visibleAccounts, nowMs);
        sendJson(res, 200, {
          capturedAt: new Date(nowMs).toISOString(),
          summary: summarizePoolSpillover(visibleAccounts, nowMs, trajectories),
          trajectories,
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/routing/reservations") {
        sendJson(res, 200, {
          capturedAt: new Date(nowMs).toISOString(),
          activeCount: quotaReservations.activeCount(undefined, nowMs),
          reservations: quotaReservations.snapshot(nowMs),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/hive/status") {
        sendJson(res, 200, summarizeHiveStatus(nowMs));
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

      if (method === "GET" && url.pathname === "/api/savings/audit") {
        sendJson(res, 200, auditStoreLedger(store, { accounts, nowMs }));
        return;
      }

      if (method === "GET" && url.pathname === "/api/savings/series") {
        const rawBucket = (url.searchParams.get("bucket") ?? "day").trim().toLowerCase();
        if (rawBucket !== "hour" && rawBucket !== "day" && rawBucket !== "week") {
          throw httpError(400, "Query parameter 'bucket' must be one of: hour, day, week.");
        }
        sendJson(
          res,
          200,
          buildSpilloverTimeSeries(store.iterateLedgerEntries(), {
            bucket: rawBucket as SpilloverSeriesBucketKind,
            nowMs,
          }),
        );
        return;
      }

      if (method === "GET" && url.pathname === "/api/savings/export") {
        const rawFormat = (url.searchParams.get("format") ?? "csv").trim().toLowerCase();
        if (rawFormat !== "csv" && rawFormat !== "ndjson") {
          throw httpError(400, "Query parameter 'format' must be 'csv' or 'ndjson'.");
        }
        const MAX_HTTP_EXPORT_ENTRIES = 50_000;
        const MAX_HTTP_EXPORT_BYTES = 32 * 1024 * 1024; // 32 MiB ceiling
        const chunks: string[] = [];
        let exportedCount = 0;
        let exportedBytes = 0;
        let truncated = false;
        if (rawFormat === "csv") {
          const headerLine = `${SPILLOVER_LEDGER_CSV_HEADER}\r\n`;
          chunks.push(headerLine);
          exportedBytes += Buffer.byteLength(headerLine, "utf8");
        }
        for (const entry of store.iterateLedgerEntries()) {
          if (exportedCount >= MAX_HTTP_EXPORT_ENTRIES) {
            truncated = true;
            break;
          }
          let line: string | null = null;
          if (rawFormat === "csv") {
            const row = formatSpilloverLedgerCsvRow(entry);
            if (row !== null) line = `${row}\r\n`;
          } else {
            line = `${JSON.stringify(entry)}\n`;
          }
          if (line !== null) {
            const lineBytes = Buffer.byteLength(line, "utf8");
            if (exportedBytes + lineBytes > MAX_HTTP_EXPORT_BYTES) {
              truncated = true;
              break;
            }
            chunks.push(line);
            exportedBytes += lineBytes;
            exportedCount += 1;
          }
        }
        const body = chunks.join("");
        res.writeHead(200, {
          "content-type":
            rawFormat === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
          "content-length": Buffer.byteLength(body, "utf8"),
          "content-disposition":
            rawFormat === "csv"
              ? 'attachment; filename="headrace-spillover-ledger.csv"'
              : 'attachment; filename="headrace-spillover-ledger.ndjson"',
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-headrace-exported-entries": String(exportedCount),
          "x-headrace-truncated": truncated ? "true" : "false",
        });
        res.end(body);
        return;
      }

      if (method === "GET" && url.pathname === "/api/host/headroom") {
        sendJson(res, 200, getCachedHostHeadroom(nowMs));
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
        const mcpRes = await handleMcpJsonRpcRequest(body, {
          accounts: activeAccountsView(),
          authBroker,
          store,
          hiveStore,
          coordStore,
          trajectoryTracker,
          quotaReservations,
          customModels: store.loadCustomModels(),
          onHiveEvent: broadcastHiveEvent,
          consolidationCompleter,
          radarScanRoots: options.radarScanRoots,
          headraceHome: options.headraceHome,
          nowMs,
          getCachedRadar,
          getCachedHostHeadroom,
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
        const visibleAccounts = activeAccountsView();
        authBroker.reconcileClock(visibleAccounts, nowMs);

        if (body.preferredModel !== undefined && typeof body.preferredModel !== "string") {
          throw httpError(400, "Field 'preferredModel' must be a string.");
        }
        let parsedPreferred: ReturnType<typeof parseVirtualModelAlias>;
        try {
          parsedPreferred = parseVirtualModelAlias(body.preferredModel);
        } catch (err) {
          throw httpError(400, err instanceof Error ? err.message : "Invalid 'preferredModel'.");
        }

        const taskClass = parseStrictEnum(
          body.taskClass,
          VALID_TASK_CLASSES,
          "taskClass",
          parsedPreferred.taskClass ?? "backend_implementation",
        );
        const preset = parseStrictEnum(
          body.preset,
          VALID_PRESETS,
          "preset",
          parsedPreferred.preset ?? "balanced",
        );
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
        if (requireModel && parsedPreferred.isVirtual) {
          throw httpError(
            400,
            "Field 'requireModel: true' requires a concrete model ID, not a virtual routing alias.",
          );
        }

        const routingRequest: RoutingRequest = {
          promptSummary:
            typeof body.promptSummary === "string" ? body.promptSummary : "Route simulation",
          taskClass,
          preset,
          weight,
          trustTier,
          preferredModel: parsedPreferred.concreteModel,
          requireModel,
          requireZeroDataRetention,
        };

        const customModels = store.loadCustomModels();
        const decision = routeTask(visibleAccounts, routingRequest, {
          nowMs,
          observations: store.loadObservations(),
          customModelCatalog: customModels.models,
          customBenchmarkPriors: customModels.benchmarkPriors,
          trajectories: trajectoryTracker.forecastPool(visibleAccounts, nowMs),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
          quotaReservations,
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

        const visibleAccounts = activeAccountsView();
        authBroker.reconcileClock(visibleAccounts, nowMs);
        const customModels = store.loadCustomModels();
        const plan = composeGoal(goal, visibleAccounts, {
          nowMs,
          packId,
          preset,
          trustTier,
          requireZeroDataRetention,
          headraceHome: options.headraceHome,
          observations: store.loadObservations(),
          customModelCatalog: customModels.models,
          customBenchmarkPriors: customModels.benchmarkPriors,
          trajectories: trajectoryTracker.forecastPool(visibleAccounts, nowMs),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
          quotaReservations,
        });
        sendJson(res, 200, projectSafeComposedPlan(plan));
        return;
      }

      if (method === "GET" && url.pathname === "/v1/hive/blackboard") {
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo({
          workspaceId: url.searchParams.get("workspaceId"),
          repoId: url.searchParams.get("repoId"),
        });
        const maxTrustTier = parseStrictEnum(
          url.searchParams.get("maxTrustTier") ?? undefined,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const rawKinds = url.searchParams.get("kinds") ?? url.searchParams.get("kind");
        const kinds = rawKinds
          ? parseStrictKindsField(
              rawKinds
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
              "kinds",
            )
          : undefined;
        const rawFiles = url.searchParams.get("focusFiles");
        const focusFiles = rawFiles
          ? rawFiles
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const includeStale = parseStrictQueryBool(
          url.searchParams.get("includeStale"),
          "includeStale",
          true,
        );
        const includeQuarantined = parseStrictQueryBool(
          url.searchParams.get("includeQuarantined"),
          "includeQuarantined",
          false,
        );
        const allowZeroDataRetention = parseStrictQueryBool(
          url.searchParams.get("allowZeroDataRetention"),
          "allowZeroDataRetention",
          maxTrustTier === "regulated",
        );
        const rawLimit = url.searchParams.get("limit");
        let limit = 30;
        if (rawLimit !== null) {
          const parsedLimit = Number(rawLimit);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
            throw httpError(400, "Query parameter 'limit' must be an integer between 1 and 100.");
          }
          limit = parsedLimit;
        }
        const runId = url.searchParams.get("runId")?.trim() || undefined;
        const hits = hiveStore.query({
          workspaceId,
          scope: "blackboard",
          kinds,
          focusFiles,
          maxTrustTier,
          allowZeroDataRetention,
          includeStale,
          includeQuarantined,
          runId,
          limit,
          nowMs,
        });
        sendJson(res, 200, {
          workspaceId,
          summary: hiveStore.summarize(workspaceId, {
            nowMs,
            maxTrustTier,
            allowZeroDataRetention,
          }),
          records: hits.map((h) => h.record),
          hits,
        });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/hive/blackboard") {
        const body = await readJsonBody(req);
        assertNoHostPathFields(body);
        const { workspaceId, repoId } = parseSafeHttpWorkspaceAndRepo(body);
        if (typeof body.kind !== "string" || !HIVE_RECORD_KINDS.has(body.kind as HiveRecordKind)) {
          throw httpError(400, "Field 'kind' is required and must be a valid Hive record kind.");
        }
        const kind = body.kind as HiveRecordKind;
        const title = typeof body.title === "string" ? body.title.trim() : "";
        const summary = typeof body.summary === "string" ? body.summary.trim() : "";
        if (!title || !summary) {
          throw httpError(400, "Fields 'title' and 'summary' must be non-empty strings.");
        }
        if (body.details !== undefined && typeof body.details !== "string") {
          throw httpError(400, "Field 'details' must be a string.");
        }
        // Validate optional `scope` enum if provided, then clamp external HTTP posts to "blackboard"
        // so durable `scope: "memory"` requires explicit `/v1/hive/blackboard/promote` or consolidation.
        parseStrictEnum(body.scope, VALID_HIVE_POST_SCOPES, "scope", "blackboard");
        const scope: HiveScope = "blackboard";
        const trustTier = parseStrictEnum(
          body.trustTier,
          VALID_TRUST_TIERS,
          "trustTier",
          "private",
        );
        const requireZeroDataRetention = parseStrictOptionalBoolField(
          body.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        const origin = parseStrictEnum(body.origin, VALID_HIVE_ORIGINS, "origin", "agent");
        parseStrictEnum(
          body.verificationStatus,
          VALID_HIVE_VERIFICATION,
          "verificationStatus",
          "unverified",
        );
        const agentId = parseStrictOptionalStringField(body.agentId, "agentId", 80);
        const accountId = parseStrictOptionalStringField(body.accountId, "accountId", 80);
        const modelId = parseStrictOptionalStringField(body.modelId, "modelId", 80);
        const explicitFamily =
          body.modelFamily !== undefined
            ? parseStrictEnum(body.modelFamily, VALID_MODEL_FAMILIES, "modelFamily", "openai")
            : undefined;
        const modelFamily =
          explicitFamily ?? (modelId ? lookupModelSpec(modelId).family : undefined);
        const runId = parseStrictOptionalStringField(body.runId, "runId", 80);
        const stageId = parseStrictOptionalStringField(body.stageId, "stageId", 80);
        const commitSha = parseStrictOptionalStringField(body.commitSha, "commitSha", 40);
        const relatedFiles = parseStrictStringArrayField(body.relatedFiles, "relatedFiles", 32);
        const tags = parseStrictStringArrayField(body.tags, "tags", 20);
        const rawLinks = parseStrictStringArrayField(body.linkedRecordIds, "linkedRecordIds", 16);
        const linkedRecordIds = rawLinks?.map((linkId) => assertSafeRecordId(linkId));

        let supersedesId: string | undefined;
        if (body.supersedesId !== undefined) {
          if (typeof body.supersedesId !== "string") {
            throw httpError(400, "Field 'supersedesId' must be a string.");
          }
          supersedesId = assertSafeRecordId(body.supersedesId);
        }
        if (body.evidencePackId !== undefined) {
          if (typeof body.evidencePackId !== "string") {
            throw httpError(400, "Field 'evidencePackId' must be a string.");
          }
          assertSafeRecordId(body.evidencePackId);
        }
        let ttlMs: number | undefined;
        if (body.ttlMs !== undefined) {
          if (
            typeof body.ttlMs !== "number" ||
            !Number.isInteger(body.ttlMs) ||
            body.ttlMs < 60_000 ||
            body.ttlMs > 365 * 24 * 60 * 60 * 1000
          ) {
            throw httpError(400, "Field 'ttlMs' must be an integer >= 60000.");
          }
          ttlMs = body.ttlMs;
        }

        // External HTTP callers may only post as "agent", "sandbox", or "radar" (never "human"/"dag")
        // and cannot self-attest "verified" at post time — promotion requires `/v1/hive/blackboard/promote`.
        const effectiveVerification: HiveVerificationStatus =
          origin === "sandbox" ? "quarantined" : "unverified";

        const posted = await hiveStore.post(
          {
            workspaceId,
            repoId,
            scope,
            kind,
            title,
            summary,
            details: body.details as string | undefined,
            relatedFiles,
            tags,
            linkedRecordIds,
            trustTier,
            requireZeroDataRetention,
            verificationStatus: effectiveVerification,
            supersedesId,
            ttlMs,
            provenance: {
              origin,
              agentId,
              accountId,
              modelId,
              modelFamily,
              runId,
              stageId,
              commitSha,
            },
          },
          nowMs,
        );
        broadcastHiveEvent({
          type: "hive_blackboard",
          action: "posted",
          workspaceId,
          record: posted.record,
        });
        sendJson(res, posted.deduplicated ? 200 : 201, posted);
        return;
      }

      if (method === "POST" && url.pathname === "/v1/hive/blackboard/promote") {
        const body = await readJsonBody(req);
        assertNoHostPathFields(body);
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo(body);
        if (typeof body.recordId !== "string" || !body.recordId.trim()) {
          throw httpError(400, "Field 'recordId' is required.");
        }
        const recordId = assertSafeRecordId(body.recordId);
        const maxTrustTier = parseStrictEnum(
          body.maxTrustTier,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const targetScope =
          body.targetScope !== undefined
            ? parseStrictEnum(body.targetScope, VALID_HIVE_POST_SCOPES, "targetScope", "blackboard")
            : undefined;
        let targetKind: HiveMemoryKind | undefined;
        if (body.targetKind !== undefined) {
          if (
            typeof body.targetKind !== "string" ||
            !HIVE_MEMORY_KINDS.has(body.targetKind as HiveMemoryKind)
          ) {
            throw httpError(400, "Field 'targetKind' must be a valid Hive memory kind.");
          }
          targetKind = body.targetKind as HiveMemoryKind;
        }
        let evidencePackId: string | undefined;
        if (body.evidencePackId !== undefined) {
          if (typeof body.evidencePackId !== "string") {
            throw httpError(400, "Field 'evidencePackId' must be a string.");
          }
          evidencePackId = assertSafeRecordId(body.evidencePackId);
        }
        const verifierId = parseStrictOptionalStringField(body.verifierId, "verifierId", 80);
        const record = await hiveStore.promote({
          workspaceId,
          recordId,
          targetScope,
          targetKind,
          evidencePackId,
          verifierId,
          maxTrustTier,
          nowMs,
        });
        broadcastHiveEvent({
          type: "hive_blackboard",
          action: "promoted",
          workspaceId,
          record,
        });
        sendJson(res, 200, { record });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/hive/blackboard/reject") {
        const body = await readJsonBody(req);
        assertNoHostPathFields(body);
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo(body);
        if (typeof body.recordId !== "string" || !body.recordId.trim()) {
          throw httpError(400, "Field 'recordId' is required.");
        }
        const recordId = assertSafeRecordId(body.recordId);
        const maxTrustTier = parseStrictEnum(
          body.maxTrustTier,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        if (body.reason !== undefined && typeof body.reason !== "string") {
          throw httpError(400, "Field 'reason' must be a string.");
        }
        const verifierId = parseStrictOptionalStringField(body.verifierId, "verifierId", 80);
        const record = await hiveStore.reject({
          workspaceId,
          recordId,
          reason: body.reason as string | undefined,
          verifierId,
          maxTrustTier,
          nowMs,
        });
        broadcastHiveEvent({
          type: "hive_blackboard",
          action: "rejected",
          workspaceId,
          record,
        });
        sendJson(res, 200, { record });
        return;
      }

      if (method === "GET" && url.pathname === "/v1/hive/leases") {
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo({
          workspaceId: url.searchParams.get("workspaceId"),
          repoId: url.searchParams.get("repoId"),
        });
        const maxTrustTier = parseStrictEnum(
          url.searchParams.get("maxTrustTier") ?? undefined,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const allowZeroDataRetention = parseStrictQueryBool(
          url.searchParams.get("allowZeroDataRetention"),
          "allowZeroDataRetention",
          maxTrustTier === "regulated",
        );
        const includeQuarantined = parseStrictQueryBool(
          url.searchParams.get("includeQuarantined"),
          "includeQuarantined",
          false,
        );
        const leases = coordStore.listActiveLeases(workspaceId, {
          nowMs,
          maxTrustTier,
          allowZeroDataRetention,
          includeQuarantined,
        });
        sendJson(res, 200, { workspaceId, leases });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/hive/leases/claim") {
        const body = await readJsonBody(req);
        assertNoHostPathFields(body);
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo(body);
        const agentId = parseStrictOptionalStringField(body.agentId, "agentId", 80);
        // Validate string without pre-redaction truncation so long JWTs / URL creds redact cleanly in coordStore.
        if (body.intent !== undefined && typeof body.intent !== "string") {
          throw httpError(400, "Field 'intent' must be a string.");
        }
        const intent = typeof body.intent === "string" ? body.intent.trim() : "";
        if (intent.length > 65_536) {
          throw httpError(400, "Field 'intent' exceeds maximum 65536 character length.");
        }
        if (
          body.expectedDeliverable !== undefined &&
          typeof body.expectedDeliverable !== "string"
        ) {
          throw httpError(400, "Field 'expectedDeliverable' must be a string.");
        }
        const expectedDeliverableRaw =
          typeof body.expectedDeliverable === "string"
            ? body.expectedDeliverable.trim() || undefined
            : undefined;
        if (expectedDeliverableRaw && expectedDeliverableRaw.length > 65_536) {
          throw httpError(
            400,
            "Field 'expectedDeliverable' exceeds maximum 65536 character length.",
          );
        }
        const scopePaths = parseStrictStringArrayField(body.scopePaths, "scopePaths", 32);
        if (!agentId || !intent || !scopePaths || scopePaths.length === 0) {
          throw httpError(
            400,
            "Fields 'agentId', 'scopePaths' (non-empty string[]), and 'intent' are required.",
          );
        }
        const mode = parseStrictEnum(body.mode, HIVE_LEASE_MODES, "mode", "exclusive_write");
        const origin = parseStrictEnum(body.origin, VALID_HIVE_ORIGINS, "origin", "agent");
        const trustTier = parseStrictEnum(
          body.trustTier,
          VALID_TRUST_TIERS,
          "trustTier",
          "private",
        );
        const requireZeroDataRetention = parseStrictOptionalBoolField(
          body.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        const allowConflict = parseStrictOptionalBoolField(
          body.allowConflict,
          "allowConflict",
          false,
        );
        let ttlMs: number | undefined;
        if (body.ttlMs !== undefined) {
          if (
            typeof body.ttlMs !== "number" ||
            !Number.isInteger(body.ttlMs) ||
            body.ttlMs < 30_000 ||
            body.ttlMs > 7_200_000
          ) {
            throw httpError(400, "Field 'ttlMs' must be an integer between 30000 and 7200000.");
          }
          ttlMs = body.ttlMs;
        }
        const modelFamily =
          body.modelFamily !== undefined
            ? parseStrictEnum(body.modelFamily, VALID_MODEL_FAMILIES, "modelFamily", "openai")
            : undefined;
        const result = await coordStore.claimLease(
          {
            workspaceId,
            origin,
            trustTier,
            requireZeroDataRetention,
            agentId,
            role: parseStrictOptionalStringField(body.role, "role", 64),
            runId: parseStrictOptionalStringField(body.runId, "runId", 80),
            stageId: parseStrictOptionalStringField(body.stageId, "stageId", 80),
            modelFamily,
            mode: mode as HiveLeaseMode,
            scopePaths,
            intent,
            expectedDeliverable: expectedDeliverableRaw,
            ttlMs,
            allowConflict,
          },
          nowMs,
        );
        if (result.granted && result.lease) {
          broadcastHiveEvent({
            type: "hive_lease",
            action: result.renewed ? "renewed" : "claimed",
            workspaceId,
            lease: result.lease,
          });
        }
        sendJson(res, result.granted ? (result.renewed ? 200 : 201) : 409, result);
        return;
      }

      if (method === "POST" && url.pathname === "/v1/hive/leases/renew") {
        const body = await readJsonBody(req);
        assertNoHostPathFields(body);
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo(body);
        if (typeof body.leaseId !== "string" || !body.leaseId.trim()) {
          throw httpError(400, "Field 'leaseId' is required.");
        }
        const leaseId = assertSafeRecordId(body.leaseId);
        const agentId = parseStrictOptionalStringField(body.agentId, "agentId", 80);
        if (!agentId) {
          throw httpError(400, "Field 'agentId' is required.");
        }
        let ttlMs: number | undefined;
        if (body.ttlMs !== undefined) {
          if (
            typeof body.ttlMs !== "number" ||
            !Number.isInteger(body.ttlMs) ||
            body.ttlMs < 30_000 ||
            body.ttlMs > 7_200_000
          ) {
            throw httpError(400, "Field 'ttlMs' must be an integer between 30000 and 7200000.");
          }
          ttlMs = body.ttlMs;
        }
        const lease = await coordStore.renewLease({
          workspaceId,
          leaseId,
          agentId,
          ttlMs,
          nowMs,
        });
        broadcastHiveEvent({
          type: "hive_lease",
          action: "renewed",
          workspaceId,
          lease,
        });
        sendJson(res, 200, { lease });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/hive/leases/release") {
        const body = await readJsonBody(req);
        assertNoHostPathFields(body);
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo(body);
        if (typeof body.leaseId !== "string" || !body.leaseId.trim()) {
          throw httpError(400, "Field 'leaseId' is required.");
        }
        const leaseId = assertSafeRecordId(body.leaseId);
        const agentId = parseStrictOptionalStringField(body.agentId, "agentId", 80);
        const force = parseStrictOptionalBoolField(body.force, "force", false);
        const released = await coordStore.releaseLease({
          workspaceId,
          leaseId,
          agentId,
          force,
          nowMs,
        });
        if (released.released) {
          broadcastHiveEvent({
            type: "hive_lease",
            action: "released",
            workspaceId,
            leaseId,
            quarantined: released.releasedLease?.quarantined,
            trustTier: released.releasedLease?.trustTier,
            requireZeroDataRetention: released.releasedLease?.requireZeroDataRetention,
          });
        }
        sendJson(res, 200, { released: released.released, leaseId: released.leaseId });
        return;
      }

      if (method === "GET" && url.pathname === "/v1/hive/signals") {
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo({
          workspaceId: url.searchParams.get("workspaceId"),
          repoId: url.searchParams.get("repoId"),
        });
        const rawSince = url.searchParams.get("sinceSeq");
        let sinceSeq = 0;
        if (rawSince !== null) {
          const parsed = Number(rawSince);
          if (!Number.isInteger(parsed) || parsed < 0) {
            throw httpError(400, "Query parameter 'sinceSeq' must be a non-negative integer.");
          }
          sinceSeq = parsed;
        }
        const maxTrustTier = parseStrictEnum(
          url.searchParams.get("maxTrustTier") ?? undefined,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const allowZeroDataRetention = parseStrictQueryBool(
          url.searchParams.get("allowZeroDataRetention"),
          "allowZeroDataRetention",
          false,
        );
        const includeQuarantined = parseStrictQueryBool(
          url.searchParams.get("includeQuarantined"),
          "includeQuarantined",
          false,
        );
        const rawFiles = url.searchParams.get("focusFiles");
        const focusFiles = rawFiles
          ? rawFiles
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const rawLimit = url.searchParams.get("limit");
        let limit = 25;
        if (rawLimit !== null) {
          const parsed = Number(rawLimit);
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
            throw httpError(400, "Query parameter 'limit' must be an integer between 1 and 100.");
          }
          limit = parsed;
        }
        const delta = coordStore.pollDelta({
          workspaceId,
          agentId: url.searchParams.get("agentId")?.trim() || undefined,
          role: url.searchParams.get("role")?.trim() || undefined,
          focusFiles,
          sinceSeq,
          maxTrustTier,
          allowZeroDataRetention,
          includeQuarantined,
          limit,
          nowMs,
        });
        sendJson(res, 200, delta);
        return;
      }

      if (method === "POST" && url.pathname === "/v1/hive/signals") {
        const body = await readJsonBody(req);
        assertNoHostPathFields(body);
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo(body);
        if (typeof body.kind !== "string" || !HIVE_SIGNAL_KINDS.has(body.kind as HiveSignalKind)) {
          throw httpError(400, "Field 'kind' is required and must be a valid Hive signal kind.");
        }
        const fromAgentId = parseStrictOptionalStringField(body.fromAgentId, "fromAgentId", 80);
        // Validate string without pre-redaction truncation so long JWTs / multi-KB PEM keys redact cleanly.
        if (body.summary !== undefined && typeof body.summary !== "string") {
          throw httpError(400, "Field 'summary' must be a string.");
        }
        const summary = typeof body.summary === "string" ? body.summary.trim() : "";
        if (summary.length > 65_536) {
          throw httpError(400, "Field 'summary' exceeds maximum 65536 character length.");
        }
        if (!fromAgentId || !summary) {
          throw httpError(400, "Fields 'fromAgentId' and 'summary' must be non-empty strings.");
        }
        const origin = parseStrictEnum(body.origin, VALID_HIVE_ORIGINS, "origin", "agent");
        const trustTier = parseStrictEnum(
          body.trustTier,
          VALID_TRUST_TIERS,
          "trustTier",
          "private",
        );
        const requireZeroDataRetention = parseStrictOptionalBoolField(
          body.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        const fromModelFamily =
          body.fromModelFamily !== undefined
            ? parseStrictEnum(
                body.fromModelFamily,
                VALID_MODEL_FAMILIES,
                "fromModelFamily",
                "openai",
              )
            : undefined;
        let ttlMs: number | undefined;
        if (body.ttlMs !== undefined) {
          if (
            typeof body.ttlMs !== "number" ||
            !Number.isInteger(body.ttlMs) ||
            body.ttlMs < 60_000 ||
            body.ttlMs > 604_800_000
          ) {
            throw httpError(400, "Field 'ttlMs' must be an integer between 60000 and 604800000.");
          }
          ttlMs = body.ttlMs;
        }
        const refRecordIdRaw = parseStrictOptionalStringField(body.refRecordId, "refRecordId", 96);
        const refLeaseIdRaw = parseStrictOptionalStringField(body.refLeaseId, "refLeaseId", 96);
        const emitted = await coordStore.emitSignal(
          {
            workspaceId,
            kind: body.kind as HiveSignalKind,
            origin,
            fromAgentId,
            fromRole: parseStrictOptionalStringField(body.fromRole, "fromRole", 64),
            fromModelFamily,
            runId: parseStrictOptionalStringField(body.runId, "runId", 80),
            stageId: parseStrictOptionalStringField(body.stageId, "stageId", 80),
            toAgentId: parseStrictOptionalStringField(body.toAgentId, "toAgentId", 80),
            toRole: parseStrictOptionalStringField(body.toRole, "toRole", 64),
            scopeFiles: parseStrictStringArrayField(body.scopeFiles, "scopeFiles", 32),
            summary,
            refRecordId: refRecordIdRaw ? assertSafeRecordId(refRecordIdRaw) : undefined,
            refLeaseId: refLeaseIdRaw ? assertSafeRecordId(refLeaseIdRaw) : undefined,
            idempotencyKey: parseStrictOptionalStringField(
              body.idempotencyKey,
              "idempotencyKey",
              96,
            ),
            trustTier,
            requireZeroDataRetention,
            ttlMs,
          },
          nowMs,
        );
        if (!emitted.deduplicated) {
          broadcastHiveEvent({
            type: "hive_signal",
            workspaceId,
            signal: emitted.signal,
          });
        }
        sendJson(res, emitted.deduplicated ? 200 : 201, emitted);
        return;
      }

      if (method === "GET" && url.pathname === "/v1/hive/events") {
        if (closingGateway) {
          sendJson(res, 503, { error: "Gateway is shutting down." });
          return;
        }
        if (hiveSseSubscribers.size >= MAX_HIVE_SSE_SUBSCRIBERS) {
          sendJson(res, 429, {
            error: `Too many concurrent Hive SSE subscribers (limit ${MAX_HIVE_SSE_SUBSCRIBERS}).`,
          });
          return;
        }
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo({
          workspaceId: url.searchParams.get("workspaceId"),
          repoId: url.searchParams.get("repoId"),
        });
        const maxTrustTier = parseStrictEnum(
          url.searchParams.get("maxTrustTier") ?? undefined,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const allowZeroDataRetention = parseStrictQueryBool(
          url.searchParams.get("allowZeroDataRetention"),
          "allowZeroDataRetention",
          false,
        );
        const includeQuarantined = parseStrictQueryBool(
          url.searchParams.get("includeQuarantined"),
          "includeQuarantined",
          false,
        );
        const parseNonNegSeq = (raw: string | null, label: string): number | null => {
          if (raw === null || raw === "") return null;
          const parsed = Number(raw);
          if (!Number.isInteger(parsed) || parsed < 0) {
            throw httpError(400, `${label} must be a non-negative integer.`);
          }
          return parsed;
        };
        const urlSince = parseNonNegSeq(url.searchParams.get("sinceSeq"), "sinceSeq");
        const headerSince = parseNonNegSeq(
          typeof req.headers["last-event-id"] === "string"
            ? req.headers["last-event-id"].trim()
            : null,
          "Last-Event-ID",
        );
        // When EventSource reconnects with a static ?sinceSeq=0 URL and Last-Event-ID header,
        // resume from the greater cursor so reconnections never replay old signals.
        const sinceSeq = Math.max(urlSince ?? 0, headerSince ?? 0);
        const rawFiles = url.searchParams.get("focusFiles");
        const focusFiles = sanitizeRelatedFiles(
          rawFiles
            ? rawFiles
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : [],
        );
        const agentId = url.searchParams.get("agentId")?.trim() || undefined;
        const role = url.searchParams.get("role")?.trim() || undefined;

        // Run full catch-up over the entire signal ring BEFORE writing HTTP 200 headers so
        // store errors fail cleanly with JSON and >50-signal bursts never lose events.
        const catchUpSignals: HiveSignal[] = [];
        let scanSeq = sinceSeq;
        let latestSeq = 0;
        let activePeerLeases: HiveScopeLease[] = [];
        for (let page = 0; page < 4; page += 1) {
          const batch = coordStore.pollDelta({
            workspaceId,
            agentId,
            role,
            focusFiles,
            sinceSeq: scanSeq,
            maxTrustTier,
            allowZeroDataRetention,
            includeQuarantined,
            limit: 100,
            nowMs,
          });
          latestSeq = batch.latestSeq;
          activePeerLeases = batch.activePeerLeases;
          if (batch.signals.length === 0) {
            scanSeq = Math.max(scanSeq, batch.cursor);
            break;
          }
          catchUpSignals.push(...batch.signals);
          scanSeq = batch.cursor;
          if (batch.signals.length < 100 || scanSeq >= latestSeq) break;
        }

        if (closingGateway) {
          sendJson(res, 503, { error: "Gateway is shutting down." });
          return;
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-content-type-options": "nosniff",
        });

        const sub: HiveSseSubscriber = {
          res,
          workspaceId,
          agentId,
          role,
          focusFiles,
          maxTrustTier,
          allowZeroDataRetention,
          includeQuarantined,
        };
        const cleanup = () => {
          dropSseSubscriber(sub);
        };
        req.once("close", cleanup);
        res.once("close", cleanup);
        res.once("error", cleanup);

        if (!safeWriteSse(sub, `: connected workspace=${workspaceId}\n\n`)) return;
        for (const sig of catchUpSignals) {
          if (
            !safeWriteSse(
              sub,
              `id: ${sig.seq}\nevent: hive_signal\ndata: ${JSON.stringify(sig)}\n\n`,
            )
          ) {
            return;
          }
        }
        if (
          !safeWriteSse(
            sub,
            `event: hive_snapshot\ndata: ${JSON.stringify({
              workspaceId,
              cursor: scanSeq,
              latestSeq,
              activePeerLeases,
            })}\n\n`,
          )
        ) {
          return;
        }

        hiveSseSubscribers.add(sub);
        ensureSseHeartbeat();
        return;
      }

      if ((method === "GET" || method === "POST") && url.pathname === "/v1/hive/memory/query") {
        if (method === "GET") {
          const { workspaceId } = parseSafeHttpWorkspaceAndRepo({
            workspaceId: url.searchParams.get("workspaceId"),
            repoId: url.searchParams.get("repoId"),
          });
          const query = url.searchParams.get("query") ?? url.searchParams.get("q") ?? undefined;
          const scope = parseStrictEnum(
            url.searchParams.get("scope") ?? undefined,
            VALID_HIVE_SCOPES,
            "scope",
            "all",
          );
          const maxTrustTier = parseStrictEnum(
            url.searchParams.get("maxTrustTier") ?? undefined,
            VALID_TRUST_TIERS,
            "maxTrustTier",
            "private",
          );
          const rawKinds = url.searchParams.get("kinds") ?? url.searchParams.get("kind");
          const kinds = rawKinds
            ? parseStrictKindsField(
                rawKinds
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean),
                "kinds",
              )
            : undefined;
          const rawFiles = url.searchParams.get("focusFiles");
          const focusFiles = rawFiles
            ? rawFiles
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined;
          const includeStale = parseStrictQueryBool(
            url.searchParams.get("includeStale"),
            "includeStale",
            true,
          );
          const includeQuarantined = parseStrictQueryBool(
            url.searchParams.get("includeQuarantined"),
            "includeQuarantined",
            false,
          );
          const allowZeroDataRetention = parseStrictQueryBool(
            url.searchParams.get("allowZeroDataRetention"),
            "allowZeroDataRetention",
            maxTrustTier === "regulated",
          );
          const diverse = parseStrictQueryBool(url.searchParams.get("diverse"), "diverse", true);
          const enableGraphExpansion = parseStrictQueryBool(
            url.searchParams.get("enableGraphExpansion"),
            "enableGraphExpansion",
            true,
          );
          const rawLimit = url.searchParams.get("limit");
          let limit = 15;
          if (rawLimit !== null) {
            const parsedLimit = Number(rawLimit);
            if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
              throw httpError(400, "Query parameter 'limit' must be an integer between 1 and 100.");
            }
            limit = parsedLimit;
          }
          const hits = hiveStore.query({
            workspaceId,
            query,
            scope,
            kinds,
            focusFiles,
            maxTrustTier,
            allowZeroDataRetention,
            includeStale,
            includeQuarantined,
            diverse,
            enableGraphExpansion,
            limit,
            nowMs,
          });
          sendJson(res, 200, {
            workspaceId,
            summary: hiveStore.summarize(workspaceId, {
              nowMs,
              maxTrustTier,
              allowZeroDataRetention,
            }),
            hits,
          });
          return;
        }

        const body = await readJsonBody(req);
        assertNoHostPathFields(body);
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo(body);
        if (body.query !== undefined && typeof body.query !== "string") {
          throw httpError(400, "Field 'query' must be a string.");
        }
        const scope = parseStrictEnum(body.scope, VALID_HIVE_SCOPES, "scope", "all");
        const kinds = parseStrictKindsField(body.kinds, "kinds");
        const focusFiles = parseStrictStringArrayField(body.focusFiles, "focusFiles", 32);
        const maxTrustTier = parseStrictEnum(
          body.maxTrustTier,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const allowZeroDataRetention = parseStrictOptionalBoolField(
          body.allowZeroDataRetention,
          "allowZeroDataRetention",
          maxTrustTier === "regulated",
        );
        const includeStale = parseStrictOptionalBoolField(body.includeStale, "includeStale", true);
        const includeQuarantined = parseStrictOptionalBoolField(
          body.includeQuarantined,
          "includeQuarantined",
          false,
        );
        const diverse = parseStrictOptionalBoolField(body.diverse, "diverse", true);
        const enableGraphExpansion = parseStrictOptionalBoolField(
          body.enableGraphExpansion,
          "enableGraphExpansion",
          true,
        );
        let limit = 15;
        if (body.limit !== undefined) {
          if (
            typeof body.limit !== "number" ||
            !Number.isInteger(body.limit) ||
            body.limit < 1 ||
            body.limit > 100
          ) {
            throw httpError(400, "Field 'limit' must be an integer between 1 and 100.");
          }
          limit = body.limit;
        }
        const hits = hiveStore.query({
          workspaceId,
          query: body.query as string | undefined,
          scope,
          kinds,
          focusFiles,
          maxTrustTier,
          allowZeroDataRetention,
          includeStale,
          includeQuarantined,
          diverse,
          enableGraphExpansion,
          limit,
          nowMs,
        });
        sendJson(res, 200, {
          workspaceId,
          summary: hiveStore.summarize(workspaceId, {
            nowMs,
            maxTrustTier,
            allowZeroDataRetention,
          }),
          hits,
        });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/hive/handoff") {
        const body = await readJsonBody(req);
        assertNoHostPathFields(body);
        const ws = parseSafeHttpWorkspaceField(body.workspaceId, "workspaceId");
        const repo = parseSafeHttpWorkspaceField(body.repoId, "repoId");
        const workspaceId = ws ?? repo;
        if (body.sessionId !== undefined && typeof body.sessionId !== "string") {
          throw httpError(400, "Field 'sessionId' must be a string.");
        }
        if (body.transcriptText !== undefined && typeof body.transcriptText !== "string") {
          throw httpError(400, "Field 'transcriptText' must be a string.");
        }
        if (body.goal !== undefined && typeof body.goal !== "string") {
          throw httpError(400, "Field 'goal' must be a string.");
        }
        const fromTool = parseStrictEnum(body.fromTool, VALID_HANDOFF_TOOLS, "fromTool", "manual");
        const maxTrustTier = parseStrictEnum(
          body.maxTrustTier,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const requireZeroDataRetention = parseStrictOptionalBoolField(
          body.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        let tokenBudget: number | undefined;
        if (body.tokenBudget !== undefined) {
          if (
            typeof body.tokenBudget !== "number" ||
            !Number.isInteger(body.tokenBudget) ||
            body.tokenBudget < 400 ||
            body.tokenBudget > 6000
          ) {
            throw httpError(400, "Field 'tokenBudget' must be an integer between 400 and 6000.");
          }
          tokenBudget = body.tokenBudget;
        }
        const recordOnBlackboard = parseStrictOptionalBoolField(
          body.recordOnBlackboard,
          "recordOnBlackboard",
          false,
        );
        const sessionId =
          typeof body.sessionId === "string" && body.sessionId.trim()
            ? body.sessionId.trim()
            : undefined;
        const goalOverride =
          typeof body.goal === "string" && body.goal.trim() ? body.goal.trim() : undefined;

        const visibleAccounts = activeAccountsView();
        authBroker.reconcileClock(visibleAccounts, nowMs);
        const capsule = await buildHandoffCapsule({
          workspaceId,
          sessionId,
          transcriptText: body.transcriptText as string | undefined,
          fromTool,
          goalOverride,
          pool: visibleAccounts,
          hiveStore,
          maxTrustTier,
          requireZeroDataRetention,
          tokenBudget,
          scanRoots: options.radarScanRoots,
          routerOptions: {
            observations: store.loadObservations(),
            providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
            quotaReservations,
          },
          recordOnBlackboard,
          requireSession: Boolean(sessionId && body.transcriptText === undefined && !goalOverride),
          allowTranscriptCwd: false,
          nowMs,
        });
        sendJson(res, 200, capsule);
        return;
      }

      if (method === "POST" && url.pathname === "/v1/hive/consolidate") {
        const body = await readJsonBody(req);
        assertNoHostPathFields(body);
        const { workspaceId } = parseSafeHttpWorkspaceAndRepo(body);
        const mode = parseStrictEnum(body.mode, VALID_CONSOLIDATE_MODES, "mode", "auto");
        const dryRun = parseStrictOptionalBoolField(body.dryRun, "dryRun", false);
        const allowPayg = parseStrictOptionalBoolField(body.allowPayg, "allowPayg", false);
        const requireZeroDataRetention = parseStrictOptionalBoolField(
          body.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        let minSpilloverPaceRatio: number | undefined;
        if (body.minSpilloverPaceRatio !== undefined) {
          if (
            typeof body.minSpilloverPaceRatio !== "number" ||
            !Number.isFinite(body.minSpilloverPaceRatio) ||
            body.minSpilloverPaceRatio < 0.1 ||
            body.minSpilloverPaceRatio > 10
          ) {
            throw httpError(400, "Field 'minSpilloverPaceRatio' must be a number in [0.1, 10].");
          }
          minSpilloverPaceRatio = body.minSpilloverPaceRatio;
        }
        let minRecordsForLlm: number | undefined;
        if (body.minRecordsForLlm !== undefined) {
          if (
            typeof body.minRecordsForLlm !== "number" ||
            !Number.isInteger(body.minRecordsForLlm) ||
            body.minRecordsForLlm < 1 ||
            body.minRecordsForLlm > 50
          ) {
            throw httpError(400, "Field 'minRecordsForLlm' must be an integer between 1 and 50.");
          }
          minRecordsForLlm = body.minRecordsForLlm;
        }

        const report = await consolidateHiveMemory({
          workspaceId,
          hiveStore,
          store,
          mode,
          dryRun,
          accounts: activeAccountsView(),
          authBroker,
          quotaReservations,
          completer: consolidationCompleter,
          minSpilloverPaceRatio,
          minRecordsForLlm,
          allowPayg,
          requireZeroDataRetention,
          nowMs,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === "POST" && url.pathname === "/v1/chat/completions") {
        const { includeUsageInStream, ...body } = parseOpenAiChatBody(
          await readJsonBody(req, MAX_COMPLETION_BODY_BYTES),
        );
        await executeRoutedCompletion({ req, res, protocol: "openai", body, includeUsageInStream });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/messages") {
        const body = parseAnthropicMessagesBody(await readJsonBody(req, MAX_COMPLETION_BODY_BYTES));
        await executeRoutedCompletion({ req, res, protocol: "anthropic", body });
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
      let statusCode =
        typeof (err as { statusCode?: unknown }).statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 500;
      let message =
        statusCode < 500 && err instanceof Error ? err.message : "Internal server error.";

      if (err instanceof HiveNotFoundError || err instanceof HandoffSessionNotFoundError) {
        statusCode = 404;
        message = err.message;
      } else if (err instanceof HiveValidationError) {
        statusCode = 400;
        message = err.message;
      } else if (err instanceof VaultLockTimeoutError) {
        statusCode = 503;
        message = "Gateway state store is temporarily busy; retry shortly.";
      }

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
    hiveStore,
    coordStore,
    trajectoryTracker,
    quotaReservations,
    persistAuthStateNow,
    probePoolNow,
    async close() {
      if (closePromise) return closePromise;
      closingGateway = true;
      closePromise = (async () => {
        if (backgroundProbeTimer) {
          clearInterval(backgroundProbeTimer);
          backgroundProbeTimer = null;
        }
        if (authPersistTimer) {
          clearTimeout(authPersistTimer);
          authPersistTimer = null;
        }
        if (hiveSseHeartbeat) {
          clearInterval(hiveSseHeartbeat);
          hiveSseHeartbeat = null;
        }
        for (const sub of [...hiveSseSubscribers]) {
          hiveSseSubscribers.delete(sub);
          try {
            if (!sub.res.writableEnded) sub.res.end();
          } catch {
            // Ignore write errors during shutdown.
          }
        }
        if (probePoolInFlight) {
          try {
            await probePoolInFlight;
          } catch {
            // Best-effort wait so in-flight probes finish before final auth-state persistence.
          }
        }
        await poolMutationChain.catch(() => {});
        await persistAuthStateNow();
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
