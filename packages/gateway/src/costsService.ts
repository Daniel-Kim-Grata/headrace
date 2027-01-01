import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type AccountRecord,
  type HeadraceStore,
  type SubscriptionCostUpdateInput,
  SubscriptionCostValidationError,
  type SubscriptionCostsSnapshot,
  buildEffectiveSubscriptionCostsView,
  loadSubscriptionCostOverrides,
  saveSubscriptionCostOverrides,
  validateSubscriptionCostOverrides,
} from "@headrace/core";

export interface CostsServiceDeps {
  store: HeadraceStore;
  getAccounts: () => readonly AccountRecord[];
  homeDir?: string;
  nowMs?: () => number;
}

export interface CostsHttpHelpers {
  sendJson: (res: ServerResponse, statusCode: number, body: unknown) => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export interface CostsService {
  getCostsSnapshot(nowMs?: number): SubscriptionCostsSnapshot;
  updateCosts(
    update: SubscriptionCostUpdateInput,
    nowMs?: number,
  ): Promise<SubscriptionCostsSnapshot>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: CostsHttpHelpers,
  ): Promise<boolean>;
}

const ALLOWED_PUT_BODY_KEYS = new Set(["mode", "byAccountId", "byPlanGroup", "byProvider"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_MODES = new Set<"replace" | "merge" | "reset">(["replace", "merge", "reset"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parsePutCostsBody(raw: unknown): SubscriptionCostUpdateInput {
  if (!isPlainObject(raw)) {
    throw new SubscriptionCostValidationError("Request body must be a plain JSON object.");
  }

  for (const key of Object.getOwnPropertyNames(raw)) {
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(key.trim().toLowerCase())) {
      throw new SubscriptionCostValidationError(
        `Forbidden prototype key '${key}' in request body.`,
      );
    }
    if (!ALLOWED_PUT_BODY_KEYS.has(key)) {
      throw new SubscriptionCostValidationError(
        `Unknown field '${key}' in PUT /api/costs body. Allowed fields: mode, byAccountId, byPlanGroup, byProvider.`,
      );
    }
  }

  const rawMode = raw.mode;
  const mode: "replace" | "merge" | "reset" =
    rawMode === undefined ? "merge" : (rawMode as "replace" | "merge" | "reset");
  if (typeof rawMode !== "undefined" && (typeof rawMode !== "string" || !VALID_MODES.has(mode))) {
    throw new SubscriptionCostValidationError(
      `Invalid mode '${String(rawMode)}'. Expected one of: replace, merge, reset.`,
    );
  }

  const overridePayload: Record<string, unknown> = {};
  if (raw.byAccountId !== undefined) overridePayload.byAccountId = raw.byAccountId;
  if (raw.byPlanGroup !== undefined) overridePayload.byPlanGroup = raw.byPlanGroup;
  if (raw.byProvider !== undefined) overridePayload.byProvider = raw.byProvider;

  const validated = validateSubscriptionCostOverrides(overridePayload, {
    allowNullDeletions: mode === "merge" || mode === "reset",
  });

  if (mode === "reset") {
    return { mode: "reset" };
  }

  return {
    mode,
    ...(raw.byAccountId !== undefined ? { byAccountId: validated.byAccountId } : {}),
    ...(raw.byPlanGroup !== undefined ? { byPlanGroup: validated.byPlanGroup } : {}),
    ...(raw.byProvider !== undefined ? { byProvider: validated.byProvider } : {}),
  };
}

/**
 * HTTP route handler for `/api/costs`:
 * - `GET /api/costs`: returns current effective subscription costs & overrides snapshot.
 * - `PUT /api/costs`: requires admin authorization first (`403` fail-closed), validates
 *   strict JSON payload (`400` on invalid input), persists atomically, and returns `200` snapshot.
 * - Any other HTTP method on `/api/costs`: returns `405`.
 */
export async function handleCostsHttpRequest(
  service: CostsService,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  helpers: CostsHttpHelpers,
): Promise<boolean> {
  if (url.pathname !== "/api/costs") {
    return false;
  }

  const method = (req.method ?? "GET").toUpperCase();
  if (method === "GET") {
    helpers.sendJson(res, 200, service.getCostsSnapshot());
    return true;
  }

  if (method === "PUT") {
    helpers.assertAdminAuthorized(req);
    const rawBody = await helpers.readJsonBody(req);
    try {
      const update = parsePutCostsBody(rawBody);
      const snapshot = await service.updateCosts(update);
      helpers.sendJson(res, 200, snapshot);
      return true;
    } catch (err) {
      if (err instanceof SubscriptionCostValidationError) {
        helpers.sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
  }

  if (typeof res.setHeader === "function") {
    res.setHeader("allow", "GET, PUT");
  }
  helpers.sendJson(res, 405, {
    error: `Method '${method}' not allowed for /api/costs. Use GET or PUT.`,
  });
  return true;
}

export function createCostsService(deps: CostsServiceDeps): CostsService {
  const nowFn = deps.nowMs ?? Date.now;
  const homeDir = deps.homeDir ?? deps.store.homeDir;

  const service: CostsService = {
    getCostsSnapshot(nowMs?: number): SubscriptionCostsSnapshot {
      return buildEffectiveSubscriptionCostsView({
        accounts: deps.getAccounts(),
        overrides: loadSubscriptionCostOverrides(deps.store),
        nowMs: nowMs ?? nowFn(),
        homeDir,
      });
    },

    async updateCosts(
      update: SubscriptionCostUpdateInput,
      nowMs?: number,
    ): Promise<SubscriptionCostsSnapshot> {
      const overrides = await saveSubscriptionCostOverrides(deps.store, update);
      return buildEffectiveSubscriptionCostsView({
        accounts: deps.getAccounts(),
        overrides,
        nowMs: nowMs ?? nowFn(),
        homeDir,
      });
    },

    async handleHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      helpers: CostsHttpHelpers,
    ): Promise<boolean> {
      return handleCostsHttpRequest(service, req, res, url, helpers);
    },
  };

  return service;
}
