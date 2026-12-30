import type http from "node:http";
import {
  type AccountRecord,
  type GuardrailCurrentSpend,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  type GuardrailsUpdateInput,
  GuardrailsValidationError,
  type HeadraceStore,
  type QuotaReservationBook,
  type RoutingPreset,
  type TaskClass,
  type TrafficClass,
  VALID_TRAFFIC_CLASSES,
  computeCurrentSpendFromStore,
  evaluateGuardrails,
  loadGuardrailsConfig,
  saveGuardrailsConfig,
  validateGuardrailsConfig,
} from "@headrace/core";

export interface GuardrailsServiceDeps {
  store: HeadraceStore;
  getAccounts: () => AccountRecord[];
  quotaReservations?: QuotaReservationBook;
  nowMs?: () => number;
}

export interface GuardrailsHttpHelpers {
  sendJson: (
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: http.IncomingMessage) => void;
}

export interface GuardrailsHttpResponsePayload {
  config: GuardrailsConfig;
  currentSpend: { dailyUsd: number; monthlyUsd: number };
  evaluation: GuardrailEvaluationResult;
}

export interface GuardrailsService {
  getConfig(): GuardrailsConfig;
  getCurrentSpend(nowMs?: number): { dailyUsd: number; monthlyUsd: number };
  evaluate(opts?: {
    trafficClass?: TrafficClass;
    nowMs?: number;
    currentSpend?: GuardrailCurrentSpend;
    configOverride?: GuardrailsConfig;
  }): GuardrailEvaluationResult;
  updateConfig(update: GuardrailsUpdateInput, nowMs?: number): Promise<GuardrailsConfig>;
  handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    helpers: GuardrailsHttpHelpers,
  ): Promise<boolean>;
}

const GUARDRAILS_BASE_PATH = "/api/guardrails";
const GUARDRAILS_EVALUATE_PATH = "/api/guardrails/evaluate";

const MAX_SIMULATED_DAILY_SPEND_USD = 10_000_000;
const MAX_SIMULATED_MONTHLY_SPEND_USD = 100_000_000;

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "workspacePath",
  "workspacepath",
  "repoDir",
  "repodir",
  "homeDir",
  "homedir",
]);

const ALLOWED_PUT_BODY_KEYS = new Set([
  "mode",
  "enabled",
  "defaultReserveFloorPct",
  "providerReserveFloors",
  "poolReserveFloors",
  "softDailyUsd",
  "hardDailyUsd",
  "softMonthlyUsd",
  "hardMonthlyUsd",
  "onBudgetExceeded",
]);

const ALLOWED_EVALUATE_BODY_KEYS = new Set([
  "trafficClass",
  "taskClass",
  "preset",
  "currentSpend",
  "configOverride",
]);

const ALLOWED_CURRENT_SPEND_KEYS = new Set(["dailyUsd", "monthlyUsd"]);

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertCleanObjectKeys(
  raw: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  contextLabel: string,
): void {
  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new GuardrailsValidationError(`Forbidden prototype key '${key}' in ${contextLabel}.`);
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(key) || FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      throw new GuardrailsValidationError(`Forbidden host path field '${key}' in ${contextLabel}.`);
    }
    if (!allowedKeys.has(key)) {
      throw new GuardrailsValidationError(
        `Unknown field '${key}' in ${contextLabel}. Allowed fields: ${[...allowedKeys].join(", ")}.`,
      );
    }
  }
}

function parseTrafficClassParam(raw: unknown, fieldName: string): TrafficClass {
  if (raw === undefined) {
    return "interactive";
  }
  if (typeof raw !== "string" || !VALID_TRAFFIC_CLASSES.has(raw as TrafficClass)) {
    throw new GuardrailsValidationError(
      `Invalid '${fieldName}' '${String(raw)}'. Expected one of: ${[...VALID_TRAFFIC_CLASSES].join(", ")}.`,
    );
  }
  return raw as TrafficClass;
}

function parseGetTrafficClassQuery(url: URL): TrafficClass {
  const values = url.searchParams.getAll("trafficClass");
  if (values.length > 1) {
    throw new GuardrailsValidationError("Duplicate query parameter 'trafficClass' is not allowed.");
  }
  return parseTrafficClassParam(values[0], "trafficClass");
}

function parsePutGuardrailsBody(raw: unknown): GuardrailsUpdateInput {
  if (!isPlainObject(raw)) {
    throw new GuardrailsValidationError("Request body must be a plain JSON object.");
  }
  assertCleanObjectKeys(raw, ALLOWED_PUT_BODY_KEYS, "PUT /api/guardrails body");
  return raw as unknown as GuardrailsUpdateInput;
}

function parseSimulatedSpend(raw: unknown): GuardrailCurrentSpend | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new GuardrailsValidationError("Field 'currentSpend' must be a plain JSON object.");
  }
  assertCleanObjectKeys(raw, ALLOWED_CURRENT_SPEND_KEYS, "currentSpend");

  const out: GuardrailCurrentSpend = {};
  if (raw.dailyUsd !== undefined) {
    if (
      typeof raw.dailyUsd !== "number" ||
      !Number.isFinite(raw.dailyUsd) ||
      raw.dailyUsd < 0 ||
      raw.dailyUsd > MAX_SIMULATED_DAILY_SPEND_USD
    ) {
      throw new GuardrailsValidationError(
        `Invalid 'currentSpend.dailyUsd': expected finite number in 0..${MAX_SIMULATED_DAILY_SPEND_USD}.`,
      );
    }
    out.dailyUsd = raw.dailyUsd;
  }
  if (raw.monthlyUsd !== undefined) {
    if (
      typeof raw.monthlyUsd !== "number" ||
      !Number.isFinite(raw.monthlyUsd) ||
      raw.monthlyUsd < 0 ||
      raw.monthlyUsd > MAX_SIMULATED_MONTHLY_SPEND_USD
    ) {
      throw new GuardrailsValidationError(
        `Invalid 'currentSpend.monthlyUsd': expected finite number in 0..${MAX_SIMULATED_MONTHLY_SPEND_USD}.`,
      );
    }
    out.monthlyUsd = raw.monthlyUsd;
  }
  return out;
}

function parseEvaluateGuardrailsBody(raw: unknown): {
  trafficClass: TrafficClass;
  currentSpend?: GuardrailCurrentSpend;
  configOverride?: GuardrailsConfig;
} {
  if (!isPlainObject(raw)) {
    throw new GuardrailsValidationError("Request body must be a plain JSON object.");
  }
  assertCleanObjectKeys(raw, ALLOWED_EVALUATE_BODY_KEYS, "POST /api/guardrails/evaluate body");

  const trafficClass = parseTrafficClassParam(raw.trafficClass, "trafficClass");

  if (
    raw.taskClass !== undefined &&
    (typeof raw.taskClass !== "string" || !VALID_TASK_CLASSES.has(raw.taskClass as TaskClass))
  ) {
    throw new GuardrailsValidationError(
      `Invalid 'taskClass' '${String(raw.taskClass)}'. Expected one of: ${[...VALID_TASK_CLASSES].join(", ")}.`,
    );
  }

  if (
    raw.preset !== undefined &&
    (typeof raw.preset !== "string" || !VALID_PRESETS.has(raw.preset as RoutingPreset))
  ) {
    throw new GuardrailsValidationError(
      `Invalid 'preset' '${String(raw.preset)}'. Expected one of: ${[...VALID_PRESETS].join(", ")}.`,
    );
  }

  const currentSpend = parseSimulatedSpend(raw.currentSpend);

  let configOverride: GuardrailsConfig | undefined;
  if (raw.configOverride !== undefined) {
    configOverride = validateGuardrailsConfig(raw.configOverride, { allowNullClears: true });
  }

  return {
    trafficClass,
    ...(currentSpend !== undefined ? { currentSpend } : {}),
    ...(configOverride !== undefined ? { configOverride } : {}),
  };
}

/**
 * HTTP route handler for `/api/guardrails` and `/api/guardrails/evaluate`:
 * - `GET /api/guardrails` (Bearer): returns `{ config, currentSpend, evaluation }`.
 * - `PUT /api/guardrails` (Bearer + admin check BEFORE body read): updates & persists config (`merge|replace|reset`).
 * - `POST /api/guardrails/evaluate` (Bearer, read-only): simulates evaluation without mutating disk.
 * - Other methods on `/api/guardrails*`: returns `405` with `Allow`.
 */
export async function handleGuardrailsHttpRequest(
  service: GuardrailsService,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  helpers: GuardrailsHttpHelpers,
  nowMs: () => number = Date.now,
): Promise<boolean> {
  const pathname = url.pathname;
  if (pathname !== GUARDRAILS_BASE_PATH && pathname !== GUARDRAILS_EVALUATE_PATH) {
    return false;
  }

  const method = (req.method ?? "GET").toUpperCase();

  if (pathname === GUARDRAILS_BASE_PATH && method === "GET") {
    try {
      const trafficClass = parseGetTrafficClassQuery(url);
      const tick = nowMs();
      const config = service.getConfig();
      const currentSpend = service.getCurrentSpend(tick);
      const evaluation = service.evaluate({
        trafficClass,
        nowMs: tick,
        currentSpend,
        configOverride: config,
      });
      helpers.sendJson(res, 200, {
        config,
        currentSpend,
        evaluation,
      } satisfies GuardrailsHttpResponsePayload);
      return true;
    } catch (err) {
      if (err instanceof GuardrailsValidationError) {
        helpers.sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
  }

  if (pathname === GUARDRAILS_BASE_PATH && method === "PUT") {
    // Fail-closed admin check MUST execute BEFORE reading or parsing request body.
    helpers.assertAdminAuthorized(req);
    const rawBody = await helpers.readJsonBody(req);
    try {
      const trafficClass = parseGetTrafficClassQuery(url);
      const update = parsePutGuardrailsBody(rawBody);
      const tick = nowMs();
      const config = await service.updateConfig(update, tick);
      const currentSpend = service.getCurrentSpend(tick);
      const evaluation = service.evaluate({
        trafficClass,
        nowMs: tick,
        currentSpend,
        configOverride: config,
      });
      helpers.sendJson(res, 200, {
        config,
        currentSpend,
        evaluation,
      } satisfies GuardrailsHttpResponsePayload);
      return true;
    } catch (err) {
      if (err instanceof GuardrailsValidationError) {
        helpers.sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
  }

  if (pathname === GUARDRAILS_EVALUATE_PATH && method === "POST") {
    const rawBody = await helpers.readJsonBody(req);
    try {
      const parsed = parseEvaluateGuardrailsBody(rawBody);
      const tick = nowMs();
      const effectiveConfig = parsed.configOverride ?? service.getConfig();
      const needsStoreSpend =
        parsed.currentSpend?.dailyUsd === undefined ||
        parsed.currentSpend?.monthlyUsd === undefined;
      const storeSpend = needsStoreSpend ? service.getCurrentSpend(tick) : undefined;
      const effectiveSpend = {
        dailyUsd: parsed.currentSpend?.dailyUsd ?? storeSpend?.dailyUsd ?? 0,
        monthlyUsd: parsed.currentSpend?.monthlyUsd ?? storeSpend?.monthlyUsd ?? 0,
      };
      const evaluation = service.evaluate({
        trafficClass: parsed.trafficClass,
        nowMs: tick,
        currentSpend: effectiveSpend,
        configOverride: effectiveConfig,
      });
      helpers.sendJson(res, 200, {
        config: effectiveConfig,
        currentSpend: evaluation.currentSpend,
        evaluation,
      } satisfies GuardrailsHttpResponsePayload);
      return true;
    } catch (err) {
      if (err instanceof GuardrailsValidationError) {
        helpers.sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
  }

  const allowed = pathname === GUARDRAILS_BASE_PATH ? "GET, PUT" : "POST";
  if (typeof res.setHeader === "function") {
    res.setHeader("Allow", allowed);
  }
  helpers.sendJson(
    res,
    405,
    { error: `Method '${method}' not allowed for ${pathname}. Use ${allowed}.` },
    { Allow: allowed },
  );
  return true;
}

export function createGuardrailsService(deps: GuardrailsServiceDeps): GuardrailsService {
  const nowFn = deps.nowMs ?? (() => Date.now());

  const service: GuardrailsService = {
    getConfig(): GuardrailsConfig {
      return loadGuardrailsConfig(deps.store);
    },

    getCurrentSpend(nowMs?: number): { dailyUsd: number; monthlyUsd: number } {
      return computeCurrentSpendFromStore(deps.store, nowMs ?? nowFn());
    },

    evaluate(opts): GuardrailEvaluationResult {
      const tick = opts?.nowMs ?? nowFn();
      const config = opts?.configOverride ?? loadGuardrailsConfig(deps.store);
      const spend = opts?.currentSpend ?? computeCurrentSpendFromStore(deps.store, tick);
      return evaluateGuardrails({
        accounts: deps.getAccounts(),
        config,
        trafficClass: opts?.trafficClass,
        currentSpend: spend,
        nowMs: tick,
        quotaReservations: deps.quotaReservations,
      });
    },

    async updateConfig(update: GuardrailsUpdateInput, nowMs?: number): Promise<GuardrailsConfig> {
      return saveGuardrailsConfig(deps.store, {
        ...update,
        nowMs: nowMs ?? update.nowMs ?? nowFn(),
      });
    },

    async handleHttpRequest(
      req: http.IncomingMessage,
      res: http.ServerResponse,
      url: URL,
      helpers: GuardrailsHttpHelpers,
    ): Promise<boolean> {
      return handleGuardrailsHttpRequest(service, req, res, url, helpers, nowFn);
    },
  };

  return service;
}
