import {
  type HeadraceStore,
  type SubscriptionCostScope,
  type SubscriptionCostUpdateInput,
  SubscriptionCostValidationError,
  type SubscriptionCostsSnapshot,
  buildEffectiveSubscriptionCostsView,
  classifyCostTarget,
  formatSubscriptionCostsTable,
  loadSubscriptionCostOverrides,
  redactPotentialSecrets,
  resetSubscriptionCostOverrides,
  scrubSensitiveTelemetryText,
  setSubscriptionCostOverride,
  validateSubscriptionCostValue,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_JSON_BYTES = 4 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;
const STRICT_NON_NEG_DECIMAL_REGEX = /^\d+(?:\.\d+)?$/;

const COSTS_USAGE = [
  "Usage:",
  "  headrace costs [show] [--gateway <url>] [--auth-token-file <path>] [--json]",
  "  headrace costs set <target> <usd> [--scope account|plan-group|provider] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--json]",
  "  headrace costs reset [<target>] [--scope account|plan-group|provider] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--json]",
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

function parseScopeFlag(
  raw: string | boolean | undefined,
): { ok: true; scope?: SubscriptionCostScope } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, scope: undefined };
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ok: false,
      error: "Flag '--scope' requires one of: account, plan-group, provider.",
    };
  }
  const cleaned = raw.trim();
  if (cleaned === "account") return { ok: true, scope: "account" };
  if (cleaned === "plan-group" || cleaned === "planGroup" || cleaned === "plan_group") {
    return { ok: true, scope: "planGroup" };
  }
  if (cleaned === "provider") return { ok: true, scope: "provider" };
  return {
    ok: false,
    error: `Invalid '--scope' value '${cleaned}'. Expected one of: account, plan-group, provider.`,
  };
}

function parseUsdArg(
  raw: string | undefined,
): { ok: true; usd: number } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "Missing required '<usd>' amount (expected 0..10000)." };
  }
  const trimmed = raw.trim();
  if (!STRICT_NON_NEG_DECIMAL_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid USD amount '${trimmed}'. Expected a finite non-negative number between 0 and 10000.`,
    };
  }
  const parsed = Number(trimmed);
  try {
    const usd = validateSubscriptionCostValue(parsed, "usd");
    return { ok: true, usd };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : `Invalid USD amount '${trimmed}'.`,
    };
  }
}

function tryLoadLocalPool(store: HeadraceStore, isGatewayMode: boolean) {
  if (!isGatewayMode) {
    return store.loadPool();
  }
  try {
    return store.loadPool();
  } catch {
    return [];
  }
}

function buildGatewayUpdateBody(
  scope: SubscriptionCostScope,
  key: string,
  value: number | null,
): SubscriptionCostUpdateInput {
  if (scope === "account") {
    return { mode: "merge", byAccountId: { [key]: value } };
  }
  if (scope === "planGroup") {
    return { mode: "merge", byPlanGroup: { [key]: value } };
  }
  return { mode: "merge", byProvider: { [key]: value } };
}

/**
 * CLI command:
 * `headrace costs [show | set <target> <usd> [--scope account|plan-group|provider] | reset [<target>] [--scope ...]]
 *                 [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--json] [--home <dir>]`
 */
export async function runCostsCommand(params: {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  io: CliCommandIo;
  helpers?: Partial<CliCommandHelpers>;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { positionals, flags, store, io, helpers, deps } = params;
  const asJson = flags.json === true;
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();

  if (flags.help === true) {
    io.stdout(COSTS_USAGE);
    return 0;
  }

  const subcommand = positionals[0] ? positionals[0].trim().toLowerCase() : "show";
  if (subcommand !== "show" && subcommand !== "set" && subcommand !== "reset") {
    io.stderr(`Unknown costs subcommand '${positionals[0]}'.\n${COSTS_USAGE}`);
    return 1;
  }

  const scopeResult = parseScopeFlag(flags.scope);
  if (!scopeResult.ok) {
    io.stderr(scopeResult.error);
    return 1;
  }
  const explicitScope = scopeResult.scope;

  let classifiedTarget: { scope: SubscriptionCostScope; key: string } | undefined;
  let parsedUsd: number | undefined;

  if (subcommand === "show") {
    if (positionals.length > 1) {
      io.stderr(`Unexpected arguments for 'costs show'.\n${COSTS_USAGE}`);
      return 1;
    }
    if (explicitScope !== undefined) {
      io.stderr("Flag '--scope' is only valid with 'costs set' or 'costs reset <target>'.");
      return 1;
    }
  } else if (subcommand === "set") {
    if (positionals.length !== 3) {
      io.stderr(`Expected 'headrace costs set <target> <usd>'.\n${COSTS_USAGE}`);
      return 1;
    }
    const usdRes = parseUsdArg(positionals[2]);
    if (!usdRes.ok) {
      io.stderr(usdRes.error);
      return 1;
    }
    parsedUsd = usdRes.usd;

    try {
      const localAccounts = tryLoadLocalPool(store, flags.gateway !== undefined);
      classifiedTarget = classifyCostTarget(positionals[1] ?? "", localAccounts, explicitScope);
    } catch (err) {
      io.stderr(
        err instanceof SubscriptionCostValidationError || err instanceof Error
          ? err.message
          : "Invalid cost target.",
      );
      return 1;
    }
  } else if (subcommand === "reset") {
    if (positionals.length > 2) {
      io.stderr(`Expected 'headrace costs reset [<target>]'.\n${COSTS_USAGE}`);
      return 1;
    }
    if (positionals.length === 1) {
      if (explicitScope !== undefined) {
        io.stderr("Flag '--scope' requires a target argument for 'costs reset <target>'.");
        return 1;
      }
    } else {
      try {
        const localAccounts = tryLoadLocalPool(store, flags.gateway !== undefined);
        classifiedTarget = classifyCostTarget(positionals[1] ?? "", localAccounts, explicitScope);
      } catch (err) {
        io.stderr(
          err instanceof SubscriptionCostValidationError || err instanceof Error
            ? err.message
            : "Invalid cost target.",
        );
        return 1;
      }
    }
  }

  // Gateway bridge mode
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

    const needsAdmin = subcommand === "set" || subcommand === "reset";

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

    const fetchFn = deps?.fetch ?? fetch;
    const headers: Record<string, string> = {};
    if (target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }
    if (needsAdmin && target.adminToken) {
      headers["x-headrace-admin-token"] = target.adminToken;
    }

    let method: "GET" | "PUT" = "GET";
    let bodyObj: SubscriptionCostUpdateInput | undefined;
    if (subcommand === "set" && classifiedTarget && parsedUsd !== undefined) {
      method = "PUT";
      bodyObj = buildGatewayUpdateBody(classifiedTarget.scope, classifiedTarget.key, parsedUsd);
      headers["content-type"] = "application/json";
    } else if (subcommand === "reset") {
      method = "PUT";
      bodyObj = classifiedTarget
        ? buildGatewayUpdateBody(classifiedTarget.scope, classifiedTarget.key, null)
        : { mode: "reset" };
      headers["content-type"] = "application/json";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GATEWAY_REQUEST_TIMEOUT_MS);
    timer.unref();

    try {
      const res = await fetchFn(`${target.url}/api/costs`, {
        method,
        headers,
        ...(bodyObj !== undefined ? { body: JSON.stringify(bodyObj) } : {}),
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

      const snapshot = parsed as unknown as SubscriptionCostsSnapshot;
      if (asJson) {
        io.stdout(JSON.stringify(snapshot, null, 2));
      } else {
        if (subcommand === "set" && classifiedTarget && parsedUsd !== undefined) {
          io.stdout(
            `Set ${classifiedTarget.scope} cost override '${classifiedTarget.key}' = $${parsedUsd.toFixed(2)}/mo.`,
          );
        } else if (subcommand === "reset") {
          io.stdout(
            classifiedTarget
              ? `Cleared ${classifiedTarget.scope} cost override '${classifiedTarget.key}'.`
              : "Cleared all subscription cost overrides.",
          );
        }
        io.stdout(formatSubscriptionCostsTable(snapshot));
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
    const accounts = store.loadPool();
    let overrides = loadSubscriptionCostOverrides(store);

    if (subcommand === "set" && classifiedTarget && parsedUsd !== undefined) {
      overrides = await setSubscriptionCostOverride(
        store,
        classifiedTarget.scope,
        classifiedTarget.key,
        parsedUsd,
      );
    } else if (subcommand === "reset") {
      overrides = await resetSubscriptionCostOverrides(store, classifiedTarget);
    }

    const snapshot = buildEffectiveSubscriptionCostsView({
      accounts,
      overrides,
      nowMs,
      homeDir: store.homeDir,
    });

    if (asJson) {
      io.stdout(JSON.stringify(snapshot, null, 2));
    } else {
      if (subcommand === "set" && classifiedTarget && parsedUsd !== undefined) {
        io.stdout(
          `Set ${classifiedTarget.scope} cost override '${classifiedTarget.key}' = $${parsedUsd.toFixed(2)}/mo.`,
        );
      } else if (subcommand === "reset") {
        io.stdout(
          classifiedTarget
            ? `Cleared ${classifiedTarget.scope} cost override '${classifiedTarget.key}'.`
            : "Cleared all subscription cost overrides.",
        );
      }
      io.stdout(formatSubscriptionCostsTable(snapshot));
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
