import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AccountRecord,
  type AccountTrajectoryForecast,
  CANONICAL_TASK_CLASSES,
  type HeadraceStore,
  type ModelCatalogMatrix,
  ProfileConflictError,
  ProfileValidationError,
  type ProviderKind,
  type QuotaReservationBook,
  type RoutingProfile,
  type TaskClass,
  assertSafeProfileId,
  buildModelCatalogMatrix,
  deleteUserRoutingProfile,
  listRoutingProfiles,
  projectSafeModelCatalogMatrix,
  projectSafeRoutingProfile,
  resolveRoutingProfile,
  saveUserRoutingProfile,
  scrubProfileText,
} from "@headrace/core";

export interface ProfilesServiceDeps {
  store: HeadraceStore;
  getAccounts: () => readonly AccountRecord[];
  getTrajectories?: () => Record<string, AccountTrajectoryForecast>;
  quotaReservations?: QuotaReservationBook;
  homeDir?: string;
  nowMs?: () => number;
}

export interface ProfilesHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export interface ProfilesService {
  getProfile(id: string): RoutingProfile | null;
  listProfiles(): { profiles: RoutingProfile[]; builtinCount: number; userCount: number };
  getCatalog(opts?: {
    taskClass?: TaskClass;
    provider?: ProviderKind;
    availableOnly?: boolean;
    nowMs?: number;
  }): ModelCatalogMatrix;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: ProfilesHttpHelpers,
  ): Promise<boolean>;
}

const CATALOG_ROUTE_PATH = "/api/models/catalog";
const PROFILES_BASE_PATH = "/api/profiles";
const PROFILES_PREFIX = "/api/profiles/";

const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const CATALOG_QUERY_ALLOWLIST = new Set(["taskClass", "provider", "availableOnly"]);
const EMPTY_QUERY_ALLOWLIST = new Set<string>();

const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set(CANONICAL_TASK_CLASSES);
const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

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
const FORBIDDEN_EXEC_KEYS = new Set([
  "command",
  "shell",
  "script",
  "exec",
  "args",
  "env",
  "hook",
  "hooks",
]);

const ALLOWED_PUT_BODY_KEYS = new Set([
  "schemaVersion",
  "id",
  "source",
  "description",
  "preset",
  "taskClass",
  "weight",
  "trustTier",
  "requireZeroDataRetention",
  "preferredProviders",
  "excludedProviders",
  "excludedFamilies",
  "trafficClass",
  "createdAt",
  "updatedAt",
]);

const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;
const SECRET_KEY_CHECK_REGEX =
  /(?<![A-Za-z0-9])(?:hr_|hrgw_|sk-|sk_live_|sk_test_|sk_|rk_|pk_|gh[pousr]_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|hf_|eyJ|acct_|account_|org_|usr_|user_|sub_|cus_|proj_|sess_|workspace_)/i;
const HEX_KEY_CHECK_REGEX = /[0-9a-f]{32,}/i;
const UUID_KEY_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function formatKeyForError(rawKey: string, homeDir?: string): string {
  if (
    !SAFE_KEY_DISPLAY_REGEX.test(rawKey) ||
    SECRET_KEY_CHECK_REGEX.test(rawKey) ||
    HEX_KEY_CHECK_REGEX.test(rawKey) ||
    UUID_KEY_CHECK_REGEX.test(rawKey) ||
    scrubProfileText(rawKey, homeDir) !== rawKey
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
 * Strictly validates both `url.search` and raw `req.url` against an exact per-route
 * query allowlist. Rejects bare `?`, empty segments, malformed `%` encodings,
 * duplicate keys, case-variant duplicate keys, prototype keys, host-path keys, and
 * any unknown keys with `400`.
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

function parseCatalogQuery(
  url: URL,
  rawReqUrl: string | undefined,
  homeDir: string,
):
  | { ok: true; taskClass?: TaskClass; provider?: ProviderKind; availableOnly: boolean }
  | { ok: false; error: string } {
  const qp = parseStrictQueryParams(url, rawReqUrl, CATALOG_QUERY_ALLOWLIST, homeDir);
  if (!qp.ok) return qp;

  let taskClass: TaskClass | undefined;
  if (qp.params.has("taskClass")) {
    const rawTc = qp.params.get("taskClass") ?? "";
    if (!VALID_TASK_CLASSES.has(rawTc as TaskClass)) {
      return {
        ok: false,
        error: `Invalid query parameter 'taskClass'. Expected one of: ${CANONICAL_TASK_CLASSES.join(", ")}.`,
      };
    }
    taskClass = rawTc as TaskClass;
  }

  let provider: ProviderKind | undefined;
  if (qp.params.has("provider")) {
    const rawProv = qp.params.get("provider") ?? "";
    if (!VALID_PROVIDERS.has(rawProv as ProviderKind)) {
      return {
        ok: false,
        error: `Invalid query parameter 'provider'. Expected one of: ${[...VALID_PROVIDERS].join(", ")}.`,
      };
    }
    provider = rawProv as ProviderKind;
  }

  let availableOnly = false;
  if (qp.params.has("availableOnly")) {
    const rawAvail = qp.params.get("availableOnly") ?? "";
    if (rawAvail === "true") {
      availableOnly = true;
    } else if (rawAvail === "false") {
      availableOnly = false;
    } else {
      return {
        ok: false,
        error: "Query parameter 'availableOnly' must be strictly 'true' or 'false'.",
      };
    }
  }

  return {
    ok: true,
    ...(taskClass !== undefined ? { taskClass } : {}),
    ...(provider !== undefined ? { provider } : {}),
    availableOnly,
  };
}

function decodeProfileIdSegment(rawSegment: string, homeDir: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new ProfileValidationError("Malformed URL-encoded profile ID.");
  }
  return assertSafeProfileId(decoded, homeDir);
}

function assertCleanPutProfileBody(
  rawBody: unknown,
  safeId: string,
  homeDir: string,
): Record<string, unknown> {
  if (!isPlainObject(rawBody)) {
    throw new ProfileValidationError("Request body must be a plain JSON object.");
  }

  for (const key of Object.getOwnPropertyNames(rawBody)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new ProfileValidationError(
        `Forbidden prototype key ${formatKeyForError(key, homeDir)} in PUT /api/profiles/:id body.`,
      );
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      throw new ProfileValidationError(
        `Forbidden host-path field ${formatKeyForError(key, homeDir)} in PUT /api/profiles/:id body.`,
      );
    }
    if (FORBIDDEN_EXEC_KEYS.has(lower)) {
      throw new ProfileValidationError(
        `Forbidden execution field ${formatKeyForError(key, homeDir)} in PUT /api/profiles/:id body.`,
      );
    }
    if (!ALLOWED_PUT_BODY_KEYS.has(key)) {
      throw new ProfileValidationError(
        `Unknown field ${formatKeyForError(key, homeDir)} in PUT /api/profiles/:id body.`,
      );
    }
  }

  if (rawBody.id !== undefined && rawBody.id !== safeId) {
    throw new ProfileValidationError(`Body 'id' must match URL profile ID '${safeId}'.`);
  }

  const merged: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(rawBody)) {
    Object.defineProperty(merged, key, {
      value: rawBody[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  Object.defineProperty(merged, "id", {
    value: safeId,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return merged;
}

function sendMethodNotAllowed(
  res: ServerResponse,
  helpers: ProfilesHttpHelpers,
  method: string,
  routeLabel: string,
  allowedMethods: string,
): void {
  if (typeof res.setHeader === "function") {
    res.setHeader("Allow", allowedMethods);
  }
  helpers.sendJson(
    res,
    405,
    { error: `Method '${method}' not allowed for ${routeLabel}. Use ${allowedMethods}.` },
    {
      ...SAFE_HEADERS,
      allow: allowedMethods,
    },
  );
}

function checkAdminAuthorizedOrSend403(
  req: IncomingMessage,
  res: ServerResponse,
  helpers: ProfilesHttpHelpers,
  homeDir: string,
): boolean {
  try {
    helpers.assertAdminAuthorized(req);
    return true;
  } catch (err) {
    const status =
      typeof (err as { statusCode?: unknown })?.statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 403;
    const rawMsg = err instanceof Error ? err.message : "Admin authorization required.";
    helpers.sendJson(
      res,
      status,
      { error: scrubProfileText(rawMsg, homeDir) || "Admin authorization required." },
      SAFE_HEADERS,
    );
    return false;
  }
}

/**
 * Gateway HTTP service backing:
 * - `GET /api/models/catalog` (strict allowlist: `taskClass`, `provider`, `availableOnly`)
 * - `GET /api/profiles`
 * - `GET /api/profiles/:id`
 * - `PUT /api/profiles/:id` (admin-gated `403`, `409` on built-in mutation)
 * - `DELETE /api/profiles/:id` (admin-gated `403`, `409` on built-in deletion)
 */
export function createProfilesService(deps: ProfilesServiceDeps): ProfilesService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? os.homedir();

  const service: ProfilesService = {
    getProfile(id: string): RoutingProfile | null {
      const resolved = resolveRoutingProfile(deps.store, id, homeDir);
      return resolved ? projectSafeRoutingProfile(resolved, homeDir) : null;
    },

    listProfiles(): { profiles: RoutingProfile[]; builtinCount: number; userCount: number } {
      const profiles = listRoutingProfiles(deps.store, homeDir).map((p) =>
        projectSafeRoutingProfile(p, homeDir),
      );
      const builtinCount = profiles.filter((p) => p.source === "builtin").length;
      return {
        profiles,
        builtinCount,
        userCount: profiles.length - builtinCount,
      };
    },

    getCatalog(opts): ModelCatalogMatrix {
      const accounts = [...deps.getAccounts()];
      const customModels = deps.store.loadCustomModels();
      const observations = deps.store.loadObservations();
      const trajectories = deps.getTrajectories?.();
      const matrix = buildModelCatalogMatrix(accounts, {
        ...(opts?.taskClass !== undefined ? { taskClass: opts.taskClass } : {}),
        ...(opts?.provider !== undefined ? { provider: opts.provider } : {}),
        availableOnly: opts?.availableOnly === true,
        observations,
        customModels,
        trajectories,
        quotaReservations: deps.quotaReservations,
        nowMs: opts?.nowMs ?? nowFn(),
        homeDir,
      });
      return projectSafeModelCatalogMatrix(matrix, homeDir);
    },

    async handleHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      helpers: ProfilesHttpHelpers,
    ): Promise<boolean> {
      const pathname = url.pathname;
      const isCatalog = pathname === CATALOG_ROUTE_PATH;
      const isProfilesCollection = pathname === PROFILES_BASE_PATH;
      const isProfilesItem = pathname.startsWith(PROFILES_PREFIX);

      if (!isCatalog && !isProfilesCollection && !isProfilesItem) {
        return false;
      }

      const method = (req.method ?? "GET").toUpperCase();

      // 1. GET /api/models/catalog
      if (isCatalog) {
        if (method !== "GET") {
          sendMethodNotAllowed(res, helpers, method, CATALOG_ROUTE_PATH, "GET");
          return true;
        }
        const query = parseCatalogQuery(url, req.url, homeDir);
        if (!query.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubProfileText(query.error, homeDir) || "Invalid catalog query." },
            SAFE_HEADERS,
          );
          return true;
        }
        try {
          const catalog = service.getCatalog({
            taskClass: query.taskClass,
            provider: query.provider,
            availableOnly: query.availableOnly,
            nowMs: nowFn(),
          });
          helpers.sendJson(res, 200, catalog, SAFE_HEADERS);
        } catch (err) {
          if (err instanceof ProfileValidationError) {
            helpers.sendJson(
              res,
              400,
              { error: scrubProfileText(err.message, homeDir) || "Invalid catalog query." },
              SAFE_HEADERS,
            );
            return true;
          }
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
        }
        return true;
      }

      // 2. GET /api/profiles
      if (isProfilesCollection) {
        if (method !== "GET") {
          sendMethodNotAllowed(res, helpers, method, PROFILES_BASE_PATH, "GET");
          return true;
        }
        const query = parseStrictQueryParams(url, req.url, EMPTY_QUERY_ALLOWLIST, homeDir);
        if (!query.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubProfileText(query.error, homeDir) || "Invalid query string." },
            SAFE_HEADERS,
          );
          return true;
        }
        try {
          helpers.sendJson(res, 200, service.listProfiles(), SAFE_HEADERS);
        } catch {
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
        }
        return true;
      }

      // 3. GET / PUT / DELETE /api/profiles/:id
      const tail = pathname.slice(PROFILES_PREFIX.length);
      const segments = tail.split("/");
      if (segments.length !== 1 || !segments[0]) {
        helpers.sendJson(
          res,
          404,
          { error: scrubProfileText(`Not found: ${method} ${pathname}`, homeDir) || "Not found." },
          SAFE_HEADERS,
        );
        return true;
      }

      const rawIdSegment = segments[0];

      if (method !== "GET" && method !== "PUT" && method !== "DELETE") {
        sendMethodNotAllowed(res, helpers, method, "/api/profiles/:id", "GET, PUT, DELETE");
        return true;
      }

      if (method === "GET") {
        const query = parseStrictQueryParams(url, req.url, EMPTY_QUERY_ALLOWLIST, homeDir);
        if (!query.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubProfileText(query.error, homeDir) || "Invalid query string." },
            SAFE_HEADERS,
          );
          return true;
        }
        let safeId: string;
        try {
          safeId = decodeProfileIdSegment(rawIdSegment, homeDir);
        } catch (err) {
          helpers.sendJson(
            res,
            400,
            {
              error:
                err instanceof Error
                  ? scrubProfileText(err.message, homeDir) || "Invalid profile ID."
                  : "Invalid profile ID.",
            },
            SAFE_HEADERS,
          );
          return true;
        }
        try {
          const profile = service.getProfile(safeId);
          if (!profile) {
            helpers.sendJson(
              res,
              404,
              { error: `Routing profile '${safeId}' not found.` },
              SAFE_HEADERS,
            );
            return true;
          }
          helpers.sendJson(res, 200, { profile }, SAFE_HEADERS);
        } catch {
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
        }
        return true;
      }

      if (method === "PUT") {
        // Fail-closed admin check MUST execute BEFORE query, ID, or body parsing.
        if (!checkAdminAuthorizedOrSend403(req, res, helpers, homeDir)) {
          return true;
        }

        const query = parseStrictQueryParams(url, req.url, EMPTY_QUERY_ALLOWLIST, homeDir);
        if (!query.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubProfileText(query.error, homeDir) || "Invalid query string." },
            SAFE_HEADERS,
          );
          return true;
        }

        let safeId: string;
        try {
          safeId = decodeProfileIdSegment(rawIdSegment, homeDir);
        } catch (err) {
          helpers.sendJson(
            res,
            400,
            {
              error:
                err instanceof Error
                  ? scrubProfileText(err.message, homeDir) || "Invalid profile ID."
                  : "Invalid profile ID.",
            },
            SAFE_HEADERS,
          );
          return true;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await helpers.readJsonBody(req);
        } catch (err) {
          const status =
            typeof (err as { statusCode?: unknown })?.statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 400;
          const msg =
            status < 500 && err instanceof Error
              ? scrubProfileText(err.message, homeDir) || "Invalid JSON body."
              : "Internal server error.";
          helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
          return true;
        }

        try {
          const payload = assertCleanPutProfileBody(rawBody, safeId, homeDir);
          const saved = await saveUserRoutingProfile(deps.store, payload, nowFn(), homeDir);
          helpers.sendJson(
            res,
            200,
            { profile: projectSafeRoutingProfile(saved, homeDir) },
            SAFE_HEADERS,
          );
        } catch (err) {
          if (err instanceof ProfileConflictError) {
            helpers.sendJson(
              res,
              409,
              { error: scrubProfileText(err.message, homeDir) || "Profile conflict." },
              SAFE_HEADERS,
            );
            return true;
          }
          if (err instanceof ProfileValidationError) {
            helpers.sendJson(
              res,
              400,
              { error: scrubProfileText(err.message, homeDir) || "Invalid routing profile." },
              SAFE_HEADERS,
            );
            return true;
          }
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
        }
        return true;
      }

      // DELETE /api/profiles/:id — fail-closed admin check FIRST.
      if (!checkAdminAuthorizedOrSend403(req, res, helpers, homeDir)) {
        return true;
      }

      const query = parseStrictQueryParams(url, req.url, EMPTY_QUERY_ALLOWLIST, homeDir);
      if (!query.ok) {
        helpers.sendJson(
          res,
          400,
          { error: scrubProfileText(query.error, homeDir) || "Invalid query string." },
          SAFE_HEADERS,
        );
        return true;
      }

      let safeId: string;
      try {
        safeId = decodeProfileIdSegment(rawIdSegment, homeDir);
      } catch (err) {
        helpers.sendJson(
          res,
          400,
          {
            error:
              err instanceof Error
                ? scrubProfileText(err.message, homeDir) || "Invalid profile ID."
                : "Invalid profile ID.",
          },
          SAFE_HEADERS,
        );
        return true;
      }

      try {
        const result = await deleteUserRoutingProfile(deps.store, safeId, nowFn(), homeDir);
        if (!result.deleted) {
          helpers.sendJson(
            res,
            404,
            { error: `Routing profile '${safeId}' not found.` },
            SAFE_HEADERS,
          );
          return true;
        }
        helpers.sendJson(res, 200, { deleted: true, id: safeId }, SAFE_HEADERS);
      } catch (err) {
        if (err instanceof ProfileConflictError) {
          helpers.sendJson(
            res,
            409,
            { error: scrubProfileText(err.message, homeDir) || "Profile conflict." },
            SAFE_HEADERS,
          );
          return true;
        }
        if (err instanceof ProfileValidationError) {
          helpers.sendJson(
            res,
            400,
            { error: scrubProfileText(err.message, homeDir) || "Invalid profile ID." },
            SAFE_HEADERS,
          );
          return true;
        }
        helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
      }
      return true;
    },
  };

  return service;
}
