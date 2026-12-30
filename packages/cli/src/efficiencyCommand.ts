import os from "node:os";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AuditEntry,
  DEFAULT_EFFICIENCY_HOURS,
  type EfficiencyReport,
  EfficiencyValidationError,
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  type ModelSpec,
  type SpilloverLedgerEntry,
  collectLocalTelemetry,
  computeEfficiencyReport,
  formatEfficiencyReport,
  parseEfficiencyHours,
  projectSafeEfficiencyReport,
  scrubEfficiencyText,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_EFFICIENCY_RESPONSE_BYTES = 8 * 1024 * 1024;
const GATEWAY_EFFICIENCY_TIMEOUT_MS = 10_000;

const ALLOWED_EFFICIENCY_FLAGS = new Set([
  "hours",
  "refresh",
  "json",
  "gateway",
  "auth-token-file",
  "plist-dir",
  "home",
  "help",
]);

const EFFICIENCY_USAGE = [
  "Usage:",
  "  headrace efficiency [--hours <1..720>] [--refresh] [--json]",
  "                      [--gateway <url>] [--auth-token-file <path>] [--home <dir>]",
].join("\n");

export interface EfficiencyCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs: number;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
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

function makeScrubber(
  tokens: Array<string | undefined>,
  homeDir: string,
): (text: string) => string {
  const active = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  return (text: string): string => {
    let out = text;
    for (const tok of active) {
      out = out.split(tok).join("[REDACTED]");
    }
    return scrubEfficiencyText(out, homeDir);
  };
}

function parseOptionalJsonRecord<T>(rawText: string): T | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function isEfficiencyReportPayload(value: unknown): value is EfficiencyReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Partial<EfficiencyReport>;
  return (
    obj.schemaVersion === 1 &&
    Boolean(obj.totals && typeof obj.totals === "object") &&
    Boolean(obj.stickyRouting && typeof obj.stickyRouting === "object") &&
    Array.isArray(obj.byTool) &&
    Array.isArray(obj.byModel)
  );
}

function* safeIterateLedgerEntries(store: HeadraceStore): Generator<SpilloverLedgerEntry> {
  try {
    for (const entry of store.iterateLedgerEntries()) {
      yield entry;
    }
  } catch {
    // Gracefully skip unreadable ledger in offline mode.
  }
}

function buildRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(GATEWAY_EFFICIENCY_TIMEOUT_MS);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return callerSignal;
}

/**
 * Executes `headrace efficiency [--hours <1..720>] [--refresh] [--json] [--gateway <url>] [--auth-token-file <path>] [--home <dir>]`.
 */
export async function runEfficiencyCommand(opts: EfficiencyCommandOptions): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = opts;

  const userHomeDir =
    deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME ?? os.homedir();

  if (flags.help === true) {
    io.stdout(EFFICIENCY_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_EFFICIENCY_FLAGS.has(key)) {
      const safeFlag = scrubEfficiencyText(key, userHomeDir) || "unknown";
      io.stderr(
        `Unknown or unsupported flag '--${safeFlag}' for 'headrace efficiency'.\n${EFFICIENCY_USAGE}`,
      );
      return 1;
    }
  }

  if (positionals.length > 0) {
    const safeArg = scrubEfficiencyText(positionals[0] ?? "", userHomeDir) || "arg";
    io.stderr(`Unexpected argument '${safeArg}' for 'headrace efficiency'.\n${EFFICIENCY_USAGE}`);
    return 1;
  }

  if (flags.refresh !== undefined && typeof flags.refresh !== "boolean") {
    io.stderr("Flag '--refresh' does not accept a value.");
    return 1;
  }
  if (flags.json !== undefined && typeof flags.json !== "boolean") {
    io.stderr("Flag '--json' does not accept a value.");
    return 1;
  }

  let hours = DEFAULT_EFFICIENCY_HOURS;
  if (flags.hours !== undefined) {
    if (typeof flags.hours !== "string") {
      io.stderr("Flag '--hours' requires an integer between 1 and 720.");
      return 1;
    }
    try {
      hours = parseEfficiencyHours(flags.hours);
    } catch (err) {
      io.stderr(
        err instanceof EfficiencyValidationError || err instanceof Error
          ? err.message
          : "Flag '--hours' requires an integer between 1 and 720.",
      );
      return 1;
    }
  }

  const refresh = flags.refresh === true;
  const asJson = flags.json === true;

  // Live gateway mode (`--gateway <url>`)
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid HTTP or HTTPS URL.");
      return 1;
    }
    const scrubInit = makeScrubber([], userHomeDir);
    const rawGatewayUrl = flags.gateway.trim();
    try {
      validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubInit(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }

    const authTokenFile =
      typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"].trim() : undefined;
    if (flags["auth-token-file"] !== undefined && !authTokenFile) {
      io.stderr("Flag '--auth-token-file' requires a valid file path.");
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
        readTokenFile: helpers.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(scrubInit(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    // Never attach or allow --auth-token-file for a non-loopback gateway URL.
    if (!target.isLoopback && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token to a non-loopback '--gateway' URL.");
      return 1;
    }

    const scrub = makeScrubber([target.authToken, target.adminToken], userHomeDir);
    const fetchFn = deps?.fetch ?? fetch;
    const headers: Record<string, string> = {};
    // Attach auth tokens strictly for loopback gateway URLs only.
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }

    const queryStr = refresh ? `hours=${hours}&refresh=1` : `hours=${hours}`;
    const url = `${target.url}/api/efficiency?${queryStr}`;

    try {
      const res = await fetchFn(url, {
        method: "GET",
        headers,
        redirect: "error",
        signal: buildRequestSignal(io.signal),
      });
      const text = await readBoundedResponseText(res, MAX_GATEWAY_EFFICIENCY_RESPONSE_BYTES);
      const parsed = parseOptionalJsonRecord<EfficiencyReport & { error?: string }>(text);
      if (!res.ok) {
        io.stderr(scrub(parsed?.error ?? `Gateway returned HTTP ${res.status}.`));
        return 1;
      }
      if (!isEfficiencyReportPayload(parsed)) {
        io.stderr("Gateway returned an invalid efficiency report payload.");
        return 1;
      }
      const safeReport = projectSafeEfficiencyReport(parsed, userHomeDir);
      if (asJson) {
        io.stdout(JSON.stringify(safeReport, null, 2));
      } else {
        io.stdout(formatEfficiencyReport(safeReport, userHomeDir).trimEnd());
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Offline local mode
  const nowMs = deps?.nowMs ? deps.nowMs() : opts.nowMs;
  const scrubLocal = makeScrubber([], userHomeDir);

  let pool: ReturnType<HeadraceStore["loadPool"]> = [];
  try {
    pool = store.loadPool();
  } catch {
    pool = [];
  }

  let telemetry: LocalTelemetrySnapshot | undefined;
  try {
    const collectFn = deps?.collectLocalTelemetry ?? collectLocalTelemetry;
    telemetry = await collectFn({
      pool,
      homeDir: userHomeDir,
      windowHours: hours,
      nowMs,
    });
  } catch {
    telemetry = undefined;
  }

  let auditEntries: AuditEntry[] = [];
  try {
    auditEntries = store.readRecentAudit(500);
  } catch {
    auditEntries = [];
  }

  let customModels: Record<string, ModelSpec> | undefined;
  try {
    customModels = store.loadCustomModels().models;
  } catch {
    customModels = undefined;
  }

  try {
    const report = computeEfficiencyReport({
      hours,
      telemetry,
      ledgerEntries: safeIterateLedgerEntries(store),
      auditEntries,
      customModels,
      nowMs,
      homeDir: userHomeDir,
    });
    const safeReport = projectSafeEfficiencyReport(report, userHomeDir);
    if (asJson) {
      io.stdout(JSON.stringify(safeReport, null, 2));
    } else {
      io.stdout(formatEfficiencyReport(safeReport, userHomeDir).trimEnd());
    }
    return 0;
  } catch (err) {
    io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
