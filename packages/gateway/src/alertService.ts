import { execFile } from "node:child_process";
import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AccountRecord,
  type AlertEvaluationResult,
  type AlertListFilter,
  type AlertsSummary,
  type GuardrailCurrentSpend,
  type GuardrailsConfig,
  type HeadraceStore,
  type PoolRunwayReport,
  QuotaAlertEngine,
  type QuotaAlertRecord,
  type QuotaAlertSeverity,
  type QuotaAlertThresholdOverrides,
  type QuotaAlertThresholds,
  type QuotaAlertTransitionEvent,
  type SafeAlertsPayload,
  assertSafeAlertId,
  computeCurrentSpendFromStore,
  computePoolRunwayReport,
  loadGuardrailsConfig,
  normalizeAlertSeverityFilter,
  projectSafeAlertRecord,
  redactLocalPathsInTelemetryText,
  redactPotentialSecrets,
  resolveAlertThresholds,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import { httpError } from "./httpError.js";

export const MAX_ALERT_SSE_SUBSCRIBERS = 64;
export const MAX_ALERT_SSE_BUFFER_BYTES = 256 * 1024; // 256 KiB per-subscriber backpressure cap
export const ALERT_SSE_HEARTBEAT_MS = 15_000;
export const ALERT_SSE_RING_LIMIT = 200;
export const ALERT_WEBHOOK_TIMEOUT_MS = 5_000;
export const ALERT_WEBHOOK_RATE_LIMIT_MAX = 10;
export const ALERT_WEBHOOK_RATE_LIMIT_WINDOW_MS = 60_000;
export const MACOS_OSASCRIPT_PATH = "/usr/bin/osascript";
export const MACOS_OSASCRIPT_TIMEOUT_MS = 3_000;
export const MACOS_NOTIFICATION_MAX_ARG_CHARS = 160;

const VALID_ALERT_LIST_STATUSES = new Set(["open", "active", "acknowledged", "resolved", "all"]);
const VALID_MCP_ALERT_ACTIONS = new Set(["list", "evaluate", "ack", "ack_all"]);
const ALLOWED_ALERT_LIST_QUERY_KEYS: ReadonlySet<string> = new Set(["status", "severity", "limit"]);
const ALLOWED_ALERT_EVENTS_QUERY_KEYS: ReadonlySet<string> = new Set(["sinceSeq"]);
const EMPTY_ALERT_QUERY_KEYS: ReadonlySet<string> = new Set();
const FORBIDDEN_ALERT_QUERY_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "outpath",
  "headracehome",
  "__proto__",
  "constructor",
  "prototype",
]);
const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^/\s"'`<>|;:,)]+/g;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>|;:,)]+/gi;
const HEADRACE_TOKEN_REGEX = /\bhr(?:gw)?_[A-Za-z0-9_-]{6,}\b/gi;
const LONG_HEX_TOKEN_REGEX = /\b[0-9a-f]{32,}\b/gi;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ST_8BIT = String.fromCharCode(0x9c);
const OSC_8BIT = String.fromCharCode(0x9d);
const CSI_8BIT = String.fromCharCode(0x9b);
const ST_START_8BIT = `${String.fromCharCode(0x90)}${String.fromCharCode(0x98)}${String.fromCharCode(0x9e)}${String.fromCharCode(0x9f)}`;

// Full 7-bit + 8-bit C1 ANSI sequence strippers (OSC, DCS/SOS/PM/APC, CSI, 2-byte Fe ESC).
const ANSI_7BIT_OSC_REGEX = new RegExp(
  `${ESC}\\][^${BEL}${ESC}${ST_8BIT}]*(?:${BEL}|${ST_8BIT}|${ESC}\\\\)`,
  "g",
);
const ANSI_8BIT_OSC_REGEX = new RegExp(
  `${OSC_8BIT}[^${BEL}${ST_8BIT}${ESC}]*(?:${BEL}|${ST_8BIT}|${ESC}\\\\)`,
  "g",
);
const ANSI_7BIT_ST_REGEX = new RegExp(
  `${ESC}[PX^_][^${ESC}${ST_8BIT}]*(?:${ESC}\\\\|${ST_8BIT})`,
  "g",
);
const ANSI_8BIT_ST_REGEX = new RegExp(
  `[${ST_START_8BIT}][^${ST_8BIT}${ESC}]*(?:${ST_8BIT}|${ESC}\\\\)`,
  "g",
);
const ANSI_7BIT_CSI_REGEX = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");
const ANSI_8BIT_CSI_REGEX = new RegExp(`${CSI_8BIT}[0-?]*[ -/]*[@-~]`, "g");
const ANSI_7BIT_ESC_REGEX = new RegExp(`${ESC}[@-Z\\\\-_]`, "g");
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { shell?: boolean; timeout?: number; windowsHide?: boolean },
  callback: (error: Error | null, stdout?: string, stderr?: string) => void,
) => unknown;

export interface AlertSseEventRecord {
  seq: number;
  type: QuotaAlertTransitionEvent["type"];
  timestamp: string;
  alert: QuotaAlertRecord;
  previousAlertId?: string;
  previousKind?: QuotaAlertRecord["kind"];
}

export type DnsLookupAllLike = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<readonly LookupAddress[]>;

export interface AlertServiceDeps {
  store: HeadraceStore;
  getRunwayReport?: (nowMs?: number) => Promise<PoolRunwayReport> | PoolRunwayReport;
  getAccounts?: () => readonly AccountRecord[];
  getGuardrailsConfig?: () => GuardrailsConfig;
  getCurrentSpend?: (nowMs?: number) => GuardrailCurrentSpend;
  thresholds?: QuotaAlertThresholdOverrides;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
  enableMacOsNotifications?: boolean;
  webhookUrl?: string;
  execFileImpl?: ExecFileLike;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupAllLike;
  platform?: NodeJS.Platform;
  maxSseSubscribers?: number;
  maxSseBufferBytes?: number;
  sseHeartbeatMs?: number;
  sseRingLimit?: number;
  homeDir?: string;
  onNotifierError?: (channel: "macos" | "webhook", message: string) => void;
  onNotifyTransitions?: (
    transitions: readonly QuotaAlertTransitionEvent[],
    nowMs: number,
  ) => Promise<void> | void;
}

export interface AlertsHttpRouteHelpers {
  sendJson: (res: ServerResponse, statusCode: number, body: unknown) => void;
  readJsonBody?: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export interface AlertService {
  evaluateNow(
    runway?: PoolRunwayReport,
    accounts?: readonly AccountRecord[],
    options?: { nowMs?: number; thresholds?: QuotaAlertThresholdOverrides },
  ): Promise<AlertEvaluationResult>;
  listAlerts(filter?: AlertListFilter): SafeAlertsPayload;
  ackAlert(
    id: string,
    nowMs?: number,
  ): {
    found: boolean;
    changed: boolean;
    alert?: QuotaAlertRecord;
    summary: AlertsSummary;
  };
  ackAll(nowMs?: number): {
    acknowledgedCount: number;
    summary: AlertsSummary;
  };
  getThresholds(): QuotaAlertThresholds;
  getEventRing(): readonly AlertSseEventRecord[];
  getSubscriberCount(): number;
  flushNotifications(): Promise<void>;
  handleSseRequest(req: IncomingMessage, res: ServerResponse, url: URL): void;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: AlertsHttpRouteHelpers,
  ): Promise<boolean>;
  close(): void;
}

function stripAsciiControlChars(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  const withoutAnsi = raw
    .replace(ANSI_7BIT_OSC_REGEX, "")
    .replace(ANSI_8BIT_OSC_REGEX, "")
    .replace(ANSI_7BIT_ST_REGEX, "")
    .replace(ANSI_8BIT_ST_REGEX, "")
    .replace(ANSI_7BIT_CSI_REGEX, "")
    .replace(ANSI_8BIT_CSI_REGEX, "")
    .replace(ANSI_7BIT_ESC_REGEX, "");
  let out = "";
  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    } else if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
      out += withoutAnsi[i];
    }
  }
  return out;
}

/**
 * Scrubs paths, secrets, PII, and all 7-bit/8-bit ANSI & control characters and caps length to 160 chars
 * before passing values to macOS `osascript` exclusively via `on run argv` positional args.
 */
export function sanitizeMacOsNotificationArg(raw: string, homeDir?: string): string {
  if (typeof raw !== "string" || !raw) return "";
  const noCtl = stripAsciiControlChars(raw)
    .replace(FILE_URI_REGEX, "[redacted-path]")
    .replace(POSIX_HOME_PATH_REGEX, "~")
    .replace(WINDOWS_HOME_PATH_REGEX, "~");
  const cleaned = scrubSensitiveTelemetryText(
    redactPotentialSecrets(redactLocalPathsInTelemetryText(noCtl, homeDir)),
  )
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(LONG_HEX_TOKEN_REGEX, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, MACOS_NOTIFICATION_MAX_ARG_CHARS);
}

function sanitizeQueryTokenForError(raw: string): string {
  return sanitizeMacOsNotificationArg(raw).slice(0, 48) || "(invalid)";
}

function assertSafeAlertQueryParams(url: URL, allowedKeys: ReadonlySet<string>): void {
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery.length > 0) {
    for (const segment of rawQuery.split("&")) {
      if (!segment) {
        if (allowedKeys.size === 0) {
          throw httpError(400, "Query parameters are not allowed on this endpoint.");
        }
        throw httpError(400, "Malformed empty query parameter segment.");
      }
      const eqIdx = segment.indexOf("=");
      const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment;
      const rawVal = eqIdx >= 0 ? segment.slice(eqIdx + 1) : undefined;
      try {
        decodeURIComponent(rawKey.replace(/\+/g, " "));
        if (rawVal !== undefined) {
          decodeURIComponent(rawVal.replace(/\+/g, " "));
        }
      } catch {
        throw httpError(400, "Malformed percent-encoding in query parameter.");
      }
    }
  }

  const seenExact = new Set<string>();
  const seenLower = new Set<string>();
  for (const key of url.searchParams.keys()) {
    const lower = key.trim().toLowerCase();
    const safeKey = sanitizeQueryTokenForError(key);
    if (FORBIDDEN_ALERT_QUERY_KEYS.has(lower)) {
      throw httpError(400, `Forbidden query parameter '${safeKey}'.`);
    }
    if (seenExact.has(key) || url.searchParams.getAll(key).length > 1) {
      throw httpError(400, `Duplicate query parameter '${safeKey}' is not allowed.`);
    }
    if (seenLower.has(lower)) {
      throw httpError(400, `Duplicate query parameter '${safeKey}' (case variant) is not allowed.`);
    }
    seenExact.add(key);
    seenLower.add(lower);
    if (!allowedKeys.has(key)) {
      if (allowedKeys.size === 0) {
        throw httpError(400, `Query parameter '${safeKey}' is not allowed on this endpoint.`);
      }
      throw httpError(
        400,
        `Unknown query parameter '${safeKey}'. Allowed parameters: ${[...allowedKeys].join(", ")}.`,
      );
    }
  }
}

function applySecurityHeaders(res: ServerResponse, allow?: string): void {
  if (typeof res.setHeader !== "function") return;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (allow) {
    res.setHeader("Allow", allow);
  }
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const o0 = Number(m[1]);
  const o1 = Number(m[2]);
  const o2 = Number(m[3]);
  const o3 = Number(m[4]);
  if (
    !Number.isInteger(o0) ||
    !Number.isInteger(o1) ||
    !Number.isInteger(o2) ||
    !Number.isInteger(o3) ||
    o0 < 0 ||
    o0 > 255 ||
    o1 < 0 ||
    o1 > 255 ||
    o2 < 0 ||
    o2 > 255 ||
    o3 < 0 ||
    o3 > 255
  ) {
    return null;
  }
  return [o0, o1, o2, o3];
}

function isBlockedPrivateOrMetadataIpv4(
  octets: readonly [number, number, number, number],
): boolean {
  const [a, b] = octets;
  // Allow 127.0.0.1 loopback (validated separately as loopback); block non-loopback private/metadata.
  if (a === 127) return false;
  // 0.0.0.0/8 (unspecified / "this host")
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 169.254.0.0/16 (link-local & cloud IMDS 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (benchmarking / internal)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  if (a >= 224) return true;
  return false;
}

function extractMappedIpv4FromIpv6(
  hostNoBrackets: string,
): [number, number, number, number] | null {
  const lower = hostNoBrackets.toLowerCase();
  const dottedMatch = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (dottedMatch?.[1]) {
    return parseIpv4Octets(dottedMatch[1]);
  }
  const hexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexMatch?.[1] && hexMatch[2]) {
    const hi = Number.parseInt(hexMatch[1], 16);
    const lo = Number.parseInt(hexMatch[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

function isBlockedPrivateOrMetadataIpv6(hostNoBrackets: string): boolean {
  const lower = (hostNoBrackets.toLowerCase().split("%")[0] ?? "").trim();
  if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return false;
  if (lower === "::" || lower === "0:0:0:0:0:0:0:0") return true;
  const mappedV4 = extractMappedIpv4FromIpv6(lower);
  if (mappedV4) {
    // Reject all IPv4-mapped IPv6 literals to eliminate dual-stack SSRF parser ambiguity.
    return true;
  }
  // IPv4-translated (::ffff:0:0/96, RFC 2765)
  if (lower.startsWith("::ffff:0:") || lower.startsWith("0:0:0:0:ffff:0:")) return true;
  // IPv4-compatible IPv6 literals (::a.b.c.d or ::xxxx:yyyy or compressed ::xxxx)
  if (/^::\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?$/.test(lower)) return true;
  // NAT64 well-known & local-use prefixes (64:ff9b::/96, 64:ff9b:1::/48)
  if (/^(?:00)?64:ff9b:/.test(lower)) return true;
  // 6to4 transition prefix (2002::/16)
  if (lower.startsWith("2002:")) return true;
  // Discard-only prefix (100::/64, RFC 6666)
  if (/^(?:0)?100:(?::|0:0:0:)/.test(lower)) return true;
  // Unique local addresses fc00::/7 (includes AWS IPv6 IMDS fd00:ec2::254)
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;
  // Link-local fe80::/10
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;
  // Multicast ff00::/8
  if (/^ff[0-9a-f]{2}:/.test(lower)) return true;
  return false;
}

function isBlockedResolvedIp(rawAddress: string): boolean {
  const addr = rawAddress
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!addr) return true;
  const v4 = parseIpv4Octets(addr);
  if (v4) {
    if (v4[0] === 127) return true;
    return isBlockedPrivateOrMetadataIpv4(v4);
  }
  if (addr.includes(":")) {
    const noZone = addr.split("%")[0] ?? "";
    if (noZone === "::1" || noZone === "0:0:0:0:0:0:0:1") return true;
    return isBlockedPrivateOrMetadataIpv6(noZone);
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates an alert webhook URL against SSRF, credential embedding, insecure non-loopback HTTP,
 * cloud metadata hosts, and RFC1918/link-local/ULA/transition private IP ranges.
 */
export function validateAlertWebhookUrl(rawUrl: string): URL {
  const parsed = validateUpstreamBaseUrl(rawUrl.trim());
  const hostLower = parsed.hostname.toLowerCase();
  const rawBare =
    hostLower.startsWith("[") && hostLower.endsWith("]") ? hostLower.slice(1, -1) : hostLower;
  const bareHost = rawBare.replace(/\.+$/, "");

  if (
    !bareHost ||
    METADATA_HOSTNAMES.has(bareHost) ||
    bareHost.endsWith(".internal") ||
    bareHost.endsWith(".local")
  ) {
    throw new Error(`Refusing alert webhook to blocked metadata/internal host '${bareHost}'.`);
  }

  if (LOOPBACK_HOSTS.has(hostLower) || bareHost === "::1") {
    return parsed;
  }

  const v4 = parseIpv4Octets(bareHost);
  if (v4) {
    if (v4[0] === 127) {
      // Only canonical 127.0.0.1 is allowed by LOOPBACK_HOSTS; reject other 127.x.y.z ambiguity.
      throw new Error(`Refusing alert webhook to non-canonical loopback address '${bareHost}'.`);
    }
    if (isBlockedPrivateOrMetadataIpv4(v4)) {
      throw new Error(
        `Refusing alert webhook to private, link-local, or metadata IP '${bareHost}'.`,
      );
    }
    return parsed;
  }

  if (bareHost.includes(":")) {
    if (isBlockedPrivateOrMetadataIpv6(bareHost)) {
      throw new Error(
        `Refusing alert webhook to private, link-local, or metadata IPv6 '${bareHost}'.`,
      );
    }
    return parsed;
  }

  return parsed;
}

interface AlertSseSubscriber {
  res: ServerResponse;
}

/**
 * Builds the Gateway Alert Service: stateful evaluation over `PoolRunwayReport`,
 * bounded SSE event hub with `Last-Event-ID` replay & backpressure eviction,
 * opt-in injection-proof macOS `osascript` notifications, and opt-in SSRF-hardened webhooks.
 */
export function createAlertService(deps: AlertServiceDeps): AlertService {
  const env = deps.env ?? process.env;
  const nowFn = deps.nowMs ?? (() => Date.now());
  const platform = deps.platform ?? process.platform;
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
  const usingRealFetch = deps.fetchImpl === undefined || deps.fetchImpl === fetch;
  const lookupFn: DnsLookupAllLike | null =
    deps.lookupImpl ?? (usingRealFetch ? (host, opts) => dnsLookup(host, opts) : null);
  const homeDir = deps.homeDir ?? deps.store.homeDir;

  const maxSubscribers = deps.maxSseSubscribers ?? MAX_ALERT_SSE_SUBSCRIBERS;
  const maxBufferBytes = deps.maxSseBufferBytes ?? MAX_ALERT_SSE_BUFFER_BYTES;
  const heartbeatMs = deps.sseHeartbeatMs ?? ALERT_SSE_HEARTBEAT_MS;
  const ringLimit = deps.sseRingLimit ?? ALERT_SSE_RING_LIMIT;

  const engine = new QuotaAlertEngine({
    store: deps.store,
    thresholds: deps.thresholds,
    env,
    homeDir,
  });

  const macOsNotifyEnabled =
    platform === "darwin" &&
    (deps.enableMacOsNotifications === true ||
      (deps.enableMacOsNotifications === undefined &&
        env.HEADRACE_NOTIFY_MACOS === "1" &&
        !env.VITEST));

  const rawWebhookUrl = (deps.webhookUrl ?? env.HEADRACE_ALERT_WEBHOOK_URL ?? "").trim();
  let validatedWebhookUrl: URL | null = null;
  if (rawWebhookUrl) {
    validatedWebhookUrl = validateAlertWebhookUrl(rawWebhookUrl);
  }

  let closing = false;
  let seqCounter = 0;
  const eventRing: AlertSseEventRecord[] = [];
  const subscribers = new Set<AlertSseSubscriber>();
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  const pendingNotifications = new Set<Promise<void>>();
  const activeWebhookAborts = new Set<AbortController>();
  const webhookBucketTimestamps: number[] = [];

  const dropSubscriber = (sub: AlertSseSubscriber, destroy = false): void => {
    subscribers.delete(sub);
    if (destroy) {
      try {
        sub.res.destroy();
      } catch {
        // Ignore teardown errors.
      }
    }
    if (subscribers.size === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const safeWriteSse = (sub: AlertSseSubscriber, chunk: string): boolean => {
    if (sub.res.writableEnded || sub.res.destroyed) {
      dropSubscriber(sub);
      return false;
    }
    if (sub.res.writableLength > maxBufferBytes) {
      // Evict slow/stalled SSE consumers so write buffering can never OOM the gateway.
      dropSubscriber(sub, true);
      return false;
    }
    try {
      sub.res.write(chunk);
      return true;
    } catch {
      dropSubscriber(sub, true);
      return false;
    }
  };

  const ensureHeartbeat = (): void => {
    if (heartbeatTimer || subscribers.size === 0 || heartbeatMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      for (const sub of [...subscribers]) {
        safeWriteSse(sub, ": keepalive\n\n");
      }
    }, heartbeatMs);
    heartbeatTimer.unref();
  };

  const emitTransitionSse = (transition: QuotaAlertTransitionEvent): AlertSseEventRecord => {
    seqCounter += 1;
    const safeAlert = projectSafeAlertRecord(transition.alert, homeDir);
    const record: AlertSseEventRecord = {
      seq: seqCounter,
      type: transition.type,
      timestamp: transition.timestamp,
      alert: safeAlert,
      ...(transition.previousAlertId ? { previousAlertId: transition.previousAlertId } : {}),
      ...(transition.previousKind ? { previousKind: transition.previousKind } : {}),
    };
    eventRing.push(record);
    if (eventRing.length > ringLimit) {
      eventRing.splice(0, eventRing.length - ringLimit);
    }
    if (subscribers.size > 0) {
      const frame = `id: ${record.seq}\nevent: ${record.type}\ndata: ${JSON.stringify(record)}\n\n`;
      for (const sub of [...subscribers]) {
        safeWriteSse(sub, frame);
      }
    }
    return record;
  };

  const reportNotifierError = (channel: "macos" | "webhook", err: unknown): void => {
    let rawMsg = err instanceof Error ? err.message : String(err);
    if (validatedWebhookUrl) {
      const fullUrl = validatedWebhookUrl.toString();
      const pathAndQuery = `${validatedWebhookUrl.pathname}${validatedWebhookUrl.search}`;
      if (fullUrl) {
        rawMsg = rawMsg.split(fullUrl).join("[REDACTED_WEBHOOK_URL]");
      }
      if (pathAndQuery && pathAndQuery !== "/") {
        rawMsg = rawMsg.split(pathAndQuery).join("[REDACTED_WEBHOOK_PATH]");
      }
      if (validatedWebhookUrl.pathname && validatedWebhookUrl.pathname !== "/") {
        rawMsg = rawMsg.split(validatedWebhookUrl.pathname).join("[REDACTED_WEBHOOK_PATH]");
      }
      if (validatedWebhookUrl.search && validatedWebhookUrl.search.length > 1) {
        rawMsg = rawMsg.split(validatedWebhookUrl.search).join("[REDACTED_WEBHOOK_QUERY]");
      }
    }
    const safeMsg = scrubSensitiveTelemetryText(
      redactPotentialSecrets(
        redactLocalPathsInTelemetryText(
          stripAsciiControlChars(rawMsg).replace(FILE_URI_REGEX, "[redacted-path]"),
          homeDir,
        ),
      ),
    )
      .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
      .replace(LONG_HEX_TOKEN_REGEX, "[REDACTED]");
    deps.onNotifierError?.(channel, safeMsg);
  };

  const trackNotification = (work: Promise<void>): void => {
    pendingNotifications.add(work);
    void work.finally(() => {
      pendingNotifications.delete(work);
    });
  };

  const sendMacOsNotification = (transition: QuotaAlertTransitionEvent): Promise<void> => {
    if (!macOsNotifyEnabled || closing) return Promise.resolve();
    const safeAlert = projectSafeAlertRecord(transition.alert, homeDir);
    const safeBody = sanitizeMacOsNotificationArg(safeAlert.message, homeDir) || "Quota alert";
    const safeTitle =
      sanitizeMacOsNotificationArg(`Headrace · ${safeAlert.severity.toUpperCase()}`, homeDir) ||
      "Headrace Alert";
    const safeSubtitle = sanitizeMacOsNotificationArg(safeAlert.title, homeDir) || safeAlert.kind;

    // Strictly zero AppleScript interpolation: all untrusted text is passed after `--` as argv.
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

    return new Promise<void>((resolve) => {
      try {
        execFileFn(
          MACOS_OSASCRIPT_PATH,
          args,
          { shell: false, timeout: MACOS_OSASCRIPT_TIMEOUT_MS, windowsHide: true },
          (err) => {
            if (err) {
              reportNotifierError("macos", err);
            }
            resolve();
          },
        );
      } catch (err) {
        reportNotifierError("macos", err);
        resolve();
      }
    });
  };

  const allowWebhookSlot = (nowMs: number): boolean => {
    const cutoff = nowMs - ALERT_WEBHOOK_RATE_LIMIT_WINDOW_MS;
    while (webhookBucketTimestamps.length > 0 && (webhookBucketTimestamps[0] ?? 0) <= cutoff) {
      webhookBucketTimestamps.shift();
    }
    if (webhookBucketTimestamps.length >= ALERT_WEBHOOK_RATE_LIMIT_MAX) {
      return false;
    }
    webhookBucketTimestamps.push(nowMs);
    return true;
  };

  const sendWebhookNotification = async (
    transition: QuotaAlertTransitionEvent,
    nowMs: number,
  ): Promise<void> => {
    if (!validatedWebhookUrl || closing) return;
    if (!allowWebhookSlot(nowMs)) {
      reportNotifierError(
        "webhook",
        `Alert webhook rate-limited (${ALERT_WEBHOOK_RATE_LIMIT_MAX}/min ceiling reached).`,
      );
      return;
    }

    const hostLower = validatedWebhookUrl.hostname.toLowerCase();
    const rawBare =
      hostLower.startsWith("[") && hostLower.endsWith("]") ? hostLower.slice(1, -1) : hostLower;
    const bareHost = rawBare.replace(/\.+$/, "");
    const isLoopback = LOOPBACK_HOSTS.has(hostLower) || bareHost === "::1";
    const isIpLiteral = parseIpv4Octets(bareHost) !== null || bareHost.includes(":");

    if (lookupFn && !isLoopback && !isIpLiteral) {
      let resolved: readonly LookupAddress[];
      try {
        resolved = await lookupFn(bareHost, { all: true, verbatim: true });
      } catch (err) {
        reportNotifierError("webhook", err);
        return;
      }
      if (closing) return;
      if (!Array.isArray(resolved) || resolved.length === 0) {
        reportNotifierError(
          "webhook",
          `Refusing alert webhook: DNS lookup returned no addresses for '${bareHost}'.`,
        );
        return;
      }
      for (const entry of resolved) {
        if (!entry || typeof entry.address !== "string" || isBlockedResolvedIp(entry.address)) {
          reportNotifierError(
            "webhook",
            `Refusing alert webhook to '${bareHost}': hostname resolved to blocked private, loopback, link-local, or metadata IP.`,
          );
          return;
        }
      }
    }

    const safeAlert = projectSafeAlertRecord(transition.alert, homeDir);
    const payload = {
      source: "headrace",
      event: transition.type,
      timestamp: transition.timestamp,
      alert: safeAlert,
      ...(transition.previousAlertId ? { previousAlertId: transition.previousAlertId } : {}),
      ...(transition.previousKind ? { previousKind: transition.previousKind } : {}),
    };

    const controller = new AbortController();
    activeWebhookAborts.add(controller);
    const timer = setTimeout(() => {
      controller.abort();
    }, ALERT_WEBHOOK_TIMEOUT_MS);
    timer.unref();

    try {
      const res = await fetchFn(validatedWebhookUrl.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "headrace-alerts/1.1",
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: controller.signal,
      });
      // Always discard response body so untrusted webhook targets cannot OOM the gateway.
      try {
        await res.body?.cancel();
      } catch {
        // Ignore cancel errors.
      }
      if (!res.ok) {
        reportNotifierError("webhook", `Webhook returned HTTP ${res.status}.`);
      }
    } catch (err) {
      reportNotifierError("webhook", err);
    } finally {
      clearTimeout(timer);
      activeWebhookAborts.delete(controller);
    }
  };

  const dispatchNotifiers = (
    transitions: readonly QuotaAlertTransitionEvent[],
    nowMs: number,
  ): void => {
    if (closing) return;
    for (const transition of transitions) {
      if (!transition.shouldNotify) continue;
      if (macOsNotifyEnabled) {
        trackNotification(sendMacOsNotification(transition));
      }
      if (validatedWebhookUrl) {
        trackNotification(sendWebhookNotification(transition, nowMs));
      }
    }
  };

  const parseNonNegSeq = (raw: string | null, label: string): number | null => {
    if (raw === null || raw === "") return null;
    if (!/^\d+$/.test(raw)) {
      throw httpError(400, `${label} must be a non-negative integer.`);
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw httpError(400, `${label} must be a non-negative integer.`);
    }
    return parsed;
  };

  const service: AlertService = {
    async evaluateNow(runway, accounts, options) {
      const nowMs = options?.nowMs ?? nowFn();
      const effectiveAccounts = accounts ?? deps.getAccounts?.();
      let effectiveRunway = runway;
      if (!effectiveRunway) {
        if (deps.getRunwayReport) {
          effectiveRunway = await deps.getRunwayReport(nowMs);
        } else {
          effectiveRunway = computePoolRunwayReport({
            accounts: effectiveAccounts ?? deps.store.loadPool(),
            nowMs,
          });
        }
      }

      const guardrails = deps.getGuardrailsConfig
        ? deps.getGuardrailsConfig()
        : loadGuardrailsConfig(deps.store);
      const currentSpend = guardrails.enabled
        ? deps.getCurrentSpend
          ? deps.getCurrentSpend(nowMs)
          : computeCurrentSpendFromStore(deps.store, nowMs)
        : undefined;

      const result = engine.evaluate(effectiveRunway, {
        nowMs,
        thresholds: options?.thresholds,
        accounts: effectiveAccounts,
        guardrails,
        ...(currentSpend ? { currentSpend } : {}),
        persist: true,
      });

      for (const transition of result.transitions) {
        emitTransitionSse(transition);
      }

      if (result.notifyTransitions.length > 0) {
        dispatchNotifiers(result.notifyTransitions, nowMs);
        if (!closing && deps.onNotifyTransitions) {
          try {
            await Promise.resolve(deps.onNotifyTransitions(result.notifyTransitions, nowMs));
          } catch {
            // Best-effort notification bridge: never fail alert evaluation.
          }
        }
      }

      return result;
    },

    listAlerts(filter = {}) {
      return engine.list({ ...filter, homeDir });
    },

    ackAlert(id, nowMs) {
      const res = engine.acknowledge(id, nowMs ?? nowFn(), true);
      if (res.changed && res.transition) {
        emitTransitionSse(res.transition);
      }
      const summary = engine.list({ status: "open", homeDir }).summary;
      return {
        found: res.found,
        changed: res.changed,
        ...(res.alert ? { alert: res.alert } : {}),
        summary,
      };
    },

    ackAll(nowMs) {
      const res = engine.acknowledgeAll(nowMs ?? nowFn(), true);
      for (const transition of res.transitions) {
        emitTransitionSse(transition);
      }
      const summary = engine.list({ status: "open", homeDir }).summary;
      return {
        acknowledgedCount: res.acknowledgedCount,
        summary,
      };
    },

    getThresholds() {
      return engine.getThresholds();
    },

    getEventRing() {
      return [...eventRing];
    },

    getSubscriberCount() {
      return subscribers.size;
    },

    async flushNotifications() {
      while (pendingNotifications.size > 0) {
        await Promise.allSettled([...pendingNotifications]);
      }
    },

    handleSseRequest(req, res, url) {
      if (closing) {
        res.writeHead(503, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(JSON.stringify({ error: "Gateway alert service is shutting down." }));
        return;
      }
      if (subscribers.size >= maxSubscribers) {
        res.writeHead(429, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(
          JSON.stringify({
            error: `Too many concurrent Alert SSE subscribers (limit ${maxSubscribers}).`,
          }),
        );
        return;
      }

      const rawUrlSince = url.searchParams.get("sinceSeq");
      const rawHeaderSince =
        typeof req.headers["last-event-id"] === "string"
          ? req.headers["last-event-id"].trim()
          : null;

      let urlSince: number | null;
      let headerSince: number | null;
      try {
        assertSafeAlertQueryParams(url, ALLOWED_ALERT_EVENTS_QUERY_KEYS);
        urlSince = parseNonNegSeq(rawUrlSince, "sinceSeq");
        headerSince = parseNonNegSeq(rawHeaderSince, "Last-Event-ID");
      } catch (err) {
        const statusCode =
          err &&
          typeof err === "object" &&
          "statusCode" in err &&
          typeof err.statusCode === "number"
            ? err.statusCode
            : 400;
        res.writeHead(statusCode, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Invalid cursor." }));
        return;
      }

      const hasExplicitCursor = urlSince !== null || headerSince !== null;
      const sinceSeq = Math.max(urlSince ?? 0, headerSince ?? 0);

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-content-type-options": "nosniff",
      });

      const sub: AlertSseSubscriber = { res };
      const cleanup = () => {
        dropSubscriber(sub);
      };
      req.once("close", cleanup);
      res.once("close", cleanup);
      res.once("error", cleanup);

      if (!safeWriteSse(sub, `: connected seq=${seqCounter}\n\n`)) return;

      const snapshot = engine.list({ status: "open", homeDir });
      if (
        !safeWriteSse(
          sub,
          `event: alert_snapshot\ndata: ${JSON.stringify({ ...snapshot, latestSeq: seqCounter })}\n\n`,
        )
      ) {
        return;
      }

      if (hasExplicitCursor) {
        for (const ev of eventRing) {
          if (ev.seq <= sinceSeq) continue;
          if (
            !safeWriteSse(sub, `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
          ) {
            return;
          }
        }
      }

      subscribers.add(sub);
      ensureHeartbeat();
    },

    async handleHttpRequest(req, res, url, helpers) {
      return handleAlertsHttpRequest(service, req, res, url, helpers);
    },

    close() {
      closing = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const sub of [...subscribers]) {
        try {
          if (!sub.res.writableEnded && !sub.res.destroyed) {
            sub.res.end();
          }
        } catch {
          // Ignore teardown errors.
        }
        dropSubscriber(sub, true);
      }
      for (const ctrl of [...activeWebhookAborts]) {
        try {
          ctrl.abort();
        } catch {
          // Ignore abort errors.
        }
      }
      activeWebhookAborts.clear();
    },
  };

  return service;
}

/**
 * HTTP route handler for `/api/alerts*`:
 * - `GET /api/alerts`
 * - `GET /api/alerts/events` (SSE)
 * - `POST /api/alerts/evaluate` (admin-gated)
 * - `POST /api/alerts/ack-all` (admin-gated)
 * - `POST /api/alerts/:id/ack` (admin-gated)
 */
export async function handleAlertsHttpRequest(
  service: AlertService,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  helpers: AlertsHttpRouteHelpers,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  if (pathname === "/api/alerts") {
    if (method !== "GET") {
      applySecurityHeaders(res, "GET");
      helpers.sendJson(res, 405, {
        error: `Method '${method}' not allowed on '${pathname}'. Use GET.`,
      });
      return true;
    }

    applySecurityHeaders(res);
    assertSafeAlertQueryParams(url, ALLOWED_ALERT_LIST_QUERY_KEYS);

    const rawStatus = url.searchParams.get("status")?.trim().toLowerCase() || "open";
    if (!VALID_ALERT_LIST_STATUSES.has(rawStatus)) {
      throw httpError(
        400,
        `Invalid status filter '${sanitizeQueryTokenForError(rawStatus)}'. Expected one of: open, active, acknowledged, resolved, all.`,
      );
    }

    const rawSeverity = url.searchParams.get("severity")?.trim() || undefined;
    let severity: QuotaAlertSeverity | undefined;
    try {
      severity = normalizeAlertSeverityFilter(rawSeverity);
    } catch (err) {
      throw httpError(400, err instanceof Error ? err.message : "Invalid severity filter.");
    }

    const rawLimit = url.searchParams.get("limit")?.trim();
    let limit: number | undefined;
    if (rawLimit !== undefined && rawLimit !== "") {
      if (!/^\d+$/.test(rawLimit)) {
        throw httpError(400, "Query parameter 'limit' must be an integer between 1 and 200.");
      }
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        throw httpError(400, "Query parameter 'limit' must be an integer between 1 and 200.");
      }
      limit = parsed;
    }

    const payload = service.listAlerts({
      status: rawStatus as AlertListFilter["status"],
      ...(severity ? { severity } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    applySecurityHeaders(res);
    helpers.sendJson(res, 200, payload);
    return true;
  }

  if (pathname === "/api/alerts/events") {
    if (method !== "GET") {
      applySecurityHeaders(res, "GET");
      helpers.sendJson(res, 405, {
        error: `Method '${method}' not allowed on '${pathname}'. Use GET.`,
      });
      return true;
    }
    service.handleSseRequest(req, res, url);
    return true;
  }

  if (pathname === "/api/alerts/evaluate") {
    if (method !== "POST") {
      applySecurityHeaders(res, "POST");
      helpers.sendJson(res, 405, {
        error: `Method '${method}' not allowed on '${pathname}'. Use POST.`,
      });
      return true;
    }
    applySecurityHeaders(res);
    helpers.assertAdminAuthorized(req);
    assertSafeAlertQueryParams(url, EMPTY_ALERT_QUERY_KEYS);
    let thresholdOverrides: QuotaAlertThresholdOverrides | undefined;
    if (helpers.readJsonBody) {
      const body = await helpers.readJsonBody(req);
      if (body && typeof body === "object" && body.thresholds !== undefined) {
        if (!isPlainObject(body.thresholds)) {
          throw httpError(400, "Field 'thresholds' must be a JSON object.");
        }
        const rawThresholds = body.thresholds as QuotaAlertThresholdOverrides;
        for (const [key, val] of Object.entries(rawThresholds)) {
          if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val))) {
            throw httpError(400, `Alert threshold '${key}' must be a finite number.`);
          }
        }
        const mergedThresholds: QuotaAlertThresholdOverrides = {
          ...service.getThresholds(),
          ...rawThresholds,
          ...(rawThresholds.warnRemainingPercent === undefined &&
          rawThresholds.warnPercent !== undefined
            ? { warnRemainingPercent: rawThresholds.warnPercent }
            : {}),
          ...(rawThresholds.criticalRemainingPercent === undefined &&
          rawThresholds.criticalPercent !== undefined
            ? { criticalRemainingPercent: rawThresholds.criticalPercent }
            : {}),
          ...(rawThresholds.surplusHoursThreshold === undefined &&
          rawThresholds.surplusHours !== undefined
            ? { surplusHoursThreshold: rawThresholds.surplusHours }
            : {}),
          ...(rawThresholds.surplusMinRemainingPercent === undefined &&
          rawThresholds.surplusMinPercent !== undefined
            ? { surplusMinRemainingPercent: rawThresholds.surplusMinPercent }
            : {}),
        };
        try {
          thresholdOverrides = resolveAlertThresholds(mergedThresholds);
        } catch (err) {
          throw httpError(400, err instanceof Error ? err.message : "Invalid alert thresholds.");
        }
      }
    }
    const result = await service.evaluateNow(
      undefined,
      undefined,
      thresholdOverrides ? { thresholds: thresholdOverrides } : undefined,
    );
    helpers.sendJson(res, 200, {
      evaluatedAt: result.evaluatedAt,
      thresholds: result.thresholds,
      alerts: result.activeAlerts,
      transitionsCount: result.transitions.length,
      transitions: result.transitions,
      summary: result.summary,
    });
    return true;
  }

  if (pathname === "/api/alerts/ack-all") {
    if (method !== "POST") {
      applySecurityHeaders(res, "POST");
      helpers.sendJson(res, 405, {
        error: `Method '${method}' not allowed on '${pathname}'. Use POST.`,
      });
      return true;
    }
    applySecurityHeaders(res);
    helpers.assertAdminAuthorized(req);
    assertSafeAlertQueryParams(url, EMPTY_ALERT_QUERY_KEYS);
    const result = service.ackAll();
    helpers.sendJson(res, 200, result);
    return true;
  }

  const ackMatch = /^\/api\/alerts\/([^/]+)\/ack$/.exec(pathname);
  if (ackMatch?.[1]) {
    if (method !== "POST") {
      applySecurityHeaders(res, "POST");
      helpers.sendJson(res, 405, {
        error: `Method '${method}' not allowed on '${pathname}'. Use POST.`,
      });
      return true;
    }
    applySecurityHeaders(res);
    helpers.assertAdminAuthorized(req);
    assertSafeAlertQueryParams(url, EMPTY_ALERT_QUERY_KEYS);
    let decodedId: string;
    try {
      decodedId = decodeURIComponent(ackMatch[1]);
    } catch {
      throw httpError(400, "Malformed alert ID in request path.");
    }
    let safeId: string;
    try {
      safeId = assertSafeAlertId(decodedId);
    } catch (err) {
      throw httpError(400, err instanceof Error ? err.message : "Invalid alert ID.");
    }
    const result = service.ackAlert(safeId);
    if (!result.found) {
      throw httpError(404, `Alert '${safeId}' not found.`);
    }
    helpers.sendJson(res, 200, {
      acknowledged: true,
      changed: result.changed,
      alert: result.alert,
      summary: result.summary,
    });
    return true;
  }

  return false;
}

export interface AlertsMcpToolDefinition {
  name: "headrace_alerts";
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * MCP tool #24 (`headrace_alerts`): supports both explicit `action` (`list | evaluate | ack | ack_all`)
 * and convenience shorthand (`evaluate: true`, `ackAlertId`, `status`, `severity`, `limit`).
 */
export const HEADRACE_ALERTS_MCP_TOOL: AlertsMcpToolDefinition = {
  name: "headrace_alerts",
  description:
    "List, evaluate, or acknowledge proactive quota and spend guardrail alerts (low quota warnings/criticals, exhaustions, reset recoveries, expiring surplus windows, and guardrail_soft_budget / guardrail_hard_budget budget breaches).",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "evaluate", "ack", "ack_all"],
        description: "Operation to perform: 'list' (default), 'evaluate', 'ack', or 'ack_all'.",
      },
      status: {
        type: "string",
        enum: ["open", "active", "acknowledged", "resolved", "all"],
        description: "Filter alerts by lifecycle status (default: 'open').",
      },
      severity: {
        type: "string",
        enum: ["info", "warning", "warn", "critical"],
        description: "Optional severity filter.",
      },
      evaluate: {
        type: "boolean",
        description:
          "When true, run a fresh quota runway alert evaluation before returning alerts.",
      },
      alertId: {
        type: "string",
        description: "Alert ID to acknowledge (for action='ack').",
      },
      ackAlertId: {
        type: "string",
        description: "Alias for alertId to acknowledge a single alert.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 200,
        description: "Maximum number of alerts to return (1..200).",
      },
    },
    additionalProperties: false,
  },
};

export interface AlertsMcpContext {
  alertService?: AlertService;
  store?: HeadraceStore;
  accounts?: readonly AccountRecord[];
  getRunwayReport?: (nowMs?: number) => Promise<PoolRunwayReport> | PoolRunwayReport;
  getGuardrailsConfig?: () => GuardrailsConfig;
  getCurrentSpend?: (nowMs?: number) => GuardrailCurrentSpend;
  nowMs?: number;
  homeDir?: string;
  assertAdminAuthorized?: () => void;
}

export class AlertsMcpParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlertsMcpParamError";
  }
}

/**
 * Executes MCP tool #24 (`headrace_alerts`) in either live gateway mode (`ctx.alertService`)
 * or offline direct stdio mode (`ctx.store` + local runway evaluation).
 */
export async function handleAlertsMcpCall(
  args: Record<string, unknown>,
  ctx: AlertsMcpContext,
): Promise<Record<string, unknown>> {
  const nowMs = ctx.nowMs ?? Date.now();

  if (args.action !== undefined) {
    if (typeof args.action !== "string" || !VALID_MCP_ALERT_ACTIONS.has(args.action)) {
      throw new AlertsMcpParamError(
        "MCP parameter 'action' must be one of: list, evaluate, ack, ack_all.",
      );
    }
  }
  if (args.status !== undefined) {
    if (typeof args.status !== "string" || !VALID_ALERT_LIST_STATUSES.has(args.status)) {
      throw new AlertsMcpParamError(
        "MCP parameter 'status' must be one of: open, active, acknowledged, resolved, all.",
      );
    }
  }
  let severity: QuotaAlertSeverity | undefined;
  if (args.severity !== undefined) {
    if (typeof args.severity !== "string") {
      throw new AlertsMcpParamError("MCP parameter 'severity' must be a string.");
    }
    try {
      severity = normalizeAlertSeverityFilter(args.severity);
    } catch (err) {
      throw new AlertsMcpParamError(err instanceof Error ? err.message : "Invalid severity.");
    }
  }
  if (args.evaluate !== undefined && typeof args.evaluate !== "boolean") {
    throw new AlertsMcpParamError("MCP parameter 'evaluate' must be a boolean.");
  }
  if (args.alertId !== undefined && typeof args.alertId !== "string") {
    throw new AlertsMcpParamError("MCP parameter 'alertId' must be a string.");
  }
  if (args.ackAlertId !== undefined && typeof args.ackAlertId !== "string") {
    throw new AlertsMcpParamError("MCP parameter 'ackAlertId' must be a string.");
  }
  let limit: number | undefined;
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number" ||
      !Number.isInteger(args.limit) ||
      args.limit < 1 ||
      args.limit > 200
    ) {
      throw new AlertsMcpParamError("MCP parameter 'limit' must be an integer between 1 and 200.");
    }
    limit = args.limit;
  }

  const rawAckId =
    (typeof args.alertId === "string" && args.alertId.trim()) ||
    (typeof args.ackAlertId === "string" && args.ackAlertId.trim()) ||
    undefined;

  const effectiveAction: "list" | "evaluate" | "ack" | "ack_all" =
    (args.action as "list" | "evaluate" | "ack" | "ack_all" | undefined) ??
    (rawAckId ? "ack" : args.evaluate === true ? "evaluate" : "list");

  const filter: AlertListFilter = {
    status: (args.status as AlertListFilter["status"] | undefined) ?? "open",
    ...(severity ? { severity } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
  };

  if (effectiveAction === "ack") {
    if (!rawAckId) {
      throw new AlertsMcpParamError(
        "Tool 'headrace_alerts' with action='ack' requires 'alertId' (or 'ackAlertId').",
      );
    }
    let safeId: string;
    try {
      safeId = assertSafeAlertId(rawAckId);
    } catch (err) {
      throw new AlertsMcpParamError(err instanceof Error ? err.message : "Invalid alert ID.");
    }
    ctx.assertAdminAuthorized?.();
    if (ctx.alertService) {
      const res = ctx.alertService.ackAlert(safeId, nowMs);
      if (!res.found) {
        throw new AlertsMcpParamError(`Alert '${safeId}' not found.`);
      }
      return {
        action: "ack",
        acknowledged: true,
        changed: res.changed,
        alert: res.alert,
        summary: res.summary,
      };
    }
    if (!ctx.store) {
      throw new Error("Alert store is not configured.");
    }
    const engine = new QuotaAlertEngine({ store: ctx.store, homeDir: ctx.homeDir });
    const res = engine.acknowledge(safeId, nowMs, true);
    if (!res.found) {
      throw new AlertsMcpParamError(`Alert '${safeId}' not found.`);
    }
    return {
      action: "ack",
      acknowledged: true,
      changed: res.changed,
      alert: res.alert,
      summary: engine.list({ status: "open" }).summary,
    };
  }

  if (effectiveAction === "ack_all") {
    ctx.assertAdminAuthorized?.();
    if (ctx.alertService) {
      const res = ctx.alertService.ackAll(nowMs);
      return {
        action: "ack_all",
        acknowledgedCount: res.acknowledgedCount,
        summary: res.summary,
      };
    }
    if (!ctx.store) {
      throw new Error("Alert store is not configured.");
    }
    const engine = new QuotaAlertEngine({ store: ctx.store, homeDir: ctx.homeDir });
    const res = engine.acknowledgeAll(nowMs, true);
    return {
      action: "ack_all",
      acknowledgedCount: res.acknowledgedCount,
      summary: engine.list({ status: "open" }).summary,
    };
  }

  if (effectiveAction === "evaluate") {
    ctx.assertAdminAuthorized?.();
    if (ctx.alertService) {
      const evalRes = await ctx.alertService.evaluateNow(undefined, ctx.accounts, { nowMs });
      const listed = ctx.alertService.listAlerts(filter);
      return {
        action: "evaluate",
        evaluatedAt: evalRes.evaluatedAt,
        transitionsCount: evalRes.transitions.length,
        transitions: evalRes.transitions,
        ...listed,
      };
    }
    if (!ctx.store) {
      throw new Error("Alert store is not configured.");
    }
    const accounts = ctx.accounts ?? ctx.store.loadPool();
    const runway = ctx.getRunwayReport
      ? await ctx.getRunwayReport(nowMs)
      : computePoolRunwayReport({ accounts, nowMs });
    const guardrails = ctx.getGuardrailsConfig
      ? ctx.getGuardrailsConfig()
      : loadGuardrailsConfig(ctx.store);
    const currentSpend = guardrails.enabled
      ? ctx.getCurrentSpend
        ? ctx.getCurrentSpend(nowMs)
        : computeCurrentSpendFromStore(ctx.store, nowMs)
      : undefined;
    const engine = new QuotaAlertEngine({ store: ctx.store, homeDir: ctx.homeDir });
    const evalRes = engine.evaluate(runway, {
      nowMs,
      accounts,
      guardrails,
      ...(currentSpend ? { currentSpend } : {}),
      persist: true,
    });
    const listed = engine.list(filter);
    return {
      action: "evaluate",
      evaluatedAt: evalRes.evaluatedAt,
      transitionsCount: evalRes.transitions.length,
      transitions: evalRes.transitions,
      ...listed,
    };
  }

  // Default: action === "list"
  if (ctx.alertService) {
    return {
      action: "list",
      ...ctx.alertService.listAlerts(filter),
    };
  }
  if (!ctx.store) {
    throw new Error("Alert store is not configured.");
  }
  const engine = new QuotaAlertEngine({ store: ctx.store, homeDir: ctx.homeDir });
  return {
    action: "list",
    ...engine.list(filter),
  };
}
