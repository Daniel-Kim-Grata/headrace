import type http from "node:http";
import os from "node:os";
import {
  type AccountRecord,
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  SessionsValidationError,
  type UnifiedSessionRecord,
  type UnifiedSessionsFilter,
  type UnifiedSessionsReport,
  assertSafeSessionFilter,
  assertSafeUnifiedSessionId,
  buildUnifiedSessionsReport,
  discoverRecoverableStalledSessions,
  projectSafeUnifiedSessionsReport,
} from "@headrace/core";

const LIST_ALLOWED_QUERY_PARAMS = new Set(["status", "repo", "tool", "refresh"]);
const DETAIL_ALLOWED_QUERY_PARAMS = new Set(["refresh"]);
const HOSTILE_QUERY_PARAMS = new Set([
  "cwd",
  "home",
  "path",
  "homeDir",
  "workspacePath",
  "repoDir",
  "configDir",
  "headraceHome",
  "scanRoots",
  "antigravityBrainRoots",
  "__proto__",
  "constructor",
  "prototype",
]);

const DETAIL_PATH_REGEX = /^\/api\/sessions\/([^/]+)$/;

const SAFE_READ_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export interface SessionsServiceDeps {
  store: HeadraceStore;
  getAccounts: () => readonly AccountRecord[];
  getLocalTelemetry: (
    nowMs: number,
    opts?: { refresh?: boolean; forceRefresh?: boolean; windowHours?: number },
  ) => Promise<LocalTelemetrySnapshot>;
  homeDir?: string;
  radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  antigravityBrainRoots?: string[];
  nowMs?: () => number;
}

export interface SessionsHttpHelpers {
  sendJson: (
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
}

export interface SessionsService {
  listSessions(opts?: {
    filter?: UnifiedSessionsFilter;
    refresh?: boolean;
    nowMs?: number;
  }): Promise<UnifiedSessionsReport>;
  getSession(
    sessionId: string,
    opts?: { refresh?: boolean; nowMs?: number },
  ): Promise<{ capturedAt: string; session: UnifiedSessionRecord } | null>;
  handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    helpers: SessionsHttpHelpers,
  ): Promise<boolean>;
}

function validateQueryParams(
  searchParams: URLSearchParams,
  allowedParams: ReadonlySet<string>,
): { ok: true; values: Map<string, string> } | { ok: false; error: string } {
  const seenKeys = new Set<string>();
  const values = new Map<string, string>();

  for (const key of searchParams.keys()) {
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    if (searchParams.getAll(key).length > 1) {
      return { ok: false, error: `Duplicate query parameter '${key}' is not allowed.` };
    }
    if (HOSTILE_QUERY_PARAMS.has(key)) {
      return { ok: false, error: `Query parameter '${key}' is not allowed.` };
    }
    if (!allowedParams.has(key)) {
      return { ok: false, error: `Unknown query parameter '${key}'.` };
    }
    values.set(key, searchParams.get(key) ?? "");
  }

  return { ok: true, values };
}

function parseRefreshFlag(
  raw: string | undefined,
): { ok: true; refresh: boolean } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, refresh: false };
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return { ok: true, refresh: true };
  if (normalized === "0" || normalized === "false") return { ok: true, refresh: false };
  return {
    ok: false,
    error: "Query parameter 'refresh' must be '1', '0', 'true', or 'false'.",
  };
}

/**
 * Strictly read-only Gateway service backing:
 * - `GET /api/sessions?status=all|active|stalled&repo=<name>&tool=<tool>&refresh=1`
 * - `GET /api/sessions/:id`
 * Rejects duplicate, unknown, and host-path/prototype query parameters with `400`,
 * enforces `405` + `Allow: GET` on non-GET methods, and sets `Cache-Control: no-store`
 * and `X-Content-Type-Options: nosniff` on every response.
 */
export function createSessionsService(deps: SessionsServiceDeps): SessionsService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? os.homedir();

  const buildReport = async (opts?: {
    filter?: UnifiedSessionsFilter;
    refresh?: boolean;
    nowMs?: number;
  }): Promise<UnifiedSessionsReport> => {
    const atMs = opts?.nowMs ?? nowFn();
    const refresh = opts?.refresh === true;
    const accounts = deps.getAccounts();
    const customModels = deps.store.loadCustomModels();
    const routerOptions = {
      nowMs: atMs,
      observations: deps.store.loadObservations(),
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
    };

    const telemetry = await deps.getLocalTelemetry(atMs, {
      refresh,
      forceRefresh: refresh,
    });

    const discovered = await discoverRecoverableStalledSessions({
      pool: [...accounts],
      telemetry,
      homeDir,
      scanRoots: deps.radarScanRoots,
      antigravityBrainRoots: deps.antigravityBrainRoots,
      preset: "drain_first",
      routerOptions,
      nowMs: atMs,
    });

    const report = buildUnifiedSessionsReport({
      telemetry,
      accounts,
      recoverableStalled: discovered.stalledSessions,
      filter: opts?.filter,
      nowMs: atMs,
      homeDir,
      preset: "drain_first",
      routerOptions,
    });

    return projectSafeUnifiedSessionsReport(report, homeDir);
  };

  const service: SessionsService = {
    async listSessions(opts) {
      return buildReport(opts);
    },

    async getSession(rawSessionId, opts) {
      const safeId = assertSafeUnifiedSessionId(rawSessionId);
      const report = await buildReport({
        filter: { status: "all" },
        refresh: opts?.refresh,
        nowMs: opts?.nowMs,
      });
      const session = report.sessions.find((s) => s.sessionId === safeId);
      if (!session) return null;
      return {
        capturedAt: report.capturedAt,
        session,
      };
    },

    async handleHttpRequest(req, res, url, helpers) {
      // Never hijack `/api/sessions/handoff` owned by HandoffService.
      if (url.pathname === "/api/sessions/handoff") {
        return false;
      }

      const isListRoute = url.pathname === "/api/sessions";
      const detailMatch = isListRoute ? null : DETAIL_PATH_REGEX.exec(url.pathname);
      if (!isListRoute && !detailMatch) {
        return false;
      }

      const method = (req.method ?? "GET").toUpperCase();
      if (method !== "GET") {
        helpers.sendJson(
          res,
          405,
          { error: `Method '${method}' not allowed on '${url.pathname}'. Use GET.` },
          {
            ...SAFE_READ_HEADERS,
            allow: "GET",
          },
        );
        return true;
      }

      if (isListRoute) {
        const qp = validateQueryParams(url.searchParams, LIST_ALLOWED_QUERY_PARAMS);
        if (!qp.ok) {
          helpers.sendJson(res, 400, { error: qp.error }, SAFE_READ_HEADERS);
          return true;
        }

        const refreshRes = parseRefreshFlag(qp.values.get("refresh"));
        if (!refreshRes.ok) {
          helpers.sendJson(res, 400, { error: refreshRes.error }, SAFE_READ_HEADERS);
          return true;
        }

        let filter: UnifiedSessionsFilter;
        try {
          filter = assertSafeSessionFilter({
            ...(qp.values.has("status") ? { status: qp.values.get("status") } : {}),
            ...(qp.values.has("tool") ? { tool: qp.values.get("tool") } : {}),
            ...(qp.values.has("repo") ? { repo: qp.values.get("repo") } : {}),
          });
        } catch (err) {
          helpers.sendJson(
            res,
            400,
            {
              error:
                err instanceof SessionsValidationError || err instanceof Error
                  ? err.message
                  : "Invalid sessions query filter.",
            },
            SAFE_READ_HEADERS,
          );
          return true;
        }

        const report = await service.listSessions({
          filter,
          refresh: refreshRes.refresh,
          nowMs: nowFn(),
        });
        helpers.sendJson(res, 200, report, SAFE_READ_HEADERS);
        return true;
      }

      // Detail endpoint: GET /api/sessions/:id
      const qp = validateQueryParams(url.searchParams, DETAIL_ALLOWED_QUERY_PARAMS);
      if (!qp.ok) {
        helpers.sendJson(res, 400, { error: qp.error }, SAFE_READ_HEADERS);
        return true;
      }

      const refreshRes = parseRefreshFlag(qp.values.get("refresh"));
      if (!refreshRes.ok) {
        helpers.sendJson(res, 400, { error: refreshRes.error }, SAFE_READ_HEADERS);
        return true;
      }

      let decodedId: string;
      try {
        decodedId = decodeURIComponent(detailMatch?.[1] ?? "");
      } catch {
        helpers.sendJson(
          res,
          400,
          { error: "Invalid URL encoding in session ID." },
          SAFE_READ_HEADERS,
        );
        return true;
      }

      let safeId: string;
      try {
        safeId = assertSafeUnifiedSessionId(decodedId);
      } catch (err) {
        helpers.sendJson(
          res,
          400,
          {
            error:
              err instanceof SessionsValidationError || err instanceof Error
                ? err.message
                : "Invalid session ID.",
          },
          SAFE_READ_HEADERS,
        );
        return true;
      }

      const found = await service.getSession(safeId, {
        refresh: refreshRes.refresh,
        nowMs: nowFn(),
      });
      if (!found) {
        helpers.sendJson(res, 404, { error: `Session '${safeId}' not found.` }, SAFE_READ_HEADERS);
        return true;
      }

      helpers.sendJson(res, 200, found, SAFE_READ_HEADERS);
      return true;
    },
  };

  return service;
}
