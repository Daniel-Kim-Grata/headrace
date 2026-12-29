import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AlertListFilter,
  AuthBroker,
  type HeadraceStore,
  QuotaAlertEngine,
  type QuotaAlertSeverity,
  type QuotaAlertThresholdOverrides,
  QuotaTrajectoryTracker,
  type SafeAlertsPayload,
  assertSafeAlertId,
  computePoolRunwayReport,
  formatAlertsTable,
  normalizeAlertSeverityFilter,
  redactPotentialSecrets,
  resolveAlertThresholds,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import { readGatewayTokenFile } from "./daemon.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_JSON_BYTES = 4 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;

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

function parseStrictIntFlagDefault(
  raw: string | boolean | undefined,
  flagName: string,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof raw !== "string" || !/^-?\d+$/.test(raw.trim())) {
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

function resolveAlertsGatewayConn(
  rawGatewayUrl: string,
  flags: Record<string, string | boolean>,
  helpers?: Partial<CliCommandHelpers>,
):
  | {
      ok: true;
      baseUrl: string;
      bearerToken?: string;
      adminToken?: string;
      scrub: (text: string) => string;
    }
  | { ok: false; error: string } {
  let baseUrl: string;
  try {
    const parsedUrl = validateUpstreamBaseUrl(rawGatewayUrl.trim());
    baseUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid '--gateway' URL." };
  }

  const readToken = helpers?.readGatewayTokenFile ?? readGatewayTokenFile;

  let bearerToken: string | undefined;
  if (flags["auth-token-file"] !== undefined) {
    if (typeof flags["auth-token-file"] !== "string" || !flags["auth-token-file"].trim()) {
      return { ok: false, error: "Flag '--auth-token-file' requires a non-empty file path." };
    }
    try {
      bearerToken = readToken(flags["auth-token-file"]);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  } else if (process.env.HEADRACE_GATEWAY_TOKEN?.trim()) {
    bearerToken = process.env.HEADRACE_GATEWAY_TOKEN.trim();
  }

  if (bearerToken && !/^[\x21-\x7e]+$/.test(bearerToken)) {
    return { ok: false, error: "Gateway auth token contains invalid header characters." };
  }

  let adminToken: string | undefined;
  if (flags["admin-token-file"] !== undefined) {
    if (typeof flags["admin-token-file"] !== "string" || !flags["admin-token-file"].trim()) {
      return { ok: false, error: "Flag '--admin-token-file' requires a non-empty file path." };
    }
    try {
      adminToken = readToken(flags["admin-token-file"]);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  } else if (process.env.HEADRACE_ADMIN_TOKEN?.trim()) {
    adminToken = process.env.HEADRACE_ADMIN_TOKEN.trim();
  }

  if (adminToken && !/^[\x21-\x7e]+$/.test(adminToken)) {
    return { ok: false, error: "Gateway admin token contains invalid header characters." };
  }

  const scrub = (text: string): string => {
    let out = text;
    if (bearerToken) out = out.split(bearerToken).join("[REDACTED]");
    if (adminToken) out = out.split(adminToken).join("[REDACTED]");
    return scrubSensitiveTelemetryText(redactPotentialSecrets(out));
  };

  return { ok: true, baseUrl, bearerToken, adminToken, scrub };
}

function renderAlertsSummaryLine(payload: SafeAlertsPayload): string {
  const s = payload.summary;
  const t = payload.thresholds;
  return [
    `Quota Alerts — unacked: ${s.unacknowledged} (critical: ${s.critical}, warning: ${s.warning}, info: ${s.info})`,
    `acked: ${s.acknowledged}`,
    `history: ${s.resolvedHistory}`,
    `thresholds: warn<=${t.warnRemainingPercent}% crit<=${t.criticalRemainingPercent}% surplus<=${t.surplusHoursThreshold}h`,
  ].join(" | ");
}

/**
 * CLI command:
 * `headrace alerts [--ack <id>] [--ack-all] [--evaluate] [--all] [--resolved]
 *                  [--severity info|warn|warning|critical] [--warn <pct>] [--critical <pct>]
 *                  [--surplus-hours <h>] [--limit <n>] [--gateway <url>]
 *                  [--auth-token-file <path>] [--admin-token-file <path>] [--json] [--home <dir>]`
 */
export async function runAlertsCommand(
  flags: Record<string, string | boolean>,
  _positionals: string[],
  store: HeadraceStore,
  io: CliCommandIo,
  deps?: CliRuntimeDeps,
  helpers?: Partial<CliCommandHelpers>,
): Promise<number> {
  const asJson = flags.json === true;
  const parseIntFlag = helpers?.parseStrictIntFlag ?? parseStrictIntFlagDefault;
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();

  const hasAck = flags.ack !== undefined;
  const hasAckAll = flags["ack-all"] === true;
  const hasEvaluate = flags.evaluate === true;
  const showAll = flags.all === true;
  const showResolved = flags.resolved === true;

  if (hasAck && hasAckAll) {
    io.stderr("Cannot combine '--ack <id>' with '--ack-all'.");
    return 1;
  }
  if (showAll && showResolved) {
    io.stderr("Cannot combine '--all' with '--resolved'.");
    return 1;
  }

  let ackId: string | undefined;
  if (hasAck) {
    if (typeof flags.ack !== "string" || !flags.ack.trim()) {
      io.stderr("Flag '--ack' requires a valid alert ID.");
      return 1;
    }
    try {
      ackId = assertSafeAlertId(flags.ack);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid alert ID.");
      return 1;
    }
  }

  let severity: QuotaAlertSeverity | undefined;
  if (flags.severity !== undefined) {
    if (typeof flags.severity !== "string" || !flags.severity.trim()) {
      io.stderr("Flag '--severity' requires one of: info, warn, warning, critical.");
      return 1;
    }
    try {
      severity = normalizeAlertSeverityFilter(flags.severity);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--severity' value.");
      return 1;
    }
  }

  let limit: number | undefined;
  if (flags.limit !== undefined) {
    const parsedLimit = parseIntFlag(flags.limit, "limit", 1, 200);
    if (!parsedLimit.ok) {
      io.stderr(parsedLimit.error);
      return 1;
    }
    limit = parsedLimit.value;
  }

  const thresholdOverrides: QuotaAlertThresholdOverrides = {};
  let hasThresholdOverride = false;

  if (flags.warn !== undefined) {
    const parsedWarn = parseIntFlag(flags.warn, "warn", 1, 99);
    if (!parsedWarn.ok) {
      io.stderr(parsedWarn.error);
      return 1;
    }
    thresholdOverrides.warnRemainingPercent = parsedWarn.value;
    hasThresholdOverride = true;
  }

  if (flags.critical !== undefined) {
    const parsedCrit = parseIntFlag(flags.critical, "critical", 0, 98);
    if (!parsedCrit.ok) {
      io.stderr(parsedCrit.error);
      return 1;
    }
    thresholdOverrides.criticalRemainingPercent = parsedCrit.value;
    hasThresholdOverride = true;
  }

  if (flags["surplus-hours"] !== undefined) {
    const parsedSurplus = parseIntFlag(flags["surplus-hours"], "surplus-hours", 1, 168);
    if (!parsedSurplus.ok) {
      io.stderr(parsedSurplus.error);
      return 1;
    }
    thresholdOverrides.surplusHoursThreshold = parsedSurplus.value;
    hasThresholdOverride = true;
  }

  let resolvedThresholds: ReturnType<typeof resolveAlertThresholds>;
  try {
    resolvedThresholds = resolveAlertThresholds(
      hasThresholdOverride ? thresholdOverrides : undefined,
      process.env,
    );
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Invalid alert threshold configuration.");
    return 1;
  }

  const statusFilter: AlertListFilter["status"] = showResolved
    ? "resolved"
    : showAll
      ? "all"
      : "open";

  // Remote / live Gateway mode
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid URL.");
      return 1;
    }
    const conn = resolveAlertsGatewayConn(flags.gateway, flags, helpers);
    if (!conn.ok) {
      io.stderr(conn.error);
      return 1;
    }
    const fetchFn = deps?.fetch ?? fetch;
    const makeHeaders = (includeAdmin: boolean, jsonBody = false): Record<string, string> => {
      const headers: Record<string, string> = {};
      if (conn.bearerToken) headers.authorization = `Bearer ${conn.bearerToken}`;
      if (includeAdmin && conn.adminToken) headers["x-headrace-admin-token"] = conn.adminToken;
      if (jsonBody) headers["content-type"] = "application/json";
      return headers;
    };

    const callGateway = async (
      method: "GET" | "POST",
      endpointPath: string,
      includeAdmin: boolean,
      body?: unknown,
    ): Promise<Record<string, unknown>> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), GATEWAY_REQUEST_TIMEOUT_MS);
      timer.unref();
      try {
        const res = await fetchFn(`${conn.baseUrl}${endpointPath}`, {
          method,
          headers: makeHeaders(includeAdmin, body !== undefined),
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          redirect: "error",
          signal: controller.signal,
        });
        const text = await readBoundedText(res, MAX_GATEWAY_JSON_BYTES);
        let parsed: Record<string, unknown> = {};
        if (text.trim()) {
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            parsed = { error: text.slice(0, 200) };
          }
        }
        if (!res.ok) {
          const msg =
            typeof parsed.error === "string"
              ? parsed.error
              : `Gateway returned HTTP ${res.status}.`;
          throw new Error(msg);
        }
        return parsed;
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      if (ackId) {
        const data = await callGateway(
          "POST",
          `/api/alerts/${encodeURIComponent(ackId)}/ack`,
          true,
        );
        if (asJson) {
          io.stdout(JSON.stringify(data, null, 2));
        } else {
          io.stdout(
            data.changed === false
              ? `Alert ${ackId} was already acknowledged.`
              : `Acknowledged alert ${ackId}.`,
          );
        }
        return 0;
      }

      if (hasAckAll) {
        const data = await callGateway("POST", "/api/alerts/ack-all", true);
        if (asJson) {
          io.stdout(JSON.stringify(data, null, 2));
        } else {
          io.stdout(`Acknowledged ${String(data.acknowledgedCount ?? 0)} active alert(s).`);
        }
        return 0;
      }

      let evalResult: Record<string, unknown> | undefined;
      if (hasEvaluate) {
        evalResult = await callGateway(
          "POST",
          "/api/alerts/evaluate",
          true,
          hasThresholdOverride ? { thresholds: resolvedThresholds } : {},
        );
      }

      const params = new URLSearchParams();
      params.set("status", statusFilter);
      if (severity) params.set("severity", severity);
      if (limit !== undefined) params.set("limit", String(limit));

      const listed = (await callGateway(
        "GET",
        `/api/alerts?${params.toString()}`,
        false,
      )) as unknown as SafeAlertsPayload;

      if (asJson) {
        io.stdout(
          JSON.stringify(
            evalResult
              ? {
                  ...listed,
                  evaluatedAt: evalResult.evaluatedAt,
                  transitionsCount: evalResult.transitionsCount,
                  transitions: evalResult.transitions,
                }
              : listed,
            null,
            2,
          ),
        );
      } else {
        io.stdout(renderAlertsSummaryLine(listed));
        io.stdout(formatAlertsTable(listed, { homeDir: store.homeDir }));
      }
      return 0;
    } catch (err) {
      io.stderr(conn.scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Local store mode
  try {
    const engine = new QuotaAlertEngine({
      store,
      thresholds: resolvedThresholds,
      homeDir: store.homeDir,
    });

    if (ackId) {
      const res = engine.acknowledge(ackId, nowMs, true);
      if (!res.found) {
        io.stderr(`Alert '${ackId}' not found.`);
        return 1;
      }
      const summary = engine.list({ status: "open" }).summary;
      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              acknowledged: true,
              changed: res.changed,
              alert: res.alert,
              summary,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(
          res.changed ? `Acknowledged alert ${ackId}.` : `Alert ${ackId} was already acknowledged.`,
        );
      }
      return 0;
    }

    if (hasAckAll) {
      const res = engine.acknowledgeAll(nowMs, true);
      const summary = engine.list({ status: "open" }).summary;
      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              acknowledgedCount: res.acknowledgedCount,
              summary,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(`Acknowledged ${res.acknowledgedCount} active alert(s).`);
      }
      return 0;
    }

    let evalMeta:
      | {
          evaluatedAt: string;
          transitionsCount: number;
          transitions: unknown[];
        }
      | undefined;

    if (hasEvaluate) {
      let pool = store.loadPool();
      let trajectories: ReturnType<QuotaTrajectoryTracker["forecastPool"]> | undefined;
      if (helpers?.loadHydratedPoolContext) {
        const hydrated = helpers.loadHydratedPoolContext(store, nowMs);
        pool = hydrated.pool;
        trajectories = hydrated.trajectoryTracker.forecastPool(pool, nowMs);
      } else {
        const authBroker = new AuthBroker({ lockDir: store.locksDir });
        const trajectoryTracker = new QuotaTrajectoryTracker();
        try {
          authBroker.loadFromStore(store, pool, trajectoryTracker, nowMs);
        } catch {
          // Ignore unreadable auth-state in local CLI evaluation.
        }
        trajectoryTracker.recordPool(pool, nowMs);
        trajectories = trajectoryTracker.forecastPool(pool, nowMs);
      }

      const telemetry = deps?.collectLocalTelemetry
        ? await deps.collectLocalTelemetry({ nowMs }).catch(() => undefined)
        : undefined;

      const runway = computePoolRunwayReport({
        accounts: pool,
        telemetry,
        trajectories,
        nowMs,
      });

      const evalRes = engine.evaluate(runway, {
        nowMs,
        thresholds: resolvedThresholds,
        accounts: pool,
        persist: true,
      });

      evalMeta = {
        evaluatedAt: evalRes.evaluatedAt,
        transitionsCount: evalRes.transitions.length,
        transitions: evalRes.transitions,
      };
    }

    const listed = engine.list({
      status: statusFilter,
      ...(severity ? { severity } : {}),
      ...(limit !== undefined ? { limit } : {}),
      homeDir: store.homeDir,
    });

    if (asJson) {
      io.stdout(
        JSON.stringify(
          evalMeta
            ? {
                ...listed,
                ...evalMeta,
              }
            : listed,
          null,
          2,
        ),
      );
    } else {
      io.stdout(renderAlertsSummaryLine(listed));
      io.stdout(formatAlertsTable(listed, { homeDir: store.homeDir }));
    }
    return 0;
  } catch (err) {
    io.stderr(
      scrubSensitiveTelemetryText(
        redactPotentialSecrets(err instanceof Error ? err.message : String(err)),
      ),
    );
    return 1;
  }
}
