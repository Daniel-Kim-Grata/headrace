import os from "node:os";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  AuthBroker,
  DEFAULT_WORKSPACE_HOURS,
  DEFAULT_WORKSPACE_LIMIT,
  type HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  type LocalTelemetrySnapshot,
  MAX_WORKSPACE_HOURS,
  MIN_WORKSPACE_HOURS,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  type WorkspaceContextSummary,
  type WorkspaceHandoffDossier,
  WorkspacesNotFoundError,
  type WorkspacesReport,
  WorkspacesValidationError,
  assertSafeWorkspaceRepoSlug,
  buildWorkspaceHandoffDossier,
  buildWorkspacesReport,
  collectLocalTelemetry,
  discoverRecoverableStalledSessions,
  formatWorkspaceDetail,
  formatWorkspacesTable,
  parseWorkspaceHours,
  parseWorkspaceLimit,
  projectSafeWorkspaceContextSummary,
  projectSafeWorkspaceHandoffDossier,
  projectSafeWorkspacesReport,
  redactPotentialSecrets,
  scrubWorkspaceText,
} from "@headrace/core";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_WORKSPACE_RESPONSE_BYTES = 8 * 1024 * 1024;
const GATEWAY_WORKSPACE_TIMEOUT_MS = 10_000;

const ALLOWED_WORKSPACE_FLAGS = new Set([
  "hours",
  "limit",
  "format",
  "json",
  "gateway",
  "auth-token-file",
  "plist-dir",
  "home",
  "help",
]);

const WORKSPACE_USAGE = [
  "Usage:",
  "  headrace workspace [list] [--hours <1..720>] [--limit <1..100>] [--json]",
  "                            [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
  "  headrace workspace show <repo> [--hours <1..720>] [--json]",
  "                                 [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
  "  headrace workspace handoff <repo> [--hours <1..720>] [--format markdown|json] [--json]",
  "                                    [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
].join("\n");

export interface WorkspaceCommandIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  signal?: AbortSignal;
}

export interface WorkspaceCommandHelpers {
  resolveHomeDir?: (homeOverride?: string) => string;
  readGatewayTokenFile?: (filePath: string) => string;
  loadHydratedPoolContext?: CliCommandHelpers["loadHydratedPoolContext"];
  [key: string]: unknown;
}

export interface RunWorkspaceCommandParams {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs: number;
  io: WorkspaceCommandIo;
  helpers?: WorkspaceCommandHelpers;
  deps?: CliRuntimeDeps;
}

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
      return scrubWorkspaceText(out);
    }
    for (const dir of activeHomes) {
      out = scrubWorkspaceText(out, dir);
    }
    return out;
  };
}

function scrubMultilineOutput(
  text: string,
  tokens: Array<string | undefined>,
  homeDirs: Array<string | undefined>,
): string {
  const activeTokens = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  let preScrubbed = text;
  for (const tok of activeTokens) {
    preScrubbed = preScrubbed.split(tok).join("[REDACTED]");
  }
  // Redact multi-line PEM blocks and bearer/key patterns on the full payload BEFORE line splitting.
  preScrubbed = redactPotentialSecrets(preScrubbed);
  const scrubLine = makeScrubber(activeTokens, homeDirs);
  return preScrubbed
    .split(/\r?\n/)
    .map((line) => scrubLine(line))
    .join("\n")
    .trimEnd();
}

function buildRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(GATEWAY_WORKSPACE_TIMEOUT_MS);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return callerSignal;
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

/**
 * Always scrubs the FULL HTTP error body BEFORE truncating so secrets or host paths
 * spanning a truncation boundary can never evade redaction.
 */
function formatGatewayErrorMessage(
  status: number,
  text: string,
  parsed: Record<string, unknown> | null,
  parseFailed: boolean,
  scrub: (text: string) => string,
): string {
  if (parsed && typeof parsed.error === "string") {
    const scrubbed = scrub(parsed.error);
    const truncated = scrubbed.length > 300 ? scrubbed.slice(0, 300) : scrubbed;
    return truncated || `Gateway returned HTTP ${status}.`;
  }
  if (parseFailed && text.trim()) {
    const scrubbed = scrub(text);
    const truncated = scrubbed.length > 200 ? scrubbed.slice(0, 200) : scrubbed;
    return truncated || `Gateway returned HTTP ${status}.`;
  }
  return `Gateway returned HTTP ${status}.`;
}

function hydrateOfflinePool(
  store: HeadraceStore,
  nowMs: number,
  helpers?: WorkspaceCommandHelpers,
) {
  if (typeof helpers?.loadHydratedPoolContext === "function") {
    return helpers.loadHydratedPoolContext(store, nowMs);
  }
  const pool = store.loadPool();
  const authBroker = new AuthBroker({ lockDir: store.locksDir });
  const trajectoryTracker = new QuotaTrajectoryTracker();
  if (pool.length > 0) {
    try {
      authBroker.loadFromStore(store, pool, trajectoryTracker, nowMs);
    } catch {
      // Ignore missing or corrupt auth-state in offline read path.
    }
    try {
      authBroker.reconcileClock(pool, nowMs);
    } catch {
      // Keep loaded accounts snapshot if clock reconciliation fails.
    }
    trajectoryTracker.recordPool(pool, nowMs);
  }
  let customModels: ReturnType<HeadraceStore["loadCustomModels"]> = {};
  try {
    customModels = store.loadCustomModels();
  } catch {
    customModels = {};
  }
  return { pool, authBroker, trajectoryTracker, customModels };
}

/**
 * Executes `headrace workspace` / `headrace workspaces`:
 * - `headrace workspace [list] [--hours <1..720>] [--limit <1..100>] [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>] [--help]`
 * - `headrace workspace show <repo> [--hours <1..720>] [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]`
 * - `headrace workspace handoff <repo> [--hours <1..720>] [--format markdown|json] [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]`
 */
export async function runWorkspaceCommand(params: RunWorkspaceCommandParams): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = params;
  const userHomeDir = resolveUserHomeDir(deps);
  const scrubHomeDirs = [store.homeDir, homeOverride, userHomeDir];
  const scrubLocal = makeScrubber([], scrubHomeDirs);

  if (flags.help === true) {
    io.stdout(WORKSPACE_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_WORKSPACE_FLAGS.has(key)) {
      const safeFlag = scrubLocal(key) || "unknown";
      io.stderr(
        `Unknown or unsupported flag '--${safeFlag}' for 'headrace workspace'.\n${WORKSPACE_USAGE}`,
      );
      return 1;
    }
  }

  if (flags.json !== undefined && typeof flags.json !== "boolean") {
    io.stderr("Flag '--json' does not accept a value.");
    return 1;
  }

  const sub = positionals[0] ?? "list";
  const isList = sub === "list";
  const isShow = sub === "show";
  const isHandoff = sub === "handoff";

  if (!isList && !isShow && !isHandoff) {
    io.stderr(
      `Unknown subcommand '${scrubLocal(sub) || "unknown"}' for 'headrace workspace'.\n${WORKSPACE_USAGE}`,
    );
    return 1;
  }

  if (isList && positionals.length > 1) {
    io.stderr(
      `Unexpected argument '${scrubLocal(positionals[1] ?? "") || "arg"}' for 'headrace workspace list'.\n${WORKSPACE_USAGE}`,
    );
    return 1;
  }

  if ((isShow || isHandoff) && positionals.length !== 2) {
    io.stderr(`'headrace workspace ${sub}' requires a single <repo> argument.\n${WORKSPACE_USAGE}`);
    return 1;
  }

  if ((isList || isShow) && flags.format !== undefined) {
    io.stderr(`Flag '--format' is only supported on 'headrace workspace handoff'.`);
    return 1;
  }

  if ((isShow || isHandoff) && flags.limit !== undefined) {
    io.stderr(`Flag '--limit' is only supported on 'headrace workspace list'.`);
    return 1;
  }

  const asJson = flags.json === true;
  let handoffFormat: "markdown" | "json" = asJson ? "json" : "markdown";
  if (isHandoff && flags.format !== undefined) {
    if (
      typeof flags.format !== "string" ||
      (flags.format !== "markdown" && flags.format !== "json")
    ) {
      io.stderr("Flag '--format' must be 'markdown' or 'json'.");
      return 1;
    }
    if (asJson && flags.format === "markdown") {
      io.stderr("Cannot combine '--json' with '--format markdown'.");
      return 1;
    }
    handoffFormat = flags.format;
  }

  let hours = DEFAULT_WORKSPACE_HOURS;
  if (flags.hours !== undefined) {
    if (typeof flags.hours !== "string") {
      io.stderr("Flag '--hours' requires an integer between 1 and 720.");
      return 1;
    }
    try {
      hours = parseWorkspaceHours(flags.hours);
    } catch (err) {
      io.stderr(
        scrubLocal(
          err instanceof WorkspacesValidationError || err instanceof Error
            ? err.message
            : "Flag '--hours' requires an integer between 1 and 720.",
        ),
      );
      return 1;
    }
  }

  let limit = DEFAULT_WORKSPACE_LIMIT;
  if (isList && flags.limit !== undefined) {
    if (typeof flags.limit !== "string") {
      io.stderr("Flag '--limit' requires an integer between 1 and 100.");
      return 1;
    }
    try {
      limit = parseWorkspaceLimit(flags.limit);
    } catch (err) {
      io.stderr(
        scrubLocal(
          err instanceof WorkspacesValidationError || err instanceof Error
            ? err.message
            : "Flag '--limit' requires an integer between 1 and 100.",
        ),
      );
      return 1;
    }
  }

  let safeRepo: string | undefined;
  if (isShow || isHandoff) {
    try {
      safeRepo = assertSafeWorkspaceRepoSlug(positionals[1] ?? "", userHomeDir);
    } catch (err) {
      io.stderr(
        scrubLocal(
          err instanceof WorkspacesValidationError || err instanceof Error
            ? err.message
            : "Invalid workspace repository slug.",
        ),
      );
      return 1;
    }
  }

  let plistDir: string | undefined;
  if (flags["plist-dir"] !== undefined) {
    if (typeof flags["plist-dir"] !== "string" || !flags["plist-dir"].trim()) {
      io.stderr("Flag '--plist-dir' requires a non-empty directory path.");
      return 1;
    }
    plistDir = flags["plist-dir"].trim();
  }

  // Live Gateway HTTP mode (`--gateway <url>`)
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

    // Enforce pre-read refusal BEFORE calling resolveLocalGatewayBridgeTarget so vault/token
    // files are NEVER touched on disk for non-loopback URLs!
    if (!isLoopbackUrl(parsedGatewayUrl) && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token for a non-loopback '--gateway' URL.");
      return 1;
    }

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

    if (!target.isLoopback && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token for a non-loopback '--gateway' URL.");
      return 1;
    }

    const scrub = makeScrubber([target.authToken, target.adminToken], scrubHomeDirs);
    const headers: Record<string, string> = {};
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }

    const fetchFn = deps?.fetch ?? fetch;
    try {
      if (isList) {
        const requestUrl = `${target.url}/api/workspaces?hours=${hours}&limit=${limit}`;
        const res = await fetchFn(requestUrl, {
          method: "GET",
          headers,
          redirect: "error",
          signal: buildRequestSignal(io.signal),
        });
        const text = await readBoundedResponseText(res, MAX_GATEWAY_WORKSPACE_RESPONSE_BYTES);
        const { parsed, parseFailed } = parseStrictJsonObject(text);
        if (!res.ok) {
          io.stderr(formatGatewayErrorMessage(res.status, text, parsed, parseFailed, scrub));
          return 1;
        }
        if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.workspaces)) {
          io.stderr("Gateway returned an invalid workspaces report payload.");
          return 1;
        }
        const safeReport = projectSafeWorkspacesReport(
          parsed as unknown as WorkspacesReport,
          userHomeDir,
        );
        if (asJson) {
          io.stdout(JSON.stringify(safeReport, null, 2));
        } else {
          io.stdout(formatWorkspacesTable(safeReport, userHomeDir).trimEnd());
        }
        return 0;
      }

      if (isShow && safeRepo) {
        const requestUrl = `${target.url}/api/workspaces/${encodeURIComponent(safeRepo)}?hours=${hours}`;
        const res = await fetchFn(requestUrl, {
          method: "GET",
          headers,
          redirect: "error",
          signal: buildRequestSignal(io.signal),
        });
        const text = await readBoundedResponseText(res, MAX_GATEWAY_WORKSPACE_RESPONSE_BYTES);
        const { parsed, parseFailed } = parseStrictJsonObject(text);
        if (!res.ok) {
          io.stderr(formatGatewayErrorMessage(res.status, text, parsed, parseFailed, scrub));
          return 1;
        }
        if (!parsed || parsed.schemaVersion !== 1 || !isPlainObject(parsed.workspace)) {
          io.stderr("Gateway returned an invalid workspace detail payload.");
          return 1;
        }
        const safeWorkspace = projectSafeWorkspaceContextSummary(
          parsed.workspace as unknown as WorkspaceContextSummary,
          userHomeDir,
        );
        if (!safeWorkspace) {
          io.stderr("Gateway returned an invalid workspace detail payload.");
          return 1;
        }
        const safeCapturedAt =
          typeof parsed.capturedAt === "string" && Number.isFinite(Date.parse(parsed.capturedAt))
            ? new Date(Date.parse(parsed.capturedAt)).toISOString()
            : new Date(params.nowMs).toISOString();
        const safeHours =
          typeof parsed.hours === "number" &&
          Number.isInteger(parsed.hours) &&
          parsed.hours >= MIN_WORKSPACE_HOURS &&
          parsed.hours <= MAX_WORKSPACE_HOURS
            ? parsed.hours
            : hours;
        if (asJson) {
          io.stdout(
            JSON.stringify(
              {
                schemaVersion: 1,
                capturedAt: safeCapturedAt,
                hours: safeHours,
                workspace: safeWorkspace,
              },
              null,
              2,
            ),
          );
        } else {
          io.stdout(formatWorkspaceDetail(safeWorkspace, userHomeDir).trimEnd());
        }
        return 0;
      }

      // Handoff dossier via Gateway
      if (isHandoff && safeRepo) {
        const requestUrl = `${target.url}/api/workspaces/${encodeURIComponent(safeRepo)}/handoff?format=${handoffFormat}&hours=${hours}`;
        const res = await fetchFn(requestUrl, {
          method: "GET",
          headers,
          redirect: "error",
          signal: buildRequestSignal(io.signal),
        });
        const text = await readBoundedResponseText(res, MAX_GATEWAY_WORKSPACE_RESPONSE_BYTES);
        if (!res.ok) {
          const { parsed, parseFailed } = parseStrictJsonObject(text);
          io.stderr(formatGatewayErrorMessage(res.status, text, parsed, parseFailed, scrub));
          return 1;
        }

        if (handoffFormat === "markdown") {
          const cleanedMd = scrubMultilineOutput(
            text,
            [target.authToken, target.adminToken],
            scrubHomeDirs,
          );
          if (!cleanedMd) {
            io.stderr("Gateway returned an empty workspace handoff brief.");
            return 1;
          }
          io.stdout(cleanedMd);
          return 0;
        }

        const { parsed } = parseStrictJsonObject(text);
        if (
          !parsed ||
          parsed.schemaVersion !== 1 ||
          typeof parsed.repo !== "string" ||
          !isPlainObject(parsed.workspace)
        ) {
          io.stderr("Gateway returned an invalid workspace handoff dossier payload.");
          return 1;
        }
        const safeDossier = projectSafeWorkspaceHandoffDossier(
          parsed as unknown as WorkspaceHandoffDossier,
          userHomeDir,
        );
        io.stdout(JSON.stringify(safeDossier, null, 2));
        return 0;
      }

      return 1;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Offline local execution
  const nowMs = deps?.nowMs ? deps.nowMs() : params.nowMs;
  const hiveStore = new HiveMemoryStore(store);
  const coordStore = new HiveCoordinationStore(store);

  try {
    const { pool, authBroker, trajectoryTracker, customModels } = hydrateOfflinePool(
      store,
      nowMs,
      helpers,
    );
    const quotaReservations = new QuotaReservationBook();
    let observations: ReturnType<HeadraceStore["loadObservations"]> = [];
    try {
      observations = store.loadObservations();
    } catch {
      observations = [];
    }
    const routerOptions = {
      nowMs,
      observations,
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      trajectories: trajectoryTracker.forecastPool(pool, nowMs),
      providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
      quotaReservations,
    };

    let telemetry: LocalTelemetrySnapshot | undefined;
    try {
      if (deps?.collectLocalTelemetry) {
        telemetry = await deps.collectLocalTelemetry({
          pool,
          homeDir: userHomeDir,
          windowHours: hours,
          nowMs,
        });
      } else if (!deps?.radarScanRoots && !deps?.antigravityBrainRoots) {
        telemetry = await collectLocalTelemetry({
          pool,
          homeDir: userHomeDir,
          windowHours: hours,
          nowMs,
        });
      }
    } catch {
      telemetry = undefined;
    }

    let recoverableStalled: Awaited<
      ReturnType<typeof discoverRecoverableStalledSessions>
    >["stalledSessions"] = [];
    try {
      const discovered = await discoverRecoverableStalledSessions({
        pool,
        telemetry,
        homeDir: userHomeDir,
        scanRoots: deps?.radarScanRoots,
        antigravityBrainRoots: deps?.antigravityBrainRoots,
        preset: "drain_first",
        routerOptions,
        nowMs,
      });
      recoverableStalled = discovered.stalledSessions;
    } catch {
      recoverableStalled = [];
    }

    if (isList) {
      const report = buildWorkspacesReport({
        store,
        hiveStore,
        coordStore,
        telemetry,
        accounts: pool,
        recoverableStalled,
        hours,
        limit,
        nowMs,
        homeDir: userHomeDir,
      });
      if (asJson) {
        io.stdout(JSON.stringify(report, null, 2));
      } else {
        io.stdout(formatWorkspacesTable(report, userHomeDir).trimEnd());
      }
      return 0;
    }

    if (isShow && safeRepo) {
      const report = buildWorkspacesReport({
        store,
        hiveStore,
        coordStore,
        telemetry,
        accounts: pool,
        recoverableStalled,
        repo: safeRepo,
        hours,
        limit: 100,
        nowMs,
        homeDir: userHomeDir,
      });
      const found = report.workspaces.find((w) => w.repo.toLowerCase() === safeRepo.toLowerCase());
      if (!found) {
        io.stderr(`Workspace '${safeRepo}' not found.`);
        return 1;
      }
      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              schemaVersion: 1,
              capturedAt: report.capturedAt,
              hours: report.hours,
              workspace: found,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(formatWorkspaceDetail(found, userHomeDir).trimEnd());
      }
      return 0;
    }

    if (isHandoff && safeRepo) {
      const dossier = buildWorkspaceHandoffDossier({
        store,
        hiveStore,
        coordStore,
        telemetry,
        accounts: pool,
        recoverableStalled,
        repo: safeRepo,
        hours,
        nowMs,
        homeDir: userHomeDir,
      });
      if (handoffFormat === "json") {
        io.stdout(JSON.stringify(dossier, null, 2));
      } else {
        io.stdout(dossier.markdown.trimEnd());
      }
      return 0;
    }

    return 1;
  } catch (err) {
    if (err instanceof WorkspacesNotFoundError || err instanceof WorkspacesValidationError) {
      io.stderr(scrubLocal(err.message));
      return 1;
    }
    io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
