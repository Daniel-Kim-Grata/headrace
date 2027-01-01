import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AccountRecord,
  type AutopilotCalibrationPreview,
  type AutopilotConfig,
  type AutopilotConfigPatch,
  type AutopilotPersistedState,
  type AutopilotTickResult,
  AutopilotValidationError,
  type HeadraceStore,
  type ResetWindowRecommendation,
  buildResetWindowRecommendations,
  computeAutopilotCalibrationPreview,
  evaluateAutopilotTick,
  loadAutopilotDocument,
  projectSafeAutopilotDocument,
  projectSafeAutopilotResult,
  projectSafeResetRecommendations,
  resetAutopilotConfig,
  saveAutopilotConfig,
  validateAutopilotConfig,
} from "@headrace/core";

export interface AutopilotServiceDeps {
  store: HeadraceStore;
  getAccounts: () => readonly AccountRecord[];
  homeDir?: string;
  nowMs?: () => number;
}

export interface AutopilotHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export interface AutopilotStatusPayload {
  config: AutopilotConfig;
  state: AutopilotPersistedState;
  recommendations: ResetWindowRecommendation[];
  calibrationPreview?: AutopilotCalibrationPreview;
}

export interface AutopilotService {
  onAutoSyncTick(accounts: readonly AccountRecord[], nowMs?: number): Promise<AutopilotTickResult>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: AutopilotHttpHelpers,
  ): Promise<boolean>;
}

const AUTOPILOT_BASE_PATH = "/api/autopilot";
const AUTOPILOT_RUN_PATH = "/api/autopilot/run";

const SAFE_RESPONSE_HEADERS: Record<string, string> = {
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
  "headracehome",
]);

const ALLOWED_PUT_BODY_KEYS = new Set([
  "mode",
  "autoCalibrateEnabled",
  "resetAlertsEnabled",
  "minNewLedgerSamples",
  "calibrateCooldownHours",
  "maxAutoDriftPct",
]);

const ALLOWED_RUN_BODY_KEYS = new Set(["dryRun"]);
const VALID_PUT_MODES = new Set<"merge" | "replace" | "reset">(["merge", "replace", "reset"]);
const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function formatSafeKeyLabel(rawKey: string): string {
  return SAFE_KEY_DISPLAY_REGEX.test(rawKey) ? `'${rawKey}'` : "supplied";
}

/**
 * Strictly validates raw `url.search` against an empty query allowlist.
 * Rejects empty segments, malformed `%` encodings, duplicates / case-variant duplicates,
 * prototype keys, host-path keys, and all unknown parameters with `400`.
 */
function validateEmptyQueryParams(
  url: URL,
  rawReqUrl?: string,
): { ok: true } | { ok: false; error: string } {
  if (!url.search) {
    if (typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
      return { ok: false, error: "Empty query string is not allowed on this endpoint." };
    }
    if (url.searchParams.size > 0) {
      return { ok: false, error: "Query parameters are not allowed on this endpoint." };
    }
    return { ok: true };
  }

  const rawQuery = url.search.slice(1);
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

    let decodedKey: string;
    try {
      decodedKey = decodeURIComponent(rawKey.replace(/\+/g, " "));
      decodeURIComponent(rawVal.replace(/\+/g, " "));
    } catch {
      return { ok: false, error: "Malformed percent-encoding in query string." };
    }

    const trimmed = decodedKey.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed) {
      return { ok: false, error: "Empty query parameter key is not allowed." };
    }
    if (FORBIDDEN_PROTO_KEYS.has(decodedKey) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden prototype query parameter ${formatSafeKeyLabel(decodedKey)}.`,
      };
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden host-path query parameter ${formatSafeKeyLabel(decodedKey)} is not allowed.`,
      };
    }
    if (seenLowerKeys.has(lower)) {
      return {
        ok: false,
        error: `Duplicate query parameter ${formatSafeKeyLabel(decodedKey)} is not allowed.`,
      };
    }
    seenLowerKeys.add(lower);
    if (firstUnknownKey === null) {
      firstUnknownKey = decodedKey;
    }
  }

  return {
    ok: false,
    error:
      firstUnknownKey !== null
        ? `Unknown query parameter ${formatSafeKeyLabel(firstUnknownKey)} is not allowed on this endpoint.`
        : "Query parameters are not allowed on this endpoint.",
  };
}

function assertCleanBodyKeys(
  raw: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  contextLabel: string,
): void {
  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new AutopilotValidationError(
        `Forbidden prototype key ${formatSafeKeyLabel(key)} in ${contextLabel}.`,
      );
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      throw new AutopilotValidationError(
        `Forbidden host-path field ${formatSafeKeyLabel(key)} in ${contextLabel}.`,
      );
    }
    if (!allowedKeys.has(key)) {
      throw new AutopilotValidationError(
        `Unknown field ${formatSafeKeyLabel(key)} in ${contextLabel}. Allowed fields: ${[...allowedKeys].join(", ")}.`,
      );
    }
  }
}

function parsePutAutopilotBody(raw: unknown): {
  mode: "merge" | "replace" | "reset";
  patch: AutopilotConfigPatch;
} {
  if (!isPlainObject(raw)) {
    throw new AutopilotValidationError("Request body must be a plain JSON object.");
  }
  assertCleanBodyKeys(raw, ALLOWED_PUT_BODY_KEYS, "PUT /api/autopilot body");

  let mode: "merge" | "replace" | "reset" = "merge";
  if (raw.mode !== undefined) {
    if (
      typeof raw.mode !== "string" ||
      !VALID_PUT_MODES.has(raw.mode as "merge" | "replace" | "reset")
    ) {
      throw new AutopilotValidationError("Invalid 'mode': expected one of merge, replace, reset.");
    }
    mode = raw.mode as "merge" | "replace" | "reset";
  }

  const patch: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (key === "mode") continue;
    patch[key] = raw[key];
  }

  if (mode === "reset" && Object.keys(patch).length > 0) {
    throw new AutopilotValidationError(
      'Mode "reset" cannot be combined with configuration fields; send {"mode":"reset"} only.',
    );
  }

  // Validate any supplied config fields strictly.
  validateAutopilotConfig(patch, { mode: mode === "replace" ? "replace" : "merge" });

  return {
    mode,
    patch: patch as AutopilotConfigPatch,
  };
}

function parseRunAutopilotBody(raw: unknown): { dryRun: boolean } {
  if (!isPlainObject(raw)) {
    throw new AutopilotValidationError("Request body must be a plain JSON object.");
  }
  assertCleanBodyKeys(raw, ALLOWED_RUN_BODY_KEYS, "POST /api/autopilot/run body");

  if (raw.dryRun !== undefined && typeof raw.dryRun !== "boolean") {
    throw new AutopilotValidationError("Field 'dryRun' must be a boolean.");
  }
  return { dryRun: raw.dryRun === true };
}

function getFreshRecentTransitions(
  state: AutopilotPersistedState,
): AutopilotPersistedState["recentResetTransitions"] {
  if (!state.lastTickAt || state.recentResetTransitions.length === 0) return [];
  return state.recentResetTransitions.filter((t) => t.detectedAt === state.lastTickAt);
}

/**
 * Gateway HTTP + Auto-Sync service backing:
 * - `GET /api/autopilot` (read-only status + recommendations + calibration preview)
 * - `PUT /api/autopilot` (admin-authorized config update/reset)
 * - `POST /api/autopilot/run` (admin-authorized single-flight autopilot tick, optional `{ dryRun }`)
 * - `onAutoSyncTick(accounts, nowMs)` (single-flight background hook from `autoSyncNow()`)
 */
export function createAutopilotService(deps: AutopilotServiceDeps): AutopilotService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? os.homedir();

  // Single-flight promise for mutating ticks (onAutoSyncTick + live POST /api/autopilot/run).
  let inFlightTick: Promise<AutopilotTickResult> | null = null;

  const launchSerializedMutatingTick = async (
    accounts: readonly AccountRecord[],
    tickNowMs: number,
  ): Promise<AutopilotTickResult> => {
    while (inFlightTick !== null) {
      await inFlightTick.catch(() => {});
    }
    const tickPromise = evaluateAutopilotTick(deps.store, accounts, {
      dryRun: false,
      nowMs: tickNowMs,
      homeDir,
    }).finally(() => {
      if (inFlightTick === tickPromise) {
        inFlightTick = null;
      }
    });
    inFlightTick = tickPromise;
    return tickPromise;
  };

  const service: AutopilotService = {
    async onAutoSyncTick(
      accounts: readonly AccountRecord[],
      nowMs?: number,
    ): Promise<AutopilotTickResult> {
      // Single-flight coalesce concurrent auto-sync ticks onto any already-running tick.
      if (inFlightTick !== null) {
        return inFlightTick;
      }
      const tickNowMs = nowMs ?? nowFn();
      const tickPromise = evaluateAutopilotTick(deps.store, accounts, {
        dryRun: false,
        nowMs: tickNowMs,
        homeDir,
      }).finally(() => {
        if (inFlightTick === tickPromise) {
          inFlightTick = null;
        }
      });
      inFlightTick = tickPromise;
      return tickPromise;
    },

    async handleHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      helpers: AutopilotHttpHelpers,
    ): Promise<boolean> {
      const pathname = url.pathname;
      if (pathname !== AUTOPILOT_BASE_PATH && pathname !== AUTOPILOT_RUN_PATH) {
        return false;
      }

      const method = (req.method ?? "GET").toUpperCase();

      if (pathname === AUTOPILOT_BASE_PATH) {
        if (method !== "GET" && method !== "PUT") {
          if (typeof res.setHeader === "function") {
            res.setHeader("Allow", "GET, PUT");
          }
          helpers.sendJson(
            res,
            405,
            { error: `Method '${method}' not allowed for ${AUTOPILOT_BASE_PATH}. Use GET or PUT.` },
            { ...SAFE_RESPONSE_HEADERS, allow: "GET, PUT" },
          );
          return true;
        }

        if (method === "GET") {
          const qp = validateEmptyQueryParams(url, req.url);
          if (!qp.ok) {
            helpers.sendJson(res, 400, { error: qp.error }, SAFE_RESPONSE_HEADERS);
            return true;
          }

          const tickNowMs = nowFn();
          const doc = projectSafeAutopilotDocument(
            loadAutopilotDocument(deps.store, homeDir),
            homeDir,
          );
          const accounts = deps.getAccounts();
          const recommendations = projectSafeResetRecommendations(
            buildResetWindowRecommendations(
              accounts,
              getFreshRecentTransitions(doc.state),
              tickNowMs,
              homeDir,
            ),
            homeDir,
          );
          const calibrationPreview = computeAutopilotCalibrationPreview(deps.store, doc, {
            nowMs: tickNowMs,
          });

          const payload: AutopilotStatusPayload = {
            config: doc.config,
            state: doc.state,
            recommendations,
            calibrationPreview,
          };
          helpers.sendJson(res, 200, payload, SAFE_RESPONSE_HEADERS);
          return true;
        }

        // PUT /api/autopilot: fail-closed admin check BEFORE query/body parsing.
        helpers.assertAdminAuthorized(req);

        const qp = validateEmptyQueryParams(url, req.url);
        if (!qp.ok) {
          helpers.sendJson(res, 400, { error: qp.error }, SAFE_RESPONSE_HEADERS);
          return true;
        }

        const rawBody = await helpers.readJsonBody(req);
        let parsed: ReturnType<typeof parsePutAutopilotBody>;
        try {
          parsed = parsePutAutopilotBody(rawBody);
        } catch (err) {
          if (err instanceof AutopilotValidationError) {
            helpers.sendJson(res, 400, { error: err.message }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          throw err;
        }

        // Serialize config update cleanly behind any in-flight tick.
        while (inFlightTick !== null) {
          await inFlightTick.catch(() => {});
        }

        const tickNowMs = nowFn();
        try {
          const updatedDoc =
            parsed.mode === "reset"
              ? await resetAutopilotConfig(deps.store, tickNowMs, homeDir)
              : await saveAutopilotConfig(deps.store, parsed.patch, {
                  mode: parsed.mode,
                  nowMs: tickNowMs,
                  homeDir,
                });
          const safeDoc = projectSafeAutopilotDocument(updatedDoc, homeDir);
          const recommendations = projectSafeResetRecommendations(
            buildResetWindowRecommendations(
              deps.getAccounts(),
              getFreshRecentTransitions(safeDoc.state),
              tickNowMs,
              homeDir,
            ),
            homeDir,
          );
          const payload: AutopilotStatusPayload = {
            config: safeDoc.config,
            state: safeDoc.state,
            recommendations,
          };
          helpers.sendJson(res, 200, payload, SAFE_RESPONSE_HEADERS);
          return true;
        } catch (err) {
          if (err instanceof AutopilotValidationError) {
            helpers.sendJson(res, 400, { error: err.message }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          throw err;
        }
      }

      // POST /api/autopilot/run
      if (method !== "POST") {
        if (typeof res.setHeader === "function") {
          res.setHeader("Allow", "POST");
        }
        helpers.sendJson(
          res,
          405,
          { error: `Method '${method}' not allowed for ${AUTOPILOT_RUN_PATH}. Use POST.` },
          { ...SAFE_RESPONSE_HEADERS, allow: "POST" },
        );
        return true;
      }

      // Fail-closed admin check BEFORE query/body parsing.
      helpers.assertAdminAuthorized(req);

      const qp = validateEmptyQueryParams(url, req.url);
      if (!qp.ok) {
        helpers.sendJson(res, 400, { error: qp.error }, SAFE_RESPONSE_HEADERS);
        return true;
      }

      const rawBody = await helpers.readJsonBody(req);
      let parsed: ReturnType<typeof parseRunAutopilotBody>;
      try {
        parsed = parseRunAutopilotBody(rawBody);
      } catch (err) {
        if (err instanceof AutopilotValidationError) {
          helpers.sendJson(res, 400, { error: err.message }, SAFE_RESPONSE_HEADERS);
          return true;
        }
        throw err;
      }

      const tickNowMs = nowFn();
      const accounts = deps.getAccounts();
      let tick: AutopilotTickResult;
      if (parsed.dryRun) {
        // Wait for any in-flight mutating tick so dry-run observes consistent persisted state.
        while (inFlightTick !== null) {
          await inFlightTick.catch(() => {});
        }
        tick = await evaluateAutopilotTick(deps.store, accounts, {
          dryRun: true,
          nowMs: tickNowMs,
          homeDir,
        });
      } else {
        tick = await launchSerializedMutatingTick(accounts, tickNowMs);
      }

      helpers.sendJson(res, 200, projectSafeAutopilotResult(tick, homeDir), SAFE_RESPONSE_HEADERS);
      return true;
    },
  };

  return service;
}
