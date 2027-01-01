import {
  AuthBroker,
  type AutopilotCalibrationPreview,
  type AutopilotConfig,
  type AutopilotConfigPatch,
  type AutopilotPersistedState,
  type AutopilotStatusDisplayInput,
  type AutopilotTickResult,
  AutopilotValidationError,
  type HeadraceStore,
  MAX_AUTOPILOT_COOLDOWN_HOURS,
  MAX_AUTOPILOT_LEDGER_SAMPLES,
  MAX_AUTOPILOT_MAX_DRIFT_PCT,
  MIN_AUTOPILOT_COOLDOWN_HOURS,
  MIN_AUTOPILOT_LEDGER_SAMPLES,
  MIN_AUTOPILOT_MAX_DRIFT_PCT,
  QuotaTrajectoryTracker,
  type ResetWindowRecommendation,
  buildResetWindowRecommendations,
  computeAutopilotCalibrationPreview,
  evaluateAutopilotTick,
  formatAutopilotStatus,
  loadAutopilotDocument,
  projectSafeAutopilotCalibrationPreview,
  projectSafeAutopilotDocument,
  projectSafeAutopilotResult,
  projectSafeResetRecommendations,
  redactPotentialSecrets,
  resetAutopilotConfig,
  saveAutopilotConfig,
  scrubAutopilotText,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

export interface AutopilotCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs?: number;
  io: CliCommandIo;
  helpers?: Partial<CliCommandHelpers>;
  deps?: CliRuntimeDeps;
}

interface AutopilotStatusOutput {
  config: AutopilotConfig;
  state: AutopilotPersistedState;
  recommendations: ResetWindowRecommendation[];
  calibrationPreview?: AutopilotCalibrationPreview;
}

const MAX_GATEWAY_JSON_BYTES = 8 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;
const STRICT_INT_REGEX = /^\d+$/;
const STRICT_DECIMAL_REGEX = /^\d+(?:\.\d+)?$/;

const ALLOWED_FLAGS = new Set([
  "auto-calibrate",
  "reset-alerts",
  "min-samples",
  "cooldown-hours",
  "max-drift",
  "mode",
  "dry-run",
  "json",
  "gateway",
  "auth-token-file",
  "admin-token-file",
  "plist-dir",
  "home",
  "help",
]);

const SET_ONLY_FLAGS = [
  "auto-calibrate",
  "reset-alerts",
  "min-samples",
  "cooldown-hours",
  "max-drift",
  "mode",
] as const;

const AUTOPILOT_USAGE = [
  "Usage:",
  "  headrace autopilot [status] [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]",
  "  headrace autopilot set [--auto-calibrate on|off] [--reset-alerts on|off]",
  `                         [--min-samples <${MIN_AUTOPILOT_LEDGER_SAMPLES}..${MAX_AUTOPILOT_LEDGER_SAMPLES}>] [--cooldown-hours <${MIN_AUTOPILOT_COOLDOWN_HOURS}..${MAX_AUTOPILOT_COOLDOWN_HOURS}>] [--max-drift <${MIN_AUTOPILOT_MAX_DRIFT_PCT}..${MAX_AUTOPILOT_MAX_DRIFT_PCT}>]`,
  "                         [--mode merge|replace] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
  "  headrace autopilot run [--dry-run] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
  "  headrace autopilot reset [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
].join("\n");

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

function parseToggleFlag(
  raw: string | boolean | undefined,
  flagName: string,
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw === "boolean") return { ok: true, value: raw };
  const lower = raw.trim().toLowerCase();
  if (lower === "on" || lower === "true") return { ok: true, value: true };
  if (lower === "off" || lower === "false") return { ok: true, value: false };
  return {
    ok: false,
    error: `Invalid '--${flagName}' value '${raw}': expected on, off, true, or false.`,
  };
}

function parseStrictIntRangeFlag(
  raw: string | boolean | undefined,
  flagName: string,
  min: number,
  max: number,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || !STRICT_INT_REGEX.test(raw.trim())) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value '${String(raw)}': expected an integer between ${min} and ${max}.`,
    };
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value '${raw.trim()}': must be between ${min} and ${max}.`,
    };
  }
  return { ok: true, value: parsed };
}

function parseStrictDecimalRangeFlag(
  raw: string | boolean | undefined,
  flagName: string,
  min: number,
  max: number,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || !STRICT_DECIMAL_REGEX.test(raw.trim())) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value '${String(raw)}': expected a number between ${min} and ${max}.`,
    };
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value '${raw.trim()}': must be between ${min} and ${max}.`,
    };
  }
  return { ok: true, value: parsed };
}

function parseDryRunFlag(
  raw: string | boolean | undefined,
): { ok: true; value: boolean } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: false };
  if (typeof raw === "boolean") return { ok: true, value: raw };
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1") return { ok: true, value: true };
  if (lower === "false" || lower === "0") return { ok: true, value: false };
  return {
    ok: false,
    error: `Invalid '--dry-run' value '${raw}': expected boolean.`,
  };
}

function buildRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(GATEWAY_REQUEST_TIMEOUT_MS);
  if (callerSignal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, callerSignal]);
  }
  return timeoutSignal;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getFreshRecentTransitions(
  state: AutopilotPersistedState,
): AutopilotPersistedState["recentResetTransitions"] {
  if (!state.lastTickAt || state.recentResetTransitions.length === 0) return [];
  return state.recentResetTransitions.filter((t) => t.detectedAt === state.lastTickAt);
}

/**
 * CLI command:
 * `headrace autopilot [status|set|run|reset] [--auto-calibrate on|off] [--reset-alerts on|off]
 *                     [--min-samples N] [--cooldown-hours N] [--max-drift N] [--dry-run]
 *                     [--json] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>]`
 */
export async function runAutopilotCommand(opts: AutopilotCommandOptions): Promise<number> {
  const { positionals, flags, store, io, helpers, deps } = opts;
  const effectiveHome = opts.homeOverride ?? store.homeDir;
  const nowMs = deps?.nowMs ? deps.nowMs() : (opts.nowMs ?? Date.now());
  const asJson = flags.json === true;

  if (flags.help === true) {
    io.stdout(AUTOPILOT_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_FLAGS.has(key)) {
      io.stderr(`Unknown flag '--${key}' for 'headrace autopilot'.\n${AUTOPILOT_USAGE}`);
      return 1;
    }
  }

  const subcommand = positionals[0] ? positionals[0].trim().toLowerCase() : "status";
  if (
    subcommand !== "status" &&
    subcommand !== "set" &&
    subcommand !== "run" &&
    subcommand !== "reset"
  ) {
    io.stderr(`Unknown autopilot subcommand '${positionals[0]}'.\n${AUTOPILOT_USAGE}`);
    return 1;
  }

  if (positionals.length > 1) {
    io.stderr(`Unexpected positional arguments for 'autopilot ${subcommand}'.\n${AUTOPILOT_USAGE}`);
    return 1;
  }

  if (subcommand !== "set") {
    for (const setFlag of SET_ONLY_FLAGS) {
      if (flags[setFlag] !== undefined) {
        io.stderr(
          `Flag '--${setFlag}' is only valid with 'headrace autopilot set'.\n${AUTOPILOT_USAGE}`,
        );
        return 1;
      }
    }
  }

  if (subcommand !== "run" && flags["dry-run"] !== undefined) {
    io.stderr(`Flag '--dry-run' is only valid with 'headrace autopilot run'.\n${AUTOPILOT_USAGE}`);
    return 1;
  }

  let setPatch: AutopilotConfigPatch | undefined;
  let setMode: "merge" | "replace" = "merge";

  if (subcommand === "set") {
    const autoCalRes = parseToggleFlag(flags["auto-calibrate"], "auto-calibrate");
    if (!autoCalRes.ok) {
      io.stderr(autoCalRes.error);
      return 1;
    }
    const resetAlertsRes = parseToggleFlag(flags["reset-alerts"], "reset-alerts");
    if (!resetAlertsRes.ok) {
      io.stderr(resetAlertsRes.error);
      return 1;
    }
    const minSamplesRes = parseStrictIntRangeFlag(
      flags["min-samples"],
      "min-samples",
      MIN_AUTOPILOT_LEDGER_SAMPLES,
      MAX_AUTOPILOT_LEDGER_SAMPLES,
    );
    if (!minSamplesRes.ok) {
      io.stderr(minSamplesRes.error);
      return 1;
    }
    const cooldownRes = parseStrictIntRangeFlag(
      flags["cooldown-hours"],
      "cooldown-hours",
      MIN_AUTOPILOT_COOLDOWN_HOURS,
      MAX_AUTOPILOT_COOLDOWN_HOURS,
    );
    if (!cooldownRes.ok) {
      io.stderr(cooldownRes.error);
      return 1;
    }
    const maxDriftRes = parseStrictDecimalRangeFlag(
      flags["max-drift"],
      "max-drift",
      MIN_AUTOPILOT_MAX_DRIFT_PCT,
      MAX_AUTOPILOT_MAX_DRIFT_PCT,
    );
    if (!maxDriftRes.ok) {
      io.stderr(maxDriftRes.error);
      return 1;
    }

    if (flags.mode !== undefined) {
      if (flags.mode !== "merge" && flags.mode !== "replace") {
        io.stderr(`Invalid '--mode' value '${String(flags.mode)}': expected 'merge' or 'replace'.`);
        return 1;
      }
      setMode = flags.mode;
    }

    const patch: AutopilotConfigPatch = {};
    let hasMutation = false;
    if (autoCalRes.value !== undefined) {
      patch.autoCalibrateEnabled = autoCalRes.value;
      hasMutation = true;
    }
    if (resetAlertsRes.value !== undefined) {
      patch.resetAlertsEnabled = resetAlertsRes.value;
      hasMutation = true;
    }
    if (minSamplesRes.value !== undefined) {
      patch.minNewLedgerSamples = minSamplesRes.value;
      hasMutation = true;
    }
    if (cooldownRes.value !== undefined) {
      patch.calibrateCooldownHours = cooldownRes.value;
      hasMutation = true;
    }
    if (maxDriftRes.value !== undefined) {
      patch.maxAutoDriftPct = maxDriftRes.value;
      hasMutation = true;
    }

    if (!hasMutation) {
      io.stderr(
        `'headrace autopilot set' requires at least one configuration flag.\n${AUTOPILOT_USAGE}`,
      );
      return 1;
    }
    setPatch = patch;
  }

  let dryRun = false;
  if (subcommand === "run") {
    const dryRunRes = parseDryRunFlag(flags["dry-run"]);
    if (!dryRunRes.ok) {
      io.stderr(dryRunRes.error);
      return 1;
    }
    dryRun = dryRunRes.value;
  }

  // Live Gateway HTTP mode
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid URL.");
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

    const plistDir =
      typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
        ? flags["plist-dir"].trim()
        : undefined;

    const needsAdmin = subcommand === "set" || subcommand === "reset" || subcommand === "run";

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: flags.gateway.trim(),
        authTokenFile,
        adminTokenFile,
        allowAdmin: needsAdmin,
        headraceHome: store.homeDir,
        plistDir,
        env: deps?.watchEnv,
        readTokenFile: helpers?.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(
        scrubAutopilotText(
          redactPotentialSecrets(err instanceof Error ? err.message : String(err)),
          effectiveHome,
        ),
      );
      return 1;
    }

    // Never transmit auth or admin tokens to non-loopback gateway URLs.
    if (!target.isLoopback && (authTokenFile || adminTokenFile)) {
      io.stderr("Refusing to attach gateway auth/admin tokens for a non-loopback '--gateway' URL.");
      return 1;
    }

    const scrub = (text: string): string => {
      let out = text;
      if (target.authToken) out = out.split(target.authToken).join("[REDACTED]");
      if (target.adminToken) out = out.split(target.adminToken).join("[REDACTED]");
      return scrubAutopilotText(redactPotentialSecrets(out), effectiveHome);
    };

    const headers: Record<string, string> = {};
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }
    if (target.isLoopback && needsAdmin && target.adminToken) {
      headers["x-headrace-admin-token"] = target.adminToken;
    }

    let requestUrl = `${target.url}/api/autopilot`;
    let method: "GET" | "PUT" | "POST" = "GET";
    let bodyObj: unknown;

    if (subcommand === "status") {
      requestUrl = `${target.url}/api/autopilot`;
      method = "GET";
    } else if (subcommand === "set" && setPatch) {
      requestUrl = `${target.url}/api/autopilot`;
      method = "PUT";
      bodyObj = { mode: setMode, ...setPatch };
      headers["content-type"] = "application/json";
    } else if (subcommand === "reset") {
      requestUrl = `${target.url}/api/autopilot`;
      method = "PUT";
      bodyObj = { mode: "reset" };
      headers["content-type"] = "application/json";
    } else if (subcommand === "run") {
      requestUrl = `${target.url}/api/autopilot/run`;
      method = "POST";
      bodyObj = { dryRun };
      headers["content-type"] = "application/json";
    }

    const fetchFn = deps?.fetch ?? fetch;
    try {
      const res = await fetchFn(requestUrl, {
        method,
        headers,
        ...(bodyObj !== undefined ? { body: JSON.stringify(bodyObj) } : {}),
        redirect: "error",
        signal: buildRequestSignal(io.signal),
      });
      const text = await readBoundedText(res, MAX_GATEWAY_JSON_BYTES);
      let parsed: Record<string, unknown> | null = null;
      let parseFailed = false;
      if (text.trim()) {
        try {
          const rawJson: unknown = JSON.parse(text);
          if (isPlainObject(rawJson)) {
            parsed = rawJson;
          } else {
            parseFailed = true;
          }
        } catch {
          parseFailed = true;
        }
      }
      if (!res.ok) {
        const msg =
          parsed && typeof parsed.error === "string"
            ? parsed.error
            : parseFailed && text.trim()
              ? text.slice(0, 200)
              : `Gateway returned HTTP ${res.status}.`;
        io.stderr(scrub(msg));
        return 1;
      }

      if (!parsed) {
        io.stderr(
          "Gateway returned an invalid or empty autopilot response (expected a JSON object).",
        );
        return 1;
      }

      if (!isPlainObject(parsed.config) || !isPlainObject(parsed.state)) {
        io.stderr("Gateway autopilot response is missing required 'config' or 'state' objects.");
        return 1;
      }

      if (subcommand === "run") {
        const safeTick = projectSafeAutopilotResult(
          parsed as unknown as AutopilotTickResult,
          effectiveHome,
        );
        if (asJson) {
          io.stdout(JSON.stringify(safeTick, null, 2));
        } else {
          io.stdout(formatAutopilotStatus(safeTick, effectiveHome));
        }
        return 0;
      }

      const rawStatus = parsed as unknown as AutopilotStatusOutput;
      const safeDoc = projectSafeAutopilotDocument(
        {
          schemaVersion: 1,
          config: rawStatus.config,
          state: rawStatus.state,
        },
        effectiveHome,
      );
      const safePreview = projectSafeAutopilotCalibrationPreview(rawStatus.calibrationPreview);
      const safeStatus: AutopilotStatusOutput = {
        config: safeDoc.config,
        state: safeDoc.state,
        recommendations: projectSafeResetRecommendations(
          Array.isArray(rawStatus.recommendations) ? rawStatus.recommendations : [],
          effectiveHome,
        ),
        ...(safePreview !== undefined ? { calibrationPreview: safePreview } : {}),
      };

      if (asJson) {
        io.stdout(JSON.stringify(safeStatus, null, 2));
      } else {
        io.stdout(formatAutopilotStatus(safeStatus as AutopilotStatusDisplayInput, effectiveHome));
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Offline local store execution (hydrate live auth-state without ever synthesizing demo pool)
  try {
    const accounts = store.loadPool();
    if (accounts.length > 0) {
      const authBroker = new AuthBroker({ lockDir: store.locksDir });
      try {
        authBroker.loadFromStore(store, accounts, new QuotaTrajectoryTracker(), nowMs);
      } catch {
        // Ignore missing or corrupt auth-state.json in offline CLI paths.
      }
      try {
        authBroker.reconcileClock(accounts, nowMs);
      } catch {
        // Keep raw pool snapshot if clock reconciliation fails.
      }
    }

    if (subcommand === "run") {
      const tick = await evaluateAutopilotTick(store, accounts, {
        dryRun,
        nowMs,
        homeDir: effectiveHome,
      });
      const safeTick = projectSafeAutopilotResult(tick, effectiveHome);
      if (asJson) {
        io.stdout(JSON.stringify(safeTick, null, 2));
      } else {
        io.stdout(formatAutopilotStatus(safeTick, effectiveHome));
      }
      return 0;
    }

    const doc =
      subcommand === "set" && setPatch
        ? await saveAutopilotConfig(store, setPatch, {
            mode: setMode,
            nowMs,
            homeDir: effectiveHome,
          })
        : subcommand === "reset"
          ? await resetAutopilotConfig(store, nowMs, effectiveHome)
          : loadAutopilotDocument(store, effectiveHome);

    const safeDoc = projectSafeAutopilotDocument(doc, effectiveHome);
    const recommendations = projectSafeResetRecommendations(
      buildResetWindowRecommendations(
        accounts,
        getFreshRecentTransitions(safeDoc.state),
        nowMs,
        effectiveHome,
      ),
      effectiveHome,
    );
    const calibrationPreview = computeAutopilotCalibrationPreview(store, safeDoc, { nowMs });

    const payload: AutopilotStatusOutput = {
      config: safeDoc.config,
      state: safeDoc.state,
      recommendations,
      calibrationPreview,
    };

    if (asJson) {
      io.stdout(JSON.stringify(payload, null, 2));
    } else {
      io.stdout(formatAutopilotStatus(payload, effectiveHome));
    }
    return 0;
  } catch (err) {
    const rawMsg =
      err instanceof AutopilotValidationError || err instanceof Error ? err.message : String(err);
    io.stderr(scrubAutopilotText(redactPotentialSecrets(rawMsg), effectiveHome));
    return 1;
  }
}
