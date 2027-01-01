import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AuditEntry,
  DEFAULT_EFFICIENCY_HOURS,
  type EfficiencyReport,
  EfficiencyValidationError,
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  type ModelSpec,
  type SpilloverLedgerEntry,
  type StickyRoutingWindowStats,
  computeEfficiencyReport,
  parseEfficiencyHours,
  projectSafeEfficiencyReport,
} from "@headrace/core";

const EFFICIENCY_ROUTE_PATH = "/api/efficiency";
const ALLOWED_QUERY_PARAMS = new Set(["hours", "refresh"]);
const FORBIDDEN_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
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

const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export interface EfficiencyServiceDeps {
  store: HeadraceStore;
  getLocalTelemetry: (
    atMs: number,
    opts?: { forceRefresh?: boolean; windowHours?: number },
  ) => Promise<LocalTelemetrySnapshot>;
  getStickyRoutingSnapshot: () => StickyRoutingWindowStats;
  homeDir?: string;
  nowMs?: () => number;
}

export interface EfficiencyHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
}

export interface EfficiencyService {
  getEfficiencyReport(opts?: {
    hours?: number;
    refresh?: boolean;
    nowMs?: number;
  }): Promise<EfficiencyReport>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: EfficiencyHttpHelpers,
  ): Promise<boolean>;
}

function formatKeyForError(key: string): string {
  return SAFE_KEY_DISPLAY_REGEX.test(key) ? `'${key}'` : "supplied";
}

function decodeQueryComponentStrict(raw: string): { ok: true; value: string } | { ok: false } {
  try {
    return { ok: true, value: decodeURIComponent(raw.replace(/\+/g, " ")) };
  } catch {
    return { ok: false };
  }
}

function parseEfficiencyQuery(
  url: URL,
  rawReqUrl?: string,
): { ok: true; hours: number; refresh: boolean } | { ok: false; error: string } {
  const values = new Map<string, string>();
  const seenLowerKeys = new Set<string>();

  if (url.search.length === 0 && typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
    return { ok: false, error: "Empty query parameter segment is not allowed." };
  }

  if (url.search.length > 0) {
    const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
    const segments = rawQuery.split("&");

    for (const segment of segments) {
      if (segment.length === 0) {
        return { ok: false, error: "Empty query parameter segment is not allowed." };
      }

      const eqIdx = segment.indexOf("=");
      const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment;
      const rawVal = eqIdx >= 0 ? segment.slice(eqIdx + 1) : "";

      const decodedKeyRes = decodeQueryComponentStrict(rawKey);
      const decodedValRes = decodeQueryComponentStrict(rawVal);
      if (!decodedKeyRes.ok || !decodedValRes.ok) {
        return { ok: false, error: "Malformed percent-encoding in query string." };
      }

      const key = decodedKeyRes.value;
      const lowerKey = key.trim().toLowerCase();

      if (!key) {
        return { ok: false, error: "Empty query parameter key is not allowed." };
      }
      if (FORBIDDEN_PROTOTYPE_KEYS.has(key) || FORBIDDEN_PROTOTYPE_KEYS.has(lowerKey)) {
        return {
          ok: false,
          error: `Forbidden prototype query parameter ${formatKeyForError(key)}.`,
        };
      }
      if (FORBIDDEN_HOST_PATH_KEYS.has(lowerKey)) {
        return {
          ok: false,
          error: `Forbidden host-path query parameter ${formatKeyForError(key)} is not allowed.`,
        };
      }
      if (seenLowerKeys.has(lowerKey)) {
        return {
          ok: false,
          error: `Duplicate query parameter ${formatKeyForError(key)} is not allowed.`,
        };
      }
      seenLowerKeys.add(lowerKey);

      if (!ALLOWED_QUERY_PARAMS.has(key)) {
        return {
          ok: false,
          error: `Unknown query parameter ${formatKeyForError(key)} is not allowed. Allowed: hours, refresh.`,
        };
      }

      values.set(key, decodedValRes.value);
    }
  }

  let hours = DEFAULT_EFFICIENCY_HOURS;
  if (values.has("hours")) {
    const rawHours = values.get("hours") ?? "";
    if (!/^\d+$/.test(rawHours)) {
      return {
        ok: false,
        error: "Query parameter 'hours' must be an integer between 1 and 720.",
      };
    }
    try {
      hours = parseEfficiencyHours(rawHours);
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof EfficiencyValidationError || err instanceof Error
            ? err.message
            : "Query parameter 'hours' must be an integer between 1 and 720.",
      };
    }
  }

  let refresh = false;
  if (values.has("refresh")) {
    const rawRefresh = values.get("refresh") ?? "";
    if (rawRefresh === "1" || rawRefresh.toLowerCase() === "true") {
      refresh = true;
    } else if (rawRefresh === "0" || rawRefresh.toLowerCase() === "false") {
      refresh = false;
    } else {
      return {
        ok: false,
        error: "Query parameter 'refresh' must be '1', '0', 'true', or 'false'.",
      };
    }
  }

  return { ok: true, hours, refresh };
}

function* safeIterateLedgerEntries(store: HeadraceStore): Generator<SpilloverLedgerEntry> {
  try {
    for (const entry of store.iterateLedgerEntries()) {
      yield entry;
    }
  } catch {
    // Degrade gracefully if ledger file is unreadable or missing.
  }
}

/**
 * Strictly read-only Gateway service backing `GET /api/efficiency?hours=24&refresh=0|1`.
 * Enforces strict query allowlist (`hours`, `refresh`), `405` + `Allow: GET`, and
 * `Cache-Control: no-store` + `X-Content-Type-Options: nosniff` on every response.
 */
export function createEfficiencyService(deps: EfficiencyServiceDeps): EfficiencyService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? os.homedir();

  const getEfficiencyReport = async (opts?: {
    hours?: number;
    refresh?: boolean;
    nowMs?: number;
  }): Promise<EfficiencyReport> => {
    const hours = parseEfficiencyHours(opts?.hours);
    const refresh = opts?.refresh === true;
    const atMs = opts?.nowMs ?? nowFn();

    let telemetry: LocalTelemetrySnapshot | undefined;
    try {
      telemetry = await deps.getLocalTelemetry(atMs, {
        windowHours: hours,
        forceRefresh: refresh,
      });
    } catch {
      telemetry = undefined;
    }

    let auditEntries: AuditEntry[] = [];
    try {
      auditEntries = deps.store.readRecentAudit(500);
    } catch {
      auditEntries = [];
    }

    let customModels: Record<string, ModelSpec> | undefined;
    try {
      customModels = deps.store.loadCustomModels().models;
    } catch {
      customModels = undefined;
    }

    const stickySnapshot = deps.getStickyRoutingSnapshot();
    const report = computeEfficiencyReport({
      hours,
      telemetry,
      ledgerEntries: safeIterateLedgerEntries(deps.store),
      auditEntries,
      stickySnapshot,
      customModels,
      nowMs: atMs,
      homeDir,
    });

    return projectSafeEfficiencyReport(report, homeDir);
  };

  return {
    getEfficiencyReport,

    async handleHttpRequest(req, res, url, helpers) {
      if (url.pathname !== EFFICIENCY_ROUTE_PATH) return false;

      const method = (req.method ?? "GET").toUpperCase();
      if (method !== "GET") {
        helpers.sendJson(
          res,
          405,
          { error: `Method '${method}' not allowed on '${EFFICIENCY_ROUTE_PATH}'. Use GET.` },
          {
            ...SAFE_HEADERS,
            allow: "GET",
          },
        );
        return true;
      }

      const queryRes = parseEfficiencyQuery(url, req.url);
      if (!queryRes.ok) {
        helpers.sendJson(res, 400, { error: queryRes.error }, SAFE_HEADERS);
        return true;
      }

      const report = await getEfficiencyReport({
        hours: queryRes.hours,
        refresh: queryRes.refresh,
        nowMs: nowFn(),
      });
      helpers.sendJson(res, 200, report, SAFE_HEADERS);
      return true;
    },
  };
}
