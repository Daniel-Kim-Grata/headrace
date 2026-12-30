import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AccountRecord,
  DEFAULT_WORKSPACE_HOURS,
  DEFAULT_WORKSPACE_LIMIT,
  type HeadraceStore,
  type HiveCoordinationStore,
  type HiveMemoryStore,
  type LocalTelemetrySnapshot,
  type WorkspaceContextSummary,
  type WorkspaceHandoffDossier,
  type WorkspacesReport,
  WorkspacesValidationError,
  assertSafeWorkspaceRepoSlug,
  buildWorkspaceHandoffDossier,
  buildWorkspacesReport,
  discoverRecoverableStalledSessions,
  parseWorkspaceHours,
  parseWorkspaceLimit,
  projectSafeWorkspaceContextSummary,
  projectSafeWorkspaceHandoffDossier,
  projectSafeWorkspacesReport,
  scrubWorkspaceText,
} from "@headrace/core";

export interface WorkspacesServiceDeps {
  store: HeadraceStore;
  hiveStore: HiveMemoryStore;
  coordStore: HiveCoordinationStore;
  getAccounts: () => readonly AccountRecord[];
  getLocalTelemetry: (
    atMs: number,
    opts?: { refresh?: boolean; forceRefresh?: boolean; windowHours?: number },
  ) => Promise<LocalTelemetrySnapshot>;
  homeDir?: string;
  radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  antigravityBrainRoots?: string[];
  nowMs?: () => number;
}

export interface WorkspacesHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
}

export interface WorkspaceDetailResponse {
  schemaVersion: 1;
  capturedAt: string;
  hours: number;
  workspace: WorkspaceContextSummary;
}

export interface WorkspacesService {
  listWorkspaces(opts?: {
    hours?: number;
    limit?: number;
    nowMs?: number;
  }): Promise<WorkspacesReport>;
  getWorkspace(
    repo: string,
    opts?: { hours?: number; nowMs?: number },
  ): Promise<WorkspaceDetailResponse | null>;
  getWorkspaceHandoff(
    repo: string,
    opts?: { hours?: number; nowMs?: number },
  ): Promise<WorkspaceHandoffDossier | null>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: WorkspacesHttpHelpers,
  ): Promise<boolean>;
}

const WORKSPACES_BASE_PATH = "/api/workspaces";
const WORKSPACES_PREFIX = "/api/workspaces/";

const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const LIST_QUERY_ALLOWLIST = new Set(["hours", "limit"]);
const DETAIL_QUERY_ALLOWLIST = new Set(["hours"]);
const HANDOFF_QUERY_ALLOWLIST = new Set(["format", "hours"]);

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
  "scanroots",
  "antigravitybrainroots",
]);

const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;
const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key)/i;
const SECRET_KEY_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const HEX_KEY_CHECK_REGEX = /[0-9a-f]{32,}/i;
const UUID_KEY_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

function formatKeyForError(rawKey: string, homeDir: string): string {
  if (
    !SAFE_KEY_DISPLAY_REGEX.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_KEY_CHECK_REGEX.test(rawKey) ||
    HEX_KEY_CHECK_REGEX.test(rawKey) ||
    UUID_KEY_CHECK_REGEX.test(rawKey) ||
    scrubWorkspaceText(rawKey, homeDir) !== rawKey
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
 * Strictly validates BOTH `url.search` and raw `req.url` against an exact per-route
 * query allowlist. Rejects bare `?`, empty segments, malformed `%` encodings,
 * duplicate keys, case-variant duplicate keys, prototype keys, host-path keys, and
 * unknown keys with masked, zero-PII `400` errors.
 */
function parseStrictQueryParams(
  url: URL,
  rawReqUrl: string | undefined,
  allowlist: ReadonlySet<string>,
  homeDir: string,
): { ok: true; params: Map<string, string> } | { ok: false; error: string } {
  const params = new Map<string, string>();
  const seenLowerKeys = new Set<string>();

  if (url.search.length === 0) {
    if (typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
      return { ok: false, error: "Empty query string is not allowed on this endpoint." };
    }
    if (url.searchParams.size > 0) {
      return { ok: false, error: "Unexpected query parameters on this endpoint." };
    }
    return { ok: true, params };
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

    if (!allowlist.has(key)) {
      const allowedList = [...allowlist];
      return {
        ok: false,
        error:
          allowedList.length > 0
            ? `Unknown query parameter ${formatKeyForError(key, homeDir)} is not allowed. Allowed: ${allowedList.join(", ")}.`
            : `Unknown query parameter ${formatKeyForError(key, homeDir)} is not allowed on this endpoint.`,
      };
    }

    params.set(key, decodedVal.value);
  }

  return { ok: true, params };
}

function parseHoursParam(
  params: Map<string, string>,
): { ok: true; hours: number } | { ok: false; error: string } {
  if (!params.has("hours")) {
    return { ok: true, hours: DEFAULT_WORKSPACE_HOURS };
  }
  const raw = params.get("hours") ?? "";
  if (!/^\d+$/.test(raw)) {
    return {
      ok: false,
      error: "Query parameter 'hours' must be an integer between 1 and 720.",
    };
  }
  try {
    return { ok: true, hours: parseWorkspaceHours(raw) };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof WorkspacesValidationError
          ? err.message
          : "Query parameter 'hours' must be an integer between 1 and 720.",
    };
  }
}

function parseLimitParam(
  params: Map<string, string>,
): { ok: true; limit: number } | { ok: false; error: string } {
  if (!params.has("limit")) {
    return { ok: true, limit: DEFAULT_WORKSPACE_LIMIT };
  }
  const raw = params.get("limit") ?? "";
  if (!/^\d+$/.test(raw)) {
    return {
      ok: false,
      error: "Query parameter 'limit' must be an integer between 1 and 100.",
    };
  }
  try {
    return { ok: true, limit: parseWorkspaceLimit(raw) };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof WorkspacesValidationError
          ? err.message
          : "Query parameter 'limit' must be an integer between 1 and 100.",
    };
  }
}

function parseHandoffFormatParam(
  params: Map<string, string>,
): { ok: true; format: "json" | "markdown" } | { ok: false; error: string } {
  if (!params.has("format")) {
    return { ok: true, format: "json" };
  }
  const raw = params.get("format") ?? "";
  if (raw === "json" || raw === "markdown") {
    return { ok: true, format: raw };
  }
  return {
    ok: false,
    error: "Query parameter 'format' must be strictly 'json' or 'markdown'.",
  };
}

function decodeRepoSegment(
  rawSegment: string,
  homeDir: string,
): { ok: true; repo: string } | { ok: false; error: string } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return { ok: false, error: "Malformed URL-encoded repository slug." };
  }
  try {
    return { ok: true, repo: assertSafeWorkspaceRepoSlug(decoded, homeDir) };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof WorkspacesValidationError
          ? scrubWorkspaceText(err.message, homeDir) || "Invalid workspace repository slug."
          : "Invalid workspace repository slug.",
    };
  }
}

function sendMethodNotAllowed(
  res: ServerResponse,
  helpers: WorkspacesHttpHelpers,
  rawMethod: string,
  routeLabel: string,
  homeDir: string,
): void {
  const safeMethod = /^[A-Z]{1,16}$/.test(rawMethod) ? rawMethod : "UNKNOWN";
  if (typeof res.setHeader === "function") {
    res.setHeader("Allow", "GET");
  }
  helpers.sendJson(
    res,
    405,
    {
      error:
        scrubWorkspaceText(
          `Method '${safeMethod}' not allowed on '${routeLabel}'. Use GET.`,
          homeDir,
        ) || "Method not allowed. Use GET.",
    },
    {
      ...SAFE_HEADERS,
      allow: "GET",
    },
  );
}

function sendMarkdownResponse(res: ServerResponse, statusCode: number, markdown: string): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(statusCode, {
    "content-type": "text/markdown; charset=utf-8",
    "content-length": Buffer.byteLength(markdown, "utf8"),
    ...SAFE_HEADERS,
  });
  res.end(markdown);
}

/**
 * Strictly read-only Gateway service backing:
 * - `GET /api/workspaces?hours=24&limit=20`
 * - `GET /api/workspaces/:repo?hours=24`
 * - `GET /api/workspaces/:repo/handoff?format=json|markdown&hours=24`
 *
 * Enforces strict query allowlists, bare `?` rejection, masked & scrubbed 400/404 errors,
 * `405` + `Allow: GET` on non-GET methods, and `Cache-Control: no-store` +
 * `X-Content-Type-Options: nosniff` on every response.
 */
export function createWorkspacesService(deps: WorkspacesServiceDeps): WorkspacesService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? os.homedir();

  const collectRuntimeInputs = async (atMs: number, hours: number) => {
    const accounts = deps.getAccounts();
    let customModels: ReturnType<HeadraceStore["loadCustomModels"]> = {};
    try {
      customModels = deps.store.loadCustomModels();
    } catch {
      customModels = {};
    }
    let observations: ReturnType<HeadraceStore["loadObservations"]> = [];
    try {
      observations = deps.store.loadObservations();
    } catch {
      observations = [];
    }
    const routerOptions = {
      nowMs: atMs,
      observations,
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
    };

    let telemetry: LocalTelemetrySnapshot | undefined;
    try {
      telemetry = await deps.getLocalTelemetry(atMs, { windowHours: hours });
    } catch {
      telemetry = undefined;
    }

    let recoverableStalled: Awaited<
      ReturnType<typeof discoverRecoverableStalledSessions>
    >["stalledSessions"] = [];
    try {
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
      recoverableStalled = discovered.stalledSessions;
    } catch {
      recoverableStalled = [];
    }

    return { accounts, telemetry, recoverableStalled };
  };

  const service: WorkspacesService = {
    async listWorkspaces(opts) {
      const hours = parseWorkspaceHours(opts?.hours);
      const limit = parseWorkspaceLimit(opts?.limit);
      const atMs = opts?.nowMs ?? nowFn();
      const { accounts, telemetry, recoverableStalled } = await collectRuntimeInputs(atMs, hours);
      const report = buildWorkspacesReport({
        store: deps.store,
        hiveStore: deps.hiveStore,
        coordStore: deps.coordStore,
        telemetry,
        accounts,
        recoverableStalled,
        hours,
        limit,
        nowMs: atMs,
        homeDir,
      });
      return projectSafeWorkspacesReport(report, homeDir);
    },

    async getWorkspace(rawRepo, opts) {
      const safeRepo = assertSafeWorkspaceRepoSlug(rawRepo, homeDir);
      const hours = parseWorkspaceHours(opts?.hours);
      const atMs = opts?.nowMs ?? nowFn();
      const { accounts, telemetry, recoverableStalled } = await collectRuntimeInputs(atMs, hours);
      const report = buildWorkspacesReport({
        store: deps.store,
        hiveStore: deps.hiveStore,
        coordStore: deps.coordStore,
        telemetry,
        accounts,
        recoverableStalled,
        repo: safeRepo,
        hours,
        limit: 100,
        nowMs: atMs,
        homeDir,
      });
      const found = report.workspaces.find((w) => w.repo.toLowerCase() === safeRepo.toLowerCase());
      if (!found) return null;
      const safeWorkspace = projectSafeWorkspaceContextSummary(found, homeDir);
      if (!safeWorkspace) return null;
      return {
        schemaVersion: 1,
        capturedAt: report.capturedAt,
        hours: report.hours,
        workspace: safeWorkspace,
      };
    },

    async getWorkspaceHandoff(rawRepo, opts) {
      const safeRepo = assertSafeWorkspaceRepoSlug(rawRepo, homeDir);
      const hours = parseWorkspaceHours(opts?.hours);
      const atMs = opts?.nowMs ?? nowFn();
      const { accounts, telemetry, recoverableStalled } = await collectRuntimeInputs(atMs, hours);
      try {
        const dossier = buildWorkspaceHandoffDossier({
          store: deps.store,
          hiveStore: deps.hiveStore,
          coordStore: deps.coordStore,
          telemetry,
          accounts,
          recoverableStalled,
          repo: safeRepo,
          hours,
          nowMs: atMs,
          homeDir,
        });
        return projectSafeWorkspaceHandoffDossier(dossier, homeDir);
      } catch (err) {
        if (err instanceof Error && err.name === "WorkspacesNotFoundError") {
          return null;
        }
        throw err;
      }
    },

    async handleHttpRequest(req, res, url, helpers) {
      const pathname = url.pathname;
      const isListRoute = pathname === WORKSPACES_BASE_PATH;
      const isSubpath = pathname.startsWith(WORKSPACES_PREFIX);

      if (!isListRoute && !isSubpath) {
        return false;
      }

      const method = (req.method ?? "GET").toUpperCase();

      // 1. GET /api/workspaces
      if (isListRoute) {
        if (method !== "GET") {
          sendMethodNotAllowed(res, helpers, method, WORKSPACES_BASE_PATH, homeDir);
          return true;
        }

        const qp = parseStrictQueryParams(url, req.url, LIST_QUERY_ALLOWLIST, homeDir);
        if (!qp.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubWorkspaceText(qp.error, homeDir) || "Invalid query parameters." },
            SAFE_HEADERS,
          );
          return true;
        }

        const hoursRes = parseHoursParam(qp.params);
        if (!hoursRes.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubWorkspaceText(hoursRes.error, homeDir) || "Invalid 'hours' parameter." },
            SAFE_HEADERS,
          );
          return true;
        }

        const limitRes = parseLimitParam(qp.params);
        if (!limitRes.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubWorkspaceText(limitRes.error, homeDir) || "Invalid 'limit' parameter." },
            SAFE_HEADERS,
          );
          return true;
        }

        try {
          const report = await service.listWorkspaces({
            hours: hoursRes.hours,
            limit: limitRes.limit,
            nowMs: nowFn(),
          });
          helpers.sendJson(res, 200, report, SAFE_HEADERS);
        } catch (err) {
          if (err instanceof WorkspacesValidationError) {
            helpers.sendJson(
              res,
              400,
              { error: scrubWorkspaceText(err.message, homeDir) || "Invalid workspace query." },
              SAFE_HEADERS,
            );
            return true;
          }
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
        }
        return true;
      }

      // 2. Match /api/workspaces/:repo or /api/workspaces/:repo/handoff
      const tail = pathname.slice(WORKSPACES_PREFIX.length);
      const segments = tail.split("/");
      const isDetailRoute = segments.length === 1 && Boolean(segments[0]);
      const isHandoffRoute =
        segments.length === 2 && Boolean(segments[0]) && segments[1] === "handoff";

      if (!isDetailRoute && !isHandoffRoute) {
        helpers.sendJson(
          res,
          404,
          { error: scrubWorkspaceText("Workspace endpoint not found.", homeDir) || "Not found." },
          SAFE_HEADERS,
        );
        return true;
      }

      const routeLabel = isHandoffRoute ? "/api/workspaces/:repo/handoff" : "/api/workspaces/:repo";

      if (method !== "GET") {
        sendMethodNotAllowed(res, helpers, method, routeLabel, homeDir);
        return true;
      }

      const qp = parseStrictQueryParams(
        url,
        req.url,
        isHandoffRoute ? HANDOFF_QUERY_ALLOWLIST : DETAIL_QUERY_ALLOWLIST,
        homeDir,
      );
      if (!qp.ok) {
        helpers.sendJson(
          res,
          400,
          { error: scrubWorkspaceText(qp.error, homeDir) || "Invalid query parameters." },
          SAFE_HEADERS,
        );
        return true;
      }

      const hoursRes = parseHoursParam(qp.params);
      if (!hoursRes.ok) {
        helpers.sendJson(
          res,
          400,
          { error: scrubWorkspaceText(hoursRes.error, homeDir) || "Invalid 'hours' parameter." },
          SAFE_HEADERS,
        );
        return true;
      }

      let handoffFormat: "json" | "markdown" = "json";
      if (isHandoffRoute) {
        const formatRes = parseHandoffFormatParam(qp.params);
        if (!formatRes.ok) {
          helpers.sendJson(
            res,
            400,
            {
              error: scrubWorkspaceText(formatRes.error, homeDir) || "Invalid 'format' parameter.",
            },
            SAFE_HEADERS,
          );
          return true;
        }
        handoffFormat = formatRes.format;
      }

      const repoRes = decodeRepoSegment(segments[0] ?? "", homeDir);
      if (!repoRes.ok) {
        helpers.sendJson(
          res,
          400,
          {
            error:
              scrubWorkspaceText(repoRes.error, homeDir) || "Invalid workspace repository slug.",
          },
          SAFE_HEADERS,
        );
        return true;
      }

      const safeRepo = repoRes.repo;

      try {
        if (isDetailRoute) {
          const detail = await service.getWorkspace(safeRepo, {
            hours: hoursRes.hours,
            nowMs: nowFn(),
          });
          if (!detail) {
            helpers.sendJson(
              res,
              404,
              { error: scrubWorkspaceText(`Workspace '${safeRepo}' not found.`, homeDir) },
              SAFE_HEADERS,
            );
            return true;
          }
          helpers.sendJson(res, 200, detail, SAFE_HEADERS);
          return true;
        }

        // Handoff dossier route
        const dossier = await service.getWorkspaceHandoff(safeRepo, {
          hours: hoursRes.hours,
          nowMs: nowFn(),
        });
        if (!dossier) {
          helpers.sendJson(
            res,
            404,
            { error: scrubWorkspaceText(`Workspace '${safeRepo}' not found.`, homeDir) },
            SAFE_HEADERS,
          );
          return true;
        }

        if (handoffFormat === "markdown") {
          sendMarkdownResponse(res, 200, dossier.markdown);
        } else {
          helpers.sendJson(res, 200, dossier, SAFE_HEADERS);
        }
        return true;
      } catch (err) {
        if (err instanceof WorkspacesValidationError) {
          helpers.sendJson(
            res,
            400,
            { error: scrubWorkspaceText(err.message, homeDir) || "Invalid workspace request." },
            SAFE_HEADERS,
          );
          return true;
        }
        helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
        return true;
      }
    },
  };

  return service;
}
