import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type HeadraceStore,
  MAX_COOLDOWN_MINUTES,
  MIN_COOLDOWN_MINUTES,
  NOTIFICATION_EVENT_KINDS,
  type NotificationChannel,
  type NotificationDeliveryReceipt,
  type NotificationEventKind,
  type NotificationRule,
  type NotificationSeverity,
  type NotificationWebhookFormat,
  NotificationsConflictError,
  NotificationsNotFoundError,
  NotificationsValidationError,
  type SafeNotificationRule,
  type SafeNotificationsConfig,
  VALID_NOTIFICATION_CHANNELS,
  VALID_NOTIFICATION_EVENT_KINDS,
  VALID_NOTIFICATION_SEVERITIES,
  VALID_WEBHOOK_FORMATS,
  assertSafeNotificationRuleId,
  computeNotificationsSummary,
  formatNotificationHistoryTable,
  formatNotificationRulesTable,
  formatNotificationsStatusText,
  loadNotificationsConfig,
  loadNotificationsState,
  maskWebhookUrlForDisplay,
  projectSafeNotificationReceipt,
  projectSafeNotificationRule,
  projectSafeNotificationsConfig,
  redactPotentialSecrets,
  redactWebhookUrlInText,
  removeNotificationRule,
  renderClosedNotificationPayload,
  scrubNotificationText,
  setNotificationsEnabled,
  upsertNotificationRule,
  validateAllowedWebhookHost,
  validateNotificationWebhookUrl,
} from "@headrace/core";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliRuntimeDeps } from "./v09Commands.js";

export interface NotifyCommandIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  signal?: AbortSignal;
}

export interface NotifyCommandHelpers {
  resolveHomeDir?: (homeOverride?: string) => string;
  readGatewayTokenFile?: (filePath: string) => string;
  [key: string]: unknown;
}

export interface RunNotifyCommandParams {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs: number;
  io: NotifyCommandIo;
  helpers?: NotifyCommandHelpers;
  deps?: CliRuntimeDeps;
}

const MAX_GATEWAY_JSON_BYTES = 8 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;
const STRICT_INT_REGEX = /^\d+$/;

const VALID_SUBCOMMANDS = new Set([
  "status",
  "rules",
  "add",
  "remove",
  "enable",
  "disable",
  "test",
  "history",
]);

const BOOLEAN_FLAG_NAMES = new Set(["dry-run", "json", "help"]);

const VALUE_FLAG_NAMES = new Set([
  "id",
  "channel",
  "events",
  "min-severity",
  "cooldown",
  "webhook-url",
  "allow-host",
  "format",
  "label",
  "gateway",
  "auth-token-file",
  "admin-token-file",
  "plist-dir",
  "home",
]);

const ALLOWED_FLAGS = new Set([...BOOLEAN_FLAG_NAMES, ...VALUE_FLAG_NAMES]);

const ADD_ONLY_FLAGS = [
  "events",
  "min-severity",
  "cooldown",
  "webhook-url",
  "allow-host",
  "format",
  "label",
] as const;

const ID_ALLOWED_SUBCOMMANDS = new Set(["add", "remove", "enable", "disable", "test"]);

const NOTIFY_USAGE = [
  "Usage:",
  "  headrace notify [status] [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]",
  "  headrace notify rules [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]",
  "  headrace notify history [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]",
  "  headrace notify add --id <id> --channel <macos|webhook> --events <csv>",
  "                      [--min-severity <info|warning|critical>] [--cooldown <1..1440>]",
  "                      [--webhook-url <url>] [--allow-host <host>] [--format <headrace_v1|slack_text|discord_content>]",
  "                      [--label <text>] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
  "  headrace notify remove --id <id> [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
  "  headrace notify enable [--id <id>] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
  "  headrace notify disable [--id <id>] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
  "  headrace notify test [--id <id>] [--channel <macos|webhook>] [--dry-run]",
  "                       [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]",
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

function parseStrictCooldownFlag(
  raw: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!STRICT_INT_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid '--cooldown' value: expected an integer between ${MIN_COOLDOWN_MINUTES} and ${MAX_COOLDOWN_MINUTES}.`,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < MIN_COOLDOWN_MINUTES || parsed > MAX_COOLDOWN_MINUTES) {
    return {
      ok: false,
      error: `Invalid '--cooldown' value: must be between ${MIN_COOLDOWN_MINUTES} and ${MAX_COOLDOWN_MINUTES} minutes.`,
    };
  }
  return { ok: true, value: parsed };
}

function parseEventsCsv(
  raw: string,
): { ok: true; events: NotificationEventKind[] } | { ok: false; error: string } {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    return {
      ok: false,
      error: `Flag '--events' requires at least one event kind. Allowed: ${NOTIFICATION_EVENT_KINDS.join(", ")}.`,
    };
  }
  const seen = new Set<NotificationEventKind>();
  const events: NotificationEventKind[] = [];
  for (const part of parts) {
    if (!VALID_NOTIFICATION_EVENT_KINDS.has(part as NotificationEventKind)) {
      return {
        ok: false,
        error: `Invalid event kind in '--events'. Allowed: ${NOTIFICATION_EVENT_KINDS.join(", ")}.`,
      };
    }
    const valid = part as NotificationEventKind;
    if (!seen.has(valid)) {
      seen.add(valid);
      events.push(valid);
    }
  }
  return { ok: true, events };
}

function parseAllowHostsCsv(
  raw: string,
): { ok: true; hosts: string[] } | { ok: false; error: string } {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    return { ok: false, error: "Flag '--allow-host' requires at least one public DNS hostname." };
  }
  const hosts: string[] = [];
  for (const part of parts) {
    try {
      const normalized = validateAllowedWebhookHost(part);
      if (!hosts.includes(normalized)) hosts.push(normalized);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid '--allow-host' value.",
      };
    }
  }
  return { ok: true, hosts };
}

function formatTestReceiptsText(
  receipts: readonly NotificationDeliveryReceipt[],
  dryRun: boolean,
  homeDir: string,
): string {
  if (receipts.length === 0) {
    return dryRun
      ? "Dry-run produced no notification receipts."
      : "No notification deliveries run.";
  }
  const lines: string[] = [];
  for (const item of receipts) {
    const safe = projectSafeNotificationReceipt(item, homeDir);
    const target =
      safe.channel === "webhook"
        ? (safe.maskedWebhookUrl ?? "[REDACTED_WEBHOOK_URL]")
        : "macOS desktop";
    lines.push(
      `${dryRun ? "Dry-run" : "Test"} '${safe.ruleId}' (${safe.channel} -> ${target}): ${safe.outcome}${safe.httpStatus ? ` [HTTP ${safe.httpStatus}]` : ""}`,
    );
    if (safe.reason) {
      lines.push(`  Detail: ${safe.reason}`);
    }
  }
  return lines.join("\n");
}

function sanitizeGatewayTestPayload(
  raw: Record<string, unknown>,
  fallbackDryRun: boolean,
  homeDir: string,
): {
  dryRun: boolean;
  deliveredCount: number;
  failedCount: number;
  suppressedCount: number;
  receipt: NotificationDeliveryReceipt | null;
  receipts: NotificationDeliveryReceipt[];
} {
  const receipts: NotificationDeliveryReceipt[] = [];
  if (Array.isArray(raw.receipts)) {
    for (const item of raw.receipts) {
      if (isPlainObject(item)) {
        receipts.push(
          projectSafeNotificationReceipt(item as unknown as NotificationDeliveryReceipt, homeDir),
        );
      }
    }
  } else if (isPlainObject(raw.receipt)) {
    receipts.push(
      projectSafeNotificationReceipt(
        raw.receipt as unknown as NotificationDeliveryReceipt,
        homeDir,
      ),
    );
  }
  const dryRun = typeof raw.dryRun === "boolean" ? raw.dryRun : fallbackDryRun;
  return {
    dryRun,
    deliveredCount: receipts.filter((r) => r.outcome === "sent").length,
    failedCount: receipts.filter((r) => r.outcome === "failed").length,
    suppressedCount: receipts.filter((r) => r.outcome.startsWith("suppressed_")).length,
    receipt: receipts[0] ?? null,
    receipts,
  };
}

/**
 * CLI command:
 * `headrace notify [status|rules|add|remove|enable|disable|test|history]
 *   [--id <id>] [--channel macos|webhook] [--events <csv>] [--min-severity info|warning|critical]
 *   [--cooldown <min>] [--webhook-url <url>] [--allow-host <host>]
 *   [--format headrace_v1|slack_text|discord_content] [--dry-run] [--json]
 *   [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>]
 *   [--plist-dir <dir>] [--home <dir>] [--help]`
 */
export async function runNotifyCommand(params: RunNotifyCommandParams): Promise<number> {
  const { positionals, flags, store, io, helpers, deps } = params;
  const effectiveHome = params.homeOverride ?? store.homeDir;
  const nowMs = deps?.nowMs ? deps.nowMs() : params.nowMs;

  const rawWebhookFlag =
    typeof flags["webhook-url"] === "string" ? flags["webhook-url"].trim() : undefined;

  const scrubLocal = (text: string): string =>
    scrubNotificationText(
      redactPotentialSecrets(redactWebhookUrlInText(text, rawWebhookFlag)),
      effectiveHome,
    );

  // Strict flag validation (reject unknown flags, non-boolean boolean flags, boolean-assigned value flags)
  for (const key of Object.keys(flags)) {
    if (!ALLOWED_FLAGS.has(key)) {
      const safeFlag = /^[a-z0-9-]+$/i.test(key) ? scrubLocal(key) : "supplied";
      io.stderr(
        `Unknown flag '--${safeFlag || "supplied"}' for 'headrace notify'.\n${NOTIFY_USAGE}`,
      );
      return 1;
    }
    const val = flags[key];
    if (BOOLEAN_FLAG_NAMES.has(key)) {
      if (typeof val !== "boolean") {
        io.stderr(`Flag '--${key}' is a boolean flag and does not accept a non-boolean value.`);
        return 1;
      }
    } else if (VALUE_FLAG_NAMES.has(key)) {
      if (typeof val !== "string" || !val.trim()) {
        io.stderr(`Flag '--${key}' requires a non-empty string value.`);
        return 1;
      }
    }
  }

  if (flags.help === true) {
    io.stdout(NOTIFY_USAGE);
    return 0;
  }

  const asJson = flags.json === true;
  const dryRun = flags["dry-run"] === true;

  const subcommand = positionals[0] ? positionals[0].trim().toLowerCase() : "status";
  if (!VALID_SUBCOMMANDS.has(subcommand)) {
    io.stderr(`Unknown notify subcommand '${scrubLocal(positionals[0] ?? "")}'.\n${NOTIFY_USAGE}`);
    return 1;
  }

  // Validate positional counts
  if (subcommand === "status" || subcommand === "rules" || subcommand === "history") {
    if (positionals.length > 1) {
      io.stderr(`Unexpected positional arguments for 'notify ${subcommand}'.\n${NOTIFY_USAGE}`);
      return 1;
    }
  } else if (positionals.length > 2) {
    io.stderr(`Unexpected positional arguments for 'notify ${subcommand}'.\n${NOTIFY_USAGE}`);
    return 1;
  }

  // Validate subcommand-specific flags
  if (subcommand !== "add") {
    for (const addFlag of ADD_ONLY_FLAGS) {
      if (flags[addFlag] !== undefined) {
        io.stderr(`Flag '--${addFlag}' is only valid with 'headrace notify add'.\n${NOTIFY_USAGE}`);
        return 1;
      }
    }
  }

  if (subcommand !== "add" && subcommand !== "test" && flags.channel !== undefined) {
    io.stderr("Flag '--channel' is only valid with 'notify add' or 'notify test'.");
    return 1;
  }

  if (subcommand !== "test" && flags["dry-run"] !== undefined) {
    io.stderr("Flag '--dry-run' is only valid with 'headrace notify test'.");
    return 1;
  }

  if (!ID_ALLOWED_SUBCOMMANDS.has(subcommand) && flags.id !== undefined) {
    io.stderr(`Flag '--id' is not valid with 'headrace notify ${subcommand}'.`);
    return 1;
  }

  // Resolve optional/required rule ID from --id or positionals[1]
  let rawRuleId: string | undefined;
  if (ID_ALLOWED_SUBCOMMANDS.has(subcommand)) {
    const posId = positionals[1];
    const flagId = typeof flags.id === "string" ? flags.id.trim() : undefined;
    if (posId !== undefined && flagId !== undefined && posId.trim() !== flagId) {
      io.stderr(
        "Specify the rule ID with either '--id <id>' or a positional argument, not conflicting values.",
      );
      return 1;
    }
    rawRuleId = flagId ?? posId?.trim();
  }

  if ((subcommand === "add" || subcommand === "remove") && !rawRuleId) {
    io.stderr(
      `Missing required rule ID ('--id <id>') for 'notify ${subcommand}'.\n${NOTIFY_USAGE}`,
    );
    return 1;
  }

  let ruleId: string | undefined;
  if (rawRuleId !== undefined) {
    try {
      ruleId = assertSafeNotificationRuleId(rawRuleId, effectiveHome);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid rule ID."));
      return 1;
    }
  }

  // Parse --channel for add / test
  let channel: NotificationChannel | undefined;
  if (typeof flags.channel === "string") {
    const normalizedChannel = flags.channel.trim().toLowerCase();
    if (!VALID_NOTIFICATION_CHANNELS.has(normalizedChannel as NotificationChannel)) {
      io.stderr("Invalid '--channel' value: expected 'macos' or 'webhook'.");
      return 1;
    }
    channel = normalizedChannel as NotificationChannel;
  }

  // Parse add-specific payload
  let addRuleInput: Record<string, unknown> | undefined;
  let allowHosts: string[] = [];
  if (subcommand === "add" && ruleId) {
    if (!channel) {
      io.stderr("Flag '--channel <macos|webhook>' is required for 'notify add'.");
      return 1;
    }
    if (typeof flags.events !== "string") {
      io.stderr("Flag '--events <csv>' is required for 'notify add'.");
      return 1;
    }
    const eventsRes = parseEventsCsv(flags.events);
    if (!eventsRes.ok) {
      io.stderr(scrubLocal(eventsRes.error));
      return 1;
    }

    let minSeverity: NotificationSeverity = "warning";
    if (typeof flags["min-severity"] === "string") {
      const sev = flags["min-severity"].trim().toLowerCase();
      if (!VALID_NOTIFICATION_SEVERITIES.has(sev as NotificationSeverity)) {
        io.stderr("Invalid '--min-severity': expected one of info, warning, critical.");
        return 1;
      }
      minSeverity = sev as NotificationSeverity;
    }

    let cooldownMinutes: number | undefined;
    if (typeof flags.cooldown === "string") {
      const cdRes = parseStrictCooldownFlag(flags.cooldown);
      if (!cdRes.ok) {
        io.stderr(scrubLocal(cdRes.error));
        return 1;
      }
      cooldownMinutes = cdRes.value;
    }

    let webhookUrl: string | undefined;
    let webhookFormat: NotificationWebhookFormat | undefined;

    if (channel === "webhook") {
      if (typeof flags["allow-host"] === "string") {
        const hostsRes = parseAllowHostsCsv(flags["allow-host"]);
        if (!hostsRes.ok) {
          io.stderr(scrubLocal(hostsRes.error));
          return 1;
        }
        allowHosts = hostsRes.hosts;
      }

      if (!rawWebhookFlag) {
        io.stderr("Flag '--webhook-url <url>' is required when '--channel webhook' is set.");
        return 1;
      }
      webhookUrl = rawWebhookFlag;

      if (typeof flags.format === "string") {
        const fmt = flags.format.trim().toLowerCase();
        if (!VALID_WEBHOOK_FORMATS.has(fmt as NotificationWebhookFormat)) {
          io.stderr(
            "Invalid '--format': expected one of headrace_v1, slack_text, discord_content.",
          );
          return 1;
        }
        webhookFormat = fmt as NotificationWebhookFormat;
      } else {
        webhookFormat = "headrace_v1";
      }
    } else {
      if (
        flags["webhook-url"] !== undefined ||
        flags["allow-host"] !== undefined ||
        flags.format !== undefined
      ) {
        io.stderr(
          "Flags '--webhook-url', '--allow-host', and '--format' are only valid with '--channel webhook'.",
        );
        return 1;
      }
    }

    const label = typeof flags.label === "string" ? flags.label.trim() : undefined;

    addRuleInput = {
      id: ruleId,
      enabled: true,
      channel,
      events: eventsRes.events,
      minSeverity,
      ...(cooldownMinutes !== undefined ? { cooldownMinutes } : {}),
      ...(webhookUrl !== undefined ? { webhookUrl } : {}),
      ...(webhookFormat !== undefined ? { webhookFormat } : {}),
      ...(label ? { label } : {}),
    };
  }

  // Gateway HTTP mode
  if (flags.gateway !== undefined) {
    const rawGatewayUrl = (flags.gateway as string).trim();
    let parsedGatewayUrl: URL;
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }

    const authTokenFile =
      typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"].trim() : undefined;
    const adminTokenFile =
      typeof flags["admin-token-file"] === "string" ? flags["admin-token-file"].trim() : undefined;

    // CRITICAL: Fail closed BEFORE calling resolveLocalGatewayBridgeTarget so token files are NEVER read from disk on non-loopback URLs!
    if (!isLoopbackUrl(parsedGatewayUrl) && (authTokenFile || adminTokenFile)) {
      io.stderr("Refusing to attach gateway auth/admin tokens for a non-loopback '--gateway' URL.");
      return 1;
    }

    const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"].trim() : undefined;
    const needsAdmin =
      subcommand !== "status" && subcommand !== "rules" && subcommand !== "history";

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

    if (!target.isLoopback && (authTokenFile || adminTokenFile)) {
      io.stderr("Refusing to attach gateway auth/admin tokens for a non-loopback '--gateway' URL.");
      return 1;
    }

    const scrub = (text: string): string => {
      let out = redactWebhookUrlInText(text, rawWebhookFlag);
      if (target.authToken) out = out.split(target.authToken).join("[REDACTED]");
      if (target.adminToken) out = out.split(target.adminToken).join("[REDACTED]");
      return scrubNotificationText(redactPotentialSecrets(out), effectiveHome);
    };

    const buildHeaders = (includeAdmin: boolean, hasJsonBody: boolean): Record<string, string> => {
      const h: Record<string, string> = {};
      if (target.isLoopback && target.authToken) {
        h.authorization = `Bearer ${target.authToken}`;
      }
      if (target.isLoopback && includeAdmin && target.adminToken) {
        h["x-headrace-admin-token"] = target.adminToken;
      }
      if (hasJsonBody) {
        h["content-type"] = "application/json";
      }
      return h;
    };

    const fetchFn = deps?.fetch ?? fetch;

    const gatewayJsonRequest = async (
      endpointPath: string,
      method: "GET" | "PUT" | "POST",
      includeAdmin: boolean,
      bodyObj?: unknown,
    ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> => {
      const res = await fetchFn(`${target.url}${endpointPath}`, {
        method,
        headers: buildHeaders(includeAdmin, bodyObj !== undefined),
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
          return { ok: false, error: scrub(parsed.error) };
        }
        if (parseFailed && text.trim()) {
          // CRITICAL: Scrub BEFORE truncating so secrets/paths near the cut boundary cannot leak!
          return { ok: false, error: scrub(text).slice(0, 200) };
        }
        return { ok: false, error: `Gateway returned HTTP ${res.status}.` };
      }

      if (!parsed) {
        return {
          ok: false,
          error: "Gateway returned an invalid or empty notifications response.",
        };
      }
      return { ok: true, data: parsed };
    };

    const projectGatewayState = (data: Record<string, unknown>) => {
      if (!isPlainObject(data.config)) {
        throw new Error("Gateway notifications response is missing required 'config' object.");
      }
      const safeConfig = projectSafeNotificationsConfig(
        data.config as unknown as SafeNotificationsConfig,
        effectiveHome,
      );
      const recentDeliveries: NotificationDeliveryReceipt[] = [];
      if (Array.isArray(data.recentDeliveries)) {
        for (const item of data.recentDeliveries) {
          if (isPlainObject(item)) {
            recentDeliveries.push(
              projectSafeNotificationReceipt(
                item as unknown as NotificationDeliveryReceipt,
                effectiveHome,
              ),
            );
          }
        }
      }
      const rawSummary = isPlainObject(data.summary) ? data.summary : {};
      const summary = {
        enabled: typeof rawSummary.enabled === "boolean" ? rawSummary.enabled : safeConfig.enabled,
        ruleCount:
          typeof rawSummary.ruleCount === "number" && Number.isFinite(rawSummary.ruleCount)
            ? Math.max(0, Math.floor(rawSummary.ruleCount))
            : safeConfig.rules.length,
        enabledRuleCount:
          typeof rawSummary.enabledRuleCount === "number" &&
          Number.isFinite(rawSummary.enabledRuleCount)
            ? Math.max(0, Math.floor(rawSummary.enabledRuleCount))
            : safeConfig.rules.filter((r) => r.enabled).length,
        sent24h:
          typeof rawSummary.sent24h === "number" && Number.isFinite(rawSummary.sent24h)
            ? Math.max(0, Math.floor(rawSummary.sent24h))
            : 0,
        suppressed24h:
          typeof rawSummary.suppressed24h === "number" && Number.isFinite(rawSummary.suppressed24h)
            ? Math.max(0, Math.floor(rawSummary.suppressed24h))
            : 0,
        failed24h:
          typeof rawSummary.failed24h === "number" && Number.isFinite(rawSummary.failed24h)
            ? Math.max(0, Math.floor(rawSummary.failed24h))
            : 0,
        legacyEnvActive: rawSummary.legacyEnvActive === true,
      };
      return { safeConfig, recentDeliveries, summary };
    };

    try {
      if (subcommand === "status" || subcommand === "rules" || subcommand === "history") {
        const res = await gatewayJsonRequest("/api/notifications", "GET", false);
        if (!res.ok) {
          io.stderr(res.error);
          return 1;
        }
        const { safeConfig, recentDeliveries, summary } = projectGatewayState(res.data);
        if (subcommand === "status") {
          if (asJson) {
            io.stdout(JSON.stringify({ config: safeConfig, summary }, null, 2));
          } else {
            io.stdout(formatNotificationsStatusText(safeConfig, summary, effectiveHome));
          }
          return 0;
        }
        if (subcommand === "rules") {
          if (asJson) {
            io.stdout(
              JSON.stringify(
                {
                  enabled: safeConfig.enabled,
                  allowedWebhookHosts: safeConfig.allowedWebhookHosts,
                  rules: safeConfig.rules,
                },
                null,
                2,
              ),
            );
          } else {
            io.stdout(formatNotificationRulesTable(safeConfig.rules, effectiveHome));
          }
          return 0;
        }
        if (asJson) {
          io.stdout(JSON.stringify({ recentDeliveries }, null, 2));
        } else {
          io.stdout(formatNotificationHistoryTable(recentDeliveries, effectiveHome));
        }
        return 0;
      }

      if (subcommand === "test") {
        const testRes = await gatewayJsonRequest("/api/notifications/test", "POST", true, {
          ...(ruleId !== undefined ? { ruleId } : {}),
          ...(channel !== undefined ? { channel } : {}),
          dryRun,
        });
        if (!testRes.ok) {
          io.stderr(testRes.error);
          return 1;
        }
        const safePayload = sanitizeGatewayTestPayload(testRes.data, dryRun, effectiveHome);
        if (asJson) {
          io.stdout(JSON.stringify(safePayload, null, 2));
        } else {
          io.stdout(
            formatTestReceiptsText(safePayload.receipts, safePayload.dryRun, effectiveHome),
          );
        }
        return safePayload.failedCount > 0 ? 1 : 0;
      }

      if ((subcommand === "enable" || subcommand === "disable") && ruleId === undefined) {
        const targetEnabled = subcommand === "enable";
        const putRes = await gatewayJsonRequest("/api/notifications", "PUT", true, {
          mode: "merge",
          enabled: targetEnabled,
        });
        if (!putRes.ok) {
          io.stderr(putRes.error);
          return 1;
        }
        const { safeConfig, summary } = projectGatewayState(putRes.data);
        if (asJson) {
          io.stdout(JSON.stringify({ config: safeConfig, summary }, null, 2));
        } else {
          io.stdout(`Notifications ${targetEnabled ? "enabled" : "disabled"}.`);
        }
        return 0;
      }

      // add / remove / rule-scoped enable|disable: fetch current config, mutate rule list, PUT merge
      const currentRes = await gatewayJsonRequest("/api/notifications", "GET", false);
      if (!currentRes.ok) {
        io.stderr(currentRes.error);
        return 1;
      }
      const { safeConfig: currentConfig } = projectGatewayState(currentRes.data);

      const rulePayloadFromSafe = (r: SafeNotificationRule): Record<string, unknown> => ({
        id: r.id,
        enabled: r.enabled,
        channel: r.channel,
        events: [...r.events],
        minSeverity: r.minSeverity,
        ...(r.cooldownMinutes !== undefined ? { cooldownMinutes: r.cooldownMinutes } : {}),
        ...(r.maskedWebhookUrl !== undefined ? { maskedWebhookUrl: r.maskedWebhookUrl } : {}),
        ...(r.webhookFormat !== undefined ? { webhookFormat: r.webhookFormat } : {}),
        ...(r.label !== undefined ? { label: r.label } : {}),
      });

      if (subcommand === "add" && addRuleInput && ruleId) {
        const nextHosts = [...currentConfig.allowedWebhookHosts];
        for (const h of allowHosts) {
          if (!nextHosts.includes(h)) nextHosts.push(h);
        }
        const nextRules = currentConfig.rules
          .filter((r) => r.id !== ruleId)
          .map(rulePayloadFromSafe);
        nextRules.push(addRuleInput);

        const putRes = await gatewayJsonRequest("/api/notifications", "PUT", true, {
          mode: "merge",
          allowedWebhookHosts: nextHosts,
          rules: nextRules,
        });
        if (!putRes.ok) {
          io.stderr(putRes.error);
          return 1;
        }
        const { safeConfig } = projectGatewayState(putRes.data);
        const savedRule = safeConfig.rules.find((r) => r.id === ruleId);
        if (asJson) {
          io.stdout(JSON.stringify({ rule: savedRule ?? null, config: safeConfig }, null, 2));
        } else {
          const targetDesc =
            savedRule?.channel === "webhook"
              ? `${savedRule.maskedWebhookUrl ?? "[REDACTED_WEBHOOK_URL]"} (${savedRule.webhookFormat ?? "headrace_v1"})`
              : "macOS desktop";
          io.stdout(
            `Saved notification rule '${ruleId}' (${savedRule?.channel ?? channel} -> ${targetDesc}).`,
          );
        }
        return 0;
      }

      if (subcommand === "remove" && ruleId) {
        if (!currentConfig.rules.some((r) => r.id === ruleId)) {
          io.stderr(`Notification rule '${ruleId}' not found.`);
          return 1;
        }
        const nextRules = currentConfig.rules
          .filter((r) => r.id !== ruleId)
          .map(rulePayloadFromSafe);
        const putRes = await gatewayJsonRequest("/api/notifications", "PUT", true, {
          mode: "merge",
          rules: nextRules,
        });
        if (!putRes.ok) {
          io.stderr(putRes.error);
          return 1;
        }
        if (asJson) {
          io.stdout(JSON.stringify({ deleted: true, id: ruleId }, null, 2));
        } else {
          io.stdout(`Removed notification rule '${ruleId}'.`);
        }
        return 0;
      }

      if ((subcommand === "enable" || subcommand === "disable") && ruleId) {
        const targetEnabled = subcommand === "enable";
        if (!currentConfig.rules.some((r) => r.id === ruleId)) {
          io.stderr(`Notification rule '${ruleId}' not found.`);
          return 1;
        }
        const nextRules = currentConfig.rules.map((r) =>
          rulePayloadFromSafe(r.id === ruleId ? { ...r, enabled: targetEnabled } : r),
        );
        const putRes = await gatewayJsonRequest("/api/notifications", "PUT", true, {
          mode: "merge",
          rules: nextRules,
        });
        if (!putRes.ok) {
          io.stderr(putRes.error);
          return 1;
        }
        const { safeConfig } = projectGatewayState(putRes.data);
        if (asJson) {
          io.stdout(JSON.stringify({ config: safeConfig }, null, 2));
        } else {
          io.stdout(`Notification rule '${ruleId}' ${targetEnabled ? "enabled" : "disabled"}.`);
        }
        return 0;
      }
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Offline local store mode
  try {
    if (subcommand === "status") {
      const config = loadNotificationsConfig(store, effectiveHome);
      const state = loadNotificationsState(store, effectiveHome);
      const safeConfig = projectSafeNotificationsConfig(config, effectiveHome);
      const summary = computeNotificationsSummary(safeConfig, state, {
        nowMs,
        legacyEnvActive: Boolean(
          process.env.HEADRACE_NOTIFY_MACOS === "1" || process.env.HEADRACE_ALERT_WEBHOOK_URL,
        ),
      });
      if (asJson) {
        io.stdout(JSON.stringify({ config: safeConfig, summary }, null, 2));
      } else {
        io.stdout(formatNotificationsStatusText(safeConfig, summary, effectiveHome));
      }
      return 0;
    }

    if (subcommand === "rules") {
      const config = loadNotificationsConfig(store, effectiveHome);
      const safeConfig = projectSafeNotificationsConfig(config, effectiveHome);
      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              enabled: safeConfig.enabled,
              allowedWebhookHosts: safeConfig.allowedWebhookHosts,
              rules: safeConfig.rules,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(formatNotificationRulesTable(safeConfig.rules, effectiveHome));
      }
      return 0;
    }

    if (subcommand === "history") {
      const state = loadNotificationsState(store, effectiveHome);
      const recentDeliveries = state.recentDeliveries.map((r) =>
        projectSafeNotificationReceipt(r, effectiveHome),
      );
      if (asJson) {
        io.stdout(JSON.stringify({ recentDeliveries }, null, 2));
      } else {
        io.stdout(formatNotificationHistoryTable(recentDeliveries, effectiveHome));
      }
      return 0;
    }

    if (subcommand === "add" && addRuleInput && ruleId) {
      const res = await upsertNotificationRule(store, addRuleInput, {
        allowHosts,
        nowMs,
        homeDir: effectiveHome,
      });
      const safeRule = projectSafeNotificationRule(res.rule, effectiveHome);
      const safeConfig = projectSafeNotificationsConfig(res.config, effectiveHome);
      if (asJson) {
        io.stdout(
          JSON.stringify({ created: res.created, rule: safeRule, config: safeConfig }, null, 2),
        );
      } else {
        const targetDesc =
          safeRule.channel === "webhook"
            ? `${safeRule.maskedWebhookUrl ?? "[REDACTED_WEBHOOK_URL]"} (${safeRule.webhookFormat ?? "headrace_v1"})`
            : "macOS desktop";
        io.stdout(
          `${res.created ? "Added" : "Updated"} notification rule '${safeRule.id}' (${safeRule.channel} -> ${targetDesc}).`,
        );
      }
      return 0;
    }

    if (subcommand === "remove" && ruleId) {
      const res = await removeNotificationRule(store, ruleId, { nowMs, homeDir: effectiveHome });
      if (!res.deleted) {
        io.stderr(`Notification rule '${ruleId}' not found.`);
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify({ deleted: true, id: ruleId }, null, 2));
      } else {
        io.stdout(`Removed notification rule '${ruleId}'.`);
      }
      return 0;
    }

    if (subcommand === "enable" || subcommand === "disable") {
      const targetEnabled = subcommand === "enable";
      const updated = await setNotificationsEnabled(store, targetEnabled, {
        ...(ruleId !== undefined ? { ruleId } : {}),
        nowMs,
        homeDir: effectiveHome,
      });
      const safeConfig = projectSafeNotificationsConfig(updated, effectiveHome);
      if (asJson) {
        io.stdout(JSON.stringify({ config: safeConfig }, null, 2));
      } else if (ruleId !== undefined) {
        io.stdout(`Notification rule '${ruleId}' ${targetEnabled ? "enabled" : "disabled"}.`);
      } else {
        io.stdout(`Notifications ${targetEnabled ? "enabled" : "disabled"}.`);
      }
      return 0;
    }

    if (subcommand === "test") {
      if (!dryRun) {
        io.stderr(
          "Live notification delivery test requires a running gateway ('--gateway <url>'); pass '--dry-run' to validate rules offline.",
        );
        return 1;
      }

      const config = loadNotificationsConfig(store, effectiveHome);
      let targetRules: NotificationRule[] = [];
      if (ruleId !== undefined) {
        const match = config.rules.find((r) => r.id === ruleId);
        if (!match) {
          io.stderr(`Notification rule '${ruleId}' not found.`);
          return 1;
        }
        if (channel !== undefined && match.channel !== channel) {
          io.stderr(
            `Supplied '--channel ${channel}' does not match rule '${match.id}' channel '${match.channel}'.`,
          );
          return 1;
        }
        targetRules = [match];
      } else if (channel !== undefined) {
        const matching = config.rules.filter((r) => r.channel === channel);
        const enabledMatching = matching.filter((r) => r.enabled);
        if (enabledMatching.length > 0) {
          targetRules = enabledMatching;
        } else if (matching.length > 0) {
          targetRules = matching;
        } else if (channel === "macos") {
          targetRules = [
            {
              id: "test-macos",
              enabled: true,
              channel: "macos",
              events: ["test"],
              minSeverity: "info",
            },
          ];
        } else {
          io.stderr("No webhook notification rule is configured to test.");
          return 1;
        }
      } else {
        const enabledRules = config.rules.filter((r) => r.enabled);
        if (enabledRules.length > 0) {
          targetRules = enabledRules;
        } else if (config.rules.length > 0) {
          targetRules = config.rules;
        } else {
          io.stderr("No notification rules are configured. Add a rule or pass '--channel macos'.");
          return 1;
        }
      }

      const payload = renderClosedNotificationPayload(
        {
          eventType: "test",
          severity: "info",
          timestamp: new Date(nowMs).toISOString(),
        },
        effectiveHome,
      );

      const receipts: NotificationDeliveryReceipt[] = targetRules.map((rule) => {
        if (rule.channel === "webhook") {
          const maskedUrl = maskWebhookUrlForDisplay(rule.webhookUrl ?? "");
          try {
            validateNotificationWebhookUrl(rule.webhookUrl ?? "", config.allowedWebhookHosts);
            return projectSafeNotificationReceipt(
              {
                id: `dryrun-${rule.id}`,
                timestamp: new Date(nowMs).toISOString(),
                ruleId: rule.id,
                channel: "webhook",
                eventType: "test",
                severity: "info",
                episodeKey: `test:${rule.id}`,
                outcome: "dry_run",
                dryRun: true,
                maskedWebhookUrl: maskedUrl,
                reason: "Offline dry-run validated webhook URL allowlist and closed payload.",
                title: payload.title,
              },
              effectiveHome,
            );
          } catch (err) {
            return projectSafeNotificationReceipt(
              {
                id: `dryrun-${rule.id}`,
                timestamp: new Date(nowMs).toISOString(),
                ruleId: rule.id,
                channel: "webhook",
                eventType: "test",
                severity: "info",
                episodeKey: `test:${rule.id}`,
                outcome: "failed",
                dryRun: true,
                maskedWebhookUrl: maskedUrl,
                reason: scrubLocal(err instanceof Error ? err.message : "SSRF validation failed."),
                title: payload.title,
              },
              effectiveHome,
            );
          }
        }
        return projectSafeNotificationReceipt(
          {
            id: `dryrun-${rule.id}`,
            timestamp: new Date(nowMs).toISOString(),
            ruleId: rule.id,
            channel: "macos",
            eventType: "test",
            severity: "info",
            episodeKey: `test:${rule.id}`,
            outcome: "dry_run",
            dryRun: true,
            reason: "Offline dry-run validated closed-template macOS notification.",
            title: payload.title,
          },
          effectiveHome,
        );
      });

      const failedCount = receipts.filter((r) => r.outcome === "failed").length;
      const outPayload = {
        dryRun: true,
        deliveredCount: 0,
        failedCount,
        suppressedCount: 0,
        receipt: receipts[0] ?? null,
        receipts,
      };
      if (asJson) {
        io.stdout(JSON.stringify(outPayload, null, 2));
      } else {
        io.stdout(formatTestReceiptsText(receipts, true, effectiveHome));
      }
      return failedCount > 0 ? 1 : 0;
    }

    io.stderr(`Unhandled notify subcommand '${subcommand}'.\n${NOTIFY_USAGE}`);
    return 1;
  } catch (err) {
    const rawMsg =
      err instanceof NotificationsValidationError ||
      err instanceof NotificationsConflictError ||
      err instanceof NotificationsNotFoundError ||
      err instanceof Error
        ? err.message
        : String(err);
    io.stderr(scrubLocal(rawMsg));
    return 1;
  }
}
