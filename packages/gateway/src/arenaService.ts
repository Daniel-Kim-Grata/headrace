import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  type AdapterExecutionResult,
  type AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  assertSafeModelId,
} from "@headrace/adapters";
import {
  ARENA_DEFAULT_CONTESTANTS,
  ARENA_MAX_CONTESTANTS,
  ARENA_MAX_OUTPUT_BYTES,
  ARENA_MAX_PROMPT_CHARS,
  ARENA_MIN_CONTESTANTS,
  type AccountRecord,
  type ArenaContestantPlan,
  type ArenaContestantResult,
  type ArenaJudgeResult,
  type ArenaRunRecord,
  type AuthBroker,
  type CustomModelCatalogConfig,
  type GuardrailCurrentSpend,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  type HeadraceStore,
  type QuotaReservationBook,
  type QuotaReservationHandle,
  type QuotaSnapshot,
  type QuotaTrajectoryTracker,
  type RequestPacer,
  type RoutingPreset,
  type TaskClass,
  type TaskWeight,
  type TrustTier,
  assertNotSymlink,
  assertSafeArenaId,
  buildArenaJudgePrompt,
  buildSpilloverLedgerEntry,
  computeArenaCostEstimate,
  computeArenaQuotaImpact,
  computeCurrentSpendFromStore,
  evaluateGuardrails,
  loadGuardrailsConfig,
  mergeQuotaSnapshot,
  parseArenaAccountSpec,
  parseArenaJudgeResponse,
  projectSafeArenaRecord,
  readJsonIfExists,
  redactLocalPathsInTelemetryText,
  selectArenaContestants,
  selectArenaJudge,
  summarizeArenaWinners,
  truncateUtf8Bytes,
  writeJsonAtomic,
} from "@headrace/core";
import { recordFailoverWithDualPoolAwareness } from "@headrace/sandboxes";
import { httpError } from "./httpError.js";
import type { McpToolDefinition } from "./mcp.js";

export const MAX_ACTIVE_ARENAS = 4;
export const MAX_PERSISTED_ARENAS = 50;
export const DEFAULT_ARENA_TIMEOUT_SEC = 120;
export const MAX_ARENA_TIMEOUT_SEC = 600;

const MAX_ARENA_HTTP_BODY_BYTES = 256 * 1024;
const MAX_PERSISTED_ARENAS_FILE_BYTES = 8 * 1024 * 1024;

const FORBIDDEN_HOST_PATH_FIELDS = [
  "cwd",
  "repoDir",
  "workspacePath",
  "configDir",
  "outPath",
  "home",
  "headraceHome",
] as const;

const ALLOWED_ARENA_LIST_QUERY_KEYS: ReadonlySet<string> = new Set(["limit"]);
const EMPTY_ARENA_QUERY_KEYS: ReadonlySet<string> = new Set();

const FORBIDDEN_ARENA_QUERY_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "outpath",
  "headracehome",
  "__proto__",
  "constructor",
  "prototype",
]);

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^/\s"'`<>|;:,)]+/g;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>|;:,)]+/gi;
const HEADRACE_TOKEN_REGEX = /\bhr(?:gw)?_[A-Za-z0-9_-]{6,}\b/gi;
const LONG_HEX_TOKEN_REGEX = /\b[0-9a-f]{32,}\b/gi;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ST_8BIT = String.fromCharCode(0x9c);
const OSC_8BIT = String.fromCharCode(0x9d);
const CSI_8BIT = String.fromCharCode(0x9b);
const ST_START_8BIT = `${String.fromCharCode(0x90)}${String.fromCharCode(0x98)}${String.fromCharCode(0x9e)}${String.fromCharCode(0x9f)}`;

const ANSI_7BIT_OSC_REGEX = new RegExp(
  `${ESC}\\][^${BEL}${ESC}${ST_8BIT}]*(?:${BEL}|${ST_8BIT}|${ESC}\\\\)`,
  "g",
);
const ANSI_8BIT_OSC_REGEX = new RegExp(
  `${OSC_8BIT}[^${BEL}${ST_8BIT}${ESC}]*(?:${BEL}|${ST_8BIT}|${ESC}\\\\)`,
  "g",
);
const ANSI_7BIT_ST_REGEX = new RegExp(
  `${ESC}[PX^_][^${ESC}${ST_8BIT}]*(?:${ESC}\\\\|${ST_8BIT})`,
  "g",
);
const ANSI_8BIT_ST_REGEX = new RegExp(
  `[${ST_START_8BIT}][^${ST_8BIT}${ESC}]*(?:${ST_8BIT}|${ESC}\\\\)`,
  "g",
);
const ANSI_7BIT_CSI_REGEX = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");
const ANSI_8BIT_CSI_REGEX = new RegExp(`${CSI_8BIT}[0-?]*[ -/]*[@-~]`, "g");
const ANSI_7BIT_ESC_REGEX = new RegExp(`${ESC}[@-Z\\\\-_]`, "g");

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

export type ArenaCompletionExecutor = (params: {
  account: AccountRecord;
  request: CompletionRequest;
  callbacks: CompletionStreamCallbacks;
  signal: AbortSignal;
}) => Promise<AdapterExecutionResult & { streamingNative?: boolean }>;

export interface ArenaRunInput {
  prompt: string;
  models?: string[];
  accounts?: string[];
  count?: number;
  taskClass?: TaskClass;
  preset?: RoutingPreset;
  weight?: TaskWeight;
  judge?: boolean;
  judgeModel?: string;
  judgeSeed?: number | string;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  timeoutSec?: number;
  dryRun?: boolean;
  maxConcurrency?: number;
}

export interface ArenaServiceDeps {
  accounts: AccountRecord[];
  store: HeadraceStore;
  authBroker: AuthBroker;
  adapters?: AdapterRegistry;
  executeCompletion?: ArenaCompletionExecutor;
  pacer: RequestPacer;
  quotaReservations: QuotaReservationBook;
  trajectoryTracker?: QuotaTrajectoryTracker;
  customModels?: CustomModelCatalogConfig;
  getGuardrailsConfig?: () => GuardrailsConfig;
  getCurrentSpend?: (nowMs?: number) => GuardrailCurrentSpend;
  nowMs?: () => number;
  maxPersistedRuns?: number;
  onStateMutated?: () => void;
}

export interface ArenaService {
  readonly arenasPath: string;
  runArena: (
    input: ArenaRunInput,
    options?: {
      signal?: AbortSignal;
      assertAuthorizedLive?: () => void;
    },
  ) => Promise<ArenaRunRecord>;
  listArenas: (limit?: number) => ArenaRunRecord[];
  getArena: (arenaId: string) => ArenaRunRecord | null;
  getActiveCount: () => number;
  close: () => void;
}

interface PersistedArenasState {
  schemaVersion: 1;
  updatedAt: string;
  runs: ArenaRunRecord[];
}

export interface HandleArenaHttpOptions {
  assertPoolAdminAuthorized: (req: IncomingMessage) => void;
  readJsonBody?: (req: IncomingMessage) => Promise<Record<string, unknown>>;
}

export interface HandleArenaMcpContext {
  arenaService?: ArenaService;
  accounts: AccountRecord[];
  store: HeadraceStore;
  authBroker: AuthBroker;
  quotaReservations?: QuotaReservationBook;
  trajectoryTracker?: QuotaTrajectoryTracker;
  customModels?: CustomModelCatalogConfig;
  getGuardrailsConfig?: () => GuardrailsConfig;
  getCurrentSpend?: (nowMs?: number) => GuardrailCurrentSpend;
  nowMs?: number;
  assertAuthorizedLive?: () => void;
}

export const HEADRACE_ARENA_MCP_TOOL: McpToolDefinition = {
  name: "headrace_arena",
  description:
    "Run a live cross-model A/B Arena comparing 2-4 models concurrently on TTFT, latency, tok/s, USD equivalent, and quota impact, with optional blind 3rd-family rubric judging. Pass dryRun: true to simulate contestant selection without calling upstreams.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "Prompt to evaluate side-by-side across competing models (<= 16000 chars).",
      },
      models: {
        type: "array",
        items: { type: "string" },
        minItems: ARENA_MIN_CONTESTANTS,
        maxItems: ARENA_MAX_CONTESTANTS,
        description: "Optional explicit model IDs to compete (2-4).",
      },
      accounts: {
        type: "array",
        items: { type: "string" },
        minItems: ARENA_MIN_CONTESTANTS,
        maxItems: ARENA_MAX_CONTESTANTS,
        description: "Optional explicit account selectors ('accountId' or 'accountId:poolId').",
      },
      count: {
        type: "integer",
        minimum: ARENA_MIN_CONTESTANTS,
        maximum: ARENA_MAX_CONTESTANTS,
        description: "Number of contestants for auto cross-family selection (default 3).",
      },
      taskClass: { type: "string", enum: [...VALID_TASK_CLASSES] },
      preset: { type: "string", enum: [...VALID_PRESETS] },
      weight: { type: "string", enum: [...VALID_WEIGHTS] },
      judge: {
        type: "boolean",
        description:
          "Run blind 3rd-family rubric judge when >=2 contestants succeed (default true).",
      },
      judgeModel: {
        type: "string",
        description: "Optional explicit model ID for the blind rubric judge.",
      },
      trustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
      requireZeroDataRetention: { type: "boolean" },
      timeoutSec: {
        type: "integer",
        minimum: 1,
        maximum: MAX_ARENA_TIMEOUT_SEC,
      },
      dryRun: {
        type: "boolean",
        description: "Simulate contestant selection and plan without executing live upstreams.",
      },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
};

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function cloneQuotaSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot {
  return {
    capturedAt: snapshot.capturedAt,
    source: snapshot.source,
    ...(snapshot.limitReached ? { limitReached: snapshot.limitReached } : {}),
    windows: snapshot.windows.map((w) => ({ ...w })),
  };
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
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

function stripArenaServiceControlChars(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  const withoutAnsi = raw
    .replace(ANSI_7BIT_OSC_REGEX, "")
    .replace(ANSI_8BIT_OSC_REGEX, "")
    .replace(ANSI_7BIT_ST_REGEX, "")
    .replace(ANSI_8BIT_ST_REGEX, "")
    .replace(ANSI_7BIT_CSI_REGEX, "")
    .replace(ANSI_8BIT_CSI_REGEX, "")
    .replace(ANSI_7BIT_ESC_REGEX, "");
  let out = "";
  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    } else if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
      out += withoutAnsi[i];
    }
  }
  return out;
}

function scrubArenaServiceText(raw: string, homeDir?: string): string {
  if (typeof raw !== "string" || !raw) return "";
  const noCtl = stripArenaServiceControlChars(raw)
    .replace(FILE_URI_REGEX, "[redacted-path]")
    .replace(POSIX_HOME_PATH_REGEX, "~")
    .replace(WINDOWS_HOME_PATH_REGEX, "~");
  return redactLocalPathsInTelemetryText(noCtl, homeDir)
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(LONG_HEX_TOKEN_REGEX, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeArenaQueryKeyForError(raw: string): string {
  return scrubArenaServiceText(raw).slice(0, 48) || "(invalid)";
}

function assertSafeArenaQueryParams(url: URL, allowedKeys: ReadonlySet<string>): void {
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery.length > 0) {
    for (const segment of rawQuery.split("&")) {
      if (!segment) {
        if (allowedKeys.size === 0) {
          throw httpError(400, "Query parameters are not allowed on this endpoint.");
        }
        throw httpError(400, "Malformed empty query parameter segment.");
      }
      const eqIdx = segment.indexOf("=");
      const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment;
      const rawVal = eqIdx >= 0 ? segment.slice(eqIdx + 1) : undefined;
      try {
        decodeURIComponent(rawKey.replace(/\+/g, " "));
        if (rawVal !== undefined) {
          decodeURIComponent(rawVal.replace(/\+/g, " "));
        }
      } catch {
        throw httpError(400, "Malformed percent-encoding in query parameter.");
      }
    }
  }

  const seenExact = new Set<string>();
  const seenLower = new Set<string>();
  for (const key of url.searchParams.keys()) {
    const lower = key.trim().toLowerCase();
    const safeKey = sanitizeArenaQueryKeyForError(key);
    if (FORBIDDEN_ARENA_QUERY_KEYS.has(lower)) {
      throw httpError(400, `Forbidden query parameter '${safeKey}'.`);
    }
    if (seenExact.has(key) || url.searchParams.getAll(key).length > 1) {
      throw httpError(400, `Duplicate query parameter '${safeKey}' is not allowed.`);
    }
    if (seenLower.has(lower)) {
      throw httpError(400, `Duplicate query parameter '${safeKey}' (case variant) is not allowed.`);
    }
    seenExact.add(key);
    seenLower.add(lower);
    if (!allowedKeys.has(key)) {
      if (allowedKeys.size === 0) {
        throw httpError(400, `Query parameter '${safeKey}' is not allowed on this endpoint.`);
      }
      throw httpError(
        400,
        `Unknown query parameter '${safeKey}'. Allowed parameters: ${[...allowedKeys].join(", ")}.`,
      );
    }
  }
}

async function readBoundedJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_ARENA_HTTP_BODY_BYTES) {
      throw httpError(413, `Request body exceeded ${MAX_ARENA_HTTP_BODY_BYTES}-byte limit.`);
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

function parseStrictEnum<T extends string>(
  raw: unknown,
  valid: ReadonlySet<T>,
  fieldName: string,
  fallback: T,
): T {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !valid.has(raw as T)) {
    throw httpError(
      400,
      `Invalid field '${fieldName}': expected one of [${[...valid].join(", ")}].`,
    );
  }
  return raw as T;
}

function parseOptionalBool(raw: unknown, fieldName: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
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

function parseOptionalStringArray(
  raw: unknown,
  fieldName: string,
  minLen: number,
  maxLen: number,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw httpError(400, `Field '${fieldName}' must be an array of strings.`);
  }
  if (raw.length < minLen || raw.length > maxLen) {
    throw httpError(
      400,
      `Field '${fieldName}' must contain between ${minLen} and ${maxLen} items.`,
    );
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw httpError(400, `Every entry in '${fieldName}' must be a non-empty string.`);
    }
    out.push(item.trim());
  }
  return out;
}

/**
 * Validates and normalizes untrusted Arena input payloads (used by HTTP, MCP, and service calls).
 */
export function validateArenaRequestPayload(
  raw: Record<string, unknown>,
  options?: { rejectHostPaths?: boolean },
): ArenaRunInput {
  if (options?.rejectHostPaths !== false) {
    for (const key of FORBIDDEN_HOST_PATH_FIELDS) {
      if (Object.hasOwn(raw, key)) {
        throw httpError(400, `Host filesystem path field '${key}' is not accepted.`);
      }
    }
  }

  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (!prompt) {
    throw httpError(400, "Field 'prompt' must be a non-empty string.");
  }
  if (prompt.length > ARENA_MAX_PROMPT_CHARS) {
    throw httpError(
      400,
      `Field 'prompt' exceeds maximum length of ${ARENA_MAX_PROMPT_CHARS} characters.`,
    );
  }

  const rawModels = parseOptionalStringArray(
    raw.models,
    "models",
    ARENA_MIN_CONTESTANTS,
    ARENA_MAX_CONTESTANTS,
  );
  let models: string[] | undefined;
  if (rawModels) {
    models = [];
    for (const m of rawModels) {
      try {
        models.push(assertSafeModelId(m));
      } catch (err) {
        throw httpError(400, err instanceof Error ? err.message : `Invalid model '${m}'.`);
      }
    }
  }

  const rawAccounts = parseOptionalStringArray(
    raw.accounts,
    "accounts",
    ARENA_MIN_CONTESTANTS,
    ARENA_MAX_CONTESTANTS,
  );
  let accounts: string[] | undefined;
  if (rawAccounts) {
    accounts = [];
    for (const a of rawAccounts) {
      try {
        const parsed = parseArenaAccountSpec(a);
        accounts.push(parsed.poolId ? `${parsed.accountId}:${parsed.poolId}` : parsed.accountId);
      } catch (err) {
        throw httpError(400, err instanceof Error ? err.message : `Invalid account '${a}'.`);
      }
    }
  }

  const count = parseOptionalInt(raw.count, "count", ARENA_MIN_CONTESTANTS, ARENA_MAX_CONTESTANTS);
  const taskClass = parseStrictEnum(
    raw.taskClass,
    VALID_TASK_CLASSES,
    "taskClass",
    "backend_implementation",
  );
  const preset = parseStrictEnum(raw.preset, VALID_PRESETS, "preset", "balanced");
  const weight = parseStrictEnum(raw.weight, VALID_WEIGHTS, "weight", "medium");
  const trustTier = parseStrictEnum(raw.trustTier, VALID_TRUST_TIERS, "trustTier", "private");
  const requireZeroDataRetention = parseOptionalBool(
    raw.requireZeroDataRetention,
    "requireZeroDataRetention",
    false,
  );
  const judge = parseOptionalBool(raw.judge, "judge", true);
  const dryRun = parseOptionalBool(raw.dryRun, "dryRun", false);
  const timeoutSec =
    parseOptionalInt(raw.timeoutSec, "timeoutSec", 1, MAX_ARENA_TIMEOUT_SEC) ??
    DEFAULT_ARENA_TIMEOUT_SEC;

  let judgeModel: string | undefined;
  if (raw.judgeModel !== undefined) {
    if (typeof raw.judgeModel !== "string" || !raw.judgeModel.trim()) {
      throw httpError(400, "Field 'judgeModel' must be a non-empty string.");
    }
    try {
      judgeModel = assertSafeModelId(raw.judgeModel.trim());
    } catch (err) {
      throw httpError(400, err instanceof Error ? err.message : "Invalid 'judgeModel'.");
    }
  }

  let judgeSeed: number | string | undefined;
  if (raw.judgeSeed !== undefined) {
    if (
      typeof raw.judgeSeed === "string" ||
      (typeof raw.judgeSeed === "number" && Number.isFinite(raw.judgeSeed))
    ) {
      judgeSeed = raw.judgeSeed;
    } else {
      throw httpError(400, "Field 'judgeSeed' must be a string or finite number.");
    }
  }

  return {
    prompt,
    ...(models ? { models } : {}),
    ...(accounts ? { accounts } : {}),
    ...(count !== undefined ? { count } : {}),
    taskClass,
    preset,
    weight,
    judge,
    ...(judgeModel ? { judgeModel } : {}),
    ...(judgeSeed !== undefined ? { judgeSeed } : {}),
    trustTier,
    requireZeroDataRetention,
    timeoutSec,
    dryRun,
  };
}

function readPersistedArenas(arenasPath: string, homeDir: string): ArenaRunRecord[] {
  assertNotSymlink(homeDir);
  assertNotSymlink(path.dirname(arenasPath));
  let raw: PersistedArenasState | null;
  try {
    raw = readJsonIfExists<PersistedArenasState | null>(arenasPath, null);
  } catch (err) {
    if (err instanceof SyntaxError) return [];
    throw err;
  }
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    raw.schemaVersion !== 1 ||
    !Array.isArray(raw.runs)
  ) {
    return [];
  }
  return raw.runs.filter((r): r is ArenaRunRecord =>
    Boolean(r && typeof r === "object" && r.schemaVersion === 1 && typeof r.arenaId === "string"),
  );
}

function writePersistedArenas(
  store: HeadraceStore,
  arenasPath: string,
  runs: ArenaRunRecord[],
  nowMs: number,
  maxPersistedRuns: number,
): void {
  store.initDirs();
  assertNotSymlink(store.homeDir);
  assertNotSymlink(path.dirname(arenasPath));

  const bounded = runs.slice(0, maxPersistedRuns);
  while (bounded.length > 1) {
    const candidate: PersistedArenasState = {
      schemaVersion: 1,
      updatedAt: new Date(nowMs).toISOString(),
      runs: bounded,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= MAX_PERSISTED_ARENAS_FILE_BYTES) {
      writeJsonAtomic(arenasPath, candidate);
      return;
    }
    bounded.pop();
  }
  const state: PersistedArenasState = {
    schemaVersion: 1,
    updatedAt: new Date(nowMs).toISOString(),
    runs: bounded,
  };
  writeJsonAtomic(arenasPath, state);
}

async function runBoundedConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const safeLimit = Math.max(1, Math.min(limit, items.length || 1));
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIdx = 0;

  const runner = async (): Promise<void> => {
    while (true) {
      const current = nextIdx;
      nextIdx += 1;
      if (current >= items.length) return;
      const item = items[current] as T;
      try {
        const value = await worker(item, current);
        results[current] = { status: "fulfilled", value };
      } catch (reason) {
        results[current] = { status: "rejected", reason };
      }
    }
  };

  await Promise.all(Array.from({ length: safeLimit }, () => runner()));
  return results;
}

/**
 * Creates the gateway Cross-Model Live A/B Arena service with bounded concurrent execution,
 * pool-scoped quota reservations, request pacing, blind 3rd-family rubric judging, spillover
 * ledger accounting, and atomic persistence under `$HEADRACE_HOME/state/arenas.json`.
 */
export function createArenaService(deps: ArenaServiceDeps): ArenaService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const arenasPath = path.join(deps.store.homeDir, "state", "arenas.json");
  const maxPersistedRuns = Math.max(
    1,
    Math.min(deps.maxPersistedRuns ?? MAX_PERSISTED_ARENAS, 200),
  );
  let activeArenas = 0;
  let closed = false;
  const activeControllers = new Set<AbortController>();
  let persistChain: Promise<void> = Promise.resolve();

  const resolveExecutor = (): ArenaCompletionExecutor => {
    if (deps.executeCompletion) {
      return deps.executeCompletion;
    }
    if (deps.adapters) {
      const adapters = deps.adapters;
      return async ({ account, request, callbacks, signal }) => {
        const adapter = adapters.resolve(account);
        const streamingNative = typeof adapter.completeStream === "function";
        const result = await adapters.completeStream(account, request, callbacks, signal);
        return { ...result, streamingNative };
      };
    }
    throw httpError(
      503,
      "No completion executor or adapter registry configured for live arena runs.",
    );
  };

  const persistRun = async (safeRecord: ArenaRunRecord, completedMs: number): Promise<void> => {
    const task = persistChain.then(() => {
      if (closed) return;
      const existing = readPersistedArenas(arenasPath, deps.store.homeDir);
      const deduped = existing.filter((r) => r.arenaId !== safeRecord.arenaId);
      const next = [safeRecord, ...deduped].slice(0, maxPersistedRuns);
      writePersistedArenas(deps.store, arenasPath, next, completedMs, maxPersistedRuns);
    });
    persistChain = task.catch(() => {});
    await task;
  };

  const executeSingleInvocation = async (params: {
    executor: ArenaCompletionExecutor;
    account: AccountRecord;
    modelId: string;
    poolId?: string;
    weight: TaskWeight;
    taskClass: TaskClass;
    request: CompletionRequest;
    timeoutMs: number;
    parentSignal?: AbortSignal;
    reservation: QuotaReservationHandle;
  }): Promise<{
    status: "completed" | "failed" | "timed_out";
    output?: string;
    outputTruncated?: boolean;
    error?: string;
    startedAt: string;
    completedAt: string;
    durationMs: number;
    ttftMs: number | null;
    queueWaitMs: number;
    streamingNative: boolean;
    usage: { promptTokens: number; completionTokens: number; totalTokens: number };
    beforeQuota: QuotaSnapshot;
    afterQuota: QuotaSnapshot;
  }> => {
    const { account, modelId, weight, taskClass, request, timeoutMs, parentSignal, reservation } =
      params;
    const beforeQuota = cloneQuotaSnapshot(account.quota);
    const controller = new AbortController();
    activeControllers.add(controller);
    let timedOut = false;

    const onParentAbort = () => controller.abort();
    if (closed || parentSignal?.aborted) {
      controller.abort();
    } else if (parentSignal) {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const startedMs = nowFn();
    const startedAt = new Date(startedMs).toISOString();
    let queueWaitMs = 0;
    let ttftMs: number | null = null;
    let streamedText = "";
    let streamedBytes = 0;
    let outputTruncated = false;
    let streamingNative = false;

    try {
      if (closed || controller.signal.aborted) {
        controller.abort();
        throw new Error(
          timedOut
            ? `Contestant timed out after ${Math.round(timeoutMs / 1000)}s.`
            : "Arena run aborted.",
        );
      }

      const queueStartPerf = performance.now();
      const waited = await deps.pacer.waitForSlot(account, controller.signal);
      queueWaitMs = Math.max(waited, Math.round(performance.now() - queueStartPerf));

      if (closed || controller.signal.aborted) {
        controller.abort();
        throw new Error(
          timedOut
            ? `Contestant timed out after ${Math.round(timeoutMs / 1000)}s.`
            : "Arena run aborted.",
        );
      }

      const execWallStart = nowFn();
      const execPerfStart = performance.now();

      const measureElapsed = (): number => {
        const wallDelta = nowFn() - execWallStart;
        const perfDelta = performance.now() - execPerfStart;
        return Math.max(0, Math.round(wallDelta > 0 ? wallDelta : perfDelta));
      };

      const callbacks: CompletionStreamCallbacks = {
        onDelta: (delta: string) => {
          if (!delta) return;
          if (ttftMs === null) {
            ttftMs = measureElapsed();
          }
          if (streamedBytes < ARENA_MAX_OUTPUT_BYTES) {
            const deltaBytes = Buffer.byteLength(delta, "utf8");
            if (streamedBytes + deltaBytes <= ARENA_MAX_OUTPUT_BYTES) {
              streamedText += delta;
              streamedBytes += deltaBytes;
            } else {
              const remaining = ARENA_MAX_OUTPUT_BYTES - streamedBytes;
              const clipped = truncateUtf8Bytes(delta, remaining);
              streamedText += clipped.text;
              streamedBytes = ARENA_MAX_OUTPUT_BYTES;
              outputTruncated = true;
            }
          } else {
            outputTruncated = true;
          }
        },
      };

      const execPromise = params.executor({
        account,
        request,
        callbacks,
        signal: controller.signal,
      });
      const res = await new Promise<AdapterExecutionResult & { streamingNative?: boolean }>(
        (resolve, reject) => {
          const onAbort = () => {
            reject(
              new Error(
                timedOut
                  ? `Contestant timed out after ${Math.round(timeoutMs / 1000)}s.`
                  : "Arena run aborted.",
              ),
            );
          };
          if (controller.signal.aborted) {
            execPromise.catch(() => {});
            onAbort();
            return;
          }
          controller.signal.addEventListener("abort", onAbort, { once: true });
          execPromise.then(
            (val) => {
              controller.signal.removeEventListener("abort", onAbort);
              resolve(val);
            },
            (err) => {
              controller.signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        },
      );
      execPromise.catch(() => {});
      streamingNative = res.streamingNative ?? ttftMs !== null;

      const doneMs = nowFn();
      const durationMs = measureElapsed();
      const completedAt = new Date(doneMs).toISOString();

      if (res.ok) {
        const rawOut = res.response.content || streamedText;
        const bounded = truncateUtf8Bytes(rawOut, ARENA_MAX_OUTPUT_BYTES);
        if (bounded.truncated) outputTruncated = true;
        if (ttftMs === null && bounded.text.length > 0) {
          ttftMs = durationMs;
        }
        const promptTokens = Math.max(0, Math.floor(res.response.usage.promptTokens || 0));
        const completionTokens = Math.max(0, Math.floor(res.response.usage.completionTokens || 0));
        const totalTokens = Math.max(
          promptTokens + completionTokens,
          Math.floor(res.response.usage.totalTokens || 0),
        );

        if (deps.accounts.includes(account)) {
          deps.authBroker.recordSuccess(account, doneMs);
          if (res.response.updatedQuota) {
            account.quota = mergeQuotaSnapshot(account.quota, res.response.updatedQuota);
            deps.trajectoryTracker?.recordSnapshot(account.id, res.response.updatedQuota, doneMs);
          }
          deps.store.appendLedgerEntry(
            buildSpilloverLedgerEntry({
              account,
              modelId,
              taskClass,
              promptTokens,
              completionTokens,
              nowMs: doneMs,
            }),
          );
          deps.onStateMutated?.();
        }

        return {
          status: "completed",
          output: bounded.text,
          ...(outputTruncated ? { outputTruncated: true } : {}),
          startedAt,
          completedAt,
          durationMs,
          ttftMs,
          queueWaitMs,
          streamingNative,
          usage: { promptTokens, completionTokens, totalTokens },
          beforeQuota,
          afterQuota: cloneQuotaSnapshot(account.quota),
        };
      }

      // Adapter reported failure
      const isTimeoutOrAbort = timedOut || controller.signal.aborted || res.error.aborted === true;
      if (!isTimeoutOrAbort && deps.accounts.includes(account)) {
        recordFailoverWithDualPoolAwareness({
          authBroker: deps.authBroker,
          account,
          error: { ...res.error, modelId: res.error.modelId ?? modelId },
          modelId,
          weight,
          nowMs: doneMs,
          quotaReservations: deps.quotaReservations,
          trajectoryTracker: deps.trajectoryTracker,
        });
        deps.onStateMutated?.();
      }

      return {
        status: timedOut ? "timed_out" : "failed",
        error: timedOut
          ? `Contestant timed out after ${Math.round(timeoutMs / 1000)}s.`
          : scrubArenaServiceText(
              res.error.message || "Upstream completion failed.",
              deps.store.homeDir,
            ),
        startedAt,
        completedAt,
        durationMs,
        ttftMs,
        queueWaitMs,
        streamingNative,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        beforeQuota,
        afterQuota: cloneQuotaSnapshot(account.quota),
      };
    } catch (err) {
      const doneMs = nowFn();
      const durationMs = Math.max(0, Math.round(doneMs - startedMs));
      const completedAt = new Date(doneMs).toISOString();
      const rawMsg = err instanceof Error ? err.message : String(err);
      const isTimedOut = timedOut;
      const isAborted = controller.signal.aborted;

      if (!isTimedOut && !isAborted && deps.accounts.includes(account)) {
        recordFailoverWithDualPoolAwareness({
          authBroker: deps.authBroker,
          account,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId,
            message: rawMsg,
          },
          modelId,
          weight,
          nowMs: doneMs,
          quotaReservations: deps.quotaReservations,
          trajectoryTracker: deps.trajectoryTracker,
        });
        deps.onStateMutated?.();
      }

      return {
        status: isTimedOut ? "timed_out" : "failed",
        error: isTimedOut
          ? `Contestant timed out after ${Math.round(timeoutMs / 1000)}s.`
          : isAborted
            ? "Arena run aborted."
            : scrubArenaServiceText(rawMsg, deps.store.homeDir),
        startedAt,
        completedAt,
        durationMs,
        ttftMs,
        queueWaitMs,
        streamingNative,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        beforeQuota,
        afterQuota: cloneQuotaSnapshot(account.quota),
      };
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
      activeControllers.delete(controller);
      deps.quotaReservations.release(reservation.id);
      account.activeTasks = Math.max(0, account.activeTasks - 1);
    }
  };

  const runArena: ArenaService["runArena"] = async (rawInput, options) => {
    if (closed) {
      throw httpError(503, "Arena service is shutting down.");
    }
    if (options?.signal?.aborted) {
      throw httpError(499, "Arena run aborted.");
    }
    const input = validateArenaRequestPayload(rawInput as unknown as Record<string, unknown>, {
      rejectHostPaths: false,
    });
    const dryRun = input.dryRun === true;
    const taskClass = input.taskClass ?? "backend_implementation";
    const preset = input.preset ?? "balanced";
    const weight = input.weight ?? "medium";
    const trustTier = input.trustTier ?? "private";
    const requireZeroDataRetention =
      input.requireZeroDataRetention === true || trustTier === "regulated";
    const judgeEnabled = input.judge !== false;
    const timeoutSec = input.timeoutSec ?? DEFAULT_ARENA_TIMEOUT_SEC;
    const timeoutMs = timeoutSec * 1000;

    if (!dryRun) {
      options?.assertAuthorizedLive?.();
    }

    const runStartMs = nowFn();
    const runStartPerf = performance.now();
    const arenaId = assertSafeArenaId(`arena_${randomUUID().slice(0, 12)}`);
    const promptHash = createHash("sha256").update(input.prompt).digest("hex").slice(0, 16);

    deps.authBroker.reconcileClock(deps.accounts, runStartMs);
    const customModels = deps.customModels ?? deps.store.loadCustomModels();
    const trajectories = deps.trajectoryTracker?.forecastPool(deps.accounts, runStartMs);
    const resolveArenaGuardrails = (atMs: number) => {
      const guardrails = deps.getGuardrailsConfig
        ? deps.getGuardrailsConfig()
        : loadGuardrailsConfig(deps.store);
      const currentSpend = guardrails.enabled
        ? deps.getCurrentSpend
          ? deps.getCurrentSpend(atMs)
          : computeCurrentSpendFromStore(deps.store, atMs)
        : undefined;
      return {
        guardrails,
        trafficClass: "arena" as const,
        ...(currentSpend ? { currentSpend } : {}),
      };
    };
    const evaluateGuardrailsSnapshot = (
      resolved: ReturnType<typeof resolveArenaGuardrails>,
      atMs: number,
    ): GuardrailEvaluationResult | undefined => {
      if (!resolved.guardrails.enabled) return undefined;
      return evaluateGuardrails({
        accounts: deps.accounts,
        config: resolved.guardrails,
        trafficClass: "arena",
        currentSpend: resolved.currentSpend,
        nowMs: atMs,
        quotaReservations: deps.quotaReservations,
      });
    };

    const initialGuardrails = resolveArenaGuardrails(runStartMs);
    let guardrailsSnapshot = evaluateGuardrailsSnapshot(initialGuardrails, runStartMs);

    const routerOptions = {
      nowMs: runStartMs,
      observations: deps.store.loadObservations(),
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      trajectories,
      providerHealthMultipliers: deps.authBroker.getProviderHealthMultipliers(runStartMs),
      quotaReservations: deps.quotaReservations,
      ...initialGuardrails,
    };

    const selection = selectArenaContestants(deps.accounts, {
      promptSummary: input.prompt.slice(0, 300),
      models: input.models,
      accounts: input.accounts,
      count:
        input.count ?? (input.models || input.accounts ? undefined : ARENA_DEFAULT_CONTESTANTS),
      taskClass,
      preset,
      weight,
      trustTier,
      requireZeroDataRetention,
      routerOptions,
      nowMs: runStartMs,
    });

    if (selection.contestants.length < ARENA_MIN_CONTESTANTS) {
      const advNote = selection.advisories.length > 0 ? ` ${selection.advisories.join(" ")}` : "";
      throw httpError(
        400,
        `Arena requires at least ${ARENA_MIN_CONTESTANTS} eligible contestants (found ${selection.contestants.length}).${advNote}`,
      );
    }

    const accountById = new Map(deps.accounts.map((a) => [a.id, a]));
    const advisories = [...selection.advisories];

    // Dry-run path: zero upstream execution, zero state mutation, zero persistence
    if (dryRun) {
      const dryContestants: ArenaContestantResult[] = selection.contestants.map((plan) => {
        const acc = accountById.get(plan.accountId);
        const zeroUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        const quotaImpact = acc
          ? computeArenaQuotaImpact(acc, plan.modelId, acc.quota, acc.quota, zeroUsage, runStartMs)
          : {
              ...(plan.poolId ? { poolId: plan.poolId } : {}),
              beforeRemainingPercent: null,
              afterRemainingPercent: null,
              deltaPercent: null,
              spilloverUrgency: plan.spilloverUrgency,
              paceRatio: 0,
              rescuedSpillover: false,
              billingKind: plan.billingKind,
            };
        return {
          slotIndex: plan.slotIndex,
          accountId: plan.accountId,
          accountLabel: plan.accountLabel,
          provider: plan.provider,
          family: plan.family,
          modelId: plan.modelId,
          ...(plan.poolId ? { poolId: plan.poolId } : {}),
          billingKind: plan.billingKind,
          status: "dry_run",
          startedAt: new Date(runStartMs).toISOString(),
          completedAt: new Date(runStartMs).toISOString(),
          durationMs: 0,
          ttftMs: null,
          queueWaitMs: 0,
          streamingNative: false,
          tokensPerSec: null,
          usage: zeroUsage,
          estimatedApiEquivalentUsd: 0,
          estimatedAvoidedPaygUsd: 0,
          quotaImpact,
        };
      });

      let dryJudge: ArenaJudgeResult | undefined;
      if (judgeEnabled) {
        const plannedJudge = selectArenaJudge(deps.accounts, selection.contestants, {
          judgeModel: input.judgeModel,
          trustTier,
          requireZeroDataRetention,
          routerOptions,
          nowMs: runStartMs,
        });
        dryJudge = plannedJudge
          ? {
              status: "skipped",
              judgeAccountId: plannedJudge.account.id,
              judgeAccountLabel: plannedJudge.account.label,
              judgeProvider: plannedJudge.account.provider,
              judgeFamily: plannedJudge.candidate.family,
              judgeModelId: plannedJudge.candidate.modelId,
              ...(plannedJudge.candidate.poolId
                ? { judgePoolId: plannedJudge.candidate.poolId }
                : {}),
              judgeCrossFamily: plannedJudge.judgeCrossFamily,
              blindOrder: [],
              scores: [],
              verdictSummary: "Dry run — blind judge not executed.",
            }
          : {
              status: "skipped",
              judgeCrossFamily: false,
              blindOrder: [],
              scores: [],
              verdictSummary: "Dry run — no eligible blind judge available.",
            };
      }

      const record: ArenaRunRecord = {
        schemaVersion: 1,
        arenaId,
        createdAt: new Date(runStartMs).toISOString(),
        completedAt: new Date(runStartMs).toISOString(),
        status: "dry_run",
        dryRun: true,
        prompt: input.prompt,
        promptHash,
        taskClass,
        preset,
        weight,
        trustTier,
        requireZeroDataRetention,
        plan: selection.contestants,
        contestants: dryContestants,
        ...(dryJudge ? { judge: dryJudge } : {}),
        ...(guardrailsSnapshot ? { guardrails: guardrailsSnapshot } : {}),
        winners: {},
        advisories,
        totalDurationMs: 0,
        totalEstimatedApiEquivalentUsd: 0,
        totalEstimatedAvoidedPaygUsd: 0,
      };
      return projectSafeArenaRecord(record, deps.store.homeDir);
    }

    // Live execution gate
    if (activeArenas >= MAX_ACTIVE_ARENAS) {
      throw httpError(
        429,
        `Maximum concurrent arena runs (${MAX_ACTIVE_ARENAS}) reached; wait for an active run to finish.`,
      );
    }
    const executor = resolveExecutor();
    activeArenas += 1;

    try {
      // Reserve all contestant slots synchronously before kicking off concurrent execution.
      const preparedSlots: Array<{
        plan: ArenaContestantPlan;
        account: AccountRecord;
        reservation: QuotaReservationHandle;
      }> = [];
      try {
        for (const plan of selection.contestants) {
          const account = accountById.get(plan.accountId);
          if (!account) {
            throw httpError(400, `Selected account '${plan.accountId}' disappeared from pool.`);
          }
          account.activeTasks += 1;
          const reservation = deps.quotaReservations.reserveForTaskWeight(
            account.id,
            weight,
            timeoutMs + 5_000,
            runStartMs,
            plan.poolId,
          );
          preparedSlots.push({ plan, account, reservation });
        }
      } catch (prepErr) {
        for (const slot of preparedSlots) {
          deps.quotaReservations.release(slot.reservation.id);
          slot.account.activeTasks = Math.max(0, slot.account.activeTasks - 1);
        }
        throw prepErr;
      }

      const concurrencyLimit = Math.max(
        1,
        Math.min(rawInput.maxConcurrency ?? ARENA_MAX_CONTESTANTS, ARENA_MAX_CONTESTANTS),
      );

      const settled = await runBoundedConcurrency(preparedSlots, concurrencyLimit, async (slot) => {
        const execRes = await executeSingleInvocation({
          executor,
          account: slot.account,
          modelId: slot.plan.modelId,
          poolId: slot.plan.poolId,
          weight,
          taskClass,
          request: {
            model: slot.plan.modelId,
            messages: [{ role: "user", content: input.prompt }],
          },
          timeoutMs,
          parentSignal: options?.signal,
          reservation: slot.reservation,
        });

        const cost = computeArenaCostEstimate(
          slot.account,
          slot.plan.modelId,
          execRes.usage,
          customModels.models,
        );
        const quotaImpact = computeArenaQuotaImpact(
          slot.account,
          slot.plan.modelId,
          execRes.beforeQuota,
          execRes.afterQuota,
          execRes.usage,
          nowFn(),
        );
        const tokensPerSec =
          execRes.status === "completed" &&
          execRes.durationMs > 0 &&
          execRes.usage.completionTokens > 0
            ? round4(execRes.usage.completionTokens / (execRes.durationMs / 1000))
            : null;

        const contestantResult: ArenaContestantResult = {
          slotIndex: slot.plan.slotIndex,
          accountId: slot.plan.accountId,
          accountLabel: slot.plan.accountLabel,
          provider: slot.plan.provider,
          family: slot.plan.family,
          modelId: slot.plan.modelId,
          ...(slot.plan.poolId ? { poolId: slot.plan.poolId } : {}),
          billingKind: slot.plan.billingKind,
          status: execRes.status,
          ...(execRes.output !== undefined ? { output: execRes.output } : {}),
          ...(execRes.outputTruncated ? { outputTruncated: true } : {}),
          ...(execRes.error !== undefined ? { error: execRes.error } : {}),
          startedAt: execRes.startedAt,
          completedAt: execRes.completedAt,
          durationMs: execRes.durationMs,
          ttftMs: execRes.ttftMs,
          queueWaitMs: execRes.queueWaitMs,
          streamingNative: execRes.streamingNative,
          tokensPerSec,
          usage: execRes.usage,
          estimatedApiEquivalentUsd: cost.estimatedApiEquivalentUsd,
          estimatedAvoidedPaygUsd: cost.estimatedAvoidedPaygUsd,
          quotaImpact,
        };
        return contestantResult;
      });

      const contestants: ArenaContestantResult[] = settled.map((item, idx) => {
        if (item.status === "fulfilled") return item.value;
        const plan = selection.contestants[idx] as ArenaContestantPlan;
        const errMsg =
          item.reason instanceof Error ? item.reason.message : String(item.reason ?? "Failed");
        const nowIso = new Date(nowFn()).toISOString();
        return {
          slotIndex: plan.slotIndex,
          accountId: plan.accountId,
          accountLabel: plan.accountLabel,
          provider: plan.provider,
          family: plan.family,
          modelId: plan.modelId,
          ...(plan.poolId ? { poolId: plan.poolId } : {}),
          billingKind: plan.billingKind,
          status: "failed",
          error: scrubArenaServiceText(errMsg, deps.store.homeDir),
          startedAt: nowIso,
          completedAt: nowIso,
          durationMs: 0,
          ttftMs: null,
          queueWaitMs: 0,
          streamingNative: false,
          tokensPerSec: null,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          estimatedApiEquivalentUsd: 0,
          estimatedAvoidedPaygUsd: 0,
          quotaImpact: {
            ...(plan.poolId ? { poolId: plan.poolId } : {}),
            beforeRemainingPercent: null,
            afterRemainingPercent: null,
            deltaPercent: null,
            spilloverUrgency: plan.spilloverUrgency,
            paceRatio: 0,
            rescuedSpillover: false,
            billingKind: plan.billingKind,
          },
        };
      });

      const completedContestants = contestants.filter((c) => c.status === "completed");

      // Optional blind 3rd-family rubric judge when >= 2 contestants succeeded
      let judgeResult: ArenaJudgeResult | undefined;
      let refreshedPostContestants = false;
      if (judgeEnabled) {
        if (closed || options?.signal?.aborted) {
          judgeResult = {
            status: "skipped",
            judgeCrossFamily: false,
            blindOrder: [],
            scores: [],
            verdictSummary: closed
              ? "Blind judge skipped: Arena service is shutting down."
              : "Blind judge skipped: Arena run aborted.",
          };
        } else if (completedContestants.length < ARENA_MIN_CONTESTANTS) {
          judgeResult = {
            status: "skipped",
            judgeCrossFamily: false,
            blindOrder: [],
            scores: [],
            verdictSummary: `Blind judge skipped: only ${completedContestants.length} contestant(s) completed.`,
          };
        } else {
          const judgeNowMs = nowFn();
          deps.authBroker.reconcileClock(deps.accounts, judgeNowMs);
          const judgeTrajectories = deps.trajectoryTracker?.forecastPool(deps.accounts, judgeNowMs);
          // Re-compute fresh spend after live contestants ran so contestant spend crossing a hard cap immediately gates the blind judge.
          const judgeGuardrails = resolveArenaGuardrails(judgeNowMs);
          guardrailsSnapshot = evaluateGuardrailsSnapshot(judgeGuardrails, judgeNowMs);
          refreshedPostContestants = true;
          const selectedJudge = selectArenaJudge(deps.accounts, completedContestants, {
            judgeModel: input.judgeModel,
            trustTier,
            requireZeroDataRetention,
            routerOptions: {
              ...routerOptions,
              nowMs: judgeNowMs,
              trajectories: judgeTrajectories,
              providerHealthMultipliers: deps.authBroker.getProviderHealthMultipliers(judgeNowMs),
              ...judgeGuardrails,
            },
            nowMs: judgeNowMs,
          });

          if (!selectedJudge) {
            const budgetBlockedPolicy =
              guardrailsSnapshot?.hardBudgetExceeded === true &&
              (guardrailsSnapshot.policy === "block_non_free" ||
                guardrailsSnapshot.policy === "downgrade_local")
                ? guardrailsSnapshot.policy
                : null;
            advisories.push(
              budgetBlockedPolicy
                ? `Blind judge skipped: hard spend guardrail cap (${budgetBlockedPolicy}) reached during arena execution.`
                : "No eligible judge account available; skipped blind rubric evaluation.",
            );
            judgeResult = {
              status: "skipped",
              judgeCrossFamily: false,
              blindOrder: [],
              scores: [],
              verdictSummary: budgetBlockedPolicy
                ? `Blind judge skipped: hard spend guardrail cap (${budgetBlockedPolicy}) reached.`
                : "No eligible judge account available.",
            };
          } else {
            const builtPrompt = buildArenaJudgePrompt(
              input.prompt,
              completedContestants,
              input.judgeSeed,
            );
            const judgeAccount = selectedJudge.account;
            judgeAccount.activeTasks += 1;
            const judgeReservation = deps.quotaReservations.reserveForTaskWeight(
              judgeAccount.id,
              "light",
              timeoutMs + 5_000,
              judgeNowMs,
              selectedJudge.candidate.poolId,
            );

            const judgeExec = await executeSingleInvocation({
              executor,
              account: judgeAccount,
              modelId: selectedJudge.candidate.modelId,
              poolId: selectedJudge.candidate.poolId,
              weight: "light",
              taskClass: "adversarial_code_review",
              request: {
                model: selectedJudge.candidate.modelId,
                messages: [
                  { role: "system", content: builtPrompt.systemPrompt },
                  { role: "user", content: builtPrompt.userPrompt },
                ],
                temperature: 0.1,
              },
              timeoutMs,
              parentSignal: options?.signal,
              reservation: judgeReservation,
            });

            if (judgeExec.status === "completed") {
              const parsed = parseArenaJudgeResponse(judgeExec.output ?? "", builtPrompt.blindMap);
              judgeResult = {
                status: parsed.ok ? "completed" : "parse_fallback",
                judgeAccountId: judgeAccount.id,
                judgeAccountLabel: judgeAccount.label,
                judgeProvider: judgeAccount.provider,
                judgeFamily: selectedJudge.candidate.family,
                judgeModelId: selectedJudge.candidate.modelId,
                ...(selectedJudge.candidate.poolId
                  ? { judgePoolId: selectedJudge.candidate.poolId }
                  : {}),
                judgeCrossFamily: selectedJudge.judgeCrossFamily,
                blindOrder: builtPrompt.blindOrder,
                scores: parsed.scores,
                ...(parsed.winnerLabel ? { winnerLabel: parsed.winnerLabel } : {}),
                ...(parsed.winnerContestantIndex !== undefined
                  ? { winnerContestantIndex: parsed.winnerContestantIndex }
                  : {}),
                ...(parsed.winnerAccountId ? { winnerAccountId: parsed.winnerAccountId } : {}),
                ...(parsed.winnerModelId ? { winnerModelId: parsed.winnerModelId } : {}),
                verdictSummary: parsed.verdictSummary,
                durationMs: judgeExec.durationMs,
                ...(parsed.error ? { error: parsed.error } : {}),
              };
            } else {
              judgeResult = {
                status: "failed",
                judgeAccountId: judgeAccount.id,
                judgeAccountLabel: judgeAccount.label,
                judgeProvider: judgeAccount.provider,
                judgeFamily: selectedJudge.candidate.family,
                judgeModelId: selectedJudge.candidate.modelId,
                ...(selectedJudge.candidate.poolId
                  ? { judgePoolId: selectedJudge.candidate.poolId }
                  : {}),
                judgeCrossFamily: selectedJudge.judgeCrossFamily,
                blindOrder: builtPrompt.blindOrder,
                scores: [],
                verdictSummary: "Blind judge execution failed; contestant outputs preserved.",
                durationMs: judgeExec.durationMs,
                error: judgeExec.error ?? "Judge call failed.",
              };
            }
          }
        }
      }

      const winners = summarizeArenaWinners(contestants, judgeResult);
      const completedMs = nowFn();
      if (!refreshedPostContestants && completedContestants.length > 0) {
        const postGuardrails = resolveArenaGuardrails(completedMs);
        guardrailsSnapshot = evaluateGuardrailsSnapshot(postGuardrails, completedMs);
      }
      const wallDelta = completedMs - runStartMs;
      const perfDelta = performance.now() - runStartPerf;
      const totalDurationMs = Math.max(0, Math.round(wallDelta > 0 ? wallDelta : perfDelta));

      const status: ArenaRunRecord["status"] =
        completedContestants.length === contestants.length
          ? "completed"
          : completedContestants.length > 0
            ? "partial"
            : "failed";

      const totalEstimatedApiEquivalentUsd = round4(
        contestants.reduce((sum, c) => sum + c.estimatedApiEquivalentUsd, 0),
      );
      const totalEstimatedAvoidedPaygUsd = round4(
        contestants.reduce((sum, c) => sum + c.estimatedAvoidedPaygUsd, 0),
      );

      const rawRecord: ArenaRunRecord = {
        schemaVersion: 1,
        arenaId,
        createdAt: new Date(runStartMs).toISOString(),
        completedAt: new Date(completedMs).toISOString(),
        status,
        dryRun: false,
        prompt: input.prompt,
        promptHash,
        taskClass,
        preset,
        weight,
        trustTier,
        requireZeroDataRetention,
        plan: selection.contestants,
        contestants,
        ...(judgeResult ? { judge: judgeResult } : {}),
        ...(guardrailsSnapshot ? { guardrails: guardrailsSnapshot } : {}),
        winners,
        advisories,
        totalDurationMs,
        totalEstimatedApiEquivalentUsd,
        totalEstimatedAvoidedPaygUsd,
      };

      const safeRecord = projectSafeArenaRecord(rawRecord, deps.store.homeDir);
      if (!closed && !options?.signal?.aborted) {
        await persistRun(safeRecord, completedMs);
      }
      return safeRecord;
    } finally {
      activeArenas = Math.max(0, activeArenas - 1);
    }
  };

  const listArenas = (limit = 20): ArenaRunRecord[] => {
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), MAX_PERSISTED_ARENAS));
    const runs = readPersistedArenas(arenasPath, deps.store.homeDir);
    return runs.slice(0, safeLimit).map((r) => projectSafeArenaRecord(r, deps.store.homeDir));
  };

  const getArena = (arenaId: string): ArenaRunRecord | null => {
    const safeId = assertSafeArenaId(arenaId);
    const runs = readPersistedArenas(arenasPath, deps.store.homeDir);
    const found = runs.find((r) => r.arenaId === safeId);
    return found ? projectSafeArenaRecord(found, deps.store.homeDir) : null;
  };

  const close = (): void => {
    closed = true;
    for (const ctrl of activeControllers) {
      try {
        ctrl.abort();
      } catch {
        // Ignore abort cleanup error.
      }
    }
    activeControllers.clear();
  };

  return {
    arenasPath,
    runArena,
    listArenas,
    getArena,
    getActiveCount: () => activeArenas,
    close,
  };
}

/**
 * HTTP route handler for `/api/arena` and `/api/arena/:id`.
 * Returns `true` when the request path was handled, `false` otherwise.
 */
export async function handleArenaHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  service: ArenaService,
  options: HandleArenaHttpOptions,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  const isRoot = pathname === "/api/arena";
  const idMatch = /^\/api\/arena\/([^/]+)$/.exec(pathname);
  if (!isRoot && !idMatch) {
    return false;
  }

  try {
    if (isRoot && method === "GET") {
      assertSafeArenaQueryParams(url, ALLOWED_ARENA_LIST_QUERY_KEYS);
      const rawLimit = url.searchParams.get("limit");
      let limit = 20;
      if (rawLimit !== null) {
        if (!/^\d+$/.test(rawLimit)) {
          throw httpError(400, "Query parameter 'limit' must be an integer between 1 and 50.");
        }
        const parsed = Number.parseInt(rawLimit, 10);
        if (parsed < 1 || parsed > MAX_PERSISTED_ARENAS) {
          throw httpError(400, "Query parameter 'limit' must be an integer between 1 and 50.");
        }
        limit = parsed;
      }
      const runs = service.listArenas(limit);
      sendJson(res, 200, {
        activeCount: service.getActiveCount(),
        maxActive: MAX_ACTIVE_ARENAS,
        runs,
      });
      return true;
    }

    if (isRoot && method === "POST") {
      assertSafeArenaQueryParams(url, EMPTY_ARENA_QUERY_KEYS);
      const readBody = options.readJsonBody ?? readBoundedJsonBody;
      const body = await readBody(req);
      const input = validateArenaRequestPayload(body, { rejectHostPaths: true });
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
        const record = await service.runArena(input, {
          signal: controller.signal,
          assertAuthorizedLive: () => options.assertPoolAdminAuthorized(req),
        });
        sendJson(res, 200, record);
      } finally {
        res.off("close", onClose);
      }
      return true;
    }

    if (idMatch && method === "GET") {
      assertSafeArenaQueryParams(url, EMPTY_ARENA_QUERY_KEYS);
      let decoded: string;
      try {
        decoded = decodeURIComponent(idMatch[1] ?? "");
      } catch {
        throw httpError(400, "Malformed percent-encoding in arena ID.");
      }
      let safeId: string;
      try {
        safeId = assertSafeArenaId(decoded);
      } catch (err) {
        throw httpError(400, err instanceof Error ? err.message : "Invalid arena ID.");
      }
      const found = service.getArena(safeId);
      if (!found) {
        sendJson(res, 404, { error: `Arena '${safeId}' not found.` });
        return true;
      }
      sendJson(res, 200, found);
      return true;
    }

    const allowed = isRoot ? "GET, POST" : "GET";
    sendJson(
      res,
      405,
      { error: `Method '${method}' not allowed on '${pathname}'.` },
      { allow: allowed },
    );
    return true;
  } catch (err) {
    const statusCode =
      err && typeof err === "object" && "statusCode" in err && typeof err.statusCode === "number"
        ? err.statusCode
        : 500;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const homeDir = service.arenasPath ? path.dirname(path.dirname(service.arenasPath)) : undefined;
    const message = scrubArenaServiceText(rawMsg, homeDir) || "Arena request failed.";
    sendJson(res, statusCode, { error: message });
    return true;
  }
}

/**
 * Handles an MCP `tools/call` invocation for `headrace_arena`.
 * Supports both live runs (via `ctx.arenaService`) and offline `dryRun: true` simulation.
 */
export async function handleArenaMcpCall(
  args: Record<string, unknown>,
  ctx: HandleArenaMcpContext,
): Promise<ArenaRunRecord> {
  const input = validateArenaRequestPayload(args, { rejectHostPaths: true });
  if (ctx.arenaService) {
    return ctx.arenaService.runArena(input, {
      assertAuthorizedLive: ctx.assertAuthorizedLive,
    });
  }

  if (!input.dryRun) {
    throw new Error(
      "Live arena execution requires a running Headrace gateway runtime; pass dryRun: true for simulation.",
    );
  }

  // Offline direct stdio dry-run path (zero upstream execution, zero writes)
  const nowMs = ctx.nowMs ?? Date.now();
  const dryService = createArenaService({
    accounts: ctx.accounts,
    store: ctx.store,
    authBroker: ctx.authBroker,
    pacer: {
      waitForSlot: async () => 0,
      getWaitMs: () => 0,
      reserveSlot: () => 0,
      reset: () => {},
    } as unknown as RequestPacer,
    quotaReservations:
      ctx.quotaReservations ??
      ({
        reserveForTaskWeight: () => ({
          id: "dry",
          accountId: "",
          fractions: {},
          createdAtMs: nowMs,
          expiresAtMs: nowMs,
        }),
        release: () => false,
        getReservedFraction: () => 0,
      } as unknown as QuotaReservationBook),
    trajectoryTracker: ctx.trajectoryTracker,
    customModels: ctx.customModels,
    ...(ctx.getGuardrailsConfig ? { getGuardrailsConfig: ctx.getGuardrailsConfig } : {}),
    ...(ctx.getCurrentSpend ? { getCurrentSpend: ctx.getCurrentSpend } : {}),
    nowMs: () => nowMs,
  });
  return dryService.runArena({ ...input, dryRun: true });
}
