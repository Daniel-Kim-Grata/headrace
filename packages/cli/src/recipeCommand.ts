import fs from "node:fs";
import { AdapterRegistry } from "@headrace/adapters";
import {
  AuthBroker,
  type HeadraceStore,
  MAX_RECIPE_VAR_VALUE_CHARS,
  QuotaTrajectoryTracker,
  RecipeConflictError,
  RecipeValidationError,
  type RoutingPreset,
  type SwarmRecipe,
  type SwarmRecipeVariable,
  type SwarmTopology,
  type TrustTier,
  WORKFLOW_PACKS,
  type WorkflowPackId,
  assertNotSymlink,
  assertSafeRecipeId,
  assertSafeRecipeVarName,
  assertSafeWorkspaceId,
  compileSwarmRecipe,
  deleteUserSwarmRecipe,
  extractTemplateVariables,
  formatRecipeDetail,
  formatRecipesTable,
  getSwarmRecipe,
  listSwarmRecipes,
  redactPotentialSecrets,
  saveUserSwarmRecipe,
  scrubSensitiveTelemetryText,
  validateSwarmRecipeInput,
} from "@headrace/core";
import { type SwarmSpecInput, executeSwarm } from "@headrace/sandboxes";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_RECIPE_FILE_BYTES = 256 * 1024; // 256 KiB strict upper bound for --file
const MAX_GATEWAY_JSON_BYTES = 8 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 30_000;

const VALID_MODES = new Set<SwarmTopology>(["dag", "fanout", "pipeline", "debate"]);
const VALID_PRESETS = new Set<RoutingPreset>([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);
const VALID_TRUST_TIERS = new Set<TrustTier>(["public", "private", "regulated"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set(["cwd", "repoDir", "workspacePath"]);

const RECIPE_USAGE = [
  "Usage:",
  "  headrace recipe list [--gateway <url>] [--auth-token-file <path>] [--json]",
  "  headrace recipe show <id> [--gateway <url>] [--auth-token-file <path>] [--json]",
  '  headrace recipe save <id> (--file <jsonPath> | --name <name> --mode <dag|fanout|pipeline|debate> --goal "<template>") [--description "<desc>"] [--preset <preset>] [--rounds <1..4>] [--parallel <1..8>] [--gateway <url>] [--admin-token-file <path>] [--json]',
  "  headrace recipe delete <id> [--gateway <url>] [--admin-token-file <path>] [--json]",
  "  headrace recipe run <id> [--goal \"<val>\"] [--workspace <ws>] [--vars '<json-or-k=v,k2=v2>'] [--preset <preset>] [--rounds <1..4>] [--parallel <1..8>] [--trust <tier>] [--zero-retention] [--dry-run] [--gateway <url>] [--admin-token-file <path>] [--json]",
].join("\n");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseIntFlag(
  raw: string | boolean | undefined,
  flagName: string,
  min: number,
  max: number,
  helpers?: Partial<CliCommandHelpers>,
): { ok: true; value: number } | { ok: false; error: string } {
  if (helpers?.parseStrictIntFlag) {
    return helpers.parseStrictIntFlag(raw, flagName, min, max);
  }
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    return {
      ok: false,
      error: `Flag '--${flagName}' must be an integer between ${min} and ${max}.`,
    };
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return {
      ok: false,
      error: `Flag '--${flagName}' must be an integer between ${min} and ${max}.`,
    };
  }
  return { ok: true, value: parsed };
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response body exceeded ${maxBytes}-byte limit.`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response body exceeded ${maxBytes}-byte limit.`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Safely reads a local recipe JSON file with symlink rejection, O_NOFOLLOW | O_NONBLOCK,
 * regular-file verification, and a strict 256 KiB ceiling.
 */
function readSafeRecipeFile(filePath: string): Record<string, unknown> {
  assertNotSymlink(filePath);
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, openFlags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new RecipeValidationError("Refusing to read non-regular recipe file.");
    }
    if (st.size > MAX_RECIPE_FILE_BYTES) {
      throw new RecipeValidationError(
        `Recipe file exceeds ${MAX_RECIPE_FILE_BYTES}-byte (256 KiB) limit.`,
      );
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(8_192);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_RECIPE_FILE_BYTES) {
        throw new RecipeValidationError(
          `Recipe file exceeds ${MAX_RECIPE_FILE_BYTES}-byte (256 KiB) limit.`,
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const text = Buffer.concat(chunks, total).toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new RecipeValidationError("Recipe file does not contain valid JSON.");
    }
    if (!isPlainObject(parsed)) {
      throw new RecipeValidationError("Recipe file must contain a JSON object.");
    }
    return parsed;
  } finally {
    fs.closeSync(fd);
  }
}

function copyWithInjectedId(
  rawObj: Record<string, unknown>,
  safeId: string,
): Record<string, unknown> {
  const merged: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(rawObj)) {
    Object.defineProperty(merged, key, {
      value: rawObj[key],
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

function parseVarsFlag(rawVars: string): Record<string, string> {
  const trimmed = rawVars.trim();
  const out: Record<string, string> = Object.create(null);
  if (!trimmed) return out;

  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new RecipeValidationError("Flag '--vars' contains invalid JSON.");
    }
    if (!isPlainObject(parsed)) {
      throw new RecipeValidationError("Flag '--vars' JSON must be a plain key-value object.");
    }
    for (const key of Object.getOwnPropertyNames(parsed)) {
      if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_HOST_PATH_KEYS.has(key)) {
        throw new RecipeValidationError(`Forbidden variable key '${key}' in '--vars'.`);
      }
      const safeKey = assertSafeRecipeVarName(key);
      const val = parsed[key];
      if (typeof val !== "string" || val.length > MAX_RECIPE_VAR_VALUE_CHARS) {
        throw new RecipeValidationError(
          `Variable '${safeKey}' in '--vars' must be a string (<= ${MAX_RECIPE_VAR_VALUE_CHARS} chars).`,
        );
      }
      out[safeKey] = val;
    }
    return out;
  }

  for (const part of trimmed.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const eqIdx = entry.indexOf("=");
    if (eqIdx <= 0) {
      throw new RecipeValidationError(
        `Invalid '--vars' entry '${entry}': expected 'key=value' or a JSON object.`,
      );
    }
    const rawKey = entry.slice(0, eqIdx).trim();
    const rawVal = entry.slice(eqIdx + 1);
    if (FORBIDDEN_PROTO_KEYS.has(rawKey) || FORBIDDEN_HOST_PATH_KEYS.has(rawKey)) {
      throw new RecipeValidationError(`Forbidden variable key '${rawKey}' in '--vars'.`);
    }
    const safeKey = assertSafeRecipeVarName(rawKey);
    if (rawVal.length > MAX_RECIPE_VAR_VALUE_CHARS) {
      throw new RecipeValidationError(
        `Variable '${safeKey}' in '--vars' exceeds ${MAX_RECIPE_VAR_VALUE_CHARS} characters.`,
      );
    }
    out[safeKey] = rawVal;
  }
  return out;
}

function buildVariablesFromGoalTemplate(goalTemplate: string): SwarmRecipeVariable[] {
  const names = extractTemplateVariables(goalTemplate);
  return names.map((name) =>
    name === "workspace"
      ? {
          name: "workspace",
          description: "Safe workspace or repository identifier",
          required: false,
          defaultValue: "default-workspace",
        }
      : {
          name,
          description: `Value for ${name}`,
          required: true,
        },
  );
}

function buildGatewayTarget(params: {
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  needsAdmin: boolean;
  helpers?: Partial<CliCommandHelpers>;
  deps?: CliRuntimeDeps;
}) {
  const { flags, store, homeOverride, needsAdmin, helpers, deps } = params;
  if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
    throw new RecipeValidationError("Flag '--gateway' requires a valid URL.");
  }
  let authTokenFile: string | undefined;
  if (flags["auth-token-file"] !== undefined) {
    if (typeof flags["auth-token-file"] !== "string" || !flags["auth-token-file"].trim()) {
      throw new RecipeValidationError("Flag '--auth-token-file' requires a non-empty file path.");
    }
    authTokenFile = flags["auth-token-file"].trim();
  }
  let adminTokenFile: string | undefined;
  if (flags["admin-token-file"] !== undefined) {
    if (typeof flags["admin-token-file"] !== "string" || !flags["admin-token-file"].trim()) {
      throw new RecipeValidationError("Flag '--admin-token-file' requires a non-empty file path.");
    }
    adminTokenFile = flags["admin-token-file"].trim();
  }
  const plistDir =
    typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
      ? flags["plist-dir"].trim()
      : undefined;

  return resolveLocalGatewayBridgeTarget({
    gatewayUrl: flags.gateway.trim(),
    authTokenFile,
    adminTokenFile,
    allowAdmin: needsAdmin,
    allowLiveSwarms: needsAdmin,
    headraceHome: homeOverride ?? store.homeDir,
    plistDir,
    env: deps?.watchEnv,
    readTokenFile: helpers?.readGatewayTokenFile,
  });
}

async function callGatewayJson(params: {
  target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  needsAdmin: boolean;
  body?: unknown;
  deps?: CliRuntimeDeps;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null; error?: string }> {
  const { target, method, path: apiPath, needsAdmin, body, deps, signal } = params;
  const fetchFn = deps?.fetch ?? fetch;
  const headers: Record<string, string> = { accept: "application/json" };
  if (target.authToken) {
    headers.authorization = `Bearer ${target.authToken}`;
  }
  if (needsAdmin && target.adminToken) {
    headers["x-headrace-admin-token"] = target.adminToken;
  }
  let serializedBody: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    serializedBody = JSON.stringify(body);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GATEWAY_REQUEST_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  signal?.addEventListener("abort", onCallerAbort, { once: true });

  try {
    const res = await fetchFn(`${target.url}${apiPath}`, {
      method,
      headers,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      redirect: "error",
      signal: controller.signal,
    });
    const text = await readBoundedText(res, MAX_GATEWAY_JSON_BYTES);
    let data: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = null;
    }
    if (!res.ok) {
      const errMsg =
        data && typeof data.error === "string"
          ? data.error
          : `Gateway request failed (HTTP ${res.status}).`;
      return { ok: false, status: res.status, data, error: errMsg };
    }
    return { ok: true, status: res.status, data };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

function scrubWithTarget(
  message: string,
  target?: ReturnType<typeof resolveLocalGatewayBridgeTarget>,
): string {
  let out = message;
  if (target?.authToken) out = out.split(target.authToken).join("[REDACTED]");
  if (target?.adminToken) out = out.split(target.adminToken).join("[REDACTED]");
  return scrubSensitiveTelemetryText(redactPotentialSecrets(out));
}

export async function runRecipeCommand(params: {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  io: CliCommandIo;
  helpers?: Partial<CliCommandHelpers>;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = params;
  const asJson = flags.json === true;
  const nowFn = deps?.nowMs ?? Date.now;

  if (flags.help === true) {
    io.stdout(RECIPE_USAGE);
    return 0;
  }

  const sub = (positionals[0] ?? "list").trim().toLowerCase();
  if (sub !== "list" && sub !== "show" && sub !== "save" && sub !== "delete" && sub !== "run") {
    io.stderr(`Unknown recipe subcommand '${positionals[0]}'.\n${RECIPE_USAGE}`);
    return 1;
  }

  const isGatewayMode = flags.gateway !== undefined;

  // -------------------------------------------------------------------------
  // 1. `headrace recipe list`
  // -------------------------------------------------------------------------
  if (sub === "list") {
    if (isGatewayMode) {
      let target: ReturnType<typeof resolveLocalGatewayBridgeTarget> | undefined;
      try {
        target = buildGatewayTarget({
          flags,
          store,
          homeOverride,
          needsAdmin: false,
          helpers,
          deps,
        });
        const res = await callGatewayJson({
          target,
          method: "GET",
          path: "/api/recipes",
          needsAdmin: false,
          deps,
          signal: io.signal,
        });
        if (!res.ok || !res.data) {
          io.stderr(scrubWithTarget(res.error ?? "Failed to list recipes from gateway.", target));
          return 1;
        }
        if (asJson) {
          io.stdout(JSON.stringify(res.data, null, 2));
        } else {
          const recipes = Array.isArray(res.data.recipes)
            ? (res.data.recipes as SwarmRecipe[])
            : [];
          io.stdout(formatRecipesTable(recipes));
        }
        return 0;
      } catch (err) {
        io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err), target));
        return 1;
      }
    }

    try {
      const recipes = listSwarmRecipes(store);
      const builtinCount = recipes.filter((r) => r.source === "builtin").length;
      if (asJson) {
        io.stdout(
          JSON.stringify(
            { recipes, builtinCount, userCount: recipes.length - builtinCount },
            null,
            2,
          ),
        );
      } else {
        io.stdout(formatRecipesTable(recipes));
      }
      return 0;
    } catch (err) {
      io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // -------------------------------------------------------------------------
  // 2. `headrace recipe show <id>`
  // -------------------------------------------------------------------------
  if (sub === "show") {
    let safeId: string;
    try {
      safeId = assertSafeRecipeId(positionals[1]);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid recipe ID.");
      return 1;
    }

    if (isGatewayMode) {
      let target: ReturnType<typeof resolveLocalGatewayBridgeTarget> | undefined;
      try {
        target = buildGatewayTarget({
          flags,
          store,
          homeOverride,
          needsAdmin: false,
          helpers,
          deps,
        });
        const res = await callGatewayJson({
          target,
          method: "GET",
          path: `/api/recipes/${encodeURIComponent(safeId)}`,
          needsAdmin: false,
          deps,
          signal: io.signal,
        });
        if (!res.ok || !res.data) {
          io.stderr(scrubWithTarget(res.error ?? `Swarm recipe '${safeId}' not found.`, target));
          return 1;
        }
        if (asJson) {
          io.stdout(JSON.stringify(res.data, null, 2));
        } else if (res.data.recipe) {
          io.stdout(formatRecipeDetail(res.data.recipe as SwarmRecipe));
        }
        return 0;
      } catch (err) {
        io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err), target));
        return 1;
      }
    }

    try {
      const recipe = getSwarmRecipe(store, safeId);
      if (!recipe) {
        io.stderr(`Swarm recipe '${safeId}' not found.`);
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify({ recipe }, null, 2));
      } else {
        io.stdout(formatRecipeDetail(recipe));
      }
      return 0;
    } catch (err) {
      io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // -------------------------------------------------------------------------
  // 3. `headrace recipe save <id>`
  // -------------------------------------------------------------------------
  if (sub === "save") {
    let safeId: string;
    try {
      safeId = assertSafeRecipeId(positionals[1]);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid recipe ID.");
      return 1;
    }

    let rawSavePayload: Record<string, unknown>;
    try {
      if (flags.file !== undefined) {
        if (typeof flags.file !== "string" || !flags.file.trim()) {
          io.stderr("Flag '--file' requires a path to a JSON recipe file.");
          return 1;
        }
        const fileObj = readSafeRecipeFile(flags.file.trim());
        if (fileObj.id !== undefined && fileObj.id !== safeId) {
          io.stderr(
            `Recipe file 'id' ('${String(fileObj.id)}') does not match CLI recipe ID '${safeId}'.`,
          );
          return 1;
        }
        rawSavePayload = copyWithInjectedId(fileObj, safeId);
      } else {
        const name = typeof flags.name === "string" ? flags.name.trim() : "";
        const rawMode = typeof flags.mode === "string" ? flags.mode.trim() : "";
        const goalTemplate = typeof flags.goal === "string" ? flags.goal.trim() : "";
        if (!name || !rawMode || !goalTemplate) {
          io.stderr(
            "Provide '--file <jsonPath>' OR inline '--name <name> --mode <dag|fanout|pipeline|debate> --goal \"<template>\"'.",
          );
          return 1;
        }
        if (!VALID_MODES.has(rawMode as SwarmTopology)) {
          io.stderr(
            `Invalid '--mode' value '${rawMode}'. Expected one of: dag, fanout, pipeline, debate.`,
          );
          return 1;
        }
        const topology = rawMode as SwarmTopology;

        let preset: RoutingPreset = "balanced";
        if (flags.preset !== undefined) {
          if (
            typeof flags.preset !== "string" ||
            !VALID_PRESETS.has(flags.preset as RoutingPreset)
          ) {
            io.stderr(
              `Invalid '--preset' value '${String(flags.preset)}'. Expected one of: balanced, drain_first, quality_first, conserve_cost.`,
            );
            return 1;
          }
          preset = flags.preset as RoutingPreset;
        }

        let maxParallel: number | undefined;
        if (flags.parallel !== undefined) {
          const parRes = parseIntFlag(flags.parallel, "parallel", 1, 8, helpers);
          if (!parRes.ok) {
            io.stderr(parRes.error);
            return 1;
          }
          maxParallel = parRes.value;
        }

        let debateRounds: number | undefined;
        if (flags.rounds !== undefined) {
          const roundsRes = parseIntFlag(flags.rounds, "rounds", 1, 4, helpers);
          if (!roundsRes.ok) {
            io.stderr(roundsRes.error);
            return 1;
          }
          debateRounds = roundsRes.value;
        }

        let trustTier: TrustTier | undefined;
        if (flags.trust !== undefined) {
          if (typeof flags.trust !== "string" || !VALID_TRUST_TIERS.has(flags.trust as TrustTier)) {
            io.stderr(
              `Invalid '--trust' value '${String(flags.trust)}'. Expected one of: public, private, regulated.`,
            );
            return 1;
          }
          trustTier = flags.trust as TrustTier;
        }

        let packId: WorkflowPackId | undefined;
        if (flags.pack !== undefined) {
          if (typeof flags.pack !== "string" || !Object.hasOwn(WORKFLOW_PACKS, flags.pack)) {
            io.stderr(`Unknown workflow pack '${String(flags.pack)}'.`);
            return 1;
          }
          packId = flags.pack as WorkflowPackId;
        }

        const description = typeof flags.description === "string" ? flags.description.trim() : "";
        const variables = buildVariablesFromGoalTemplate(goalTemplate);

        rawSavePayload = {
          id: safeId,
          name,
          description,
          topology,
          preset,
          ...(trustTier !== undefined ? { trustTier } : {}),
          ...(flags["zero-retention"] === true ? { requireZeroDataRetention: true } : {}),
          ...(maxParallel !== undefined ? { maxParallel } : {}),
          ...(debateRounds !== undefined ? { debateRounds } : {}),
          ...(packId !== undefined ? { packId } : {}),
          crossFamily: true,
          runSynthesizer: true,
          variables,
          goalTemplate,
        };
      }

      // Validate locally first so errors surface immediately with clean messages.
      validateSwarmRecipeInput(rawSavePayload);
    } catch (err) {
      io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    if (isGatewayMode) {
      let target: ReturnType<typeof resolveLocalGatewayBridgeTarget> | undefined;
      try {
        target = buildGatewayTarget({
          flags,
          store,
          homeOverride,
          needsAdmin: true,
          helpers,
          deps,
        });
        const res = await callGatewayJson({
          target,
          method: "PUT",
          path: `/api/recipes/${encodeURIComponent(safeId)}`,
          needsAdmin: true,
          body: rawSavePayload,
          deps,
          signal: io.signal,
        });
        if (!res.ok || !res.data) {
          io.stderr(scrubWithTarget(res.error ?? "Failed to save recipe via gateway.", target));
          return 1;
        }
        if (asJson) {
          io.stdout(JSON.stringify(res.data, null, 2));
        } else {
          const saved = res.data.recipe as SwarmRecipe | undefined;
          io.stdout(
            `Saved swarm recipe '${saved?.id ?? safeId}' (${saved?.topology ?? "custom"}) via gateway.`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err), target));
        return 1;
      }
    }

    try {
      const saved = await saveUserSwarmRecipe(store, rawSavePayload, nowFn());
      if (asJson) {
        io.stdout(JSON.stringify({ recipe: saved }, null, 2));
      } else {
        io.stdout(`Saved swarm recipe '${saved.id}' (${saved.topology}, preset=${saved.preset}).`);
      }
      return 0;
    } catch (err) {
      if (err instanceof RecipeConflictError || err instanceof RecipeValidationError) {
        io.stderr(err.message);
      } else {
        io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err)));
      }
      return 1;
    }
  }

  // -------------------------------------------------------------------------
  // 4. `headrace recipe delete <id>`
  // -------------------------------------------------------------------------
  if (sub === "delete") {
    let safeId: string;
    try {
      safeId = assertSafeRecipeId(positionals[1]);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid recipe ID.");
      return 1;
    }

    if (isGatewayMode) {
      let target: ReturnType<typeof resolveLocalGatewayBridgeTarget> | undefined;
      try {
        target = buildGatewayTarget({
          flags,
          store,
          homeOverride,
          needsAdmin: true,
          helpers,
          deps,
        });
        const res = await callGatewayJson({
          target,
          method: "DELETE",
          path: `/api/recipes/${encodeURIComponent(safeId)}`,
          needsAdmin: true,
          deps,
          signal: io.signal,
        });
        if (!res.ok || !res.data) {
          io.stderr(scrubWithTarget(res.error ?? "Failed to delete recipe via gateway.", target));
          return 1;
        }
        if (asJson) {
          io.stdout(JSON.stringify(res.data, null, 2));
        } else {
          io.stdout(`Deleted user swarm recipe '${safeId}'.`);
        }
        return 0;
      } catch (err) {
        io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err), target));
        return 1;
      }
    }

    try {
      const res = await deleteUserSwarmRecipe(store, safeId, nowFn());
      if (!res.deleted) {
        io.stderr(`Swarm recipe '${safeId}' not found.`);
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify(res, null, 2));
      } else {
        io.stdout(`Deleted user swarm recipe '${safeId}'.`);
      }
      return 0;
    } catch (err) {
      io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // -------------------------------------------------------------------------
  // 5. `headrace recipe run <id>`
  // -------------------------------------------------------------------------
  let safeId: string;
  try {
    safeId = assertSafeRecipeId(positionals[1]);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Invalid recipe ID.");
    return 1;
  }

  const dryRun = flags["dry-run"] === true;
  const vars: Record<string, string> = {};
  try {
    if (flags.vars !== undefined) {
      if (typeof flags.vars !== "string") {
        io.stderr("Flag '--vars' requires a JSON object or 'k=v,k2=v2' string.");
        return 1;
      }
      const parsedVars = parseVarsFlag(flags.vars);
      for (const [k, v] of Object.entries(parsedVars)) {
        vars[k] = v;
      }
    }
    if (flags.goal !== undefined) {
      if (typeof flags.goal !== "string" || !flags.goal.trim()) {
        io.stderr("Flag '--goal' requires a non-empty string.");
        return 1;
      }
      vars.goal = flags.goal;
    }
  } catch (err) {
    io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err)));
    return 1;
  }

  let workspaceOverride: string | undefined;
  if (flags.workspace !== undefined) {
    if (typeof flags.workspace !== "string" || !flags.workspace.trim()) {
      io.stderr("Flag '--workspace' requires a safe workspace identifier.");
      return 1;
    }
    try {
      workspaceOverride = assertSafeWorkspaceId(flags.workspace);
      vars.workspace = workspaceOverride;
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--workspace'.");
      return 1;
    }
  }

  let presetOverride: RoutingPreset | undefined;
  if (flags.preset !== undefined) {
    if (typeof flags.preset !== "string" || !VALID_PRESETS.has(flags.preset as RoutingPreset)) {
      io.stderr(
        `Invalid '--preset' value '${String(flags.preset)}'. Expected one of: balanced, drain_first, quality_first, conserve_cost.`,
      );
      return 1;
    }
    presetOverride = flags.preset as RoutingPreset;
  }

  let trustTierOverride: TrustTier | undefined;
  if (flags.trust !== undefined) {
    if (typeof flags.trust !== "string" || !VALID_TRUST_TIERS.has(flags.trust as TrustTier)) {
      io.stderr(
        `Invalid '--trust' value '${String(flags.trust)}'. Expected one of: public, private, regulated.`,
      );
      return 1;
    }
    trustTierOverride = flags.trust as TrustTier;
  }

  let maxParallelOverride: number | undefined;
  if (flags.parallel !== undefined) {
    const parRes = parseIntFlag(flags.parallel, "parallel", 1, 8, helpers);
    if (!parRes.ok) {
      io.stderr(parRes.error);
      return 1;
    }
    maxParallelOverride = parRes.value;
  }

  let debateRoundsOverride: number | undefined;
  if (flags.rounds !== undefined) {
    const roundsRes = parseIntFlag(flags.rounds, "rounds", 1, 4, helpers);
    if (!roundsRes.ok) {
      io.stderr(roundsRes.error);
      return 1;
    }
    debateRoundsOverride = roundsRes.value;
  }

  const zdrOverride = flags["zero-retention"] === true ? true : undefined;

  if (isGatewayMode) {
    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget> | undefined;
    try {
      const needsAdmin = !dryRun;
      target = buildGatewayTarget({ flags, store, homeOverride, needsAdmin, helpers, deps });
      const res = await callGatewayJson({
        target,
        method: "POST",
        path: `/api/recipes/${encodeURIComponent(safeId)}/run`,
        needsAdmin,
        body: {
          vars,
          dryRun,
          ...(presetOverride !== undefined ? { preset: presetOverride } : {}),
          ...(workspaceOverride !== undefined ? { workspaceId: workspaceOverride } : {}),
          ...(trustTierOverride !== undefined ? { trustTier: trustTierOverride } : {}),
          ...(zdrOverride !== undefined ? { requireZeroDataRetention: zdrOverride } : {}),
          ...(maxParallelOverride !== undefined ? { maxParallel: maxParallelOverride } : {}),
          ...(debateRoundsOverride !== undefined ? { rounds: debateRoundsOverride } : {}),
        },
        deps,
        signal: io.signal,
      });
      if (!res.ok || !res.data) {
        io.stderr(scrubWithTarget(res.error ?? "Failed to run recipe via gateway.", target));
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify({ viaGateway: target.url, ...res.data }, null, 2));
      } else {
        const swarmId = String(res.data.swarmId ?? "unknown");
        const status = String(res.data.status ?? (dryRun ? "dry_run" : "pending"));
        const topo = String(res.data.topology ?? "swarm");
        io.stdout(
          `Recipe '${safeId}' ${dryRun ? "dry-run planned" : "launched"} via ${target.url}: swarmId=${swarmId} topology=${topo} status=${status}`,
        );
      }
      return 0;
    } catch (err) {
      io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err), target));
      return 1;
    }
  }

  // Local direct execution mode
  let recipe: SwarmRecipe | null;
  try {
    recipe = getSwarmRecipe(store, safeId);
  } catch (err) {
    io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err)));
    return 1;
  }
  if (!recipe) {
    io.stderr(`Swarm recipe '${safeId}' not found.`);
    return 1;
  }

  let compiled: ReturnType<typeof compileSwarmRecipe>;
  try {
    compiled = compileSwarmRecipe(recipe, vars, {
      ...(presetOverride !== undefined ? { preset: presetOverride } : {}),
      ...(workspaceOverride !== undefined ? { workspaceId: workspaceOverride } : {}),
      ...(trustTierOverride !== undefined ? { trustTier: trustTierOverride } : {}),
      ...(zdrOverride !== undefined ? { requireZeroDataRetention: zdrOverride } : {}),
      ...(maxParallelOverride !== undefined ? { maxParallel: maxParallelOverride } : {}),
      ...(debateRoundsOverride !== undefined ? { debateRounds: debateRoundsOverride } : {}),
    });
  } catch (err) {
    io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err)));
    return 1;
  }

  const startNow = nowFn();
  const poolCtx = helpers?.loadHydratedPoolContext
    ? helpers.loadHydratedPoolContext(store, startNow)
    : (() => {
        const pool = store.loadPool();
        const authBroker = new AuthBroker();
        const trajectoryTracker = new QuotaTrajectoryTracker();
        authBroker.loadFromStore(store, pool, trajectoryTracker, startNow);
        return { pool, authBroker, trajectoryTracker };
      })();

  const si = compiled.swarmInput;
  const specInput: SwarmSpecInput = {
    goal: si.goal,
    topology: si.topology,
    preset: si.preset,
    trustTier: si.trustTier,
    requireZeroDataRetention: si.requireZeroDataRetention,
    ...(si.workspaceId ? { workspaceId: si.workspaceId } : {}),
    ...(si.maxParallel !== undefined ? { maxConcurrency: si.maxParallel } : {}),
    ...(si.debateRounds !== undefined ? { debateRounds: si.debateRounds } : {}),
    ...(si.workers ? { workers: si.workers } : {}),
    ...(si.synthesizer ? { synthesizer: si.synthesizer } : {}),
  };

  const adapters =
    deps?.adapters ??
    new AdapterRegistry(undefined, { headraceHome: homeOverride ?? store.homeDir });
  const execSwarmFn = deps?.executeSwarm ?? executeSwarm;
  const runWithAbort =
    helpers?.withSigintAbort ??
    (async <T>(fn: (signal: AbortSignal) => Promise<T>, callerSignal?: AbortSignal): Promise<T> => {
      const controller = new AbortController();
      if (callerSignal?.aborted) controller.abort();
      else callerSignal?.addEventListener("abort", () => controller.abort(), { once: true });
      return fn(controller.signal);
    });

  try {
    const result = await runWithAbort(
      (signal) =>
        execSwarmFn(specInput, {
          accounts: poolCtx.pool,
          adapters,
          store,
          authBroker: poolCtx.authBroker,
          trajectoryTracker: poolCtx.trajectoryTracker,
          workspaceId: si.workspaceId,
          dryRun,
          ...(si.maxParallel !== undefined ? { maxParallel: si.maxParallel } : {}),
          ...(si.fanoutCount !== undefined ? { fanoutCount: si.fanoutCount } : {}),
          ...(si.debateRounds !== undefined ? { debateRounds: si.debateRounds } : {}),
          ...(si.packId ? { packId: si.packId } : {}),
          crossFamily: si.crossFamily,
          runSynthesizer: si.runSynthesizer,
          nowMs: deps?.nowMs,
          signal,
        }),
      io.signal,
    );

    if (!dryRun) {
      try {
        await poolCtx.authBroker.saveToStore(
          store,
          poolCtx.pool,
          poolCtx.trajectoryTracker,
          nowFn(),
        );
      } catch {
        // Best-effort auth-state persistence after swarm run.
      }
    }

    if (asJson) {
      io.stdout(
        JSON.stringify(
          {
            recipeId: compiled.recipeId,
            recipeName: compiled.recipeName,
            source: compiled.source,
            resolvedVariables: compiled.resolvedVariables,
            ...result,
          },
          null,
          2,
        ),
      );
    } else if (result.dryRun && result.dryRunPlan) {
      io.stdout(
        `RECIPE DRY-RUN: ${compiled.recipeName} (${compiled.recipeId}) · topology=${result.dryRunPlan.topology} · preset=${result.dryRunPlan.preset}`,
      );
      io.stdout("─".repeat(96));
      for (const w of result.dryRunPlan.workers) {
        const targetStr = w.accountId ? `${w.accountId}/${w.modelId ?? "?"}` : "UNASSIGNED";
        io.stdout(
          `  • ${w.workerId.padEnd(24)} ${w.role.padEnd(12)} ${targetStr.padEnd(32)} ${w.family ?? "—"}`,
        );
      }
      if (result.dryRunPlan.synthesizer) {
        const s = result.dryRunPlan.synthesizer;
        io.stdout(
          `  ◆ ${s.workerId.padEnd(24)} ${s.role.padEnd(12)} ${s.accountId ?? "?"}/${s.modelId ?? "?"}`,
        );
      }
      io.stdout(
        `  Estimated cost: $${result.dryRunPlan.totalEstimatedCostUsd.toFixed(4)} · Avoided PAYG: $${result.dryRunPlan.totalEstimatedAvoidedPaygUsd.toFixed(4)}`,
      );
    } else {
      io.stdout(
        `RECIPE COMPLETED: ${compiled.recipeName} (${compiled.recipeId}) · swarmId=${result.record.swarmId} · status=${result.record.status}`,
      );
      for (const w of result.record.results) {
        io.stdout(
          `  • ${w.workerId.padEnd(24)} [${w.status}] ${w.accountId ?? "?"}/${w.modelId ?? "?"}`,
        );
      }
      if (result.record.synthesis?.output) {
        io.stdout("");
        io.stdout("Synthesis:");
        io.stdout(result.record.synthesis.output);
      }
    }

    return result.record.status === "completed" ? 0 : 1;
  } catch (err) {
    io.stderr(scrubWithTarget(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
