import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AccountRecord,
  DEFAULT_FORECAST_DAYS,
  type ForecastReport,
  ForecastValidationError,
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  MAX_FORECAST_DAYS,
  MIN_FORECAST_DAYS,
  type PoolRunwayReport,
  type SubscriptionCostOverrideConfig,
  type TelemetryHistoryPoint,
  computeForecastReport,
  computePoolRunwayReport,
  loadSubscriptionCostOverrides,
  parseForecastDays,
  projectSafeForecastReport,
  readTelemetryHistoryPoints,
  scrubForecastText,
} from "@headrace/core";

const FORECAST_ROUTE_PATH = "/api/forecast";
const FORECAST_ROUTE_PREFIX = "/api/forecast/";
const ALLOWED_QUERY_PARAMS = new Set(["days"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "headracehome",
]);

const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;
const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key)/i;
const SECRET_KEY_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const HEX_KEY_CHECK_REGEX = /[0-9a-f]{32,}/i;
const UUID_KEY_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export interface ForecastServiceDeps {
  store: HeadraceStore;
  getAccounts: () => readonly AccountRecord[];
  getLocalTelemetry?: (
    atMs: number,
    opts?: { forceRefresh?: boolean; windowHours?: number },
  ) => Promise<LocalTelemetrySnapshot>;
  homeDir?: string;
  nowMs?: () => number;
}

export interface ForecastHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
}

export interface ForecastService {
  getForecast(opts?: { days?: number; nowMs?: number }): Promise<ForecastReport>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: ForecastHttpHelpers,
  ): Promise<boolean>;
}

function formatKeyForError(rawKey: string, homeDir: string): string {
  if (
    !SAFE_KEY_DISPLAY_REGEX.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_KEY_CHECK_REGEX.test(rawKey) ||
    HEX_KEY_CHECK_REGEX.test(rawKey) ||
    UUID_KEY_CHECK_REGEX.test(rawKey) ||
    scrubForecastText(rawKey, homeDir) !== rawKey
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

function parseForecastQuery(
  url: URL,
  rawReqUrl: string | undefined,
  homeDir: string,
): { ok: true; days: number } | { ok: false; error: string } {
  const values = new Map<string, string>();
  const seenLowerKeys = new Set<string>();

  if (url.search.length === 0) {
    if (typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
      return { ok: false, error: "Empty query string is not allowed on this endpoint." };
    }
    if (url.searchParams.size > 0) {
      return { ok: false, error: "Unexpected query parameters on this endpoint." };
    }
    return { ok: true, days: DEFAULT_FORECAST_DAYS };
  }

  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery.length === 0) {
    return { ok: false, error: "Empty query string is not allowed on this endpoint." };
  }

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
    const lowerKey = key.trim().toLowerCase();

    if (!key.trim()) {
      return { ok: false, error: "Empty query parameter key is not allowed." };
    }
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lowerKey)) {
      return {
        ok: false,
        error: `Forbidden prototype query parameter ${formatKeyForError(key, homeDir)}.`,
      };
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lowerKey)) {
      return {
        ok: false,
        error: `Forbidden host-path query parameter ${formatKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    if (seenLowerKeys.has(lowerKey)) {
      return {
        ok: false,
        error: `Duplicate query parameter ${formatKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    seenLowerKeys.add(lowerKey);

    if (!ALLOWED_QUERY_PARAMS.has(key)) {
      return {
        ok: false,
        error: `Unknown query parameter ${formatKeyForError(key, homeDir)} is not allowed. Allowed: days.`,
      };
    }

    values.set(key, decodedVal.value);
  }

  let days = DEFAULT_FORECAST_DAYS;
  if (values.has("days")) {
    const rawDays = values.get("days") ?? "";
    if (!/^\d+$/.test(rawDays)) {
      return {
        ok: false,
        error: `Query parameter 'days' must be an integer between ${MIN_FORECAST_DAYS} and ${MAX_FORECAST_DAYS}.`,
      };
    }
    try {
      days = parseForecastDays(rawDays);
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof ForecastValidationError || err instanceof Error
            ? err.message
            : `Query parameter 'days' must be an integer between ${MIN_FORECAST_DAYS} and ${MAX_FORECAST_DAYS}.`,
      };
    }
  }

  return { ok: true, days };
}

/**
 * Strictly read-only Gateway service backing `GET /api/forecast?days=7..90`.
 * Enforces strict query allowlist (`days`), `405` + `Allow: GET`, masked & scrubbed
 * HTTP 400 errors, and `Cache-Control: no-store` + `X-Content-Type-Options: nosniff`
 * on every response.
 */
export function createForecastService(deps: ForecastServiceDeps): ForecastService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? os.homedir();

  const getForecast = async (opts?: {
    days?: number;
    nowMs?: number;
  }): Promise<ForecastReport> => {
    const days = parseForecastDays(opts?.days);
    const atMs = opts?.nowMs ?? nowFn();

    let accounts: AccountRecord[] = [];
    try {
      accounts = [...deps.getAccounts()];
    } catch {
      accounts = [];
    }

    let historyPoints: TelemetryHistoryPoint[] = [];
    try {
      const readRes = readTelemetryHistoryPoints(deps.store, {
        days: Math.max(days, 30),
        nowMs: atMs,
      });
      historyPoints = readRes.points;
    } catch {
      historyPoints = [];
    }

    let costOverrides: SubscriptionCostOverrideConfig = {};
    try {
      costOverrides = loadSubscriptionCostOverrides(deps.store);
    } catch {
      costOverrides = {};
    }

    let telemetry: LocalTelemetrySnapshot | undefined;
    if (deps.getLocalTelemetry) {
      try {
        telemetry = await deps.getLocalTelemetry(atMs, {
          windowHours: 24,
          forceRefresh: false,
        });
      } catch {
        telemetry = undefined;
      }
    }

    let runway: PoolRunwayReport | undefined;
    try {
      if (accounts.length > 0 || telemetry) {
        runway = computePoolRunwayReport({
          accounts,
          telemetry,
          nowMs: atMs,
        });
      }
    } catch {
      runway = undefined;
    }

    const report = computeForecastReport({
      days,
      accounts,
      historyPoints,
      telemetry,
      runway,
      costOverrides,
      nowMs: atMs,
      homeDir,
    });

    return projectSafeForecastReport(report, homeDir);
  };

  return {
    getForecast,

    async handleHttpRequest(req, res, url, helpers) {
      const isBaseRoute = url.pathname === FORECAST_ROUTE_PATH;
      const isSubpath = url.pathname.startsWith(FORECAST_ROUTE_PREFIX);
      if (!isBaseRoute && !isSubpath) return false;

      if (isSubpath) {
        helpers.sendJson(res, 404, { error: "Forecast endpoint not found." }, SAFE_HEADERS);
        return true;
      }

      const method = (req.method ?? "GET").toUpperCase();
      if (method !== "GET") {
        if (typeof res.setHeader === "function") {
          res.setHeader("Allow", "GET");
        }
        const safeMethod = /^[A-Z]{1,16}$/.test(method) ? `'${method}'` : "supplied";
        helpers.sendJson(
          res,
          405,
          {
            error:
              scrubForecastText(
                `Method ${safeMethod} not allowed on '${FORECAST_ROUTE_PATH}'. Use GET.`,
                homeDir,
              ) || "Method not allowed. Use GET.",
          },
          {
            ...SAFE_HEADERS,
            allow: "GET",
          },
        );
        return true;
      }

      const queryRes = parseForecastQuery(url, req.url, homeDir);
      if (!queryRes.ok) {
        helpers.sendJson(
          res,
          400,
          {
            error: scrubForecastText(queryRes.error, homeDir) || "Invalid forecast query.",
          },
          SAFE_HEADERS,
        );
        return true;
      }

      try {
        const report = await getForecast({
          days: queryRes.days,
          nowMs: nowFn(),
        });
        helpers.sendJson(res, 200, report, SAFE_HEADERS);
      } catch (err) {
        if (err instanceof ForecastValidationError) {
          helpers.sendJson(
            res,
            400,
            {
              error: scrubForecastText(err.message, homeDir) || "Invalid forecast query.",
            },
            SAFE_HEADERS,
          );
          return true;
        }
        helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
      }
      return true;
    },
  };
}
