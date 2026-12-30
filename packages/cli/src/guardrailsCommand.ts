import {
  type GuardrailBreachPolicy,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  type GuardrailsUpdateInput,
  GuardrailsValidationError,
  type HeadraceStore,
  MAX_DAILY_BUDGET_USD,
  MAX_MONTHLY_BUDGET_USD,
  MAX_RESERVE_FLOOR_PCT,
  type ProviderKind,
  type TrafficClass,
  VALID_GUARDRAIL_POLICIES,
  VALID_TRAFFIC_CLASSES,
  computeCurrentSpendFromStore,
  evaluateGuardrails,
  loadGuardrailsConfig,
  redactPotentialSecrets,
  resetGuardrailsConfig,
  saveGuardrailsConfig,
  scrubSensitiveTelemetryText,
  validatePoolReserveFloorKey,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

export interface GuardrailsCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  io: CliCommandIo;
  helpers?: Partial<CliCommandHelpers>;
  deps?: CliRuntimeDeps;
}

interface GuardrailsCommandResult {
  config: GuardrailsConfig;
  currentSpend: { dailyUsd: number; monthlyUsd: number };
  evaluation: GuardrailEvaluationResult;
}

const MAX_GATEWAY_JSON_BYTES = 4 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;
const STRICT_NON_NEG_DECIMAL_REGEX = /^\d+(?:\.\d+)?$/;

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set<ProviderKind>([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const GUARDRAILS_USAGE = [
  "Usage:",
  "  headrace guardrails [show] [--traffic-class interactive|background|swarm|arena] [--gateway <url>] [--auth-token-file <path>] [--json]",
  "  headrace guardrails set [--enable|--disable] [--reserve-floor <0..95|none>] [--provider-floor <prov:pct[,...]>]",
  "                          [--pool-floor <key:pct[,...]>] [--soft-daily <usd|none>] [--hard-daily <usd|none>]",
  "                          [--soft-monthly <usd|none>] [--hard-monthly <usd|none>]",
  "                          [--on-exceeded warn|downgrade_local|block_non_free] [--mode merge|replace]",
  "                          [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--json]",
  "  headrace guardrails reset [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--json]",
  "  headrace guardrails check [--traffic-class interactive|background|swarm|arena] [--gateway <url>] [--auth-token-file <path>] [--json]",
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

function parseOptionalBooleanFlag(
  raw: string | boolean | undefined,
  flagName: string,
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw === "boolean") return { ok: true, value: raw };
  const lower = raw.trim().toLowerCase();
  if (lower === "true") return { ok: true, value: true };
  if (lower === "false") return { ok: true, value: false };
  return {
    ok: false,
    error: `Invalid '--${flagName}' value '${raw}': expected 'true' or 'false'.`,
  };
}

function parseClearableNumberFlag(
  raw: string | boolean | undefined,
  flagName: string,
  min: number,
  max: number,
): { ok: true; value: number | null | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ok: false,
      error: `Flag '--${flagName}' requires a numeric value (${min}..${max}) or 'none'.`,
    };
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "clear" || lower === "unset" || lower === "null") {
    return { ok: true, value: null };
  }
  if (!STRICT_NON_NEG_DECIMAL_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value '${trimmed}': expected a finite number in ${min}..${max} or 'none'.`,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value '${trimmed}': must be between ${min} and ${max}.`,
    };
  }
  return { ok: true, value: parsed };
}

function parseProviderFloorFlag(
  raw: string | boolean | undefined,
):
  | { ok: true; value: Partial<Record<ProviderKind, number | null>> | undefined }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ok: false,
      error: "Flag '--provider-floor' requires '<provider>:<0..95|none>' (comma-separated).",
    };
  }
  const out: Partial<Record<ProviderKind, number | null>> = {};
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    const sepIdx = eqIdx >= 0 ? eqIdx : trimmed.indexOf(":");
    if (sepIdx <= 0 || sepIdx >= trimmed.length - 1) {
      return {
        ok: false,
        error: `Invalid '--provider-floor' entry '${trimmed}'. Expected '<provider>:<0..95|none>'.`,
      };
    }
    const prov = trimmed.slice(0, sepIdx).trim().toLowerCase();
    const valRaw = trimmed.slice(sepIdx + 1).trim();
    if (!VALID_PROVIDERS.has(prov as ProviderKind)) {
      return {
        ok: false,
        error: `Invalid provider '${prov}' in '--provider-floor'. Allowed: ${[...VALID_PROVIDERS].join(", ")}.`,
      };
    }
    const numRes = parseClearableNumberFlag(valRaw, "provider-floor", 0, MAX_RESERVE_FLOOR_PCT);
    if (!numRes.ok) return numRes;
    Object.defineProperty(out, prov, {
      value: numRes.value ?? null,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (Object.keys(out).length === 0) {
    return {
      ok: false,
      error: "Flag '--provider-floor' requires at least one '<provider>:<pct>' pair.",
    };
  }
  return { ok: true, value: out };
}

function parsePoolFloorFlag(
  raw: string | boolean | undefined,
): { ok: true; value: Record<string, number | null> | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ok: false,
      error: "Flag '--pool-floor' requires '<key>:<0..95|none>' (comma-separated).",
    };
  }
  const out: Record<string, number | null> = {};
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.lastIndexOf("=");
    const sepIdx = eqIdx >= 0 ? eqIdx : trimmed.lastIndexOf(":");
    if (sepIdx <= 0 || sepIdx >= trimmed.length - 1) {
      return {
        ok: false,
        error: `Invalid '--pool-floor' entry '${trimmed}'. Expected '<accountId|accountId:poolId|provider:poolId>:<0..95|none>'.`,
      };
    }
    const rawKey = trimmed.slice(0, sepIdx).trim();
    const valRaw = trimmed.slice(sepIdx + 1).trim();
    let validKey: string;
    try {
      validKey = validatePoolReserveFloorKey(rawKey, "pool-floor");
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : `Invalid pool key '${rawKey}'.`,
      };
    }
    const numRes = parseClearableNumberFlag(valRaw, "pool-floor", 0, MAX_RESERVE_FLOOR_PCT);
    if (!numRes.ok) return numRes;
    Object.defineProperty(out, validKey, {
      value: numRes.value ?? null,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (Object.keys(out).length === 0) {
    return {
      ok: false,
      error: "Flag '--pool-floor' requires at least one '<key>:<pct>' pair.",
    };
  }
  return { ok: true, value: out };
}

function parseTrafficClassFlag(
  raw: string | boolean | undefined,
): { ok: true; value: TrafficClass } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: "interactive" };
  if (typeof raw !== "string" || !VALID_TRAFFIC_CLASSES.has(raw.trim() as TrafficClass)) {
    return {
      ok: false,
      error: `Invalid '--traffic-class' value '${String(raw)}'. Expected one of: ${[...VALID_TRAFFIC_CLASSES].join(", ")}.`,
    };
  }
  return { ok: true, value: raw.trim() as TrafficClass };
}

function parsePolicyFlag(
  raw: string | boolean | undefined,
): { ok: true; value: GuardrailBreachPolicy | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (
    typeof raw !== "string" ||
    !VALID_GUARDRAIL_POLICIES.has(raw.trim() as GuardrailBreachPolicy)
  ) {
    return {
      ok: false,
      error: `Invalid '--on-exceeded' value '${String(raw)}'. Expected one of: ${[...VALID_GUARDRAIL_POLICIES].join(", ")}.`,
    };
  }
  return { ok: true, value: raw.trim() as GuardrailBreachPolicy };
}

function formatUsd(val: number | null | undefined): string {
  if (typeof val !== "number" || !Number.isFinite(val)) return "unset";
  return `$${val.toFixed(2)}`;
}

function formatGuardrailsText(result: GuardrailsCommandResult): string {
  const { config, currentSpend, evaluation } = result;
  const lines: string[] = [];
  lines.push(
    `Guardrails: ${config.enabled ? "ENABLED" : "DISABLED"} | Policy: ${config.onBudgetExceeded} | Traffic: ${evaluation.trafficClass} | Action: ${evaluation.action}`,
  );
  lines.push(
    `Spend (UTC): daily ${formatUsd(currentSpend.dailyUsd)} (soft ${formatUsd(config.softDailyUsd)}, hard ${formatUsd(config.hardDailyUsd)}) | monthly ${formatUsd(currentSpend.monthlyUsd)} (soft ${formatUsd(config.softMonthlyUsd)}, hard ${formatUsd(config.hardMonthlyUsd)})`,
  );
  const floorParts: string[] = [];
  if (typeof config.defaultReserveFloorPct === "number") {
    floorParts.push(`default=${config.defaultReserveFloorPct}%`);
  }
  if (config.providerReserveFloors) {
    for (const [k, v] of Object.entries(config.providerReserveFloors)) {
      if (typeof v === "number") floorParts.push(`${k}=${v}%`);
    }
  }
  if (config.poolReserveFloors) {
    for (const [k, v] of Object.entries(config.poolReserveFloors)) {
      if (typeof v === "number") floorParts.push(`${k}=${v}%`);
    }
  }
  lines.push(`Reserve Floors: ${floorParts.length > 0 ? floorParts.join(", ") : "none"}`);

  if (evaluation.breaches.length > 0) {
    lines.push("Breaches:");
    for (const b of evaluation.breaches) {
      lines.push(`  - [${b.severity.toUpperCase()}] ${b.message}`);
    }
  }
  if (evaluation.protectedPools.length > 0) {
    lines.push("Protected Pools:");
    for (const p of evaluation.protectedPools) {
      const suffix = p.poolId ? `:${p.poolId}` : "";
      lines.push(
        `  - ${p.accountId}${suffix} (${p.provider}): ${p.remainingPercent}% remaining <= ${p.reserveFloorPct}% (${p.source} floor)`,
      );
    }
  }
  if (evaluation.recommendedActions.length > 0) {
    lines.push("Recommended Actions:");
    for (const rec of evaluation.recommendedActions) {
      lines.push(`  - ${rec}`);
    }
  }
  return lines.join("\n");
}

/**
 * CLI command:
 * `headrace guardrails [show|set|reset|check] ...`
 */
export async function runGuardrailsCommand(options: GuardrailsCommandOptions): Promise<number> {
  const { positionals, flags, store, io, helpers, deps } = options;
  const asJson = flags.json === true;
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();

  if (flags.help === true) {
    io.stdout(GUARDRAILS_USAGE);
    return 0;
  }

  const subcommand = positionals[0] ? positionals[0].trim().toLowerCase() : "show";
  if (
    subcommand !== "show" &&
    subcommand !== "set" &&
    subcommand !== "reset" &&
    subcommand !== "check"
  ) {
    io.stderr(`Unknown guardrails subcommand '${positionals[0]}'.\n${GUARDRAILS_USAGE}`);
    return 1;
  }

  if (positionals.length > 1) {
    io.stderr(
      `Unexpected positional arguments for 'guardrails ${subcommand}'.\n${GUARDRAILS_USAGE}`,
    );
    return 1;
  }

  const trafficRes = parseTrafficClassFlag(flags["traffic-class"]);
  if (!trafficRes.ok) {
    io.stderr(trafficRes.error);
    return 1;
  }
  const trafficClass = trafficRes.value;

  let setUpdate: GuardrailsUpdateInput | undefined;

  if (subcommand === "set") {
    const enableRes = parseOptionalBooleanFlag(flags.enable, "enable");
    if (!enableRes.ok) {
      io.stderr(enableRes.error);
      return 1;
    }
    const disableRes = parseOptionalBooleanFlag(flags.disable, "disable");
    if (!disableRes.ok) {
      io.stderr(disableRes.error);
      return 1;
    }
    if (enableRes.value !== undefined && disableRes.value !== undefined) {
      io.stderr("Flags '--enable' and '--disable' cannot be used together.");
      return 1;
    }

    let mode: "merge" | "replace" = "merge";
    if (flags.mode !== undefined) {
      if (flags.mode !== "merge" && flags.mode !== "replace") {
        io.stderr(`Invalid '--mode' value '${String(flags.mode)}'. Expected 'merge' or 'replace'.`);
        return 1;
      }
      mode = flags.mode;
    }

    const reserveRes = parseClearableNumberFlag(
      flags["reserve-floor"],
      "reserve-floor",
      0,
      MAX_RESERVE_FLOOR_PCT,
    );
    if (!reserveRes.ok) {
      io.stderr(reserveRes.error);
      return 1;
    }

    const provFloorRes = parseProviderFloorFlag(flags["provider-floor"]);
    if (!provFloorRes.ok) {
      io.stderr(provFloorRes.error);
      return 1;
    }

    const poolFloorRes = parsePoolFloorFlag(flags["pool-floor"]);
    if (!poolFloorRes.ok) {
      io.stderr(poolFloorRes.error);
      return 1;
    }

    const softDailyRes = parseClearableNumberFlag(
      flags["soft-daily"],
      "soft-daily",
      0,
      MAX_DAILY_BUDGET_USD,
    );
    if (!softDailyRes.ok) {
      io.stderr(softDailyRes.error);
      return 1;
    }

    const hardDailyRes = parseClearableNumberFlag(
      flags["hard-daily"],
      "hard-daily",
      0,
      MAX_DAILY_BUDGET_USD,
    );
    if (!hardDailyRes.ok) {
      io.stderr(hardDailyRes.error);
      return 1;
    }

    const softMonthlyRes = parseClearableNumberFlag(
      flags["soft-monthly"],
      "soft-monthly",
      0,
      MAX_MONTHLY_BUDGET_USD,
    );
    if (!softMonthlyRes.ok) {
      io.stderr(softMonthlyRes.error);
      return 1;
    }

    const hardMonthlyRes = parseClearableNumberFlag(
      flags["hard-monthly"],
      "hard-monthly",
      0,
      MAX_MONTHLY_BUDGET_USD,
    );
    if (!hardMonthlyRes.ok) {
      io.stderr(hardMonthlyRes.error);
      return 1;
    }

    const policyRes = parsePolicyFlag(flags["on-exceeded"]);
    if (!policyRes.ok) {
      io.stderr(policyRes.error);
      return 1;
    }

    const update: GuardrailsUpdateInput = { mode };
    let hasMutationField = false;

    if (enableRes.value !== undefined) {
      update.enabled = enableRes.value;
      hasMutationField = true;
    } else if (disableRes.value !== undefined) {
      update.enabled = !disableRes.value;
      hasMutationField = true;
    }
    if (reserveRes.value !== undefined) {
      update.defaultReserveFloorPct = reserveRes.value;
      hasMutationField = true;
    }
    if (provFloorRes.value !== undefined) {
      update.providerReserveFloors = provFloorRes.value;
      hasMutationField = true;
    }
    if (poolFloorRes.value !== undefined) {
      update.poolReserveFloors = poolFloorRes.value;
      hasMutationField = true;
    }
    if (softDailyRes.value !== undefined) {
      update.softDailyUsd = softDailyRes.value;
      hasMutationField = true;
    }
    if (hardDailyRes.value !== undefined) {
      update.hardDailyUsd = hardDailyRes.value;
      hasMutationField = true;
    }
    if (softMonthlyRes.value !== undefined) {
      update.softMonthlyUsd = softMonthlyRes.value;
      hasMutationField = true;
    }
    if (hardMonthlyRes.value !== undefined) {
      update.hardMonthlyUsd = hardMonthlyRes.value;
      hasMutationField = true;
    }
    if (policyRes.value !== undefined) {
      update.onBudgetExceeded = policyRes.value;
      hasMutationField = true;
    }

    if (!hasMutationField) {
      io.stderr(
        `'headrace guardrails set' requires at least one configuration flag.\n${GUARDRAILS_USAGE}`,
      );
      return 1;
    }
    setUpdate = update;
  }

  // Gateway HTTP bridge mode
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

    let requestUrl = `${target.url}/api/guardrails`;
    let method: "GET" | "PUT" | "POST" = "GET";
    let bodyObj: unknown;
    const trafficQuery =
      flags["traffic-class"] !== undefined
        ? `?trafficClass=${encodeURIComponent(trafficClass)}`
        : "";

    if (subcommand === "show") {
      requestUrl = `${target.url}/api/guardrails?trafficClass=${encodeURIComponent(trafficClass)}`;
      method = "GET";
    } else if (subcommand === "set" && setUpdate) {
      requestUrl = `${target.url}/api/guardrails${trafficQuery}`;
      method = "PUT";
      bodyObj = setUpdate;
      headers["content-type"] = "application/json";
    } else if (subcommand === "reset") {
      requestUrl = `${target.url}/api/guardrails${trafficQuery}`;
      method = "PUT";
      bodyObj = { mode: "reset" };
      headers["content-type"] = "application/json";
    } else if (subcommand === "check") {
      requestUrl = `${target.url}/api/guardrails/evaluate`;
      method = "POST";
      bodyObj = { trafficClass };
      headers["content-type"] = "application/json";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GATEWAY_REQUEST_TIMEOUT_MS);
    timer.unref();

    try {
      const res = await fetchFn(requestUrl, {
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

      const payload = parsed as unknown as GuardrailsCommandResult;
      if (asJson) {
        io.stdout(JSON.stringify(payload, null, 2));
      } else {
        io.stdout(formatGuardrailsText(payload));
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
    let config: GuardrailsConfig;
    if (subcommand === "set" && setUpdate) {
      config = await saveGuardrailsConfig(store, { ...setUpdate, nowMs });
    } else if (subcommand === "reset") {
      config = await resetGuardrailsConfig(store, nowMs);
    } else {
      config = loadGuardrailsConfig(store);
    }

    const accounts = store.loadPool();
    const currentSpend = computeCurrentSpendFromStore(store, nowMs);
    const evaluation = evaluateGuardrails({
      accounts,
      config,
      trafficClass,
      currentSpend,
      nowMs,
    });

    const payload: GuardrailsCommandResult = {
      config,
      currentSpend,
      evaluation,
    };

    if (asJson) {
      io.stdout(JSON.stringify(payload, null, 2));
    } else {
      io.stdout(formatGuardrailsText(payload));
    }
    return 0;
  } catch (err) {
    const rawMsg =
      err instanceof GuardrailsValidationError || err instanceof Error ? err.message : String(err);
    io.stderr(scrubSensitiveTelemetryText(redactPotentialSecrets(rawMsg)));
    return 1;
  }
}
