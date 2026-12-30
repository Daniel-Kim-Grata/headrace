import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import os from "node:os";
import {
  type AuthHealthSupervisorReport,
  type AuthSupervisorStatus,
  type AutopilotTickResult,
  type ClosedNotificationEventInput,
  type HeadraceStore,
  MAX_RECENT_DELIVERIES,
  NOTIFICATION_SEVERITY_RANK,
  type NotificationChannel,
  type NotificationDeliveryReceipt,
  type NotificationEventKind,
  type NotificationRule,
  NotificationsConflictError,
  NotificationsNotFoundError,
  NotificationsValidationError,
  type QuotaAlertTransitionEvent,
  type ResetWindowRecommendation,
  VALID_NOTIFICATION_CHANNELS,
  VALID_NOTIFICATION_EVENT_KINDS,
  assertSafeNotificationRuleId,
  computeNotificationsSummary,
  formatWebhookBody,
  isBlockedResolvedIp,
  isInQuietHoursUtc,
  isLoopbackWebhookUrl,
  loadNotificationsConfig,
  loadNotificationsState,
  maskWebhookUrlForDisplay,
  projectSafeNotificationReceipt,
  projectSafeNotificationsConfig,
  recordNotificationDeliveries,
  redactWebhookUrlInText,
  renderClosedNotificationPayload,
  sanitizeMacOsNotificationArg,
  saveNotificationsConfig,
  scrubNotificationText,
  validateNotificationWebhookUrl,
} from "@headrace/core";
import type { ExecFileLike } from "./alertService.js";

export const NOTIFICATIONS_WEBHOOK_TIMEOUT_MS = 5_000;
export const NOTIFICATIONS_RATE_LIMIT_WINDOW_MS = 60_000;
export const NOTIFICATIONS_MACOS_OSASCRIPT_PATH = "/usr/bin/osascript";
export const NOTIFICATIONS_MACOS_OSASCRIPT_TIMEOUT_MS = 3_000;

export type NotificationDnsLookupLike = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

export type NotificationHttpsRequestLike = (
  options: https.RequestOptions,
  callback?: (res: IncomingMessage) => void,
) => ClientRequest;

export interface NotificationsServiceDeps {
  store: HeadraceStore;
  homeDir?: string;
  nowMs?: () => number;
  legacyEnvActive?: boolean;
  execFileImpl?: ExecFileLike;
  fetchImpl?: typeof fetch;
  lookupImpl?: NotificationDnsLookupLike;
  httpsRequestImpl?: NotificationHttpsRequestLike;
  platform?: NodeJS.Platform;
}

export interface NotificationsHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readJsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export interface NotificationsService {
  onAlertTransitions(
    transitions: readonly QuotaAlertTransitionEvent[],
    nowMs?: number,
  ): Promise<void>;
  onAutopilotTick(tickResult: AutopilotTickResult, nowMs?: number): Promise<void>;
  onAuthHealthSnapshot(report: AuthHealthSupervisorReport, nowMs?: number): Promise<void>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: NotificationsHttpHelpers,
  ): Promise<boolean>;
  close(): Promise<void>;
}

const NOTIFICATIONS_BASE_PATH = "/api/notifications";
const NOTIFICATIONS_TEST_PATH = "/api/notifications/test";
const NOTIFICATIONS_PREFIX = "/api/notifications/";

const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_AND_EXEC_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "headracehome",
  "command",
  "shell",
  "script",
  "exec",
  "args",
  "env",
  "hook",
  "hooks",
]);

const ALLOWED_PUT_BODY_KEYS = new Set([
  "mode",
  "schemaVersion",
  "enabled",
  "rateLimitPerMinute",
  "defaultCooldownMinutes",
  "quietHoursUtc",
  "allowedWebhookHosts",
  "rules",
]);

const ALLOWED_TEST_BODY_KEYS = new Set(["ruleId", "channel", "dryRun"]);
const VALID_PUT_MODES = new Set<"merge" | "replace" | "reset">(["merge", "replace", "reset"]);

const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;
const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key)/i;
const SECRET_KEY_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const HEX_KEY_CHECK_REGEX = /[0-9a-f]{32,}/i;
const UUID_KEY_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

const MAX_TRACKED_TRANSITION_ENTRIES = 500;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function formatKeyForError(rawKey: string, homeDir: string): string {
  if (
    !SAFE_KEY_DISPLAY_REGEX.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_KEY_CHECK_REGEX.test(rawKey) ||
    HEX_KEY_CHECK_REGEX.test(rawKey) ||
    UUID_KEY_CHECK_REGEX.test(rawKey) ||
    scrubNotificationText(rawKey, homeDir) !== rawKey
  ) {
    return "supplied";
  }
  return `'${rawKey}'`;
}

function decodeStrictQueryComponent(raw: string): { ok: true; value: string } | { ok: false } {
  try {
    return { ok: true, value: decodeURIComponent(raw.replace(/\+/g, " ")) };
  } catch {
    return { ok: false };
  }
}

/**
 * Strictly validates BOTH `url.search` and raw `req.url` against an empty query allowlist.
 * Rejects bare `?`, empty segments, malformed `%` encodings, duplicate / case-variant keys,
 * prototype keys, host-path/exec keys, and all unknown keys with masked zero-PII `400` errors.
 */
function validateEmptyQueryParams(
  url: URL,
  rawReqUrl: string | undefined,
  homeDir: string,
): { ok: true } | { ok: false; error: string } {
  if (url.search.length === 0) {
    if (typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
      return { ok: false, error: "Empty query string is not allowed on this endpoint." };
    }
    if (url.searchParams.size > 0) {
      return { ok: false, error: "Query parameters are not allowed on this endpoint." };
    }
    return { ok: true };
  }

  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery.length === 0) {
    return { ok: false, error: "Empty query string is not allowed on this endpoint." };
  }

  const seenLowerKeys = new Set<string>();
  let firstUnknownKey: string | null = null;

  for (const segment of rawQuery.split("&")) {
    if (segment.length === 0) {
      return { ok: false, error: "Empty query parameter segment is not allowed." };
    }
    const eqIdx = segment.indexOf("=");
    const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment;
    const rawVal = eqIdx >= 0 ? segment.slice(eqIdx + 1) : "";

    const decodedKey = decodeStrictQueryComponent(rawKey);
    const decodedVal = decodeStrictQueryComponent(rawVal);
    if (!decodedKey.ok || !decodedVal.ok) {
      return { ok: false, error: "Malformed percent-encoding in query string." };
    }

    const key = decodedKey.value;
    const lowerKey = key.trim().toLowerCase();
    if (!key.trim()) {
      return { ok: false, error: "Empty query parameter key is not allowed." };
    }
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lowerKey)) {
      return {
        ok: false,
        error: `Forbidden prototype query parameter ${formatKeyForError(key, homeDir)}.`,
      };
    }
    if (FORBIDDEN_HOST_PATH_AND_EXEC_KEYS.has(lowerKey)) {
      return {
        ok: false,
        error: `Forbidden query parameter ${formatKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    if (seenLowerKeys.has(lowerKey)) {
      return {
        ok: false,
        error: `Duplicate query parameter ${formatKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    seenLowerKeys.add(lowerKey);
    if (firstUnknownKey === null) {
      firstUnknownKey = key;
    }
  }

  return {
    ok: false,
    error:
      firstUnknownKey !== null
        ? `Unknown query parameter ${formatKeyForError(firstUnknownKey, homeDir)} is not allowed on this endpoint.`
        : "Query parameters are not allowed on this endpoint.",
  };
}

function assertCleanBodyKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  contextLabel: string,
  homeDir: string,
): void {
  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new NotificationsValidationError(
        `Forbidden prototype key ${formatKeyForError(key, homeDir)} in ${contextLabel}.`,
      );
    }
    if (FORBIDDEN_HOST_PATH_AND_EXEC_KEYS.has(lower)) {
      throw new NotificationsValidationError(
        `Forbidden key ${formatKeyForError(key, homeDir)} in ${contextLabel}.`,
      );
    }
    if (!allowed.has(key)) {
      throw new NotificationsValidationError(
        `Unknown field ${formatKeyForError(key, homeDir)} in ${contextLabel}. Allowed fields: ${[...allowed].join(", ")}.`,
      );
    }
  }
}

function sendMethodNotAllowed(
  res: ServerResponse,
  helpers: NotificationsHttpHelpers,
  method: string,
  routeLabel: string,
  allowed: string,
): void {
  if (typeof res.setHeader === "function") {
    res.setHeader("Allow", allowed);
  }
  helpers.sendJson(
    res,
    405,
    { error: `Method '${method}' not allowed for ${routeLabel}. Use ${allowed}.` },
    { ...SAFE_HEADERS, allow: allowed },
  );
}

function trimMapToMax<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function trimSetToMax<T>(set: Set<T>, maxEntries: number): void {
  while (set.size > maxEntries) {
    const oldest = set.values().next();
    if (oldest.done) break;
    set.delete(oldest.value);
  }
}

interface PendingDispatchEvent {
  event: ClosedNotificationEventInput;
  episodeKey: string;
}

/**
 * Persistent Alert Notification Dispatcher Service:
 * - Admin-gated `PUT /api/notifications` & `POST /api/notifications/test` (pre-parse `403`)
 * - Read-only `GET /api/notifications` with strictly masked webhook URLs (`/[REDACTED_PATH]`)
 * - Fail-closed SSRF validation + DNS pinning (`lookupImpl({ all: true, verbatim: true })`)
 * - Closed-template zero-PII payloads & injection-proof macOS `osascript` (`on run argv`)
 * - Per-rule cooldown deduplication, global sliding-window rate limiter, UTC quiet hours,
 *   and in-memory state-transition guards against repeated auto-sync alert storms
 */
export function createNotificationsService(deps: NotificationsServiceDeps): NotificationsService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? deps.store.homeDir ?? os.homedir();
  const platform = deps.platform ?? process.platform;
  const legacyEnvActive = Boolean(deps.legacyEnvActive);

  const execFileFn: ExecFileLike =
    deps.execFileImpl ??
    ((file, args, opts, cb) =>
      execFile(file, [...args], opts, (err, stdout, stderr) => {
        cb(
          err,
          typeof stdout === "string" ? stdout : undefined,
          typeof stderr === "string" ? stderr : undefined,
        );
      }));

  const fetchFn = deps.fetchImpl ?? fetch;
  const hasCustomFetch = deps.fetchImpl !== undefined;
  const defaultDnsLookup: NotificationDnsLookupLike = (host, opts) => dnsLookup(host, opts);
  const lookupFn: NotificationDnsLookupLike = deps.lookupImpl ?? defaultDnsLookup;
  const httpsRequestFn: NotificationHttpsRequestLike =
    deps.httpsRequestImpl ?? ((opts, cb) => https.request(opts, cb));

  let closed = false;
  let closePromise: Promise<void> | null = null;
  const pendingWork = new Set<Promise<unknown>>();
  const activeAborts = new Set<AbortController>();

  // Global sliding-window rate-limiter timestamps (epoch ms).
  const rateLimitTimestamps: number[] = [];

  // Cooldown tracking (hydrated lazily from notifications-state.json + updated in memory).
  let cooldownHydrated = false;
  const cooldownLastDeliveredMs = new Map<string, number>();
  const inFlightCooldownKeys = new Set<string>();

  // In-memory state-transition guards for periodic ticks (prevents alert storms).
  const prevAuthStatusByAccount = new Map<string, AuthSupervisorStatus>();
  const seenAutopilotTransitions = new Set<string>();
  const prevAutopilotActionByWindow = new Map<string, ResetWindowRecommendation["action"]>();

  const safeErrorText = (
    err: unknown,
    webhookUrl?: string,
    fallback = "Invalid request.",
  ): string => {
    const raw = err instanceof Error ? err.message : String(err);
    const stripped = redactWebhookUrlInText(raw, webhookUrl);
    return scrubNotificationText(stripped, homeDir) || fallback;
  };

  const trackWork = <T>(fn: () => Promise<T>): Promise<T> => {
    const work = (async () => fn())().finally(() => {
      pendingWork.delete(work);
    });
    pendingWork.add(work);
    return work;
  };

  const ensureCooldownHydrated = (): void => {
    if (cooldownHydrated) return;
    cooldownHydrated = true;
    try {
      const state = loadNotificationsState(deps.store, homeDir);
      for (const key of Object.getOwnPropertyNames(state.lastDeliveredByKey)) {
        const iso = state.lastDeliveredByKey[key];
        const ms = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
        if (Number.isFinite(ms)) {
          cooldownLastDeliveredMs.set(key, ms);
        }
      }
      trimMapToMax(cooldownLastDeliveredMs, MAX_TRACKED_TRANSITION_ENTRIES);
    } catch {
      // Ignore state read errors during best-effort hydration.
    }
  };

  const pruneRateLimitWindow = (atMs: number): void => {
    const cutoff = atMs - NOTIFICATIONS_RATE_LIMIT_WINDOW_MS;
    while (rateLimitTimestamps.length > 0 && (rateLimitTimestamps[0] ?? 0) <= cutoff) {
      rateLimitTimestamps.shift();
    }
  };

  const canAcquireRateLimitSlot = (
    atMs: number,
    limitPerMinute: number,
    consume: boolean,
  ): boolean => {
    pruneRateLimitWindow(atMs);
    if (rateLimitTimestamps.length >= limitPerMinute) {
      return false;
    }
    if (consume) {
      rateLimitTimestamps.push(atMs);
    }
    return true;
  };

  const postPinnedHttpsJson = (params: {
    url: URL;
    bareHost: string;
    pinnedAddress: string;
    pinnedFamily: 4 | 6;
    body: string;
    signal: AbortSignal;
    timeoutMs: number;
  }): Promise<{ statusCode: number }> => {
    const { url, bareHost, pinnedAddress, pinnedFamily, body, signal, timeoutMs } = params;
    const bodyBuffer = Buffer.from(body, "utf8");
    const port = url.port ? Number(url.port) : 443;
    const reqPath = `${url.pathname}${url.search}`;

    return new Promise<{ statusCode: number }>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Webhook request aborted."));
        return;
      }

      let settled = false;
      let req: ClientRequest | null = null;

      const cleanup = (): void => {
        signal.removeEventListener("abort", onAbort);
      };

      const finishResolve = (result: { statusCode: number }): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const finishReject = (err: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const onAbort = (): void => {
        const abortErr = new Error("Webhook request aborted.");
        try {
          req?.destroy(abortErr);
        } catch {
          // Ignore destroy errors.
        }
        finishReject(abortErr);
      };

      signal.addEventListener("abort", onAbort, { once: true });

      try {
        req = httpsRequestFn(
          {
            protocol: "https:",
            hostname: bareHost,
            port,
            path: reqPath,
            method: "POST",
            servername: bareHost,
            agent: false,
            headers: {
              host: url.host,
              "content-type": "application/json",
              "content-length": String(bodyBuffer.byteLength),
              "user-agent": "headrace-notifications/2.0",
              connection: "close",
            },
            timeout: timeoutMs,
            signal,
            lookup: (_host, opts, cb) => {
              if (opts && typeof opts === "object" && opts.all) {
                cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
                return;
              }
              cb(null, pinnedAddress, pinnedFamily);
            },
          },
          (res) => {
            const statusCode = res.statusCode ?? 0;
            res.on("error", () => {
              // Ignore stream errors after status code is captured.
            });
            res.resume();
            if (statusCode >= 300 && statusCode < 400) {
              try {
                res.destroy();
              } catch {
                // Ignore destroy errors.
              }
            }
            finishResolve({ statusCode });
          },
        );

        req.on("timeout", () => {
          const timeoutErr = new Error(`Webhook request timed out after ${timeoutMs}ms.`);
          try {
            req?.destroy(timeoutErr);
          } catch {
            // Ignore destroy errors.
          }
          finishReject(timeoutErr);
        });

        req.on("error", (err) => {
          finishReject(err);
        });

        req.end(bodyBuffer);
      } catch (err) {
        finishReject(err);
      }
    });
  };

  const deliverSingleRule = async (params: {
    rule: NotificationRule;
    allowedWebhookHosts: readonly string[];
    rateLimitPerMinute: number;
    event: ClosedNotificationEventInput;
    episodeKey: string;
    atMs: number;
    dryRun: boolean;
  }): Promise<NotificationDeliveryReceipt> => {
    const { rule, allowedWebhookHosts, rateLimitPerMinute, event, episodeKey, atMs, dryRun } =
      params;
    const payload = renderClosedNotificationPayload(
      { ...event, timestamp: event.timestamp ?? new Date(atMs).toISOString() },
      homeDir,
    );
    const receiptBase = {
      id: `notif-${randomUUID().slice(0, 12)}`,
      timestamp: new Date(atMs).toISOString(),
      ruleId: rule.id,
      channel: rule.channel,
      eventType: payload.eventType,
      severity: payload.severity,
      episodeKey,
      ...(dryRun ? { dryRun: true } : {}),
      title: payload.title,
    };

    if (rule.channel === "webhook") {
      const rawUrl = rule.webhookUrl ?? "";
      const maskedUrl = maskWebhookUrlForDisplay(rawUrl);

      let validatedUrl: URL;
      try {
        validatedUrl = validateNotificationWebhookUrl(rawUrl, allowedWebhookHosts);
      } catch (err) {
        return projectSafeNotificationReceipt(
          {
            ...receiptBase,
            outcome: "failed",
            maskedWebhookUrl: maskedUrl,
            reason: safeErrorText(err, rawUrl, "Webhook URL failed SSRF validation."),
          },
          homeDir,
        );
      }

      const isLoopback = isLoopbackWebhookUrl(validatedUrl);
      const bareHost = validatedUrl.hostname
        .toLowerCase()
        .replace(/^\[|\]$/g, "")
        .replace(/\.+$/, "");

      let pinnedTarget: { address: string; family: 4 | 6 } | null = null;
      if (!isLoopback) {
        let resolved: Array<{ address: string; family: number }>;
        try {
          resolved = await lookupFn(bareHost, { all: true, verbatim: true });
        } catch (err) {
          return projectSafeNotificationReceipt(
            {
              ...receiptBase,
              outcome: "failed",
              maskedWebhookUrl: maskedUrl,
              reason: safeErrorText(err, rawUrl, "Webhook DNS lookup failed."),
            },
            homeDir,
          );
        }
        if (closed) {
          return projectSafeNotificationReceipt(
            {
              ...receiptBase,
              outcome: "failed",
              maskedWebhookUrl: maskedUrl,
              reason: "Notifications service is closing.",
            },
            homeDir,
          );
        }
        if (!Array.isArray(resolved) || resolved.length === 0) {
          return projectSafeNotificationReceipt(
            {
              ...receiptBase,
              outcome: "failed",
              maskedWebhookUrl: maskedUrl,
              reason: `Refusing webhook delivery: DNS lookup returned no addresses for '${bareHost}'.`,
            },
            homeDir,
          );
        }
        for (const entry of resolved) {
          if (!entry || typeof entry.address !== "string" || isBlockedResolvedIp(entry.address)) {
            return projectSafeNotificationReceipt(
              {
                ...receiptBase,
                outcome: "failed",
                maskedWebhookUrl: maskedUrl,
                reason: `Refusing webhook delivery to '${bareHost}': hostname resolved to a blocked private, loopback, link-local, or metadata IP.`,
              },
              homeDir,
            );
          }
        }
        const firstResolved = resolved[0];
        if (!firstResolved) {
          return projectSafeNotificationReceipt(
            {
              ...receiptBase,
              outcome: "failed",
              maskedWebhookUrl: maskedUrl,
              reason: `Refusing webhook delivery: DNS lookup returned no addresses for '${bareHost}'.`,
            },
            homeDir,
          );
        }
        const pinnedAddress = firstResolved.address.trim();
        const pinnedFamily: 4 | 6 =
          firstResolved.family === 4 || firstResolved.family === 6
            ? firstResolved.family
            : pinnedAddress.includes(":")
              ? 6
              : 4;
        pinnedTarget = { address: pinnedAddress, family: pinnedFamily };
      }

      if (!canAcquireRateLimitSlot(atMs, rateLimitPerMinute, !dryRun)) {
        return projectSafeNotificationReceipt(
          {
            ...receiptBase,
            outcome: "suppressed_rate_limit",
            maskedWebhookUrl: maskedUrl,
            reason: `Suppressed by global rate limit (${rateLimitPerMinute}/min).`,
          },
          homeDir,
        );
      }

      if (dryRun) {
        return projectSafeNotificationReceipt(
          {
            ...receiptBase,
            outcome: "dry_run",
            maskedWebhookUrl: maskedUrl,
            reason: "Dry-run validated webhook URL, SSRF/DNS policy, and closed payload.",
          },
          homeDir,
        );
      }

      const wireBody = formatWebhookBody(payload, rule.webhookFormat ?? "headrace_v1");
      const serializedWireBody = JSON.stringify(wireBody);
      const controller = new AbortController();
      activeAborts.add(controller);
      const timer = setTimeout(() => {
        controller.abort();
      }, NOTIFICATIONS_WEBHOOK_TIMEOUT_MS);
      timer.unref();

      try {
        if (!hasCustomFetch && !isLoopback && validatedUrl.protocol === "https:" && pinnedTarget) {
          const { statusCode } = await postPinnedHttpsJson({
            url: validatedUrl,
            bareHost,
            pinnedAddress: pinnedTarget.address,
            pinnedFamily: pinnedTarget.family,
            body: serializedWireBody,
            signal: controller.signal,
            timeoutMs: NOTIFICATIONS_WEBHOOK_TIMEOUT_MS,
          });
          if (statusCode >= 300 && statusCode < 400) {
            return projectSafeNotificationReceipt(
              {
                ...receiptBase,
                outcome: "failed",
                maskedWebhookUrl: maskedUrl,
                httpStatus: statusCode,
                reason: `Refusing webhook redirect (HTTP ${statusCode}): redirects are not followed.`,
              },
              homeDir,
            );
          }
          if (statusCode < 200 || statusCode >= 300) {
            return projectSafeNotificationReceipt(
              {
                ...receiptBase,
                outcome: "failed",
                maskedWebhookUrl: maskedUrl,
                httpStatus: statusCode,
                reason: `Webhook returned HTTP ${statusCode}.`,
              },
              homeDir,
            );
          }
          return projectSafeNotificationReceipt(
            {
              ...receiptBase,
              outcome: "sent",
              maskedWebhookUrl: maskedUrl,
              httpStatus: statusCode,
            },
            homeDir,
          );
        }

        const res = await fetchFn(validatedUrl.toString(), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "headrace-notifications/2.0",
          },
          body: serializedWireBody,
          redirect: "error",
          signal: controller.signal,
        });
        try {
          await res.body?.cancel();
        } catch {
          // Ignore body cancel errors.
        }
        if (!res.ok) {
          return projectSafeNotificationReceipt(
            {
              ...receiptBase,
              outcome: "failed",
              maskedWebhookUrl: maskedUrl,
              httpStatus: res.status,
              reason: `Webhook returned HTTP ${res.status}.`,
            },
            homeDir,
          );
        }
        return projectSafeNotificationReceipt(
          {
            ...receiptBase,
            outcome: "sent",
            maskedWebhookUrl: maskedUrl,
            httpStatus: res.status,
          },
          homeDir,
        );
      } catch (err) {
        return projectSafeNotificationReceipt(
          {
            ...receiptBase,
            outcome: "failed",
            maskedWebhookUrl: maskedUrl,
            reason: safeErrorText(err, rawUrl, "Webhook delivery failed."),
          },
          homeDir,
        );
      } finally {
        clearTimeout(timer);
        activeAborts.delete(controller);
      }
    }

    // macOS desktop notification channel
    if (!canAcquireRateLimitSlot(atMs, rateLimitPerMinute, !dryRun)) {
      return projectSafeNotificationReceipt(
        {
          ...receiptBase,
          outcome: "suppressed_rate_limit",
          reason: `Suppressed by global rate limit (${rateLimitPerMinute}/min).`,
        },
        homeDir,
      );
    }

    if (dryRun) {
      return projectSafeNotificationReceipt(
        {
          ...receiptBase,
          outcome: "dry_run",
          reason:
            platform === "darwin"
              ? "Dry-run validated closed-template macOS notification."
              : "Dry-run validated closed-template payload (non-darwin host).",
        },
        homeDir,
      );
    }

    if (platform !== "darwin") {
      return projectSafeNotificationReceipt(
        {
          ...receiptBase,
          outcome: "failed",
          reason: "macOS desktop notifications are only available on darwin hosts.",
        },
        homeDir,
      );
    }

    const safeBody = sanitizeMacOsNotificationArg(payload.body, 160, homeDir) || "Headrace alert";
    const safeTitle = sanitizeMacOsNotificationArg(payload.title, 160, homeDir) || "Headrace";
    const safeSubtitle =
      sanitizeMacOsNotificationArg(payload.subtitle, 160, homeDir) || payload.eventType;

    const args = [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)",
      "-e",
      "end run",
      "--",
      safeBody,
      safeTitle,
      safeSubtitle,
    ];

    return new Promise<NotificationDeliveryReceipt>((resolve) => {
      try {
        execFileFn(
          NOTIFICATIONS_MACOS_OSASCRIPT_PATH,
          args,
          {
            shell: false,
            timeout: NOTIFICATIONS_MACOS_OSASCRIPT_TIMEOUT_MS,
            windowsHide: true,
          },
          (err) => {
            if (err) {
              resolve(
                projectSafeNotificationReceipt(
                  {
                    ...receiptBase,
                    outcome: "failed",
                    reason: safeErrorText(err, undefined, "macOS notification execution failed."),
                  },
                  homeDir,
                ),
              );
              return;
            }
            resolve(
              projectSafeNotificationReceipt(
                {
                  ...receiptBase,
                  outcome: "sent",
                },
                homeDir,
              ),
            );
          },
        );
      } catch (err) {
        resolve(
          projectSafeNotificationReceipt(
            {
              ...receiptBase,
              outcome: "failed",
              reason: safeErrorText(err, undefined, "macOS notification execution failed."),
            },
            homeDir,
          ),
        );
      }
    });
  };

  const dispatchEvents = async (
    items: readonly PendingDispatchEvent[],
    atMs: number,
  ): Promise<void> => {
    if (closed || items.length === 0) return;

    let config: ReturnType<typeof loadNotificationsConfig>;
    try {
      config = loadNotificationsConfig(deps.store, homeDir);
    } catch {
      return;
    }
    if (!config.enabled || config.rules.length === 0) return;

    ensureCooldownHydrated();

    const receipts: NotificationDeliveryReceipt[] = [];
    const cooldownUpdates: Array<{ key: string; deliveredAt: string }> = [];

    for (const item of items) {
      if (closed) break;
      const { event, episodeKey } = item;
      const payload = renderClosedNotificationPayload(
        { ...event, timestamp: event.timestamp ?? new Date(atMs).toISOString() },
        homeDir,
      );

      for (const rule of config.rules) {
        if (closed) break;
        if (!rule.enabled) continue;
        if (!rule.events.includes(event.eventType)) continue;
        if (
          NOTIFICATION_SEVERITY_RANK[event.severity] < NOTIFICATION_SEVERITY_RANK[rule.minSeverity]
        ) {
          continue;
        }

        const maskedWebhookUrl =
          rule.channel === "webhook" && rule.webhookUrl
            ? maskWebhookUrlForDisplay(rule.webhookUrl)
            : undefined;

        // 1. Quiet hours gate (respects bypassCritical)
        if (isInQuietHoursUtc(config.quietHoursUtc, atMs, event.severity)) {
          receipts.push(
            projectSafeNotificationReceipt(
              {
                id: `notif-${randomUUID().slice(0, 12)}`,
                timestamp: new Date(atMs).toISOString(),
                ruleId: rule.id,
                channel: rule.channel,
                eventType: event.eventType,
                severity: event.severity,
                episodeKey,
                outcome: "suppressed_quiet_hours",
                ...(maskedWebhookUrl ? { maskedWebhookUrl } : {}),
                reason: "Suppressed by UTC quiet hours.",
                title: payload.title,
              },
              homeDir,
            ),
          );
          continue;
        }

        // 2. Per-rule cooldown gate keyed by (ruleId, eventType, episodeKey)
        const cooldownKey = `${rule.id}:${event.eventType}:${episodeKey}`;
        const cooldownMs = (rule.cooldownMinutes ?? config.defaultCooldownMinutes) * 60_000;
        const lastDelivered = cooldownLastDeliveredMs.get(cooldownKey);
        if (
          inFlightCooldownKeys.has(cooldownKey) ||
          (lastDelivered !== undefined &&
            atMs - lastDelivered >= 0 &&
            atMs - lastDelivered < cooldownMs)
        ) {
          receipts.push(
            projectSafeNotificationReceipt(
              {
                id: `notif-${randomUUID().slice(0, 12)}`,
                timestamp: new Date(atMs).toISOString(),
                ruleId: rule.id,
                channel: rule.channel,
                eventType: event.eventType,
                severity: event.severity,
                episodeKey,
                outcome: "suppressed_cooldown",
                ...(maskedWebhookUrl ? { maskedWebhookUrl } : {}),
                reason: `Suppressed by ${rule.cooldownMinutes ?? config.defaultCooldownMinutes}m rule cooldown.`,
                title: payload.title,
              },
              homeDir,
            ),
          );
          continue;
        }

        inFlightCooldownKeys.add(cooldownKey);
        let receipt: NotificationDeliveryReceipt;
        try {
          receipt = await deliverSingleRule({
            rule,
            allowedWebhookHosts: config.allowedWebhookHosts,
            rateLimitPerMinute: config.rateLimitPerMinute,
            event,
            episodeKey,
            atMs,
            dryRun: false,
          });
        } finally {
          inFlightCooldownKeys.delete(cooldownKey);
        }

        receipts.push(receipt);
        if (receipt.outcome === "sent") {
          cooldownLastDeliveredMs.set(cooldownKey, atMs);
          trimMapToMax(cooldownLastDeliveredMs, MAX_TRACKED_TRANSITION_ENTRIES);
          cooldownUpdates.push({
            key: cooldownKey,
            deliveredAt: new Date(atMs).toISOString(),
          });
        }
      }
    }

    if (receipts.length > 0 && !closed) {
      try {
        await recordNotificationDeliveries(deps.store, receipts, cooldownUpdates, {
          nowMs: atMs,
          homeDir,
        });
      } catch {
        // Best-effort state persistence in background event hooks.
      }
    }
  };

  const parsePutBody = (
    raw: unknown,
  ): { mode: "merge" | "replace" | "reset"; patch: Record<string, unknown> } => {
    if (!isPlainObject(raw)) {
      throw new NotificationsValidationError("Request body must be a plain JSON object.");
    }
    assertCleanBodyKeys(raw, ALLOWED_PUT_BODY_KEYS, "PUT /api/notifications body", homeDir);

    let mode: "merge" | "replace" | "reset" = "merge";
    if (raw.mode !== undefined) {
      if (
        typeof raw.mode !== "string" ||
        !VALID_PUT_MODES.has(raw.mode as "merge" | "replace" | "reset")
      ) {
        throw new NotificationsValidationError(
          "Invalid 'mode': expected one of merge, replace, reset.",
        );
      }
      mode = raw.mode as "merge" | "replace" | "reset";
    }

    const patch: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(raw)) {
      if (key === "mode") continue;
      Object.defineProperty(patch, key, {
        value: raw[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    if (mode === "reset" && Object.keys(patch).length > 0) {
      throw new NotificationsValidationError(
        'Mode "reset" cannot be combined with configuration fields; send {"mode":"reset"} only.',
      );
    }

    return { mode, patch };
  };

  const parseTestBody = (
    raw: unknown,
  ): { ruleId?: string; channel?: NotificationChannel; dryRun: boolean } => {
    if (!isPlainObject(raw)) {
      throw new NotificationsValidationError("Request body must be a plain JSON object.");
    }
    assertCleanBodyKeys(raw, ALLOWED_TEST_BODY_KEYS, "POST /api/notifications/test body", homeDir);

    let ruleId: string | undefined;
    if (raw.ruleId !== undefined) {
      if (typeof raw.ruleId !== "string") {
        throw new NotificationsValidationError("Field 'ruleId' must be a string.");
      }
      ruleId = assertSafeNotificationRuleId(raw.ruleId, homeDir);
    }

    let channel: NotificationChannel | undefined;
    if (raw.channel !== undefined) {
      if (
        typeof raw.channel !== "string" ||
        !VALID_NOTIFICATION_CHANNELS.has(raw.channel as NotificationChannel)
      ) {
        throw new NotificationsValidationError("Field 'channel' must be one of: macos, webhook.");
      }
      channel = raw.channel as NotificationChannel;
    }

    if (raw.dryRun !== undefined && typeof raw.dryRun !== "boolean") {
      throw new NotificationsValidationError("Field 'dryRun' must be a boolean.");
    }

    return {
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(channel !== undefined ? { channel } : {}),
      dryRun: raw.dryRun === true,
    };
  };

  const requireAdminAuthorized = (
    req: IncomingMessage,
    res: ServerResponse,
    helpers: NotificationsHttpHelpers,
  ): boolean => {
    try {
      helpers.assertAdminAuthorized(req);
      return true;
    } catch (err) {
      const status =
        typeof (err as { statusCode?: unknown })?.statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 403;
      const msg =
        status < 500
          ? safeErrorText(err, undefined, "Admin authorization required.")
          : "Internal server error.";
      helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
      return false;
    }
  };

  return {
    async onAlertTransitions(
      transitions: readonly QuotaAlertTransitionEvent[],
      nowMs?: number,
    ): Promise<void> {
      if (closed || !Array.isArray(transitions) || transitions.length === 0) return;
      const atMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : nowFn();
      const events: PendingDispatchEvent[] = [];

      for (const transition of transitions) {
        if (!transition || !transition.shouldNotify || !transition.alert) continue;
        const alert = transition.alert;
        if (!VALID_NOTIFICATION_EVENT_KINDS.has(alert.kind as NotificationEventKind)) {
          continue;
        }
        const eventType = alert.kind as NotificationEventKind;
        const isGuardrail =
          eventType === "guardrail_soft_budget" || eventType === "guardrail_hard_budget";
        let budgetPct: number | undefined;
        if (isGuardrail && typeof alert.message === "string") {
          const pctMatch = /(\d+(?:\.\d+)?)%/.exec(alert.message);
          if (pctMatch?.[1]) {
            const parsed = Number(pctMatch[1]);
            if (Number.isFinite(parsed) && parsed >= 0) {
              budgetPct = parsed;
            }
          }
        }
        events.push({
          episodeKey:
            alert.episodeKey ||
            `${alert.accountId}:${alert.poolId ?? "default"}:${alert.windowKind}`,
          event: {
            eventType,
            severity: alert.severity,
            safeAccountId: alert.accountId,
            provider: alert.provider,
            poolId: alert.poolId,
            windowKind: alert.windowKind,
            remainingPercent: alert.remainingPercent,
            hoursUntilReset: alert.hoursUntilReset,
            ...(budgetPct !== undefined ? { budgetPct } : {}),
            recommendedCommand: isGuardrail ? "headrace guardrails status" : "headrace alerts",
            timestamp: transition.timestamp || new Date(atMs).toISOString(),
          },
        });
      }

      if (events.length === 0) return;
      await trackWork(() => dispatchEvents(events, atMs));
    },

    async onAutopilotTick(tickResult: AutopilotTickResult, nowMs?: number): Promise<void> {
      if (closed || !tickResult) return;
      const atMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : nowFn();

      let config: ReturnType<typeof loadNotificationsConfig>;
      try {
        config = loadNotificationsConfig(deps.store, homeDir);
      } catch {
        return;
      }
      if (!config.enabled || config.rules.length === 0) return;

      const events: PendingDispatchEvent[] = [];
      const emittedWindows = new Set<string>();

      for (const t of tickResult.resetTransitions ?? []) {
        if (!t || typeof t.key !== "string") continue;
        const transitionKey = `${t.key}:${t.currentResetsAt || t.detectedAt}`;
        const windowKey = `${t.accountId}:${t.poolId ?? "default"}:${t.kind}`;
        if (seenAutopilotTransitions.has(transitionKey)) continue;
        seenAutopilotTransitions.add(transitionKey);
        trimSetToMax(seenAutopilotTransitions, MAX_TRACKED_TRANSITION_ENTRIES);
        emittedWindows.add(windowKey);
        prevAutopilotActionByWindow.set(windowKey, "heavy_swarm_open");
        trimMapToMax(prevAutopilotActionByWindow, MAX_TRACKED_TRANSITION_ENTRIES);

        events.push({
          episodeKey: `autopilot:${windowKey}`,
          event: {
            eventType: "autopilot_window_open",
            severity: "info",
            safeAccountId: t.accountId,
            provider: t.provider,
            poolId: t.poolId,
            windowKind: t.kind,
            remainingPercent: t.currentRemainingPct,
            recommendedCommand: "headrace autopilot status",
            timestamp: t.detectedAt || new Date(atMs).toISOString(),
          },
        });
      }

      for (const rec of tickResult.recommendations ?? []) {
        if (!rec || typeof rec.accountId !== "string") continue;
        const windowKey = `${rec.accountId}:${rec.poolId ?? "default"}:${rec.windowKind}`;
        const prevAction = prevAutopilotActionByWindow.get(windowKey);
        prevAutopilotActionByWindow.set(windowKey, rec.action);
        trimMapToMax(prevAutopilotActionByWindow, MAX_TRACKED_TRANSITION_ENTRIES);

        if (
          rec.action === "heavy_swarm_open" &&
          prevAction !== "heavy_swarm_open" &&
          !emittedWindows.has(windowKey)
        ) {
          emittedWindows.add(windowKey);
          events.push({
            episodeKey: `autopilot:${windowKey}`,
            event: {
              eventType: "autopilot_window_open",
              severity: "info",
              safeAccountId: rec.accountId,
              provider: rec.provider,
              poolId: rec.poolId,
              windowKind: rec.windowKind,
              remainingPercent: rec.remainingPct,
              recommendedCommand: "headrace autopilot status",
              timestamp: tickResult.capturedAt || new Date(atMs).toISOString(),
            },
          });
        }
      }

      if (events.length === 0) return;
      await trackWork(() => dispatchEvents(events, atMs));
    },

    async onAuthHealthSnapshot(report: AuthHealthSupervisorReport, nowMs?: number): Promise<void> {
      if (closed || !report || !Array.isArray(report.entries)) return;
      const atMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : nowFn();

      let config: ReturnType<typeof loadNotificationsConfig>;
      try {
        config = loadNotificationsConfig(deps.store, homeDir);
      } catch {
        return;
      }
      if (!config.enabled || config.rules.length === 0) return;

      const events: PendingDispatchEvent[] = [];

      for (const entry of report.entries) {
        if (!entry || typeof entry.accountId !== "string") continue;
        const prevStatus = prevAuthStatusByAccount.get(entry.accountId);
        prevAuthStatusByAccount.set(entry.accountId, entry.status);
        trimMapToMax(prevAuthStatusByAccount, MAX_TRACKED_TRANSITION_ENTRIES);

        if (entry.status === "auth_expired" && prevStatus !== "auth_expired") {
          events.push({
            episodeKey: `auth:${entry.accountId}:expired`,
            event: {
              eventType: "auth_expired",
              severity: "critical",
              safeAccountId: entry.accountId,
              provider: entry.provider,
              recommendedCommand: "headrace auth guide",
              timestamp: report.capturedAt || new Date(atMs).toISOString(),
            },
          });
        } else if (entry.status === "expiring_soon" && prevStatus !== "expiring_soon") {
          events.push({
            episodeKey: `auth:${entry.accountId}:expiring_soon`,
            event: {
              eventType: "auth_expiring_soon",
              severity: "warning",
              safeAccountId: entry.accountId,
              provider: entry.provider,
              recommendedCommand: "headrace auth status",
              timestamp: report.capturedAt || new Date(atMs).toISOString(),
            },
          });
        }
      }

      if (events.length === 0) return;
      await trackWork(() => dispatchEvents(events, atMs));
    },

    async handleHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      helpers: NotificationsHttpHelpers,
    ): Promise<boolean> {
      const pathname = url.pathname;
      if (pathname !== NOTIFICATIONS_BASE_PATH && !pathname.startsWith(NOTIFICATIONS_PREFIX)) {
        return false;
      }

      const method = (req.method ?? "GET").toUpperCase();

      // Exact collection/config route: GET / PUT /api/notifications
      if (pathname === NOTIFICATIONS_BASE_PATH) {
        if (method !== "GET" && method !== "PUT") {
          sendMethodNotAllowed(res, helpers, method, NOTIFICATIONS_BASE_PATH, "GET, PUT");
          return true;
        }

        if (method === "GET") {
          const qp = validateEmptyQueryParams(url, req.url, homeDir);
          if (!qp.ok) {
            helpers.sendJson(
              res,
              400,
              { error: scrubNotificationText(qp.error, homeDir) },
              SAFE_HEADERS,
            );
            return true;
          }

          try {
            const atMs = nowFn();
            const config = loadNotificationsConfig(deps.store, homeDir);
            const state = loadNotificationsState(deps.store, homeDir);
            const safeConfig = projectSafeNotificationsConfig(config, homeDir);
            const recentDeliveries = state.recentDeliveries
              .slice(0, MAX_RECENT_DELIVERIES)
              .map((r) => projectSafeNotificationReceipt(r, homeDir));
            const summary = computeNotificationsSummary(safeConfig, state, {
              nowMs: atMs,
              legacyEnvActive,
            });
            helpers.sendJson(
              res,
              200,
              {
                config: safeConfig,
                recentDeliveries,
                summary,
              },
              SAFE_HEADERS,
            );
          } catch {
            helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
          }
          return true;
        }

        // PUT /api/notifications: PRE-PARSE admin authorization BEFORE query/body parsing!
        if (!requireAdminAuthorized(req, res, helpers)) {
          return true;
        }

        const qp = validateEmptyQueryParams(url, req.url, homeDir);
        if (!qp.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubNotificationText(qp.error, homeDir) },
            SAFE_HEADERS,
          );
          return true;
        }
        if (closed) {
          helpers.sendJson(res, 503, { error: "Notifications service is closed." }, SAFE_HEADERS);
          return true;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await helpers.readJsonBody(req);
        } catch (err) {
          const status =
            typeof (err as { statusCode?: unknown })?.statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 400;
          const msg =
            status < 500
              ? safeErrorText(err, undefined, "Invalid JSON body.")
              : "Internal server error.";
          helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
          return true;
        }
        if (closed) {
          helpers.sendJson(res, 503, { error: "Notifications service is closed." }, SAFE_HEADERS);
          return true;
        }

        let parsedPut: ReturnType<typeof parsePutBody>;
        try {
          parsedPut = parsePutBody(rawBody);
        } catch (err) {
          if (err instanceof NotificationsValidationError) {
            helpers.sendJson(res, 400, { error: safeErrorText(err) }, SAFE_HEADERS);
            return true;
          }
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
          return true;
        }

        try {
          const atMs = nowFn();
          const saved = await trackWork(() =>
            saveNotificationsConfig(deps.store, parsedPut.patch, {
              mode: parsedPut.mode,
              nowMs: atMs,
              homeDir,
            }),
          );
          const state = loadNotificationsState(deps.store, homeDir);
          const safeConfig = projectSafeNotificationsConfig(saved, homeDir);
          const summary = computeNotificationsSummary(safeConfig, state, {
            nowMs: atMs,
            legacyEnvActive,
          });
          helpers.sendJson(
            res,
            200,
            {
              config: safeConfig,
              summary,
            },
            SAFE_HEADERS,
          );
        } catch (err) {
          if (err instanceof NotificationsValidationError) {
            helpers.sendJson(res, 400, { error: safeErrorText(err) }, SAFE_HEADERS);
            return true;
          }
          if (err instanceof NotificationsConflictError) {
            helpers.sendJson(res, 409, { error: safeErrorText(err) }, SAFE_HEADERS);
            return true;
          }
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
        }
        return true;
      }

      // Test dispatch route: POST /api/notifications/test
      if (pathname === NOTIFICATIONS_TEST_PATH) {
        if (method !== "POST") {
          sendMethodNotAllowed(res, helpers, method, NOTIFICATIONS_TEST_PATH, "POST");
          return true;
        }

        // PRE-PARSE admin authorization BEFORE query/body parsing!
        if (!requireAdminAuthorized(req, res, helpers)) {
          return true;
        }

        const qp = validateEmptyQueryParams(url, req.url, homeDir);
        if (!qp.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubNotificationText(qp.error, homeDir) },
            SAFE_HEADERS,
          );
          return true;
        }
        if (closed) {
          helpers.sendJson(res, 503, { error: "Notifications service is closed." }, SAFE_HEADERS);
          return true;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await helpers.readJsonBody(req);
        } catch (err) {
          const status =
            typeof (err as { statusCode?: unknown })?.statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 400;
          const msg =
            status < 500
              ? safeErrorText(err, undefined, "Invalid JSON body.")
              : "Internal server error.";
          helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
          return true;
        }
        if (closed) {
          helpers.sendJson(res, 503, { error: "Notifications service is closed." }, SAFE_HEADERS);
          return true;
        }

        let parsedTest: ReturnType<typeof parseTestBody>;
        try {
          parsedTest = parseTestBody(rawBody);
        } catch (err) {
          if (err instanceof NotificationsValidationError) {
            helpers.sendJson(res, 400, { error: safeErrorText(err) }, SAFE_HEADERS);
            return true;
          }
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
          return true;
        }

        try {
          const atMs = nowFn();
          const config = loadNotificationsConfig(deps.store, homeDir);

          let targetRules: NotificationRule[] = [];
          if (parsedTest.ruleId !== undefined) {
            const match = config.rules.find((r) => r.id === parsedTest.ruleId);
            if (!match) {
              throw new NotificationsNotFoundError(
                `Notification rule '${parsedTest.ruleId}' not found.`,
              );
            }
            if (parsedTest.channel !== undefined && match.channel !== parsedTest.channel) {
              throw new NotificationsValidationError(
                `Supplied channel '${parsedTest.channel}' does not match rule '${match.id}' channel '${match.channel}'.`,
              );
            }
            targetRules = [match];
          } else if (parsedTest.channel !== undefined) {
            const matching = config.rules.filter((r) => r.channel === parsedTest.channel);
            const enabledMatching = matching.filter((r) => r.enabled);
            if (enabledMatching.length > 0) {
              targetRules = enabledMatching;
            } else if (matching.length > 0) {
              targetRules = matching;
            } else if (parsedTest.channel === "macos") {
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
              throw new NotificationsValidationError(
                "No webhook notification rule is configured to test.",
              );
            }
          } else {
            const enabledRules = config.rules.filter((r) => r.enabled);
            if (enabledRules.length > 0) {
              targetRules = enabledRules;
            } else if (config.rules.length > 0) {
              targetRules = config.rules;
            } else {
              throw new NotificationsValidationError(
                "No notification rules are configured. Add a rule or specify channel 'macos'.",
              );
            }
          }

          const receipts = await trackWork(async () => {
            const results: NotificationDeliveryReceipt[] = [];
            for (const rule of targetRules) {
              if (closed) break;
              const r = await deliverSingleRule({
                rule,
                allowedWebhookHosts: config.allowedWebhookHosts,
                rateLimitPerMinute: config.rateLimitPerMinute,
                event: {
                  eventType: "test",
                  severity: "info",
                  timestamp: new Date(atMs).toISOString(),
                },
                episodeKey: `test:${rule.id}`,
                atMs,
                dryRun: parsedTest.dryRun,
              });
              results.push(r);
            }
            if (!parsedTest.dryRun && results.length > 0 && !closed) {
              await recordNotificationDeliveries(deps.store, results, [], {
                nowMs: atMs,
                homeDir,
              });
            }
            return results;
          });

          const deliveredCount = receipts.filter((r) => r.outcome === "sent").length;
          const failedCount = receipts.filter((r) => r.outcome === "failed").length;
          const suppressedCount = receipts.filter((r) =>
            r.outcome.startsWith("suppressed_"),
          ).length;

          helpers.sendJson(
            res,
            200,
            {
              dryRun: parsedTest.dryRun,
              deliveredCount,
              failedCount,
              suppressedCount,
              receipt: receipts[0] ?? null,
              receipts,
            },
            SAFE_HEADERS,
          );
        } catch (err) {
          if (err instanceof NotificationsNotFoundError) {
            helpers.sendJson(res, 404, { error: safeErrorText(err) }, SAFE_HEADERS);
            return true;
          }
          if (err instanceof NotificationsValidationError) {
            helpers.sendJson(res, 400, { error: safeErrorText(err) }, SAFE_HEADERS);
            return true;
          }
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
        }
        return true;
      }

      // Intercept ALL unknown subpaths under /api/notifications/* with static scrubbed 404 + SAFE_HEADERS
      helpers.sendJson(res, 404, { error: "Not found." }, SAFE_HEADERS);
      return true;
    },

    async close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      for (const controller of activeAborts) {
        try {
          controller.abort();
        } catch {
          // Ignore abort errors.
        }
      }
      activeAborts.clear();
      closePromise = (async () => {
        while (pendingWork.size > 0) {
          await Promise.allSettled([...pendingWork]);
        }
      })();
      return closePromise;
    },
  };
}
