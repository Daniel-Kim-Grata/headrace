import {
  type HeadraceStore,
  type ProviderKind,
  type TelemetryHistoryReport,
  assertSafeAccountId,
  computeSubscriptionRoiAnalytics,
  formatHistoryReport,
  loadSubscriptionCostOverrides,
  readTelemetryHistoryPoints,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_JSON_BYTES = 4 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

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

/**
 * CLI command:
 * `headrace history [--days 1..30] [--provider <p>] [--account <id>]
 *                   [--gateway <url>] [--auth-token-file <path>]
 *                   [--no-color] [--json] [--home <dir>]`
 */
export async function runHistoryCommand(params: {
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  io: CliCommandIo;
  helpers?: Partial<CliCommandHelpers>;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { flags, store, io, helpers, deps } = params;
  const asJson = flags.json === true;
  const parseIntFlag = helpers?.parseStrictIntFlag ?? parseStrictIntFlagDefault;
  const validProviders = helpers?.validProviders ?? VALID_PROVIDERS;
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();

  let days = 7;
  if (flags.days !== undefined) {
    const parsedDays = parseIntFlag(flags.days, "days", 1, 30);
    if (!parsedDays.ok) {
      io.stderr(parsedDays.error);
      return 1;
    }
    days = parsedDays.value;
  }

  let provider: ProviderKind | undefined;
  if (flags.provider !== undefined) {
    if (typeof flags.provider !== "string" || !flags.provider.trim()) {
      io.stderr(`Flag '--provider' requires one of: ${[...validProviders].join(", ")}.`);
      return 1;
    }
    const normalized = flags.provider.trim().toLowerCase() as ProviderKind;
    if (!validProviders.has(normalized)) {
      io.stderr(
        `Invalid '--provider' value '${flags.provider.trim()}'. Expected one of: ${[...validProviders].join(", ")}.`,
      );
      return 1;
    }
    provider = normalized;
  }

  let accountId: string | undefined;
  if (flags.account !== undefined) {
    if (typeof flags.account !== "string" || !flags.account.trim()) {
      io.stderr("Flag '--account' requires a valid account ID.");
      return 1;
    }
    try {
      accountId = assertSafeAccountId(flags.account);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--account' ID.");
      return 1;
    }
  }

  // Live / remote Gateway mode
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

    const plistDir =
      typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
        ? flags["plist-dir"].trim()
        : undefined;

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: flags.gateway.trim(),
        authTokenFile,
        allowAdmin: false,
        headraceHome: store.homeDir,
        plistDir,
        env: deps?.watchEnv,
        readTokenFile: helpers?.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(
        scrubSensitiveTelemetryText(
          redactPotentialSecrets(err instanceof Error ? err.message : String(err)),
        ),
      );
      return 1;
    }

    const scrub = (text: string): string => {
      let out = text;
      if (target.authToken) out = out.split(target.authToken).join("[REDACTED]");
      if (target.adminToken) out = out.split(target.adminToken).join("[REDACTED]");
      return scrubSensitiveTelemetryText(redactPotentialSecrets(out));
    };

    const query = new URLSearchParams();
    query.set("days", String(days));
    if (provider) query.set("provider", provider);
    if (accountId) query.set("accountId", accountId);

    const fetchFn = deps?.fetch ?? fetch;
    const headers: Record<string, string> = {};
    if (target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GATEWAY_REQUEST_TIMEOUT_MS);
    timer.unref();

    try {
      const res = await fetchFn(`${target.url}/api/history?${query.toString()}`, {
        method: "GET",
        headers,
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
          typeof parsed.error === "string" ? parsed.error : `Gateway returned HTTP ${res.status}.`;
        io.stderr(scrub(msg));
        return 1;
      }

      const report = parsed as unknown as TelemetryHistoryReport;
      if (asJson) {
        io.stdout(JSON.stringify(report, null, 2));
      } else {
        io.stdout(formatHistoryReport(report));
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    } finally {
      clearTimeout(timer);
    }
  }

  // Offline local store mode
  try {
    const { points, totalStoredPoints } = readTelemetryHistoryPoints(store, {
      days,
      nowMs,
    });
    const costOverrides = loadSubscriptionCostOverrides(store);
    const report = computeSubscriptionRoiAnalytics(points, {
      days,
      nowMs,
      providerFilter: provider,
      accountIdFilter: accountId,
      costOverrides,
      totalStoredPoints,
    });

    if (asJson) {
      io.stdout(JSON.stringify(report, null, 2));
    } else {
      io.stdout(formatHistoryReport(report));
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
