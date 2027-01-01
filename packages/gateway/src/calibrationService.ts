import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type ApplyCalibrationOptions,
  type ApplyCalibrationResult,
  type CalibrationReport,
  CalibrationValidationError,
  type ComputeCalibrationOptions,
  type CustomModelCatalogConfig,
  type HeadraceStore,
  type ResetCalibrationOptions,
  type ResetCalibrationResult,
  type TaskClass,
  applyStoreCalibration,
  computeStoreCalibration,
  projectSafeCalibrationReport,
  resetStoreCalibration,
  validateCalibrationFilter,
} from "@headrace/core";

export interface CalibrationServiceDeps {
  store: HeadraceStore;
  customModels?: CustomModelCatalogConfig;
  nowMs?: () => number;
}

export interface CalibrationHttpHelpers {
  sendJson: (res: ServerResponse, statusCode: number, body: unknown) => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export interface CalibrationService {
  getCalibration(options?: ComputeCalibrationOptions): CalibrationReport;
  applyCalibration(options?: ApplyCalibrationOptions): Promise<ApplyCalibrationResult>;
  resetCalibration(options?: ResetCalibrationOptions): Promise<ResetCalibrationResult>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: CalibrationHttpHelpers,
  ): Promise<boolean>;
}

const CALIBRATION_BASE_PATH = "/api/calibration";
const CALIBRATION_APPLY_PATH = "/api/calibration/apply";
const CALIBRATION_RESET_PATH = "/api/calibration/reset";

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

const ALLOWED_POST_KEYS = new Set([
  "action",
  "mode",
  "dryRun",
  "minSamples",
  "windowDays",
  "model",
  "modelId",
  "taskClass",
]);

const ALLOWED_RESET_KEYS = new Set([
  "action",
  "minSamples",
  "windowDays",
  "model",
  "modelId",
  "taskClass",
]);

const VALID_ACTIONS = new Set<"apply" | "reset" | "preview">(["apply", "reset", "preview"]);
const VALID_MODES = new Set<"merge" | "replace">(["merge", "replace"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getSingleQueryParam(url: URL, name: string): string | null {
  const all = url.searchParams.getAll(name);
  if (all.length > 1) {
    throw new CalibrationValidationError(`Duplicate query parameter '${name}' is not allowed.`);
  }
  return all[0] ?? null;
}

function parseCalibrationQueryParams(url: URL): {
  minSamples: number;
  windowDays: number;
  modelId?: string;
  taskClass?: TaskClass;
} {
  const rawMinSamples = getSingleQueryParam(url, "minSamples");
  const rawWindowDays = getSingleQueryParam(url, "windowDays");
  const rawModel = getSingleQueryParam(url, "model");
  const rawModelId = getSingleQueryParam(url, "modelId");
  const rawTaskClass = getSingleQueryParam(url, "taskClass");

  if (
    rawModel !== null &&
    rawModel !== "" &&
    rawModelId !== null &&
    rawModelId !== "" &&
    rawModel.trim() !== rawModelId.trim()
  ) {
    throw new CalibrationValidationError(
      "Conflicting 'model' and 'modelId' query parameters provided.",
    );
  }

  const effectiveModel =
    rawModel !== null && rawModel !== ""
      ? rawModel
      : rawModelId !== null && rawModelId !== ""
        ? rawModelId
        : undefined;

  return validateCalibrationFilter({
    ...(rawMinSamples !== null && rawMinSamples !== "" ? { minSamples: rawMinSamples } : {}),
    ...(rawWindowDays !== null && rawWindowDays !== "" ? { windowDays: rawWindowDays } : {}),
    ...(effectiveModel !== undefined ? { modelId: effectiveModel } : {}),
    ...(rawTaskClass !== null && rawTaskClass !== "" ? { taskClass: rawTaskClass } : {}),
  });
}

interface ParsedCalibrationPostBody {
  action: "apply" | "reset" | "preview";
  mode: "merge" | "replace";
  dryRun: boolean;
  minSamples: number;
  windowDays: number;
  modelId?: string;
  taskClass?: TaskClass;
}

function parseCalibrationPostBody(
  raw: unknown,
  route: "base" | "apply" | "reset",
): ParsedCalibrationPostBody {
  if (!isPlainObject(raw)) {
    throw new CalibrationValidationError("Request body must be a plain JSON object.");
  }

  const allowedKeys = route === "reset" ? ALLOWED_RESET_KEYS : ALLOWED_POST_KEYS;
  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new CalibrationValidationError(`Forbidden prototype key '${key}' in request body.`);
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(key) || FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      throw new CalibrationValidationError(
        `Forbidden host path field '${key}' in calibration request body.`,
      );
    }
    if (!allowedKeys.has(key)) {
      throw new CalibrationValidationError(
        `Unknown field '${key}' in calibration request body. Allowed fields: ${[...allowedKeys].join(", ")}.`,
      );
    }
  }

  const defaultAction: "apply" | "reset" = route === "reset" ? "reset" : "apply";
  let action: "apply" | "reset" | "preview" = defaultAction;
  if (raw.action !== undefined) {
    if (typeof raw.action !== "string" || !VALID_ACTIONS.has(raw.action as typeof action)) {
      throw new CalibrationValidationError(
        `Invalid 'action' '${String(raw.action)}'. Expected one of: apply, reset, preview.`,
      );
    }
    action = raw.action as "apply" | "reset" | "preview";
    if (route === "apply" && action === "reset") {
      throw new CalibrationValidationError(
        "Action 'reset' is not allowed on /api/calibration/apply; use /api/calibration/reset.",
      );
    }
    if (route === "reset" && action !== "reset") {
      throw new CalibrationValidationError(
        `Action '${action}' is not allowed on /api/calibration/reset; expected 'reset'.`,
      );
    }
  }

  if (action === "reset" && (raw.mode !== undefined || raw.dryRun !== undefined)) {
    throw new CalibrationValidationError(
      "Fields 'mode' and 'dryRun' are not valid when action is 'reset'.",
    );
  }

  let mode: "merge" | "replace" = "merge";
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== "string" || !VALID_MODES.has(raw.mode as "merge" | "replace")) {
      throw new CalibrationValidationError(
        `Invalid 'mode' '${String(raw.mode)}'. Expected 'merge' or 'replace'.`,
      );
    }
    mode = raw.mode as "merge" | "replace";
  }

  let dryRun = action === "preview";
  if (raw.dryRun !== undefined) {
    if (typeof raw.dryRun !== "boolean") {
      throw new CalibrationValidationError("Field 'dryRun' must be a boolean.");
    }
    if (action === "preview" && raw.dryRun === false) {
      throw new CalibrationValidationError(
        "Action 'preview' cannot be combined with dryRun=false.",
      );
    }
    dryRun = raw.dryRun || action === "preview";
  }

  if (
    raw.model !== undefined &&
    raw.modelId !== undefined &&
    String(raw.model).trim() !== String(raw.modelId).trim()
  ) {
    throw new CalibrationValidationError("Conflicting 'model' and 'modelId' fields in body.");
  }

  const rawModelInput = raw.modelId !== undefined ? raw.modelId : raw.model;
  const filter = validateCalibrationFilter({
    ...(raw.minSamples !== undefined ? { minSamples: raw.minSamples } : {}),
    ...(raw.windowDays !== undefined ? { windowDays: raw.windowDays } : {}),
    ...(rawModelInput !== undefined ? { modelId: rawModelInput } : {}),
    ...(raw.taskClass !== undefined ? { taskClass: raw.taskClass } : {}),
  });

  if (action === "apply" && dryRun) {
    action = "preview";
  }

  return {
    action,
    mode,
    dryRun,
    minSamples: filter.minSamples,
    windowDays: filter.windowDays,
    ...(filter.modelId !== undefined ? { modelId: filter.modelId } : {}),
    ...(filter.taskClass !== undefined ? { taskClass: filter.taskClass } : {}),
  };
}

/**
 * HTTP route handler for `/api/calibration`, `/api/calibration/apply`, and `/api/calibration/reset`:
 * - `GET /api/calibration`: validates query params (`400` on invalid), returns `200` safe report.
 * - `POST /api/calibration*`: calls `assertAdminAuthorized(req)` FIRST (`403` fail-closed),
 *   validates strict body (`400` on unknown/prototype/host-path/invalid fields), executes apply/reset/preview,
 *   and returns `200` with refreshed safe CalibrationReport.
 * - Unsupported HTTP methods on `/api/calibration*` return `405`.
 */
export async function handleCalibrationHttpRequest(
  service: CalibrationService,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  helpers: CalibrationHttpHelpers,
): Promise<boolean> {
  const pathname = url.pathname;
  if (
    pathname !== CALIBRATION_BASE_PATH &&
    pathname !== CALIBRATION_APPLY_PATH &&
    pathname !== CALIBRATION_RESET_PATH
  ) {
    return false;
  }

  const method = (req.method ?? "GET").toUpperCase();

  if (pathname === CALIBRATION_BASE_PATH && method === "GET") {
    try {
      const filter = parseCalibrationQueryParams(url);
      const report = projectSafeCalibrationReport(service.getCalibration(filter));
      helpers.sendJson(res, 200, report);
      return true;
    } catch (err) {
      if (err instanceof CalibrationValidationError) {
        helpers.sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
  }

  if (method === "POST") {
    // Fail-closed admin check MUST happen before reading or parsing the body.
    helpers.assertAdminAuthorized(req);
    const rawBody = await helpers.readJsonBody(req);
    const routeKind =
      pathname === CALIBRATION_APPLY_PATH
        ? "apply"
        : pathname === CALIBRATION_RESET_PATH
          ? "reset"
          : "base";

    try {
      const parsed = parseCalibrationPostBody(rawBody, routeKind);
      if (parsed.action === "reset") {
        const resetResult = await service.resetCalibration({
          ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
          ...(parsed.taskClass ? { taskClass: parsed.taskClass } : {}),
        });
        const report = projectSafeCalibrationReport(
          service.getCalibration({
            minSamples: parsed.minSamples,
            windowDays: parsed.windowDays,
            ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
            ...(parsed.taskClass ? { taskClass: parsed.taskClass } : {}),
          }),
        );
        helpers.sendJson(res, 200, {
          action: "reset",
          ...resetResult,
          report,
        });
        return true;
      }

      const applyResult = await service.applyCalibration({
        mode: parsed.mode,
        dryRun: parsed.dryRun,
        minSamples: parsed.minSamples,
        windowDays: parsed.windowDays,
        ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
        ...(parsed.taskClass ? { taskClass: parsed.taskClass } : {}),
      });
      helpers.sendJson(res, 200, {
        action: parsed.dryRun ? "preview" : "apply",
        ...applyResult,
        report: projectSafeCalibrationReport(applyResult.report),
      });
      return true;
    } catch (err) {
      if (err instanceof CalibrationValidationError) {
        helpers.sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
  }

  const allowed = pathname === CALIBRATION_BASE_PATH ? "GET, POST" : "POST";
  if (typeof res.setHeader === "function") {
    res.setHeader("allow", allowed);
  }
  helpers.sendJson(res, 405, {
    error: `Method '${method}' not allowed for ${pathname}. Use ${allowed}.`,
  });
  return true;
}

export function createCalibrationService(deps: CalibrationServiceDeps): CalibrationService {
  const nowFn = deps.nowMs ?? Date.now;

  const resolveBenchmarkPriors = (options?: ComputeCalibrationOptions) =>
    options?.customBenchmarkPriors ??
    deps.customModels?.benchmarkPriors ??
    deps.store.loadCustomModels().benchmarkPriors;

  const service: CalibrationService = {
    getCalibration(options?: ComputeCalibrationOptions): CalibrationReport {
      return projectSafeCalibrationReport(
        computeStoreCalibration(deps.store, {
          ...options,
          customBenchmarkPriors: resolveBenchmarkPriors(options),
          nowMs: options?.nowMs ?? nowFn(),
        }),
      );
    },

    async applyCalibration(options?: ApplyCalibrationOptions): Promise<ApplyCalibrationResult> {
      const result = await applyStoreCalibration(deps.store, {
        ...options,
        customBenchmarkPriors: resolveBenchmarkPriors(options),
        nowMs: options?.nowMs ?? nowFn(),
      });
      return {
        ...result,
        report: projectSafeCalibrationReport(result.report),
      };
    },

    async resetCalibration(options?: ResetCalibrationOptions): Promise<ResetCalibrationResult> {
      return resetStoreCalibration(deps.store, {
        ...options,
        nowMs: options?.nowMs ?? nowFn(),
      });
    },

    async handleHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      helpers: CalibrationHttpHelpers,
    ): Promise<boolean> {
      return handleCalibrationHttpRequest(service, req, res, url, helpers);
    },
  };

  return service;
}
