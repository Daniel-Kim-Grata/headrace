import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AccountRecord,
  type AccountTrajectoryForecast,
  CANONICAL_TASK_CLASSES,
  type DrillHeadroomSignal,
  type DrillRequest,
  type DrillScenarioDescriptor,
  type DrillSummaryProjection,
  DrillValidationError,
  type EmpiricalObservation,
  type ExecutiveReportDrillSummary,
  type GuardrailCurrentSpend,
  type GuardrailsConfig,
  type HeadraceStore,
  type ModelSpec,
  type NotificationsConfig,
  type ResilienceDrillReport,
  type RoutingProfile,
  type SafeNotificationsConfig,
  type TaskClass,
  listDrillScenarios,
  listRoutingProfiles,
  loadNotificationsConfig,
  projectSafeDrillReport,
  projectSafeNotificationsConfig,
  runResilienceDrill,
  scrubDrillText,
  summarizeDrillForReport,
  validateDrillRequest,
} from "@headrace/core";
import { httpError } from "./httpError.js";

export const MAX_DRILL_BODY_BYTES = 16 * 1024;

const DRILL_BASE_PATH = "/api/drill";
const DRILL_SCENARIOS_PATH = "/api/drill/scenarios";
const DRILL_PREFIX = "/api/drill/";

const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_AND_EXEC_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "headracehome",
  "outpath",
  "scanroots",
  "vaultdir",
  "file",
  "command",
  "shell",
  "script",
  "exec",
  "args",
  "env",
  "hook",
  "hooks",
  "webhookurl",
  "apikey",
  "token",
  "secret",
]);

const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;
const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key|webhook)/i;
const SECRET_KEY_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const HEX_KEY_CHECK_REGEX = /[0-9a-f]{32,}/i;
const UUID_KEY_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

const MAX_READINESS_SPOFS = 12;
const MAX_READINESS_FINDINGS = 8;

export type DrillHeadroomSource =
  | DrillHeadroomSignal
  | {
      evaluation: {
        admitted: boolean;
        reasons: string[];
      };
      snapshot?: DrillHeadroomSignal["snapshot"];
    };

export interface DrillServiceDeps {
  getAccounts: () => readonly AccountRecord[];
  store?: HeadraceStore;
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
  getSafeNotificationsConfig?: () => SafeNotificationsConfig | NotificationsConfig | undefined;
  getNotificationsConfig?: () => SafeNotificationsConfig | NotificationsConfig | undefined;
  getHostHeadroom?: (nowMs: number) => DrillHeadroomSource | undefined;
  getProfiles?: () => readonly RoutingProfile[];
  respectPlanLimits?: boolean;
  homeDir?: string;
  nowMs?: () => number;
}

export interface DrillHttpHelpers {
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
}

export type DrillReadinessSummary = DrillSummaryProjection & ExecutiveReportDrillSummary;

export interface DrillService {
  listScenarios(): DrillScenarioDescriptor[];
  runDrill(request?: Partial<DrillRequest>, nowMs?: number): ResilienceDrillReport;
  getReadinessSummary(nowMs?: number): DrillReadinessSummary;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: DrillHttpHelpers,
  ): Promise<boolean>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    url: URL,
    helpers: DrillHttpHelpers,
  ): Promise<boolean>;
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

function formatDrillKeyForError(rawKey: string, homeDir: string): string {
  if (
    !SAFE_KEY_DISPLAY_REGEX.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_KEY_CHECK_REGEX.test(rawKey) ||
    HEX_KEY_CHECK_REGEX.test(rawKey) ||
    UUID_KEY_CHECK_REGEX.test(rawKey) ||
    scrubDrillText(rawKey, homeDir) !== rawKey
  ) {
    return "supplied";
  }
  return `'${rawKey}'`;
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
function validateEmptyDrillQueryParams(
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

  const seenLowerKeys = new Set<string>();
  let firstUnknownKey: string | null = null;

  for (const segment of rawQuery.split("&")) {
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
    if (!key.trim()) {
      return { ok: false, error: "Empty query parameter key is not allowed." };
    }
    if (hasControlChar(key) || hasControlChar(val)) {
      return { ok: false, error: "Invalid control character in query string." };
    }

    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden prototype query parameter ${formatDrillKeyForError(key, homeDir)}.`,
      };
    }
    if (FORBIDDEN_HOST_PATH_AND_EXEC_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden query parameter ${formatDrillKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    if (seenLowerKeys.has(lower)) {
      return {
        ok: false,
        error: `Duplicate query parameter ${formatDrillKeyForError(key, homeDir)} is not allowed.`,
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
        ? `Unknown query parameter ${formatDrillKeyForError(firstUnknownKey, homeDir)} is not allowed on this endpoint.`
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

/**
 * Wraps an async-iterable `IncomingMessage` so byte limits are enforced DURING streaming
 * even if an injected `readOptionalJsonBody` helper does not accept a `maxBytes` argument.
 */
function createBoundedReqView(req: IncomingMessage, maxBytes: number): IncomingMessage {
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
              throw httpError(413, `Drill request body exceeds ${maxBytes}-byte limit.`);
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
    throw httpError(413, `Drill request body exceeds ${maxBytes}-byte limit.`);
  }

  const rawContentType = req.headers?.["content-type"];
  const contentType = typeof rawContentType === "string" ? rawContentType.trim().toLowerCase() : "";
  const hasContentType = contentType.length > 0;
  if (hasContentType) {
    const mediaType = contentType.split(";")[0]?.trim() ?? "";
    if (mediaType !== "application/json") {
      throw httpError(415, "Content-Type must be application/json.");
    }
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
      throw httpError(413, `Drill request body exceeds ${maxBytes}-byte limit.`);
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

function sendMethodNotAllowed(
  res: ServerResponse,
  helpers: DrillHttpHelpers,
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
        scrubDrillText(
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

function normalizeHostHeadroom(
  raw: DrillHeadroomSource | undefined,
): DrillHeadroomSignal | undefined {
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

function safeScrubError(err: unknown, homeDir: string, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return scrubDrillText(raw, homeDir) || fallback;
}

/**
 * Strictly zero-mutation, zero-burn Gateway service backing:
 * - `GET /api/drill/scenarios` (standard auth, empty query allowlist, `405` + `Allow: GET`)
 * - `POST /api/drill` (standard auth, empty query allowlist, `405` + `Allow: POST`,
 *   `16 KiB` body cap enforced before/during/after read, strict allowlist validation)
 * - Any other `/api/drill/*` subpath -> static scrubbed `404` + `SAFE_HEADERS`
 */
export function createDrillService(deps: DrillServiceDeps): DrillService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? deps.store?.homeDir ?? os.homedir();

  const readSafeNotifications = (): SafeNotificationsConfig | undefined => {
    try {
      if (deps.getSafeNotificationsConfig) {
        const raw = deps.getSafeNotificationsConfig();
        return raw ? projectSafeNotificationsConfig(raw, homeDir) : undefined;
      }
      if (deps.getNotificationsConfig) {
        const raw = deps.getNotificationsConfig();
        return raw ? projectSafeNotificationsConfig(raw, homeDir) : undefined;
      }
      if (deps.store) {
        const raw = loadNotificationsConfig(deps.store, homeDir);
        return projectSafeNotificationsConfig(raw, homeDir);
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const runDrill = (request?: Partial<DrillRequest>, nowMs?: number): ResilienceDrillReport => {
    const validated = validateDrillRequest(request, homeDir);
    const atMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : nowFn();

    let accounts: AccountRecord[] = [];
    try {
      accounts = [...deps.getAccounts()];
    } catch {
      accounts = [];
    }

    let trajectories: Readonly<Record<string, AccountTrajectoryForecast>> | undefined;
    if (deps.getTrajectories) {
      try {
        trajectories = deps.getTrajectories(accounts, atMs);
      } catch {
        trajectories = undefined;
      }
    }

    let observations: readonly EmpiricalObservation[] | undefined;
    try {
      observations = deps.getObservations ? deps.getObservations() : deps.store?.loadObservations();
    } catch {
      observations = undefined;
    }

    let customModelCatalog: Readonly<Record<string, ModelSpec>> | undefined;
    let customBenchmarkPriors:
      | Readonly<Record<string, Partial<Record<TaskClass, number>>>>
      | undefined;
    try {
      const custom = deps.getCustomModels ? deps.getCustomModels() : deps.store?.loadCustomModels();
      customModelCatalog = custom?.models;
      customBenchmarkPriors = custom?.benchmarkPriors;
    } catch {
      customModelCatalog = undefined;
      customBenchmarkPriors = undefined;
    }

    let guardrailsConfig: GuardrailsConfig | undefined;
    if (deps.getGuardrailsConfig) {
      try {
        guardrailsConfig = deps.getGuardrailsConfig();
      } catch {
        guardrailsConfig = undefined;
      }
    }

    let currentSpend: GuardrailCurrentSpend | undefined;
    if (deps.getCurrentSpend) {
      try {
        currentSpend = deps.getCurrentSpend(atMs);
      } catch {
        currentSpend = undefined;
      }
    }

    let headroom: DrillHeadroomSignal | undefined;
    if (deps.getHostHeadroom) {
      try {
        headroom = normalizeHostHeadroom(deps.getHostHeadroom(atMs));
      } catch {
        headroom = undefined;
      }
    }

    let profiles: readonly RoutingProfile[] | undefined;
    try {
      profiles = deps.getProfiles
        ? deps.getProfiles()
        : deps.store
          ? listRoutingProfiles(deps.store, homeDir)
          : undefined;
    } catch {
      profiles = undefined;
    }

    const notificationsConfig = readSafeNotifications();

    const report = runResilienceDrill({
      accounts,
      request: validated,
      trajectories,
      observations,
      customModelCatalog,
      customBenchmarkPriors,
      guardrailsConfig,
      currentSpend,
      notificationsConfig,
      headroom,
      profiles,
      respectPlanLimits: validated.respectPlanLimits ?? deps.respectPlanLimits,
      nowMs: atMs,
      homeDir,
    });

    return projectSafeDrillReport(report, homeDir);
  };

  const getReadinessSummary = (nowMs?: number): DrillReadinessSummary => {
    const atMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : nowFn();
    const report = runDrill({ scenario: "all" }, atMs);
    const projection = summarizeDrillForReport(report, homeDir);

    const totalTaskClasses = report.scenarios[0]?.totalTaskClasses ?? CANONICAL_TASK_CLASSES.length;
    const coveredTaskClasses =
      report.scenarios.length > 0
        ? Math.min(
            totalTaskClasses,
            Math.max(
              0,
              Math.round(
                report.scenarios.reduce((acc, sc) => acc + sc.survivedTaskClasses, 0) /
                  report.scenarios.length,
              ),
            ),
          )
        : 0;

    const spofs = report.spofs
      .slice(0, MAX_READINESS_SPOFS)
      .map((s) => scrubDrillText(s.title, homeDir))
      .filter((s) => s.length > 0);

    const findingCandidates: string[] = [];
    const seenFindings = new Set<string>();
    const pushFinding = (raw: string): void => {
      if (findingCandidates.length >= MAX_READINESS_FINDINGS) return;
      const scrubbed = scrubDrillText(raw, homeDir);
      if (!scrubbed || seenFindings.has(scrubbed)) return;
      seenFindings.add(scrubbed);
      findingCandidates.push(scrubbed);
    };

    for (const sc of report.scenarios) {
      if (!sc.passed) {
        for (const f of sc.findings) pushFinding(f);
      }
    }
    for (const sc of report.scenarios) {
      if (sc.passed) {
        for (const f of sc.findings) pushFinding(f);
      }
    }
    for (const adv of report.advisories) {
      pushFinding(adv);
    }

    const alertCoverageOk =
      report.notificationCoverage.enabled &&
      report.notificationCoverage.missingCriticalEvents.length === 0 &&
      !report.notificationCoverage.quietHoursSuppressCritical;

    return {
      ...projection,
      resilienceScore: projection.overallScore,
      grade: projection.grade,
      capturedAt: projection.executedAt,
      scenarioCount: projection.scenariosRun,
      passedScenarioCount: projection.scenariosPassed,
      failedScenarioCount: Math.max(0, projection.scenariosRun - projection.scenariosPassed),
      survivalRatePct: projection.averageSurvivalPct,
      faultDomainCount: projection.faultDomainCount,
      providerCount: projection.providerCount,
      spofCount: projection.spofCount,
      spofs,
      coveredTaskClasses,
      totalTaskClasses,
      alertCoverageOk,
      alertCoveragePct: report.notificationCoverage.coveragePct,
      scoreBreakdown: { ...projection.scoreBreakdown },
      topFindings: findingCandidates,
    };
  };

  const readAndValidateDrillBody = async (
    req: IncomingMessage,
    res: ServerResponse,
    helpers: DrillHttpHelpers,
  ): Promise<DrillRequest | null> => {
    const declaredLen = parseDeclaredContentLength(req);
    if (declaredLen !== null && declaredLen > MAX_DRILL_BODY_BYTES) {
      helpers.sendJson(
        res,
        413,
        { error: `Drill request body exceeds ${MAX_DRILL_BODY_BYTES}-byte limit.` },
        SAFE_HEADERS,
      );
      return null;
    }

    const helperReader = helpers.readOptionalJsonBody ?? helpers.readJsonBody;
    let rawBody: unknown;
    try {
      if (helperReader) {
        rawBody = await helperReader(
          createBoundedReqView(req, MAX_DRILL_BODY_BYTES),
          MAX_DRILL_BODY_BYTES,
        );
      } else {
        rawBody = await readBoundedOptionalJsonBody(req, MAX_DRILL_BODY_BYTES);
      }
    } catch (err) {
      const status =
        typeof (err as { statusCode?: unknown })?.statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 400;
      const msg =
        status < 500
          ? safeScrubError(err, homeDir, "Invalid JSON body.")
          : "Internal server error.";
      helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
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
      if (serializedBytes > MAX_DRILL_BODY_BYTES) {
        helpers.sendJson(
          res,
          413,
          { error: `Drill request body exceeds ${MAX_DRILL_BODY_BYTES}-byte limit.` },
          SAFE_HEADERS,
        );
        return null;
      }
    } catch {
      helpers.sendJson(res, 400, { error: "Invalid JSON body." }, SAFE_HEADERS);
      return null;
    }

    try {
      return validateDrillRequest(rawBody, homeDir);
    } catch (err) {
      if (err instanceof DrillValidationError) {
        helpers.sendJson(
          res,
          400,
          { error: safeScrubError(err, homeDir, "Invalid drill request.") },
          SAFE_HEADERS,
        );
        return null;
      }
      helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
      return null;
    }
  };

  async function handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: DrillHttpHelpers,
  ): Promise<boolean>;
  async function handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    url: URL,
    helpers: DrillHttpHelpers,
  ): Promise<boolean>;
  async function handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    urlOrPathname: URL | string,
    helpersOrUrl: DrillHttpHelpers | URL,
    maybeHelpers?: DrillHttpHelpers,
  ): Promise<boolean> {
    const url = typeof urlOrPathname === "string" ? (helpersOrUrl as URL) : urlOrPathname;
    const pathname = typeof urlOrPathname === "string" ? urlOrPathname : url.pathname;
    const helpers =
      typeof urlOrPathname === "string"
        ? (maybeHelpers as DrillHttpHelpers)
        : (helpersOrUrl as DrillHttpHelpers);

    const isBaseRoute = pathname === DRILL_BASE_PATH;
    const isScenariosRoute = pathname === DRILL_SCENARIOS_PATH;
    const isDrillSubpath = pathname.startsWith(DRILL_PREFIX);

    if (!isBaseRoute && !isDrillSubpath) {
      return false;
    }

    // Intercept ALL unknown subpaths under /api/drill/* with static scrubbed 404 + SAFE_HEADERS.
    if (!isBaseRoute && !isScenariosRoute) {
      helpers.sendJson(res, 404, { error: "Drill endpoint not found." }, SAFE_HEADERS);
      return true;
    }

    const method = (req.method ?? "GET").toUpperCase();

    // 1. GET /api/drill/scenarios
    if (isScenariosRoute) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, helpers, method, DRILL_SCENARIOS_PATH, "GET", homeDir);
        return true;
      }

      const qp = validateEmptyDrillQueryParams(url, req.url, homeDir);
      if (!qp.ok) {
        helpers.sendJson(
          res,
          400,
          { error: scrubDrillText(qp.error, homeDir) || "Invalid query parameters." },
          SAFE_HEADERS,
        );
        return true;
      }

      const scenarios = listDrillScenarios();
      const builtinCount = scenarios.filter((s) => s.builtin).length;
      helpers.sendJson(
        res,
        200,
        {
          schemaVersion: 1,
          scenarios,
          builtinCount,
          totalCount: scenarios.length,
        },
        SAFE_HEADERS,
      );
      return true;
    }

    // 2. POST /api/drill
    if (method !== "POST") {
      sendMethodNotAllowed(res, helpers, method, DRILL_BASE_PATH, "POST", homeDir);
      return true;
    }

    const qp = validateEmptyDrillQueryParams(url, req.url, homeDir);
    if (!qp.ok) {
      helpers.sendJson(
        res,
        400,
        { error: scrubDrillText(qp.error, homeDir) || "Invalid query parameters." },
        SAFE_HEADERS,
      );
      return true;
    }

    const parsedRequest = await readAndValidateDrillBody(req, res, helpers);
    if (!parsedRequest) {
      return true;
    }

    try {
      const report = runDrill(parsedRequest, nowFn());
      helpers.sendJson(res, 200, report, SAFE_HEADERS);
    } catch (err) {
      if (err instanceof DrillValidationError) {
        helpers.sendJson(
          res,
          400,
          { error: safeScrubError(err, homeDir, "Invalid drill request.") },
          SAFE_HEADERS,
        );
        return true;
      }
      helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
    }
    return true;
  }

  return {
    listScenarios: () => listDrillScenarios(),
    runDrill,
    getReadinessSummary,
    handleHttpRequest,
  };
}
