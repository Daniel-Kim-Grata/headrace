import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AccountRecord,
  type AccountTrajectoryForecast,
  type AuditEntry,
  AuthBroker,
  type DrillHeadroomSignal,
  type GuardrailsConfig,
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  PLAYBOOK_IDS,
  type PlaybookApplyResult,
  PlaybookError,
  type PlaybookEvaluationInput,
  type PlaybookId,
  type PlaybookPreview,
  type PlaybooksOverview,
  QuotaTrajectoryTracker,
  type SafeNotificationsConfig,
  type SpilloverLedgerEntry,
  type SubscriptionCostOverrideConfig,
  type TelemetryHistoryPoint,
  applyPlaybook,
  assertNotSymlink,
  assertValidPlaybookId,
  collectLocalTelemetry,
  evaluatePlaybooks,
  formatPlaybookPreviewText,
  formatPlaybooksText,
  isPlaybookId,
  loadGuardrailsConfig,
  loadNotificationsConfig,
  loadSubscriptionCostOverrides,
  previewPlaybook,
  projectSafeNotificationsConfig,
  projectSafePlaybookApplyResult,
  projectSafePlaybookOverview,
  projectSafePlaybookPreview,
  readTelemetryHistoryPoints,
  redactPotentialSecrets,
  resolveHeadraceHome,
  scrubPlaybookText,
} from "@headrace/core";
import { collectOfflineHeadroom } from "./drillCommand.js";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_PLAYBOOKS_RESPONSE_BYTES = 8 * 1024 * 1024;
const GATEWAY_PLAYBOOKS_TIMEOUT_MS = 10_000;
const MAX_ERROR_BODY_DISPLAY_CHARS = 240;

const BOOLEAN_ONLY_FLAGS = new Set(["json", "help"]);

const PATH_FLAGS = new Set(["auth-token-file", "admin-token-file", "plist-dir", "home"]);

const VALUE_ONLY_FLAGS = new Set(["gateway", ...PATH_FLAGS]);

const ALLOWED_PLAYBOOKS_FLAGS = new Set([...BOOLEAN_ONLY_FLAGS, ...VALUE_ONLY_FLAGS]);

const VALID_SUBCOMMANDS = new Set(["list", "show", "preview", "apply"]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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

const APPLY_UNREACHABLE_CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const PLAYBOOKS_USAGE = [
  "Usage:",
  "  headrace playbooks [list] [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
  "  headrace playbooks show <id> [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
  "  headrace playbooks preview <id> [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
  "  headrace playbooks apply <id> [--json] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
  "",
  `Available Playbook IDs: ${PLAYBOOK_IDS.join(", ")}`,
].join("\n");

export interface PlaybooksCommandIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  signal?: AbortSignal;
}

export interface PlaybooksCommandHelpers extends Partial<CliCommandHelpers> {
  resolveHomeDir?: (homeOverride?: string) => string;
  [key: string]: unknown;
}

export interface RunPlaybooksCommandParams {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs?: number;
  io: PlaybooksCommandIo;
  helpers?: PlaybooksCommandHelpers;
  deps?: CliRuntimeDeps & {
    probeHostHeadroom?: (targetPath?: string, nowMs?: number) => DrillHeadroomSignal;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Linear O(N) check for C0 (`0x00..0x1f`), DEL (`0x7f`), and C1 (`0x80..0x9f`) control chars.
 */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function fileExistsNonSymlink(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function resolveUserHomeDir(
  deps?: CliRuntimeDeps,
  helpers?: PlaybooksCommandHelpers,
  homeOverride?: string,
): string {
  const fromEnv = deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME;
  if (typeof fromEnv === "string" && fromEnv.trim() && !hasControlChar(fromEnv)) {
    return fromEnv;
  }
  if (helpers && typeof helpers.resolveHomeDir === "function") {
    try {
      const resolved = helpers.resolveHomeDir(homeOverride);
      if (typeof resolved === "string" && resolved.trim() && !hasControlChar(resolved)) {
        return resolved;
      }
    } catch {
      // Fall back to os.homedir().
    }
  }
  return os.homedir();
}

/**
 * Strictly linear O(N) scrubber applying exact token replacement, secret redaction,
 * and `scrubPlaybookText` across all relevant home directories.
 */
function makeScrubber(
  tokens: Array<string | undefined>,
  homeDirs: Array<string | undefined>,
): (text: string) => string {
  const activeTokens = [
    ...new Set(tokens.filter((t): t is string => typeof t === "string" && t.length > 0)),
  ];
  const activeHomes = [
    ...new Set(
      homeDirs.filter(
        (h): h is string => typeof h === "string" && h.trim().length > 0 && !hasControlChar(h),
      ),
    ),
  ];
  return (text: string): string => {
    let out = text;
    for (const tok of activeTokens) {
      out = out.split(tok).join("[REDACTED]");
    }
    out = redactPotentialSecrets(out);
    if (activeHomes.length === 0) {
      return scrubPlaybookText(out);
    }
    for (const dir of activeHomes) {
      out = scrubPlaybookText(out, dir);
    }
    return out;
  };
}

function formatSafeFlagName(rawFlag: string, scrub: (text: string) => string): string {
  if (hasControlChar(rawFlag)) return "supplied";
  const cleaned = scrub(rawFlag);
  if (!cleaned || !/^[a-zA-Z0-9_-]{1,40}$/.test(cleaned) || cleaned !== rawFlag) {
    return "supplied";
  }
  return cleaned;
}

function redactExactTokensDeep<T>(value: T, tokens: readonly string[], depth = 0): T {
  if (tokens.length === 0 || depth > 24) return value;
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
    return value.map((item) => redactExactTokensDeep(item, tokens, depth + 1)) as T;
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
      copy[key] = redactExactTokensDeep(value[key], tokens, depth + 1);
    }
    return copy as T;
  }
  return value;
}

function buildRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(GATEWAY_PLAYBOOKS_TIMEOUT_MS);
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
  if (parsed && typeof parsed.conflictReason === "string") {
    const scrubbed = scrub(parsed.conflictReason);
    const truncated =
      scrubbed.length > MAX_ERROR_BODY_DISPLAY_CHARS
        ? scrubbed.slice(0, MAX_ERROR_BODY_DISPLAY_CHARS)
        : scrubbed;
    return truncated
      ? `Gateway returned HTTP ${status} (${truncated}).`
      : `Gateway returned HTTP ${status}.`;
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
 *
 * When `forApply` is true, restricts fallback strictly to pre-request connection failures
 * (`ECONNREFUSED`, `EHOSTUNREACH`, `ENOTFOUND`, `UND_ERR_CONNECT_TIMEOUT`) so mid-flight
 * timeouts or resets never risk double-mutating state.
 */
function isGatewayUnreachableError(
  err: unknown,
  callerSignal?: AbortSignal,
  forApply = false,
): boolean {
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

  if (forApply) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return false;
    }
    if (APPLY_UNREACHABLE_CONNECT_CODES.has(code)) {
      return true;
    }
    return (
      combinedMsg.includes("econnrefused") ||
      combinedMsg.includes("ehostunreach") ||
      combinedMsg.includes("enotfound")
    );
  }

  if (UNREACHABLE_NETWORK_CODES.has(code)) {
    return true;
  }
  if (err.name === "TimeoutError") {
    return true;
  }
  return (
    combinedMsg.includes("fetch failed") ||
    combinedMsg.includes("econnrefused") ||
    combinedMsg.includes("econnreset") ||
    combinedMsg.includes("ehostunreach") ||
    combinedMsg.includes("enotfound") ||
    combinedMsg.includes("etimedout") ||
    combinedMsg.includes("unreachable") ||
    combinedMsg.includes("socket") ||
    combinedMsg.includes("network")
  );
}

function isPlaybooksOverviewPayload(value: unknown): value is PlaybooksOverview {
  if (!isPlainObject(value)) return false;
  if (
    value.schemaVersion !== 1 ||
    typeof value.evaluatedAt !== "string" ||
    typeof value.total !== "number" ||
    !Number.isFinite(value.total) ||
    typeof value.applicable !== "number" ||
    !Number.isFinite(value.applicable) ||
    typeof value.satisfied !== "number" ||
    !Number.isFinite(value.satisfied) ||
    !Array.isArray(value.playbooks) ||
    value.playbooks.length === 0
  ) {
    return false;
  }
  return value.playbooks.every(
    (entry) =>
      isPlainObject(entry) &&
      isPlaybookId(entry.id) &&
      typeof entry.status === "string" &&
      Array.isArray(entry.findings),
  );
}

function extractGatewayPlaybooksOverview(
  parsed: Record<string, unknown> | null,
): PlaybooksOverview | null {
  if (!parsed) return null;
  if (isPlaybooksOverviewPayload(parsed)) return parsed;
  if (isPlaybooksOverviewPayload(parsed.overview)) return parsed.overview;
  return null;
}

function isPlaybookPreviewPayload(
  value: unknown,
  expectedId: PlaybookId,
): value is PlaybookPreview {
  if (!isPlainObject(value)) return false;
  return (
    value.schemaVersion === 1 &&
    typeof value.evaluatedAt === "string" &&
    isPlainObject(value.playbook) &&
    isPlaybookId(value.playbook.id) &&
    value.playbook.id === expectedId &&
    typeof value.canApply === "boolean" &&
    Array.isArray(value.recommendedCommands)
  );
}

function extractGatewayPlaybookPreview(
  parsed: Record<string, unknown> | null,
  expectedId: PlaybookId,
): PlaybookPreview | null {
  if (!parsed) return null;
  if (isPlaybookPreviewPayload(parsed, expectedId)) return parsed;
  if (isPlaybookPreviewPayload(parsed.preview, expectedId)) return parsed.preview;
  return null;
}

function isPlaybookApplyResultPayload(
  value: unknown,
  expectedId: PlaybookId,
): value is PlaybookApplyResult {
  if (!isPlainObject(value)) return false;
  return (
    value.schemaVersion === 1 &&
    typeof value.appliedAt === "string" &&
    isPlaybookId(value.playbookId) &&
    value.playbookId === expectedId &&
    value.applied === true &&
    (value.target === "guardrails" || value.target === "notifications") &&
    Array.isArray(value.changes) &&
    isPlainObject(value.before) &&
    isPlainObject(value.after) &&
    Array.isArray(value.recommendedCommands)
  );
}

function extractGatewayPlaybookApplyResult(
  parsed: Record<string, unknown> | null,
  expectedId: PlaybookId,
): PlaybookApplyResult | null {
  if (!parsed) return null;
  if (isPlaybookApplyResultPayload(parsed, expectedId)) return parsed;
  if (isPlaybookApplyResultPayload(parsed.result, expectedId)) return parsed.result;
  return null;
}

function collectUniqueHomes(homeDirs: Array<string | undefined>): string[] {
  return [
    ...new Set(
      homeDirs.filter(
        (h): h is string => typeof h === "string" && h.trim().length > 0 && !hasControlChar(h),
      ),
    ),
  ];
}

function projectSafePlaybookOverviewMultiHome(
  overview: PlaybooksOverview,
  homeDirs: Array<string | undefined>,
): PlaybooksOverview {
  const uniqueHomes = collectUniqueHomes(homeDirs);
  if (uniqueHomes.length === 0) {
    return projectSafePlaybookOverview(overview);
  }
  let safe = overview;
  for (const dir of uniqueHomes) {
    safe = projectSafePlaybookOverview(safe, dir);
  }
  return safe;
}

function projectSafePlaybookPreviewMultiHome(
  preview: PlaybookPreview,
  homeDirs: Array<string | undefined>,
): PlaybookPreview {
  const uniqueHomes = collectUniqueHomes(homeDirs);
  if (uniqueHomes.length === 0) {
    return projectSafePlaybookPreview(preview);
  }
  let safe = preview;
  for (const dir of uniqueHomes) {
    safe = projectSafePlaybookPreview(safe, dir);
  }
  return safe;
}

function projectSafePlaybookApplyResultMultiHome(
  result: PlaybookApplyResult,
  homeDirs: Array<string | undefined>,
): PlaybookApplyResult {
  const uniqueHomes = collectUniqueHomes(homeDirs);
  if (uniqueHomes.length === 0) {
    return projectSafePlaybookApplyResult(result);
  }
  let safe = result;
  for (const dir of uniqueHomes) {
    safe = projectSafePlaybookApplyResult(safe, dir);
  }
  return safe;
}

/**
 * Formats a detailed single-playbook `show` view into clean, zero-ANSI, zero-PII CLI text.
 */
export function formatPlaybookShowText(preview: PlaybookPreview, homeDir?: string): string {
  const safe = projectSafePlaybookPreview(preview, homeDir);
  const pb = safe.playbook;
  const lines: string[] = [];

  lines.push(`Playbook: ${pb.title} (${pb.id})`);
  lines.push("=".repeat(72));
  lines.push(`Category:     ${pb.category}`);
  lines.push(`Summary:      ${pb.summary}`);
  lines.push(
    `Status:       ${pb.status} · Mode: ${pb.effectiveActionMode} · Severity: ${pb.severity.toUpperCase()}`,
  );
  lines.push(
    `Can Apply:    ${safe.canApply ? "yes (monotonic safe config)" : `no (${safe.conflictReason ?? "not_applicable"})`}`,
  );
  lines.push(`Evaluated At: ${safe.evaluatedAt}`);
  lines.push(`Rationale:    ${pb.rationale}`);

  if (pb.findings.length > 0) {
    lines.push("");
    lines.push("Findings:");
    for (const f of pb.findings) {
      lines.push(`  [${f.severity.toUpperCase()}] (${f.scope}) ${f.title}`);
      lines.push(`         ${f.detail}`);
    }
  }

  if (safe.plannedDiff) {
    lines.push("");
    lines.push(`Planned Monotonic Diff (target: ${safe.plannedDiff.target}):`);
    lines.push(`  ${safe.plannedDiff.summary}`);
    if (safe.plannedDiff.changes.length === 0) {
      lines.push("  (no config changes required)");
    } else {
      for (const ch of safe.plannedDiff.changes) {
        lines.push(`  - ${ch.field}: ${String(ch.before)} -> ${String(ch.after)} (${ch.reason})`);
      }
    }
  }

  if (safe.recommendedCommands.length > 0) {
    lines.push("");
    lines.push("Recommended Commands:");
    for (const cmd of safe.recommendedCommands) {
      lines.push(`  $ ${cmd}`);
    }
  }

  return lines.join("\n");
}

/**
 * Formats a `PlaybookApplyResult` into clean, zero-ANSI, zero-PII CLI text.
 */
export function formatPlaybookApplyText(result: PlaybookApplyResult, homeDir?: string): string {
  const safe = projectSafePlaybookApplyResult(result, homeDir);
  const lines: string[] = [];

  lines.push(`Playbook Applied: ${safe.title} (${safe.playbookId})`);
  lines.push("=".repeat(72));
  lines.push(`Target:       ${safe.target} (monotonic safe config)`);
  lines.push(`Applied At:   ${safe.appliedAt}`);
  lines.push(`Summary:      ${safe.summary}`);

  if (safe.changes.length > 0) {
    lines.push("");
    lines.push("Applied Changes:");
    for (const ch of safe.changes) {
      lines.push(`  - ${ch.field}: ${String(ch.before)} -> ${String(ch.after)} (${ch.reason})`);
    }
  }

  if (safe.recommendedCommands.length > 0) {
    lines.push("");
    lines.push("Recommended Commands:");
    for (const cmd of safe.recommendedCommands) {
      lines.push(`  $ ${cmd}`);
    }
  }

  return lines.join("\n");
}

function* safeIterateLedgerEntries(store: HeadraceStore): Generator<SpilloverLedgerEntry> {
  try {
    for (const entry of store.iterateLedgerEntries()) {
      yield entry;
    }
  } catch {
    // Gracefully degrade when spillover ledger is absent or unreadable offline.
  }
}

/**
 * Strictly read-only offline playbook signal hydration:
 * - Loads `store.loadPool()` DIRECTLY (NEVER calls `loadHydratedPoolContext` or fabricates demo accounts).
 * - Creates ZERO files or directories on an empty `$HEADRACE_HOME`.
 * - Instantiates `AuthBroker` and `QuotaTrajectoryTracker` ONLY when `accounts.length > 0`.
 * - Projects `notificationsConfig` immediately through `projectSafeNotificationsConfig` so raw
 *   webhook URLs/secrets never enter evaluation inputs.
 */
async function collectOfflinePlaybookInput(
  store: HeadraceStore,
  nowMs: number,
  userHomeDir: string,
  deps?: RunPlaybooksCommandParams["deps"],
): Promise<PlaybookEvaluationInput> {
  let accounts: AccountRecord[] = [];
  let trajectories: Record<string, AccountTrajectoryForecast> | undefined;
  try {
    accounts = store.loadPool();
    if (accounts.length > 0) {
      const authBroker = new AuthBroker({ lockDir: store.locksDir });
      const trajectoryTracker = new QuotaTrajectoryTracker();
      try {
        authBroker.loadFromStore(store, accounts, trajectoryTracker, nowMs);
      } catch {
        // Ignore missing or corrupt auth-state in offline read path.
      }
      try {
        authBroker.reconcileClock(accounts, nowMs);
      } catch {
        // Keep loaded accounts snapshot if clock reconciliation fails.
      }
      trajectoryTracker.recordPool(accounts, nowMs);
      try {
        trajectories = trajectoryTracker.forecastPool(accounts, nowMs);
      } catch {
        trajectories = undefined;
      }
    }
  } catch {
    accounts = [];
    trajectories = undefined;
  }

  let historyPoints: TelemetryHistoryPoint[] | undefined;
  try {
    const pts = readTelemetryHistoryPoints(store, { days: 30, nowMs }).points;
    if (pts.length > 0) historyPoints = pts;
  } catch {
    historyPoints = undefined;
  }

  let costOverrides: SubscriptionCostOverrideConfig | undefined;
  try {
    const loaded = loadSubscriptionCostOverrides(store);
    if (Object.keys(loaded).length > 0) costOverrides = loaded;
  } catch {
    costOverrides = undefined;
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

  let auditEntries: AuditEntry[] | undefined;
  try {
    if (fileExistsNonSymlink(store.auditPath)) {
      const recent = store.readRecentAudit(500);
      if (recent.length > 0) auditEntries = recent;
    }
  } catch {
    auditEntries = undefined;
  }

  const ledgerEntries = fileExistsNonSymlink(store.ledgerPath)
    ? safeIterateLedgerEntries(store)
    : undefined;

  let guardrailsConfig: GuardrailsConfig | undefined;
  try {
    if (fileExistsNonSymlink(store.guardrailsPath)) {
      guardrailsConfig = loadGuardrailsConfig(store);
    }
  } catch {
    guardrailsConfig = undefined;
  }

  let notificationsConfig: SafeNotificationsConfig | undefined;
  try {
    if (fileExistsNonSymlink(store.notificationsPath) || accounts.length > 0) {
      const rawNotif = loadNotificationsConfig(store, userHomeDir);
      notificationsConfig = projectSafeNotificationsConfig(rawNotif, userHomeDir);
    }
  } catch {
    notificationsConfig = undefined;
  }

  const headroom = accounts.length > 0 ? collectOfflineHeadroom(nowMs, deps) : undefined;

  return {
    accounts,
    ...(trajectories ? { trajectories } : {}),
    ...(historyPoints ? { historyPoints } : {}),
    ...(costOverrides ? { costOverrides } : {}),
    ...(telemetry ? { telemetry } : {}),
    ...(auditEntries ? { auditEntries } : {}),
    ...(ledgerEntries ? { ledgerEntries } : {}),
    ...(guardrailsConfig ? { guardrailsConfig } : {}),
    ...(notificationsConfig ? { notificationsConfig } : {}),
    ...(headroom ? { headroom } : {}),
    nowMs,
    homeDir: userHomeDir,
  };
}

/**
 * Executes `headrace playbooks`:
 * - `headrace playbooks [list]` — lists all 6 playbooks with current status/applicability/findings.
 * - `headrace playbooks show <id>` — shows detailed evaluation & planned diff for one playbook (read-only).
 * - `headrace playbooks preview <id>` — previews safe diff & `canApply` / conflict reason (read-only; hits `POST /api/playbooks/:id/preview` if gateway reachable, else offline).
 * - `headrace playbooks apply <id>` — applies safe monotonic config mutation (`POST /api/playbooks/:id/apply` with Bearer + Admin headers; fails closed on explicit `--gateway`, falls back offline only when auto-discovered loopback gateway is unreachable).
 */
export async function runPlaybooksCommand(params: RunPlaybooksCommandParams): Promise<number> {
  const { positionals, flags, store, io, helpers, deps } = params;
  const env = deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv;
  const safeFlagHome =
    typeof flags.home === "string" && !hasControlChar(flags.home) && flags.home.trim()
      ? flags.home.trim()
      : undefined;
  const safeParamHomeOverride =
    typeof params.homeOverride === "string" &&
    !hasControlChar(params.homeOverride) &&
    params.homeOverride.trim()
      ? params.homeOverride.trim()
      : undefined;
  const homeOverride = safeParamHomeOverride ?? safeFlagHome;
  const userHomeDir = resolveUserHomeDir(deps, helpers, homeOverride);
  const scrubHomeDirs = [store.homeDir, homeOverride, userHomeDir];
  const envTokens = [env?.HEADRACE_GATEWAY_TOKEN?.trim(), env?.HEADRACE_ADMIN_TOKEN?.trim()];
  const scrubLocal = makeScrubber(envTokens, scrubHomeDirs);

  if (flags.help === true) {
    io.stdout(PLAYBOOKS_USAGE);
    return 0;
  }

  if (params.homeOverride !== undefined && hasControlChar(params.homeOverride)) {
    io.stderr("Flag '--home' path must not contain control characters.");
    return 1;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_PLAYBOOKS_FLAGS.has(key)) {
      const safeFlag = formatSafeFlagName(key, scrubLocal);
      io.stderr(
        `Unknown or unsupported flag '--${safeFlag}' for 'headrace playbooks'.\n${PLAYBOOKS_USAGE}`,
      );
      return 1;
    }
    const val = flags[key];
    if (BOOLEAN_ONLY_FLAGS.has(key) && typeof val !== "boolean") {
      io.stderr(`Flag '--${key}' does not accept a value.`);
      return 1;
    }
    if (VALUE_ONLY_FLAGS.has(key)) {
      if (typeof val !== "string" || !val.trim()) {
        io.stderr(`Flag '--${key}' requires a non-empty value.`);
        return 1;
      }
      if (hasControlChar(val)) {
        io.stderr(
          PATH_FLAGS.has(key)
            ? `Flag '--${key}' path must not contain control characters.`
            : `Flag '--${key}' must not contain control characters.`,
        );
        return 1;
      }
    }
  }

  const rawSub = positionals[0];
  const sub = rawSub === undefined ? "list" : rawSub.trim().toLowerCase();
  if (!VALID_SUBCOMMANDS.has(sub)) {
    const safeSub = scrubLocal(rawSub ?? "") || "unknown";
    io.stderr(`Unknown subcommand '${safeSub}' for 'headrace playbooks'.\n${PLAYBOOKS_USAGE}`);
    return 1;
  }

  const isList = sub === "list";
  const isShow = sub === "show";
  const isPreview = sub === "preview";
  const isApply = sub === "apply";

  if (isList) {
    if (positionals.length > 1) {
      const safeArg = scrubLocal(positionals[1] ?? "") || "arg";
      io.stderr(
        `Unexpected argument '${safeArg}' for 'headrace playbooks list'.\n${PLAYBOOKS_USAGE}`,
      );
      return 1;
    }
  } else {
    if (positionals.length < 2 || !positionals[1]?.trim()) {
      io.stderr(
        `Missing required playbook ID for 'headrace playbooks ${sub}'. Available playbooks: ${PLAYBOOK_IDS.join(", ")}.\n${PLAYBOOKS_USAGE}`,
      );
      return 1;
    }
    if (positionals.length > 2) {
      const safeArg = scrubLocal(positionals[2] ?? "") || "arg";
      io.stderr(
        `Unexpected argument '${safeArg}' for 'headrace playbooks ${sub}'.\n${PLAYBOOKS_USAGE}`,
      );
      return 1;
    }
  }

  let playbookId: PlaybookId | undefined;
  if (!isList) {
    try {
      playbookId = assertValidPlaybookId(positionals[1], userHomeDir);
    } catch (err) {
      io.stderr(
        scrubLocal(
          err instanceof PlaybookError || err instanceof Error
            ? err.message
            : "Invalid playbook ID.",
        ),
      );
      return 1;
    }
  }

  const asJson = flags.json === true;
  const rawGatewayUrl = typeof flags.gateway === "string" ? flags.gateway.trim() : undefined;
  const authTokenFile =
    typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"].trim() : undefined;
  const adminTokenFile =
    typeof flags["admin-token-file"] === "string" ? flags["admin-token-file"].trim() : undefined;
  const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"].trim() : undefined;

  // Validate explicit --gateway URL and enforce pre-read non-loopback refusal BEFORE
  // touching disk or resolving bridge target so token files are NEVER read for remote URLs.
  if (rawGatewayUrl !== undefined) {
    let parsedGatewayUrl: URL;
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }
    if (!isLoopbackUrl(parsedGatewayUrl) && (authTokenFile || adminTokenFile)) {
      io.stderr("Refusing to attach gateway auth/admin tokens for a non-loopback '--gateway' URL.");
      return 1;
    }
  }

  const explicitGatewayConfig =
    rawGatewayUrl !== undefined ||
    authTokenFile !== undefined ||
    adminTokenFile !== undefined ||
    plistDir !== undefined;
  const isDefaultHome =
    homeOverride === undefined &&
    path.resolve(store.homeDir) === path.resolve(resolveHeadraceHome(env?.HEADRACE_HOME));
  const shouldTryGateway = explicitGatewayConfig || deps?.fetch !== undefined || isDefaultHome;

  // =========================================================================
  // GATEWAY-FIRST EXECUTION (`resolveLocalGatewayBridgeTarget`)
  // =========================================================================
  if (shouldTryGateway) {
    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        ...(isApply && adminTokenFile ? { adminTokenFile } : {}),
        allowAdmin: isApply,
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
    if (!target.isLoopback && (authTokenFile || adminTokenFile)) {
      io.stderr("Refusing to attach gateway auth/admin tokens for a non-loopback '--gateway' URL.");
      return 1;
    }

    const activeTokens = [
      ...new Set(
        [target.authToken, target.adminToken, ...envTokens].filter(
          (t): t is string => typeof t === "string" && t.length > 0,
        ),
      ),
    ];
    const scrub = makeScrubber(activeTokens, scrubHomeDirs);

    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }
    if (target.isLoopback && isApply && target.adminToken) {
      headers["x-headrace-admin-token"] = target.adminToken;
    }
    const isPost = isPreview || isApply;
    if (isPost) {
      headers["content-type"] = "application/json";
    }

    const requestUrl =
      isList || isShow
        ? `${target.url}/api/playbooks`
        : isPreview && playbookId
          ? `${target.url}/api/playbooks/${encodeURIComponent(playbookId)}/preview`
          : `${target.url}/api/playbooks/${encodeURIComponent(playbookId ?? "")}/apply`;

    const fetchFn = deps?.fetch ?? fetch;
    let fallbackOffline = false;

    try {
      const res = await fetchFn(requestUrl, {
        method: isPost ? "POST" : "GET",
        headers,
        ...(isPost ? { body: "{}" } : {}),
        redirect: "error",
        signal: buildRequestSignal(io.signal),
      });
      const text = await readBoundedResponseText(res, MAX_GATEWAY_PLAYBOOKS_RESPONSE_BYTES);
      const { parsed, parseFailed } = parseStrictJsonObject(text);
      if (!res.ok) {
        io.stderr(formatGatewayErrorMessage(res.status, text, parsed, parseFailed, scrub));
        return 1;
      }

      if (isList || isShow) {
        const rawOverview = extractGatewayPlaybooksOverview(parsed);
        if (!rawOverview) {
          io.stderr("Gateway returned an invalid playbooks overview payload.");
          return 1;
        }
        const tokenScrubbed = redactExactTokensDeep(rawOverview, activeTokens);
        const safeOverview = projectSafePlaybookOverviewMultiHome(tokenScrubbed, scrubHomeDirs);

        if (isList) {
          if (asJson) {
            io.stdout(JSON.stringify(safeOverview, null, 2));
          } else {
            io.stdout(formatPlaybooksText(safeOverview, userHomeDir).trimEnd());
          }
          return 0;
        }

        const matched = safeOverview.playbooks.find((pb) => pb.id === playbookId);
        if (!matched) {
          io.stderr(`Gateway playbooks response did not include playbook '${playbookId}'.`);
          return 1;
        }
        const showPreview = projectSafePlaybookPreviewMultiHome(
          {
            schemaVersion: 1,
            evaluatedAt: safeOverview.evaluatedAt,
            playbook: matched,
            canApply: matched.canApply,
            conflictReason: matched.conflictReason,
            plannedDiff: matched.plannedDiff,
            recommendedCommands: [...matched.recommendedCommands],
          },
          scrubHomeDirs,
        );
        if (asJson) {
          io.stdout(JSON.stringify(showPreview, null, 2));
        } else {
          io.stdout(formatPlaybookShowText(showPreview, userHomeDir).trimEnd());
        }
        return 0;
      }

      if (isPreview && playbookId) {
        const rawPreview = extractGatewayPlaybookPreview(parsed, playbookId);
        if (!rawPreview) {
          io.stderr("Gateway returned an invalid playbook preview payload.");
          return 1;
        }
        const tokenScrubbed = redactExactTokensDeep(rawPreview, activeTokens);
        const safePreview = projectSafePlaybookPreviewMultiHome(tokenScrubbed, scrubHomeDirs);
        if (asJson) {
          io.stdout(JSON.stringify(safePreview, null, 2));
        } else {
          io.stdout(formatPlaybookPreviewText(safePreview, userHomeDir).trimEnd());
        }
        return 0;
      }

      if (isApply && playbookId) {
        const rawResult = extractGatewayPlaybookApplyResult(parsed, playbookId);
        if (!rawResult) {
          io.stderr("Gateway returned an invalid playbook apply result payload.");
          return 1;
        }
        const tokenScrubbed = redactExactTokensDeep(rawResult, activeTokens);
        const safeResult = projectSafePlaybookApplyResultMultiHome(tokenScrubbed, scrubHomeDirs);
        if (asJson) {
          io.stdout(JSON.stringify(safeResult, null, 2));
        } else {
          io.stdout(formatPlaybookApplyText(safeResult, userHomeDir).trimEnd());
        }
        return 0;
      }

      io.stderr("Unhandled playbooks command state.");
      return 1;
    } catch (err) {
      // Explicit `--gateway` ALWAYS fails closed on `apply` (exit 1, zero local disk mutation!).
      // Offline fallback is ONLY allowed on unreachable loopback gateways:
      // - Read-only (`list`, `show`, `preview`): loopback unreachable -> offline read-only.
      // - `apply`: ONLY when `--gateway` was NOT explicitly supplied and auto-discovered loopback
      //   gateway is unreachable (`ECONNREFUSED`, etc.).
      const canFallbackOffline =
        target.isLoopback &&
        isGatewayUnreachableError(err, io.signal, isApply) &&
        !(isApply && rawGatewayUrl !== undefined);

      if (canFallbackOffline) {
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
  // OFFLINE LOCAL EXECUTION
  // =========================================================================
  try {
    if (homeOverride) {
      assertNotSymlink(homeOverride);
    }
    assertNotSymlink(store.homeDir);
  } catch {
    io.stderr("Refusing to operate on symlinked '--home' directory.");
    return 1;
  }

  const nowMs = deps?.nowMs ? deps.nowMs() : (params.nowMs ?? Date.now());

  try {
    const offlineInput = await collectOfflinePlaybookInput(store, nowMs, userHomeDir, deps);

    if (isList) {
      const overview = evaluatePlaybooks(offlineInput);
      const safeOverview = projectSafePlaybookOverviewMultiHome(overview, scrubHomeDirs);
      if (asJson) {
        io.stdout(JSON.stringify(safeOverview, null, 2));
      } else {
        io.stdout(formatPlaybooksText(safeOverview, userHomeDir).trimEnd());
      }
      return 0;
    }

    if (isShow && playbookId) {
      const preview = previewPlaybook(playbookId, offlineInput);
      const safePreview = projectSafePlaybookPreviewMultiHome(preview, scrubHomeDirs);
      if (asJson) {
        io.stdout(JSON.stringify(safePreview, null, 2));
      } else {
        io.stdout(formatPlaybookShowText(safePreview, userHomeDir).trimEnd());
      }
      return 0;
    }

    if (isPreview && playbookId) {
      const preview = previewPlaybook(playbookId, offlineInput);
      const safePreview = projectSafePlaybookPreviewMultiHome(preview, scrubHomeDirs);
      if (asJson) {
        io.stdout(JSON.stringify(safePreview, null, 2));
      } else {
        io.stdout(formatPlaybookPreviewText(safePreview, userHomeDir).trimEnd());
      }
      return 0;
    }

    if (isApply && playbookId) {
      const result = await applyPlaybook(playbookId, offlineInput, store);
      const safeResult = projectSafePlaybookApplyResultMultiHome(result, scrubHomeDirs);
      if (asJson) {
        io.stdout(JSON.stringify(safeResult, null, 2));
      } else {
        io.stdout(formatPlaybookApplyText(safeResult, userHomeDir).trimEnd());
      }
      return 0;
    }

    io.stderr(`Unhandled playbooks subcommand '${sub}'.\n${PLAYBOOKS_USAGE}`);
    return 1;
  } catch (err) {
    io.stderr(
      scrubLocal(err instanceof PlaybookError || err instanceof Error ? err.message : String(err)),
    );
    return 1;
  }
}
