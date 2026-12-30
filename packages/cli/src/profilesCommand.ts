import os from "node:os";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  AuthBroker,
  CANONICAL_TASK_CLASSES,
  type HeadraceStore,
  type ModelCatalogMatrix,
  type ModelFamily,
  ProfileConflictError,
  ProfileValidationError,
  type ProviderKind,
  QuotaTrajectoryTracker,
  type RoutingPreset,
  type RoutingProfile,
  type RoutingProfileSaveInput,
  type TaskClass,
  type TaskWeight,
  type TrafficClass,
  type TrustTier,
  assertSafeCatalogModelId,
  assertSafeProfileId,
  buildModelCatalogMatrix,
  deleteUserRoutingProfile,
  formatModelCatalogDetail,
  formatModelCatalogTable,
  formatProfileDetail,
  formatProfilesTable,
  getModelCatalogEntry,
  listRoutingProfiles,
  projectSafeModelCatalogMatrix,
  projectSafeRoutingProfile,
  redactPotentialSecrets,
  resolveRoutingProfile,
  saveUserRoutingProfile,
  scrubProfileText,
  validateRoutingProfileInput,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

export interface ModelsCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs?: number;
  io: CliCommandIo;
  helpers?: Partial<CliCommandHelpers>;
  deps?: CliRuntimeDeps;
}

export interface ProfilesCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs?: number;
  io: CliCommandIo;
  helpers?: Partial<CliCommandHelpers>;
  deps?: CliRuntimeDeps;
}

const MAX_GATEWAY_JSON_BYTES = 8 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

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
const VALID_PRESETS: ReadonlySet<RoutingPreset> = new Set([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);
const VALID_WEIGHTS: ReadonlySet<TaskWeight> = new Set(["light", "medium", "heavy"]);
const VALID_TRUST_TIERS: ReadonlySet<TrustTier> = new Set(["public", "private", "regulated"]);
const VALID_FAMILIES: ReadonlySet<ModelFamily> = new Set([
  "openai",
  "anthropic",
  "google",
  "open_weights",
]);
const VALID_TRAFFIC_CLASSES: ReadonlySet<TrafficClass> = new Set([
  "interactive",
  "background",
  "swarm",
  "arena",
]);

const ALLOWED_MODELS_FLAGS = new Set([
  "class",
  "provider",
  "available",
  "json",
  "gateway",
  "auth-token-file",
  "plist-dir",
  "home",
  "help",
]);

const ALLOWED_PROFILES_FLAGS = new Set([
  "preset",
  "class",
  "weight",
  "trust",
  "zero-retention",
  "providers",
  "exclude-providers",
  "exclude-families",
  "traffic-class",
  "description",
  "json",
  "gateway",
  "auth-token-file",
  "admin-token-file",
  "plist-dir",
  "home",
  "help",
]);

const SAVE_ONLY_PROFILE_FLAGS = [
  "preset",
  "class",
  "weight",
  "trust",
  "zero-retention",
  "providers",
  "exclude-providers",
  "exclude-families",
  "traffic-class",
  "description",
] as const;

const MODELS_USAGE = [
  "Usage:",
  "  headrace models [list] [--class <taskClass>] [--provider <provider>] [--available]",
  "                  [--json] [--gateway <url>] [--auth-token-file <path>] [--home <dir>]",
  "  headrace models show <modelId> [--class <taskClass>] [--provider <provider>]",
  "                  [--json] [--gateway <url>] [--auth-token-file <path>] [--home <dir>]",
].join("\n");

const PROFILES_USAGE = [
  "Usage:",
  "  headrace profiles [list] [--json] [--gateway <url>] [--auth-token-file <path>] [--home <dir>]",
  "  headrace profiles show <id> [--json] [--gateway <url>] [--auth-token-file <path>] [--home <dir>]",
  "  headrace profiles save <id> [--preset <balanced|drain_first|quality_first|conserve_cost>]",
  "                              [--class <taskClass>] [--weight <light|medium|heavy>]",
  "                              [--trust <public|private|regulated>] [--zero-retention]",
  "                              [--providers <csv>] [--exclude-providers <csv>]",
  "                              [--exclude-families <csv>] [--traffic-class <tc>]",
  "                              [--description <text>] [--json]",
  "                              [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>]",
  "  headrace profiles delete <id> [--json] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>]",
].join("\n");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function resolveUserHomeDir(deps?: CliRuntimeDeps): string {
  return deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME ?? os.homedir();
}

function makeScrubber(
  tokens: Array<string | undefined>,
  homeDirs: Array<string | undefined>,
): (text: string) => string {
  const active = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  const activeHomes = [
    ...new Set(homeDirs.filter((h): h is string => typeof h === "string" && h.trim().length > 0)),
  ];
  return (text: string): string => {
    let out = text;
    for (const tok of active) {
      out = out.split(tok).join("[REDACTED]");
    }
    out = redactPotentialSecrets(out);
    if (activeHomes.length === 0) {
      return scrubProfileText(out);
    }
    for (const dir of activeHomes) {
      out = scrubProfileText(out, dir);
    }
    return out;
  };
}

function formatGatewayErrorMessage(
  status: number,
  text: string,
  parsed: Record<string, unknown> | null,
  parseFailed: boolean,
  scrub: (text: string) => string,
): string {
  if (parsed && typeof parsed.error === "string") {
    return scrub(parsed.error) || `Gateway returned HTTP ${status}.`;
  }
  if (parseFailed && text.trim()) {
    const scrubbed = scrub(text);
    const truncated = scrubbed.length > 200 ? scrubbed.slice(0, 200) : scrubbed;
    return truncated || `Gateway returned HTTP ${status}.`;
  }
  return `Gateway returned HTTP ${status}.`;
}

function buildRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(GATEWAY_REQUEST_TIMEOUT_MS);
  if (callerSignal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, callerSignal]);
  }
  return timeoutSignal;
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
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

function parseStrictJsonObject(rawText: string): {
  parsed: Record<string, unknown> | null;
  parseFailed: boolean;
} {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { parsed: null, parseFailed: false };
  }
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (isPlainObject(raw)) {
      return { parsed: raw, parseFailed: false };
    }
    return { parsed: null, parseFailed: true };
  } catch {
    return { parsed: null, parseFailed: true };
  }
}

function parseCsvEnumFlag<T extends string>(
  raw: string | boolean | undefined,
  validSet: ReadonlySet<T>,
  flagName: string,
): { ok: true; values: T[] | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, values: undefined };
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ok: false,
      error: `Flag '--${flagName}' requires a non-empty comma-separated list of: ${[...validSet].join(", ")}.`,
    };
  }
  const parts = raw.split(",");
  const seen = new Set<T>();
  const out: T[] = [];
  for (const part of parts) {
    const item = part.trim();
    if (!item || !validSet.has(item as T)) {
      return {
        ok: false,
        error: `Invalid value '${item}' in '--${flagName}'. Expected one of: ${[...validSet].join(", ")}.`,
      };
    }
    const typed = item as T;
    if (!seen.has(typed)) {
      seen.add(typed);
      out.push(typed);
    }
  }
  return { ok: true, values: out };
}

function hydrateOfflinePool(store: HeadraceStore, nowMs: number) {
  // Never synthesize a demo pool; load only saved accounts and hydrate persisted auth-state.
  const accounts = store.loadPool();
  const trajectoryTracker = new QuotaTrajectoryTracker();
  if (accounts.length > 0) {
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    try {
      authBroker.loadFromStore(store, accounts, trajectoryTracker, nowMs);
    } catch {
      // Ignore missing or corrupt auth-state.json in offline CLI read paths.
    }
    try {
      authBroker.reconcileClock(accounts, nowMs);
    } catch {
      // Preserve loaded accounts snapshot if clock reconciliation fails.
    }
    trajectoryTracker.recordPool(accounts, nowMs);
  }
  const customModels = store.loadCustomModels();
  const observations = store.loadObservations();
  const trajectories = trajectoryTracker.forecastPool(accounts, nowMs);
  return { accounts, customModels, observations, trajectories };
}

/**
 * CLI command:
 * `headrace models [list|show <modelId>] [--class <tc>] [--provider <p>] [--available]
 *                  [--json] [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--help]`
 */
export async function runModelsCommand(opts: ModelsCommandOptions): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = opts;
  const userHomeDir = resolveUserHomeDir(deps);
  const scrubHomeDirs = [store.homeDir, homeOverride, userHomeDir];
  const nowMs = deps?.nowMs ? deps.nowMs() : (opts.nowMs ?? Date.now());
  const scrubLocal = makeScrubber([], scrubHomeDirs);

  if (flags.help === true) {
    io.stdout(MODELS_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_MODELS_FLAGS.has(key)) {
      const safeFlag = scrubLocal(key) || "unknown";
      io.stderr(`Unknown flag '--${safeFlag}' for 'headrace models'.\n${MODELS_USAGE}`);
      return 1;
    }
  }

  if (flags.available !== undefined && typeof flags.available !== "boolean") {
    io.stderr("Flag '--available' does not accept a value.");
    return 1;
  }
  if (flags.json !== undefined && typeof flags.json !== "boolean") {
    io.stderr("Flag '--json' does not accept a value.");
    return 1;
  }

  const sub = positionals[0] ? positionals[0].trim().toLowerCase() : "list";
  const isShow = sub === "show";
  if (sub !== "list" && !isShow) {
    io.stderr(
      `Unknown subcommand '${scrubLocal(positionals[0] ?? "")}' for 'headrace models'.\n${MODELS_USAGE}`,
    );
    return 1;
  }
  if (!isShow && positionals.length > 1) {
    io.stderr(
      `Unexpected argument '${scrubLocal(positionals[1] ?? "")}' for 'headrace models list'.\n${MODELS_USAGE}`,
    );
    return 1;
  }
  if (isShow && positionals.length !== 2) {
    io.stderr(`'headrace models show' requires a single <modelId>.\n${MODELS_USAGE}`);
    return 1;
  }
  if (isShow && flags.available === true) {
    io.stderr("Flag '--available' cannot be combined with 'headrace models show'.");
    return 1;
  }

  let safeModelId: string | undefined;
  if (isShow) {
    try {
      safeModelId = assertSafeCatalogModelId(positionals[1] ?? "", userHomeDir);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid model ID."));
      return 1;
    }
  }

  let taskClass: TaskClass | undefined;
  if (flags.class !== undefined) {
    if (typeof flags.class !== "string" || !VALID_TASK_CLASSES.has(flags.class as TaskClass)) {
      io.stderr(
        `Invalid '--class' value '${scrubLocal(String(flags.class))}'. Expected one of: ${CANONICAL_TASK_CLASSES.join(", ")}.`,
      );
      return 1;
    }
    taskClass = flags.class as TaskClass;
  }

  let provider: ProviderKind | undefined;
  if (flags.provider !== undefined) {
    if (
      typeof flags.provider !== "string" ||
      !VALID_PROVIDERS.has(flags.provider as ProviderKind)
    ) {
      io.stderr(
        `Invalid '--provider' value '${scrubLocal(String(flags.provider))}'. Expected one of: ${[...VALID_PROVIDERS].join(", ")}.`,
      );
      return 1;
    }
    provider = flags.provider as ProviderKind;
  }

  const availableOnly = flags.available === true;
  const asJson = flags.json === true;

  // Live Gateway HTTP mode
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid HTTP or HTTPS URL.");
      return 1;
    }
    const rawGatewayUrl = flags.gateway.trim();
    let parsedGatewayUrl: URL;
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }

    let authTokenFile: string | undefined;
    if (flags["auth-token-file"] !== undefined) {
      if (typeof flags["auth-token-file"] !== "string" || !flags["auth-token-file"].trim()) {
        io.stderr("Flag '--auth-token-file' requires a non-empty file path.");
        return 1;
      }
      authTokenFile = flags["auth-token-file"].trim();
    }

    if (!LOOPBACK_HOSTS.has(parsedGatewayUrl.hostname.toLowerCase()) && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token for a non-loopback '--gateway' URL.");
      return 1;
    }

    const plistDir =
      typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
        ? flags["plist-dir"].trim()
        : undefined;

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        allowAdmin: false,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env: deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv,
        readTokenFile: helpers?.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    // Fail closed if caller tries to attach auth tokens to a non-loopback gateway URL.
    if (!target.isLoopback && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token for a non-loopback '--gateway' URL.");
      return 1;
    }

    const scrub = makeScrubber([target.authToken, target.adminToken], scrubHomeDirs);
    const headers: Record<string, string> = {};
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }

    const qs = new URLSearchParams();
    if (taskClass) qs.set("taskClass", taskClass);
    if (provider) qs.set("provider", provider);
    if (!isShow && availableOnly) qs.set("availableOnly", "true");
    const queryStr = qs.toString();
    const requestUrl = queryStr
      ? `${target.url}/api/models/catalog?${queryStr}`
      : `${target.url}/api/models/catalog`;

    const fetchFn = deps?.fetch ?? fetch;
    try {
      const res = await fetchFn(requestUrl, {
        method: "GET",
        headers,
        redirect: "error",
        signal: buildRequestSignal(io.signal),
      });
      const text = await readBoundedResponseText(res, MAX_GATEWAY_JSON_BYTES);
      const { parsed, parseFailed } = parseStrictJsonObject(text);
      if (!res.ok) {
        io.stderr(formatGatewayErrorMessage(res.status, text, parsed, parseFailed, scrub));
        return 1;
      }

      if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries)) {
        io.stderr("Gateway returned an invalid model catalog response.");
        return 1;
      }

      const safeMatrix = projectSafeModelCatalogMatrix(
        parsed as unknown as ModelCatalogMatrix,
        userHomeDir,
      );

      if (isShow && safeModelId) {
        const entry = safeMatrix.entries.find((e) => e.modelId === safeModelId);
        if (!entry) {
          io.stderr(`Model '${safeModelId}' not found in catalog.`);
          return 1;
        }
        if (asJson) {
          io.stdout(JSON.stringify(entry, null, 2));
        } else {
          io.stdout(formatModelCatalogDetail(entry, userHomeDir));
        }
        return 0;
      }

      if (asJson) {
        io.stdout(JSON.stringify(safeMatrix, null, 2));
      } else {
        io.stdout(formatModelCatalogTable(safeMatrix, userHomeDir));
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Offline local store execution
  try {
    const { accounts, customModels, observations, trajectories } = hydrateOfflinePool(store, nowMs);
    if (isShow && safeModelId) {
      const entry = getModelCatalogEntry(accounts, safeModelId, {
        taskClass,
        provider,
        observations,
        customModels,
        trajectories,
        nowMs,
        homeDir: userHomeDir,
      });
      if (!entry) {
        io.stderr(`Model '${safeModelId}' not found in catalog.`);
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify(entry, null, 2));
      } else {
        io.stdout(formatModelCatalogDetail(entry, userHomeDir));
      }
      return 0;
    }

    const matrix = buildModelCatalogMatrix(accounts, {
      taskClass,
      provider,
      availableOnly,
      observations,
      customModels,
      trajectories,
      nowMs,
      homeDir: userHomeDir,
    });
    if (asJson) {
      io.stdout(JSON.stringify(matrix, null, 2));
    } else {
      io.stdout(formatModelCatalogTable(matrix, userHomeDir));
    }
    return 0;
  } catch (err) {
    io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}

/**
 * CLI command:
 * `headrace profiles [list|show <id>|save <id>|delete <id>] [--preset <p>] [--class <tc>]
 *                    [--weight <w>] [--trust <tier>] [--zero-retention] [--providers <csv>]
 *                    [--exclude-providers <csv>] [--exclude-families <csv>] [--traffic-class <tc>]
 *                    [--description <text>] [--json] [--gateway <url>]
 *                    [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--help]`
 */
export async function runProfilesCommand(opts: ProfilesCommandOptions): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = opts;
  const userHomeDir = resolveUserHomeDir(deps);
  const scrubHomeDirs = [store.homeDir, homeOverride, userHomeDir];
  const nowMs = deps?.nowMs ? deps.nowMs() : (opts.nowMs ?? Date.now());
  const scrubLocal = makeScrubber([], scrubHomeDirs);

  if (flags.help === true) {
    io.stdout(PROFILES_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_PROFILES_FLAGS.has(key)) {
      const safeFlag = scrubLocal(key) || "unknown";
      io.stderr(`Unknown flag '--${safeFlag}' for 'headrace profiles'.\n${PROFILES_USAGE}`);
      return 1;
    }
  }

  if (flags.json !== undefined && typeof flags.json !== "boolean") {
    io.stderr("Flag '--json' does not accept a value.");
    return 1;
  }
  if (flags["zero-retention"] !== undefined && typeof flags["zero-retention"] !== "boolean") {
    io.stderr("Flag '--zero-retention' does not accept a value.");
    return 1;
  }

  const sub = positionals[0] ? positionals[0].trim().toLowerCase() : "list";
  if (sub !== "list" && sub !== "show" && sub !== "save" && sub !== "delete") {
    io.stderr(
      `Unknown subcommand '${scrubLocal(positionals[0] ?? "")}' for 'headrace profiles'.\n${PROFILES_USAGE}`,
    );
    return 1;
  }

  if (sub === "list" && positionals.length > 1) {
    io.stderr(
      `Unexpected argument '${scrubLocal(positionals[1] ?? "")}' for 'headrace profiles list'.\n${PROFILES_USAGE}`,
    );
    return 1;
  }
  if ((sub === "show" || sub === "save" || sub === "delete") && positionals.length !== 2) {
    io.stderr(`'headrace profiles ${sub}' requires a single <profileId>.\n${PROFILES_USAGE}`);
    return 1;
  }

  if (sub !== "save") {
    for (const saveFlag of SAVE_ONLY_PROFILE_FLAGS) {
      if (flags[saveFlag] !== undefined) {
        io.stderr(
          `Flag '--${saveFlag}' is only valid with 'headrace profiles save'.\n${PROFILES_USAGE}`,
        );
        return 1;
      }
    }
  }

  let safeId: string | undefined;
  if (sub === "show" || sub === "save" || sub === "delete") {
    try {
      safeId = assertSafeProfileId(positionals[1] ?? "", userHomeDir);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid profile ID."));
      return 1;
    }
  }

  let saveInput: RoutingProfileSaveInput | undefined;
  if (sub === "save" && safeId) {
    let preset: RoutingPreset = "balanced";
    if (flags.preset !== undefined) {
      if (typeof flags.preset !== "string" || !VALID_PRESETS.has(flags.preset as RoutingPreset)) {
        io.stderr(
          `Invalid '--preset' value '${scrubLocal(String(flags.preset))}'. Expected one of: ${[...VALID_PRESETS].join(", ")}.`,
        );
        return 1;
      }
      preset = flags.preset as RoutingPreset;
    }

    let taskClass: TaskClass | undefined;
    if (flags.class !== undefined) {
      if (typeof flags.class !== "string" || !VALID_TASK_CLASSES.has(flags.class as TaskClass)) {
        io.stderr(
          `Invalid '--class' value '${scrubLocal(String(flags.class))}'. Expected one of: ${CANONICAL_TASK_CLASSES.join(", ")}.`,
        );
        return 1;
      }
      taskClass = flags.class as TaskClass;
    }

    let weight: TaskWeight | undefined;
    if (flags.weight !== undefined) {
      if (typeof flags.weight !== "string" || !VALID_WEIGHTS.has(flags.weight as TaskWeight)) {
        io.stderr(
          `Invalid '--weight' value '${scrubLocal(String(flags.weight))}'. Expected one of: ${[...VALID_WEIGHTS].join(", ")}.`,
        );
        return 1;
      }
      weight = flags.weight as TaskWeight;
    }

    let trustTier: TrustTier | undefined;
    if (flags.trust !== undefined) {
      if (typeof flags.trust !== "string" || !VALID_TRUST_TIERS.has(flags.trust as TrustTier)) {
        io.stderr(
          `Invalid '--trust' value '${scrubLocal(String(flags.trust))}'. Expected one of: ${[...VALID_TRUST_TIERS].join(", ")}.`,
        );
        return 1;
      }
      trustTier = flags.trust as TrustTier;
    }

    let trafficClass: TrafficClass | undefined;
    if (flags["traffic-class"] !== undefined) {
      if (
        typeof flags["traffic-class"] !== "string" ||
        !VALID_TRAFFIC_CLASSES.has(flags["traffic-class"] as TrafficClass)
      ) {
        io.stderr(
          `Invalid '--traffic-class' value '${scrubLocal(String(flags["traffic-class"]))}'. Expected one of: ${[...VALID_TRAFFIC_CLASSES].join(", ")}.`,
        );
        return 1;
      }
      trafficClass = flags["traffic-class"] as TrafficClass;
    }

    const prefRes = parseCsvEnumFlag(flags.providers, VALID_PROVIDERS, "providers");
    if (!prefRes.ok) {
      io.stderr(scrubLocal(prefRes.error));
      return 1;
    }

    const exclProvRes = parseCsvEnumFlag(
      flags["exclude-providers"],
      VALID_PROVIDERS,
      "exclude-providers",
    );
    if (!exclProvRes.ok) {
      io.stderr(scrubLocal(exclProvRes.error));
      return 1;
    }

    const exclFamRes = parseCsvEnumFlag(
      flags["exclude-families"],
      VALID_FAMILIES,
      "exclude-families",
    );
    if (!exclFamRes.ok) {
      io.stderr(scrubLocal(exclFamRes.error));
      return 1;
    }

    let description: string | undefined;
    if (flags.description !== undefined) {
      if (typeof flags.description !== "string") {
        io.stderr("Flag '--description' requires a string value.");
        return 1;
      }
      description = flags.description;
    }

    saveInput = {
      id: safeId,
      preset,
      ...(description !== undefined ? { description } : {}),
      ...(taskClass !== undefined ? { taskClass } : {}),
      ...(weight !== undefined ? { weight } : {}),
      ...(trustTier !== undefined ? { trustTier } : {}),
      ...(flags["zero-retention"] === true ? { requireZeroDataRetention: true } : {}),
      ...(prefRes.values !== undefined ? { preferredProviders: prefRes.values } : {}),
      ...(exclProvRes.values !== undefined ? { excludedProviders: exclProvRes.values } : {}),
      ...(exclFamRes.values !== undefined ? { excludedFamilies: exclFamRes.values } : {}),
      ...(trafficClass !== undefined ? { trafficClass } : {}),
    };

    try {
      validateRoutingProfileInput(saveInput, userHomeDir);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid routing profile."));
      return 1;
    }
  }

  const asJson = flags.json === true;

  // Live Gateway HTTP mode
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid HTTP or HTTPS URL.");
      return 1;
    }
    const rawGatewayUrl = flags.gateway.trim();
    let parsedGatewayUrl: URL;
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }

    let authTokenFile: string | undefined;
    if (flags["auth-token-file"] !== undefined) {
      if (typeof flags["auth-token-file"] !== "string" || !flags["auth-token-file"].trim()) {
        io.stderr("Flag '--auth-token-file' requires a non-empty file path.");
        return 1;
      }
      authTokenFile = flags["auth-token-file"].trim();
    }

    let adminTokenFile: string | undefined;
    if (flags["admin-token-file"] !== undefined) {
      if (typeof flags["admin-token-file"] !== "string" || !flags["admin-token-file"].trim()) {
        io.stderr("Flag '--admin-token-file' requires a non-empty file path.");
        return 1;
      }
      adminTokenFile = flags["admin-token-file"].trim();
    }

    if (
      !LOOPBACK_HOSTS.has(parsedGatewayUrl.hostname.toLowerCase()) &&
      (authTokenFile || adminTokenFile)
    ) {
      io.stderr("Refusing to attach gateway auth/admin tokens for a non-loopback '--gateway' URL.");
      return 1;
    }

    const plistDir =
      typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
        ? flags["plist-dir"].trim()
        : undefined;

    const needsAdmin = sub === "save" || sub === "delete";

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        adminTokenFile,
        allowAdmin: needsAdmin,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env: deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv,
        readTokenFile: helpers?.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    // Fail closed if caller tries to attach auth/admin tokens to a non-loopback gateway URL.
    if (!target.isLoopback && (authTokenFile || adminTokenFile)) {
      io.stderr("Refusing to attach gateway auth/admin tokens for a non-loopback '--gateway' URL.");
      return 1;
    }

    const scrub = makeScrubber([target.authToken, target.adminToken], scrubHomeDirs);
    const headers: Record<string, string> = {};
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }
    if (target.isLoopback && needsAdmin && target.adminToken) {
      headers["x-headrace-admin-token"] = target.adminToken;
    }

    let requestUrl = `${target.url}/api/profiles`;
    let method: "GET" | "PUT" | "DELETE" = "GET";
    let bodyJson: string | undefined;

    if (sub === "show" && safeId) {
      requestUrl = `${target.url}/api/profiles/${encodeURIComponent(safeId)}`;
      method = "GET";
    } else if (sub === "save" && safeId && saveInput) {
      requestUrl = `${target.url}/api/profiles/${encodeURIComponent(safeId)}`;
      method = "PUT";
      headers["content-type"] = "application/json";
      bodyJson = JSON.stringify(saveInput);
    } else if (sub === "delete" && safeId) {
      requestUrl = `${target.url}/api/profiles/${encodeURIComponent(safeId)}`;
      method = "DELETE";
    }

    const fetchFn = deps?.fetch ?? fetch;
    try {
      const res = await fetchFn(requestUrl, {
        method,
        headers,
        ...(bodyJson !== undefined ? { body: bodyJson } : {}),
        redirect: "error",
        signal: buildRequestSignal(io.signal),
      });
      const text = await readBoundedResponseText(res, MAX_GATEWAY_JSON_BYTES);
      const { parsed, parseFailed } = parseStrictJsonObject(text);
      if (!res.ok) {
        io.stderr(formatGatewayErrorMessage(res.status, text, parsed, parseFailed, scrub));
        return 1;
      }

      if (!parsed) {
        io.stderr("Gateway returned an invalid or empty profiles response.");
        return 1;
      }

      if (sub === "list") {
        if (!Array.isArray(parsed.profiles)) {
          io.stderr("Gateway profiles response is missing required 'profiles' array.");
          return 1;
        }
        const safeProfiles = (parsed.profiles as RoutingProfile[])
          .filter((p) => isPlainObject(p) && typeof p.id === "string")
          .map((p) => projectSafeRoutingProfile(p, userHomeDir));
        const builtinCount = safeProfiles.filter((p) => p.source === "builtin").length;
        const payload = {
          profiles: safeProfiles,
          builtinCount,
          userCount: safeProfiles.length - builtinCount,
        };
        if (asJson) {
          io.stdout(JSON.stringify(payload, null, 2));
        } else {
          io.stdout(formatProfilesTable(safeProfiles, userHomeDir));
        }
        return 0;
      }

      if (sub === "show" || sub === "save") {
        if (!isPlainObject(parsed.profile) || typeof parsed.profile.id !== "string") {
          io.stderr("Gateway profile response is missing required 'profile' object.");
          return 1;
        }
        const safeProfile = projectSafeRoutingProfile(
          parsed.profile as unknown as RoutingProfile,
          userHomeDir,
        );
        if (asJson) {
          io.stdout(JSON.stringify({ profile: safeProfile }, null, 2));
        } else {
          io.stdout(formatProfileDetail(safeProfile, userHomeDir));
        }
        return 0;
      }

      // delete
      if (parsed.deleted !== true || typeof parsed.id !== "string") {
        io.stderr("Gateway profile delete response is invalid.");
        return 1;
      }
      const deletedId = assertSafeProfileId(parsed.id, userHomeDir);
      if (asJson) {
        io.stdout(JSON.stringify({ deleted: true, id: deletedId }, null, 2));
      } else {
        io.stdout(`Deleted routing profile '${deletedId}'.`);
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Offline local store execution
  try {
    if (sub === "list") {
      const profiles = listRoutingProfiles(store, userHomeDir).map((p) =>
        projectSafeRoutingProfile(p, userHomeDir),
      );
      const builtinCount = profiles.filter((p) => p.source === "builtin").length;
      if (asJson) {
        io.stdout(
          JSON.stringify(
            { profiles, builtinCount, userCount: profiles.length - builtinCount },
            null,
            2,
          ),
        );
      } else {
        io.stdout(formatProfilesTable(profiles, userHomeDir));
      }
      return 0;
    }

    if (sub === "show" && safeId) {
      const profile = resolveRoutingProfile(store, safeId, userHomeDir);
      if (!profile) {
        io.stderr(`Routing profile '${safeId}' not found.`);
        return 1;
      }
      const safeProfile = projectSafeRoutingProfile(profile, userHomeDir);
      if (asJson) {
        io.stdout(JSON.stringify({ profile: safeProfile }, null, 2));
      } else {
        io.stdout(formatProfileDetail(safeProfile, userHomeDir));
      }
      return 0;
    }

    if (sub === "save" && saveInput) {
      const saved = await saveUserRoutingProfile(store, saveInput, nowMs, userHomeDir);
      const safeProfile = projectSafeRoutingProfile(saved, userHomeDir);
      if (asJson) {
        io.stdout(JSON.stringify({ profile: safeProfile }, null, 2));
      } else {
        io.stdout(formatProfileDetail(safeProfile, userHomeDir));
      }
      return 0;
    }

    if (sub === "delete" && safeId) {
      const res = await deleteUserRoutingProfile(store, safeId, nowMs, userHomeDir);
      if (!res.deleted) {
        io.stderr(`Routing profile '${safeId}' not found.`);
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify({ deleted: true, id: safeId }, null, 2));
      } else {
        io.stdout(`Deleted routing profile '${safeId}'.`);
      }
      return 0;
    }

    io.stderr(PROFILES_USAGE);
    return 1;
  } catch (err) {
    const rawMsg =
      err instanceof ProfileConflictError ||
      err instanceof ProfileValidationError ||
      err instanceof Error
        ? err.message
        : String(err);
    io.stderr(scrubLocal(rawMsg));
    return 1;
  }
}
