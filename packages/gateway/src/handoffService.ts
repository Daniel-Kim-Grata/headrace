import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AdapterExecutionResult,
  type AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  assertSafeModelId,
} from "@headrace/adapters";
import {
  type AccountRecord,
  type AuthBroker,
  type GuardrailCurrentSpend,
  type GuardrailsConfig,
  HandoffSessionNotFoundError,
  type HeadraceStore,
  type HiveMemoryStore,
  type LocalTelemetrySnapshot,
  type ModelFamily,
  type QuotaReservationBook,
  type QuotaTrajectoryTracker,
  type RecoverableSessionTool,
  type RecoverableStalledSession,
  type RequestPacer,
  type RoutingPreset,
  type SessionHandoffExecutionResult,
  type SessionHandoffPlan,
  type TaskClass,
  type TrustTier,
  VALID_RECOVERABLE_SESSION_TOOLS,
  assertSafeAccountId,
  buildSpilloverLedgerEntry,
  computeCurrentSpendFromStore,
  computePlanGroupFailoverExclusions,
  discoverRecoverableStalledSessions,
  isAccountUnavailable,
  loadGuardrailsConfig,
  mergeQuotaSnapshot,
  normalizePoolId,
  planSessionHandoff,
  projectSafeRecoverableSession,
  projectSafeSessionHandoffPlan,
  redactLocalPathsInTelemetryText,
  resolveModelQuotaPool,
  routeTask,
} from "@headrace/core";
import { recordFailoverWithDualPoolAwareness } from "@headrace/sandboxes";
import { httpError } from "./httpError.js";
import type { McpToolDefinition } from "./mcp.js";

const MAX_HANDOFF_HTTP_BODY_BYTES = 128 * 1024;
const DEFAULT_EXECUTION_TIMEOUT_SEC = 120;
const MIN_EXECUTION_TIMEOUT_SEC = 5;
const MAX_EXECUTION_TIMEOUT_SEC = 300;
const MAX_EXECUTION_ATTEMPTS = 4;

const FORBIDDEN_HOST_PATH_FIELDS = [
  "cwd",
  "repoDir",
  "workspacePath",
  "configDir",
  "home",
  "homeDir",
  "headraceHome",
  "scanRoots",
  "antigravityBrainRoots",
  "outPath",
] as const;

const VALID_PRESETS = new Set<RoutingPreset>([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);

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

const VALID_MODEL_FAMILIES = new Set<ModelFamily>([
  "openai",
  "anthropic",
  "google",
  "open_weights",
]);

const VALID_TRUST_TIERS = new Set<TrustTier>(["public", "private", "regulated"]);
const VALID_MCP_HANDOFF_ACTIONS = new Set<"list" | "plan" | "execute">(["list", "plan", "execute"]);

const ALLOWED_MCP_HANDOFF_KEYS = new Set<string>([
  "action",
  "sessionId",
  "tool",
  "goalOverride",
  "preset",
  "taskClass",
  "preferredAccountId",
  "preferredModel",
  "tokenBudget",
  "maxTrustTier",
  "requireZeroDataRetention",
  "recordOnBlackboard",
  "refresh",
  "windowHours",
]);

export interface HandoffPlanRequestInput {
  sessionId?: string;
  tool?: RecoverableSessionTool;
  goalOverride?: string;
  preset?: RoutingPreset;
  taskClass?: TaskClass;
  preferredAccountId?: string;
  preferredModel?: string;
  excludeAccountIds?: string[];
  excludeFamilies?: ModelFamily[];
  tokenBudget?: number;
  maxTrustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  recordOnBlackboard?: boolean;
  refresh?: boolean;
  windowHours?: number;
  execute?: boolean;
  maxTokens?: number;
  temperature?: number;
  timeoutSec?: number;
}

export interface HandoffHttpHelpers {
  sendJson: (res: ServerResponse, statusCode: number, body: unknown) => void;
  readJsonBody?: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export interface HandoffServiceDeps {
  getAccounts: () => AccountRecord[];
  store: HeadraceStore;
  hiveStore: HiveMemoryStore;
  authBroker: AuthBroker;
  adapters: AdapterRegistry;
  pacer: RequestPacer;
  quotaReservations: QuotaReservationBook;
  trajectoryTracker: QuotaTrajectoryTracker;
  getGuardrailsConfig?: () => GuardrailsConfig;
  getCurrentSpend?: (nowMs?: number) => GuardrailCurrentSpend;
  getLocalTelemetry: (opts?: {
    refresh?: boolean;
    windowHours?: number;
  }) => Promise<LocalTelemetrySnapshot>;
  radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  antigravityBrainRoots?: string[];
  homeDir: string;
  nowMs?: () => number;
  onStateMutated?: () => void;
}

export interface HandoffService {
  listStalled(opts?: {
    refresh?: boolean;
    windowHours?: number;
    preset?: RoutingPreset;
    tool?: RecoverableSessionTool;
  }): Promise<{ scannedAt: string; stalledSessions: RecoverableStalledSession[] }>;
  buildPlan(input: HandoffPlanRequestInput): Promise<SessionHandoffPlan>;
  executeHandoff(
    input: HandoffPlanRequestInput,
    signal?: AbortSignal,
    streamCallbacks?: CompletionStreamCallbacks,
  ): Promise<{ plan: SessionHandoffPlan; execution: SessionHandoffExecutionResult }>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: HandoffHttpHelpers,
  ): Promise<boolean>;
  close(): void;
}

export interface SessionHandoffMcpContext {
  handoffService?: HandoffService;
  accounts?: AccountRecord[];
  store?: HeadraceStore;
  hiveStore?: HiveMemoryStore;
  authBroker?: AuthBroker;
  quotaReservations?: QuotaReservationBook;
  trajectoryTracker?: QuotaTrajectoryTracker;
  getLocalTelemetry?: (opts?: {
    refresh?: boolean;
    windowHours?: number;
  }) => Promise<LocalTelemetrySnapshot>;
  radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  antigravityBrainRoots?: string[];
  homeDir?: string;
  nowMs?: number;
  assertAdminAuthorized?: () => void;
}

export class SessionHandoffMcpParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionHandoffMcpParamError";
  }
}

export const HEADRACE_SESSION_HANDOFF_MCP_TOOL: McpToolDefinition = {
  name: "headrace_session_handoff",
  description:
    "Discover stalled Claude Code, Codex CLI, and Antigravity Brain sessions, build redacted planGroup-aware failover handoff plans/capsules, or execute a live continuation onto a healthy replacement subscription (action='execute' is admin-gated).",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "plan", "execute"],
        description:
          "Operation to perform: 'list' stalled sessions, 'plan' a redacted failover capsule (default when sessionId is passed), or 'execute' live continuation (admin-gated).",
      },
      sessionId: {
        type: "string",
        description: "Optional stalled session ID; omit to pick the newest stalled session.",
      },
      tool: {
        type: "string",
        enum: ["claude", "codex", "antigravity"],
        description: "Optional source session tool filter.",
      },
      goalOverride: {
        type: "string",
        description: "Optional goal override for the generated handoff capsule.",
      },
      preset: {
        type: "string",
        enum: ["balanced", "drain_first", "quality_first", "conserve_cost"],
        description: "Routing preset for replacement selection (default: 'drain_first').",
      },
      taskClass: {
        type: "string",
        enum: [...VALID_TASK_CLASSES],
        description: "Task class for replacement routing (default: 'backend_implementation').",
      },
      preferredAccountId: {
        type: "string",
        description: "Optional preferred replacement account ID.",
      },
      preferredModel: {
        type: "string",
        description: "Optional preferred replacement model ID.",
      },
      tokenBudget: {
        type: "integer",
        minimum: 400,
        maximum: 6000,
        description: "Token budget for the handoff capsule prompt (400..6000, default 2000).",
      },
      maxTrustTier: {
        type: "string",
        enum: ["public", "private", "regulated"],
        description: "Maximum trust tier for Hive Memory retrieval and replacement routing.",
      },
      requireZeroDataRetention: {
        type: "boolean",
        description: "Require zero-data-retention replacement accounts.",
      },
      recordOnBlackboard: {
        type: "boolean",
        description: "Post a handoff_note onto the workspace Hive Blackboard.",
      },
      refresh: {
        type: "boolean",
        description: "Force a fresh local telemetry scan before discovering stalled sessions.",
      },
      windowHours: {
        type: "integer",
        minimum: 1,
        maximum: 720,
        description: "Lookback window in hours for local telemetry & session discovery.",
      },
    },
    additionalProperties: false,
  },
};

async function readBoundedJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_HANDOFF_HTTP_BODY_BYTES) {
      throw httpError(413, `Request body exceeded ${MAX_HANDOFF_HTTP_BODY_BYTES}-byte limit.`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks, total).toString("utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw httpError(400, "Request body must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw httpError(400, "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function assertNoHostPathFields(raw: Record<string, unknown>): void {
  for (const field of FORBIDDEN_HOST_PATH_FIELDS) {
    if (Object.hasOwn(raw, field)) {
      throw httpError(400, `Host filesystem path field '${field}' is not accepted.`);
    }
  }
}

function parseOptionalEnum<T extends string>(
  raw: unknown,
  valid: ReadonlySet<T>,
  fieldName: string,
): T | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !valid.has(raw as T)) {
    throw httpError(
      400,
      `Invalid field '${fieldName}': expected one of [${[...valid].join(", ")}].`,
    );
  }
  return raw as T;
}

function parseOptionalBool(raw: unknown, fieldName: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw httpError(400, `Field '${fieldName}' must be a boolean.`);
  }
  return raw;
}

function parseOptionalInt(
  raw: unknown,
  fieldName: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw httpError(400, `Field '${fieldName}' must be an integer between ${min} and ${max}.`);
  }
  return raw;
}

function parseSafeSessionIdField(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw httpError(400, "Field 'sessionId' must be a non-empty string.");
  }
  const trimmed = raw.trim();
  if (
    trimmed.length > 180 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed.includes("..")
  ) {
    throw httpError(400, "Field 'sessionId' contains invalid path or control characters.");
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw httpError(400, "Field 'sessionId' contains invalid control characters.");
    }
  }
  return trimmed;
}

/**
 * Validates and normalizes untrusted HTTP/MCP session handoff request payloads,
 * rejecting host-filesystem path fields (`cwd`, `repoDir`, `workspacePath`, etc.) with HTTP 400.
 */
export function validateHandoffRequestPayload(
  raw: Record<string, unknown>,
  options?: { rejectHostPaths?: boolean },
): HandoffPlanRequestInput {
  if (options?.rejectHostPaths !== false) {
    assertNoHostPathFields(raw);
  }

  const sessionId = parseSafeSessionIdField(raw.sessionId);
  const tool = parseOptionalEnum(raw.tool, VALID_RECOVERABLE_SESSION_TOOLS, "tool");
  const preset = parseOptionalEnum(raw.preset, VALID_PRESETS, "preset");
  const taskClass = parseOptionalEnum(raw.taskClass, VALID_TASK_CLASSES, "taskClass");
  const maxTrustTier = parseOptionalEnum(raw.maxTrustTier, VALID_TRUST_TIERS, "maxTrustTier");

  let goalOverride: string | undefined;
  const rawGoal = raw.goalOverride ?? raw.goal;
  if (rawGoal !== undefined) {
    if (typeof rawGoal !== "string") {
      throw httpError(400, "Field 'goalOverride' must be a string.");
    }
    const trimmed = rawGoal.trim();
    if (trimmed.length > 1_000) {
      throw httpError(400, "Field 'goalOverride' must be <= 1000 characters.");
    }
    if (trimmed) goalOverride = trimmed;
  }

  let preferredAccountId: string | undefined;
  if (raw.preferredAccountId !== undefined) {
    if (typeof raw.preferredAccountId !== "string" || !raw.preferredAccountId.trim()) {
      throw httpError(400, "Field 'preferredAccountId' must be a non-empty string.");
    }
    try {
      preferredAccountId = assertSafeAccountId(raw.preferredAccountId);
    } catch (err) {
      throw httpError(
        400,
        err instanceof Error ? err.message : "Invalid 'preferredAccountId' value.",
      );
    }
  }

  let preferredModel: string | undefined;
  if (raw.preferredModel !== undefined) {
    if (typeof raw.preferredModel !== "string" || !raw.preferredModel.trim()) {
      throw httpError(400, "Field 'preferredModel' must be a non-empty string.");
    }
    try {
      preferredModel = assertSafeModelId(raw.preferredModel.trim());
    } catch (err) {
      throw httpError(400, err instanceof Error ? err.message : "Invalid 'preferredModel' value.");
    }
  }

  let excludeAccountIds: string[] | undefined;
  if (raw.excludeAccountIds !== undefined) {
    if (!Array.isArray(raw.excludeAccountIds) || raw.excludeAccountIds.length > 32) {
      throw httpError(400, "Field 'excludeAccountIds' must be an array of up to 32 account IDs.");
    }
    excludeAccountIds = [];
    for (const item of raw.excludeAccountIds) {
      if (typeof item !== "string" || !item.trim()) {
        throw httpError(400, "Every entry in 'excludeAccountIds' must be a non-empty string.");
      }
      try {
        excludeAccountIds.push(assertSafeAccountId(item));
      } catch (err) {
        throw httpError(
          400,
          err instanceof Error ? err.message : "Invalid account ID in 'excludeAccountIds'.",
        );
      }
    }
  }

  let excludeFamilies: ModelFamily[] | undefined;
  if (raw.excludeFamilies !== undefined) {
    if (!Array.isArray(raw.excludeFamilies) || raw.excludeFamilies.length > 4) {
      throw httpError(400, "Field 'excludeFamilies' must be an array of valid model families.");
    }
    excludeFamilies = [];
    for (const item of raw.excludeFamilies) {
      if (typeof item !== "string" || !VALID_MODEL_FAMILIES.has(item as ModelFamily)) {
        throw httpError(400, `Invalid model family '${String(item)}' in 'excludeFamilies'.`);
      }
      excludeFamilies.push(item as ModelFamily);
    }
  }

  const tokenBudget = parseOptionalInt(raw.tokenBudget, "tokenBudget", 400, 6_000);
  const windowHours = parseOptionalInt(raw.windowHours, "windowHours", 1, 720);
  const maxTokens = parseOptionalInt(raw.maxTokens, "maxTokens", 64, 32_768);
  const timeoutSec = parseOptionalInt(
    raw.timeoutSec,
    "timeoutSec",
    MIN_EXECUTION_TIMEOUT_SEC,
    MAX_EXECUTION_TIMEOUT_SEC,
  );

  let temperature: number | undefined;
  if (raw.temperature !== undefined) {
    if (
      typeof raw.temperature !== "number" ||
      !Number.isFinite(raw.temperature) ||
      raw.temperature < 0 ||
      raw.temperature > 2
    ) {
      throw httpError(400, "Field 'temperature' must be a finite number between 0 and 2.");
    }
    temperature = raw.temperature;
  }

  const requireZeroDataRetention = parseOptionalBool(
    raw.requireZeroDataRetention,
    "requireZeroDataRetention",
  );
  const recordOnBlackboard = parseOptionalBool(raw.recordOnBlackboard, "recordOnBlackboard");
  const refresh = parseOptionalBool(raw.refresh, "refresh");
  const execute = parseOptionalBool(raw.execute, "execute");

  return {
    ...(sessionId ? { sessionId } : {}),
    ...(tool ? { tool } : {}),
    ...(goalOverride ? { goalOverride } : {}),
    ...(preset ? { preset } : {}),
    ...(taskClass ? { taskClass } : {}),
    ...(preferredAccountId ? { preferredAccountId } : {}),
    ...(preferredModel ? { preferredModel } : {}),
    ...(excludeAccountIds ? { excludeAccountIds } : {}),
    ...(excludeFamilies ? { excludeFamilies } : {}),
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(maxTrustTier ? { maxTrustTier } : {}),
    ...(requireZeroDataRetention !== undefined ? { requireZeroDataRetention } : {}),
    ...(recordOnBlackboard !== undefined ? { recordOnBlackboard } : {}),
    ...(refresh !== undefined ? { refresh } : {}),
    ...(windowHours !== undefined ? { windowHours } : {}),
    ...(execute !== undefined ? { execute } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
  };
}

/**
 * Builds the Gateway Stalled Session Recovery & Handoff Service handling:
 * - `GET /api/sessions/handoff` (redacted list of stalled Claude/Codex/Antigravity sessions)
 * - `POST /api/sessions/handoff` (redacted failover plan, or admin-gated live continuation when `execute: true`)
 * - Full `QuotaReservationBook` + `RequestPacer` + `AuthBroker` failover loop + Spillover Ledger accounting.
 */
export function createHandoffService(deps: HandoffServiceDeps): HandoffService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  let closed = false;
  const activeControllers = new Set<AbortController>();

  const buildRouterOptions = (accounts: AccountRecord[], nowMs: number) => {
    const customModels = deps.store.loadCustomModels();
    const guardrails = deps.getGuardrailsConfig
      ? deps.getGuardrailsConfig()
      : loadGuardrailsConfig(deps.store);
    const currentSpend = guardrails.enabled
      ? deps.getCurrentSpend
        ? deps.getCurrentSpend(nowMs)
        : computeCurrentSpendFromStore(deps.store, nowMs)
      : undefined;
    return {
      nowMs,
      observations: deps.store.loadObservations(),
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      trajectories: deps.trajectoryTracker.forecastPool(accounts, nowMs),
      providerHealthMultipliers: deps.authBroker.getProviderHealthMultipliers(nowMs),
      quotaReservations: deps.quotaReservations,
      guardrails,
      trafficClass: "interactive" as const,
      ...(currentSpend ? { currentSpend } : {}),
    };
  };

  const listStalled: HandoffService["listStalled"] = async (opts) => {
    const nowMs = nowFn();
    const accounts = deps.getAccounts();
    deps.authBroker.reconcileClock(accounts, nowMs);
    const telemetry = await deps.getLocalTelemetry({
      refresh: opts?.refresh === true,
      windowHours: opts?.windowHours,
    });
    const discovered = await discoverRecoverableStalledSessions({
      pool: accounts,
      telemetry,
      homeDir: deps.homeDir,
      scanRoots: deps.radarScanRoots,
      antigravityBrainRoots: deps.antigravityBrainRoots,
      windowHours: opts?.windowHours,
      preset: opts?.preset ?? "drain_first",
      routerOptions: buildRouterOptions(accounts, nowMs),
      nowMs,
    });
    const filtered = opts?.tool
      ? discovered.stalledSessions.filter((s) => s.tool === opts.tool)
      : discovered.stalledSessions;
    return {
      scannedAt: discovered.scannedAt,
      stalledSessions: filtered.map((s) => projectSafeRecoverableSession(s, deps.homeDir)),
    };
  };

  const buildPlan: HandoffService["buildPlan"] = async (input) => {
    const nowMs = nowFn();
    const accounts = deps.getAccounts();
    deps.authBroker.reconcileClock(accounts, nowMs);
    const telemetry = await deps.getLocalTelemetry({
      refresh: input.refresh === true,
      windowHours: input.windowHours,
    });
    const plan = await planSessionHandoff({
      pool: accounts,
      telemetry,
      homeDir: deps.homeDir,
      scanRoots: deps.radarScanRoots,
      antigravityBrainRoots: deps.antigravityBrainRoots,
      windowHours: input.windowHours,
      preset: input.preset ?? "drain_first",
      routerOptions: buildRouterOptions(accounts, nowMs),
      sessionId: input.sessionId,
      tool: input.tool,
      goalOverride: input.goalOverride,
      taskClass: input.taskClass,
      preferredAccountId: input.preferredAccountId,
      preferredModel: input.preferredModel,
      excludeAccountIds: input.excludeAccountIds,
      excludeFamilies: input.excludeFamilies,
      tokenBudget: input.tokenBudget,
      maxTrustTier: input.maxTrustTier,
      requireZeroDataRetention: input.requireZeroDataRetention,
      hiveStore: deps.hiveStore,
      recordOnBlackboard: input.recordOnBlackboard,
      allowLocalCwd: false,
      nowMs,
    });
    return projectSafeSessionHandoffPlan(plan, deps.homeDir);
  };

  const executeHandoff: HandoffService["executeHandoff"] = async (
    input,
    signal,
    streamCallbacks,
  ) => {
    if (closed) {
      throw httpError(503, "Session handoff service is shutting down.");
    }
    if (signal?.aborted) {
      throw httpError(499, "Session handoff execution aborted.");
    }

    const plan = await buildPlan(input);
    const runStartMs = nowFn();
    const runStartPerf = performance.now();
    const timeoutMs = (input.timeoutSec ?? DEFAULT_EXECUTION_TIMEOUT_SEC) * 1_000;

    const measureDurationMs = (): number => {
      const wallDelta = nowFn() - runStartMs;
      const perfDelta = performance.now() - runStartPerf;
      return Math.max(0, Math.round(wallDelta > 0 ? wallDelta : perfDelta));
    };

    const excludedAccountIds = new Set<string>(plan.routing.excludedAccountIds);
    const excludedAccountPools = new Set<string>();
    const unsupportedByAccount = new Map<string, Set<string>>();

    const effectiveTrustTier: TrustTier = input.maxTrustTier ?? "private";
    let effectiveRequireZdr =
      input.requireZeroDataRetention === true || effectiveTrustTier === "regulated";
    if (!effectiveRequireZdr && plan.capsule.hiveRecordIds.length > 0) {
      const wsSnap = deps.hiveStore.loadWorkspace(plan.capsule.workspaceId);
      const idSet = new Set(plan.capsule.hiveRecordIds);
      for (const rec of wsSnap.records) {
        if (idSet.has(rec.id) && (rec.requireZeroDataRetention || rec.trustTier === "regulated")) {
          effectiveRequireZdr = true;
          break;
        }
      }
    }

    const messages: CompletionRequest["messages"] = [
      {
        role: "system",
        content:
          "You are continuing a stalled engineering session using a Headrace Failover Handoff Capsule. Proceed directly on the Immediate Next Step without repeating failed attempts.",
      },
      {
        role: "user",
        content: plan.continuation.prompt,
      },
    ];

    const initialPool = deps.getAccounts();
    const totalCandidates = initialPool.reduce((acc, a) => acc + Math.max(1, a.models.length), 0);
    const maxAttempts = Math.min(MAX_EXECUTION_ATTEMPTS, Math.max(1, totalCandidates));
    let attempts = 0;
    let lastError = plan.routing.explanation || "No eligible healthy failover account available.";

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (closed || signal?.aborted) {
        return {
          plan,
          execution: {
            ok: false,
            executedAt: new Date(nowFn()).toISOString(),
            attempts,
            durationMs: measureDurationMs(),
            error: "Session handoff execution aborted.",
          },
        };
      }

      const tickNow = nowFn();
      const accounts = deps.getAccounts();
      deps.authBroker.reconcileClock(accounts, tickNow);

      const candidatePool = accounts.map((acc) => {
        const extraUnsupported = unsupportedByAccount.get(acc.id);
        const filteredModels = acc.models.filter((m) => {
          if (extraUnsupported?.has(m)) return false;
          const pid = resolveModelQuotaPool(acc, m);
          if (pid && excludedAccountPools.has(`${acc.id}:${pid}`)) return false;
          return true;
        });
        if (filteredModels.length === acc.models.length && !extraUnsupported) {
          return acc;
        }
        return {
          ...acc,
          models: filteredModels,
          ...(extraUnsupported
            ? { unsupportedModels: [...(acc.unsupportedModels ?? []), ...extraUnsupported] }
            : {}),
        };
      });

      const decision = routeTask(
        candidatePool,
        {
          promptSummary: plan.capsule.goal,
          taskClass: plan.routing.taskClass,
          weight: "medium",
          preset: plan.routing.preset,
          preferredAccountId: attempt === 1 ? input.preferredAccountId : undefined,
          preferredModel: attempt === 1 ? input.preferredModel : undefined,
          excludeAccountIds: [...excludedAccountIds],
          excludeFamilies: input.excludeFamilies,
          trustTier: effectiveTrustTier,
          requireZeroDataRetention: effectiveRequireZdr,
        },
        buildRouterOptions(accounts, tickNow),
      );

      if (!decision.selected) {
        lastError = decision.explanation;
        break;
      }

      const selected = decision.selected;
      const account = accounts.find((a) => a.id === selected.accountId);
      if (!account) {
        excludedAccountIds.add(selected.accountId);
        continue;
      }
      const selectedPoolId =
        normalizePoolId(selected.poolId) ?? resolveModelQuotaPool(account, selected.modelId);

      // Reserve concurrency + estimated quota synchronously before awaiting pacer.
      account.activeTasks += 1;
      const quotaRes =
        account.quota.windows.length > 0
          ? deps.quotaReservations.reserveForTaskWeight(
              account.id,
              "medium",
              300_000,
              tickNow,
              selectedPoolId,
            )
          : null;

      const attemptController = new AbortController();
      activeControllers.add(attemptController);
      let timedOut = false;

      const onParentAbort = () => attemptController.abort();
      if (closed || signal?.aborted) {
        attemptController.abort();
      } else if (signal) {
        signal.addEventListener("abort", onParentAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        attemptController.abort();
      }, timeoutMs);
      timer.unref?.();

      let emittedStreamDelta = false;
      let result: AdapterExecutionResult | null = null;
      let skippedAfterWake = false;

      try {
        try {
          await deps.pacer.waitForSlot(account, attemptController.signal);
        } catch (pacerErr) {
          if (closed || signal?.aborted) {
            return {
              plan,
              execution: {
                ok: false,
                executedAt: new Date(nowFn()).toISOString(),
                attempts,
                durationMs: measureDurationMs(),
                error: "Session handoff execution aborted.",
              },
            };
          }
          if (timedOut) {
            lastError = `Handoff execution timed out after ${Math.round(timeoutMs / 1000)}s.`;
            break;
          }
          skippedAfterWake = true;
          lastError = redactLocalPathsInTelemetryText(
            pacerErr instanceof Error ? pacerErr.message : String(pacerErr),
            deps.homeDir,
          );
          excludedAccountIds.add(account.id);
        }

        if (!skippedAfterWake) {
          const wakeNow = nowFn();
          if (
            !deps.getAccounts().includes(account) ||
            isAccountUnavailable(account, deps.getAccounts(), wakeNow, {
              modelId: selected.modelId,
              poolId: selectedPoolId,
            })
          ) {
            skippedAfterWake = true;
            if (selectedPoolId) {
              excludedAccountPools.add(`${account.id}:${selectedPoolId}`);
            } else {
              excludedAccountIds.add(account.id);
            }
          } else {
            attempts += 1;
            const reqPayload: CompletionRequest = {
              model: selected.modelId,
              messages,
              ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
              ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
            };
            try {
              if (streamCallbacks) {
                result = await deps.adapters.completeStream(
                  account,
                  reqPayload,
                  {
                    onStart: (meta) => streamCallbacks.onStart?.(meta),
                    onDelta: (delta) => {
                      if (delta) emittedStreamDelta = true;
                      streamCallbacks.onDelta(delta);
                    },
                    onToolCallDelta: (delta) => streamCallbacks.onToolCallDelta?.(delta),
                    onDone: (resp) => streamCallbacks.onDone?.(resp),
                  },
                  attemptController.signal,
                );
              } else {
                result = await deps.adapters.complete(
                  account,
                  reqPayload,
                  attemptController.signal,
                );
              }
            } catch (adapterErr) {
              result = {
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  modelId: selected.modelId,
                  message: adapterErr instanceof Error ? adapterErr.message : String(adapterErr),
                  ...(attemptController.signal.aborted ? { aborted: true } : {}),
                },
              };
            }
          }
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onParentAbort);
        activeControllers.delete(attemptController);
        if (quotaRes) deps.quotaReservations.release(quotaRes.id);
        account.activeTasks = Math.max(0, account.activeTasks - 1);
      }

      if (skippedAfterWake || !result) {
        continue;
      }

      const doneMs = nowFn();
      if (result.ok) {
        if (deps.getAccounts().includes(account)) {
          deps.authBroker.recordSuccess(account, doneMs);
          if (result.response.updatedQuota) {
            account.quota = mergeQuotaSnapshot(account.quota, result.response.updatedQuota);
            deps.trajectoryTracker.recordSnapshot(account.id, result.response.updatedQuota, doneMs);
          }
        }

        const promptTokens = Math.max(0, Math.floor(result.response.usage.promptTokens || 0));
        const completionTokens = Math.max(
          0,
          Math.floor(result.response.usage.completionTokens || 0),
        );
        const totalTokens = Math.max(
          promptTokens + completionTokens,
          Math.floor(result.response.usage.totalTokens || 0),
        );

        const ledgerEntry = buildSpilloverLedgerEntry({
          account,
          modelId: selected.modelId,
          taskClass: plan.routing.taskClass,
          promptTokens,
          completionTokens,
          nowMs: doneMs,
        });
        deps.store.appendLedgerEntry(ledgerEntry);
        deps.store.appendAudit({
          timestamp: new Date(doneMs).toISOString(),
          kind: "route",
          summary: `Session handoff executed on ${account.id} / ${selected.modelId}`,
          payload: {
            planId: plan.planId,
            sessionId: plan.session.sessionId,
            sourceTool: plan.session.tool,
            accountId: account.id,
            modelId: selected.modelId,
            attempts,
          },
        });
        deps.onStateMutated?.();

        return {
          plan,
          execution: {
            ok: true,
            executedAt: new Date(doneMs).toISOString(),
            accountId: account.id,
            accountLabel: redactLocalPathsInTelemetryText(account.label, deps.homeDir),
            provider: account.provider,
            modelId: selected.modelId,
            ...(selectedPoolId ? { poolId: selectedPoolId } : {}),
            attempts,
            durationMs: measureDurationMs(),
            content: result.response.content,
            usage: {
              promptTokens,
              completionTokens,
              totalTokens,
              avoidedPaygUsd: ledgerEntry.estimatedAvoidedPaygUsd,
              rescuedSpillover: ledgerEntry.rescuedSpillover,
            },
          },
        };
      }

      // Failure path
      const isAborted = closed || signal?.aborted || result.error.aborted === true;
      if (isAborted && !timedOut) {
        return {
          plan,
          execution: {
            ok: false,
            executedAt: new Date(doneMs).toISOString(),
            accountId: account.id,
            accountLabel: redactLocalPathsInTelemetryText(account.label, deps.homeDir),
            provider: account.provider,
            modelId: selected.modelId,
            ...(selectedPoolId ? { poolId: selectedPoolId } : {}),
            attempts,
            durationMs: measureDurationMs(),
            error: "Session handoff execution aborted.",
          },
        };
      }

      const failoverRes = recordFailoverWithDualPoolAwareness({
        authBroker: deps.authBroker,
        account,
        error: { ...result.error, modelId: result.error.modelId ?? selected.modelId },
        modelId: selected.modelId,
        weight: "medium",
        nowMs: doneMs,
        quotaReservations: deps.quotaReservations,
        trajectoryTracker: deps.trajectoryTracker,
        excludedAccountPools,
      });
      deps.onStateMutated?.();

      lastError = timedOut
        ? `Handoff execution timed out after ${Math.round(timeoutMs / 1000)}s.`
        : redactLocalPathsInTelemetryText(
            result.error.message || failoverRes.failover.summary,
            deps.homeDir,
          );

      if (emittedStreamDelta || failoverRes.failover.action === "compact_or_fail_fast") {
        break;
      }

      if (failoverRes.failover.errorClass === "model_unsupported") {
        let set = unsupportedByAccount.get(account.id);
        if (!set) {
          set = new Set<string>();
          unsupportedByAccount.set(account.id, set);
        }
        set.add(selected.modelId);
      } else if (failoverRes.poolScopedOnly && selectedPoolId) {
        excludedAccountPools.add(`${account.id}:${selectedPoolId}`);
      } else {
        const stopReasonForExclusion =
          failoverRes.failover.errorClass === "rate_limit_weekly"
            ? "rate_limit_weekly"
            : failoverRes.failover.errorClass === "rate_limit_burst"
              ? "rate_limit_burst"
              : "auth_expired";
        const nextExcl = computePlanGroupFailoverExclusions(
          account,
          deps.getAccounts(),
          stopReasonForExclusion,
        );
        for (const id of nextExcl.excludeAccountIds) {
          excludedAccountIds.add(id);
        }
      }
    }

    return {
      plan,
      execution: {
        ok: false,
        executedAt: new Date(nowFn()).toISOString(),
        attempts,
        durationMs: measureDurationMs(),
        error: lastError,
      },
    };
  };

  const handleHttpRequest: HandoffService["handleHttpRequest"] = async (req, res, url, helpers) => {
    if (url.pathname !== "/api/sessions/handoff") {
      return false;
    }

    const method = (req.method ?? "GET").toUpperCase();

    try {
      if (method === "GET") {
        const rawRefresh = url.searchParams.get("refresh");
        let refresh = false;
        if (rawRefresh !== null) {
          if (rawRefresh === "true" || rawRefresh === "1") refresh = true;
          else if (rawRefresh === "false" || rawRefresh === "0") refresh = false;
          else throw httpError(400, "Query parameter 'refresh' must be 'true' or 'false'.");
        }

        const rawWindow = url.searchParams.get("windowHours");
        let windowHours: number | undefined;
        if (rawWindow !== null) {
          if (!/^\d+$/.test(rawWindow)) {
            throw httpError(
              400,
              "Query parameter 'windowHours' must be an integer between 1 and 720.",
            );
          }
          const parsed = Number.parseInt(rawWindow, 10);
          if (parsed < 1 || parsed > 720) {
            throw httpError(
              400,
              "Query parameter 'windowHours' must be an integer between 1 and 720.",
            );
          }
          windowHours = parsed;
        }

        const rawPreset = url.searchParams.get("preset");
        let preset: RoutingPreset | undefined;
        if (rawPreset !== null) {
          if (!VALID_PRESETS.has(rawPreset as RoutingPreset)) {
            throw httpError(
              400,
              `Query parameter 'preset' must be one of [${[...VALID_PRESETS].join(", ")}].`,
            );
          }
          preset = rawPreset as RoutingPreset;
        }

        const rawTool = url.searchParams.get("tool");
        let tool: RecoverableSessionTool | undefined;
        if (rawTool !== null) {
          if (!VALID_RECOVERABLE_SESSION_TOOLS.has(rawTool as RecoverableSessionTool)) {
            throw httpError(
              400,
              `Query parameter 'tool' must be one of [${[...VALID_RECOVERABLE_SESSION_TOOLS].join(", ")}].`,
            );
          }
          tool = rawTool as RecoverableSessionTool;
        }

        const listed = await listStalled({ refresh, windowHours, preset, tool });
        helpers.sendJson(res, 200, listed);
        return true;
      }

      if (method === "POST") {
        const readBody = helpers.readJsonBody ?? readBoundedJsonBody;
        const body = await readBody(req);
        const input = validateHandoffRequestPayload(body, { rejectHostPaths: true });

        if (input.execute === true) {
          helpers.assertAdminAuthorized(req);
          const controller = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) {
              controller.abort();
            }
          };
          res.once("close", onClose);
          if (res.destroyed && !res.writableEnded) {
            controller.abort();
          }
          try {
            const result = await executeHandoff(input, controller.signal);
            helpers.sendJson(res, 200, result);
          } finally {
            res.off("close", onClose);
          }
          return true;
        }

        const plan = await buildPlan(input);
        helpers.sendJson(res, 200, plan);
        return true;
      }

      helpers.sendJson(res, 405, {
        error: `Method '${method}' not allowed on '${url.pathname}'.`,
      });
      return true;
    } catch (err) {
      let statusCode = 500;
      if (err instanceof HandoffSessionNotFoundError) {
        statusCode = 404;
      } else if (
        err &&
        typeof err === "object" &&
        "statusCode" in err &&
        typeof (err as { statusCode?: unknown }).statusCode === "number"
      ) {
        statusCode = (err as { statusCode: number }).statusCode;
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg =
        statusCode >= 500
          ? "Session handoff request failed."
          : redactLocalPathsInTelemetryText(rawMsg, deps.homeDir) ||
            "Session handoff request failed.";
      helpers.sendJson(res, statusCode, { error: safeMsg });
      return true;
    }
  };

  const close = (): void => {
    closed = true;
    for (const ctrl of activeControllers) {
      try {
        ctrl.abort();
      } catch {
        // Ignore cleanup abort errors.
      }
    }
    activeControllers.clear();
  };

  return {
    listStalled,
    buildPlan,
    executeHandoff,
    handleHttpRequest,
    close,
  };
}

/**
 * Executes MCP tool #25 (`headrace_session_handoff`) in live gateway mode (`ctx.handoffService`)
 * or offline direct stdio mode (`list` / `plan`). Strictly rejects host-path fields and unknown
 * parameters (`additionalProperties: false`), and enforces `assertAdminAuthorized` for `execute`.
 */
export async function handleSessionHandoffMcpCall(
  args: Record<string, unknown>,
  ctx: SessionHandoffMcpContext,
): Promise<unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new SessionHandoffMcpParamError("MCP arguments must be a JSON object.");
  }

  for (const key of Object.keys(args)) {
    if ((FORBIDDEN_HOST_PATH_FIELDS as readonly string[]).includes(key)) {
      throw new SessionHandoffMcpParamError(`Host filesystem path field '${key}' is not accepted.`);
    }
    if (!ALLOWED_MCP_HANDOFF_KEYS.has(key)) {
      throw new SessionHandoffMcpParamError(
        `Unknown parameter '${key}' for headrace_session_handoff.`,
      );
    }
  }

  let action: "list" | "plan" | "execute";
  if (args.action !== undefined) {
    if (
      typeof args.action !== "string" ||
      !VALID_MCP_HANDOFF_ACTIONS.has(args.action as "list" | "plan" | "execute")
    ) {
      throw new SessionHandoffMcpParamError(
        "MCP parameter 'action' must be one of: list, plan, execute.",
      );
    }
    action = args.action as "list" | "plan" | "execute";
  } else {
    action = args.sessionId !== undefined ? "plan" : "list";
  }

  let input: HandoffPlanRequestInput;
  try {
    input = validateHandoffRequestPayload(args, { rejectHostPaths: true });
  } catch (err) {
    throw new SessionHandoffMcpParamError(
      err instanceof Error ? err.message : "Invalid headrace_session_handoff parameters.",
    );
  }

  if (action === "execute") {
    ctx.assertAdminAuthorized?.();
    if (!ctx.handoffService) {
      throw new Error(
        "Live session handoff execution requires a running Headrace gateway runtime; use action='list' or action='plan' offline.",
      );
    }
    return ctx.handoffService.executeHandoff({ ...input, execute: true });
  }

  if (ctx.handoffService) {
    if (action === "list") {
      return ctx.handoffService.listStalled({
        refresh: input.refresh,
        windowHours: input.windowHours,
        preset: input.preset,
        tool: input.tool,
      });
    }
    return ctx.handoffService.buildPlan(input);
  }

  // Offline direct mode (zero upstream execution; strictly redacted output)
  const nowMs = ctx.nowMs ?? Date.now();
  const homeDir = ctx.homeDir ?? os.homedir();
  const accounts = ctx.accounts ?? ctx.store?.loadPool() ?? [];
  ctx.authBroker?.reconcileClock(accounts, nowMs);

  const telemetry = ctx.getLocalTelemetry
    ? await ctx.getLocalTelemetry({
        refresh: input.refresh === true,
        windowHours: input.windowHours,
      })
    : undefined;

  const customModels = ctx.store?.loadCustomModels();
  const offlineGuardrails = ctx.store ? loadGuardrailsConfig(ctx.store) : undefined;
  const offlineCurrentSpend =
    ctx.store && offlineGuardrails?.enabled
      ? computeCurrentSpendFromStore(ctx.store, nowMs)
      : undefined;
  const routerOptions = {
    nowMs,
    ...(ctx.store ? { observations: ctx.store.loadObservations() } : {}),
    ...(customModels?.models ? { customModelCatalog: customModels.models } : {}),
    ...(customModels?.benchmarkPriors
      ? { customBenchmarkPriors: customModels.benchmarkPriors }
      : {}),
    ...(ctx.trajectoryTracker
      ? { trajectories: ctx.trajectoryTracker.forecastPool(accounts, nowMs) }
      : {}),
    ...(ctx.authBroker
      ? { providerHealthMultipliers: ctx.authBroker.getProviderHealthMultipliers(nowMs) }
      : {}),
    ...(ctx.quotaReservations ? { quotaReservations: ctx.quotaReservations } : {}),
    ...(offlineGuardrails
      ? { guardrails: offlineGuardrails, trafficClass: "interactive" as const }
      : {}),
    ...(offlineCurrentSpend ? { currentSpend: offlineCurrentSpend } : {}),
  };

  if (action === "list") {
    const discovered = await discoverRecoverableStalledSessions({
      pool: accounts,
      telemetry,
      homeDir,
      scanRoots: ctx.radarScanRoots,
      antigravityBrainRoots: ctx.antigravityBrainRoots,
      windowHours: input.windowHours,
      preset: input.preset ?? "drain_first",
      routerOptions,
      nowMs,
    });
    const filtered = input.tool
      ? discovered.stalledSessions.filter((s) => s.tool === input.tool)
      : discovered.stalledSessions;
    return {
      scannedAt: discovered.scannedAt,
      stalledSessions: filtered.map((s) => projectSafeRecoverableSession(s, homeDir)),
    };
  }

  const plan = await planSessionHandoff({
    pool: accounts,
    telemetry,
    homeDir,
    scanRoots: ctx.radarScanRoots,
    antigravityBrainRoots: ctx.antigravityBrainRoots,
    windowHours: input.windowHours,
    preset: input.preset ?? "drain_first",
    routerOptions,
    sessionId: input.sessionId,
    tool: input.tool,
    goalOverride: input.goalOverride,
    taskClass: input.taskClass,
    preferredAccountId: input.preferredAccountId,
    preferredModel: input.preferredModel,
    tokenBudget: input.tokenBudget,
    maxTrustTier: input.maxTrustTier,
    requireZeroDataRetention: input.requireZeroDataRetention,
    hiveStore: ctx.hiveStore,
    recordOnBlackboard: input.recordOnBlackboard,
    allowLocalCwd: false,
    nowMs,
  });
  return projectSafeSessionHandoffPlan(plan, homeDir);
}
