import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import type { AdapterRegistry, CompletionMessage, CompletionRequest } from "@headrace/adapters";
import {
  type AccountRecord,
  type AccountTrajectoryForecast,
  type AuthBroker,
  BENCHMARK_MAX_TOKENS_MAX,
  BENCHMARK_MAX_TOKENS_MIN,
  type BenchmarkCaseResult,
  type BenchmarkCaseSpec,
  type BenchmarkPlan,
  type BenchmarkPlanRequest,
  type BenchmarkRunReport,
  type BenchmarkSuiteSpec,
  type BenchmarkSuiteSummary,
  BenchmarkValidationError,
  type EmpiricalObservation,
  type GuardrailCurrentSpend,
  type GuardrailsConfig,
  type HeadraceStore,
  type ModelSpec,
  type QuotaReservationBook,
  type QuotaReservationHandle,
  type QuotaSnapshot,
  type QuotaTrajectoryTracker,
  type RequestPacer,
  type ResolvedBenchmarkTarget,
  type ResolvedBenchmarkTargetBinding,
  type TaskClass,
  UNAVAILABLE_HEALTH_STATES,
  aggregateBenchmarkResults,
  buildCalibrationObservations,
  computeBurstHeadroomScore,
  effectiveHealthState,
  findPlanLimitedProviders,
  gradeBenchmarkCaseResponse,
  hasPoolScopedQuota,
  listBuiltinBenchmarkSuites,
  mergeQuotaSnapshot,
  normalizePlanGroup,
  planBenchmarkRunWithBindings,
  projectSafeBenchmarkPlan,
  projectSafeBenchmarkRunReport,
  resolveBenchmarkSuite,
  resolveModelQuotaPool,
  resolvePlanLimitScopeKey,
  respectPlanLimitsByDefault,
  scrubBenchmarkText,
} from "@headrace/core";
import { recordFailoverWithDualPoolAwareness } from "@headrace/sandboxes";
import { httpError } from "./httpError.js";

export const MAX_ACTIVE_BENCHMARK_RUNS = 2;
export const MAX_BENCHMARK_BODY_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_BENCHMARK_TIMEOUT_SEC = 30;
export const MIN_BENCHMARK_TIMEOUT_SEC = 1;
export const MAX_BENCHMARK_TIMEOUT_SEC = 120;
export const DEFAULT_BENCHMARK_CASE_CONCURRENCY = 2;
export const MAX_BENCHMARK_CASE_CONCURRENCY = 4;

const BENCHMARKS_BASE_PATH = "/api/benchmarks";
const BENCHMARKS_PLAN_PATH = "/api/benchmarks/plan";
const BENCHMARKS_RUN_PATH = "/api/benchmarks/run";
const MAX_JSON_WALK_NODES = 20_000;

const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "outpath",
  "headracehome",
  "vaultdir",
  "file",
]);
const FORBIDDEN_REGEX_OR_EXEC_KEYS = new Set([
  "regex",
  "regexp",
  "pattern",
  "match",
  "matches",
  "eval",
  "fn",
  "func",
  "function",
  "code",
  "script",
  "command",
  "shell",
  "exec",
  "args",
  "env",
  "hook",
  "hooks",
  "predicate",
  "handler",
]);

const PLAN_PASSTHROUGH_KEYS: readonly (keyof BenchmarkPlanRequest)[] = [
  "suiteId",
  "customSuite",
  "targets",
  "maxTargets",
  "maxTokens",
  "trustTier",
  "requireZeroDataRetention",
  "weight",
  "trafficClass",
  "dryRun",
  "recordCalibration",
  "respectPlanLimits",
];

const ALLOWED_HTTP_REQUEST_KEYS = new Set<string>([
  ...PLAN_PASSTHROUGH_KEYS,
  "timeoutSec",
  "workspaceId",
]);

// Strictly linear O(N) checks — zero nested or overlapping quantifiers.
const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;
const SAFE_WORKSPACE_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key|webhook)/i;
const SECRET_KEY_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const HEX_KEY_CHECK_REGEX = /(?<![0-9a-fA-F])[0-9a-fA-F]{32,}/;
const UUID_KEY_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

export interface BenchmarkHostHeadroomEvaluation {
  admitted: boolean;
  reasons: string[];
  snapshot?: {
    cpuCount?: number;
    loadPerCpu?: number;
    loadAvg1m?: number;
    freeMemoryFraction?: number;
    memoryFreePercent?: number;
    swapUsedFraction?: number;
    swapUsedPercent?: number;
    freeMemMb?: number;
    freeDiskGb?: number;
  };
}

export type BenchmarkHeadroomSource =
  | BenchmarkHostHeadroomEvaluation
  | {
      evaluation: {
        admitted: boolean;
        reasons: string[];
      };
      snapshot?: BenchmarkHostHeadroomEvaluation["snapshot"];
    };

export interface BenchmarkPromptExecutionInput {
  account: AccountRecord;
  target: ResolvedBenchmarkTarget;
  caseSpec: BenchmarkCaseSpec;
  modelId: string;
  prompt: string;
  systemPrompt?: string;
  maxTokens: number;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface BenchmarkPromptExecutionOutput {
  text: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  latencyMs?: number;
  estimatedUsd?: number;
  updatedQuota?: QuotaSnapshot;
}

export type BenchmarkPromptExecutor = (
  input: BenchmarkPromptExecutionInput,
) => Promise<BenchmarkPromptExecutionOutput>;

export interface BenchmarkRunRequest extends BenchmarkPlanRequest {
  maxTokens?: number;
  timeoutSec?: number;
  workspaceId?: string;
}

export interface BenchmarkRunHttpResponse extends BenchmarkRunReport {
  runId: string;
  plan: BenchmarkPlan;
  calibrationRecorded: boolean;
  observationsRecorded: number;
  workspaceId?: string;
}

export interface BenchmarkServiceDeps {
  getAccounts: () => readonly AccountRecord[];
  store?: HeadraceStore;
  authBroker?: AuthBroker;
  adapters?: AdapterRegistry;
  pacer?: RequestPacer;
  quotaReservations?: QuotaReservationBook;
  trajectoryTracker?: QuotaTrajectoryTracker;
  getTrajectories?: (
    accounts: readonly AccountRecord[],
    nowMs: number,
  ) => Readonly<Record<string, AccountTrajectoryForecast>>;
  getObservations?: () => readonly EmpiricalObservation[];
  getCustomModels?: () => {
    models?: Readonly<Record<string, ModelSpec>>;
    benchmarkPriors?: Readonly<Record<string, Partial<Record<TaskClass, number>>>>;
  };
  getGuardrailsConfig?: () => GuardrailsConfig | undefined;
  getCurrentSpend?: (nowMs: number) => GuardrailCurrentSpend | undefined;
  checkHostHeadroom?: (nowMs: number) => BenchmarkHeadroomSource | undefined;
  getHostHeadroom?: (nowMs: number) => BenchmarkHeadroomSource | undefined;
  executeBenchmarkPrompt?: BenchmarkPromptExecutor;
  onStateMutated?: () => void;
  respectPlanLimits?: boolean;
  caseConcurrency?: number;
  homeDir?: string;
  nowMs?: () => number;
}

export type BenchmarkAdminAuthorizer =
  | ((req: IncomingMessage, res: ServerResponse) => void)
  | ((req: IncomingMessage, res: ServerResponse) => boolean | undefined)
  | ((req: IncomingMessage, res: ServerResponse) => Promise<void>)
  | ((req: IncomingMessage, res: ServerResponse) => Promise<boolean | undefined>);

export interface BenchmarkHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readJsonBody?: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  readOptionalJsonBody?: (
    req: IncomingMessage,
    maxBytes?: number,
  ) => Promise<Record<string, unknown>>;
  assertPoolAdminAuthorized?: BenchmarkAdminAuthorizer;
  assertAdminAuthorized?: BenchmarkAdminAuthorizer;
}

export interface BenchmarkService {
  listSuites(): BenchmarkSuiteSummary[];
  planRun(request?: BenchmarkRunRequest, nowMs?: number): BenchmarkPlan;
  getActiveRunCount(): number;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: BenchmarkHttpHelpers,
  ): Promise<boolean>;
  close(): Promise<void>;
}

interface ValidatedHttpBenchmarkRequest {
  planRequest: BenchmarkPlanRequest;
  suite: BenchmarkSuiteSpec;
  maxTokens?: number;
  timeoutSec: number;
  dryRun: boolean;
  recordCalibration: boolean;
  workspaceId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function formatSafeKeyForError(rawKey: string, homeDir: string): string {
  if (
    !SAFE_KEY_DISPLAY_REGEX.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_KEY_CHECK_REGEX.test(rawKey) ||
    HEX_KEY_CHECK_REGEX.test(rawKey) ||
    UUID_KEY_CHECK_REGEX.test(rawKey) ||
    scrubBenchmarkText(rawKey, homeDir) !== rawKey
  ) {
    return "supplied";
  }
  return `'${rawKey}'`;
}

function extractRawPathname(rawReqUrl: string | undefined): string | null {
  if (typeof rawReqUrl !== "string" || !rawReqUrl) return null;
  const qIdx = rawReqUrl.indexOf("?");
  const hIdx = rawReqUrl.indexOf("#");
  let end = rawReqUrl.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  let rawPath = rawReqUrl.slice(0, end);
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawPath)) {
    const schemeEnd = rawPath.indexOf("://");
    const slashAfterHost = rawPath.indexOf("/", schemeEnd + 3);
    rawPath = slashAfterHost >= 0 ? rawPath.slice(slashAfterHost) : "/";
  }
  return rawPath;
}

/**
 * Detects raw dot-segment traversal (`..`, `.`), encoded slashes (`%2f`, `%5c`),
 * or backslashes in raw `req.url` BEFORE Node `new URL()` collapses them.
 */
function hasRawPathTraversal(rawReqUrl: string | undefined): boolean {
  const rawPath = extractRawPathname(rawReqUrl);
  if (!rawPath) return false;
  if (hasControlChar(rawPath) || rawPath.includes("\\")) return true;
  const lower = rawPath.toLowerCase();
  if (lower.includes("%2f") || lower.includes("%5c")) return true;
  for (const seg of rawPath.split("/")) {
    if (seg === "." || seg === "..") return true;
    const segLower = seg.toLowerCase();
    if (segLower === "%2e" || segLower === "%2e%2e" || segLower === ".%2e" || segLower === "%2e.") {
      return true;
    }
  }
  return false;
}

function decodeStrictQueryComponent(raw: string): { ok: true; value: string } | { ok: false } {
  try {
    return { ok: true, value: decodeURIComponent(raw.replace(/\+/g, " ")) };
  } catch {
    return { ok: false };
  }
}

/**
 * Strictly validates BOTH `url.search` and raw `req.url` against an empty query allowlist.
 * Rejects bare `?`, empty segments, malformed `%` encodings, control chars, duplicate /
 * case-variant keys, prototype keys, host-path/exec keys, and all unknown query parameters
 * with masked zero-PII `400` errors.
 */
function validateEmptyBenchmarkQueryParams(
  url: URL,
  rawReqUrl: string | undefined,
  homeDir: string,
): { ok: true } | { ok: false; error: string } {
  if (url.search.length === 0) {
    if (typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
      return { ok: false, error: "Empty query string is not allowed on this endpoint." };
    }
    if (url.searchParams.size > 0) {
      return { ok: false, error: "Query parameters are not allowed on this endpoint." };
    }
    return { ok: true };
  }

  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery.length === 0) {
    return { ok: false, error: "Empty query string is not allowed on this endpoint." };
  }

  let firstUnknownKey: string | null = null;
  const seenLowerKeys = new Set<string>();
  const segments = rawQuery.split("&");

  for (const segment of segments) {
    if (segment.length === 0) {
      return { ok: false, error: "Empty query parameter segment is not allowed." };
    }
    const eqIdx = segment.indexOf("=");
    const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment;
    const rawVal = eqIdx >= 0 ? segment.slice(eqIdx + 1) : "";

    const decodedKey = decodeStrictQueryComponent(rawKey);
    const decodedVal = decodeStrictQueryComponent(rawVal);
    if (!decodedKey.ok || !decodedVal.ok) {
      return { ok: false, error: "Malformed percent-encoding in query string." };
    }

    const key = decodedKey.value;
    const val = decodedVal.value;
    if (hasControlChar(key) || hasControlChar(val)) {
      return { ok: false, error: "Control characters are not allowed in query parameters." };
    }

    const lower = key.trim().toLowerCase();
    if (!key.trim()) {
      return { ok: false, error: "Empty query parameter key is not allowed." };
    }
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden prototype query parameter ${formatSafeKeyForError(key, homeDir)}.`,
      };
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower) || FORBIDDEN_REGEX_OR_EXEC_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden query parameter ${formatSafeKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    if (seenLowerKeys.has(lower)) {
      return {
        ok: false,
        error: `Duplicate query parameter ${formatSafeKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    seenLowerKeys.add(lower);
    if (firstUnknownKey === null) {
      firstUnknownKey = key;
    }
  }

  return {
    ok: false,
    error:
      firstUnknownKey !== null
        ? `Unknown query parameter ${formatSafeKeyForError(firstUnknownKey, homeDir)} is not allowed on this endpoint.`
        : "Query parameters are not allowed on this endpoint.",
  };
}

function parseDeclaredContentLength(req: IncomingMessage): number | null {
  const raw = req.headers?.["content-length"];
  const rawList = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  let maxLen: number | null = null;
  for (const item of rawList) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const parsed = Number(trimmed);
    const effective =
      Number.isFinite(parsed) && parsed >= 0
        ? parsed
        : /^\d+$/.test(trimmed)
          ? Number.MAX_SAFE_INTEGER
          : null;
    if (effective !== null && (maxLen === null || effective > maxLen)) {
      maxLen = effective;
    }
  }
  return maxLen;
}

function inspectContentTypeHeader(req: IncomingMessage): {
  hasContentType: boolean;
  isJson: boolean;
} {
  const rawContentType: unknown = req.headers?.["content-type"];
  if (rawContentType === undefined) {
    return { hasContentType: false, isJson: false };
  }
  if (Array.isArray(rawContentType)) {
    const nonEmpty = rawContentType
      .filter((ct): ct is string => typeof ct === "string")
      .map((ct) => ct.trim().toLowerCase())
      .filter((ct) => ct.length > 0);
    if (nonEmpty.length === 0) {
      return { hasContentType: false, isJson: false };
    }
    return {
      hasContentType: true,
      isJson: nonEmpty.every((ct) => (ct.split(";")[0]?.trim() ?? "") === "application/json"),
    };
  }
  const trimmed = typeof rawContentType === "string" ? rawContentType.trim().toLowerCase() : "";
  if (trimmed.length === 0) {
    return { hasContentType: false, isJson: false };
  }
  return {
    hasContentType: true,
    isJson: (trimmed.split(";")[0]?.trim() ?? "") === "application/json",
  };
}

/**
 * Wraps an async-iterable `IncomingMessage` so byte limits and Content-Type checks are enforced
 * DURING streaming even if an injected `readJsonBody` helper ignores `maxBytes`.
 */
function createBoundedReqView(
  req: IncomingMessage,
  maxBytes: number,
  requireContentTypeOnNonEmptyBody: boolean,
): IncomingMessage {
  const iterFn = (req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator];
  if (typeof iterFn !== "function") {
    return req;
  }
  return new Proxy(req, {
    get(target, prop) {
      if (prop === Symbol.asyncIterator) {
        return async function* boundedChunks() {
          let total = 0;
          for await (const chunk of target) {
            const buf = Buffer.isBuffer(chunk)
              ? chunk
              : typeof chunk === "string"
                ? Buffer.from(chunk, "utf8")
                : Buffer.from(chunk as Uint8Array);
            total += buf.byteLength;
            if (total > maxBytes) {
              throw httpError(413, `Benchmark request body exceeds ${maxBytes}-byte limit.`);
            }
            if (requireContentTypeOnNonEmptyBody && buf.byteLength > 0) {
              throw httpError(415, "Content-Type must be application/json.");
            }
            yield chunk;
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function readBoundedOptionalJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const declaredLen = parseDeclaredContentLength(req);
  if (declaredLen !== null && declaredLen > maxBytes) {
    throw httpError(413, `Benchmark request body exceeds ${maxBytes}-byte limit.`);
  }

  const { hasContentType, isJson } = inspectContentTypeHeader(req);
  if (hasContentType && !isJson) {
    throw httpError(415, "Content-Type must be application/json.");
  }

  const iterFn = (req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator];
  if (typeof iterFn !== "function") {
    return {};
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw httpError(413, `Benchmark request body exceeds ${maxBytes}-byte limit.`);
    }
    if (!hasContentType && buf.byteLength > 0) {
      throw httpError(415, "Content-Type must be application/json.");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks, total).toString("utf8").trim();
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw httpError(400, "Invalid JSON body.");
  }
  if (!isPlainObject(parsed)) {
    throw httpError(400, "Request body must be a plain JSON object.");
  }
  return parsed;
}

/**
 * Iterative O(N) own-property scan rejecting prototype-pollution keys anywhere in a JSON payload.
 */
function assertNoPrototypeKeysDeep(root: unknown): void {
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    visited += 1;
    if (visited > MAX_JSON_WALK_NODES) {
      throw new BenchmarkValidationError(
        "Benchmark request payload exceeds maximum JSON structure complexity.",
      );
    }
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i += 1) {
        const item = current[i];
        if (item && typeof item === "object") stack.push(item);
      }
      continue;
    }
    for (const key of Object.getOwnPropertyNames(current)) {
      const lower = key.trim().toLowerCase();
      if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
        throw new BenchmarkValidationError(
          "Forbidden prototype key in benchmark request body.",
          "BENCHMARK_FORBIDDEN_KEY",
        );
      }
      const val = (current as Record<string, unknown>)[key];
      if (val && typeof val === "object") {
        stack.push(val);
      }
    }
  }
}

function validateWorkspaceId(raw: unknown, homeDir: string): string {
  if (typeof raw !== "string" || !raw.trim() || raw !== raw.trim()) {
    throw new BenchmarkValidationError(
      "Field 'workspaceId' must be a trimmed non-empty string (1-80 safe characters).",
    );
  }
  const lower = raw.toLowerCase();
  if (
    raw === "." ||
    raw === ".." ||
    hasControlChar(raw) ||
    FORBIDDEN_PROTO_KEYS.has(raw) ||
    FORBIDDEN_PROTO_KEYS.has(lower) ||
    !SAFE_WORKSPACE_ID_REGEX.test(raw) ||
    SECRET_KEY_CHECK_REGEX.test(raw) ||
    HEX_KEY_CHECK_REGEX.test(raw) ||
    UUID_KEY_CHECK_REGEX.test(raw) ||
    scrubBenchmarkText(raw, homeDir) !== raw
  ) {
    throw new BenchmarkValidationError(
      "Field 'workspaceId' must be 1-80 safe identifier characters matching ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$.",
    );
  }
  return raw;
}

function validateBenchmarkHttpPayload(
  rawBody: Record<string, unknown>,
  homeDir: string,
  defaultRespectPlanLimits?: boolean,
): ValidatedHttpBenchmarkRequest {
  assertNoPrototypeKeysDeep(rawBody);

  for (const key of Object.getOwnPropertyNames(rawBody)) {
    const lower = key.trim().toLowerCase();
    const keyLabel = formatSafeKeyForError(key, homeDir);
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new BenchmarkValidationError(
        `Forbidden prototype key ${keyLabel} in benchmark request.`,
        "BENCHMARK_FORBIDDEN_KEY",
      );
    }
    if (FORBIDDEN_REGEX_OR_EXEC_KEYS.has(lower)) {
      throw new BenchmarkValidationError(
        `Forbidden dynamic or regex field ${keyLabel} in benchmark request.`,
        "BENCHMARK_FORBIDDEN_FIELD",
      );
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      throw new BenchmarkValidationError(
        `Forbidden host-path field ${keyLabel} in benchmark request.`,
        "BENCHMARK_FORBIDDEN_FIELD",
      );
    }
    if (!ALLOWED_HTTP_REQUEST_KEYS.has(key)) {
      throw new BenchmarkValidationError(
        `Unknown field ${keyLabel} in benchmark request.`,
        "BENCHMARK_UNKNOWN_FIELD",
      );
    }
  }

  let maxTokens: number | undefined;
  if (rawBody.maxTokens !== undefined) {
    if (
      typeof rawBody.maxTokens !== "number" ||
      !Number.isInteger(rawBody.maxTokens) ||
      rawBody.maxTokens < BENCHMARK_MAX_TOKENS_MIN ||
      rawBody.maxTokens > BENCHMARK_MAX_TOKENS_MAX
    ) {
      throw new BenchmarkValidationError(
        `Field 'maxTokens' must be an integer between ${BENCHMARK_MAX_TOKENS_MIN} and ${BENCHMARK_MAX_TOKENS_MAX}.`,
      );
    }
    maxTokens = rawBody.maxTokens;
  }

  let timeoutSec = DEFAULT_BENCHMARK_TIMEOUT_SEC;
  if (rawBody.timeoutSec !== undefined) {
    if (
      typeof rawBody.timeoutSec !== "number" ||
      !Number.isInteger(rawBody.timeoutSec) ||
      rawBody.timeoutSec < MIN_BENCHMARK_TIMEOUT_SEC ||
      rawBody.timeoutSec > MAX_BENCHMARK_TIMEOUT_SEC
    ) {
      throw new BenchmarkValidationError(
        `Field 'timeoutSec' must be an integer between ${MIN_BENCHMARK_TIMEOUT_SEC} and ${MAX_BENCHMARK_TIMEOUT_SEC}.`,
      );
    }
    timeoutSec = rawBody.timeoutSec;
  }

  let workspaceId: string | undefined;
  if (rawBody.workspaceId !== undefined) {
    workspaceId = validateWorkspaceId(rawBody.workspaceId, homeDir);
  }

  if (rawBody.dryRun !== undefined && typeof rawBody.dryRun !== "boolean") {
    throw new BenchmarkValidationError("Field 'dryRun' must be a boolean.");
  }
  const dryRun = rawBody.dryRun === true;

  if (rawBody.recordCalibration !== undefined && typeof rawBody.recordCalibration !== "boolean") {
    throw new BenchmarkValidationError("Field 'recordCalibration' must be a boolean.");
  }
  const recordCalibration = rawBody.recordCalibration === true;

  const planRequest: BenchmarkPlanRequest = {};
  for (const key of PLAN_PASSTHROUGH_KEYS) {
    if (rawBody[key] !== undefined) {
      (planRequest as Record<string, unknown>)[key] = rawBody[key];
    }
  }
  if (planRequest.respectPlanLimits === undefined && defaultRespectPlanLimits !== undefined) {
    planRequest.respectPlanLimits = defaultRespectPlanLimits;
  }

  const suite = resolveBenchmarkSuite(
    { suiteId: planRequest.suiteId, customSuite: planRequest.customSuite },
    homeDir,
  );

  return {
    planRequest,
    suite,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    timeoutSec,
    dryRun,
    recordCalibration,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
  };
}

function normalizeHostHeadroom(
  raw: BenchmarkHeadroomSource | undefined,
): BenchmarkHostHeadroomEvaluation | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if ("admitted" in raw && typeof raw.admitted === "boolean") {
    return {
      admitted: raw.admitted,
      reasons: Array.isArray(raw.reasons) ? [...raw.reasons] : [],
      ...(raw.snapshot ? { snapshot: { ...raw.snapshot } } : {}),
    };
  }
  if (
    "evaluation" in raw &&
    raw.evaluation &&
    typeof raw.evaluation === "object" &&
    typeof raw.evaluation.admitted === "boolean"
  ) {
    return {
      admitted: raw.evaluation.admitted,
      reasons: Array.isArray(raw.evaluation.reasons) ? [...raw.evaluation.reasons] : [],
      ...(raw.snapshot ? { snapshot: { ...raw.snapshot } } : {}),
    };
  }
  return undefined;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const r = Math.round(value * 10_000) / 10_000;
  return Object.is(r, -0) ? 0 : r;
}

function safeScrubError(err: unknown, homeDir: string, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return scrubBenchmarkText(raw, homeDir) || fallback;
}

class BenchmarkCaseSkippedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "BenchmarkCaseSkippedError";
  }
}

function sendMethodNotAllowed(
  res: ServerResponse,
  helpers: BenchmarkHttpHelpers,
  method: string,
  routePath: string,
  allowed: "GET" | "POST",
  homeDir: string,
): void {
  if (typeof res.setHeader === "function") {
    res.setHeader("Allow", allowed);
  }
  const safeMethod = /^[A-Z]{1,16}$/.test(method) ? `'${method}'` : "supplied";
  helpers.sendJson(
    res,
    405,
    {
      error:
        scrubBenchmarkText(
          `Method ${safeMethod} not allowed on '${routePath}'. Use ${allowed}.`,
          homeDir,
        ) || `Method not allowed. Use ${allowed}.`,
    },
    {
      ...SAFE_HEADERS,
      allow: allowed,
    },
  );
}

function computeCaseEstimatedUsd(
  target: ResolvedBenchmarkTarget,
  totalTokens: number,
  explicitUsd?: number,
): number {
  if (typeof explicitUsd === "number" && Number.isFinite(explicitUsd) && explicitUsd >= 0) {
    return round4(explicitUsd);
  }
  if (totalTokens <= 0) return 0;
  if (target.billingKind !== "api_payg" && target.billingKind !== "prepaid_credits") {
    return 0;
  }
  const rate = Math.max(0, Number(target.paygBlendedCostPer1M) || 0);
  return round4((totalTokens / 1_000_000) * rate);
}

/**
 * Creates the Gateway Multi-Model Prompt Benchmark Service backing:
 * - `GET /api/benchmarks` (standard auth, strictly read-only, empty query allowlist)
 * - `POST /api/benchmarks/plan` (standard auth, strictly read-only zero-burn planner)
 * - `POST /api/benchmarks/run` (fail-closed pre-parse admin auth `403`, bounded concurrency
 *   `MAX_ACTIVE_BENCHMARK_RUNS = 2` -> `429`, `dryRun` zero-burn preview, live execution with
 *   per-case `AbortController` timeout + `QuotaReservationBook` cleanup, declarative grading,
 *   optional locked calibration persistence via `store.appendObservation`, zero prompt/response/PII projection)
 */
export function createBenchmarkService(deps: BenchmarkServiceDeps): BenchmarkService {
  const homeDir = deps.homeDir ?? deps.store?.homeDir ?? os.homedir();
  const nowFn = deps.nowMs ?? (() => Date.now());
  const headroomFn = deps.checkHostHeadroom ?? deps.getHostHeadroom;
  const runCaseConcurrency = Math.max(
    1,
    Math.min(
      MAX_BENCHMARK_CASE_CONCURRENCY,
      Math.floor(deps.caseConcurrency ?? DEFAULT_BENCHMARK_CASE_CONCURRENCY),
    ),
  );

  let closed = false;
  let closePromise: Promise<void> | null = null;
  let activeBenchmarkRuns = 0;
  const activeRunControllers = new Set<AbortController>();
  const activeRunPromises = new Set<Promise<void>>();

  const buildExecutionPlan = (
    planRequest: BenchmarkPlanRequest,
    accounts: readonly AccountRecord[],
    atMs: number,
  ): { plan: BenchmarkPlan; targetBindings: ResolvedBenchmarkTargetBinding[] } => {
    const custom = deps.getCustomModels ? deps.getCustomModels() : deps.store?.loadCustomModels();
    const observations = deps.getObservations
      ? deps.getObservations()
      : deps.store?.loadObservations();
    const trajectories = deps.getTrajectories
      ? deps.getTrajectories(accounts, atMs)
      : deps.trajectoryTracker?.forecastPool([...accounts], atMs);
    const guardrailsConfig = deps.getGuardrailsConfig?.();
    const currentSpend = deps.getCurrentSpend?.(atMs);

    const { plan, targetBindings } = planBenchmarkRunWithBindings({
      accounts,
      request: planRequest,
      customModelCatalog: custom?.models,
      customBenchmarkPriors: custom?.benchmarkPriors,
      observations,
      trajectories,
      guardrailsConfig,
      currentSpend,
      quotaReservations: deps.quotaReservations,
      nowMs: atMs,
      homeDir,
    });

    const safePlan = projectSafeBenchmarkPlan(plan, homeDir);
    const projectedBindings: ResolvedBenchmarkTargetBinding[] = [];
    for (let i = 0; i < targetBindings.length && i < safePlan.targets.length; i += 1) {
      const b = targetBindings[i];
      const t = safePlan.targets[i];
      if (!b || !t) continue;
      projectedBindings.push({
        targetIndex: i,
        target: t,
        rawAccountId: b.rawAccountId,
        rawModelId: b.rawModelId,
      });
    }

    return { plan: safePlan, targetBindings: projectedBindings };
  };

  const planRun = (request?: BenchmarkRunRequest, nowMs?: number): BenchmarkPlan => {
    const atMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : nowFn();
    const rawBody: Record<string, unknown> =
      request === undefined ? {} : (request as unknown as Record<string, unknown>);
    if (!isPlainObject(rawBody)) {
      throw new BenchmarkValidationError("Benchmark request must be a plain JSON object.");
    }
    const validated = validateBenchmarkHttpPayload(rawBody, homeDir, deps.respectPlanLimits);
    const accounts = [...deps.getAccounts()];
    return buildExecutionPlan(validated.planRequest, accounts, atMs).plan;
  };

  const readAndValidateBody = async (
    req: IncomingMessage,
    res: ServerResponse,
    helpers: BenchmarkHttpHelpers,
  ): Promise<ValidatedHttpBenchmarkRequest | null> => {
    const declaredLen = parseDeclaredContentLength(req);
    if (declaredLen !== null && declaredLen > MAX_BENCHMARK_BODY_BYTES) {
      helpers.sendJson(
        res,
        413,
        { error: `Benchmark request body exceeds ${MAX_BENCHMARK_BODY_BYTES}-byte limit.` },
        SAFE_HEADERS,
      );
      return null;
    }

    const { hasContentType, isJson } = inspectContentTypeHeader(req);
    if (hasContentType && !isJson) {
      helpers.sendJson(res, 415, { error: "Content-Type must be application/json." }, SAFE_HEADERS);
      return null;
    }

    const helperReader = helpers.readOptionalJsonBody ?? helpers.readJsonBody;
    let rawBody: unknown;
    try {
      if (helperReader) {
        rawBody = await helperReader(
          createBoundedReqView(req, MAX_BENCHMARK_BODY_BYTES, !hasContentType),
          MAX_BENCHMARK_BODY_BYTES,
        );
      } else {
        rawBody = await readBoundedOptionalJsonBody(req, MAX_BENCHMARK_BODY_BYTES);
      }
    } catch (err) {
      const status =
        typeof (err as { statusCode?: unknown })?.statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 400;
      const isSyntaxErr =
        err instanceof SyntaxError ||
        (err instanceof Error && /json/i.test(err.message) && status === 400);
      const msg = isSyntaxErr
        ? "Invalid JSON body."
        : status < 500
          ? safeScrubError(err, homeDir, "Invalid JSON body.")
          : "Internal server error.";
      helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
      return null;
    }

    if (closed) {
      helpers.sendJson(res, 503, { error: "Benchmark service is shutting down." }, SAFE_HEADERS);
      return null;
    }

    if (rawBody === undefined) {
      rawBody = {};
    }

    if (!isPlainObject(rawBody)) {
      helpers.sendJson(
        res,
        400,
        { error: "Request body must be a plain JSON object." },
        SAFE_HEADERS,
      );
      return null;
    }

    // Defense-in-depth byte cap even if a caller's readJsonBody helper ignores maxBytes.
    try {
      const serializedBytes = Buffer.byteLength(JSON.stringify(rawBody), "utf8");
      if (serializedBytes > MAX_BENCHMARK_BODY_BYTES) {
        helpers.sendJson(
          res,
          413,
          { error: `Benchmark request body exceeds ${MAX_BENCHMARK_BODY_BYTES}-byte limit.` },
          SAFE_HEADERS,
        );
        return null;
      }
    } catch {
      helpers.sendJson(res, 400, { error: "Invalid JSON body." }, SAFE_HEADERS);
      return null;
    }

    try {
      return validateBenchmarkHttpPayload(rawBody, homeDir, deps.respectPlanLimits);
    } catch (err) {
      if (err instanceof BenchmarkValidationError) {
        helpers.sendJson(
          res,
          400,
          { error: safeScrubError(err, homeDir, "Invalid benchmark request.") },
          SAFE_HEADERS,
        );
        return null;
      }
      helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
      return null;
    }
  };

  const executeLiveBenchmark = async (
    req: IncomingMessage,
    res: ServerResponse,
    validated: ValidatedHttpBenchmarkRequest,
    helpers: BenchmarkHttpHelpers,
  ): Promise<void> => {
    const startedMs = nowFn();
    const runId = `bench_${randomUUID().slice(0, 12)}`;
    const liveAccounts = [...deps.getAccounts()];
    const { plan: safePlan, targetBindings } = buildExecutionPlan(
      validated.planRequest,
      liveAccounts,
      startedMs,
    );

    // Dry-run: strictly zero live invocations, zero quota reservations, zero store writes.
    if (validated.dryRun) {
      const dryReport = projectSafeBenchmarkRunReport(
        aggregateBenchmarkResults(safePlan, [], startedMs, homeDir),
        homeDir,
      );
      const response: BenchmarkRunHttpResponse = {
        ...dryReport,
        runId,
        plan: safePlan,
        calibrationRecorded: false,
        observationsRecorded: 0,
        ...(validated.workspaceId ? { workspaceId: validated.workspaceId } : {}),
      };
      helpers.sendJson(res, 200, response, SAFE_HEADERS);
      return;
    }

    // Enforce bounded live concurrency synchronously BEFORE awaiting anything.
    if (activeBenchmarkRuns >= MAX_ACTIVE_BENCHMARK_RUNS) {
      helpers.sendJson(
        res,
        429,
        {
          error: `Maximum concurrent benchmark runs (${MAX_ACTIVE_BENCHMARK_RUNS}) reached; wait for an active run to finish.`,
        },
        SAFE_HEADERS,
      );
      return;
    }

    // Host headroom admission check (fail-closed on !admitted or probe error).
    if (headroomFn) {
      let headroom: BenchmarkHostHeadroomEvaluation | undefined;
      try {
        headroom = normalizeHostHeadroom(headroomFn(startedMs));
      } catch {
        helpers.sendJson(
          res,
          503,
          {
            error: "Benchmark run blocked: host headroom check failed.",
            headroomBlocked: true,
            reasons: ["Host headroom check failed."],
          },
          SAFE_HEADERS,
        );
        return;
      }
      if (headroom && !headroom.admitted) {
        const scrubbedReasons = headroom.reasons
          .map((r) => scrubBenchmarkText(r, homeDir).slice(0, 200))
          .filter(Boolean);
        const detail =
          scrubbedReasons.join("; ") || "Host resources are below benchmark admission threshold.";
        helpers.sendJson(
          res,
          503,
          {
            error: `Benchmark run blocked by host headroom guard: ${detail}`,
            headroomBlocked: true,
            reasons: scrubbedReasons.length > 0 ? scrubbedReasons : [detail],
          },
          SAFE_HEADERS,
        );
        return;
      }
    }

    if (safePlan.targets.length === 0) {
      helpers.sendJson(
        res,
        409,
        {
          error: safePlan.guardrailBlocked
            ? safePlan.guardrailSummary ||
              "No runnable benchmark targets: blocked by configured spend or reserve guardrails."
            : "No runnable benchmark targets matched the current pool and policy filters.",
          plan: safePlan,
        },
        SAFE_HEADERS,
      );
      return;
    }

    if (!deps.executeBenchmarkPrompt && !deps.adapters) {
      helpers.sendJson(
        res,
        503,
        { error: "No benchmark prompt executor or adapter registry configured." },
        SAFE_HEADERS,
      );
      return;
    }

    // Synchronously acquire active run slot right before entering try/finally.
    activeBenchmarkRuns += 1;
    let runAbort: AbortController | undefined;
    let runPromise: Promise<void> | undefined;
    let onResClose: (() => void) | undefined;
    let onReqAborted: (() => void) | undefined;

    try {
      const controller = new AbortController();
      runAbort = controller;
      activeRunControllers.add(controller);

      onResClose = () => {
        if (!res.writableEnded) {
          controller.abort(new Error("Client disconnected."));
        }
      };
      onReqAborted = () => {
        controller.abort(new Error("Client aborted request."));
      };
      if (typeof res.on === "function") {
        res.on("close", onResClose);
      }
      if (typeof req.on === "function") {
        req.on("aborted", onReqAborted);
      }

      const respectPlanLimits =
        validated.planRequest.respectPlanLimits ??
        deps.respectPlanLimits ??
        respectPlanLimitsByDefault();

      const cases = validated.suite.cases;
      const timeoutSec = validated.timeoutSec;
      const timeoutMs = timeoutSec * 1000;
      const totalSlots = targetBindings.length * cases.length;
      const caseResults = new Array<BenchmarkCaseResult>(totalSlots);

      const checkLiveTargetAvailability = (
        rawAccountId: string,
        rawModelId: string,
        targetPoolId: string | undefined,
        checkNowMs: number,
      ):
        | { ok: true; account: AccountRecord; currentAccounts: readonly AccountRecord[] }
        | { ok: false; reason: string } => {
        const currentAccounts = deps.getAccounts();
        const liveAccount = currentAccounts.find((a) => a.id === rawAccountId);
        if (!liveAccount) {
          return { ok: false, reason: "Target account is no longer available in pool." };
        }
        const healthState = effectiveHealthState(liveAccount, checkNowMs);
        if (UNAVAILABLE_HEALTH_STATES.has(healthState)) {
          return {
            ok: false,
            reason: liveAccount.cooldownUntil
              ? `Target account became unavailable (${healthState} until ${liveAccount.cooldownUntil}); remaining cases skipped.`
              : `Target account became unavailable (${healthState}); remaining cases skipped.`,
          };
        }
        if ((liveAccount.unsupportedModels ?? []).includes(rawModelId)) {
          return {
            ok: false,
            reason: "Target model became unsupported on account; remaining cases skipped.",
          };
        }
        const effectivePoolId = targetPoolId ?? resolveModelQuotaPool(liveAccount, rawModelId);
        const strictUnscoped = effectivePoolId === undefined && hasPoolScopedQuota(liveAccount);
        const burst = computeBurstHeadroomScore(
          liveAccount,
          safePlan.weight,
          checkNowMs,
          undefined,
          deps.quotaReservations,
          effectivePoolId,
          strictUnscoped,
        );
        if (burst.exhausted) {
          return {
            ok: false,
            reason: effectivePoolId
              ? `Target quota pool '${effectivePoolId}' is exhausted; remaining cases skipped.`
              : "Target account quota headroom is exhausted; remaining cases skipped.",
          };
        }
        if (respectPlanLimits && liveAccount.billingKind === "subscription") {
          const planLimited = findPlanLimitedProviders(currentAccounts, checkNowMs, true);
          const baseScope = resolvePlanLimitScopeKey(liveAccount);
          const baseLimitedBy = planLimited.get(baseScope);
          if (baseLimitedBy && baseLimitedBy !== liveAccount) {
            return {
              ok: false,
              reason: `Shared ${liveAccount.provider} plan limit reached; remaining cases skipped.`,
            };
          }
          if (effectivePoolId) {
            const poolLimitedBy = planLimited.get(
              resolvePlanLimitScopeKey(liveAccount, effectivePoolId),
            );
            if (poolLimitedBy && poolLimitedBy !== liveAccount) {
              return {
                ok: false,
                reason: `Shared quota pool '${effectivePoolId}' plan limit reached; remaining cases skipped.`,
              };
            }
          }
        }
        return { ok: true, account: liveAccount, currentAccounts };
      };

      const runOneCase = async (
        binding: ResolvedBenchmarkTargetBinding,
        caseSpec: BenchmarkCaseSpec,
        resultIndex: number,
      ): Promise<void> => {
        const { target, rawAccountId, rawModelId } = binding;
        const caseTaskClass: TaskClass = caseSpec.taskClass ?? validated.suite.taskClass;

        if (closed || controller.signal.aborted) {
          caseResults[resultIndex] = {
            targetKey: target.targetKey,
            accountId: target.accountId,
            accountLabel: target.accountLabel,
            provider: target.provider,
            family: target.family,
            modelId: target.modelId,
            caseId: caseSpec.id,
            taskClass: caseTaskClass,
            status: "skipped",
            passed: false,
            qualityScore: 0,
            latencyMs: 0,
            assertionOutcomes: [],
            error: "Benchmark run cancelled.",
          };
          return;
        }

        const initialAvail = checkLiveTargetAvailability(
          rawAccountId,
          rawModelId,
          target.poolId,
          nowFn(),
        );
        if (!initialAvail.ok) {
          caseResults[resultIndex] = {
            targetKey: target.targetKey,
            accountId: target.accountId,
            accountLabel: target.accountLabel,
            provider: target.provider,
            family: target.family,
            modelId: target.modelId,
            caseId: caseSpec.id,
            taskClass: caseTaskClass,
            status: "skipped",
            passed: false,
            qualityScore: 0,
            latencyMs: 0,
            assertionOutcomes: [],
            error: scrubBenchmarkText(initialAvail.reason, homeDir).slice(0, 240),
          };
          return;
        }

        let account = initialAvail.account;

        const effectiveMaxTokens =
          validated.maxTokens ?? caseSpec.maxTokens ?? validated.suite.defaultMaxTokens;

        const caseController = new AbortController();
        let timedOut = false;

        const onRunAbort = () => {
          if (!caseController.signal.aborted) {
            caseController.abort(controller.signal.reason);
          }
        };
        if (controller.signal.aborted) {
          caseController.abort(controller.signal.reason);
        } else {
          controller.signal.addEventListener("abort", onRunAbort, { once: true });
        }

        const caseTimer = setTimeout(() => {
          timedOut = true;
          caseController.abort(new Error(`Benchmark case timed out after ${timeoutSec}s.`));
        }, timeoutMs);
        caseTimer.unref?.();

        let slotAccount: AccountRecord | undefined;
        let caseStartMs = nowFn();
        let caseStartPerf = performance.now();
        const reservations: QuotaReservationHandle[] = [];

        try {
          // Enforce account.maxConcurrency across concurrent benchmark runs and live gateway traffic,
          // re-checking live pool membership and health/quota availability before slot acquisition.
          let preSlotAvail = checkLiveTargetAvailability(
            rawAccountId,
            rawModelId,
            target.poolId,
            nowFn(),
          );
          if (!preSlotAvail.ok) {
            throw new BenchmarkCaseSkippedError(preSlotAvail.reason);
          }
          account = preSlotAvail.account;

          while (account.activeTasks >= Math.max(1, Math.floor(account.maxConcurrency || 1))) {
            if (closed || caseController.signal.aborted) {
              throw new Error(
                timedOut
                  ? `Benchmark case timed out after ${timeoutSec}s.`
                  : "Benchmark run cancelled.",
              );
            }
            await new Promise<void>((resolve) => {
              const onSlotAbort = () => {
                clearTimeout(waitTimer);
                resolve();
              };
              const waitTimer = setTimeout(() => {
                caseController.signal.removeEventListener("abort", onSlotAbort);
                resolve();
              }, 10);
              waitTimer.unref?.();
              caseController.signal.addEventListener("abort", onSlotAbort, { once: true });
            });
            preSlotAvail = checkLiveTargetAvailability(
              rawAccountId,
              rawModelId,
              target.poolId,
              nowFn(),
            );
            if (!preSlotAvail.ok) {
              throw new BenchmarkCaseSkippedError(preSlotAvail.reason);
            }
            account = preSlotAvail.account;
          }
          if (closed || caseController.signal.aborted) {
            throw new Error(
              timedOut
                ? `Benchmark case timed out after ${timeoutSec}s.`
                : "Benchmark run cancelled.",
            );
          }

          // Acquire account concurrency slot synchronously before pacing or dispatch
          // so account.maxConcurrency remains enforced across pacing and execution.
          account.activeTasks += 1;
          slotAccount = account;
          caseStartMs = nowFn();
          caseStartPerf = performance.now();

          const reserveQuotaSync = (
            targetAccount: AccountRecord,
            currentAccounts: readonly AccountRecord[],
            reserveNowMs: number,
          ): void => {
            if (!deps.quotaReservations) return;
            reservations.push(
              deps.quotaReservations.reserveForTaskWeight(
                targetAccount.id,
                safePlan.weight,
                timeoutMs + 5_000,
                reserveNowMs,
                target.poolId,
              ),
            );
            const pg = normalizePlanGroup(targetAccount.planGroup);
            if (pg) {
              for (const sibling of currentAccounts) {
                if (sibling.id === targetAccount.id) continue;
                if (sibling.provider !== targetAccount.provider) continue;
                if (normalizePlanGroup(sibling.planGroup) !== pg) continue;
                const siblingPool = hasPoolScopedQuota(sibling) ? target.poolId : undefined;
                reservations.push(
                  deps.quotaReservations.reserveForTaskWeight(
                    sibling.id,
                    safePlan.weight,
                    timeoutMs + 5_000,
                    reserveNowMs,
                    siblingPool,
                  ),
                );
              }
            }
          };

          const invokePrompt = async (): Promise<BenchmarkPromptExecutionOutput> => {
            if (deps.executeBenchmarkPrompt) {
              reserveQuotaSync(account, preSlotAvail.currentAccounts, caseStartMs);
              return deps.executeBenchmarkPrompt({
                account,
                target,
                caseSpec,
                modelId: rawModelId,
                prompt: caseSpec.prompt,
                ...(caseSpec.systemPrompt !== undefined
                  ? { systemPrompt: caseSpec.systemPrompt }
                  : {}),
                maxTokens: effectiveMaxTokens,
                timeoutMs,
                signal: caseController.signal,
              });
            }

            let dispatchAccounts: readonly AccountRecord[] = preSlotAvail.currentAccounts;
            if (deps.pacer) {
              await deps.pacer.waitForSlot(account, caseController.signal);
              if (closed || caseController.signal.aborted) {
                throw new Error(
                  timedOut
                    ? `Benchmark case timed out after ${timeoutSec}s.`
                    : "Benchmark run cancelled.",
                );
              }
              const postPaceAvail = checkLiveTargetAvailability(
                rawAccountId,
                rawModelId,
                target.poolId,
                nowFn(),
              );
              if (!postPaceAvail.ok) {
                throw new BenchmarkCaseSkippedError(postPaceAvail.reason);
              }
              if (slotAccount && postPaceAvail.account !== slotAccount) {
                slotAccount.activeTasks = Math.max(0, slotAccount.activeTasks - 1);
                postPaceAvail.account.activeTasks += 1;
                slotAccount = postPaceAvail.account;
              }
              account = postPaceAvail.account;
              dispatchAccounts = postPaceAvail.currentAccounts;
            }
            if (closed || caseController.signal.aborted) {
              throw new Error(
                timedOut
                  ? `Benchmark case timed out after ${timeoutSec}s.`
                  : "Benchmark run cancelled.",
              );
            }

            // Synchronously acquire quota reservation(s) right before dispatching upstream
            // (after pacing and postPaceAvail re-check, preventing self-exhaustion).
            caseStartMs = nowFn();
            caseStartPerf = performance.now();
            reserveQuotaSync(account, dispatchAccounts, caseStartMs);

            const messages: CompletionMessage[] = [];
            if (caseSpec.systemPrompt) {
              messages.push({ role: "system", content: caseSpec.systemPrompt });
            }
            messages.push({ role: "user", content: caseSpec.prompt });

            const completionReq: CompletionRequest = {
              model: rawModelId,
              messages,
              maxTokens: effectiveMaxTokens,
            };

            const execRes = await (deps.adapters as AdapterRegistry).complete(
              account,
              completionReq,
              caseController.signal,
            );
            const adapterDoneMs = nowFn();
            if (execRes.ok) {
              deps.authBroker?.recordSuccess(account, adapterDoneMs);
              if (execRes.response.updatedQuota) {
                account.quota = mergeQuotaSnapshot(account.quota, execRes.response.updatedQuota);
                deps.trajectoryTracker?.recordSnapshot(
                  account.id,
                  execRes.response.updatedQuota,
                  adapterDoneMs,
                );
              }
              return {
                text: execRes.response.content || "",
                promptTokens: execRes.response.usage.promptTokens,
                completionTokens: execRes.response.usage.completionTokens,
                totalTokens: execRes.response.usage.totalTokens,
                ...(execRes.response.updatedQuota
                  ? { updatedQuota: execRes.response.updatedQuota }
                  : {}),
              };
            }

            const isTimeoutOrAbort =
              timedOut || caseController.signal.aborted || execRes.error.aborted === true;
            if (!isTimeoutOrAbort && deps.authBroker) {
              recordFailoverWithDualPoolAwareness({
                authBroker: deps.authBroker,
                account,
                error: { ...execRes.error, modelId: execRes.error.modelId ?? rawModelId },
                modelId: rawModelId,
                weight: safePlan.weight,
                nowMs: adapterDoneMs,
                quotaReservations: deps.quotaReservations,
                trajectoryTracker: deps.trajectoryTracker,
              });
              deps.onStateMutated?.();
            }
            throw new Error(execRes.error.message || "Upstream benchmark completion failed.");
          };

          const execPromise = invokePrompt();
          const execOut = await new Promise<BenchmarkPromptExecutionOutput>((resolve, reject) => {
            const onAbort = () => {
              reject(
                new Error(
                  timedOut
                    ? `Benchmark case timed out after ${timeoutSec}s.`
                    : "Benchmark run cancelled.",
                ),
              );
            };
            if (caseController.signal.aborted) {
              execPromise.catch(() => {});
              onAbort();
              return;
            }
            caseController.signal.addEventListener("abort", onAbort, { once: true });
            execPromise.then(
              (val) => {
                caseController.signal.removeEventListener("abort", onAbort);
                resolve(val);
              },
              (err) => {
                caseController.signal.removeEventListener("abort", onAbort);
                reject(err);
              },
            );
          });
          execPromise.catch(() => {});

          const doneMs = nowFn();
          const wallElapsed = doneMs - caseStartMs;
          const perfElapsed = performance.now() - caseStartPerf;
          const measuredLatencyMs =
            typeof execOut.latencyMs === "number" &&
            Number.isFinite(execOut.latencyMs) &&
            execOut.latencyMs >= 0
              ? Math.round(execOut.latencyMs)
              : Math.max(1, Math.round(wallElapsed > 0 ? wallElapsed : perfElapsed));

          if (execOut.updatedQuota && deps.executeBenchmarkPrompt) {
            account.quota = mergeQuotaSnapshot(account.quota, execOut.updatedQuota);
            deps.trajectoryTracker?.recordSnapshot(account.id, execOut.updatedQuota, doneMs);
          }

          // Grade immediately and discard raw response text — never retained in case results or report.
          const rawResponseText = typeof execOut.text === "string" ? execOut.text : "";
          const grade = gradeBenchmarkCaseResponse(
            caseSpec,
            rawResponseText,
            measuredLatencyMs,
            validated.suite.taskClass,
          );

          const promptTokens =
            typeof execOut.promptTokens === "number" &&
            Number.isFinite(execOut.promptTokens) &&
            execOut.promptTokens > 0
              ? Math.floor(execOut.promptTokens)
              : 0;
          const completionTokens =
            typeof execOut.completionTokens === "number" &&
            Number.isFinite(execOut.completionTokens) &&
            execOut.completionTokens > 0
              ? Math.floor(execOut.completionTokens)
              : 0;
          const totalTokens = Math.max(
            promptTokens + completionTokens,
            typeof execOut.totalTokens === "number" &&
              Number.isFinite(execOut.totalTokens) &&
              execOut.totalTokens > 0
              ? Math.floor(execOut.totalTokens)
              : 0,
          );
          const estimatedUsd = computeCaseEstimatedUsd(target, totalTokens, execOut.estimatedUsd);

          caseResults[resultIndex] = {
            targetKey: target.targetKey,
            accountId: target.accountId,
            accountLabel: target.accountLabel,
            provider: target.provider,
            family: target.family,
            modelId: target.modelId,
            caseId: caseSpec.id,
            taskClass: grade.taskClass,
            status: "completed",
            passed: grade.passed,
            qualityScore: grade.qualityScore,
            latencyMs: grade.latencyMs,
            ...(promptTokens > 0 ? { promptTokens } : {}),
            ...(completionTokens > 0 ? { completionTokens } : {}),
            ...(totalTokens > 0 ? { totalTokens } : {}),
            ...(estimatedUsd > 0 ? { estimatedUsd } : {}),
            responseChars: grade.responseChars,
            assertionOutcomes: grade.assertionOutcomes,
          };
        } catch (err) {
          if (err instanceof BenchmarkCaseSkippedError) {
            caseResults[resultIndex] = {
              targetKey: target.targetKey,
              accountId: target.accountId,
              accountLabel: target.accountLabel,
              provider: target.provider,
              family: target.family,
              modelId: target.modelId,
              caseId: caseSpec.id,
              taskClass: caseTaskClass,
              status: "skipped",
              passed: false,
              qualityScore: 0,
              latencyMs: 0,
              assertionOutcomes: [],
              error: scrubBenchmarkText(err.message, homeDir).slice(0, 240),
            };
          } else {
            const doneMs = nowFn();
            const wallElapsed = doneMs - caseStartMs;
            const perfElapsed = performance.now() - caseStartPerf;
            const elapsedMs = Math.max(0, Math.round(wallElapsed > 0 ? wallElapsed : perfElapsed));

            const status: BenchmarkCaseResult["status"] = timedOut
              ? "timed_out"
              : controller.signal.aborted
                ? "skipped"
                : "failed";
            const errorText = timedOut
              ? `Benchmark case timed out after ${timeoutSec}s.`
              : status === "skipped"
                ? "Benchmark run cancelled."
                : safeScrubError(err, homeDir, "Benchmark case execution failed.").slice(0, 240);

            caseResults[resultIndex] = {
              targetKey: target.targetKey,
              accountId: target.accountId,
              accountLabel: target.accountLabel,
              provider: target.provider,
              family: target.family,
              modelId: target.modelId,
              caseId: caseSpec.id,
              taskClass: caseTaskClass,
              status,
              passed: false,
              qualityScore: 0,
              latencyMs: elapsedMs,
              assertionOutcomes: [],
              error: errorText,
            };
          }
        } finally {
          clearTimeout(caseTimer);
          controller.signal.removeEventListener("abort", onRunAbort);
          for (const resHandle of reservations) {
            deps.quotaReservations?.release(resHandle.id);
          }
          if (slotAccount) {
            slotAccount.activeTasks = Math.max(0, slotAccount.activeTasks - 1);
          }
        }
      };

      runPromise = (async () => {
        // Group targets by rawAccountId so a single run never schedules two targets on the same
        // underlying account concurrently (preserving maxConcurrency=1 accounts like codex_cli)
        // while keeping distinct redacted accounts independent.
        const accountGroups: Array<
          Array<{ binding: ResolvedBenchmarkTargetBinding; targetIdx: number }>
        > = [];
        const groupByRawAccountId = new Map<
          string,
          Array<{ binding: ResolvedBenchmarkTargetBinding; targetIdx: number }>
        >();
        for (let targetIdx = 0; targetIdx < targetBindings.length; targetIdx += 1) {
          const binding = targetBindings[targetIdx];
          if (!binding) continue;
          let group = groupByRawAccountId.get(binding.rawAccountId);
          if (!group) {
            group = [];
            groupByRawAccountId.set(binding.rawAccountId, group);
            accountGroups.push(group);
          }
          group.push({ binding, targetIdx });
        }

        let nextGroupIdx = 0;
        const workerCount = Math.max(1, Math.min(accountGroups.length, runCaseConcurrency));

        const targetWorker = async (): Promise<void> => {
          while (true) {
            const groupIdx = nextGroupIdx;
            nextGroupIdx += 1;
            if (groupIdx >= accountGroups.length) return;
            const group = accountGroups[groupIdx];
            if (!group) return;
            for (const { binding, targetIdx } of group) {
              for (let caseIdx = 0; caseIdx < cases.length; caseIdx += 1) {
                const caseSpec = cases[caseIdx];
                if (!caseSpec) continue;
                await runOneCase(binding, caseSpec, targetIdx * cases.length + caseIdx);
              }
            }
          }
        };

        await Promise.all(Array.from({ length: workerCount }, () => targetWorker()));

        const completedMs = nowFn();
        const orderedResults = caseResults.filter((r): r is BenchmarkCaseResult => Boolean(r));
        const aggregated = aggregateBenchmarkResults(
          safePlan,
          orderedResults,
          completedMs,
          homeDir,
        );

        let calibrationRecorded = false;
        let observationsRecorded = 0;
        const extraAdvisories: string[] = [];

        if (validated.recordCalibration && !validated.dryRun) {
          const rawObs = buildCalibrationObservations(
            safePlan,
            orderedResults,
            completedMs,
            homeDir,
          );
          const observationsToPersist: EmpiricalObservation[] = validated.workspaceId
            ? rawObs.map((obs) => ({ ...obs, workspaceId: validated.workspaceId }))
            : rawObs;
          if (observationsToPersist.length > 0) {
            if (deps.store) {
              try {
                await deps.store.appendObservation(observationsToPersist);
                calibrationRecorded = true;
                observationsRecorded = observationsToPersist.length;
                deps.onStateMutated?.();
              } catch (err) {
                const reason = safeScrubError(err, homeDir, "failed to persist calibration.");
                extraAdvisories.push(`Calibration persistence failed: ${reason}`);
              }
            } else {
              extraAdvisories.push("Calibration recording skipped: no store configured.");
            }
          }
        }

        const finalReport = projectSafeBenchmarkRunReport(
          extraAdvisories.length > 0
            ? {
                ...aggregated,
                advisories: [...aggregated.advisories, ...extraAdvisories],
              }
            : aggregated,
          homeDir,
        );

        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          const response: BenchmarkRunHttpResponse = {
            ...finalReport,
            runId,
            plan: safePlan,
            calibrationRecorded,
            observationsRecorded,
            ...(validated.workspaceId ? { workspaceId: validated.workspaceId } : {}),
          };
          helpers.sendJson(res, 200, response, SAFE_HEADERS);
        }
      })();

      activeRunPromises.add(runPromise);
      await runPromise;
    } finally {
      if (runPromise) {
        activeRunPromises.delete(runPromise);
      }
      if (runAbort) {
        activeRunControllers.delete(runAbort);
      }
      activeBenchmarkRuns = Math.max(0, activeBenchmarkRuns - 1);
      if (onResClose) {
        if (typeof res.off === "function") {
          res.off("close", onResClose);
        } else if (typeof res.removeListener === "function") {
          res.removeListener("close", onResClose);
        }
      }
      if (onReqAborted) {
        if (typeof req.off === "function") {
          req.off("aborted", onReqAborted);
        } else if (typeof req.removeListener === "function") {
          req.removeListener("aborted", onReqAborted);
        }
      }
    }
  };

  return {
    listSuites: () => listBuiltinBenchmarkSuites(homeDir),

    planRun,

    getActiveRunCount: () => activeBenchmarkRuns,

    async handleHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      helpers: BenchmarkHttpHelpers,
    ): Promise<boolean> {
      const requireRunAdminAuthorized = async (): Promise<boolean> => {
        const authFn = helpers.assertPoolAdminAuthorized ?? helpers.assertAdminAuthorized;
        if (!authFn) {
          helpers.sendJson(
            res,
            403,
            { error: "Admin authorization is required to run benchmarks." },
            SAFE_HEADERS,
          );
          return false;
        }
        try {
          const authOutcome: unknown = await authFn(req, res);
          if (authOutcome === false) {
            if (!res.headersSent && !res.writableEnded) {
              helpers.sendJson(
                res,
                403,
                { error: "Admin authorization is required to run benchmarks." },
                SAFE_HEADERS,
              );
            }
            return false;
          }
          if (res.headersSent || res.writableEnded) {
            return false;
          }
          return true;
        } catch (err) {
          const status =
            typeof (err as { statusCode?: unknown })?.statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 403;
          const msg =
            status < 500
              ? safeScrubError(err, homeDir, "Admin authorization required.")
              : "Internal server error.";
          if (!res.headersSent && !res.writableEnded) {
            helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
          }
          return false;
        }
      };

      const pathname = url.pathname;
      const isBaseRoute = pathname === BENCHMARKS_BASE_PATH;
      const isPlanRoute = pathname === BENCHMARKS_PLAN_PATH;
      const isRunRoute = pathname === BENCHMARKS_RUN_PATH;
      const isBenchmarkSubpath = pathname.startsWith(`${BENCHMARKS_BASE_PATH}/`);
      const rawPath = extractRawPathname(req.url);
      const rawTargetsBenchmarks =
        rawPath !== null &&
        (rawPath === BENCHMARKS_BASE_PATH || rawPath.startsWith(`${BENCHMARKS_BASE_PATH}/`));
      const hasTraversal = hasRawPathTraversal(req.url);
      const method = (req.method ?? "GET").toUpperCase();

      if (!isBaseRoute && !isBenchmarkSubpath) {
        if (rawTargetsBenchmarks && hasTraversal) {
          if (method === "POST" && rawPath.endsWith("/run")) {
            if (!(await requireRunAdminAuthorized())) {
              return true;
            }
          }
          helpers.sendJson(res, 400, { error: "Invalid benchmark path." }, SAFE_HEADERS);
          return true;
        }
        return false;
      }

      if (hasTraversal) {
        if (
          method === "POST" &&
          (isRunRoute || pathname.endsWith("/run") || Boolean(rawPath?.endsWith("/run")))
        ) {
          if (!(await requireRunAdminAuthorized())) {
            return true;
          }
        }
        helpers.sendJson(res, 400, { error: "Invalid benchmark path." }, SAFE_HEADERS);
        return true;
      }

      // Intercept ALL unknown subpaths under /api/benchmarks/* with static scrubbed 404.
      if (!isBaseRoute && !isPlanRoute && !isRunRoute) {
        helpers.sendJson(res, 404, { error: "Benchmark endpoint not found." }, SAFE_HEADERS);
        return true;
      }

      // 1. GET /api/benchmarks
      if (isBaseRoute) {
        if (method !== "GET") {
          sendMethodNotAllowed(res, helpers, method, BENCHMARKS_BASE_PATH, "GET", homeDir);
          return true;
        }

        const qp = validateEmptyBenchmarkQueryParams(url, req.url, homeDir);
        if (!qp.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubBenchmarkText(qp.error, homeDir) || "Invalid query parameters." },
            SAFE_HEADERS,
          );
          return true;
        }

        helpers.sendJson(
          res,
          200,
          {
            schemaVersion: 1,
            suites: listBuiltinBenchmarkSuites(homeDir),
          },
          SAFE_HEADERS,
        );
        return true;
      }

      // 2. POST /api/benchmarks/plan | POST /api/benchmarks/run
      const routePath = isPlanRoute ? BENCHMARKS_PLAN_PATH : BENCHMARKS_RUN_PATH;
      if (method !== "POST") {
        sendMethodNotAllowed(res, helpers, method, routePath, "POST", homeDir);
        return true;
      }

      // POST /api/benchmarks/run: FAIL-CLOSED PRE-PARSE admin authorization (403)
      // MUST run BEFORE reading body, checking Content-Length/Content-Type, query params,
      // concurrency caps, host headroom, or touching pool/store state.
      if (isRunRoute) {
        if (!(await requireRunAdminAuthorized())) {
          return true;
        }
      }

      const qp = validateEmptyBenchmarkQueryParams(url, req.url, homeDir);
      if (!qp.ok) {
        helpers.sendJson(
          res,
          400,
          { error: scrubBenchmarkText(qp.error, homeDir) || "Invalid query parameters." },
          SAFE_HEADERS,
        );
        return true;
      }

      if (closed) {
        helpers.sendJson(res, 503, { error: "Benchmark service is shutting down." }, SAFE_HEADERS);
        return true;
      }

      const validated = await readAndValidateBody(req, res, helpers);
      if (!validated) {
        return true;
      }

      if (isPlanRoute) {
        try {
          const accounts = [...deps.getAccounts()];
          const plan = buildExecutionPlan(validated.planRequest, accounts, nowFn()).plan;
          helpers.sendJson(res, 200, plan, SAFE_HEADERS);
        } catch (err) {
          if (err instanceof BenchmarkValidationError) {
            helpers.sendJson(
              res,
              400,
              { error: safeScrubError(err, homeDir, "Invalid benchmark plan request.") },
              SAFE_HEADERS,
            );
            return true;
          }
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
        }
        return true;
      }

      // POST /api/benchmarks/run
      try {
        await executeLiveBenchmark(req, res, validated, helpers);
      } catch (err) {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          if (err instanceof BenchmarkValidationError) {
            helpers.sendJson(
              res,
              400,
              { error: safeScrubError(err, homeDir, "Invalid benchmark run request.") },
              SAFE_HEADERS,
            );
          } else {
            helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
          }
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }
      return true;
    },

    async close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      for (const controller of activeRunControllers) {
        controller.abort(new Error("Benchmark service shutting down."));
      }
      closePromise = (async () => {
        while (activeRunPromises.size > 0) {
          await Promise.allSettled([...activeRunPromises]);
        }
      })();
      return closePromise;
    },
  };
}
