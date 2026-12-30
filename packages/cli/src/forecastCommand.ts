import os from "node:os";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  DEFAULT_FORECAST_DAYS,
  type ForecastReport,
  ForecastValidationError,
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  MAX_FORECAST_DAYS,
  MIN_FORECAST_DAYS,
  type PoolRunwayReport,
  QuotaTrajectoryTracker,
  type SubscriptionCostOverrideConfig,
  type TelemetryHistoryPoint,
  collectLocalTelemetry,
  computeForecastReport,
  computePoolRunwayReport,
  formatForecastReport,
  loadSubscriptionCostOverrides,
  parseForecastDays,
  projectSafeForecastReport,
  readTelemetryHistoryPoints,
  redactPotentialSecrets,
  scrubForecastText,
} from "@headrace/core";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_FORECAST_RESPONSE_BYTES = 8 * 1024 * 1024;
const GATEWAY_FORECAST_TIMEOUT_MS = 10_000;
const MAX_ERROR_BODY_DISPLAY_CHARS = 240;

const ALLOWED_FORECAST_FLAGS = new Set([
  "days",
  "json",
  "gateway",
  "auth-token-file",
  "plist-dir",
  "home",
  "help",
]);

const FORECAST_USAGE = [
  "Usage:",
  `  headrace forecast [--days <${MIN_FORECAST_DAYS}..${MAX_FORECAST_DAYS}>] [--json]`,
  "                    [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
].join("\n");

export interface ForecastCommandIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  signal?: AbortSignal;
}

export interface ForecastCommandHelpers extends Partial<CliCommandHelpers> {
  resolveHomeDir?: (homeOverride?: string) => string;
  [key: string]: unknown;
}

export interface RunForecastCommandParams {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs: number;
  io: ForecastCommandIo;
  helpers?: ForecastCommandHelpers;
  deps?: CliRuntimeDeps;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function resolveUserHomeDir(
  deps?: CliRuntimeDeps,
  helpers?: ForecastCommandHelpers,
  homeOverride?: string,
): string {
  const fromEnv = deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME;
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return fromEnv;
  }
  if (helpers && typeof helpers.resolveHomeDir === "function") {
    try {
      const resolved = helpers.resolveHomeDir(homeOverride);
      if (typeof resolved === "string" && resolved.trim()) return resolved;
    } catch {
      // Fall back to os.homedir().
    }
  }
  return os.homedir();
}

function makeScrubber(
  tokens: Array<string | undefined>,
  homeDirs: Array<string | undefined>,
): (text: string) => string {
  const activeTokens = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  const activeHomes = [
    ...new Set(homeDirs.filter((h): h is string => typeof h === "string" && h.trim().length > 0)),
  ];
  return (text: string): string => {
    let out = text;
    for (const tok of activeTokens) {
      out = out.split(tok).join("[REDACTED]");
    }
    out = redactPotentialSecrets(out);
    if (activeHomes.length === 0) {
      return scrubForecastText(out);
    }
    for (const dir of activeHomes) {
      out = scrubForecastText(out, dir);
    }
    return out;
  };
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

function formatGatewayErrorMessage(
  status: number,
  text: string,
  parsed: Record<string, unknown> | null,
  parseFailed: boolean,
  scrub: (text: string) => string,
): string {
  // Always scrub BEFORE truncating so mid-token slices never survive redaction.
  if (parsed && typeof parsed.error === "string") {
    const scrubbed = scrub(parsed.error);
    const truncated =
      scrubbed.length > MAX_ERROR_BODY_DISPLAY_CHARS
        ? scrubbed.slice(0, MAX_ERROR_BODY_DISPLAY_CHARS)
        : scrubbed;
    return truncated || `Gateway returned HTTP ${status}.`;
  }
  if (parseFailed && text.trim()) {
    const scrubbed = scrub(text);
    const truncated =
      scrubbed.length > MAX_ERROR_BODY_DISPLAY_CHARS
        ? scrubbed.slice(0, MAX_ERROR_BODY_DISPLAY_CHARS)
        : scrubbed;
    return truncated || `Gateway returned HTTP ${status}.`;
  }
  return `Gateway returned HTTP ${status}.`;
}

function isForecastReportPayload(value: unknown): value is ForecastReport {
  if (!isPlainObject(value)) return false;
  return (
    value.schemaVersion === 1 &&
    typeof value.days === "number" &&
    isPlainObject(value.totals) &&
    Array.isArray(value.billingUnits) &&
    Array.isArray(value.recommendations)
  );
}

function buildRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(GATEWAY_FORECAST_TIMEOUT_MS);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return callerSignal;
}

/**
 * Executes `headrace forecast [--days <7..90>] [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>] [--help]`.
 */
export async function runForecastCommand(params: RunForecastCommandParams): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = params;
  const userHomeDir = resolveUserHomeDir(deps, helpers, homeOverride);
  const scrubHomeDirs = [store.homeDir, homeOverride, userHomeDir];
  const scrubLocal = makeScrubber([], scrubHomeDirs);

  if (flags.help === true) {
    io.stdout(FORECAST_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_FORECAST_FLAGS.has(key)) {
      const safeFlag = scrubLocal(key) || "unknown";
      io.stderr(
        `Unknown or unsupported flag '--${safeFlag}' for 'headrace forecast'.\n${FORECAST_USAGE}`,
      );
      return 1;
    }
  }

  if (positionals.length > 0) {
    const safeArg = scrubLocal(positionals[0] ?? "") || "arg";
    io.stderr(`Unexpected argument '${safeArg}' for 'headrace forecast'.\n${FORECAST_USAGE}`);
    return 1;
  }

  if (flags.json !== undefined && typeof flags.json !== "boolean") {
    io.stderr("Flag '--json' does not accept a value.");
    return 1;
  }

  let days = DEFAULT_FORECAST_DAYS;
  if (flags.days !== undefined) {
    if (typeof flags.days !== "string" || !/^\d+$/.test(flags.days.trim())) {
      io.stderr(
        `Flag '--days' requires an integer between ${MIN_FORECAST_DAYS} and ${MAX_FORECAST_DAYS}.`,
      );
      return 1;
    }
    try {
      days = parseForecastDays(flags.days);
    } catch (err) {
      io.stderr(
        scrubLocal(
          err instanceof ForecastValidationError || err instanceof Error
            ? err.message
            : `Flag '--days' requires an integer between ${MIN_FORECAST_DAYS} and ${MAX_FORECAST_DAYS}.`,
        ),
      );
      return 1;
    }
  }

  const asJson = flags.json === true;

  // Live Gateway HTTP mode (`--gateway <url>`)
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid HTTP or HTTPS URL.");
      return 1;
    }

    const rawGatewayUrl = flags.gateway.trim();
    let parsedUrl: URL;
    try {
      parsedUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }

    let authTokenFile: string | undefined;
    if (flags["auth-token-file"] !== undefined) {
      if (typeof flags["auth-token-file"] !== "string" || !flags["auth-token-file"].trim()) {
        io.stderr("Flag '--auth-token-file' requires a valid file path.");
        return 1;
      }
      authTokenFile = flags["auth-token-file"].trim();
    }

    // CRITICAL pre-read refusal: NEVER touch vault/token files on disk for non-loopback URLs!
    if (!isLoopbackUrl(parsedUrl) && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token for a non-loopback '--gateway' URL.");
      return 1;
    }

    let plistDir: string | undefined;
    if (flags["plist-dir"] !== undefined) {
      if (typeof flags["plist-dir"] !== "string" || !flags["plist-dir"].trim()) {
        io.stderr("Flag '--plist-dir' requires a non-empty directory path.");
        return 1;
      }
      plistDir = flags["plist-dir"].trim();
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
        readTokenFile:
          typeof helpers?.readGatewayTokenFile === "function"
            ? helpers.readGatewayTokenFile
            : undefined,
      });
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    // Defense-in-depth fail-closed guard after bridge target resolution.
    if (!target.isLoopback && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token for a non-loopback '--gateway' URL.");
      return 1;
    }

    const scrub = makeScrubber([target.authToken, target.adminToken], scrubHomeDirs);
    const headers: Record<string, string> = {};
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }

    const url = `${target.url}/api/forecast?days=${days}`;
    const fetchFn = deps?.fetch ?? fetch;

    try {
      const res = await fetchFn(url, {
        method: "GET",
        headers,
        redirect: "error",
        signal: buildRequestSignal(io.signal),
      });
      const text = await readBoundedResponseText(res, MAX_GATEWAY_FORECAST_RESPONSE_BYTES);
      const { parsed, parseFailed } = parseStrictJsonObject(text);
      if (!res.ok) {
        io.stderr(formatGatewayErrorMessage(res.status, text, parsed, parseFailed, scrub));
        return 1;
      }
      if (!isForecastReportPayload(parsed)) {
        io.stderr("Gateway returned an invalid forecast report payload.");
        return 1;
      }
      const safeReport = projectSafeForecastReport(parsed, userHomeDir);
      if (asJson) {
        io.stdout(JSON.stringify(safeReport, null, 2));
      } else {
        io.stdout(formatForecastReport(safeReport, userHomeDir).trimEnd());
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Offline local mode
  const nowMs = deps?.nowMs ? deps.nowMs() : params.nowMs;

  let accounts: AccountRecord[] = [];
  try {
    accounts = store.loadPool();
    if (accounts.length > 0) {
      const authBroker = new AuthBroker({ lockDir: store.locksDir });
      const trajectoryTracker = new QuotaTrajectoryTracker();
      try {
        authBroker.loadFromStore(store, accounts, trajectoryTracker, nowMs);
      } catch {
        // Ignore missing/unreadable auth-state.json in offline read paths.
      }
      try {
        authBroker.reconcileClock(accounts, nowMs);
      } catch {
        // Keep loaded accounts snapshot if clock reconciliation fails.
      }
    }
  } catch {
    accounts = [];
  }

  let historyPoints: TelemetryHistoryPoint[] = [];
  try {
    historyPoints = readTelemetryHistoryPoints(store, {
      days: Math.max(days, 30),
      nowMs,
    }).points;
  } catch {
    historyPoints = [];
  }

  let costOverrides: SubscriptionCostOverrideConfig = {};
  try {
    costOverrides = loadSubscriptionCostOverrides(store);
  } catch {
    costOverrides = {};
  }

  let telemetry: LocalTelemetrySnapshot | undefined;
  try {
    const collectFn = deps?.collectLocalTelemetry ?? collectLocalTelemetry;
    telemetry = await collectFn({
      pool: accounts,
      homeDir: userHomeDir,
      windowHours: 24,
      nowMs,
    });
  } catch {
    telemetry = undefined;
  }

  let runway: PoolRunwayReport | undefined;
  try {
    if (accounts.length > 0 || telemetry) {
      runway = computePoolRunwayReport({
        accounts,
        telemetry,
        nowMs,
      });
    }
  } catch {
    runway = undefined;
  }

  try {
    const report = computeForecastReport({
      days,
      accounts,
      historyPoints,
      telemetry,
      runway,
      costOverrides,
      nowMs,
      homeDir: userHomeDir,
    });
    const safeReport = projectSafeForecastReport(report, userHomeDir);
    if (asJson) {
      io.stdout(JSON.stringify(safeReport, null, 2));
    } else {
      io.stdout(formatForecastReport(safeReport, userHomeDir).trimEnd());
    }
    return 0;
  } catch (err) {
    io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
