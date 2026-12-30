import os from "node:os";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  AuthBroker,
  type HeadraceStore,
  MAX_INTERVAL_MINUTES,
  MIN_INTERVAL_MINUTES,
  RecipeValidationError,
  type ScheduleAdmissionResult,
  ScheduleConflictError,
  type ScheduleCreateInput,
  type ScheduleHeadroomSignal,
  ScheduleNotFoundError,
  type ScheduleRunEntry,
  ScheduleValidationError,
  type ScheduledTaskKind,
  type ScheduledTaskRecord,
  VALID_SCHEDULE_KINDS,
  assertSafeRecipeId,
  assertSafeScheduleId,
  computeCurrentSpendFromStore,
  createSchedule,
  deleteSchedule,
  evaluateGuardrails,
  evaluateScheduleAdmission,
  formatScheduleDetail,
  formatSchedulesTable,
  getSchedule,
  listSchedules,
  loadGuardrailsConfig,
  parseDailyUtcSpec,
  projectSafeScheduleRecord,
  redactPotentialSecrets,
  scrubSchedulerText,
  setScheduleEnabled,
} from "@headrace/core";
import { evaluateHostHeadroom, probeHostHeadroom } from "@headrace/sandboxes";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

export interface ScheduleCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs?: number;
  io: CliCommandIo;
  helpers?: Partial<CliCommandHelpers>;
  deps?: CliRuntimeDeps & {
    probeHostHeadroom?: (targetPath?: string, nowMs?: number) => ScheduleHeadroomSignal;
  };
}

const MAX_GATEWAY_JSON_BYTES = 8 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;
const STRICT_INT_REGEX = /^\d+$/;

const VALID_SUBCOMMANDS = new Set(["list", "show", "create", "enable", "disable", "delete", "run"]);

const ALLOWED_FLAGS = new Set([
  "kind",
  "every",
  "daily-utc",
  "recipe",
  "goal",
  "allow-live",
  "description",
  "dry-run",
  "json",
  "gateway",
  "auth-token-file",
  "admin-token-file",
  "plist-dir",
  "home",
  "help",
]);

const CREATE_ONLY_FLAGS = [
  "kind",
  "every",
  "daily-utc",
  "recipe",
  "goal",
  "allow-live",
  "description",
] as const;

const SCHEDULE_USAGE = [
  "Usage:",
  "  headrace schedule [list] [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]",
  "  headrace schedule show <id> [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]",
  `  headrace schedule create <id> --kind <${[...VALID_SCHEDULE_KINDS].join("|")}>`,
  `                           (--every <${MIN_INTERVAL_MINUTES}..${MAX_INTERVAL_MINUTES}> | --daily-utc <HH:MM>)`,
  '                           [--recipe <id>] [--goal "<text>"] [--allow-live] [--description "<text>"]',
  "                           [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
  "  headrace schedule enable <id> [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
  "  headrace schedule disable <id> [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
  "  headrace schedule delete <id> [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
  "  headrace schedule run <id> [--dry-run] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
].join("\n");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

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

function buildRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(GATEWAY_REQUEST_TIMEOUT_MS);
  if (callerSignal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, callerSignal]);
  }
  return timeoutSignal;
}

function parseBoolFlag(
  raw: string | boolean | undefined,
  flagName: string,
): { ok: true; value: boolean } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: false };
  if (typeof raw === "boolean") return { ok: true, value: raw };
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1") return { ok: true, value: true };
  if (lower === "false" || lower === "0") return { ok: true, value: false };
  return {
    ok: false,
    error: `Invalid '--${flagName}' value '${raw}': expected boolean.`,
  };
}

function parseStrictEveryFlag(
  raw: string | boolean | undefined,
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof raw !== "string" || !STRICT_INT_REGEX.test(raw.trim())) {
    return {
      ok: false,
      error: `Invalid '--every' value '${String(raw)}': expected an integer between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES}.`,
    };
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < MIN_INTERVAL_MINUTES || parsed > MAX_INTERVAL_MINUTES) {
    return {
      ok: false,
      error: `Invalid '--every' value '${raw.trim()}': must be between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES} minutes.`,
    };
  }
  return { ok: true, value: parsed };
}

function formatRunOutcomeText(
  scheduleId: string,
  outcome: {
    dryRun: boolean;
    admission?: ScheduleAdmissionResult;
    run?: Partial<ScheduleRunEntry>;
  },
  homeDir: string,
): string {
  const modeLabel = outcome.dryRun ? "Dry-run" : "Run";
  const status =
    typeof outcome.run?.status === "string"
      ? outcome.run.status
      : outcome.admission?.admitted === false
        ? (outcome.admission.status ?? "skipped")
        : "ok";
  const summary =
    typeof outcome.run?.summary === "string" && outcome.run.summary.trim()
      ? scrubSchedulerText(outcome.run.summary, homeDir)
      : `Schedule '${scheduleId}' ${modeLabel.toLowerCase()} finished (${status}).`;
  const lines = [
    `${modeLabel} schedule '${scheduleId}': ${status}`,
    `  Admitted: ${outcome.admission?.admitted === false ? "no" : "yes"}`,
    `  Summary:  ${summary}`,
  ];
  const skipReason = outcome.run?.skipReason ?? outcome.admission?.reason;
  if (typeof skipReason === "string" && skipReason.trim()) {
    lines.push(`  Reason:   ${scrubSchedulerText(skipReason, homeDir)}`);
  }
  if (typeof outcome.run?.error === "string" && outcome.run.error.trim()) {
    lines.push(`  Error:    ${scrubSchedulerText(outcome.run.error, homeDir)}`);
  }
  return lines.join("\n");
}

function sanitizeRunOutcomePayload(
  raw: Record<string, unknown>,
  fallbackId: string,
  fallbackDryRun: boolean,
  homeDir: string,
): {
  schedule?: ScheduledTaskRecord;
  admission?: ScheduleAdmissionResult;
  run?: ScheduleRunEntry;
  dryRun: boolean;
} {
  let safeSchedule: ScheduledTaskRecord | undefined;
  if (isPlainObject(raw.schedule) && typeof raw.schedule.id === "string") {
    try {
      safeSchedule = projectSafeScheduleRecord(
        raw.schedule as unknown as ScheduledTaskRecord,
        homeDir,
      );
    } catch {
      safeSchedule = undefined;
    }
  }

  let safeAdmission: ScheduleAdmissionResult | undefined;
  if (isPlainObject(raw.admission) && typeof raw.admission.admitted === "boolean") {
    const status =
      raw.admission.status === "skipped_headroom" || raw.admission.status === "skipped_guardrail"
        ? raw.admission.status
        : undefined;
    const reason =
      typeof raw.admission.reason === "string"
        ? scrubSchedulerText(raw.admission.reason, homeDir)
        : undefined;
    safeAdmission = {
      admitted: raw.admission.admitted,
      ...(status ? { status } : {}),
      ...(reason ? { reason } : {}),
    };
  }

  let safeRun: ScheduleRunEntry | undefined;
  if (isPlainObject(raw.run) && typeof raw.run.status === "string") {
    const status =
      raw.run.status === "ok" ||
      raw.run.status === "skipped_headroom" ||
      raw.run.status === "skipped_guardrail" ||
      raw.run.status === "error"
        ? raw.run.status
        : "error";
    const runAt =
      typeof raw.run.runAt === "string" && Number.isFinite(Date.parse(raw.run.runAt))
        ? new Date(Date.parse(raw.run.runAt)).toISOString()
        : new Date().toISOString();
    const durationMs =
      typeof raw.run.durationMs === "number" &&
      Number.isFinite(raw.run.durationMs) &&
      raw.run.durationMs >= 0
        ? Math.floor(raw.run.durationMs)
        : 0;
    const summary =
      typeof raw.run.summary === "string"
        ? scrubSchedulerText(raw.run.summary, homeDir)
        : `Schedule '${fallbackId}' ${status}`;
    const skipReason =
      typeof raw.run.skipReason === "string"
        ? scrubSchedulerText(raw.run.skipReason, homeDir)
        : undefined;
    const error =
      typeof raw.run.error === "string" ? scrubSchedulerText(raw.run.error, homeDir) : undefined;
    safeRun = {
      runAt,
      status,
      durationMs,
      summary,
      ...(skipReason ? { skipReason } : {}),
      ...(error ? { error } : {}),
    };
  }

  return {
    ...(safeSchedule ? { schedule: safeSchedule } : {}),
    ...(safeAdmission ? { admission: safeAdmission } : {}),
    ...(safeRun ? { run: safeRun } : {}),
    dryRun: typeof raw.dryRun === "boolean" ? raw.dryRun : fallbackDryRun,
  };
}

/**
 * CLI command:
 * `headrace schedule [list|show <id>|create <id>|enable <id>|disable <id>|delete <id>|run <id>]
 *                    [--kind ...] [--every <15..10080> | --daily-utc <HH:MM>]
 *                    [--recipe <id>] [--goal <text>] [--allow-live] [--description <text>]
 *                    [--dry-run] [--json] [--gateway <url>] [--auth-token-file <path>]
 *                    [--admin-token-file <path>] [--home <dir>] [--help]`
 */
export async function runScheduleCommand(opts: ScheduleCommandOptions): Promise<number> {
  const { positionals, flags, store, io, helpers, deps } = opts;
  const effectiveHome = opts.homeOverride ?? store.homeDir;
  const nowMs = deps?.nowMs ? deps.nowMs() : (opts.nowMs ?? Date.now());
  const asJson = flags.json === true;
  const scrubLocal = (text: string): string =>
    scrubSchedulerText(redactPotentialSecrets(text), effectiveHome);

  if (flags.help === true) {
    io.stdout(SCHEDULE_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_FLAGS.has(key)) {
      const safeFlag = scrubLocal(key) || "unknown";
      io.stderr(`Unknown flag '--${safeFlag}' for 'headrace schedule'.\n${SCHEDULE_USAGE}`);
      return 1;
    }
  }

  const subcommand = positionals[0] ? positionals[0].trim().toLowerCase() : "list";
  if (!VALID_SUBCOMMANDS.has(subcommand)) {
    io.stderr(
      `Unknown schedule subcommand '${scrubLocal(positionals[0] ?? "")}'.\n${SCHEDULE_USAGE}`,
    );
    return 1;
  }

  if (subcommand === "list") {
    if (positionals.length > 1) {
      io.stderr(`Unexpected positional arguments for 'schedule list'.\n${SCHEDULE_USAGE}`);
      return 1;
    }
  } else {
    if (positionals.length < 2) {
      io.stderr(`Missing required <id> argument for 'schedule ${subcommand}'.\n${SCHEDULE_USAGE}`);
      return 1;
    }
    if (positionals.length > 2) {
      io.stderr(`Unexpected positional arguments for 'schedule ${subcommand}'.\n${SCHEDULE_USAGE}`);
      return 1;
    }
  }

  if (subcommand !== "create") {
    for (const createFlag of CREATE_ONLY_FLAGS) {
      if (flags[createFlag] !== undefined) {
        io.stderr(
          `Flag '--${createFlag}' is only valid with 'headrace schedule create'.\n${SCHEDULE_USAGE}`,
        );
        return 1;
      }
    }
  }

  if (subcommand !== "run" && flags["dry-run"] !== undefined) {
    io.stderr(`Flag '--dry-run' is only valid with 'headrace schedule run'.\n${SCHEDULE_USAGE}`);
    return 1;
  }

  let scheduleId: string | undefined;
  if (subcommand !== "list") {
    try {
      scheduleId = assertSafeScheduleId(positionals[1] ?? "", effectiveHome);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid schedule ID."));
      return 1;
    }
  }

  let createInput: ScheduleCreateInput | undefined;
  if (subcommand === "create" && scheduleId) {
    if (
      typeof flags.kind !== "string" ||
      !VALID_SCHEDULE_KINDS.has(flags.kind as ScheduledTaskKind)
    ) {
      io.stderr(
        `Flag '--kind' is required and must be one of: ${[...VALID_SCHEDULE_KINDS].join(", ")}.`,
      );
      return 1;
    }
    const kind = flags.kind as ScheduledTaskKind;

    const hasEvery = flags.every !== undefined;
    const hasDailyUtc = flags["daily-utc"] !== undefined;
    if (hasEvery && hasDailyUtc) {
      io.stderr("Flags '--every' and '--daily-utc' are mutually exclusive; specify only one.");
      return 1;
    }
    if (!hasEvery && !hasDailyUtc) {
      io.stderr(
        "A cadence flag is required: specify either '--every <15..10080>' or '--daily-utc <HH:MM>'.",
      );
      return 1;
    }

    let intervalMinutes: number | undefined;
    let utcHour: number | undefined;
    let utcMinute: number | undefined;

    if (hasEvery) {
      const everyRes = parseStrictEveryFlag(flags.every);
      if (!everyRes.ok) {
        io.stderr(scrubLocal(everyRes.error));
        return 1;
      }
      intervalMinutes = everyRes.value;
    } else {
      if (typeof flags["daily-utc"] !== "string") {
        io.stderr("Flag '--daily-utc' requires a strict HH:MM value (00:00..23:59).");
        return 1;
      }
      try {
        const parsedUtc = parseDailyUtcSpec(flags["daily-utc"]);
        utcHour = parsedUtc.utcHour;
        utcMinute = parsedUtc.utcMinute;
      } catch (err) {
        io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid '--daily-utc' value."));
        return 1;
      }
    }

    const allowLiveRes = parseBoolFlag(flags["allow-live"], "allow-live");
    if (!allowLiveRes.ok) {
      io.stderr(scrubLocal(allowLiveRes.error));
      return 1;
    }

    const isRecipeKind = kind === "recipe_dry_run" || kind === "recipe_live";
    let recipeId: string | undefined;
    let goal: string | undefined;

    if (flags.recipe !== undefined) {
      if (!isRecipeKind) {
        io.stderr(`Flag '--recipe' is not allowed for schedule kind '${kind}'.`);
        return 1;
      }
      if (typeof flags.recipe !== "string") {
        io.stderr("Flag '--recipe' requires a valid recipe ID.");
        return 1;
      }
      try {
        recipeId = assertSafeRecipeId(flags.recipe);
      } catch (err) {
        io.stderr(
          scrubLocal(
            err instanceof RecipeValidationError || err instanceof Error
              ? err.message
              : "Invalid '--recipe' value.",
          ),
        );
        return 1;
      }
    } else if (isRecipeKind) {
      io.stderr(`Schedule kind '${kind}' requires '--recipe <id>'.`);
      return 1;
    }

    if (flags.goal !== undefined) {
      if (!isRecipeKind) {
        io.stderr(`Flag '--goal' is not allowed for schedule kind '${kind}'.`);
        return 1;
      }
      if (typeof flags.goal !== "string") {
        io.stderr("Flag '--goal' requires a text value.");
        return 1;
      }
      goal = flags.goal;
    }

    if (kind === "recipe_live" && !allowLiveRes.value) {
      io.stderr("Schedule kind 'recipe_live' requires explicit '--allow-live'.");
      return 1;
    }
    if (kind !== "recipe_live" && allowLiveRes.value) {
      io.stderr("Flag '--allow-live' is only permitted with '--kind recipe_live'.");
      return 1;
    }

    let description: string | undefined;
    if (flags.description !== undefined) {
      if (typeof flags.description !== "string") {
        io.stderr("Flag '--description' requires a text value.");
        return 1;
      }
      description = flags.description;
    }

    createInput = {
      id: scheduleId,
      kind,
      enabled: false,
      ...(description !== undefined ? { description } : {}),
      ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
      ...(utcHour !== undefined ? { utcHour, utcMinute: utcMinute ?? 0 } : {}),
      ...(recipeId !== undefined ? { recipeId } : {}),
      ...(goal !== undefined ? { goal } : {}),
      ...(kind === "recipe_live" ? { allowLiveExecution: true } : {}),
    };
  }

  let dryRun = false;
  if (subcommand === "run") {
    const dryRunRes = parseBoolFlag(flags["dry-run"], "dry-run");
    if (!dryRunRes.ok) {
      io.stderr(scrubLocal(dryRunRes.error));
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

    const rawGatewayUrl = flags.gateway.trim();
    let parsedGatewayUrl: URL;
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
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

    // Fail closed BEFORE resolving target so token files are never read from disk for non-loopback URLs.
    if (!isLoopbackUrl(parsedGatewayUrl) && (authTokenFile || adminTokenFile)) {
      io.stderr("Refusing to attach gateway auth/admin tokens for a non-loopback '--gateway' URL.");
      return 1;
    }

    const plistDir =
      typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
        ? flags["plist-dir"].trim()
        : undefined;

    const needsAdmin = subcommand !== "list" && subcommand !== "show";

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        adminTokenFile,
        allowAdmin: needsAdmin,
        headraceHome: store.homeDir,
        plistDir,
        env: deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv,
        readTokenFile: helpers?.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    // Defense in depth: never transmit auth or admin tokens to non-loopback gateway URLs.
    if (!target.isLoopback && (authTokenFile || adminTokenFile)) {
      io.stderr("Refusing to attach gateway auth/admin tokens for a non-loopback '--gateway' URL.");
      return 1;
    }

    const scrub = (text: string): string => {
      let out = text;
      if (target.authToken) out = out.split(target.authToken).join("[REDACTED]");
      if (target.adminToken) out = out.split(target.adminToken).join("[REDACTED]");
      return scrubSchedulerText(redactPotentialSecrets(out), effectiveHome);
    };

    const headers: Record<string, string> = {};
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }
    if (target.isLoopback && needsAdmin && target.adminToken) {
      headers["x-headrace-admin-token"] = target.adminToken;
    }

    let requestUrl = `${target.url}/api/schedules`;
    let method: "GET" | "POST" | "PUT" | "DELETE" = "GET";
    let bodyObj: unknown;

    if (subcommand === "list") {
      requestUrl = `${target.url}/api/schedules`;
      method = "GET";
    } else if (subcommand === "show" && scheduleId) {
      requestUrl = `${target.url}/api/schedules/${encodeURIComponent(scheduleId)}`;
      method = "GET";
    } else if (subcommand === "create" && createInput) {
      requestUrl = `${target.url}/api/schedules`;
      method = "POST";
      bodyObj = createInput;
      headers["content-type"] = "application/json";
    } else if (subcommand === "enable" && scheduleId) {
      requestUrl = `${target.url}/api/schedules/${encodeURIComponent(scheduleId)}`;
      method = "PUT";
      bodyObj = { enabled: true };
      headers["content-type"] = "application/json";
    } else if (subcommand === "disable" && scheduleId) {
      requestUrl = `${target.url}/api/schedules/${encodeURIComponent(scheduleId)}`;
      method = "PUT";
      bodyObj = { enabled: false };
      headers["content-type"] = "application/json";
    } else if (subcommand === "delete" && scheduleId) {
      requestUrl = `${target.url}/api/schedules/${encodeURIComponent(scheduleId)}`;
      method = "DELETE";
    } else if (subcommand === "run" && scheduleId) {
      requestUrl = `${target.url}/api/schedules/${encodeURIComponent(scheduleId)}/run`;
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
        if (parsed && typeof parsed.error === "string") {
          io.stderr(scrub(parsed.error));
        } else if (parseFailed && text.trim()) {
          io.stderr(scrub(text).slice(0, 200));
        } else {
          io.stderr(`Gateway returned HTTP ${res.status}.`);
        }
        return 1;
      }

      if (!parsed) {
        io.stderr(
          "Gateway returned an invalid or empty schedule response (expected a JSON object).",
        );
        return 1;
      }

      if (subcommand === "list") {
        if (!Array.isArray(parsed.schedules)) {
          io.stderr("Gateway schedule list response is missing required 'schedules' array.");
          return 1;
        }
        const safeSchedules: ScheduledTaskRecord[] = [];
        for (const item of parsed.schedules) {
          if (isPlainObject(item) && typeof item.id === "string") {
            try {
              safeSchedules.push(
                projectSafeScheduleRecord(item as unknown as ScheduledTaskRecord, effectiveHome),
              );
            } catch {
              // Skip malformed schedule entries from upstream cleanly.
            }
          }
        }
        const safeListPayload = {
          schedules: safeSchedules,
          totalCount: safeSchedules.length,
          enabledCount: safeSchedules.filter((s) => s.enabled).length,
          ...(typeof parsed.tickMs === "number" && Number.isFinite(parsed.tickMs)
            ? { tickMs: parsed.tickMs }
            : {}),
        };
        if (asJson) {
          io.stdout(JSON.stringify(safeListPayload, null, 2));
        } else {
          io.stdout(formatSchedulesTable(safeSchedules, effectiveHome));
        }
        return 0;
      }

      if (subcommand === "delete") {
        const deletedId =
          typeof parsed.id === "string" ? scrub(parsed.id) : (scheduleId ?? "unknown");
        const safeDeletePayload = { deleted: parsed.deleted === true, id: deletedId };
        if (asJson) {
          io.stdout(JSON.stringify(safeDeletePayload, null, 2));
        } else {
          io.stdout(`Deleted schedule '${deletedId}'.`);
        }
        return 0;
      }

      if (subcommand === "run") {
        if (!isPlainObject(parsed.run) && !isPlainObject(parsed.admission)) {
          io.stderr(
            "Gateway schedule run response is missing required 'run' or 'admission' object.",
          );
          return 1;
        }
        const safeRunPayload = sanitizeRunOutcomePayload(
          parsed,
          scheduleId ?? "unknown",
          dryRun,
          effectiveHome,
        );
        if (asJson) {
          io.stdout(JSON.stringify(safeRunPayload, null, 2));
        } else {
          io.stdout(formatRunOutcomeText(scheduleId ?? "unknown", safeRunPayload, effectiveHome));
        }
        return 0;
      }

      // show / create / enable / disable
      if (!isPlainObject(parsed.schedule) || typeof parsed.schedule.id !== "string") {
        io.stderr("Gateway schedule response is missing required 'schedule' object.");
        return 1;
      }
      const safeSchedule = projectSafeScheduleRecord(
        parsed.schedule as unknown as ScheduledTaskRecord,
        effectiveHome,
      );
      const safeDetailPayload = {
        schedule: safeSchedule,
        ...(typeof parsed.running === "boolean" ? { running: parsed.running } : {}),
      };
      if (asJson) {
        io.stdout(JSON.stringify(safeDetailPayload, null, 2));
      } else {
        io.stdout(formatScheduleDetail(safeSchedule, effectiveHome));
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Offline local store mode
  try {
    if (subcommand === "list") {
      const schedules = listSchedules(store, effectiveHome);
      const payload = {
        schedules,
        totalCount: schedules.length,
        enabledCount: schedules.filter((s) => s.enabled).length,
      };
      if (asJson) {
        io.stdout(JSON.stringify(payload, null, 2));
      } else {
        io.stdout(formatSchedulesTable(schedules, effectiveHome));
      }
      return 0;
    }

    if (subcommand === "show" && scheduleId) {
      const schedule = getSchedule(store, scheduleId, effectiveHome);
      if (!schedule) {
        io.stderr(`Schedule '${scheduleId}' not found.`);
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify({ schedule }, null, 2));
      } else {
        io.stdout(formatScheduleDetail(schedule, effectiveHome));
      }
      return 0;
    }

    if (subcommand === "create" && createInput) {
      const schedule = await createSchedule(store, createInput, {
        nowMs,
        homeDir: effectiveHome,
      });
      if (asJson) {
        io.stdout(JSON.stringify({ schedule }, null, 2));
      } else {
        io.stdout(formatScheduleDetail(schedule, effectiveHome));
      }
      return 0;
    }

    if ((subcommand === "enable" || subcommand === "disable") && scheduleId) {
      const schedule = await setScheduleEnabled(store, scheduleId, subcommand === "enable", {
        nowMs,
        homeDir: effectiveHome,
      });
      if (asJson) {
        io.stdout(JSON.stringify({ schedule }, null, 2));
      } else {
        io.stdout(formatScheduleDetail(schedule, effectiveHome));
      }
      return 0;
    }

    if (subcommand === "delete" && scheduleId) {
      const result = await deleteSchedule(store, scheduleId, { nowMs, homeDir: effectiveHome });
      if (!result.deleted) {
        io.stderr(`Schedule '${scheduleId}' not found.`);
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify(result, null, 2));
      } else {
        io.stdout(`Deleted schedule '${scheduleId}'.`);
      }
      return 0;
    }

    if (subcommand === "run" && scheduleId) {
      if (!dryRun) {
        io.stderr(
          "Live schedule execution requires a running gateway ('--gateway <url>'); pass '--dry-run' to evaluate local admission offline.",
        );
        return 1;
      }

      const schedule = getSchedule(store, scheduleId, effectiveHome);
      if (!schedule) {
        io.stderr(`Schedule '${scheduleId}' not found.`);
        return 1;
      }

      let headroom: ScheduleHeadroomSignal;
      try {
        if (deps?.probeHostHeadroom) {
          headroom = deps.probeHostHeadroom(os.tmpdir(), nowMs);
        } else {
          const snap = probeHostHeadroom(os.tmpdir(), nowMs);
          const { diskPath: _omitted, ...safeSnap } = snap;
          headroom = evaluateHostHeadroom(safeSnap);
        }
      } catch {
        headroom = { admitted: false, reasons: ["Local host headroom probe failed."] };
      }

      const guardrailsConfig = loadGuardrailsConfig(store);
      const accounts = store.loadPool();
      if (accounts.length > 0) {
        const authBroker = new AuthBroker({ lockDir: store.locksDir });
        try {
          authBroker.loadFromStore(store, accounts, undefined, nowMs);
        } catch {
          // Ignore missing or corrupt auth-state.json in offline CLI dry-run path.
        }
        try {
          authBroker.reconcileClock(accounts, nowMs);
        } catch {
          // Preserve loaded accounts snapshot if clock reconciliation fails.
        }
      }
      const currentSpend = computeCurrentSpendFromStore(store, nowMs);
      const guardrails = evaluateGuardrails({
        accounts,
        config: guardrailsConfig,
        trafficClass: schedule.kind === "recipe_live" ? "swarm" : "background",
        currentSpend,
        nowMs,
      });

      const admission = evaluateScheduleAdmission(schedule, headroom, guardrails, effectiveHome);
      const run: ScheduleRunEntry = admission.admitted
        ? {
            runAt: new Date(nowMs).toISOString(),
            status: "ok",
            durationMs: 0,
            summary: scrubSchedulerText(
              `Dry-run admitted: would execute '${schedule.kind}'${schedule.recipeId ? ` (recipe '${schedule.recipeId}')` : ""}.`,
              effectiveHome,
            ),
          }
        : {
            runAt: new Date(nowMs).toISOString(),
            status: admission.status ?? "skipped_headroom",
            durationMs: 0,
            summary: scrubSchedulerText(
              `Dry-run skipped (${admission.status ?? "skipped_headroom"}): ${admission.reason ?? "admission denied"}`,
              effectiveHome,
            ),
            ...(admission.reason
              ? { skipReason: scrubSchedulerText(admission.reason, effectiveHome) }
              : {}),
          };

      const payload = {
        schedule,
        admission,
        run,
        dryRun: true,
      };
      if (asJson) {
        io.stdout(JSON.stringify(payload, null, 2));
      } else {
        io.stdout(formatRunOutcomeText(scheduleId, payload, effectiveHome));
      }
      return 0;
    }

    io.stderr(`Unhandled schedule subcommand '${subcommand}'.\n${SCHEDULE_USAGE}`);
    return 1;
  } catch (err) {
    const rawMsg =
      err instanceof ScheduleValidationError ||
      err instanceof ScheduleConflictError ||
      err instanceof ScheduleNotFoundError ||
      err instanceof Error
        ? err.message
        : String(err);
    io.stderr(scrubSchedulerText(redactPotentialSecrets(rawMsg), effectiveHome));
    return 1;
  }
}
