import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type HeadraceStore,
  MAX_RECIPE_VAR_VALUE_CHARS,
  RecipeConflictError,
  RecipeValidationError,
  type RoutingPreset,
  type SwarmRecipe,
  type SwarmTopology,
  type SwarmWorkerSpec,
  type TrustTier,
  type WorkflowPackId,
  assertSafeRecipeId,
  assertSafeWorkspaceId,
  compileSwarmRecipe,
  deleteUserSwarmRecipe,
  getSwarmRecipe,
  listSwarmRecipes,
  saveUserSwarmRecipe,
} from "@headrace/core";

export interface RecipesServiceDeps {
  store: HeadraceStore;
  launchSwarm: (params: {
    goal: string;
    topology: SwarmTopology;
    preset: RoutingPreset;
    workspaceId?: string;
    packId?: WorkflowPackId;
    maxParallel?: number;
    fanoutCount?: number;
    debateRounds?: number;
    workers?: SwarmWorkerSpec[];
    synthesizer?: {
      title: string;
      prompt: string;
      readOnly?: boolean;
    };
    crossFamily: boolean;
    runSynthesizer: boolean;
    trustTier: TrustTier;
    requireZeroDataRetention: boolean;
    dryRun: boolean;
    assertAuthorizedLive: () => void;
  }) => Promise<{ statusCode: number; body: Record<string, unknown> }>;
  nowMs?: () => number;
}

export interface RecipesHttpHelpers {
  sendJson: (res: ServerResponse, statusCode: number, body: unknown) => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export interface RecipesService {
  listRecipes(): { recipes: SwarmRecipe[]; builtinCount: number; userCount: number };
  getRecipe(id: string): SwarmRecipe | null;
  saveRecipe(raw: unknown): Promise<SwarmRecipe>;
  deleteRecipe(id: string): Promise<{ deleted: boolean; id: string }>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: RecipesHttpHelpers,
  ): Promise<boolean>;
}

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set(["cwd", "repoDir", "workspacePath"]);
const ALLOWED_RUN_BODY_KEYS = new Set([
  "vars",
  "goal",
  "preset",
  "workspaceId",
  "repoId",
  "trustTier",
  "requireZeroDataRetention",
  "maxParallel",
  "rounds",
  "debateRounds",
  "dryRun",
]);
const VALID_PRESETS = new Set<RoutingPreset>([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);
const VALID_TRUST_TIERS = new Set<TrustTier>(["public", "private", "regulated"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function decodeRecipeIdSegment(rawSegment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new RecipeValidationError("Malformed URL-encoded recipe ID.");
  }
  return assertSafeRecipeId(decoded);
}

function copyWithInjectedId(
  rawBody: Record<string, unknown>,
  safeId: string,
): Record<string, unknown> {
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

interface ParsedRunBody {
  vars: Record<string, string>;
  overrides: {
    preset?: RoutingPreset;
    workspaceId?: string;
    trustTier?: TrustTier;
    requireZeroDataRetention?: boolean;
    maxParallel?: number;
    debateRounds?: number;
  };
  dryRun: boolean;
}

function parseRunRecipeBody(raw: unknown): ParsedRunBody {
  if (!isPlainObject(raw)) {
    throw new RecipeValidationError("Request body must be a plain JSON object.");
  }

  for (const key of Object.getOwnPropertyNames(raw)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new RecipeValidationError(`Forbidden prototype key '${key}' in request body.`);
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(key)) {
      throw new RecipeValidationError("Host filesystem paths are not accepted over HTTP.");
    }
    if (!ALLOWED_RUN_BODY_KEYS.has(key)) {
      throw new RecipeValidationError(`Unknown field '${key}' in recipe run request.`);
    }
  }

  let dryRun = false;
  if (raw.dryRun !== undefined) {
    if (typeof raw.dryRun !== "boolean") {
      throw new RecipeValidationError("Field 'dryRun' must be a boolean.");
    }
    dryRun = raw.dryRun;
  }

  const vars: Record<string, string> = Object.create(null);
  if (raw.vars !== undefined) {
    if (!isPlainObject(raw.vars)) {
      throw new RecipeValidationError("Field 'vars' must be a plain string map.");
    }
    for (const key of Object.getOwnPropertyNames(raw.vars)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        throw new RecipeValidationError(`Forbidden prototype key '${key}' in 'vars'.`);
      }
      if (FORBIDDEN_HOST_PATH_KEYS.has(key)) {
        throw new RecipeValidationError("Host filesystem paths are not accepted in 'vars'.");
      }
      const val = raw.vars[key];
      if (typeof val !== "string" || val.length > MAX_RECIPE_VAR_VALUE_CHARS) {
        throw new RecipeValidationError(
          `Field 'vars.${key}' must be a string (<= ${MAX_RECIPE_VAR_VALUE_CHARS} chars).`,
        );
      }
      vars[key] = val;
    }
  }

  if (raw.goal !== undefined) {
    if (typeof raw.goal !== "string" || raw.goal.length > MAX_RECIPE_VAR_VALUE_CHARS) {
      throw new RecipeValidationError(
        `Field 'goal' must be a string (<= ${MAX_RECIPE_VAR_VALUE_CHARS} chars).`,
      );
    }
    if (!Object.hasOwn(vars, "goal") || !vars.goal) {
      vars.goal = raw.goal;
    }
  }

  let preset: RoutingPreset | undefined;
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !VALID_PRESETS.has(raw.preset as RoutingPreset)) {
      throw new RecipeValidationError(
        `Invalid field 'preset': expected one of ${[...VALID_PRESETS].join(", ")}.`,
      );
    }
    preset = raw.preset as RoutingPreset;
  }

  let workspaceId: string | undefined;
  const rawWs = raw.workspaceId ?? raw.repoId;
  if (rawWs !== undefined) {
    if (typeof rawWs !== "string") {
      throw new RecipeValidationError("Field 'workspaceId' must be a string.");
    }
    try {
      workspaceId = assertSafeWorkspaceId(rawWs);
    } catch (err) {
      throw new RecipeValidationError(
        err instanceof Error ? err.message : "Invalid 'workspaceId'.",
      );
    }
  }

  let trustTier: TrustTier | undefined;
  if (raw.trustTier !== undefined) {
    if (typeof raw.trustTier !== "string" || !VALID_TRUST_TIERS.has(raw.trustTier as TrustTier)) {
      throw new RecipeValidationError(
        `Invalid field 'trustTier': expected one of ${[...VALID_TRUST_TIERS].join(", ")}.`,
      );
    }
    trustTier = raw.trustTier as TrustTier;
  }

  let requireZeroDataRetention: boolean | undefined;
  if (raw.requireZeroDataRetention !== undefined) {
    if (typeof raw.requireZeroDataRetention !== "boolean") {
      throw new RecipeValidationError("Field 'requireZeroDataRetention' must be a boolean.");
    }
    requireZeroDataRetention = raw.requireZeroDataRetention;
  }

  let maxParallel: number | undefined;
  if (raw.maxParallel !== undefined) {
    if (
      typeof raw.maxParallel !== "number" ||
      !Number.isInteger(raw.maxParallel) ||
      raw.maxParallel < 1 ||
      raw.maxParallel > 8
    ) {
      throw new RecipeValidationError("Field 'maxParallel' must be an integer between 1 and 8.");
    }
    maxParallel = raw.maxParallel;
  }

  let debateRounds: number | undefined;
  if (raw.rounds !== undefined) {
    if (
      typeof raw.rounds !== "number" ||
      !Number.isInteger(raw.rounds) ||
      raw.rounds < 1 ||
      raw.rounds > 4
    ) {
      throw new RecipeValidationError("Field 'rounds' must be an integer between 1 and 4.");
    }
    debateRounds = raw.rounds;
  }
  if (raw.debateRounds !== undefined) {
    if (
      typeof raw.debateRounds !== "number" ||
      !Number.isInteger(raw.debateRounds) ||
      raw.debateRounds < 1 ||
      raw.debateRounds > 4
    ) {
      throw new RecipeValidationError("Field 'debateRounds' must be an integer between 1 and 4.");
    }
    if (debateRounds !== undefined && debateRounds !== raw.debateRounds) {
      throw new RecipeValidationError(
        "Fields 'rounds' and 'debateRounds' must match when both are provided.",
      );
    }
    debateRounds = raw.debateRounds;
  }

  return {
    vars,
    overrides: {
      ...(preset !== undefined ? { preset } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(trustTier !== undefined ? { trustTier } : {}),
      ...(requireZeroDataRetention !== undefined ? { requireZeroDataRetention } : {}),
      ...(maxParallel !== undefined ? { maxParallel } : {}),
      ...(debateRounds !== undefined ? { debateRounds } : {}),
    },
    dryRun,
  };
}

export function createRecipesService(deps: RecipesServiceDeps): RecipesService {
  const nowFn = deps.nowMs ?? Date.now;

  const service: RecipesService = {
    listRecipes() {
      const recipes = listSwarmRecipes(deps.store);
      const builtinCount = recipes.filter((r) => r.source === "builtin").length;
      return { recipes, builtinCount, userCount: recipes.length - builtinCount };
    },

    getRecipe(id: string) {
      return getSwarmRecipe(deps.store, id);
    },

    async saveRecipe(raw: unknown): Promise<SwarmRecipe> {
      return saveUserSwarmRecipe(deps.store, raw, nowFn());
    },

    async deleteRecipe(id: string): Promise<{ deleted: boolean; id: string }> {
      return deleteUserSwarmRecipe(deps.store, id, nowFn());
    },

    async handleHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      helpers: RecipesHttpHelpers,
    ): Promise<boolean> {
      const pathname = url.pathname;
      if (pathname !== "/api/recipes" && !pathname.startsWith("/api/recipes/")) {
        return false;
      }

      const method = (req.method ?? "GET").toUpperCase();

      // Collection route: /api/recipes
      if (pathname === "/api/recipes") {
        if (method === "GET") {
          helpers.sendJson(res, 200, service.listRecipes());
          return true;
        }
        if (method === "POST") {
          helpers.assertAdminAuthorized(req);
          const rawBody = await helpers.readJsonBody(req);
          try {
            const recipe = await service.saveRecipe(rawBody);
            helpers.sendJson(res, 201, { recipe });
          } catch (err) {
            if (err instanceof RecipeConflictError) {
              helpers.sendJson(res, 409, { error: err.message });
              return true;
            }
            if (err instanceof RecipeValidationError) {
              helpers.sendJson(res, 400, { error: err.message });
              return true;
            }
            throw err;
          }
          return true;
        }
        if (typeof res.setHeader === "function") {
          res.setHeader("allow", "GET, POST");
        }
        helpers.sendJson(res, 405, {
          error: `Method '${method}' not allowed for /api/recipes. Use GET or POST.`,
        });
        return true;
      }

      const tail = pathname.slice("/api/recipes/".length);
      const segments = tail.split("/");

      // Single recipe route: /api/recipes/:id
      if (segments.length === 1 && segments[0]) {
        const rawSeg = segments[0];
        if (method === "GET") {
          let safeId: string;
          try {
            safeId = decodeRecipeIdSegment(rawSeg);
          } catch (err) {
            helpers.sendJson(res, 400, {
              error: err instanceof Error ? err.message : "Invalid recipe ID.",
            });
            return true;
          }
          const recipe = service.getRecipe(safeId);
          if (!recipe) {
            helpers.sendJson(res, 404, { error: `Swarm recipe '${safeId}' not found.` });
            return true;
          }
          helpers.sendJson(res, 200, { recipe });
          return true;
        }

        if (method === "PUT") {
          helpers.assertAdminAuthorized(req);
          let safeId: string;
          try {
            safeId = decodeRecipeIdSegment(rawSeg);
          } catch (err) {
            helpers.sendJson(res, 400, {
              error: err instanceof Error ? err.message : "Invalid recipe ID.",
            });
            return true;
          }
          const rawBody = await helpers.readJsonBody(req);
          if (!isPlainObject(rawBody)) {
            helpers.sendJson(res, 400, { error: "Request body must be a plain JSON object." });
            return true;
          }
          if (rawBody.id !== undefined && rawBody.id !== safeId) {
            helpers.sendJson(res, 400, {
              error: `Body 'id' ('${String(rawBody.id)}') must match URL recipe ID '${safeId}'.`,
            });
            return true;
          }
          try {
            const payload = copyWithInjectedId(rawBody, safeId);
            const recipe = await service.saveRecipe(payload);
            helpers.sendJson(res, 200, { recipe });
          } catch (err) {
            if (err instanceof RecipeConflictError) {
              helpers.sendJson(res, 409, { error: err.message });
              return true;
            }
            if (err instanceof RecipeValidationError) {
              helpers.sendJson(res, 400, { error: err.message });
              return true;
            }
            throw err;
          }
          return true;
        }

        if (method === "DELETE") {
          helpers.assertAdminAuthorized(req);
          let safeId: string;
          try {
            safeId = decodeRecipeIdSegment(rawSeg);
          } catch (err) {
            helpers.sendJson(res, 400, {
              error: err instanceof Error ? err.message : "Invalid recipe ID.",
            });
            return true;
          }
          try {
            const result = await service.deleteRecipe(safeId);
            if (!result.deleted) {
              helpers.sendJson(res, 404, { error: `Swarm recipe '${safeId}' not found.` });
              return true;
            }
            helpers.sendJson(res, 200, { deleted: true, id: safeId });
          } catch (err) {
            if (err instanceof RecipeValidationError) {
              helpers.sendJson(res, 400, { error: err.message });
              return true;
            }
            throw err;
          }
          return true;
        }

        if (typeof res.setHeader === "function") {
          res.setHeader("allow", "GET, PUT, DELETE");
        }
        helpers.sendJson(res, 405, {
          error: `Method '${method}' not allowed for /api/recipes/:id. Use GET, PUT, or DELETE.`,
        });
        return true;
      }

      // Run recipe route: /api/recipes/:id/run
      if (segments.length === 2 && segments[0] && segments[1] === "run") {
        if (method !== "POST") {
          if (typeof res.setHeader === "function") {
            res.setHeader("allow", "POST");
          }
          helpers.sendJson(res, 405, {
            error: `Method '${method}' not allowed for /api/recipes/:id/run. Use POST.`,
          });
          return true;
        }

        let safeId: string;
        try {
          safeId = decodeRecipeIdSegment(segments[0]);
        } catch (err) {
          helpers.sendJson(res, 400, {
            error: err instanceof Error ? err.message : "Invalid recipe ID.",
          });
          return true;
        }

        const recipe = service.getRecipe(safeId);
        if (!recipe) {
          helpers.sendJson(res, 404, { error: `Swarm recipe '${safeId}' not found.` });
          return true;
        }

        const rawBody = await helpers.readJsonBody(req);
        let parsed: ParsedRunBody;
        let compiled: ReturnType<typeof compileSwarmRecipe>;
        try {
          parsed = parseRunRecipeBody(rawBody);
          if (!parsed.dryRun) {
            helpers.assertAdminAuthorized(req);
          }
          compiled = compileSwarmRecipe(recipe, parsed.vars, parsed.overrides);
        } catch (err) {
          if (err instanceof RecipeValidationError) {
            helpers.sendJson(res, 400, { error: err.message });
            return true;
          }
          throw err;
        }

        const launched = await deps.launchSwarm({
          ...compiled.swarmInput,
          dryRun: parsed.dryRun,
          assertAuthorizedLive: () => helpers.assertAdminAuthorized(req),
        });
        helpers.sendJson(res, launched.statusCode, {
          ...launched.body,
          recipeId: compiled.recipeId,
          recipeName: compiled.recipeName,
          recipeSource: compiled.source,
        });
        return true;
      }

      helpers.sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
      return true;
    },
  };

  return service;
}
