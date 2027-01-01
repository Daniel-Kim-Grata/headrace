import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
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
  type AccountQuotaPoolConfig,
  type AccountRecord,
  type AdapterKind,
  AuthBroker,
  type AuthErrorSignal,
  type AutoSyncStatus,
  type CollectHostInfraOptions,
  type CollectLocalTelemetryOptions,
  type ConsolidationCompleter,
  type EffortLevel,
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
  type HostInfraHealthSnapshot,
  type LocalTelemetrySnapshot,
  type ModelCapability,
  type ModelFamily,
  ProfileValidationError,
  type ProviderKind,
  type QuotaAlertThresholdOverrides,
  QuotaReservationBook,
  type QuotaSnapshot,
  QuotaTrajectoryTracker,
  type QuotaWindowKind,
  type RadarReport,
  type RefreshResult,
  RequestPacer,
  type RoutingPreset,
  type RoutingProfile,
  type RoutingRequest,
  SPILLOVER_LEDGER_CSV_HEADER,
  type SpilloverSeriesBucketKind,
  type StickyRoutingWindowStats,
  type SwarmAgentRole,
  type SwarmEvent,
  type SwarmEventKind,
  type SwarmRunRecord,
  type SwarmTopology,
  type SwarmWorkerSpec,
  type TaskClass,
  type TaskWeight,
  type TelemetryHistorySource,
  type TrafficClass,
  type TrustTier,
  VALID_QUOTA_WINDOW_KINDS,
  VaultLockTimeoutError,
  WORKFLOW_PACKS,
  type WorkflowPackId,
  applyProfileToRoutingRequest,
  assertSafeAccountId,
  assertSafePoolId,
  assertSafeProfileId,
  assertSafeRecordId,
  assertSafeWorkspaceId,
  auditStoreLedger,
  buildHandoffCapsule,
  buildSpilloverLedgerEntry,
  buildSpilloverTimeSeries,
  buildUsageReportPayload,
  classifyProviderError,
  collectHostInfraHealth,
  collectLocalTelemetry,
  compileSwarmRecipe,
  composeGoal,
  computeAccountSpilloverUrgency,
  computePoolRunwayReport,
  consolidateHiveMemory,
  createDemoPool,
  formatSpilloverLedgerCsvRow,
  getSwarmRecipe,
  isAccountUnavailable,
  isTrustTierAllowed,
  listWorkflowPacks,
  looksLikeContextOverflow,
  lookupModelSpec,
  mergeQuotaSnapshot,
  normalizePlanGroup,
  normalizePoolId,
  parseSafeRepoFilter,
  parseVirtualModelAlias,
  probeHostCapabilities,
  projectSafeInfraHealth,
  redactLocalPathsInTelemetryText,
  removeAccountQuotaWindow,
  resolveModelQuotaPool,
  routeTask,
  sanitizeRelatedFiles,
  scanStalledSessions,
  scopePathsOverlap,
  scrubProfileText,
  scrubSensitiveTelemetryText,
  summarizePoolSpillover,
  summarizeStoreLedger,
  syncLocalTelemetryToPool,
  upsertAccountQuotaWindow,
  withVaultLock,
} from "@headrace/core";
import {
  type SwarmPipelineStageInput,
  type SwarmSpecInput,
  assertSafeSwarmId,
  buildSwarmSpec,
  evaluateHostHeadroom,
  executeSwarm,
  probeHostHeadroom,
  recordFailoverWithDualPoolAwareness,
} from "@headrace/sandboxes";
import { type AlertService, type ExecFileLike, createAlertService } from "./alertService.js";
import {
  buildAnthropicResponseHeaders,
  handleAnthropicCountTokensRequest,
  resolveAnthropicRouteCandidates,
} from "./anthropicCompatRoute.js";
import { type ArenaService, createArenaService, handleArenaHttpRequest } from "./arenaService.js";
import { type AuthHealthService, createAuthHealthService } from "./authHealthService.js";
import { type AutopilotService, createAutopilotService } from "./autopilotService.js";
import { type BatchService, createBatchService } from "./batchService.js";
import { type CalibrationService, createCalibrationService } from "./calibrationService.js";
import {
  AnthropicBlockWriter,
  type ParsedCompletionBody,
  anthropicStopReason,
  asksAboutImage,
  formatAnthropicContent,
  formatOpenAiMessage,
  formatOpenAiToolCallDelta,
  hasImages,
  parseAnthropicMessagesBody,
  parseOpenAiChatBody,
  withoutImages,
} from "./completionProtocols.js";
import { type CostsService, createCostsService } from "./costsService.js";
import { renderDashboardHtml } from "./dashboard.js";
import { type DiagnosticsService, createDiagnosticsService } from "./diagnosticsService.js";
import { type DrillService, createDrillService } from "./drillService.js";
import { type EfficiencyService, createEfficiencyService } from "./efficiencyService.js";
import { type ForecastService, createForecastService } from "./forecastService.js";
import { type GuardrailsService, createGuardrailsService } from "./guardrailsService.js";
import { type HandoffService, createHandoffService } from "./handoffService.js";
import { type HistoryService, createHistoryService } from "./historyService.js";
import { httpError } from "./httpError.js";
import {
  type HiveLiveEvent,
  type McpSwarmStartInput,
  type SanitizedHostHeadroomReport,
  handleMcpJsonRpcRequest,
  projectSafeComposedPlan,
  projectSafeLocalTelemetry,
  projectSafeSwarmDryRunPlan,
  projectSafeSwarmRecord,
} from "./mcp.js";
import {
  type NotificationDnsLookupLike,
  type NotificationsService,
  createNotificationsService,
} from "./notificationsService.js";
import { type ProfilesService, createProfilesService } from "./profilesService.js";
import { type RecipesService, createRecipesService } from "./recipesService.js";
import { type ReplayService, createReplayService } from "./replayService.js";
import { type ReportService, createReportService } from "./reportService.js";
import {
  ResponsesStreamWriter,
  type ToolNames,
  formatResponse,
  parseResponsesBody,
} from "./responsesProtocol.js";
import { type SchedulerService, createSchedulerService } from "./schedulerService.js";
import { type SessionsService, createSessionsService } from "./sessionsService.js";
import { type SetupService, createSetupService } from "./setupService.js";
import { type WorkspacesService, createWorkspacesService } from "./workspacesService.js";

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9._-]{1,96}$/;

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
// A coding agent resends its whole conversation each turn, which passes 1 MiB in ordinary use.
const MAX_COMPLETION_BODY_BYTES = 32 * 1024 * 1024; // 32 MiB
const MAX_POOL_ACCOUNTS = 64;
const MAX_STICKY_SESSIONS = 1000;
const MAX_SESSION_ID_LENGTH = 128;
const MAX_HIVE_SSE_SUBSCRIBERS = 64;
const MAX_SWARM_SSE_SUBSCRIBERS = 64;
const MAX_SSE_BUFFER_BYTES = 256 * 1024; // 256 KiB per-subscriber backpressure ceiling
const HIVE_SSE_HEARTBEAT_MS = 15_000;
const SWARM_SSE_HEARTBEAT_MS = 15_000;
const PROBE_CACHE_TTL_MS = 30_000;
const RADAR_CACHE_TTL_MS = 15_000;
const HEADROOM_CACHE_TTL_MS = 5_000;
const LOCAL_TELEMETRY_CACHE_TTL_MS = 30_000;
const INFRA_CACHE_TTL_MS = 15_000;
const AUTH_PERSIST_DEBOUNCE_MS = 250;
const DEFAULT_AUTOSYNC_INTERVAL_MS = 300_000;
const MIN_AUTOSYNC_INTERVAL_MS = 100;
const MAX_AUTOSYNC_INTERVAL_MS = 2_147_483_647;
const AUTOSYNC_INITIAL_DELAY_MAX_MS = 5_000;
const MAX_ACTIVE_SWARMS = 4;
const MAX_RECENT_MANAGED_SWARMS = 50;
const MAX_SWARM_BUFFERED_EVENTS = 500;
const MAX_SWARM_OUTPUT_EVENTS_PER_WORKER = 64;
const SAFE_MODEL_PATTERN_REGEX = /^[a-zA-Z0-9._:/\*-]{1,120}$/;

const SWARM_TERMINAL_EVENTS = new Set<SwarmEventKind>([
  "swarm_completed",
  "swarm_failed",
  "swarm_cancelled",
]);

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
const VALID_HANDOFF_TOOLS = new Set<"claude" | "codex" | "antigravity" | "dag" | "manual">([
  "claude",
  "codex",
  "antigravity",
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
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);
const VALID_ADAPTERS = new Set<AdapterKind>([
  "openai_compat",
  "anthropic_compat",
  "codex_cli",
  "claude_cli",
  "gemini_cli",
  "agy_cli",
  "ollama",
  "mock",
]);
const VALID_EFFORT_LEVELS = new Set<EffortLevel>(["none", "low", "medium", "high", "xhigh", "max"]);
const VALID_SWARM_TOPOLOGIES = new Set<SwarmTopology>(["dag", "fanout", "pipeline", "debate"]);
const VALID_SWARM_ROLES = new Set<SwarmAgentRole>([
  "architect",
  "implementer",
  "reviewer",
  "qa",
  "researcher",
  "verifier",
  "synthesizer",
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
  "configDir",
  "useHostHome",
  "planGroup",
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
  /** Optional custom Antigravity Brain roots for session handoff discovery (useful for testing). */
  antigravityBrainRoots?: string[];
  /** Optional ring-buffer cap override for persisted telemetry history points. */
  historyMaxPoints?: number;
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
  /** Optional periodic local subscription auto-sync interval in ms (0 disables; positive clamped to >= 100ms). */
  autoSyncIntervalMs?: number;
  /** Optional background scheduler tick interval in ms (0 disables; defaults to disabled under VITEST unless explicitly set). */
  schedulerTickMs?: number;
  /** Optional proactive OAuth refresh callback invoked when an account crosses 70% token TTL. */
  refreshAccountFn?: (account: AccountRecord) => Promise<RefreshResult>;
  /** Optional Ollama base URL override passed to local telemetry collection. */
  ollamaBaseUrl?: string;
  /** Optional local telemetry collector override for deterministic testing. */
  collectLocalTelemetryFn?: (
    options?: CollectLocalTelemetryOptions,
  ) => Promise<LocalTelemetrySnapshot>;
  /** Optional host infrastructure health collector override for deterministic testing. */
  collectHostInfraHealthFn?: (
    options?: CollectHostInfraOptions,
  ) => Promise<HostInfraHealthSnapshot>;
  /** Optional host headroom probe override for deterministic testing. */
  probeHostHeadroomFn?: typeof probeHostHeadroom;
  /** Optional proactive quota alert threshold overrides. */
  alertThresholds?: QuotaAlertThresholdOverrides;
  /** Opt-in macOS desktop notifications for quota alert transitions (defaults to HEADRACE_NOTIFY_MACOS=1, off in tests). */
  enableMacOsNotifications?: boolean;
  /** Opt-in webhook URL for quota alert transitions (env/option-only, SSRF-validated). */
  alertWebhookUrl?: string;
  /** Optional injected execFile implementation for deterministic macOS alert testing. */
  alertExecFileImpl?: ExecFileLike;
  /** Optional injected fetch implementation for deterministic alert webhook testing. */
  alertFetchImpl?: typeof fetch;
  /** Optional platform override for deterministic alert testing. */
  alertPlatform?: NodeJS.Platform;
  /** Optional error hook when macOS or webhook alert delivery fails. */
  onAlertNotifierError?: (channel: "macos" | "webhook", message: string) => void;
  /** Optional injected DNS lookup for deterministic SSRF testing in notificationsService. */
  notificationLookupImpl?: NotificationDnsLookupLike;
  /** Optional override for cross-harness MCP audit home directory (tests). */
  setupHomeDir?: string;
  /** Optional override for macOS LaunchAgents plist directory (tests). */
  daemonPlistDir?: string;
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
  arenaService: ArenaService;
  alertService: AlertService;
  handoffService: HandoffService;
  historyService: HistoryService;
  costsService: CostsService;
  calibrationService: CalibrationService;
  recipesService: RecipesService;
  guardrailsService: GuardrailsService;
  replayService: ReplayService;
  setupService: SetupService;
  sessionsService: SessionsService;
  diagnosticsService: DiagnosticsService;
  authHealthService: AuthHealthService;
  autopilotService: AutopilotService;
  efficiencyService: EfficiencyService;
  profilesService: ProfilesService;
  schedulerService: SchedulerService;
  forecastService: ForecastService;
  workspacesService: WorkspacesService;
  batchService: BatchService;
  notificationsService: NotificationsService;
  drillService: DrillService;
  reportService: ReportService;
  persistAuthStateNow(): Promise<void>;
  probePoolNow(): Promise<{
    probed: number;
    refreshed: number;
    transitions: string[];
    probedOkIds?: string[];
    probeAuthExpiredIds?: string[];
  }>;
  autoSyncNow(): Promise<AutoSyncStatus>;
  getAutoSyncStatus(): AutoSyncStatus;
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

function isContextOverflow(error: AuthErrorSignal): boolean {
  return looksLikeContextOverflow(`${error.code ?? ""} ${error.message}`.toLowerCase());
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

async function readOptionalJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const hasContentType =
    typeof req.headers["content-type"] === "string" &&
    req.headers["content-type"].trim().length > 0;
  if (hasContentType) {
    return readJsonBody(req, maxBytes);
  }
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length > 0) {
      throw httpError(415, "Content-Type must be application/json.");
    }
  }
  return {};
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
  if (
    Object.hasOwn(body, "cwd") ||
    Object.hasOwn(body, "repoDir") ||
    Object.hasOwn(body, "workspacePath")
  ) {
    throw httpError(
      400,
      "Host filesystem paths ('cwd' / 'repoDir' / 'workspacePath') are not accepted over HTTP.",
    );
  }
}

function parseRefreshQueryParam(raw: string | null): boolean {
  if (raw === null || raw === "") return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw httpError(400, "Query parameter 'refresh' must be '1', '0', 'true', or 'false'.");
}

function parseOptionalWindowHoursQuery(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 720) {
    throw httpError(400, "Query parameter 'windowHours' must be an integer between 1 and 720.");
  }
  return parsed;
}

function parseOptionalQuotaPools(raw: unknown): Record<string, AccountQuotaPoolConfig> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw httpError(400, "Field 'quotaPools' must be a JSON object mapping poolId to config.");
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 8) {
    throw httpError(400, "Field 'quotaPools' must contain between 1 and 8 pool entries.");
  }
  const out: Record<string, AccountQuotaPoolConfig> = {};
  for (const [rawPoolId, rawCfg] of entries) {
    let poolId: string;
    try {
      poolId = assertSafePoolId(rawPoolId);
    } catch (err) {
      throw httpError(400, err instanceof Error ? err.message : `Invalid poolId '${rawPoolId}'.`);
    }
    if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) {
      throw httpError(400, `Pool config for '${poolId}' must be a JSON object.`);
    }
    const cfg = rawCfg as Record<string, unknown>;
    const normalized: AccountQuotaPoolConfig = {};
    if (cfg.label !== undefined) {
      const label = parseStrictOptionalStringField(cfg.label, `quotaPools.${poolId}.label`, 80);
      if (label) normalized.label = label;
    }
    if (cfg.models !== undefined) {
      if (!Array.isArray(cfg.models) || cfg.models.length > 32) {
        throw httpError(
          400,
          `Field 'quotaPools.${poolId}.models' must be an array of up to 32 model ID strings.`,
        );
      }
      const models: string[] = [];
      for (const m of cfg.models) {
        if (typeof m !== "string" || !m.trim()) {
          throw httpError(400, `Every model in 'quotaPools.${poolId}.models' must be a string.`);
        }
        const trimmed = m.trim();
        try {
          assertSafeModelId(trimmed);
        } catch (err) {
          throw httpError(400, err instanceof Error ? err.message : `Invalid model '${trimmed}'.`);
        }
        if (!models.includes(trimmed)) models.push(trimmed);
      }
      normalized.models = models;
    }
    if (cfg.modelPatterns !== undefined) {
      if (!Array.isArray(cfg.modelPatterns) || cfg.modelPatterns.length > 32) {
        throw httpError(
          400,
          `Field 'quotaPools.${poolId}.modelPatterns' must be an array of up to 32 pattern strings.`,
        );
      }
      const patterns: string[] = [];
      for (const p of cfg.modelPatterns) {
        if (typeof p !== "string" || !SAFE_MODEL_PATTERN_REGEX.test(p.trim())) {
          throw httpError(
            400,
            `Invalid model pattern '${String(p)}' in 'quotaPools.${poolId}.modelPatterns'.`,
          );
        }
        const trimmed = p.trim();
        if (!patterns.includes(trimmed)) patterns.push(trimmed);
      }
      normalized.modelPatterns = patterns;
    }
    out[poolId] = normalized;
  }
  return out;
}

function parseOptionalEffortCap(raw: unknown, allowNull = false): EffortLevel | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null && allowNull) return null;
  if (typeof raw !== "string" || !VALID_EFFORT_LEVELS.has(raw as EffortLevel)) {
    throw httpError(
      400,
      `Invalid 'effortCap': expected one of [${[...VALID_EFFORT_LEVELS].join(", ")}].`,
    );
  }
  return raw as EffortLevel;
}

function parseSwarmWorkersField(raw: unknown): SwarmWorkerSpec[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) {
    throw httpError(400, "Field 'workers' must be an array of 1..16 worker definitions.");
  }
  const out: SwarmWorkerSpec[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw httpError(400, `Worker at index ${i} must be a JSON object.`);
    }
    const w = item as Record<string, unknown>;
    const id = parseStrictOptionalStringField(w.id, `workers[${i}].id`, 64);
    const title = parseStrictOptionalStringField(w.title, `workers[${i}].title`, 160);
    const prompt = parseStrictOptionalStringField(w.prompt, `workers[${i}].prompt`, 16_000);
    if (!id || !title || !prompt) {
      throw httpError(
        400,
        `Worker at index ${i} requires non-empty strings 'id', 'title', and 'prompt'.`,
      );
    }
    const role = parseStrictEnum(w.role, VALID_SWARM_ROLES, `workers[${i}].role`, "researcher");
    if (w.role === undefined) {
      throw httpError(400, `Worker '${id}' requires field 'role'.`);
    }
    const taskClass =
      w.taskClass !== undefined
        ? parseStrictEnum(
            w.taskClass,
            VALID_TASK_CLASSES,
            `workers[${i}].taskClass`,
            "backend_implementation",
          )
        : undefined;
    const weight =
      w.weight !== undefined
        ? parseStrictEnum(w.weight, VALID_WEIGHTS, `workers[${i}].weight`, "medium")
        : undefined;
    const preferredProvider =
      w.preferredProvider !== undefined
        ? parseStrictEnum(
            w.preferredProvider,
            VALID_PROVIDERS,
            `workers[${i}].preferredProvider`,
            "openai",
          )
        : undefined;
    let preferredModel: string | undefined;
    if (w.preferredModel !== undefined) {
      if (typeof w.preferredModel !== "string" || !w.preferredModel.trim()) {
        throw httpError(400, `Field 'workers[${i}].preferredModel' must be a non-empty string.`);
      }
      try {
        preferredModel = assertSafeModelId(w.preferredModel.trim());
      } catch (err) {
        throw httpError(400, err instanceof Error ? err.message : "Invalid preferredModel.");
      }
    }
    let preferredAccountId: string | undefined;
    if (w.preferredAccountId !== undefined) {
      if (typeof w.preferredAccountId !== "string" || !w.preferredAccountId.trim()) {
        throw httpError(
          400,
          `Field 'workers[${i}].preferredAccountId' must be a non-empty string.`,
        );
      }
      try {
        preferredAccountId = assertSafeAccountId(w.preferredAccountId.trim());
      } catch (err) {
        throw httpError(400, err instanceof Error ? err.message : "Invalid preferredAccountId.");
      }
    }
    const effort =
      w.effort !== undefined
        ? parseStrictEnum(w.effort, VALID_EFFORT_LEVELS, `workers[${i}].effort`, "medium")
        : undefined;
    const dependsOn = parseStrictStringArrayField(w.dependsOn, `workers[${i}].dependsOn`, 16);
    const readOnly =
      w.readOnly !== undefined
        ? parseStrictOptionalBoolField(w.readOnly, `workers[${i}].readOnly`, true)
        : undefined;
    const crossFamilyReviewOf = parseStrictOptionalStringField(
      w.crossFamilyReviewOf,
      `workers[${i}].crossFamilyReviewOf`,
      64,
    );
    let timeoutSec: number | undefined;
    if (w.timeoutSec !== undefined) {
      if (
        typeof w.timeoutSec !== "number" ||
        !Number.isInteger(w.timeoutSec) ||
        w.timeoutSec < 1 ||
        w.timeoutSec > 600
      ) {
        throw httpError(400, `Field 'workers[${i}].timeoutSec' must be an integer in 1..600.`);
      }
      timeoutSec = w.timeoutSec;
    }
    out.push({
      id,
      role,
      title,
      prompt,
      ...(taskClass ? { taskClass } : {}),
      ...(weight ? { weight } : {}),
      ...(dependsOn ? { dependsOn } : {}),
      ...(preferredProvider ? { preferredProvider } : {}),
      ...(preferredModel ? { preferredModel } : {}),
      ...(preferredAccountId ? { preferredAccountId } : {}),
      ...(effort ? { effort } : {}),
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(crossFamilyReviewOf ? { crossFamilyReviewOf } : {}),
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    });
  }
  return out;
}

function parseSwarmStagesField(raw: unknown): SwarmPipelineStageInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 12) {
    throw httpError(400, "Field 'stages' must be an array of 1..12 pipeline stage definitions.");
  }
  const out: SwarmPipelineStageInput[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw httpError(400, `Stage at index ${i} must be a JSON object.`);
    }
    const s = item as Record<string, unknown>;
    if (s.role === undefined) {
      throw httpError(400, `Stage at index ${i} requires field 'role'.`);
    }
    const role = parseStrictEnum(s.role, VALID_SWARM_ROLES, `stages[${i}].role`, "researcher");
    const id = parseStrictOptionalStringField(s.id, `stages[${i}].id`, 64);
    const title = parseStrictOptionalStringField(s.title, `stages[${i}].title`, 160);
    const prompt = parseStrictOptionalStringField(s.prompt, `stages[${i}].prompt`, 16_000);
    const taskClass =
      s.taskClass !== undefined
        ? parseStrictEnum(
            s.taskClass,
            VALID_TASK_CLASSES,
            `stages[${i}].taskClass`,
            "backend_implementation",
          )
        : undefined;
    const weight =
      s.weight !== undefined
        ? parseStrictEnum(s.weight, VALID_WEIGHTS, `stages[${i}].weight`, "medium")
        : undefined;
    const preferredProvider =
      s.preferredProvider !== undefined
        ? parseStrictEnum(
            s.preferredProvider,
            VALID_PROVIDERS,
            `stages[${i}].preferredProvider`,
            "openai",
          )
        : undefined;
    let preferredModel: string | undefined;
    if (s.preferredModel !== undefined) {
      if (typeof s.preferredModel !== "string" || !s.preferredModel.trim()) {
        throw httpError(400, `Field 'stages[${i}].preferredModel' must be a non-empty string.`);
      }
      try {
        preferredModel = assertSafeModelId(s.preferredModel.trim());
      } catch (err) {
        throw httpError(400, err instanceof Error ? err.message : "Invalid preferredModel.");
      }
    }
    let preferredAccountId: string | undefined;
    if (s.preferredAccountId !== undefined) {
      if (typeof s.preferredAccountId !== "string" || !s.preferredAccountId.trim()) {
        throw httpError(400, `Field 'stages[${i}].preferredAccountId' must be a non-empty string.`);
      }
      try {
        preferredAccountId = assertSafeAccountId(s.preferredAccountId.trim());
      } catch (err) {
        throw httpError(400, err instanceof Error ? err.message : "Invalid preferredAccountId.");
      }
    }
    const effort =
      s.effort !== undefined
        ? parseStrictEnum(s.effort, VALID_EFFORT_LEVELS, `stages[${i}].effort`, "medium")
        : undefined;
    const readOnly =
      s.readOnly !== undefined
        ? parseStrictOptionalBoolField(s.readOnly, `stages[${i}].readOnly`, true)
        : undefined;
    const crossFamilyReviewOf = parseStrictOptionalStringField(
      s.crossFamilyReviewOf,
      `stages[${i}].crossFamilyReviewOf`,
      64,
    );
    let timeoutSec: number | undefined;
    if (s.timeoutSec !== undefined) {
      if (
        typeof s.timeoutSec !== "number" ||
        !Number.isInteger(s.timeoutSec) ||
        s.timeoutSec < 1 ||
        s.timeoutSec > 600
      ) {
        throw httpError(400, `Field 'stages[${i}].timeoutSec' must be an integer in 1..600.`);
      }
      timeoutSec = s.timeoutSec;
    }
    out.push({
      role,
      ...(id ? { id } : {}),
      ...(title ? { title } : {}),
      ...(prompt ? { prompt } : {}),
      ...(taskClass ? { taskClass } : {}),
      ...(weight ? { weight } : {}),
      ...(preferredProvider ? { preferredProvider } : {}),
      ...(preferredModel ? { preferredModel } : {}),
      ...(preferredAccountId ? { preferredAccountId } : {}),
      ...(effort ? { effort } : {}),
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(crossFamilyReviewOf ? { crossFamilyReviewOf } : {}),
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    });
  }
  return out;
}

function resolveAutoSyncIntervalMs(options: GatewayOptions): number {
  if (
    typeof options.autoSyncIntervalMs === "number" &&
    Number.isFinite(options.autoSyncIntervalMs) &&
    options.autoSyncIntervalMs >= 0
  ) {
    if (options.autoSyncIntervalMs === 0) return 0;
    return Math.min(
      MAX_AUTOSYNC_INTERVAL_MS,
      Math.max(MIN_AUTOSYNC_INTERVAL_MS, Math.floor(options.autoSyncIntervalMs)),
    );
  }
  const rawEnv = process.env.HEADRACE_AUTOSYNC_INTERVAL_MS?.trim();
  if (rawEnv && /^\d+$/.test(rawEnv)) {
    const parsed = Number.parseInt(rawEnv, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      if (parsed === 0) return 0;
      return Math.min(MAX_AUTOSYNC_INTERVAL_MS, Math.max(MIN_AUTOSYNC_INTERVAL_MS, parsed));
    }
  }
  const isIsolatedDefault =
    options.accounts !== undefined || options.demoPool === true || process.env.VITEST === "true";
  return isIsolatedDefault ? 0 : DEFAULT_AUTOSYNC_INTERVAL_MS;
}

function scrubAutoSyncError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown auto-sync error");
  const scrubbed = scrubSensitiveTelemetryText(redactLocalPathsInTelemetryText(raw));
  return (scrubbed || "Auto-sync failed.").slice(0, 240);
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
  const safePlanGroup = normalizePlanGroup(account.planGroup);
  return {
    id: account.id,
    label: account.label,
    provider: account.provider,
    planName: account.planName,
    ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
    billingKind: account.billingKind,
    adapterKind: account.adapterKind,
    ...(account.useHostHome !== undefined ? { useHostHome: account.useHostHome } : {}),
    ...(account.quotaPools ? { quotaPools: account.quotaPools } : {}),
    ...(account.effortCap ? { effortCap: account.effortCap } : {}),
    models: account.models,
    unsupportedModels: account.unsupportedModels,
    maxConcurrency: account.maxConcurrency,
    activeTasks: account.activeTasks,
    zeroDataRetention: account.zeroDataRetention,
    allowedTrustTiers: account.allowedTrustTiers,
    health: account.health,
    reliabilityScore: account.reliabilityScore,
    cooldownUntil: account.cooldownUntil,
    ...(account.lastProbedAt ? { lastProbedAt: account.lastProbedAt } : {}),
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
  const MAX_STICKY_HOTSPOTS = 64;
  let stickyEvaluatedRequests = 0;
  let stickyHitsCount = 0;
  let stickySwitchesCount = 0;
  let stickyNewSessionsCount = 0;
  const stickyHotspots = new Map<
    string,
    {
      switches: number;
      hits: number;
      lastReason: "failover_or_floor" | "account_removed" | "reassigned";
    }
  >();
  const getStickyRoutingSnapshot = (): StickyRoutingWindowStats => {
    const denom = stickyHitsCount + stickySwitchesCount;
    return {
      trackedSessions: stickySessions.size,
      evaluatedRequests: stickyEvaluatedRequests,
      stickyHits: stickyHitsCount,
      stickySwitches: stickySwitchesCount,
      newSessions: stickyNewSessionsCount,
      hitRate: denom > 0 ? Math.round((stickyHitsCount / denom) * 10_000) / 10_000 : null,
      switchHotspots: [...stickyHotspots.entries()]
        .map(([key, val]) => ({
          key,
          switches: val.switches,
          hits: val.hits,
          lastReason: val.lastReason,
        }))
        .sort((a, b) => b.switches - a.switches || b.hits - a.hits || a.key.localeCompare(b.key)),
    };
  };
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
    probedOkIds?: string[];
    probeAuthExpiredIds?: string[];
  }> | null = null;

  const isActiveHealthForProbeError = (health: AccountHealthState): boolean =>
    health !== "disabled" && health !== "auth_expired" && health !== "auth_refreshing";
  const isDisabledHealth = (health: AccountHealthState): boolean => health === "disabled";
  const isProbeAuthExpiredMessage = (account: AccountRecord, message: string): boolean =>
    classifyProviderError({
      accountId: account.id,
      provider: account.provider,
      message,
    }) === "auth_expired" || /\b(?:401|unauthenticated)\b/i.test(message);
  const applyProbeTokenExpiry = (
    target: AccountRecord,
    probeTokenExpiresAt: string | undefined,
    probeDoneMs: number,
  ): void => {
    if (typeof probeTokenExpiresAt === "string" && probeTokenExpiresAt.trim().length > 0) {
      target.tokenExpiresAt = probeTokenExpiresAt;
    } else if (typeof target.tokenExpiresAt === "string") {
      const existingExpMs = Date.parse(target.tokenExpiresAt);
      if (Number.isFinite(existingExpMs) && existingExpMs <= probeDoneMs) {
        target.tokenExpiresAt = undefined;
      }
    }
  };

  const probePoolNow = async (): Promise<{
    probed: number;
    refreshed: number;
    transitions: string[];
    probedOkIds?: string[];
    probeAuthExpiredIds?: string[];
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
      const probedOkIds = new Set<string>();
      const probeAuthExpiredIds = new Set<string>();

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
              if (account.health === "auth_expired") {
                probeAuthExpiredIds.add(account.id);
              }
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
              applyProbeTokenExpiry(account, quotaRes.tokenExpiresAt, doneMs);
              trajectoryTracker.recordSnapshot(account.id, quotaRes.quota, doneMs);
              probed += 1;
              probedOkIds.add(account.id);
            } else {
              const isProbeAuthErr = isProbeAuthExpiredMessage(account, quotaRes.error);
              const canActOnProbeAuthErr = isActiveHealthForProbeError(account.health);
              if (isProbeAuthErr && !canActOnProbeAuthErr) {
                // Account is already auth_expired (or inactive for probe error FSM transitions):
                // still record probeAuthExpiredIds so verify never spuriously clears it.
                probeAuthExpiredIds.add(account.id);
              } else if (canActOnProbeAuthErr && isProbeAuthErr) {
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
                        applyProbeTokenExpiry(account, retryProbe.tokenExpiresAt, retryMs);
                        trajectoryTracker.recordSnapshot(account.id, retryProbe.quota, retryMs);
                        probed += 1;
                        probedOkIds.add(account.id);
                      } else if (isProbeAuthExpiredMessage(account, retryProbe.error)) {
                        probeAuthExpiredIds.add(account.id);
                        if (isActiveHealthForProbeError(account.health)) {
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
                            transitions.push(
                              `${account.id}: ${postHealHealth} -> ${account.health}`,
                            );
                          }
                        }
                      }
                    }
                  } else {
                    probeAuthExpiredIds.add(account.id);
                    if (!healRes.retryable) {
                      authStateChanged = true;
                      if (account.health !== prevHealth && !isDisabledHealth(account.health)) {
                        transitions.push(`${account.id}: ${prevHealth} -> ${account.health}`);
                      }
                    }
                  }
                } else {
                  probeAuthExpiredIds.add(account.id);
                  if (!refreshDeferred) {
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
      if (!closingGateway) {
        const evalNowMs = nowFn();
        const evalAccounts = activeAccountsView();
        const runway = computeAlertRunway(evalNowMs);
        await alertService.evaluateNow(runway, evalAccounts, { nowMs: evalNowMs }).catch(() => {});
      }
      return {
        probed,
        refreshed,
        transitions,
        probedOkIds: [...probedOkIds],
        probeAuthExpiredIds: [...probeAuthExpiredIds],
      };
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
    const poolId = resolveModelQuotaPool(account, modelId);
    account.activeTasks += 1;
    const consolidationRes =
      account.quota.windows.length > 0
        ? quotaReservations.reserveForTaskWeight(account.id, "light", 300_000, nowFn(), poolId)
        : null;
    try {
      await pacer.waitForSlot(account, signal);
      if (
        !accounts.includes(account) ||
        deletingAccountIds.has(account.id) ||
        isAccountUnavailable(account, activeAccountsView(), nowFn(), { modelId, poolId })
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
        recordFailoverWithDualPoolAwareness({
          authBroker,
          account,
          error: { ...res.error, modelId: res.error.modelId ?? modelId },
          modelId,
          weight: "light",
          nowMs: doneMs,
          trajectoryTracker,
        });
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
  let cachedLocalTelemetry: { value: LocalTelemetrySnapshot; expiresAt: number } | null = null;
  let localTelemetryInFlight: Promise<LocalTelemetrySnapshot> | null = null;
  let localTelemetryRefreshInFlight: Promise<LocalTelemetrySnapshot> | null = null;
  let cachedInfraHealth: { value: HostInfraHealthSnapshot; expiresAt: number } | null = null;
  let infraHealthInFlight: Promise<HostInfraHealthSnapshot> | null = null;
  let infraHealthRefreshInFlight: Promise<HostInfraHealthSnapshot> | null = null;
  let actualPort = port;

  const collectLocalTelemetryImpl = options.collectLocalTelemetryFn ?? collectLocalTelemetry;
  const collectHostInfraImpl = options.collectHostInfraHealthFn ?? collectHostInfraHealth;

  const getCachedLocalTelemetry = async (
    atMs: number,
    opts?: { forceRefresh?: boolean; windowHours?: number },
  ): Promise<LocalTelemetrySnapshot> => {
    const forceRefresh = opts?.forceRefresh === true;
    const windowHours = opts?.windowHours;
    const useDefaultCache = windowHours === undefined || windowHours === 24;

    if (
      useDefaultCache &&
      !forceRefresh &&
      cachedLocalTelemetry &&
      cachedLocalTelemetry.expiresAt > atMs
    ) {
      return cachedLocalTelemetry.value;
    }

    const runCollect = async (): Promise<LocalTelemetrySnapshot> => {
      const snap = await collectLocalTelemetryImpl({
        nowMs: atMs,
        pool: activeAccountsView(),
        ...(options.ollamaBaseUrl ? { ollamaBaseUrl: options.ollamaBaseUrl } : {}),
        ...(windowHours !== undefined ? { windowHours } : {}),
      });
      if (useDefaultCache) {
        cachedLocalTelemetry = {
          value: snap,
          expiresAt: nowFn() + LOCAL_TELEMETRY_CACHE_TTL_MS,
        };
      }
      return snap;
    };

    if (!useDefaultCache) {
      return runCollect();
    }
    if (forceRefresh) {
      // Coalesce concurrent `?refresh=1` calls so telemetry storms never stampede local CLIs/FS.
      if (!localTelemetryRefreshInFlight) {
        localTelemetryRefreshInFlight = runCollect().finally(() => {
          localTelemetryRefreshInFlight = null;
        });
      }
      return localTelemetryRefreshInFlight;
    }
    if (localTelemetryRefreshInFlight) {
      return localTelemetryRefreshInFlight;
    }
    if (!localTelemetryInFlight) {
      localTelemetryInFlight = runCollect().finally(() => {
        localTelemetryInFlight = null;
      });
    }
    return localTelemetryInFlight;
  };

  const getCachedInfraHealth = async (
    atMs: number,
    opts?: { forceRefresh?: boolean },
  ): Promise<HostInfraHealthSnapshot> => {
    const forceRefresh = opts?.forceRefresh === true;
    if (!forceRefresh && cachedInfraHealth && cachedInfraHealth.expiresAt > atMs) {
      return cachedInfraHealth.value;
    }
    const runCollect = async (): Promise<HostInfraHealthSnapshot> => {
      const snap = await collectHostInfraImpl({ nowMs: atMs });
      cachedInfraHealth = {
        value: snap,
        expiresAt: nowFn() + INFRA_CACHE_TTL_MS,
      };
      return snap;
    };
    if (forceRefresh) {
      if (!infraHealthRefreshInFlight) {
        infraHealthRefreshInFlight = runCollect().finally(() => {
          infraHealthRefreshInFlight = null;
        });
      }
      return infraHealthRefreshInFlight;
    }
    if (infraHealthRefreshInFlight) {
      return infraHealthRefreshInFlight;
    }
    if (!infraHealthInFlight) {
      infraHealthInFlight = runCollect().finally(() => {
        infraHealthInFlight = null;
      });
    }
    return infraHealthInFlight;
  };

  const computeAlertRunway = (atMs: number, telemetryOverride?: LocalTelemetrySnapshot) => {
    const visibleAccounts = activeAccountsView();
    authBroker.reconcileClock(visibleAccounts, atMs);
    const trajectories = trajectoryTracker.forecastPool(visibleAccounts, atMs);
    const telemetry = telemetryOverride ?? cachedLocalTelemetry?.value;
    return computePoolRunwayReport({
      accounts: visibleAccounts,
      ...(telemetry ? { telemetry } : {}),
      trajectories,
      nowMs: atMs,
    });
  };

  const guardrailsService = createGuardrailsService({
    store,
    getAccounts: activeAccountsView,
    quotaReservations,
    nowMs: nowFn,
  });

  const arenaService = createArenaService({
    accounts,
    store,
    authBroker,
    adapters,
    pacer,
    quotaReservations,
    trajectoryTracker,
    getGuardrailsConfig: () => guardrailsService.getConfig(),
    getCurrentSpend: (atMs) => guardrailsService.getCurrentSpend(atMs),
    nowMs: nowFn,
    onStateMutated: scheduleAuthStatePersist,
  });

  let notificationsServiceRef: NotificationsService | null = null;

  const alertService = createAlertService({
    store,
    getRunwayReport: (atMs) => computeAlertRunway(atMs ?? nowFn()),
    getAccounts: activeAccountsView,
    getGuardrailsConfig: () => guardrailsService.getConfig(),
    getCurrentSpend: (atMs) => guardrailsService.getCurrentSpend(atMs),
    thresholds: options.alertThresholds,
    nowMs: nowFn,
    enableMacOsNotifications: options.enableMacOsNotifications,
    webhookUrl: options.alertWebhookUrl,
    execFileImpl: options.alertExecFileImpl,
    fetchImpl: options.alertFetchImpl,
    platform: options.alertPlatform,
    homeDir: options.headraceHome ?? store.homeDir,
    onNotifierError: options.onAlertNotifierError,
    onNotifyTransitions: (transitions, atMs) =>
      notificationsServiceRef?.onAlertTransitions(transitions, atMs),
  });

  const historyService = createHistoryService({
    store,
    getAccounts: activeAccountsView,
    homeDir: options.headraceHome ?? store.homeDir,
    ...(options.historyMaxPoints !== undefined ? { maxPoints: options.historyMaxPoints } : {}),
    nowMs: nowFn,
  });

  const costsService = createCostsService({
    store,
    getAccounts: activeAccountsView,
    homeDir: os.homedir(),
    nowMs: nowFn,
  });

  const calibrationService = createCalibrationService({
    store,
    nowMs: nowFn,
  });

  const handoffService = createHandoffService({
    getAccounts: activeAccountsView,
    store,
    hiveStore,
    authBroker,
    adapters,
    pacer,
    quotaReservations,
    trajectoryTracker,
    getGuardrailsConfig: () => guardrailsService.getConfig(),
    getCurrentSpend: (atMs) => guardrailsService.getCurrentSpend(atMs),
    getLocalTelemetry: (opts) =>
      getCachedLocalTelemetry(nowFn(), {
        forceRefresh: opts?.refresh,
        windowHours: opts?.windowHours,
      }),
    radarScanRoots: options.radarScanRoots,
    antigravityBrainRoots: options.antigravityBrainRoots,
    homeDir: os.homedir(),
    nowMs: nowFn,
    onStateMutated: scheduleAuthStatePersist,
  });

  interface LocalTelemetrySyncResultPayload {
    syncedAt: string;
    addedAccountIds: string[];
    updatedAccountIds: string[];
    skippedAccountIds: string[];
    totalPoolAccounts: number;
    accounts: ReturnType<typeof projectSafeAccount>[];
    telemetry: LocalTelemetrySnapshot;
  }

  const performLocalTelemetrySync = async (syncOpts: {
    discoverNewAccounts: boolean;
    includeUnauthenticated: boolean;
    bailOnClose?: boolean;
    source?: TelemetryHistorySource;
  }): Promise<LocalTelemetrySyncResultPayload | null> => {
    if (closingGateway) {
      if (syncOpts.bailOnClose) return null;
      throw httpError(503, "Gateway is shutting down.");
    }

    // Collect local telemetry BEFORE entering withPoolMutation / flushing auth state so
    // slow CLI/filesystem scans never stall pool mutations or clobber concurrent failovers.
    const rawSnapshot = await getCachedLocalTelemetry(nowFn(), { forceRefresh: true });
    if (closingGateway) {
      if (syncOpts.bailOnClose) return null;
      throw httpError(503, "Gateway is shutting down.");
    }
    const snapshotCapturedMs = Date.parse(rawSnapshot.capturedAt);

    return withPoolMutation(async () => {
      const mutNow = Math.max(nowFn(), lastPoolMutationMs);
      // Bump quota mutation gen BEFORE disk sync so any concurrent probePoolNow() that
      // started before this sync cannot overwrite synced telemetry quotas on resolution.
      for (const existing of accounts) {
        bumpQuotaMutationGen(existing.id);
      }
      // Flush any pending debounced auth/trajectory writes right before disk merge so
      // syncLocalTelemetryToPool merges on top of the latest live FSM state.
      await persistAuthStateNow();
      // If an in-memory test pool was supplied without a pre-existing pool.json, seed it
      // before syncing so existing accounts are preserved alongside discovered telemetry.
      if (!followsSavedPool && accounts.length > 0 && !fs.existsSync(store.poolPath)) {
        store.initDirs();
        await withVaultLock(
          store.locksDir,
          "pool-state",
          async () => {
            if (!fs.existsSync(store.poolPath)) {
              store.savePool(accounts.map((a) => ({ ...a, activeTasks: 0 })));
            }
          },
          { timeoutMs: 5_000 },
        );
      }

      // Pass ONLY trajectoryTracker (additively updated inside syncLocalTelemetryToPool);
      // do NOT pass live authBroker to loadFromStore() so in-memory counters/failovers are never wiped.
      const syncRes = await syncLocalTelemetryToPool(store, rawSnapshot, {
        nowMs: mutNow,
        trajectoryTracker,
        discoverNewAccounts: syncOpts.discoverNewAccounts,
        includeUnauthenticated: syncOpts.includeUnauthenticated,
        ...(options.ollamaBaseUrl ? { ollamaBaseUrl: options.ollamaBaseUrl } : {}),
      });

      const authenticatedIds = new Set(syncRes.authenticatedAccountIds);

      // Selectively merge ONLY durable config, additive quotas, and eligible auth_expired
      // recoveries onto live accounts — never overwrite concurrent in-memory failovers,
      // cooldowns, unsupportedModels, or activeTasks via Object.assign().
      for (const synced of syncRes.accounts) {
        if (deletingAccountIds.has(synced.id)) continue;
        const live = accounts.find((a) => a.id === synced.id);
        if (live) {
          if (synced.models.length > 0) {
            live.models = [...new Set([...synced.models, ...live.models])];
          }
          if (synced.quotaPools && Object.keys(synced.quotaPools).length > 0) {
            live.quotaPools = {
              ...synced.quotaPools,
              ...(live.quotaPools ?? {}),
            };
          }
          if (synced.configDir && !live.configDir) {
            live.configDir = synced.configDir;
          }
          if (synced.useHostHome !== undefined && live.useHostHome === undefined) {
            live.useHostHome = synced.useHostHome;
          }
          if (synced.planName && (!live.planName || live.planName === "local-subscription")) {
            live.planName = synced.planName;
          }
          const safeSyncedPlanGroup = normalizePlanGroup(synced.planGroup);
          if (safeSyncedPlanGroup) {
            live.planGroup = safeSyncedPlanGroup;
          }
          if (synced.tokenExpiresAt) {
            const newExp = Date.parse(synced.tokenExpiresAt);
            const curExp = live.tokenExpiresAt ? Date.parse(live.tokenExpiresAt) : 0;
            if (Number.isFinite(newExp) && newExp > curExp) {
              live.tokenExpiresAt = synced.tokenExpiresAt;
            }
          }
          if (synced.quota.windows.length > 0) {
            live.quota = mergeQuotaSnapshot(live.quota, synced.quota);
          }
          if (synced.lastProbedAt) {
            const curProbe = live.lastProbedAt ? Date.parse(live.lastProbedAt) : 0;
            const nextProbe = Date.parse(synced.lastProbedAt);
            if (Number.isFinite(nextProbe) && nextProbe >= curProbe) {
              live.lastProbedAt = synced.lastProbedAt;
            }
          }
          // Only recover live `auth_expired` -> `healthy` if telemetry confirmed auth for
          // this matched account and no strictly newer failure occurred after snapshot capture.
          if (
            live.health === "auth_expired" &&
            synced.health === "healthy" &&
            authenticatedIds.has(live.id)
          ) {
            const liveUpdatedAt = authBroker.getAccountStateUpdatedAtMs?.(live.id) ?? 0;
            const snapMs = Number.isFinite(snapshotCapturedMs) ? snapshotCapturedMs : mutNow;
            if (liveUpdatedAt <= snapMs) {
              live.health = "healthy";
              live.cooldownUntil = undefined;
              live.lastHealthMessage = "Recovered via live local telemetry probe.";
              authBroker.markAccountMutated(live.id, snapMs);
            }
          }
        } else {
          accounts.push({ ...synced, activeTasks: 0 });
        }
      }
      for (const id of [...syncRes.addedAccountIds, ...syncRes.updatedAccountIds]) {
        bumpQuotaMutationGen(id);
      }
      lastPoolMutationMs = mutNow + 1;
      if (followsSavedPool) {
        lastPoolStamp = fileStamp(store.poolPath);
      }
      if (persistAuthState) {
        lastAuthStateStamp = fileStamp(store.authStatePath);
      }

      if (!closingGateway) {
        const savings = summarizeStoreLedger(store, mutNow);
        await historyService
          .recordSyncSnapshot({
            accounts: activeAccountsView(),
            telemetry: rawSnapshot,
            savings,
            source: syncOpts.source ?? "manual_sync",
            nowMs: mutNow,
          })
          .catch(() => {});
      }

      return {
        syncedAt: syncRes.syncedAt,
        addedAccountIds: syncRes.addedAccountIds,
        updatedAccountIds: syncRes.updatedAccountIds,
        skippedAccountIds: syncRes.skippedAccountIds,
        totalPoolAccounts: accounts.length,
        accounts: accounts.map((a) => projectSafeAccount(a)),
        telemetry: projectSafeLocalTelemetry(rawSnapshot),
      };
    });
  };

  // Single-flight background local subscription auto-sync supervisor.
  const resolvedAutoSyncIntervalMs = resolveAutoSyncIntervalMs(options);
  const autoSyncState: AutoSyncStatus = {
    enabled: resolvedAutoSyncIntervalMs > 0,
    intervalMs: resolvedAutoSyncIntervalMs,
    running: false,
    lastRunAt: null,
    lastSuccessAt: null,
    lastError: null,
    runsTotal: 0,
  };
  let autoSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let autoSyncInFlight: Promise<AutoSyncStatus> | null = null;

  const getAutoSyncStatus = (): AutoSyncStatus => ({ ...autoSyncState });

  const autoSyncNow = async (): Promise<AutoSyncStatus> => {
    if (autoSyncInFlight) return autoSyncInFlight;
    if (closingGateway) return { ...autoSyncState };

    const runPromise = (async (): Promise<AutoSyncStatus> => {
      autoSyncState.running = true;
      autoSyncState.lastRunAt = new Date(nowFn()).toISOString();
      autoSyncState.runsTotal += 1;
      try {
        const result = await performLocalTelemetrySync({
          discoverNewAccounts: true,
          includeUnauthenticated: false,
          bailOnClose: true,
          source: "auto_sync",
        });
        if (result !== null) {
          autoSyncState.lastSuccessAt = result.syncedAt;
          autoSyncState.lastError = null;
          autoSyncState.lastAddedCount = result.addedAccountIds.length;
          autoSyncState.lastUpdatedCount = result.updatedAccountIds.length;
          if (!closingGateway) {
            const evalNowMs = nowFn();
            const evalAccounts = activeAccountsView();
            const runway = computeAlertRunway(evalNowMs);
            await alertService
              .evaluateNow(runway, evalAccounts, { nowMs: evalNowMs })
              .catch(() => {});
            await autopilotService
              .onAutoSyncTick(evalAccounts, evalNowMs)
              .then((tickRes) => notificationsService.onAutopilotTick(tickRes, evalNowMs))
              .catch(() => {});
            await authHealthService
              .getHealthPayload({ nowMs: evalNowMs })
              .then((authRep) => notificationsService.onAuthHealthSnapshot(authRep, evalNowMs))
              .catch(() => {});
          }
        }
      } catch (err) {
        if (!closingGateway) {
          autoSyncState.lastError = scrubAutoSyncError(err);
        }
      } finally {
        autoSyncState.running = false;
      }
      return { ...autoSyncState };
    })().finally(() => {
      autoSyncInFlight = null;
    });

    autoSyncInFlight = runPromise;
    return runPromise;
  };

  const scheduleNextAutoSync = (delayMs: number): void => {
    if (closingGateway || resolvedAutoSyncIntervalMs <= 0) return;
    if (autoSyncTimer) {
      clearTimeout(autoSyncTimer);
      autoSyncTimer = null;
    }
    autoSyncTimer = setTimeout(() => {
      autoSyncTimer = null;
      if (closingGateway) return;
      void autoSyncNow()
        .catch(() => {})
        .finally(() => {
          if (!closingGateway) {
            scheduleNextAutoSync(resolvedAutoSyncIntervalMs);
          }
        });
    }, delayMs);
    autoSyncTimer.unref();
  };

  const getUsageReport = async (
    atMs: number,
    usageOpts?: { refresh?: boolean; windowHours?: number; provider?: ProviderKind; repo?: string },
  ) => {
    const effectiveWindowHours = usageOpts?.windowHours ?? 24;
    const visibleAccounts = activeAccountsView();
    authBroker.reconcileClock(visibleAccounts, atMs);
    const rawSnapshot = await getCachedLocalTelemetry(atMs, {
      forceRefresh: usageOpts?.refresh,
      windowHours: effectiveWindowHours,
    });
    const safeTelemetry = projectSafeLocalTelemetry(rawSnapshot);
    const savings = summarizeStoreLedger(store, atMs);
    const trajectories = trajectoryTracker.forecastPool(visibleAccounts, atMs);
    const runway = computePoolRunwayReport({
      accounts: visibleAccounts,
      telemetry: rawSnapshot,
      trajectories,
      windowHours: effectiveWindowHours,
      nowMs: atMs,
    });
    return buildUsageReportPayload({
      safeTelemetry,
      savings,
      runway,
      windowHours: effectiveWindowHours,
      ...(usageOpts?.provider ? { providerFilter: usageOpts.provider } : {}),
      ...(usageOpts?.repo ? { repoFilter: usageOpts.repo } : {}),
    });
  };

  // Multi-model Swarm runtime registry & real-time SSE hub.
  interface SwarmSseSubscriber {
    res: ServerResponse;
    swarmId: string;
  }
  interface BufferedSwarmEvent {
    seq: number;
    event: SwarmEvent;
  }
  interface ManagedSwarmState {
    swarmId: string;
    controller: AbortController;
    record: SwarmRunRecord;
    events: BufferedSwarmEvent[];
    nextSeq: number;
    outputCountsByWorker: Map<string, number>;
    active: boolean;
    terminalEmitted: boolean;
    promise: Promise<void>;
    subscribers: Set<SwarmSseSubscriber>;
  }

  const managedSwarms = new Map<string, ManagedSwarmState>();
  const swarmSseSubscribers = new Set<SwarmSseSubscriber>();
  let swarmSseHeartbeat: ReturnType<typeof setInterval> | null = null;

  const countActiveSwarms = (): number => {
    let count = 0;
    for (const s of managedSwarms.values()) {
      if (s.active) count += 1;
    }
    return count;
  };

  const dropSwarmSseSubscriber = (sub: SwarmSseSubscriber, destroy = false): void => {
    swarmSseSubscribers.delete(sub);
    const managed = managedSwarms.get(sub.swarmId);
    managed?.subscribers.delete(sub);
    if (destroy) {
      try {
        sub.res.destroy();
      } catch {
        // Ignore teardown errors.
      }
    }
    if (swarmSseSubscribers.size === 0 && swarmSseHeartbeat) {
      clearInterval(swarmSseHeartbeat);
      swarmSseHeartbeat = null;
    }
  };

  const safeWriteSwarmSse = (sub: SwarmSseSubscriber, payload: string): boolean => {
    if (sub.res.writableEnded || sub.res.destroyed) {
      dropSwarmSseSubscriber(sub);
      return false;
    }
    if (sub.res.writableLength > MAX_SSE_BUFFER_BYTES) {
      dropSwarmSseSubscriber(sub, true);
      return false;
    }
    try {
      sub.res.write(payload);
      return true;
    } catch {
      dropSwarmSseSubscriber(sub, true);
      return false;
    }
  };

  const ensureSwarmSseHeartbeat = (): void => {
    if (swarmSseHeartbeat || swarmSseSubscribers.size === 0) return;
    swarmSseHeartbeat = setInterval(() => {
      for (const sub of [...swarmSseSubscribers]) {
        safeWriteSwarmSse(sub, ": keepalive\n\n");
      }
    }, SWARM_SSE_HEARTBEAT_MS);
    swarmSseHeartbeat.unref();
  };

  const closeSwarmSubscribers = (managed: ManagedSwarmState, sendSnapshot: boolean): void => {
    const safeRec = projectSafeSwarmRecord(managed.record);
    const snapshotFrame = `event: swarm_snapshot\ndata: ${JSON.stringify(safeRec)}\n\n`;
    for (const sub of [...managed.subscribers]) {
      if (sendSnapshot) {
        safeWriteSwarmSse(sub, snapshotFrame);
      }
      managed.subscribers.delete(sub);
      swarmSseSubscribers.delete(sub);
      try {
        if (!sub.res.writableEnded) sub.res.end();
      } catch {
        // Ignore write errors during stream teardown.
      }
    }
    if (swarmSseSubscribers.size === 0 && swarmSseHeartbeat) {
      clearInterval(swarmSseHeartbeat);
      swarmSseHeartbeat = null;
    }
  };

  const pruneInactiveManagedSwarms = (): void => {
    if (managedSwarms.size <= MAX_RECENT_MANAGED_SWARMS) return;
    for (const [id, state] of managedSwarms.entries()) {
      if (managedSwarms.size <= MAX_RECENT_MANAGED_SWARMS) break;
      if (!state.active && state.subscribers.size === 0) {
        managedSwarms.delete(id);
      }
    }
  };

  const recordAndBroadcastSwarmEvent = (managed: ManagedSwarmState, ev: SwarmEvent): void => {
    managed.record.updatedAt = ev.timestamp;
    if (ev.kind === "swarm_started") {
      managed.record.status = "running";
    } else if (ev.kind === "swarm_completed") {
      managed.record.status = "completed";
    } else if (ev.kind === "swarm_failed") {
      managed.record.status = "failed";
    } else if (ev.kind === "swarm_cancelled") {
      managed.record.status = "cancelled";
    }
    if (SWARM_TERMINAL_EVENTS.has(ev.kind)) {
      managed.terminalEmitted = true;
    } else if (ev.workerId) {
      const target = managed.record.results.find((r) => r.workerId === ev.workerId);
      if (target) {
        if (ev.accountId) target.accountId = ev.accountId;
        if (ev.modelId) target.modelId = ev.modelId;
        const dataFamily = ev.data?.family;
        if (typeof dataFamily === "string" && VALID_MODEL_FAMILIES.has(dataFamily as ModelFamily)) {
          target.family = dataFamily as ModelFamily;
        }
        if (ev.kind === "worker_started") target.status = "running";
        else if (ev.kind === "worker_completed") target.status = "completed";
        else if (ev.kind === "worker_failed") {
          target.status = "failed";
          target.error = ev.message;
        }
      }
    }

    const seq = managed.nextSeq;
    managed.nextSeq += 1;

    if (ev.kind === "worker_output") {
      if (managed.events.length < MAX_SWARM_BUFFERED_EVENTS) {
        const key = ev.workerId ?? "_";
        const prevCount = managed.outputCountsByWorker.get(key) ?? 0;
        if (prevCount < MAX_SWARM_OUTPUT_EVENTS_PER_WORKER) {
          managed.outputCountsByWorker.set(key, prevCount + 1);
          managed.events.push({ seq, event: ev });
        }
      }
    } else {
      // Always preserve lifecycle and terminal swarm events in SSE replay by evicting
      // the oldest worker_output delta if the 500-event ring is full.
      if (managed.events.length >= MAX_SWARM_BUFFERED_EVENTS) {
        const oldestOutputIdx = managed.events.findIndex((e) => e.event.kind === "worker_output");
        if (oldestOutputIdx >= 0) {
          managed.events.splice(oldestOutputIdx, 1);
        }
      }
      managed.events.push({ seq, event: ev });
    }

    const frame = `id: ${seq}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev)}\n\n`;
    for (const sub of [...managed.subscribers]) {
      safeWriteSwarmSse(sub, frame);
    }
  };

  const listSwarmSummaries = (limit = 50) => {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const byId = new Map<string, SwarmRunRecord>();
    for (const persisted of store.listSwarmRuns(safeLimit)) {
      byId.set(persisted.swarmId, persisted);
    }
    for (const [id, state] of managedSwarms.entries()) {
      // Live in-memory state takes precedence over disk snapshot while active or newer.
      const existing = byId.get(id);
      if (
        state.active ||
        !existing ||
        Date.parse(state.record.updatedAt) >= Date.parse(existing.updatedAt)
      ) {
        byId.set(id, state.record);
      }
    }
    const sorted = [...byId.values()]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, safeLimit);

    return {
      activeCount: countActiveSwarms(),
      maxActiveSwarms: MAX_ACTIVE_SWARMS,
      swarms: sorted.map((r) => ({
        swarmId: r.swarmId,
        goal: r.goal,
        topology: r.topology,
        status: r.status,
        preset: r.preset,
        ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        ...(r.completedAt ? { completedAt: r.completedAt } : {}),
        workerCount: r.results.length,
        completedWorkers: r.results.filter((w) => w.status === "completed").length,
        failedWorkers: r.results.filter((w) => w.status === "failed").length,
        active: managedSwarms.get(r.swarmId)?.active === true,
        hasSynthesis: Boolean(r.synthesis?.output),
        ...(r.summary ? { summary: r.summary.slice(0, 240) } : {}),
        ...(r.error ? { error: r.error } : {}),
      })),
    };
  };

  const getSwarmStatusView = (swarmId: string): Record<string, unknown> | null => {
    const managed = managedSwarms.get(swarmId);
    if (managed) {
      return {
        ...projectSafeSwarmRecord(managed.record),
        active: managed.active,
      };
    }
    const persisted = store.loadSwarmRun(swarmId);
    if (!persisted) return null;
    return {
      ...projectSafeSwarmRecord(persisted),
      active: false,
    };
  };

  interface LaunchSwarmParams {
    swarmId?: string;
    goal: string;
    topology: SwarmTopology;
    preset: RoutingPreset;
    workspaceId?: string;
    packId?: WorkflowPackId;
    maxParallel?: number;
    fanoutCount?: number;
    debateRounds?: number;
    tasks?: string[];
    workers?: SwarmWorkerSpec[];
    synthesizer?: {
      title: string;
      prompt: string;
      readOnly?: boolean;
    };
    stages?: SwarmPipelineStageInput[];
    models?: string[];
    crossFamily: boolean;
    runSynthesizer: boolean;
    judgeModel?: string;
    judgeAccountId?: string;
    trustTier: TrustTier;
    requireZeroDataRetention: boolean;
    timeoutSec?: number;
    consolidateOnComplete?: boolean | "local" | "spillover" | "auto";
    dryRun: boolean;
    assertAuthorizedLive: () => void;
  }

  const launchOrSimulateSwarm = async (
    params: LaunchSwarmParams,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
    const atMs = nowFn();
    const visibleAccounts = activeAccountsView();
    authBroker.reconcileClock(visibleAccounts, atMs);

    const requestedModels = params.models && params.models.length > 0 ? params.models : undefined;
    const effectiveWorkers: SwarmWorkerSpec[] | undefined =
      params.workers ??
      ((params.topology === "fanout" || params.topology === "debate") && requestedModels
        ? requestedModels.map((modelId, idx) => ({
            id: params.topology === "debate" ? `debater-${idx + 1}` : `model-${idx + 1}`,
            role: "researcher" as const,
            title:
              params.topology === "debate"
                ? `Debater ${idx + 1} (${modelId})`
                : `Independent Analysis (${modelId})`,
            prompt: `Independently analyze and solve the following goal. Be concrete, identify trade-offs, edge cases, and recommendations:\n\n${params.goal}`,
            taskClass: "architecture_planning" as const,
            weight: "medium" as const,
            preferredModel: modelId,
            readOnly: true,
          }))
        : undefined);
    const effectiveStages: SwarmPipelineStageInput[] | undefined =
      params.stages ??
      (params.topology === "pipeline" && requestedModels
        ? (
            [
              {
                id: "architect",
                role: "architect" as const,
                title: "Architecture & Contract Design",
                prompt: `Design the architecture, contracts, and implementation plan for:\n\n${params.goal}`,
                readOnly: true,
              },
              {
                id: "implementer",
                role: "implementer" as const,
                title: "Implementation",
                prompt: `Implement the design cleanly with edge-case coverage for:\n\n${params.goal}`,
                readOnly: false,
              },
              {
                id: "reviewer",
                role: "reviewer" as const,
                title: "Cross-Family Adversarial Review",
                prompt: `Review the implementation for bugs, security issues, and test gaps:\n\n${params.goal}`,
                crossFamilyReviewOf: "implementer",
                readOnly: true,
              },
              {
                id: "verifier",
                role: "verifier" as const,
                title: "Final Verification",
                prompt: `Verify all requirements and review findings are resolved for:\n\n${params.goal}`,
                readOnly: true,
              },
            ] satisfies SwarmPipelineStageInput[]
          ).map((stage, idx) => ({
            ...stage,
            preferredModel: requestedModels[idx % requestedModels.length],
          }))
        : undefined);
    const allowedModelsForDag =
      params.topology === "dag" && requestedModels ? requestedModels : undefined;

    const specInput: SwarmSpecInput = {
      ...(params.swarmId ? { swarmId: params.swarmId } : {}),
      goal: params.goal,
      topology: params.topology,
      preset: params.preset,
      ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
      trustTier: params.trustTier,
      requireZeroDataRetention: params.requireZeroDataRetention,
      ...(params.maxParallel !== undefined ? { maxConcurrency: params.maxParallel } : {}),
      ...(params.timeoutSec !== undefined ? { timeoutSec: params.timeoutSec } : {}),
      ...(params.debateRounds !== undefined ? { debateRounds: params.debateRounds } : {}),
      ...(effectiveWorkers ? { workers: effectiveWorkers } : {}),
      ...(params.synthesizer ? { synthesizer: params.synthesizer } : {}),
    };

    if (params.dryRun) {
      let dryRes: Awaited<ReturnType<typeof executeSwarm>>;
      try {
        dryRes = await executeSwarm(specInput, {
          accounts: visibleAccounts,
          getAccounts: () => activeAccountsView(),
          isAccountActive: (acc) => accounts.includes(acc) && !deletingAccountIds.has(acc.id),
          store,
          authBroker,
          pacer,
          quotaReservations,
          trajectoryTracker,
          hiveStore,
          coordinationStore: coordStore,
          workspaceId: params.workspaceId,
          dryRun: true,
          maxParallel: params.maxParallel,
          fanoutCount: params.fanoutCount,
          ...(params.debateRounds !== undefined ? { debateRounds: params.debateRounds } : {}),
          tasks: params.tasks,
          crossFamily: params.crossFamily,
          runSynthesizer: params.runSynthesizer,
          judgeModel: params.judgeModel,
          judgeAccountId: params.judgeAccountId,
          stages: effectiveStages,
          packId: params.packId,
          ...(allowedModelsForDag ? { allowedModels: allowedModelsForDag } : {}),
          getGuardrailsConfig: () => guardrailsService.getConfig(),
          getCurrentSpend: (t) => guardrailsService.getCurrentSpend(t),
          trafficClass: "swarm",
          nowMs: nowFn,
        });
      } catch (err) {
        throw httpError(400, err instanceof Error ? err.message : "Invalid swarm specification.");
      }

      const safeRecord = projectSafeSwarmRecord(dryRes.record);
      return {
        statusCode: 200,
        body: {
          swarmId: safeRecord.swarmId,
          dryRun: true,
          status: safeRecord.status,
          topology: safeRecord.topology,
          preset: safeRecord.preset,
          summary: safeRecord.summary,
          plan: dryRes.dryRunPlan ? projectSafeSwarmDryRunPlan(dryRes.dryRunPlan) : undefined,
          record: safeRecord,
        },
      };
    }

    // Live swarm execution gates: admin privilege check, shutdown check, pool check, concurrency cap.
    params.assertAuthorizedLive();
    if (closingGateway) {
      throw httpError(503, "Gateway is shutting down.");
    }
    if (visibleAccounts.length === 0) {
      throw httpError(
        503,
        "No accounts are connected. Add an account before launching a live swarm.",
      );
    }
    if (countActiveSwarms() >= MAX_ACTIVE_SWARMS) {
      throw httpError(
        429,
        `Too many concurrent active swarms (limit ${MAX_ACTIVE_SWARMS}). Cancel or wait for an active swarm to complete.`,
      );
    }

    let built: ReturnType<typeof buildSwarmSpec>;
    try {
      built = buildSwarmSpec(
        {
          ...specInput,
          swarmId: params.swarmId ?? `swarm-${randomUUID().slice(0, 12)}`,
        },
        {
          accounts: visibleAccounts,
          store,
          fanoutCount: params.fanoutCount,
          ...(params.debateRounds !== undefined ? { debateRounds: params.debateRounds } : {}),
          tasks: params.tasks,
          stages: effectiveStages,
          packId: params.packId,
          ...(allowedModelsForDag ? { allowedModels: allowedModelsForDag } : {}),
          getGuardrailsConfig: () => guardrailsService.getConfig(),
          getCurrentSpend: (t) => guardrailsService.getCurrentSpend(t),
          trafficClass: "swarm",
          nowMs: nowFn,
        },
      );
    } catch (err) {
      throw httpError(400, err instanceof Error ? err.message : "Invalid swarm specification.");
    }

    const swarmId = assertSafeSwarmId(built.spec.swarmId ?? "");
    if (params.swarmId && (managedSwarms.has(swarmId) || store.loadSwarmRun(swarmId) !== null)) {
      throw httpError(409, `Swarm '${swarmId}' already exists.`);
    }

    const createdIso = new Date(nowFn()).toISOString();
    const initialRecord: SwarmRunRecord = {
      schemaVersion: 1,
      swarmId,
      goal: built.spec.goal,
      topology: built.spec.topology,
      status: "pending",
      ...(built.spec.workspaceId ? { workspaceId: built.spec.workspaceId } : {}),
      preset: built.spec.preset ?? params.preset,
      createdAt: createdIso,
      updatedAt: createdIso,
      spec: built.spec,
      results: built.spec.workers.map((w) => ({
        workerId: w.id,
        role: w.role,
        title: w.title,
        ...(w.round !== undefined ? { round: w.round } : {}),
        ...(w.debaterSlot !== undefined ? { debaterSlot: w.debaterSlot } : {}),
        status: "pending",
        attempts: 0,
      })),
      events: [],
    };

    const controller = new AbortController();
    const managed: ManagedSwarmState = {
      swarmId,
      controller,
      record: initialRecord,
      events: [],
      nextSeq: 1,
      outputCountsByWorker: new Map(),
      active: true,
      terminalEmitted: false,
      promise: Promise.resolve(),
      subscribers: new Set(),
    };
    managedSwarms.set(swarmId, managed);

    managed.promise = executeSwarm(
      {
        ...specInput,
        swarmId,
      },
      {
        accounts: activeAccountsView(),
        getAccounts: () => activeAccountsView(),
        isAccountActive: (acc) => accounts.includes(acc) && !deletingAccountIds.has(acc.id),
        adapters,
        store,
        authBroker,
        pacer,
        quotaReservations,
        trajectoryTracker,
        hiveStore,
        coordinationStore: coordStore,
        workspaceId: built.spec.workspaceId,
        dryRun: false,
        maxParallel: params.maxParallel,
        fanoutCount: params.fanoutCount,
        ...(params.debateRounds !== undefined ? { debateRounds: params.debateRounds } : {}),
        tasks: params.tasks,
        stages: effectiveStages,
        crossFamily: params.crossFamily,
        runSynthesizer: params.runSynthesizer,
        judgeModel: params.judgeModel,
        judgeAccountId: params.judgeAccountId,
        packId: params.packId,
        ...(allowedModelsForDag ? { allowedModels: allowedModelsForDag } : {}),
        consolidateOnComplete: params.consolidateOnComplete,
        getGuardrailsConfig: () => guardrailsService.getConfig(),
        getCurrentSpend: (t) => guardrailsService.getCurrentSpend(t),
        trafficClass: "swarm",
        signal: controller.signal,
        nowMs: nowFn,
        onEvent: (ev) => {
          recordAndBroadcastSwarmEvent(managed, ev);
        },
      },
    )
      .then((res) => {
        managed.record = projectSafeSwarmRecord(res.record);
        scheduleAuthStatePersist();
      })
      .catch((err) => {
        const errMsg = scrubSensitiveTelemetryText(
          err instanceof Error ? err.message : String(err),
        );
        managed.record.status = controller.signal.aborted ? "cancelled" : "failed";
        managed.record.error = errMsg;
        managed.record.updatedAt = new Date(nowFn()).toISOString();
        managed.record.completedAt = managed.record.updatedAt;
        if (!managed.terminalEmitted) {
          recordAndBroadcastSwarmEvent(managed, {
            timestamp: managed.record.updatedAt,
            swarmId,
            kind: controller.signal.aborted ? "swarm_cancelled" : "swarm_failed",
            message: errMsg || "Swarm execution failed.",
          });
        }
        try {
          store.saveSwarmRun(managed.record);
        } catch {
          // Best-effort failure record persistence.
        }
      })
      .finally(() => {
        managed.active = false;
        closeSwarmSubscribers(managed, true);
        pruneInactiveManagedSwarms();
      });

    return {
      statusCode: 202,
      body: {
        swarmId,
        dryRun: false,
        status: managed.record.status,
        topology: built.spec.topology,
        preset: built.spec.preset ?? params.preset,
        eventsUrl: `/api/swarms/${encodeURIComponent(swarmId)}/events`,
        record: projectSafeSwarmRecord(managed.record),
      },
    };
  };

  const recipesService = createRecipesService({
    store,
    launchSwarm: (params) => launchOrSimulateSwarm(params),
    nowMs: nowFn,
  });

  const replayService = createReplayService({
    getSwarmRun: (id) => managedSwarms.get(id)?.record ?? store.loadSwarmRun(id),
    getArenaRun: (id) => arenaService.getArena(id),
    homeDir: os.homedir(),
    nowMs: nowFn,
  });

  const setupService = createSetupService({
    homeDir: options.setupHomeDir ?? os.homedir(),
    nowMs: nowFn,
  });

  const sessionsService = createSessionsService({
    store,
    getAccounts: activeAccountsView,
    getLocalTelemetry: (atMs, opts) => getCachedLocalTelemetry(atMs, opts),
    homeDir: options.setupHomeDir ?? os.homedir(),
    radarScanRoots: options.radarScanRoots,
    antigravityBrainRoots: options.antigravityBrainRoots,
    nowMs: nowFn,
  });

  const getCachedHostHeadroom = (nowMs: number): SanitizedHostHeadroomReport => {
    if (cachedHeadroom && cachedHeadroom.expiresAt > nowMs) {
      return cachedHeadroom.value;
    }
    const snap = (options.probeHostHeadroomFn ?? probeHostHeadroom)(os.tmpdir(), nowMs);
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

  const diagnosticsService = createDiagnosticsService({
    store,
    getAccounts: activeAccountsView,
    getRunwayReport: (atMs) => computeAlertRunway(atMs ?? nowFn()),
    guardrailsService,
    calibrationService,
    alertService,
    setupService,
    getHostHeadroom: (atMs) => getCachedHostHeadroom(atMs),
    plistDir: options.daemonPlistDir,
    homeDir: options.setupHomeDir ?? os.homedir(),
    nowMs: nowFn,
  });

  const clearStaleAuthFailures = async (
    accountIds: readonly string[],
    atMs: number,
  ): Promise<string[]> => {
    if (accountIds.length === 0) return [];
    const targetSet = new Set(accountIds);
    return withPoolMutation(async () => {
      const cleared: string[] = [];
      for (const account of activeAccountsView()) {
        if (!targetSet.has(account.id)) continue;
        if (account.health === "disabled") continue;
        account.health = "healthy";
        account.cooldownUntil = undefined;
        account.lastHealthMessage = undefined;
        account.lastRefreshedAt = new Date(atMs).toISOString();
        if (typeof account.tokenExpiresAt === "string") {
          const expMs = Date.parse(account.tokenExpiresAt);
          if (Number.isFinite(expMs) && expMs <= atMs) {
            account.tokenExpiresAt = undefined;
          }
        }
        authBroker.resetAccountHealth(account, atMs, true);
        authBroker.markAccountMutated(account.id, atMs);
        cleared.push(account.id);
      }
      if (cleared.length > 0) {
        lastPoolMutationMs = atMs;
        if (persistPoolState) {
          await persistPoolSnapshot(accounts);
        }
        if (persistAuthState) {
          await authBroker.resetAccountsInStore(store, cleared, atMs);
          await persistAuthStateNow();
        }
      }
      return cleared;
    });
  };

  const authHealthService = createAuthHealthService({
    getAccounts: activeAccountsView,
    authBroker,
    persistAuthState,
    getLocalTelemetry: (atMs, opts) => getCachedLocalTelemetry(atMs, opts),
    probePoolNow,
    clearStaleAuthFailures,
    homeDir: options.setupHomeDir ?? os.homedir(),
    nowMs: nowFn,
  });

  const autopilotService = createAutopilotService({
    store,
    getAccounts: activeAccountsView,
    homeDir: options.setupHomeDir ?? os.homedir(),
    nowMs: nowFn,
  });

  const efficiencyService = createEfficiencyService({
    store,
    getLocalTelemetry: (atMs, opts) => getCachedLocalTelemetry(atMs, opts),
    getStickyRoutingSnapshot,
    homeDir: options.setupHomeDir ?? os.homedir(),
    nowMs: nowFn,
  });

  const profilesHomeDir = options.setupHomeDir ?? os.homedir();
  const profilesService = createProfilesService({
    store,
    getAccounts: activeAccountsView,
    getTrajectories: () => trajectoryTracker.forecastPool(activeAccountsView(), nowFn()),
    quotaReservations,
    homeDir: profilesHomeDir,
    nowMs: nowFn,
  });

  const schedulerService = createSchedulerService({
    store,
    homeDir: options.setupHomeDir ?? os.homedir(),
    nowMs: nowFn,
    schedulerTickMs: options.schedulerTickMs,
    autoSyncIntervalMs: resolvedAutoSyncIntervalMs,
    getHostHeadroom: (atMs) => getCachedHostHeadroom(atMs).evaluation,
    evaluateGuardrails: ({ trafficClass, nowMs: atMs }) =>
      guardrailsService.evaluate({ trafficClass, nowMs: atMs }),
    evaluateAlerts: (atMs) => {
      const evalAccounts = activeAccountsView();
      const runway = computeAlertRunway(atMs);
      return alertService.evaluateNow(runway, evalAccounts, { nowMs: atMs });
    },
    runAutopilotTick: async (atMs) => {
      const tickRes = await autopilotService.onAutoSyncTick(activeAccountsView(), atMs);
      if (notificationsServiceRef) {
        await notificationsServiceRef.onAutopilotTick(tickRes, atMs).catch(() => {});
      }
      return tickRes;
    },
    collectDiagnosticSnapshot: (atMs) => diagnosticsService.getBundle(atMs),
    runRecipe: async ({ recipeId, goal, dryRun }) => {
      const recipe = getSwarmRecipe(store, recipeId);
      if (!recipe) {
        throw new Error(`Swarm recipe '${recipeId}' not found.`);
      }
      const compiled = compileSwarmRecipe(recipe, goal ? { goal } : {});
      return launchOrSimulateSwarm({
        ...compiled.swarmInput,
        dryRun,
        assertAuthorizedLive: () => {},
      });
    },
    appendSchedulerAudit: (entry) => {
      store.appendAudit(entry);
    },
  });

  const forecastService = createForecastService({
    store,
    getAccounts: activeAccountsView,
    getLocalTelemetry: (atMs, opts) => getCachedLocalTelemetry(atMs, opts),
    homeDir: options.setupHomeDir ?? os.homedir(),
    nowMs: nowFn,
  });

  const workspacesService = createWorkspacesService({
    store,
    hiveStore,
    coordStore,
    getAccounts: activeAccountsView,
    getLocalTelemetry: (atMs, opts) => getCachedLocalTelemetry(atMs, opts),
    homeDir: options.setupHomeDir ?? os.homedir(),
    radarScanRoots: options.radarScanRoots,
    antigravityBrainRoots: options.antigravityBrainRoots,
    nowMs: nowFn,
  });

  const batchService = createBatchService({
    accounts,
    getAccounts: activeAccountsView,
    store,
    authBroker,
    adapters,
    pacer,
    quotaReservations,
    trajectoryTracker,
    getProfile: (id) => profilesService.getProfile(id),
    getGuardrailsConfig: () => guardrailsService.getConfig(),
    getCurrentSpend: (atMs) => guardrailsService.getCurrentSpend(atMs),
    evaluateGuardrails: ({ trafficClass, nowMs: atMs }) =>
      guardrailsService.evaluate({ trafficClass, nowMs: atMs }),
    getHostHeadroom: (atMs) => {
      const report = getCachedHostHeadroom(atMs);
      return { ...report.evaluation, snapshot: report.snapshot };
    },
    onStateMutated: scheduleAuthStatePersist,
    homeDir: profilesHomeDir,
    nowMs: nowFn,
  });

  const notificationsService = createNotificationsService({
    store,
    homeDir: profilesHomeDir,
    nowMs: nowFn,
    legacyEnvActive: Boolean(options.enableMacOsNotifications || options.alertWebhookUrl),
    execFileImpl: options.alertExecFileImpl,
    fetchImpl: options.alertFetchImpl,
    lookupImpl: options.notificationLookupImpl,
    platform: options.alertPlatform,
  });
  notificationsServiceRef = notificationsService;

  const drillService = createDrillService({
    getAccounts: activeAccountsView,
    store,
    getTrajectories: (accs, atMs) => trajectoryTracker.forecastPool(accs, atMs),
    getObservations: () => store.loadObservations(),
    getCustomModels: () => {
      const cfg = store.loadCustomModels();
      return {
        models: cfg.models,
        benchmarkPriors: cfg.benchmarkPriors,
      };
    },
    getGuardrailsConfig: () => guardrailsService.getConfig(),
    getCurrentSpend: (atMs) => guardrailsService.getCurrentSpend(atMs),
    getHostHeadroom: (atMs) => {
      const report = getCachedHostHeadroom(atMs);
      return { ...report.evaluation, snapshot: report.snapshot };
    },
    getProfiles: () => profilesService.listProfiles().profiles,
    respectPlanLimits: true,
    homeDir: profilesHomeDir,
    nowMs: nowFn,
  });

  const reportService = createReportService({
    store,
    getAccounts: activeAccountsView,
    getLocalTelemetry: (atMs, opts) => getCachedLocalTelemetry(atMs, opts),
    forecastService,
    historyService,
    efficiencyService,
    calibrationService,
    authHealthService,
    guardrailsService,
    alertService,
    legacyEnvNotificationsActive: Boolean(
      options.enableMacOsNotifications || options.alertWebhookUrl,
    ),
    getDrillSummary: (atMs) => drillService.getReadinessSummary(atMs),
    homeDir: profilesHomeDir,
    nowMs: nowFn,
  });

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
    protocol: "openai" | "anthropic" | "responses";
    body: ParsedCompletionBody;
    includeUsageInStream?: boolean;
    /** For `responses`. */
    toolNames?: ToolNames;
    /** Used when the client sends no x-headrace-session-id. */
    cacheKey?: string;
  }): Promise<void> {
    const { req, res, protocol, body, includeUsageInStream = false } = params;
    const toolNames: ToolNames = params.toolNames ?? new Map();
    const { requestedModel, virtualPreset, virtualTaskClass, isVirtualModel, stream } = body;
    let { messages } = body;
    let needsVision = hasImages(messages);
    // Tools, response formats and images all need an account that exchanges more than text.
    let needsClientTools = Boolean(body.tools || body.responseFormat || needsVision);
    let requiredCapabilities: ModelCapability[] = [
      ...(body.tools ? (["tool_use"] as const) : []),
      ...(body.responseFormat ? (["structured_output"] as const) : []),
      ...(needsVision ? (["vision"] as const) : []),
    ];

    const rawProfileHeader = req.headers["x-headrace-profile"];
    let activeProfile: RoutingProfile | null = null;
    if (rawProfileHeader !== undefined) {
      if (typeof rawProfileHeader !== "string" || !rawProfileHeader.trim()) {
        throw httpError(400, "Header 'x-headrace-profile' must be a single non-empty profile ID.");
      }
      let safeProfileId: string;
      try {
        safeProfileId = assertSafeProfileId(rawProfileHeader, profilesHomeDir);
        activeProfile = profilesService.getProfile(safeProfileId);
      } catch (err) {
        if (err instanceof ProfileValidationError) {
          throw httpError(
            400,
            scrubProfileText(err.message, profilesHomeDir) || "Invalid routing profile ID.",
          );
        }
        throw err;
      }
      if (!activeProfile) {
        throw httpError(400, `Unknown routing profile '${safeProfileId}'.`);
      }
    }

    const rawTaskClass = parseStrictHeaderEnum(
      req.headers["x-headrace-task-class"],
      VALID_TASK_CLASSES,
      "x-headrace-task-class",
      virtualTaskClass ?? inferTaskClassFromMessages(messages),
    );
    const rawPreset = parseStrictHeaderEnum(
      req.headers["x-headrace-preset"],
      VALID_PRESETS,
      "x-headrace-preset",
      virtualPreset ?? "balanced",
    );
    const rawWeight = parseStrictHeaderEnum(
      req.headers["x-headrace-weight"],
      VALID_WEIGHTS,
      "x-headrace-weight",
      "medium",
    );
    const rawTrustTier = parseStrictHeaderEnum(
      req.headers["x-headrace-trust-tier"],
      VALID_TRUST_TIERS,
      "x-headrace-trust-tier",
      "private",
    );
    const rawRequireZeroDataRetention = parseStrictOptionalBoolHeader(
      req.headers["x-headrace-zero-retention"],
      "x-headrace-zero-retention",
    );
    let taskClass = rawTaskClass;
    let preset = rawPreset;
    let weight = rawWeight;
    let trustTier = rawTrustTier;
    let requireZeroDataRetention = rawRequireZeroDataRetention;
    let effectiveTrafficClass: TrafficClass = "interactive";
    let profileExcludedFamilies: ModelFamily[] | undefined;
    let profilePreferredProviders: ProviderKind[] | undefined;
    let profileExcludedProviders: ProviderKind[] | undefined;
    if (activeProfile) {
      try {
        const applied = applyProfileToRoutingRequest(
          {
            promptSummary: messages[messages.length - 1]?.content.slice(0, 120) ?? "",
            taskClass: rawTaskClass,
            preset: rawPreset,
            weight: rawWeight,
            trustTier: rawTrustTier,
            requireZeroDataRetention: rawRequireZeroDataRetention,
            trafficClass: "interactive",
          },
          activeProfile,
          {
            taskClass:
              req.headers["x-headrace-task-class"] !== undefined || virtualTaskClass !== undefined,
            preset: req.headers["x-headrace-preset"] !== undefined || virtualPreset !== undefined,
            weight: req.headers["x-headrace-weight"] !== undefined,
            trustTier: req.headers["x-headrace-trust-tier"] !== undefined,
            requireZeroDataRetention: req.headers["x-headrace-zero-retention"] !== undefined,
            trafficClass: false,
          },
        );
        taskClass = applied.taskClass;
        preset = applied.preset ?? rawPreset;
        weight = applied.weight ?? rawWeight;
        trustTier = applied.trustTier ?? rawTrustTier;
        requireZeroDataRetention = applied.requireZeroDataRetention === true;
        effectiveTrafficClass = applied.trafficClass ?? "interactive";
        profileExcludedFamilies = applied.excludeFamilies;
        profilePreferredProviders = applied.preferredProviders;
        profileExcludedProviders = applied.excludedProviders;
      } catch (err) {
        if (err instanceof ProfileValidationError) {
          throw httpError(400, err.message);
        }
        throw err;
      }
    }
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

    const sessionHeader = req.headers["x-headrace-session-id"];
    const sessionId = (
      typeof sessionHeader === "string"
        ? sessionHeader
        : (params.cacheKey ?? body.metadataSessionId)
    )?.slice(0, MAX_SESSION_ID_LENGTH);

    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once("close", onClientClose);

    const attemptedAccounts: string[] = [];
    const excludedAccountPools = new Set<string>();
    const initialAccounts = activeAccountsView();
    const totalModels = initialAccounts.reduce((acc, a) => acc + Math.max(1, a.models.length), 0);
    let maxAttempts = Math.max(1, Math.min(totalModels, 10));
    let lastErrorMessage = "No eligible account available in pool.";
    let imageRefusal: string | undefined;
    const needZeroRetention = requireZeroDataRetention === true || trustTier === "regulated";
    /** Models that refused this request's image, by account. Nothing outlasts the request. */
    const blindModels = new Map<string, string[]>();
    const accountCanCarryRequest = (a: AccountRecord): boolean =>
      adapters.supportsClientTools(a) &&
      (!body.responseFormat || adapters.supportsResponseFormat(a, body.responseFormat));
    /** Whether a connected eligible account has a model that can do all the request needs, busy or not. */
    const hasCapableModel = (): boolean => {
      const { models: catalog } = store.loadCustomModels();
      return activeAccountsView().some(
        (a) =>
          a.health !== "disabled" &&
          a.allowedTrustTiers.includes(trustTier) &&
          (!needZeroRetention || a.zeroDataRetention) &&
          (!profileExcludedProviders || !profileExcludedProviders.includes(a.provider)) &&
          accountCanCarryRequest(a) &&
          a.models.some((m) => {
            if (a.unsupportedModels?.includes(m) || blindModels.get(a.id)?.includes(m)) {
              return false;
            }
            const { capabilities, family } = lookupModelSpec(m, catalog);
            if (profileExcludedFamilies?.includes(family)) {
              return false;
            }
            return (
              requiredCapabilities.every((c) => capabilities.includes(c)) &&
              !(
                requireModel &&
                requestedModel &&
                m !== requestedModel &&
                m !== body.rawRequestedModel
              )
            );
          }),
      );
    };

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

    const dropImages = (): void => {
      messages = withoutImages(messages);
      needsVision = false;
      needsClientTools = Boolean(body.tools || body.responseFormat);
      requiredCapabilities = requiredCapabilities.filter((c) => c !== "vision");
    };
    if (needsVision && !asksAboutImage(messages) && !hasCapableModel()) dropImages();

    if (needsClientTools && !initialAccounts.some(accountCanCarryRequest)) {
      res.removeListener("close", onClientClose);
      // Answering in plain text would look like success to an agent that waits for a tool call.
      const hasClientToolsAccount = initialAccounts.some((a) => adapters.supportsClientTools(a));
      throw httpError(
        400,
        body.responseFormat && hasClientToolsAccount
          ? "This request asks for a structured response format, and no connected account supports it. " +
              "Anthropic-compatible accounts do not forward response_format / text.format here. " +
              "Add an OpenAI-compatible API key or a local server with 'headrace pool add --adapter openai_compat'."
          : "This request uses tools, images or a response format, and no connected account can carry them. " +
              "Codex, Claude and Gemini logins only exchange text here. " +
              "Add an API key or a local server with 'headrace pool add --adapter openai_compat'.",
      );
    }

    if (needsVision && !hasCapableModel()) {
      res.removeListener("close", onClientClose);
      throw httpError(
        400,
        "This request has an image, and no connected API key or local server has a model that is " +
          "known to read images and fits the rest of the request. Add one that does. If yours " +
          "does, give it the 'vision' capability in models.json (see the README).",
      );
    }

    const initialStickyAccountId = sessionId ? stickySessions.get(sessionId) : undefined;
    let lastStickyHit: boolean | undefined;
    let lastStickySwitched: boolean | undefined;

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (abortController.signal.aborted) {
          return;
        }
        const tickNow = nowFn();
        const visibleAccounts = activeAccountsView();
        authBroker.reconcileClock(visibleAccounts, tickNow);

        const customModels = store.loadCustomModels();
        const activeGuardrailsCfg = guardrailsService.getConfig();
        const sharedRouterOptions = {
          nowMs: tickNow,
          supportsClientTools: accountCanCarryRequest,
          observations: store.loadObservations(),
          customModelCatalog: customModels.models,
          customBenchmarkPriors: customModels.benchmarkPriors,
          trajectories: trajectoryTracker.forecastPool(visibleAccounts, tickNow),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(tickNow),
          quotaReservations,
          guardrails: activeGuardrailsCfg,
          trafficClass: effectiveTrafficClass,
          ...(activeGuardrailsCfg.enabled
            ? { currentSpend: guardrailsService.getCurrentSpend(tickNow) }
            : {}),
        };
        const excludedAccountIds =
          deletingAccountIds.size > 0
            ? [...attemptedAccounts, ...deletingAccountIds]
            : attemptedAccounts;
        const decision =
          protocol === "anthropic"
            ? resolveAnthropicRouteCandidates({
                pool: visibleAccounts,
                promptSummary: messages[messages.length - 1]?.content.slice(0, 120) ?? "",
                requestedModel,
                rawRequestedModel: body.rawRequestedModel,
                requireModel,
                taskClass,
                preset,
                weight,
                trustTier,
                requireZeroDataRetention,
                sessionId,
                stickyAccountId: sessionId ? stickySessions.get(sessionId) : undefined,
                excludeAccountIds: excludedAccountIds,
                excludeAccountPools: excludedAccountPools,
                blindModels,
                requireClientTools: needsClientTools,
                requiredCapabilities,
                excludeFamilies: profileExcludedFamilies,
                preferredProviders: profilePreferredProviders,
                excludedProviders: profileExcludedProviders,
                trafficClass: effectiveTrafficClass,
                routerOptions: sharedRouterOptions,
              }).decision
            : routeTask(
                visibleAccounts.map((a) => {
                  const blind = blindModels.get(a.id);
                  const blockedPoolModels =
                    excludedAccountPools.size > 0
                      ? a.models.filter((m) => {
                          const pid = resolveModelQuotaPool(a, m);
                          return Boolean(pid && excludedAccountPools.has(`${a.id}:${pid}`));
                        })
                      : [];
                  const extraUnsupported =
                    blind || blockedPoolModels.length > 0
                      ? [...(blind ?? []), ...blockedPoolModels]
                      : undefined;
                  return extraUnsupported
                    ? {
                        ...a,
                        unsupportedModels: [...(a.unsupportedModels ?? []), ...extraUnsupported],
                      }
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
                  excludeAccountIds: excludedAccountIds,
                  excludeFamilies: profileExcludedFamilies,
                  preferredProviders: profilePreferredProviders,
                  excludedProviders: profileExcludedProviders,
                  trafficClass: effectiveTrafficClass,
                  requireClientTools: needsClientTools,
                  requiredCapabilities,
                },
                sharedRouterOptions,
              );

        if (!decision.selected) {
          if (needsVision && !hasCapableModel() && !asksAboutImage(messages)) {
            dropImages();
            blindModels.clear();
            maxAttempts += 1;
            continue;
          }
          lastErrorMessage = decision.explanation;
          break;
        }

        const selected = decision.selected;
        const account = accounts.find((a) => a.id === selected.accountId);
        if (!account || deletingAccountIds.has(account.id)) break;
        const selectedPoolId = selected.poolId ?? resolveModelQuotaPool(account, selected.modelId);

        // Reserve concurrency slot and estimated fractional quota synchronously BEFORE awaiting
        // RequestPacer so concurrent bursts never bypass maxConcurrency or thundering-herd a near-empty burst window.
        account.activeTasks += 1;
        const quotaRes =
          account.quota.windows.length > 0
            ? quotaReservations.reserveForTaskWeight(
                account.id,
                weight,
                300_000,
                tickNow,
                selectedPoolId,
              )
            : null;
        let completedNow = tickNow;
        let result: AdapterExecutionResult | null = null;
        let skippedAfterWake = false;
        let sseCommitted = false;
        let streamMetaId = `chatcmpl_${attempt}`;
        let streamMetaModel = selected.modelId;
        const streamCreatedSec = Math.floor(tickNow / 1000);
        const attemptHeadraceHeaders =
          protocol === "anthropic"
            ? buildAnthropicResponseHeaders({
                accountId: account.id,
                modelId: selected.modelId,
                resolvedFromModel: body.rawRequestedModel,
                preset,
                taskClass,
                attempts: attempt,
                score: selected.breakdown.totalScore,
                spilloverUrgency: selected.breakdown.spilloverUrgency,
                reason: decision.explanation,
                extraHeaders: {
                  "x-headrace-provider": account.provider,
                  ...(activeProfile ? { "x-headrace-profile": activeProfile.id } : {}),
                },
              })
            : {
                "x-headrace-account": sanitizeHeaderValue(account.id),
                "x-headrace-provider": sanitizeHeaderValue(account.provider),
                "x-headrace-model": sanitizeHeaderValue(selected.modelId),
                "x-headrace-preset": preset,
                "x-headrace-task-class": taskClass,
                "x-headrace-attempts": String(attempt),
                "x-headrace-score": selected.breakdown.totalScore.toFixed(3),
                "x-headrace-spillover-urgency": selected.breakdown.spilloverUrgency.toFixed(2),
                "x-headrace-reason": sanitizeHeaderValue(decision.explanation),
                ...(activeProfile
                  ? { "x-headrace-profile": sanitizeHeaderValue(activeProfile.id) }
                  : {}),
              };

        const writeNamedEvent = (event: string, data: Record<string, unknown>) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const anthropicBlocks = new AnthropicBlockWriter(writeNamedEvent);
        const responsesStream = new ResponsesStreamWriter(writeNamedEvent, toolNames);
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
          if (protocol === "responses") {
            responsesStream.start(meta, streamCreatedSec);
          } else if (protocol === "anthropic") {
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
            isAccountUnavailable(account, activeAccountsView(), wakeNow, {
              modelId: selected.modelId,
              poolId: selectedPoolId,
            })
          ) {
            skippedAfterWake = true;
            if (
              !accounts.includes(account) ||
              deletingAccountIds.has(account.id) ||
              !selectedPoolId
            ) {
              attemptedAccounts.push(account.id);
            } else {
              excludedAccountPools.add(`${account.id}:${selectedPoolId}`);
            }
          } else {
            genBeforeDispatch = accountQuotaMutationGen.get(account.id) ?? 0;
            try {
              const reqPayload = {
                model: selected.modelId,
                messages,
                looseOrder: body.looseOrder,
                temperature: body.temperature,
                ...(body.topP !== undefined ? { topP: body.topP } : {}),
                maxTokens: body.maxTokens,
                ...(body.stopSequences ? { stopSequences: body.stopSequences } : {}),
                ...(body.thinking ? { thinking: body.thinking } : {}),
                ...(body.effort ? { effort: body.effort } : {}),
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
                      if (protocol === "responses") responsesStream.textDelta(delta);
                      else if (protocol === "anthropic") anthropicBlocks.text(delta);
                      else writeOpenAiDelta({ content: delta });
                    },
                    onToolCallDelta: (delta) => {
                      if (res.writableEnded || abortController.signal.aborted) return;
                      commitSseHeaders({ id: streamMetaId, model: streamMetaModel });
                      if (protocol === "responses") responsesStream.toolCallDelta(delta);
                      else if (protocol === "anthropic") anthropicBlocks.toolCall(delta);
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
                stickyEvaluatedRequests += 1;
                const hotspotKey = `${account.provider}:${selected.modelId}`;
                if (!initialStickyAccountId) {
                  stickyNewSessionsCount += 1;
                  lastStickyHit = false;
                  lastStickySwitched = false;
                } else if (initialStickyAccountId === account.id) {
                  stickyHitsCount += 1;
                  lastStickyHit = true;
                  lastStickySwitched = false;
                  const existingHotspot = stickyHotspots.get(hotspotKey);
                  if (existingHotspot) {
                    existingHotspot.hits += 1;
                  }
                } else {
                  stickySwitchesCount += 1;
                  lastStickyHit = false;
                  lastStickySwitched = true;
                  const prevExists = accounts.some(
                    (a) => a.id === initialStickyAccountId && !deletingAccountIds.has(a.id),
                  );
                  const reason: "failover_or_floor" | "account_removed" | "reassigned" = !prevExists
                    ? "account_removed"
                    : attempt > 1
                      ? "failover_or_floor"
                      : "reassigned";
                  const existingHotspot = stickyHotspots.get(hotspotKey);
                  if (existingHotspot) {
                    existingHotspot.switches += 1;
                    existingHotspot.lastReason = reason;
                  } else if (stickyHotspots.size < MAX_STICKY_HOTSPOTS) {
                    stickyHotspots.set(hotspotKey, { switches: 1, hits: 0, lastReason: reason });
                  }
                }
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
                ...(lastStickyHit !== undefined ? { stickyHit: lastStickyHit } : {}),
                ...(lastStickySwitched !== undefined ? { stickySwitched: lastStickySwitched } : {}),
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
              if (protocol === "responses") {
                responsesStream.finish(result.response);
              } else if (protocol === "anthropic") {
                anthropicBlocks.finish();
                res.write(
                  `event: message_delta\ndata: ${JSON.stringify({
                    type: "message_delta",
                    delta: {
                      stop_reason: anthropicStopReason(result.response),
                      stop_sequence: result.response.stopSequence ?? null,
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

          if (protocol === "responses") {
            const createdSec = Math.floor(completedNow / 1000);
            sendJson(
              res,
              200,
              formatResponse(result.response, toolNames, createdSec),
              headraceHeaders,
            );
            return;
          }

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
                stop_sequence: result.response.stopSequence ?? null,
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
                  ...(activeProfile ? { profileId: activeProfile.id } : {}),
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
                ...(activeProfile ? { profileId: activeProfile.id } : {}),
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

        const stillActiveInPool = accounts.includes(account) && !deletingAccountIds.has(account.id);
        const { failover, failedPoolId, poolScopedOnly } = stillActiveInPool
          ? recordFailoverWithDualPoolAwareness({
              authBroker,
              account,
              error: { ...result.error, modelId: result.error.modelId ?? selected.modelId },
              modelId: selected.modelId,
              weight,
              nowMs: completedNow,
              trajectoryTracker,
            })
          : {
              failover: {
                errorClass: "unknown" as const,
                action: "failover_account" as const,
                nextAccountState: account.health,
                summary: `Account '${account.id}' was removed during request.`,
              },
              failedPoolId: selectedPoolId,
              poolScopedOnly: false,
            };
        if (stillActiveInPool) {
          scheduleAuthStatePersist();
        }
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
              ...(failedPoolId ? { poolId: failedPoolId } : {}),
              poolScopedOnly,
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
            if (protocol === "responses") {
              const isFinal = failover.action === "compact_or_fail_fast";
              responsesStream.fail(
                isFinal ? result.error.message : failover.summary,
                isContextOverflow(result.error)
                  ? "context_length_exceeded"
                  : isFinal
                    ? "invalid_prompt"
                    : "server_error",
              );
            } else {
              writeNamedEvent("error", {
                type: "error",
                error: { type: "stream_interrupted", message: failover.summary },
              });
            }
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
          maxAttempts += 1;
          blindModels.set(account.id, [...(blindModels.get(account.id) ?? []), selected.modelId]);
          continue;
        }

        if (failover.action === "compact_or_fail_fast") {
          sendJson(res, 400, {
            type: "error",
            error: {
              message: result.error.message,
              type: "invalid_request_error",
              // Codex goes by this code to shorten the conversation.
              ...(protocol === "responses" && isContextOverflow(result.error)
                ? { code: "context_length_exceeded" }
                : {}),
              headrace_action: failover.action,
            },
          });
          return;
        }

        if (failover.action !== "reroute_capable_model") {
          if (poolScopedOnly && failedPoolId) {
            excludedAccountPools.add(`${account.id}:${failedPoolId}`);
          } else {
            attemptedAccounts.push(account.id);
          }
        }
      }
    } finally {
      res.removeListener("close", onClientClose);
    }

    if (imageRefusal !== undefined && needsVision && !hasCapableModel()) {
      sendJson(res, 400, {
        type: "error",
        error: { message: imageRefusal, type: "invalid_request_error" },
      });
      return;
    }

    // Without this a client only learns that nothing was left, not why.
    const problems = activeAccountsView().filter(
      (a) =>
        Boolean(a.lastHealthMessage) &&
        a.health !== "healthy" &&
        a.health !== "disabled" &&
        (attemptedAccounts.includes(a.id) ||
          (a.allowedTrustTiers.includes(trustTier) &&
            (!needZeroRetention || a.zeroDataRetention) &&
            (!profileExcludedProviders || !profileExcludedProviders.includes(a.provider)) &&
            (!needsClientTools || accountCanCarryRequest(a)))),
    );
    let exhaustedMessage =
      redactLocalPathsInTelemetryText(lastErrorMessage) || "No eligible account available in pool.";
    for (const a of problems.slice(0, 3)) {
      const detail = redactLocalPathsInTelemetryText(a.lastHealthMessage ?? "");
      const label = redactLocalPathsInTelemetryText(a.label) || a.id;
      if (detail) exhaustedMessage += ` ${label}: ${detail}`;
    }
    sendJson(res, 503, {
      type: "error",
      error: {
        message: `Headrace exhausted all eligible accounts (${attemptedAccounts.length} accounts excluded): ${exhaustedMessage}`,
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
          autoSync: getAutoSyncStatus(),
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
          provider === "antigravity"
            ? "agy_cli"
            : provider === "local"
              ? "ollama"
              : provider === "anthropic"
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
        if (adapterKind === "openai_compat" || adapterKind === "anthropic_compat") {
          throw httpError(
            403,
            `Registering '${adapterKind}' accounts over HTTP is forbidden (prevents host env/vault exfiltration and SSRF); use the local CLI 'headrace pool add'.`,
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

        const quotaPools = parseOptionalQuotaPools(body.quotaPools);
        const effortCap = parseOptionalEffortCap(body.effortCap, false) ?? undefined;
        // HTTP Pool CRUD always isolates CLI accounts inside the Headrace vault; host-home
        // profile enrollment is restricted to local CLI (`headrace pool add` / `discover --apply`)
        // and admin-gated `POST /api/telemetry/sync`.
        const useHostHome: boolean | undefined = adapterKind === "agy_cli" ? false : undefined;

        const isCli =
          adapterKind === "codex_cli" ||
          adapterKind === "claude_cli" ||
          adapterKind === "gemini_cli" ||
          adapterKind === "agy_cli";
        const isOllama = adapterKind === "ollama";
        const defaultBilling: AccountBillingKind =
          provider === "local" || isOllama ? "local_free" : isCli ? "subscription" : "api_payg";
        const billingKind = parseStrictEnum(
          body.billingKind,
          VALID_BILLING_KINDS,
          "billingKind",
          defaultBilling,
        );
        const label = parseStrictOptionalStringField(body.label, "label", 120) ?? id;
        const planName =
          parseStrictOptionalStringField(body.planName, "planName", 80) ??
          (isOllama ? "ollama-local" : isCli ? `${provider}-subscription` : billingKind);

        // Codex refreshes one auth.json per login; OpenAI advises against sharing it across jobs.
        let maxConcurrency = adapterKind === "codex_cli" ? 1 : isOllama ? 4 : 2;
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
            vaultDir: isCli && !useHostHome ? id : undefined,
            ...(useHostHome !== undefined ? { useHostHome } : {}),
            ...(quotaPools ? { quotaPools } : {}),
            ...(effortCap ? { effortCap } : {}),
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
          body.clearWindow === undefined &&
          body.quotaPools === undefined &&
          body.effortCap === undefined
        ) {
          throw httpError(
            400,
            "PATCH requires at least one of: 'enabled', 'resetHealth', 'quotaUpdate', 'clearWindow', 'quotaPools', or 'effortCap'.",
          );
        }
        if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
          throw httpError(400, "Field 'enabled' must be a boolean.");
        }
        if (body.resetHealth !== undefined && typeof body.resetHealth !== "boolean") {
          throw httpError(400, "Field 'resetHealth' must be a boolean.");
        }
        const patchedQuotaPools = parseOptionalQuotaPools(body.quotaPools);
        const patchedEffortCap = parseOptionalEffortCap(body.effortCap, true);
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
        let clearWindowPoolId: string | undefined;
        if (body.clearWindowPoolId !== undefined) {
          if (typeof body.clearWindowPoolId !== "string") {
            throw httpError(400, "Field 'clearWindowPoolId' must be a string.");
          }
          try {
            clearWindowPoolId = assertSafePoolId(body.clearWindowPoolId);
          } catch (err) {
            throw httpError(
              400,
              err instanceof Error ? err.message : "Invalid 'clearWindowPoolId'.",
            );
          }
        }
        let validatedQuotaUpdate:
          | {
              kind: QuotaWindowKind;
              poolId?: string;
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
          let quPoolId: string | undefined;
          if (qu.poolId !== undefined) {
            if (typeof qu.poolId !== "string") {
              throw httpError(400, "Field 'quotaUpdate.poolId' must be a string.");
            }
            try {
              quPoolId = assertSafePoolId(qu.poolId);
            } catch (err) {
              throw httpError(
                400,
                err instanceof Error ? err.message : "Invalid 'quotaUpdate.poolId'.",
              );
            }
          }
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
            ...(quPoolId ? { poolId: quPoolId } : {}),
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
          if (patchedQuotaPools !== undefined) {
            candidate.quotaPools = patchedQuotaPools;
          }
          if (patchedEffortCap === null) {
            candidate.effortCap = undefined;
          } else if (patchedEffortCap !== undefined) {
            candidate.effortCap = patchedEffortCap;
          }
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
              clearWindowPoolId,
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

          if (patchedQuotaPools !== undefined) {
            account.quotaPools = patchedQuotaPools;
          }
          if (patchedEffortCap === null) {
            account.effortCap = undefined;
          } else if (patchedEffortCap !== undefined) {
            account.effortCap = patchedEffortCap;
          }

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
            account.quota = removeAccountQuotaWindow(
              account,
              clearKind,
              postResetNow,
              clearWindowPoolId,
            ).snapshot;
            trajectoryTracker.clearWindow(account.id, clearKind, clearWindowPoolId);
            bumpQuotaMutationGen(account.id);
          }
          if (validatedQuotaUpdate) {
            account.quota = upsertAccountQuotaWindow(account, validatedQuotaUpdate, postResetNow);
            const targetPool = normalizePoolId(validatedQuotaUpdate.poolId);
            const updatedWin = account.quota.windows.find(
              (w) =>
                w.kind === validatedQuotaUpdate.kind && normalizePoolId(w.poolId) === targetPool,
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
                clearWindowPoolId,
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

      if (
        await authHealthService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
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

      if (method === "GET" && url.pathname === "/api/telemetry/local") {
        const forceRefresh = parseRefreshQueryParam(url.searchParams.get("refresh"));
        const windowHours = parseOptionalWindowHoursQuery(url.searchParams.get("windowHours"));
        const rawSnapshot = await getCachedLocalTelemetry(nowMs, { forceRefresh, windowHours });
        sendJson(res, 200, {
          ...projectSafeLocalTelemetry(rawSnapshot),
          autoSync: getAutoSyncStatus(),
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/telemetry/sync") {
        assertPoolAdminAuthorized(req);
        const body = await readOptionalJsonBody(req);
        const discoverNewAccounts = parseStrictOptionalBoolField(
          body.discoverNewAccounts,
          "discoverNewAccounts",
          true,
        );
        const includeUnauthenticated = parseStrictOptionalBoolField(
          body.includeUnauthenticated,
          "includeUnauthenticated",
          false,
        );

        const syncPayload = await performLocalTelemetrySync({
          discoverNewAccounts,
          includeUnauthenticated,
          source: "manual_sync",
        });
        if (!syncPayload) {
          throw httpError(503, "Gateway is shutting down.");
        }
        sendJson(res, 200, {
          ...syncPayload,
          autoSync: getAutoSyncStatus(),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/usage") {
        const forceRefresh = parseRefreshQueryParam(url.searchParams.get("refresh"));
        const windowHours = parseOptionalWindowHoursQuery(url.searchParams.get("windowHours"));
        const rawProvider = url.searchParams.get("provider");
        let providerFilter: ProviderKind | undefined;
        if (rawProvider !== null && rawProvider !== "") {
          if (!VALID_PROVIDERS.has(rawProvider as ProviderKind)) {
            throw httpError(
              400,
              `Query parameter 'provider' must be one of [${[...VALID_PROVIDERS].join(", ")}].`,
            );
          }
          providerFilter = rawProvider as ProviderKind;
        }
        const rawRepo = url.searchParams.get("repo");
        let repoFilter: string | undefined;
        if (rawRepo !== null && rawRepo !== "") {
          try {
            repoFilter = parseSafeRepoFilter(rawRepo);
          } catch (err) {
            throw httpError(
              400,
              err instanceof Error ? err.message : "Invalid query parameter 'repo'.",
            );
          }
        }
        const usagePayload = await getUsageReport(nowMs, {
          refresh: forceRefresh,
          windowHours,
          provider: providerFilter,
          ...(repoFilter ? { repo: repoFilter } : {}),
        });
        sendJson(res, 200, usagePayload);
        return;
      }

      if (method === "GET" && url.pathname === "/api/infra") {
        const forceRefresh = parseRefreshQueryParam(url.searchParams.get("refresh"));
        const infra = await getCachedInfraHealth(nowMs, { forceRefresh });
        sendJson(res, 200, projectSafeInfraHealth(infra));
        return;
      }

      if (method === "GET" && url.pathname === "/api/swarms") {
        const rawLimit = url.searchParams.get("limit");
        let limit = 50;
        if (rawLimit !== null && rawLimit !== "") {
          const parsedLimit = Number(rawLimit);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
            throw httpError(400, "Query parameter 'limit' must be an integer between 1 and 100.");
          }
          limit = parsedLimit;
        }
        sendJson(res, 200, listSwarmSummaries(limit));
        return;
      }

      if (method === "POST" && url.pathname === "/api/swarms") {
        const body = await readJsonBody(req);
        assertNoHostPathFields(body);

        const goal = typeof body.goal === "string" ? body.goal.trim() : "";
        if (!goal || goal.length > 16_000) {
          throw httpError(400, "Field 'goal' is required and must be 1..16000 characters.");
        }
        const topology = parseStrictEnum(
          body.topology,
          VALID_SWARM_TOPOLOGIES,
          "topology",
          "fanout",
        );
        const preset = parseStrictEnum(body.preset, VALID_PRESETS, "preset", "balanced");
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
        const dryRun = parseStrictOptionalBoolField(body.dryRun, "dryRun", false);
        const crossFamily = parseStrictOptionalBoolField(body.crossFamily, "crossFamily", true);
        const runSynthesizer = parseStrictOptionalBoolField(
          body.runSynthesizer,
          "runSynthesizer",
          true,
        );

        let swarmId: string | undefined;
        if (body.swarmId !== undefined) {
          if (typeof body.swarmId !== "string") {
            throw httpError(400, "Field 'swarmId' must be a string.");
          }
          try {
            swarmId = assertSafeSwarmId(body.swarmId);
          } catch (err) {
            throw httpError(400, err instanceof Error ? err.message : "Invalid 'swarmId'.");
          }
        }

        const wsField = parseSafeHttpWorkspaceField(body.workspaceId, "workspaceId");
        const repoField = parseSafeHttpWorkspaceField(body.repoId, "repoId");
        const workspaceId = wsField ?? repoField;

        let packId: WorkflowPackId | undefined;
        if (body.packId !== undefined) {
          if (typeof body.packId !== "string" || !Object.hasOwn(WORKFLOW_PACKS, body.packId)) {
            throw httpError(400, `Unknown workflow pack '${String(body.packId)}'.`);
          }
          packId = body.packId as WorkflowPackId;
        }

        const rawParallel = body.maxParallel ?? body.maxConcurrency;
        let maxParallel: number | undefined;
        if (rawParallel !== undefined) {
          if (
            typeof rawParallel !== "number" ||
            !Number.isInteger(rawParallel) ||
            rawParallel < 1 ||
            rawParallel > 8
          ) {
            throw httpError(400, "Field 'maxParallel' must be an integer between 1 and 8.");
          }
          maxParallel = rawParallel;
        }

        let fanoutCount: number | undefined;
        if (body.fanoutCount !== undefined) {
          if (
            typeof body.fanoutCount !== "number" ||
            !Number.isInteger(body.fanoutCount) ||
            body.fanoutCount < 1 ||
            body.fanoutCount > 8
          ) {
            throw httpError(400, "Field 'fanoutCount' must be an integer between 1 and 8.");
          }
          fanoutCount = body.fanoutCount;
        }

        const validateDebateRoundsValue = (raw: unknown, fieldName: string): number => {
          if (topology !== "debate") {
            throw httpError(
              400,
              `Field '${fieldName}' is only supported when topology is 'debate'.`,
            );
          }
          if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 4) {
            throw httpError(400, `Field '${fieldName}' must be an integer between 1 and 4.`);
          }
          return raw;
        };
        let debateRounds: number | undefined;
        if (body.rounds !== undefined) {
          debateRounds = validateDebateRoundsValue(body.rounds, "rounds");
        }
        if (body.debateRounds !== undefined) {
          const parsedAlt = validateDebateRoundsValue(body.debateRounds, "debateRounds");
          if (debateRounds !== undefined && debateRounds !== parsedAlt) {
            throw httpError(
              400,
              "Fields 'rounds' and 'debateRounds' must match when both are provided.",
            );
          }
          debateRounds = parsedAlt;
        }

        const rawTasks = parseStrictStringArrayField(body.tasks, "tasks", 16);
        const tasks = rawTasks?.map((t) => t.trim().slice(0, 8_000)).filter((t) => t.length > 0);
        if (rawTasks !== undefined && (!tasks || tasks.length === 0)) {
          throw httpError(400, "Field 'tasks' must contain non-empty strings.");
        }

        let judgeModel: string | undefined;
        if (body.judgeModel !== undefined) {
          if (typeof body.judgeModel !== "string" || !body.judgeModel.trim()) {
            throw httpError(400, "Field 'judgeModel' must be a non-empty string.");
          }
          try {
            judgeModel = assertSafeModelId(body.judgeModel.trim());
          } catch (err) {
            throw httpError(400, err instanceof Error ? err.message : "Invalid 'judgeModel'.");
          }
        }

        let judgeAccountId: string | undefined;
        if (body.judgeAccountId !== undefined) {
          if (typeof body.judgeAccountId !== "string" || !body.judgeAccountId.trim()) {
            throw httpError(400, "Field 'judgeAccountId' must be a non-empty string.");
          }
          try {
            judgeAccountId = assertSafeAccountId(body.judgeAccountId.trim());
          } catch (err) {
            throw httpError(400, err instanceof Error ? err.message : "Invalid 'judgeAccountId'.");
          }
        }

        let timeoutSec: number | undefined;
        if (body.timeoutSec !== undefined) {
          if (
            typeof body.timeoutSec !== "number" ||
            !Number.isInteger(body.timeoutSec) ||
            body.timeoutSec < 1 ||
            body.timeoutSec > 1800
          ) {
            throw httpError(400, "Field 'timeoutSec' must be an integer between 1 and 1800.");
          }
          timeoutSec = body.timeoutSec;
        }

        let consolidateOnComplete: boolean | "local" | "spillover" | "auto" | undefined;
        if (body.consolidateOnComplete !== undefined) {
          if (typeof body.consolidateOnComplete === "boolean") {
            consolidateOnComplete = body.consolidateOnComplete;
          } else {
            consolidateOnComplete = parseStrictEnum(
              body.consolidateOnComplete,
              VALID_CONSOLIDATE_MODES,
              "consolidateOnComplete",
              "auto",
            );
          }
        }

        const workers = parseSwarmWorkersField(body.workers);
        const stages = parseSwarmStagesField(body.stages);

        let models: string[] | undefined;
        if (body.models !== undefined) {
          const rawModels = parseStrictStringArrayField(body.models, "models", 16);
          if (!rawModels || rawModels.length === 0) {
            throw httpError(400, "Field 'models' must be a non-empty array of model IDs.");
          }
          const validated: string[] = [];
          for (const rawM of rawModels) {
            const trimmed = rawM.trim();
            if (!trimmed) {
              throw httpError(400, "Every entry in 'models' must be a non-empty string.");
            }
            try {
              const safeM = assertSafeModelId(trimmed);
              if (!validated.includes(safeM)) validated.push(safeM);
            } catch (err) {
              throw httpError(
                400,
                err instanceof Error ? err.message : `Invalid model '${trimmed}'.`,
              );
            }
          }
          models = validated;
        }

        const launched = await launchOrSimulateSwarm({
          swarmId,
          goal,
          topology,
          preset,
          workspaceId,
          packId,
          maxParallel,
          fanoutCount,
          ...(debateRounds !== undefined ? { debateRounds } : {}),
          tasks,
          workers,
          stages,
          models,
          crossFamily,
          runSynthesizer,
          judgeModel,
          judgeAccountId,
          trustTier,
          requireZeroDataRetention,
          timeoutSec,
          consolidateOnComplete,
          dryRun,
          assertAuthorizedLive: () => assertPoolAdminAuthorized(req),
        });
        sendJson(res, launched.statusCode, launched.body);
        return;
      }

      const swarmCancelMatch = /^\/api\/swarms\/([^/]+)\/cancel$/.exec(url.pathname);
      if (method === "POST" && swarmCancelMatch) {
        assertPoolAdminAuthorized(req);
        await readOptionalJsonBody(req);
        let decodedId: string;
        try {
          decodedId = decodeURIComponent(swarmCancelMatch[1] ?? "");
        } catch {
          throw httpError(400, "Invalid URL encoding in swarm ID.");
        }
        let swarmId: string;
        try {
          swarmId = assertSafeSwarmId(decodedId);
        } catch (err) {
          throw httpError(400, err instanceof Error ? err.message : "Invalid swarm ID.");
        }

        const managed = managedSwarms.get(swarmId);
        if (!managed) {
          const persisted = store.loadSwarmRun(swarmId);
          if (!persisted) {
            sendJson(res, 404, { error: `Swarm '${swarmId}' not found.` });
            return;
          }
          sendJson(res, 200, {
            swarmId,
            cancelled: false,
            status: persisted.status,
            message: "Swarm is already in a terminal state.",
          });
          return;
        }
        if (!managed.active) {
          sendJson(res, 200, {
            swarmId,
            cancelled: false,
            status: managed.record.status,
            message: "Swarm is already in a terminal state.",
          });
          return;
        }
        managed.controller.abort();
        sendJson(res, 200, {
          swarmId,
          cancelled: true,
          status: "cancelling",
        });
        return;
      }

      const swarmEventsMatch = /^\/api\/swarms\/([^/]+)\/events$/.exec(url.pathname);
      if (method === "GET" && swarmEventsMatch) {
        if (closingGateway) {
          sendJson(res, 503, { error: "Gateway is shutting down." });
          return;
        }
        if (swarmSseSubscribers.size >= MAX_SWARM_SSE_SUBSCRIBERS) {
          sendJson(res, 429, {
            error: `Too many concurrent Swarm SSE subscribers (limit ${MAX_SWARM_SSE_SUBSCRIBERS}).`,
          });
          return;
        }
        let decodedId: string;
        try {
          decodedId = decodeURIComponent(swarmEventsMatch[1] ?? "");
        } catch {
          throw httpError(400, "Invalid URL encoding in swarm ID.");
        }
        let swarmId: string;
        try {
          swarmId = assertSafeSwarmId(decodedId);
        } catch (err) {
          throw httpError(400, err instanceof Error ? err.message : "Invalid swarm ID.");
        }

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
        const sinceSeq = Math.max(urlSince ?? 0, headerSince ?? 0);

        const managed = managedSwarms.get(swarmId);
        const persisted = managed ? null : store.loadSwarmRun(swarmId);
        if (!managed && !persisted) {
          sendJson(res, 404, { error: `Swarm '${swarmId}' not found.` });
          return;
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-content-type-options": "nosniff",
        });

        const sub: SwarmSseSubscriber = { res, swarmId };
        const cleanup = () => {
          dropSwarmSseSubscriber(sub);
        };
        req.once("close", cleanup);
        res.once("close", cleanup);
        res.once("error", cleanup);

        if (!safeWriteSwarmSse(sub, `: connected swarmId=${swarmId}\n\n`)) return;

        const replayList: BufferedSwarmEvent[] = managed
          ? managed.events
          : (persisted?.events ?? []).map((event, idx) => ({ seq: idx + 1, event }));
        for (const item of replayList) {
          if (item.seq <= sinceSeq) continue;
          if (
            !safeWriteSwarmSse(
              sub,
              `id: ${item.seq}\nevent: ${item.event.kind}\ndata: ${JSON.stringify(item.event)}\n\n`,
            )
          ) {
            return;
          }
        }

        if (!managed || !managed.active) {
          const finalRecord = projectSafeSwarmRecord(
            managed ? managed.record : (persisted as SwarmRunRecord),
          );
          safeWriteSwarmSse(sub, `event: swarm_snapshot\ndata: ${JSON.stringify(finalRecord)}\n\n`);
          if (!res.writableEnded) res.end();
          return;
        }

        managed.subscribers.add(sub);
        swarmSseSubscribers.add(sub);
        ensureSwarmSseHeartbeat();
        return;
      }

      const swarmGetMatch = /^\/api\/swarms\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && swarmGetMatch) {
        let decodedId: string;
        try {
          decodedId = decodeURIComponent(swarmGetMatch[1] ?? "");
        } catch {
          throw httpError(400, "Invalid URL encoding in swarm ID.");
        }
        let swarmId: string;
        try {
          swarmId = assertSafeSwarmId(decodedId);
        } catch (err) {
          throw httpError(400, err instanceof Error ? err.message : "Invalid swarm ID.");
        }
        const found = getSwarmStatusView(swarmId);
        if (!found) {
          sendJson(res, 404, { error: `Swarm '${swarmId}' not found.` });
          return;
        }
        sendJson(res, 200, found);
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
          antigravityBrainRoots: options.antigravityBrainRoots,
          headraceHome: options.headraceHome,
          nowMs,
          getCachedRadar,
          getCachedHostHeadroom,
          getLocalTelemetry: (opts) =>
            getCachedLocalTelemetry(nowMs, {
              forceRefresh: opts?.refresh,
              windowHours: opts?.windowHours,
            }),
          getUsageReport: (opts) => getUsageReport(nowMs, opts),
          getAutoSyncStatus,
          getInfraHealth: (opts) => getCachedInfraHealth(nowMs, { forceRefresh: opts?.refresh }),
          startSwarm: async (input: McpSwarmStartInput) => {
            const res = await launchOrSimulateSwarm({
              goal: input.goal,
              topology: input.topology,
              preset: input.preset,
              workspaceId: input.workspaceId,
              packId: input.packId,
              maxParallel: input.maxParallel,
              fanoutCount: input.fanoutCount,
              ...(input.rounds !== undefined ? { debateRounds: input.rounds } : {}),
              tasks: input.tasks,
              ...(input.workers ? { workers: input.workers } : {}),
              ...(input.synthesizer ? { synthesizer: input.synthesizer } : {}),
              crossFamily: input.crossFamily,
              runSynthesizer: input.runSynthesizer,
              judgeModel: input.judgeModel,
              judgeAccountId: input.judgeAccountId,
              trustTier: input.trustTier,
              requireZeroDataRetention: input.requireZeroDataRetention,
              dryRun: input.dryRun,
              assertAuthorizedLive: () => assertPoolAdminAuthorized(req),
            });
            return res.body;
          },
          getSwarmStatus: getSwarmStatusView,
          listSwarms: listSwarmSummaries,
          arenaService,
          alertService,
          handoffService,
          historyService,
          guardrailsService,
          assertPoolAdminAuthorized: () => assertPoolAdminAuthorized(req),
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

        const trafficClass = parseStrictEnum(
          body.trafficClass,
          new Set(["interactive", "background", "swarm", "arena"] as const),
          "trafficClass",
          "interactive",
        );

        let explainProfile: RoutingProfile | null = null;
        if (body.profile !== undefined) {
          if (typeof body.profile !== "string" || !body.profile.trim()) {
            throw httpError(400, "Field 'profile' must be a non-empty string.");
          }
          let safeProfileId: string;
          try {
            safeProfileId = assertSafeProfileId(body.profile, profilesHomeDir);
            explainProfile = profilesService.getProfile(safeProfileId);
          } catch (err) {
            if (err instanceof ProfileValidationError) {
              throw httpError(
                400,
                scrubProfileText(err.message, profilesHomeDir) || "Invalid routing profile ID.",
              );
            }
            throw err;
          }
          if (!explainProfile) {
            throw httpError(400, `Unknown routing profile '${safeProfileId}'.`);
          }
        }

        let routingRequest: RoutingRequest = {
          promptSummary:
            typeof body.promptSummary === "string" ? body.promptSummary : "Route simulation",
          taskClass,
          preset,
          weight,
          trustTier,
          preferredModel: parsedPreferred.concreteModel,
          requireModel,
          requireZeroDataRetention,
          trafficClass,
        };
        if (explainProfile) {
          try {
            routingRequest = applyProfileToRoutingRequest(routingRequest, explainProfile, {
              taskClass: body.taskClass !== undefined || parsedPreferred.taskClass !== undefined,
              preset: body.preset !== undefined || parsedPreferred.preset !== undefined,
              weight: body.weight !== undefined,
              trustTier: body.trustTier !== undefined,
              requireZeroDataRetention: body.requireZeroDataRetention !== undefined,
              trafficClass: body.trafficClass !== undefined,
            });
          } catch (err) {
            if (err instanceof ProfileValidationError) {
              throw httpError(400, err.message);
            }
            throw err;
          }
        }
        const effectiveExplainTrafficClass = routingRequest.trafficClass ?? trafficClass;

        const customModels = store.loadCustomModels();
        const activeGuardrailsCfg = guardrailsService.getConfig();
        const decision = routeTask(visibleAccounts, routingRequest, {
          nowMs,
          observations: store.loadObservations(),
          customModelCatalog: customModels.models,
          customBenchmarkPriors: customModels.benchmarkPriors,
          trajectories: trajectoryTracker.forecastPool(visibleAccounts, nowMs),
          guardrails: activeGuardrailsCfg,
          trafficClass: effectiveExplainTrafficClass,
          ...(activeGuardrailsCfg.enabled
            ? { currentSpend: guardrailsService.getCurrentSpend(nowMs) }
            : {}),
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

      if (
        await handleArenaHttpRequest(req, res, url, arenaService, {
          assertPoolAdminAuthorized,
          readJsonBody,
        })
      ) {
        return;
      }

      if (
        await alertService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (
        await handoffService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (await historyService.handleHttpRequest(req, res, url, { sendJson })) {
        return;
      }

      if (
        await costsService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (
        await calibrationService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (
        await recipesService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (
        await guardrailsService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (await replayService.handleHttpRequest(req, res, url, { sendJson })) {
        return;
      }

      if (await setupService.handleHttpRequest(req, res, url, { sendJson })) {
        return;
      }

      if (await sessionsService.handleHttpRequest(req, res, url, { sendJson })) {
        return;
      }

      if (await diagnosticsService.handleHttpRequest(req, res, url, { sendJson })) {
        return;
      }

      if (
        await autopilotService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (await efficiencyService.handleHttpRequest(req, res, url, { sendJson })) {
        return;
      }

      if (
        await profilesService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (
        await schedulerService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (await forecastService.handleHttpRequest(req, res, url, { sendJson })) {
        return;
      }

      if (await workspacesService.handleHttpRequest(req, res, url, { sendJson })) {
        return;
      }

      if (
        await batchService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (
        await notificationsService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          assertAdminAuthorized: assertPoolAdminAuthorized,
        })
      ) {
        return;
      }

      if (
        await drillService.handleHttpRequest(req, res, url, {
          sendJson,
          readJsonBody: readOptionalJsonBody,
          readOptionalJsonBody,
        })
      ) {
        return;
      }

      if (await reportService.handleHttpRequest(req, res, url, { sendJson })) {
        return;
      }

      if (method === "POST" && url.pathname === "/v1/chat/completions") {
        const { includeUsageInStream, ...body } = parseOpenAiChatBody(
          await readJsonBody(req, MAX_COMPLETION_BODY_BYTES),
        );
        await executeRoutedCompletion({ req, res, protocol: "openai", body, includeUsageInStream });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/responses") {
        const { toolNames, cacheKey, ...body } = parseResponsesBody(
          await readJsonBody(req, MAX_COMPLETION_BODY_BYTES),
        );
        await executeRoutedCompletion({
          req,
          res,
          protocol: "responses",
          body,
          toolNames,
          cacheKey,
        });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/messages/count_tokens") {
        const rawBody = await readJsonBody(req, MAX_COMPLETION_BODY_BYTES);
        const countRes = handleAnthropicCountTokensRequest(rawBody);
        sendJson(res, countRes.statusCode, countRes.body, countRes.headers);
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

  if (resolvedAutoSyncIntervalMs > 0) {
    scheduleNextAutoSync(Math.min(AUTOSYNC_INITIAL_DELAY_MAX_MS, resolvedAutoSyncIntervalMs));
  }
  schedulerService.start();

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
    arenaService,
    alertService,
    handoffService,
    historyService,
    costsService,
    calibrationService,
    recipesService,
    guardrailsService,
    replayService,
    setupService,
    sessionsService,
    diagnosticsService,
    authHealthService,
    autopilotService,
    efficiencyService,
    profilesService,
    schedulerService,
    forecastService,
    workspacesService,
    batchService,
    notificationsService,
    drillService,
    reportService,
    persistAuthStateNow,
    probePoolNow,
    autoSyncNow,
    getAutoSyncStatus,
    async close() {
      if (closePromise) return closePromise;
      closingGateway = true;
      handoffService.close();
      alertService.close();
      arenaService.close();
      closePromise = (async () => {
        await schedulerService.close();
        await batchService.close();
        await notificationsService.close();
        if (backgroundProbeTimer) {
          clearInterval(backgroundProbeTimer);
          backgroundProbeTimer = null;
        }
        if (autoSyncTimer) {
          clearTimeout(autoSyncTimer);
          autoSyncTimer = null;
        }
        if (authPersistTimer) {
          clearTimeout(authPersistTimer);
          authPersistTimer = null;
        }
        if (hiveSseHeartbeat) {
          clearInterval(hiveSseHeartbeat);
          hiveSseHeartbeat = null;
        }
        if (swarmSseHeartbeat) {
          clearInterval(swarmSseHeartbeat);
          swarmSseHeartbeat = null;
        }
        for (const sub of [...hiveSseSubscribers]) {
          hiveSseSubscribers.delete(sub);
          try {
            if (!sub.res.writableEnded) sub.res.end();
          } catch {
            // Ignore write errors during shutdown.
          }
        }
        const activeSwarmPromises: Promise<void>[] = [];
        for (const managed of managedSwarms.values()) {
          if (managed.active) {
            managed.controller.abort();
            activeSwarmPromises.push(managed.promise);
          }
          closeSwarmSubscribers(managed, false);
        }
        for (const sub of [...swarmSseSubscribers]) {
          swarmSseSubscribers.delete(sub);
          try {
            if (!sub.res.writableEnded) sub.res.end();
          } catch {
            // Ignore write errors during shutdown.
          }
        }
        if (activeSwarmPromises.length > 0) {
          await Promise.race([
            Promise.allSettled(activeSwarmPromises),
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 3_000);
              t.unref();
            }),
          ]);
        }
        if (probePoolInFlight) {
          try {
            await probePoolInFlight;
          } catch {
            // Best-effort wait so in-flight probes finish before final auth-state persistence.
          }
        }
        if (autoSyncInFlight) {
          await autoSyncInFlight.catch(() => {});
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
