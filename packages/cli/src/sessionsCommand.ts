import os from "node:os";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  QuotaReservationBook,
  SessionsValidationError,
  type UnifiedSessionRecord,
  type UnifiedSessionsFilter,
  type UnifiedSessionsReport,
  assertSafeSessionFilter,
  assertSafeUnifiedSessionId,
  buildUnifiedSessionsReport,
  collectLocalTelemetry,
  discoverRecoverableStalledSessions,
  formatSessionDetail,
  formatSessionsTable,
  projectSafeUnifiedSessionsReport,
  redactLocalPathsInTelemetryText,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_SESSIONS_RESPONSE_BYTES = 8 * 1024 * 1024;

const ALLOWED_SESSIONS_FLAGS = new Set([
  "status",
  "repo",
  "tool",
  "gateway",
  "auth-token-file",
  "plist-dir",
  "home",
  "json",
  "help",
]);

const SESSIONS_USAGE = [
  "Usage:",
  "  headrace sessions [list] [--status all|active|stalled] [--repo <name>]",
  "                    [--tool claude|codex|antigravity|gemini]",
  "                    [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]",
  "  headrace sessions show <id> [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]",
].join("\n");

export interface SessionsCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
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
    out = out
      .replace(/\b(?:hr|hrgw)_[A-Za-z0-9._-]{6,}\b/gi, "[REDACTED]")
      .replace(/\b[0-9a-f]{32,}\b/gi, "[REDACTED]");
    return scrubSensitiveTelemetryText(
      redactPotentialSecrets(redactLocalPathsInTelemetryText(out, homeDir)),
    );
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

function projectSingleSessionSafely(
  session: UnifiedSessionRecord,
  capturedAt: string,
  homeDir: string,
): UnifiedSessionRecord {
  const projected = projectSafeUnifiedSessionsReport(
    {
      schemaVersion: 1,
      capturedAt,
      filter: { status: "all" },
      sessions: [session],
      summary: {
        total: 1,
        active: session.state === "active" ? 1 : 0,
        idle: session.idle ? 1 : 0,
        stalled: session.state === "stalled" ? 1 : 0,
        byTool: { claude: 0, codex: 0, antigravity: 0, gemini: 0 },
        repos: [],
      },
    },
    homeDir,
  );
  return projected.sessions[0] ?? session;
}

/**
 * Executes `headrace sessions`:
 * - `headrace sessions [list] [--status all|active|stalled] [--repo <name>] [--tool claude|codex|antigravity|gemini] [--gateway <url>] [--auth-token-file <path>] [--json]`
 * - `headrace sessions show <id> [--gateway <url>] [--auth-token-file <path>] [--json]`
 */
export async function runSessionsCommand(options: SessionsCommandOptions): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = options;

  if (flags.help === true) {
    io.stdout(SESSIONS_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_SESSIONS_FLAGS.has(key)) {
      io.stderr(
        `Unknown or unsupported flag '--${key}' for 'headrace sessions'.\n${SESSIONS_USAGE}`,
      );
      return 1;
    }
  }

  const sub = positionals[0] ?? "list";
  const isShow = sub === "show";
  if (sub !== "list" && !isShow) {
    io.stderr(`Unknown subcommand '${sub}' for 'headrace sessions'.\n${SESSIONS_USAGE}`);
    return 1;
  }
  if (!isShow && positionals.length > 1) {
    io.stderr(`Unexpected argument '${positionals[1]}'.\n${SESSIONS_USAGE}`);
    return 1;
  }
  if (isShow && positionals.length !== 2) {
    io.stderr(`'headrace sessions show' requires a single <sessionId>.\n${SESSIONS_USAGE}`);
    return 1;
  }

  if (
    isShow &&
    (flags.status !== undefined || flags.tool !== undefined || flags.repo !== undefined)
  ) {
    io.stderr("Filter flags (--status, --tool, --repo) cannot be combined with 'sessions show'.");
    return 1;
  }

  let safeSessionId: string | undefined;
  if (isShow) {
    try {
      safeSessionId = assertSafeUnifiedSessionId(positionals[1] ?? "");
    } catch (err) {
      io.stderr(
        err instanceof SessionsValidationError || err instanceof Error
          ? err.message
          : "Invalid session ID.",
      );
      return 1;
    }
  }

  let filter: UnifiedSessionsFilter = { status: "all" };
  if (!isShow) {
    try {
      filter = assertSafeSessionFilter({
        ...(flags.status !== undefined ? { status: flags.status } : {}),
        ...(flags.tool !== undefined ? { tool: flags.tool } : {}),
        ...(flags.repo !== undefined ? { repo: flags.repo } : {}),
      });
    } catch (err) {
      io.stderr(
        err instanceof SessionsValidationError || err instanceof Error
          ? err.message
          : "Invalid sessions filter.",
      );
      return 1;
    }
  }

  const asJson = flags.json === true;
  const userHomeDir =
    deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME ?? os.homedir();

  // Gateway mode (`--gateway <url>`)
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid HTTP or HTTPS URL.");
      return 1;
    }
    const rawGatewayUrl = flags.gateway.trim();
    try {
      validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--gateway' URL.");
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
      io.stderr(
        scrubSensitiveTelemetryText(
          redactPotentialSecrets(
            redactLocalPathsInTelemetryText(
              err instanceof Error ? err.message : String(err),
              userHomeDir,
            ),
          ),
        ),
      );
      return 1;
    }

    const scrub = makeScrubber([target.authToken, target.adminToken], userHomeDir);
    const fetchFn = deps?.fetch ?? fetch;
    const headers: Record<string, string> = {};
    if (target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }

    try {
      if (isShow && safeSessionId) {
        const res = await fetchFn(
          `${target.url}/api/sessions/${encodeURIComponent(safeSessionId)}`,
          {
            method: "GET",
            headers,
            redirect: "error",
            signal: io.signal,
          },
        );
        const text = await readBoundedResponseText(res, MAX_GATEWAY_SESSIONS_RESPONSE_BYTES);
        const parsed = parseOptionalJsonRecord<{
          capturedAt?: string;
          session?: UnifiedSessionRecord;
          error?: string;
        }>(text);
        if (!res.ok) {
          io.stderr(scrub(parsed?.error ?? `Gateway returned HTTP ${res.status}.`));
          return 1;
        }
        if (!parsed?.session || typeof parsed.session !== "object") {
          io.stderr("Gateway returned an invalid session detail payload.");
          return 1;
        }
        const capturedAt =
          typeof parsed.capturedAt === "string" && parsed.capturedAt
            ? parsed.capturedAt
            : new Date().toISOString();
        const safeSession = projectSingleSessionSafely(parsed.session, capturedAt, userHomeDir);
        if (asJson) {
          io.stdout(JSON.stringify({ capturedAt, session: safeSession }, null, 2));
        } else {
          io.stdout(formatSessionDetail(safeSession).trimEnd());
        }
        return 0;
      }

      const qs = new URLSearchParams();
      if (filter.status && filter.status !== "all") qs.set("status", filter.status);
      if (filter.tool) qs.set("tool", filter.tool);
      if (filter.repo) qs.set("repo", filter.repo);
      const queryStr = qs.toString();
      const url = queryStr
        ? `${target.url}/api/sessions?${queryStr}`
        : `${target.url}/api/sessions`;

      const res = await fetchFn(url, {
        method: "GET",
        headers,
        redirect: "error",
        signal: io.signal,
      });
      const text = await readBoundedResponseText(res, MAX_GATEWAY_SESSIONS_RESPONSE_BYTES);
      const parsed = parseOptionalJsonRecord<UnifiedSessionsReport & { error?: string }>(text);
      if (!res.ok) {
        io.stderr(scrub(parsed?.error ?? `Gateway returned HTTP ${res.status}.`));
        return 1;
      }
      if (!parsed || !Array.isArray(parsed.sessions)) {
        io.stderr("Gateway returned an invalid sessions report payload.");
        return 1;
      }
      const safeReport = projectSafeUnifiedSessionsReport(parsed, userHomeDir);
      if (asJson) {
        io.stdout(JSON.stringify(safeReport, null, 2));
      } else {
        io.stdout(formatSessionsTable(safeReport).trimEnd());
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Offline local mode
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
  const { pool, authBroker, trajectoryTracker, customModels } = helpers.loadHydratedPoolContext(
    store,
    nowMs,
  );
  const quotaReservations = new QuotaReservationBook();
  const scrubLocal = makeScrubber([], userHomeDir);

  const routerOptions = {
    nowMs,
    observations: store.loadObservations(),
    customModelCatalog: customModels.models,
    customBenchmarkPriors: customModels.benchmarkPriors,
    trajectories: trajectoryTracker.forecastPool(pool, nowMs),
    providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
    quotaReservations,
  };

  try {
    let telemetry: LocalTelemetrySnapshot | undefined;
    if (deps?.collectLocalTelemetry) {
      telemetry = await deps.collectLocalTelemetry({
        pool,
        homeDir: userHomeDir,
        nowMs,
      });
    } else if (!deps?.radarScanRoots && !deps?.antigravityBrainRoots) {
      telemetry = await collectLocalTelemetry({
        pool,
        homeDir: userHomeDir,
        nowMs,
      });
    }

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

    const report = buildUnifiedSessionsReport({
      telemetry,
      accounts: pool,
      recoverableStalled: discovered.stalledSessions,
      filter: isShow ? { status: "all" } : filter,
      nowMs,
      homeDir: userHomeDir,
      preset: "drain_first",
      routerOptions,
    });

    if (isShow && safeSessionId) {
      const found = report.sessions.find((s) => s.sessionId === safeSessionId);
      if (!found) {
        io.stderr(`Session '${safeSessionId}' not found.`);
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify({ capturedAt: report.capturedAt, session: found }, null, 2));
      } else {
        io.stdout(formatSessionDetail(found).trimEnd());
      }
      return 0;
    }

    if (asJson) {
      io.stdout(JSON.stringify(report, null, 2));
    } else {
      io.stdout(formatSessionsTable(report).trimEnd());
    }
    return 0;
  } catch (err) {
    io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
