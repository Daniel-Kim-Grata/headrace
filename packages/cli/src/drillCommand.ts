import os from "node:os";
import path from "node:path";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  AuthBroker,
  DRILL_SCENARIO_IDS,
  type DrillHeadroomSignal,
  type DrillRequest,
  type DrillScenarioDescriptor,
  type DrillScenarioId,
  DrillValidationError,
  type GuardrailCurrentSpend,
  type GuardrailsConfig,
  type HeadraceStore,
  QuotaTrajectoryTracker,
  type ResilienceDrillReport,
  type RoutingProfile,
  type SafeNotificationsConfig,
  computeCurrentSpendFromStore,
  formatDrillReportText,
  listDrillScenarios,
  loadGuardrailsConfig,
  loadNotificationsConfig,
  loadUserRoutingProfiles,
  projectSafeDrillReport,
  projectSafeNotificationsConfig,
  redactPotentialSecrets,
  resolveHeadraceHome,
  runResilienceDrill,
  scrubDrillText,
  validateDrillRequest,
} from "@headrace/core";
import { evaluateHostHeadroom, probeHostHeadroom } from "@headrace/sandboxes";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_DRILL_RESPONSE_BYTES = 8 * 1024 * 1024;
const GATEWAY_DRILL_TIMEOUT_MS = 10_000;
const MAX_ERROR_BODY_DISPLAY_CHARS = 240;

const BOOLEAN_ONLY_FLAGS = new Set(["json", "help"]);

const VALUE_ONLY_FLAGS = new Set([
  "scenario",
  "provider",
  "account",
  "profile",
  "preset",
  "weight",
  "trust",
  "traffic-class",
  "gateway",
  "auth-token-file",
  "plist-dir",
  "home",
]);

const ALLOWED_DRILL_FLAGS = new Set([...BOOLEAN_ONLY_FLAGS, ...VALUE_ONLY_FLAGS]);

const RUN_ONLY_FLAGS = [
  "scenario",
  "provider",
  "account",
  "profile",
  "preset",
  "weight",
  "trust",
  "traffic-class",
] as const;

const VALID_SCENARIO_ID_SET: ReadonlySet<string> = new Set(DRILL_SCENARIO_IDS);
const VALID_SCENARIO_CATEGORIES: ReadonlySet<DrillScenarioDescriptor["category"]> = new Set([
  "availability",
  "quota",
  "auth",
  "burst",
  "host",
  "compliance",
  "suite",
]);

const UNREACHABLE_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const DRILL_USAGE = [
  "Usage:",
  "  headrace drill [run] [--scenario all|provider_outage|account_exhausted|auth_expired|rate_limit_storm|host_memory_pressure|zdr_strict_fallback]",
  "                       [--provider <p>] [--account <id>] [--profile <id>] [--preset <p>]",
  "                       [--weight <w>] [--trust <t>] [--traffic-class <c>] [--json]",
  "                       [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
  "  headrace drill scenarios [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
].join("\n");

export interface DrillCommandIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  signal?: AbortSignal;
}

export interface DrillCommandHelpers extends Partial<CliCommandHelpers> {
  resolveHomeDir?: (homeOverride?: string) => string;
  [key: string]: unknown;
}

export interface RunDrillCommandParams {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs?: number;
  io: DrillCommandIo;
  helpers?: DrillCommandHelpers;
  deps?: CliRuntimeDeps & {
    probeHostHeadroom?: (targetPath?: string, nowMs?: number) => DrillHeadroomSignal;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function resolveUserHomeDir(
  deps?: CliRuntimeDeps,
  helpers?: DrillCommandHelpers,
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
      return scrubDrillText(out);
    }
    for (const dir of activeHomes) {
      out = scrubDrillText(out, dir);
    }
    return out;
  };
}

function formatSafeFlagName(rawFlag: string, scrub: (text: string) => string): string {
  const cleaned = scrub(rawFlag);
  if (!cleaned || !/^[a-zA-Z0-9_-]{1,40}$/.test(cleaned) || cleaned !== rawFlag) {
    return "supplied";
  }
  return cleaned;
}

function redactExactTokensDeep<T>(value: T, tokens: readonly string[]): T {
  if (tokens.length === 0) return value;
  if (typeof value === "string") {
    let out: string = value;
    for (const tok of tokens) {
      if (tok && out.includes(tok)) {
        out = out.split(tok).join("[REDACTED]");
      }
    }
    return out as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactExactTokensDeep(item, tokens)) as T;
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      copy[key] = redactExactTokensDeep(value[key], tokens);
    }
    return copy as T;
  }
  return value;
}

function buildRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(GATEWAY_DRILL_TIMEOUT_MS);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const forward = (sig: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(sig.reason);
    }
  };
  if (callerSignal.aborted) {
    forward(callerSignal);
    return controller.signal;
  }
  if (timeoutSignal.aborted) {
    forward(timeoutSignal);
    return controller.signal;
  }
  callerSignal.addEventListener("abort", () => forward(callerSignal), { once: true });
  timeoutSignal.addEventListener("abort", () => forward(timeoutSignal), { once: true });
  return controller.signal;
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

/**
 * Distinguishes local loopback connectivity failures (where offline fallback is safe)
 * from fail-closed errors such as redirect rejections, response-cap violations, TLS/URL
 * errors, or explicit caller cancellation.
 */
function isGatewayUnreachableError(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false;
  if (!(err instanceof Error)) return false;

  const msg = err.message.toLowerCase();
  const cause = (err as { cause?: unknown }).cause;
  const causeMsg = cause instanceof Error ? cause.message.toLowerCase() : "";
  const combinedMsg = `${msg} ${causeMsg}`;

  if (
    combinedMsg.includes("redirect") ||
    combinedMsg.includes("exceeded") ||
    combinedMsg.includes("limit") ||
    combinedMsg.includes("certificate") ||
    combinedMsg.includes("ssl") ||
    combinedMsg.includes("tls") ||
    combinedMsg.includes("invalid url")
  ) {
    return false;
  }

  const errCode = "code" in err ? String((err as { code?: unknown }).code ?? "").toUpperCase() : "";
  const causeCode =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "").toUpperCase()
      : "";
  const code = errCode || causeCode;
  if (code.startsWith("ERR_TLS_") || code.startsWith("CERT_") || code.includes("SSL")) {
    return false;
  }
  if (UNREACHABLE_NETWORK_CODES.has(code)) {
    return true;
  }
  if (err.name === "TimeoutError") {
    return true;
  }
  return (
    msg.includes("fetch failed") ||
    msg.includes("econnrefused") ||
    msg.includes("econnreset") ||
    msg.includes("ehostunreach") ||
    msg.includes("enotfound") ||
    msg.includes("etimedout") ||
    msg.includes("unreachable") ||
    msg.includes("socket") ||
    msg.includes("network")
  );
}

function isResilienceDrillReportPayload(value: unknown): value is ResilienceDrillReport {
  if (!isPlainObject(value)) return false;
  return (
    value.schemaVersion === 1 &&
    typeof value.executedAt === "string" &&
    typeof value.scenario === "string" &&
    typeof value.overallScore === "number" &&
    typeof value.grade === "string" &&
    isPlainObject(value.scoreBreakdown) &&
    isPlainObject(value.poolSummary) &&
    Array.isArray(value.scenarios) &&
    Array.isArray(value.spofs) &&
    isPlainObject(value.notificationCoverage) &&
    Array.isArray(value.recommendedCommands) &&
    Array.isArray(value.advisories)
  );
}

function extractGatewayDrillReport(
  parsed: Record<string, unknown> | null,
): ResilienceDrillReport | null {
  if (!parsed) return null;
  if (isResilienceDrillReportPayload(parsed)) return parsed;
  if (isResilienceDrillReportPayload(parsed.report)) return parsed.report;
  return null;
}

function projectSafeDrillScenarios(
  raw: unknown,
  scrub: (text: string) => string,
): DrillScenarioDescriptor[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const results: DrillScenarioDescriptor[] = [];
  const seen = new Set<DrillScenarioId>();
  for (const entry of raw) {
    if (!isPlainObject(entry)) return null;
    if (typeof entry.id !== "string" || !VALID_SCENARIO_ID_SET.has(entry.id)) {
      return null;
    }
    const id = entry.id as DrillScenarioId;
    if (seen.has(id)) continue;
    seen.add(id);
    const category: DrillScenarioDescriptor["category"] =
      typeof entry.category === "string" &&
      VALID_SCENARIO_CATEGORIES.has(entry.category as DrillScenarioDescriptor["category"])
        ? (entry.category as DrillScenarioDescriptor["category"])
        : "suite";
    const name = scrub(typeof entry.name === "string" ? entry.name : id).slice(0, 80) || id;
    const description = scrub(typeof entry.description === "string" ? entry.description : "").slice(
      0,
      260,
    );
    results.push({
      id,
      name,
      category,
      description,
      supportsTargetProvider: Boolean(entry.supportsTargetProvider),
      supportsTargetAccount: Boolean(entry.supportsTargetAccount),
      builtin: Boolean(entry.builtin),
    });
  }
  return results.length > 0 ? results : null;
}

function projectSafeDrillReportMultiHome(
  report: ResilienceDrillReport,
  homeDirs: Array<string | undefined>,
): ResilienceDrillReport {
  const uniqueHomes = [
    ...new Set(homeDirs.filter((h): h is string => typeof h === "string" && h.trim().length > 0)),
  ];
  if (uniqueHomes.length === 0) {
    return projectSafeDrillReport(report);
  }
  let safe = report;
  for (const dir of uniqueHomes) {
    safe = projectSafeDrillReport(safe, dir);
  }
  return safe;
}

function padCell(value: string, width: number): string {
  const str = value.length > width ? `${value.slice(0, Math.max(1, width - 1))}…` : value;
  return str.padEnd(width, " ");
}

/**
 * Formats drill scenario metadata into clean, zero-ANSI, zero-PII CLI text.
 */
export function formatDrillScenariosText(
  scenarios: readonly DrillScenarioDescriptor[],
  homeDir?: string,
): string {
  const scrub = (s: string) => scrubDrillText(redactPotentialSecrets(s), homeDir);
  const lines: string[] = [];
  lines.push("Headrace Failover Chaos & Readiness Drill Scenarios");
  lines.push("=".repeat(72));
  lines.push(
    `  ${padCell("Scenario", 22)} ${padCell("Category", 13)} ${padCell("Targets", 18)} Description`,
  );
  for (const sc of scenarios) {
    const targets: string[] = [];
    if (sc.supportsTargetProvider) targets.push("provider");
    if (sc.supportsTargetAccount) targets.push("account");
    const targetsLabel = targets.length > 0 ? targets.join(", ") : "none";
    lines.push(
      `  ${padCell(sc.id, 22)} ${padCell(sc.category, 13)} ${padCell(targetsLabel, 18)} ${scrub(sc.description)}`,
    );
  }
  return lines.join("\n");
}

function hydrateOfflinePool(store: HeadraceStore, nowMs: number, helpers?: DrillCommandHelpers) {
  if (typeof helpers?.loadHydratedPoolContext === "function") {
    return helpers.loadHydratedPoolContext(store, nowMs);
  }
  let pool: ReturnType<HeadraceStore["loadPool"]> = [];
  try {
    pool = store.loadPool();
  } catch {
    pool = [];
  }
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
      // Preserve loaded accounts if clock reconciliation fails.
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

function collectOfflineHeadroom(
  nowMs: number,
  deps?: RunDrillCommandParams["deps"],
): DrillHeadroomSignal | undefined {
  try {
    if (typeof deps?.probeHostHeadroom === "function") {
      return deps.probeHostHeadroom(os.tmpdir(), nowMs);
    }
    const snap = probeHostHeadroom(os.tmpdir(), nowMs);
    const { diskPath: _omitted, ...safeSnap } = snap;
    const evaluation = evaluateHostHeadroom(safeSnap);
    return {
      admitted: evaluation.admitted,
      reasons: evaluation.reasons,
      snapshot: {
        cpuCount: safeSnap.cpuCount,
        loadAvg1m: safeSnap.loadAvg1m,
        totalMemMb: safeSnap.totalMemMb,
        freeMemMb: safeSnap.freeMemMb,
        memoryFreePercent: safeSnap.memoryFreePercent,
        ...(safeSnap.swapTotalMb !== undefined ? { swapTotalMb: safeSnap.swapTotalMb } : {}),
        ...(safeSnap.swapUsedMb !== undefined ? { swapUsedMb: safeSnap.swapUsedMb } : {}),
        ...(safeSnap.swapUsedPercent !== undefined
          ? { swapUsedPercent: safeSnap.swapUsedPercent }
          : {}),
        ...(safeSnap.freeDiskGb !== undefined ? { freeDiskGb: safeSnap.freeDiskGb } : {}),
      },
    };
  } catch {
    return undefined;
  }
}

/**
 * Executes `headrace drill`:
 * - `headrace drill [run] [--scenario ...] [--provider <p>] [--account <id>] [--profile <id>] [--preset <p>] [--weight <w>] [--trust <t>] [--traffic-class <c>] [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]`
 * - `headrace drill scenarios [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]`
 *
 * Gateway-first via `resolveLocalGatewayBridgeTarget(..., { allowAdmin: false })` with
 * clean offline local fallback when a loopback gateway is unreachable.
 */
export async function runDrillCommand(params: RunDrillCommandParams): Promise<number> {
  const { positionals, flags, store, io, helpers, deps } = params;
  const homeOverride =
    params.homeOverride ??
    (typeof flags.home === "string" && flags.home.trim() ? flags.home.trim() : undefined);
  const userHomeDir = resolveUserHomeDir(deps, helpers, homeOverride);
  const scrubHomeDirs = [store.homeDir, homeOverride, userHomeDir];
  const scrubLocal = makeScrubber([], scrubHomeDirs);

  if (flags.help === true) {
    io.stdout(DRILL_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_DRILL_FLAGS.has(key)) {
      const safeFlag = formatSafeFlagName(key, scrubLocal);
      io.stderr(
        `Unknown or unsupported flag '--${safeFlag}' for 'headrace drill'.\n${DRILL_USAGE}`,
      );
      return 1;
    }
    const val = flags[key];
    if (BOOLEAN_ONLY_FLAGS.has(key) && typeof val !== "boolean") {
      io.stderr(`Flag '--${key}' does not accept a value.`);
      return 1;
    }
    if (VALUE_ONLY_FLAGS.has(key) && (typeof val !== "string" || !val.trim())) {
      io.stderr(`Flag '--${key}' requires a non-empty value.`);
      return 1;
    }
  }

  const rawSub = positionals[0];
  const sub = rawSub === undefined ? "run" : rawSub.trim().toLowerCase();
  const isRun = sub === "run";
  const isScenarios = sub === "scenarios";

  if (!isRun && !isScenarios) {
    const safeSub = scrubLocal(rawSub ?? "") || "unknown";
    io.stderr(`Unknown subcommand '${safeSub}' for 'headrace drill'.\n${DRILL_USAGE}`);
    return 1;
  }

  if (positionals.length > 1) {
    const safeArg = scrubLocal(positionals[1] ?? "") || "arg";
    io.stderr(`Unexpected argument '${safeArg}' for 'headrace drill ${sub}'.\n${DRILL_USAGE}`);
    return 1;
  }

  if (isScenarios) {
    for (const runFlag of RUN_ONLY_FLAGS) {
      if (flags[runFlag] !== undefined) {
        io.stderr(`Flag '--${runFlag}' is only valid with 'headrace drill [run]'.\n${DRILL_USAGE}`);
        return 1;
      }
    }
  }

  const asJson = flags.json === true;

  let validatedRequest: DrillRequest | undefined;
  if (isRun) {
    const rawRequest: Record<string, unknown> = {
      scenario: typeof flags.scenario === "string" ? flags.scenario.trim() : "all",
      ...(typeof flags.provider === "string" ? { targetProvider: flags.provider.trim() } : {}),
      ...(typeof flags.account === "string" ? { targetAccountId: flags.account.trim() } : {}),
      ...(typeof flags.profile === "string" ? { profile: flags.profile.trim() } : {}),
      ...(typeof flags.preset === "string" ? { preset: flags.preset.trim() } : {}),
      ...(typeof flags.weight === "string" ? { weight: flags.weight.trim() } : {}),
      ...(typeof flags.trust === "string" ? { trustTier: flags.trust.trim() } : {}),
      ...(typeof flags["traffic-class"] === "string"
        ? { trafficClass: flags["traffic-class"].trim() }
        : {}),
    };
    try {
      validatedRequest = validateDrillRequest(rawRequest, userHomeDir);
    } catch (err) {
      io.stderr(
        scrubLocal(
          err instanceof DrillValidationError || err instanceof Error
            ? err.message
            : "Invalid drill request parameters.",
        ),
      );
      return 1;
    }
  }

  const rawGatewayUrl = typeof flags.gateway === "string" ? flags.gateway.trim() : undefined;
  const authTokenFile =
    typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"].trim() : undefined;
  const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"].trim() : undefined;
  const env = deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv;

  // Validate explicit --gateway URL and enforce pre-read non-loopback refusal BEFORE
  // touching disk or resolving bridge target.
  if (rawGatewayUrl !== undefined) {
    let parsedGatewayUrl: URL;
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }
    if (!isLoopbackUrl(parsedGatewayUrl) && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token for a non-loopback '--gateway' URL.");
      return 1;
    }
  }

  const explicitGatewayConfig =
    rawGatewayUrl !== undefined || authTokenFile !== undefined || plistDir !== undefined;
  const isDefaultHome =
    homeOverride === undefined &&
    path.resolve(store.homeDir) === path.resolve(resolveHeadraceHome(env?.HEADRACE_HOME));
  const shouldTryGateway = explicitGatewayConfig || deps?.fetch !== undefined || isDefaultHome;

  // =========================================================================
  // GATEWAY-FIRST EXECUTION (`resolveLocalGatewayBridgeTarget`, allowAdmin: false)
  // =========================================================================
  if (shouldTryGateway) {
    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        allowAdmin: false,
        allowLiveSwarms: false,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env,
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
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }
    if (isRun) {
      headers["content-type"] = "application/json";
    }

    const fetchFn = deps?.fetch ?? fetch;
    const requestUrl = isScenarios
      ? `${target.url}/api/drill/scenarios`
      : `${target.url}/api/drill`;

    let fallbackOffline = false;
    try {
      const res = await fetchFn(requestUrl, {
        method: isScenarios ? "GET" : "POST",
        headers,
        ...(isRun ? { body: JSON.stringify(validatedRequest) } : {}),
        redirect: "error",
        signal: buildRequestSignal(io.signal),
      });
      const text = await readBoundedResponseText(res, MAX_GATEWAY_DRILL_RESPONSE_BYTES);
      const { parsed, parseFailed } = parseStrictJsonObject(text);
      if (!res.ok) {
        io.stderr(formatGatewayErrorMessage(res.status, text, parsed, parseFailed, scrub));
        return 1;
      }

      if (isScenarios) {
        const scenarios = projectSafeDrillScenarios(parsed?.scenarios, scrub);
        if (!scenarios) {
          io.stderr("Gateway returned an invalid drill scenarios payload.");
          return 1;
        }
        if (asJson) {
          io.stdout(JSON.stringify({ schemaVersion: 1, scenarios }, null, 2));
        } else {
          io.stdout(formatDrillScenariosText(scenarios, userHomeDir).trimEnd());
        }
        return 0;
      }

      const rawReport = extractGatewayDrillReport(parsed);
      if (!rawReport) {
        io.stderr("Gateway returned an invalid resilience drill report payload.");
        return 1;
      }
      const activeTokens = [target.authToken, target.adminToken].filter(
        (t): t is string => typeof t === "string" && t.length > 0,
      );
      const tokenScrubbedReport = redactExactTokensDeep(rawReport, activeTokens);
      const safeReport = projectSafeDrillReportMultiHome(tokenScrubbedReport, scrubHomeDirs);
      if (asJson) {
        io.stdout(JSON.stringify(safeReport, null, 2));
      } else {
        io.stdout(formatDrillReportText(safeReport, userHomeDir).trimEnd());
      }
      return 0;
    } catch (err) {
      // Only fall back to offline local execution when a LOOPBACK gateway is unreachable.
      // Non-loopback failures, redirect errors, response-cap violations, and caller aborts fail closed.
      if (target.isLoopback && isGatewayUnreachableError(err, io.signal)) {
        fallbackOffline = true;
      } else {
        io.stderr(scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    if (!fallbackOffline) {
      return 1;
    }
  }

  // =========================================================================
  // OFFLINE LOCAL FALLBACK EXECUTION (zero mutations, read-only)
  // =========================================================================
  if (isScenarios) {
    const scenarios = listDrillScenarios();
    if (asJson) {
      io.stdout(JSON.stringify({ schemaVersion: 1, scenarios }, null, 2));
    } else {
      io.stdout(formatDrillScenariosText(scenarios, userHomeDir).trimEnd());
    }
    return 0;
  }

  const nowMs = deps?.nowMs ? deps.nowMs() : (params.nowMs ?? Date.now());

  try {
    const { pool, trajectoryTracker, customModels } = hydrateOfflinePool(store, nowMs, helpers);

    let trajectories: ReturnType<QuotaTrajectoryTracker["forecastPool"]> | undefined;
    try {
      trajectories = trajectoryTracker.forecastPool(pool, nowMs);
    } catch {
      trajectories = undefined;
    }

    let observations: ReturnType<HeadraceStore["loadObservations"]> = [];
    try {
      observations = store.loadObservations();
    } catch {
      observations = [];
    }

    let guardrailsConfig: GuardrailsConfig | undefined;
    try {
      guardrailsConfig = loadGuardrailsConfig(store);
    } catch {
      guardrailsConfig = undefined;
    }

    let currentSpend: GuardrailCurrentSpend | undefined;
    try {
      currentSpend = computeCurrentSpendFromStore(store, nowMs);
    } catch {
      currentSpend = undefined;
    }

    let notificationsConfig: SafeNotificationsConfig | undefined;
    try {
      const rawNotif = loadNotificationsConfig(store, userHomeDir);
      notificationsConfig = projectSafeNotificationsConfig(rawNotif, userHomeDir);
    } catch {
      notificationsConfig = undefined;
    }

    let profiles: RoutingProfile[] = [];
    try {
      profiles = loadUserRoutingProfiles(store, userHomeDir);
    } catch {
      profiles = [];
    }

    const headroom = collectOfflineHeadroom(nowMs, deps);

    const report = runResilienceDrill({
      accounts: pool,
      request: validatedRequest,
      trajectories,
      observations,
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      guardrailsConfig,
      currentSpend,
      notificationsConfig,
      headroom,
      profiles,
      nowMs,
      homeDir: userHomeDir,
    });
    const safeReport = projectSafeDrillReportMultiHome(report, scrubHomeDirs);

    if (asJson) {
      io.stdout(JSON.stringify(safeReport, null, 2));
    } else {
      io.stdout(formatDrillReportText(safeReport, userHomeDir).trimEnd());
    }
    return 0;
  } catch (err) {
    io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
