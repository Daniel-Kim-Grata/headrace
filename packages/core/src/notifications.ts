import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import {
  type HeadraceStore,
  assertNotSymlink,
  readJsonIfExists,
  writeJsonAtomic,
} from "./store.js";
import type { ProviderKind, QuotaWindowKind } from "./types.js";
import { withVaultLock } from "./vaultLock.js";

export const MAX_NOTIFICATION_RULES = 16;
export const MAX_ALLOWED_WEBHOOK_HOSTS = 16;
export const MAX_RECENT_DELIVERIES = 50;
export const MIN_RATE_LIMIT_PER_MINUTE = 1;
export const MAX_RATE_LIMIT_PER_MINUTE = 30;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 10;
export const MIN_COOLDOWN_MINUTES = 1;
export const MAX_COOLDOWN_MINUTES = 1_440;
export const DEFAULT_COOLDOWN_MINUTES = 30;
export const NOTIFICATIONS_LOCK_KEY = "notifications";
export const MACOS_NOTIFICATION_MAX_ARG_CHARS = 160;
export const SAFE_NOTIFICATION_RULE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

const MAX_RULE_LABEL_CHARS = 120;
const MAX_WEBHOOK_URL_CHARS = 2_048;
const MAX_LAST_DELIVERED_KEYS = 500;
const DAY_MS = 24 * 60 * 60 * 1_000;
const REDACTED_PATH_SUFFIX = "/[REDACTED_PATH]";
const REDACTED_WEBHOOK_PLACEHOLDER = "[REDACTED_WEBHOOK_URL]";

export type NotificationEventKind =
  | "low_quota_warning"
  | "low_quota_critical"
  | "quota_exhausted"
  | "surplus_expiring"
  | "reset_recovered"
  | "guardrail_soft_budget"
  | "guardrail_hard_budget"
  | "auth_expired"
  | "auth_expiring_soon"
  | "autopilot_window_open"
  | "test";

export type NotificationChannel = "macos" | "webhook";
export type NotificationSeverity = "info" | "warning" | "critical";
export type NotificationWebhookFormat = "headrace_v1" | "slack_text" | "discord_content";
export type NotificationDeliveryOutcome =
  | "sent"
  | "suppressed_cooldown"
  | "suppressed_rate_limit"
  | "suppressed_quiet_hours"
  | "suppressed_disabled"
  | "dry_run"
  | "failed";

export const NOTIFICATION_EVENT_KINDS: readonly NotificationEventKind[] = Object.freeze([
  "low_quota_warning",
  "low_quota_critical",
  "quota_exhausted",
  "surplus_expiring",
  "reset_recovered",
  "guardrail_soft_budget",
  "guardrail_hard_budget",
  "auth_expired",
  "auth_expiring_soon",
  "autopilot_window_open",
  "test",
]);

export const VALID_NOTIFICATION_EVENT_KINDS: ReadonlySet<NotificationEventKind> = new Set(
  NOTIFICATION_EVENT_KINDS,
);

export const VALID_NOTIFICATION_CHANNELS: ReadonlySet<NotificationChannel> = new Set([
  "macos",
  "webhook",
]);

export const VALID_NOTIFICATION_SEVERITIES: ReadonlySet<NotificationSeverity> = new Set([
  "info",
  "warning",
  "critical",
]);

export const NOTIFICATION_SEVERITY_RANK: Readonly<Record<NotificationSeverity, number>> =
  Object.freeze({
    info: 0,
    warning: 1,
    critical: 2,
  });

export const VALID_WEBHOOK_FORMATS: ReadonlySet<NotificationWebhookFormat> = new Set([
  "headrace_v1",
  "slack_text",
  "discord_content",
]);

export const VALID_DELIVERY_OUTCOMES: ReadonlySet<NotificationDeliveryOutcome> = new Set([
  "sent",
  "suppressed_cooldown",
  "suppressed_rate_limit",
  "suppressed_quiet_hours",
  "suppressed_disabled",
  "dry_run",
  "failed",
]);

export interface NotificationQuietHoursUtc {
  enabled: boolean;
  startHour: number;
  endHour: number;
  bypassCritical: boolean;
}

export interface NotificationRule {
  id: string;
  enabled: boolean;
  channel: NotificationChannel;
  events: NotificationEventKind[];
  minSeverity: NotificationSeverity;
  cooldownMinutes?: number;
  webhookUrl?: string;
  webhookFormat?: NotificationWebhookFormat;
  label?: string;
}

export interface SafeNotificationRule {
  id: string;
  enabled: boolean;
  channel: NotificationChannel;
  events: NotificationEventKind[];
  minSeverity: NotificationSeverity;
  cooldownMinutes?: number;
  maskedWebhookUrl?: string;
  webhookFormat?: NotificationWebhookFormat;
  label?: string;
}

export interface NotificationsConfig {
  schemaVersion: 1;
  enabled: boolean;
  rateLimitPerMinute: number;
  defaultCooldownMinutes: number;
  quietHoursUtc?: NotificationQuietHoursUtc;
  allowedWebhookHosts: string[];
  rules: NotificationRule[];
  updatedAt?: string;
}

export interface SafeNotificationsConfig {
  schemaVersion: 1;
  enabled: boolean;
  rateLimitPerMinute: number;
  defaultCooldownMinutes: number;
  quietHoursUtc?: NotificationQuietHoursUtc;
  allowedWebhookHosts: string[];
  rules: SafeNotificationRule[];
  updatedAt?: string;
}

export interface NotificationDeliveryReceipt {
  id: string;
  timestamp: string;
  ruleId: string;
  channel: NotificationChannel;
  eventType: NotificationEventKind;
  severity: NotificationSeverity;
  episodeKey: string;
  outcome: NotificationDeliveryOutcome;
  dryRun?: boolean;
  maskedWebhookUrl?: string;
  httpStatus?: number;
  reason?: string;
  title: string;
}

export interface NotificationsPersistedState {
  schemaVersion: 1;
  updatedAt: string;
  recentDeliveries: NotificationDeliveryReceipt[];
  lastDeliveredByKey: Record<string, string>;
}

export interface NotificationsSummary {
  enabled: boolean;
  ruleCount: number;
  enabledRuleCount: number;
  sent24h: number;
  suppressed24h: number;
  failed24h: number;
  legacyEnvActive: boolean;
}

export interface ClosedNotificationEventInput {
  eventType: NotificationEventKind;
  severity: NotificationSeverity;
  safeAccountId?: string;
  provider?: ProviderKind;
  poolId?: string;
  windowKind?: QuotaWindowKind;
  remainingPercent?: number | null;
  hoursUntilReset?: number | null;
  budgetPct?: number | null;
  recommendedCommand?: string;
  timestamp?: string;
}

export interface ClosedNotificationPayload {
  source: "headrace";
  schemaVersion: 1;
  eventType: NotificationEventKind;
  severity: NotificationSeverity;
  timestamp: string;
  title: string;
  subtitle: string;
  body: string;
  fields: {
    eventType: NotificationEventKind;
    severity: NotificationSeverity;
    safeAccountId?: string;
    provider?: ProviderKind;
    poolId?: string;
    windowKind?: QuotaWindowKind;
    remainingPercent?: number;
    hoursUntilReset?: number;
    budgetPct?: number;
    recommendedCommand?: string;
  };
}

export class NotificationsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotificationsValidationError";
  }
}

export class NotificationsConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotificationsConflictError";
  }
}

export class NotificationsNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotificationsNotFoundError";
  }
}

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_WINDOW_KINDS: ReadonlySet<QuotaWindowKind> = new Set([
  "burst_5h",
  "daily",
  "weekly",
  "monthly",
  "credits",
]);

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

const ALLOWED_CONFIG_KEYS = new Set([
  "schemaVersion",
  "enabled",
  "rateLimitPerMinute",
  "defaultCooldownMinutes",
  "quietHoursUtc",
  "allowedWebhookHosts",
  "rules",
]);

const ALLOWED_QUIET_HOURS_KEYS = new Set(["enabled", "startHour", "endHour", "bypassCritical"]);

const ALLOWED_RULE_KEYS = new Set([
  "id",
  "enabled",
  "channel",
  "events",
  "minSeverity",
  "cooldownMinutes",
  "webhookUrl",
  "maskedWebhookUrl",
  "webhookFormat",
  "label",
]);

const CANONICAL_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);
const BLOCKED_INTERNAL_SUFFIXES = [
  ".internal",
  ".local",
  ".localhost",
  ".localdomain",
  ".arpa",
  ".lan",
  ".corp",
  ".intranet",
];

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const SAFE_ACCOUNT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
const SAFE_POOL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
const SAFE_EPISODE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SAFE_KEY_DISPLAY_RE = /^[a-zA-Z0-9_.-]{1,40}$/;

const CLOSED_RECOMMENDED_COMMAND_PATTERNS: readonly RegExp[] = [
  /^headrace alerts(?: --status (?:active|open|all))?$/,
  /^headrace usage$/,
  /^headrace auth (?:status|guide)$/,
  /^headrace autopilot status$/,
  /^headrace guardrails status$/,
  /^headrace notify status$/,
  /^headrace watch$/,
];

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)\]}!?]+/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)\]}!?]+/gi;
const PRIVATE_OR_TEMP_PATH_REGEX =
  /(?:\/private\/[^\s"'`:,;<>|()[\]{}]+|(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|()[\]{}]+)/gi;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{3,}/gi;
// Unanchored distinct prefixes + boundary-anchored short prefixes (CRITICAL RULES #4)
const HEADRACE_TOKEN_REGEX = /(?:(?<![A-Za-z0-9])hr_|hrgw_)[A-Za-z0-9._-]+/gi;
const SECRET_PREFIX_TOKEN_REGEX =
  /(?:(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9._-]+|(?:sk|rk|pk)_[A-Za-z0-9._-]+|hf_[A-Za-z0-9._-]+)|xox[baprs]-[A-Za-z0-9._-]+|xai-[A-Za-z0-9._-]+|gsk_[A-Za-z0-9._-]+|ya29\.[A-Za-z0-9._-]+)/gi;
const GH_TOKEN_REGEX = /(?:(?<![A-Za-z0-9])gh[pousr]_|github_pat_)[A-Za-z0-9_-]+/gi;
const GOOGLE_KEY_REGEX = /AIza[0-9A-Za-z_-]+/g;
const AWS_KEY_REGEX = /(?:AKIA|ASIA)[0-9A-Z]{4,}/g;
const GLPAT_TOKEN_REGEX = /glpat-[A-Za-z0-9._-]+/gi;
const JWT_TOKEN_REGEX = /eyJ[A-Za-z0-9._-]{3,}/g;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|cus|usr|user|sub|proj|sess|workspace)_[A-Za-z0-9._-]+/gi;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const HEX_TOKEN_REGEX = /[0-9a-f]{32,}/gi;

const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key)/i;
const SECRET_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;
const HEX_CHECK_REGEX = /[0-9a-f]{32,}/i;
const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED(?:_[A-Z0-9_]+)?|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_NOTIFICATION_WORDS = new Set([
  "headrace",
  "notification",
  "notifications",
  "notify",
  "alert",
  "alerts",
  "quota",
  "warning",
  "critical",
  "info",
  "exhausted",
  "surplus",
  "expiring",
  "reset",
  "recovered",
  "guardrail",
  "guardrails",
  "budget",
  "soft",
  "hard",
  "auth",
  "expired",
  "soon",
  "autopilot",
  "window",
  "open",
  "heavy",
  "swarm",
  "test",
  "diagnostic",
  "verification",
  "macos",
  "webhook",
  "slack",
  "discord",
  "rule",
  "rules",
  "enabled",
  "disabled",
  "sent",
  "suppressed",
  "failed",
  "cooldown",
  "quiet",
  "hours",
  "rate",
  "limit",
  "dry",
  "run",
  "redacted",
  "default",
  "account",
  "provider",
  "pool",
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
  "claude",
  "codex",
  "gemini",
  "admin",
  "root",
  "user",
  "home",
  "next",
  "burst",
  "daily",
  "weekly",
  "monthly",
  "credits",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * Linear-time O(n) stripper for all 7-bit CSI/OSC/DCS/SOS/PM/APC/ESC and 8-bit C1
 * (`0x80..0x9f`) escape sequences plus C0/DEL control characters.
 */
function stripAllAnsiAndControlChars(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const code = raw.charCodeAt(i);

    if (code === 0x1b) {
      const next = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        // 7-bit CSI: ESC [ [0-?]* [ -/]* [@-~]
        i += 2;
        while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
        while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
        if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
        continue;
      }
      if (next === 0x5d) {
        // 7-bit OSC: ESC ] ... (BEL | 8-bit ST 0x9c | ESC \)
        i += 2;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c === 0x07 || c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // 7-bit DCS / SOS / PM / APC
        i += 2;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      i += next >= 0x40 && next <= 0x7e ? 2 : 1;
      continue;
    }

    if (code === 0x9b) {
      // 8-bit C1 CSI
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
      if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
      continue;
    }

    if (code === 0x9d) {
      // 8-bit C1 OSC
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      // 8-bit C1 DCS / SOS / PM / APC
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
      i += 1;
      continue;
    }

    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      i += 1;
      continue;
    }

    out += raw.charAt(i);
    i += 1;
  }
  return out;
}

interface ScrubContext {
  homeDirs: string[];
  tmpDirs: string[];
  osUsernames: string[];
}

function extractUsernameFromPath(dir: string | undefined): string | undefined {
  if (typeof dir !== "string" || !dir.trim()) return undefined;
  const normalized = dir.trim().replace(/[\\/]+$/, "");
  const posixMatch = /^(?:\/private)?\/(?:Users|home)\/([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (posixMatch?.[1]) return posixMatch[1].trim();
  const winMatch = /^[A-Za-z]:[\\/]Users[\\/]([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (winMatch?.[1]) return winMatch[1].trim();
  return undefined;
}

function buildScrubContext(homeDir?: string): ScrubContext {
  const homeSet = new Set<string>();
  const tmpSet = new Set<string>();
  const userSet = new Set<string>();

  const addPathVariants = (target: Set<string>, candidate: string | undefined): void => {
    if (!candidate) return;
    const trimmed = candidate.trim().replace(/[\\/]+$/, "");
    if (!trimmed || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) return;
    const addOne = (value: string): void => {
      if (!value || value === "/" || /^[A-Za-z]:$/.test(value)) return;
      target.add(value);
      if (/^\/private\//i.test(value)) {
        const stripped = value.slice("/private".length);
        if (stripped.length > 1) target.add(stripped);
      }
    };
    const resolved = path.resolve(trimmed).replace(/[\\/]+$/, "");
    addOne(resolved);
    if (trimmed !== resolved) addOne(trimmed);
    try {
      const real = fs.realpathSync(resolved).replace(/[\\/]+$/, "");
      addOne(real);
    } catch {
      // Path may not exist yet.
    }
  };

  addPathVariants(homeSet, homeDir);
  try {
    addPathVariants(homeSet, os.homedir());
  } catch {
    // Ignore environments without a resolvable home directory.
  }
  try {
    addPathVariants(tmpSet, os.tmpdir());
  } catch {
    // Ignore environments without a tmpdir.
  }

  try {
    const username = os.userInfo().username?.trim();
    if (username && username.length >= 3) userSet.add(username);
  } catch {
    // Ignore environments without /etc/passwd entry.
  }
  const homeUser = extractUsernameFromPath(homeDir);
  if (homeUser && homeUser.length >= 3) userSet.add(homeUser);
  if (homeDir) {
    try {
      const realHomeUser = extractUsernameFromPath(fs.realpathSync(homeDir));
      if (realHomeUser && realHomeUser.length >= 3) userSet.add(realHomeUser);
    } catch {
      // Path may not exist yet.
    }
  }
  try {
    const osHomeUser = extractUsernameFromPath(os.homedir());
    if (osHomeUser && osHomeUser.length >= 3) userSet.add(osHomeUser);
  } catch {
    // Ignore.
  }

  const osUsernames = [...userSet]
    .filter((u) => u.length >= 3 && !RESERVED_NOTIFICATION_WORDS.has(u.toLowerCase()))
    .sort((a, b) => b.length - a.length);

  return {
    homeDirs: [...homeSet].sort((a, b) => b.length - a.length),
    tmpDirs: [...tmpSet].sort((a, b) => b.length - a.length),
    osUsernames,
  };
}

function replaceOutsideRedactionPlaceholders(
  text: string,
  replacer: (segment: string) => string,
): string {
  let out = "";
  let lastIndex = 0;
  for (const match of text.matchAll(REDACTION_PLACEHOLDER_REGEX)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out += replacer(text.slice(lastIndex, idx));
    }
    out += match[0];
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) {
    out += replacer(text.slice(lastIndex));
  }
  return out;
}

function containsHostOsUsername(value: string, ctx: ScrubContext): boolean {
  if (!value) return false;
  for (const username of ctx.osUsernames) {
    const boundaryRe = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegexLiteral(username)}(?![A-Za-z0-9])`,
      "i",
    );
    if (boundaryRe.test(value)) {
      return true;
    }
  }
  return false;
}

function scrubWithContext(raw: string, ctx: ScrubContext, homeDir?: string): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripAllAnsiAndControlChars(raw);

  out = out
    .replace(FILE_URI_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>");

  for (const dir of ctx.homeDirs) {
    if (dir && dir !== "/" && dir.length > 1) {
      const privatePrefix =
        dir.startsWith("/") && !/^\/private\//i.test(dir) ? "(?:/private)?" : "";
      out = out.replace(
        new RegExp(
          `${privatePrefix}${escapeRegexLiteral(dir)}(?:(?=[\\\\/])[^\\s"'\`<>|;:,)\\]}!?]*|(?=$|[\\s"'\`<>|;:,).\\]}!?]))`,
          "gi",
        ),
        "<redacted-path>",
      );
    }
  }
  for (const tmpDir of ctx.tmpDirs) {
    if (tmpDir && tmpDir !== "/" && tmpDir.length > 1) {
      const privatePrefix =
        tmpDir.startsWith("/") && !/^\/private\//i.test(tmpDir) ? "(?:/private)?" : "";
      out = out.replace(
        new RegExp(
          `${privatePrefix}${escapeRegexLiteral(tmpDir)}(?:(?=[\\\\/])[^\\s"'\`<>|;:,)\\]}!?]*|(?=$|[\\s"'\`<>|;:,).\\]}!?]))`,
          "gi",
        ),
        "<redacted-path>",
      );
    }
  }

  out = out
    .replace(POSIX_HOME_PATH_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>")
    .replace(PRIVATE_OR_TEMP_PATH_REGEX, "<redacted-path>")
    .replace(FILE_URI_REGEX, "<redacted-path>");

  out = redactLocalPathsInTelemetryText(out, homeDir ?? os.homedir());
  out = redactPotentialSecrets(out);
  out = scrubSensitiveTelemetryText(out);

  out = out
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(SECRET_PREFIX_TOKEN_REGEX, "[REDACTED]")
    .replace(GH_TOKEN_REGEX, "[REDACTED]")
    .replace(GOOGLE_KEY_REGEX, "[REDACTED]")
    .replace(AWS_KEY_REGEX, "[REDACTED]")
    .replace(GLPAT_TOKEN_REGEX, "[REDACTED]")
    .replace(JWT_TOKEN_REGEX, "[REDACTED]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(HEX_TOKEN_REGEX, "[REDACTED]");

  for (const username of ctx.osUsernames) {
    const boundaryRe = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegexLiteral(username)}(?![A-Za-z0-9])`,
      "gi",
    );
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(boundaryRe, "[redacted-user]"),
    );
  }

  return out.replace(/\s+/g, " ").trim();
}

/**
 * Scrubs 7-bit/8-bit C1 ANSI & control chars, host paths, file:// URIs, secrets,
 * tokens, emails, UUIDs, opaque IDs, 32+ hex strings, and host OS usernames.
 */
export function scrubNotificationText(raw: string, homeDir?: string): string {
  return scrubWithContext(raw, buildScrubContext(homeDir), homeDir);
}

/**
 * Scrubs and caps a notification argument for macOS `osascript` (`on run argv`).
 */
export function sanitizeMacOsNotificationArg(
  raw: string,
  maxLen: number = MACOS_NOTIFICATION_MAX_ARG_CHARS,
  homeDir?: string,
): string {
  if (typeof raw !== "string" || !raw) return "";
  const cap =
    typeof maxLen === "number" && Number.isFinite(maxLen) && maxLen > 0
      ? Math.min(Math.floor(maxLen), 512)
      : MACOS_NOTIFICATION_MAX_ARG_CHARS;
  return scrubNotificationText(raw, homeDir).slice(0, cap).trim();
}

function formatSafeKeyLabel(rawKey: string, ctx: ScrubContext, homeDir?: string): string {
  if (
    !SAFE_KEY_DISPLAY_RE.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_CHECK_REGEX.test(rawKey) ||
    HEX_CHECK_REGEX.test(rawKey) ||
    UUID_CHECK_REGEX.test(rawKey) ||
    redactPotentialSecrets(rawKey) !== rawKey ||
    containsHostOsUsername(rawKey, ctx) ||
    scrubWithContext(rawKey, ctx, homeDir) !== rawKey
  ) {
    return "supplied";
  }
  return `'${rawKey}'`;
}

function isSafeRuleIdWithContext(raw: unknown, ctx: ScrubContext): raw is string {
  if (typeof raw !== "string" || raw !== raw.trim()) return false;
  return (
    SAFE_NOTIFICATION_RULE_ID_RE.test(raw) &&
    !FORBIDDEN_PROTO_KEYS.has(raw) &&
    !SECRET_CHECK_REGEX.test(raw) &&
    !UUID_CHECK_REGEX.test(raw) &&
    !HEX_CHECK_REGEX.test(raw) &&
    redactPotentialSecrets(raw) === raw &&
    !containsHostOsUsername(raw, ctx)
  );
}

export function assertSafeNotificationRuleId(raw: string, homeDir?: string): string {
  const ctx = buildScrubContext(homeDir);
  if (!isSafeRuleIdWithContext(raw, ctx)) {
    throw new NotificationsValidationError(
      "Invalid rule ID: expected 2..64 lowercase letters, digits, '-' or '_' without secrets, UUIDs, or host usernames.",
    );
  }
  return raw;
}

function parseStrictIpv4Octets(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const parts = [match[1], match[2], match[3], match[4]];
  const octets: number[] = [];
  for (const part of parts) {
    if (!part) return null;
    // Reject octal-like leading zeros (e.g. "0177" or "00").
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  const [o0, o1, o2, o3] = octets;
  if (o0 === undefined || o1 === undefined || o2 === undefined || o3 === undefined) return null;
  return [o0, o1, o2, o3];
}

function looksLikeNonCanonicalIpv4(rawHost: string): boolean {
  const lower = rawHost.toLowerCase();
  // Pure decimal/hex integer IPv4 (e.g., 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/.test(lower)) return true;
  // Dotted numeric/hex/octal components (e.g., 127.1, 0177.0.0.1, 0x7f.0.0.1)
  const labels = lower.split(".");
  if (labels.length >= 2 && labels.length <= 4) {
    if (labels.every((l) => /^(?:0x[0-9a-f]+|0[0-7]*|\d+)$/.test(l))) {
      return true;
    }
  }
  return false;
}

function parseIpv6Groups(rawHostNoBrackets: string): number[] | null {
  const zoneIdx = rawHostNoBrackets.indexOf("%");
  const clean = (zoneIdx >= 0 ? rawHostNoBrackets.slice(0, zoneIdx) : rawHostNoBrackets)
    .trim()
    .toLowerCase();
  if (!clean || !clean.includes(":")) return null;

  const doubleColonParts = clean.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? "";
      if (!tok) return null;
      if (tok.includes(".")) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const v4 = parseStrictIpv4Octets(tok);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0] ?? "", true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0] ?? "", false);
  const right = parseSide(doubleColonParts[1] ?? "", true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Returns `true` if a resolved IP address is private, loopback, link-local,
 * CGNAT, multicast/reserved, unspecified, IPv4-mapped/translated, NAT64, 6to4,
 * ULA, Teredo, or unparseable (fail-closed SSRF protection for DNS pinning).
 */
export function isBlockedResolvedIp(rawAddress: string): boolean {
  if (typeof rawAddress !== "string") return true;
  const trimmed = rawAddress.trim().toLowerCase();
  if (!trimmed) return true;
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (!bare) return true;

  const v4 = parseStrictIpv4Octets(bare);
  if (v4) {
    const [a, b] = v4;
    // 0.0.0.0/8 unspecified
    if (a === 0) return true;
    // 10.0.0.0/8 RFC1918
    if (a === 10) return true;
    // 100.64.0.0/10 CGNAT
    if (a === 100 && b >= 64 && b <= 127) return true;
    // 127.0.0.0/8 loopback
    if (a === 127) return true;
    // 169.254.0.0/16 link-local & cloud IMDS
    if (a === 169 && b === 254) return true;
    // 172.16.0.0/12 RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.0.0.0/24 IETF protocol assignments
    if (a === 192 && b === 0 && v4[2] === 0) return true;
    // 192.168.0.0/16 RFC1918
    if (a === 192 && b === 168) return true;
    // 198.18.0.0/15 benchmarking
    if (a === 198 && (b === 18 || b === 19)) return true;
    // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved / broadcast
    if (a >= 224) return true;
    return false;
  }

  if (bare.includes(":")) {
    const g = parseIpv6Groups(bare);
    if (!g) return true;
    const [g0, g1, g2, g3, g4, g5] = g as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    // ::/96 (covers :: unspecified, ::1 loopback, and deprecated IPv4-compatible ::a.b.c.d)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
    // ::ffff:0:0/96 IPv4-mapped IPv6
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return true;
    // ::ffff:0:0:0/96 IPv4-translated (RFC 2765)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
    // 64:ff9b::/96 (NAT64 well-known) & 64:ff9b:1::/48 (NAT64 local-use)
    if (
      g0 === 0x0064 &&
      g1 === 0xff9b &&
      ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)
    ) {
      return true;
    }
    // 100::/64 discard-only (RFC 6666)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
    // 2001:0::/32 Teredo
    if (g0 === 0x2001 && g1 === 0x0000) return true;
    // 2001:2::/48 benchmarking
    if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0) return true;
    // 2002::/16 6to4
    if (g0 === 0x2002) return true;
    // fc00::/7 Unique Local Address (ULA, includes AWS IPv6 IMDS fd00:ec2::254)
    if ((g0 & 0xfe00) === 0xfc00) return true;
    // fe80::/10 link-local
    if ((g0 & 0xffc0) === 0xfe80) return true;
    // fec0::/10 deprecated site-local
    if ((g0 & 0xffc0) === 0xfec0) return true;
    // ff00::/8 multicast
    if ((g0 & 0xff00) === 0xff00) return true;
    return false;
  }

  return true;
}

function isBlockedMetadataOrInternalHost(bareHostLower: string): boolean {
  if (!bareHostLower) return true;
  if (METADATA_HOSTNAMES.has(bareHostLower)) return true;
  if (bareHostLower === "localhost" || bareHostLower.startsWith("localhost.")) return true;
  for (const suffix of BLOCKED_INTERNAL_SUFFIXES) {
    if (bareHostLower.endsWith(suffix)) return true;
  }
  return false;
}

/**
 * Validates and normalizes an entry in `allowedWebhookHosts`.
 * Rejects wildcards, schemes, paths, ports, IP literals, loopback, metadata/internal hosts,
 * and single-label hostnames.
 */
export function validateAllowedWebhookHost(rawHost: string): string {
  if (typeof rawHost !== "string") {
    throw new NotificationsValidationError("Allowed webhook host must be a string.");
  }
  const trimmed = rawHost.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed.length > 253 ||
    hasControlChar(trimmed) ||
    /\s/.test(trimmed) ||
    trimmed.includes("*") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed.includes("@") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.startsWith(".") ||
    trimmed.endsWith(".")
  ) {
    throw new NotificationsValidationError(
      "Invalid allowed webhook host: expected a plain lowercase public DNS hostname without wildcards, schemes, ports, or paths.",
    );
  }

  if (
    CANONICAL_LOOPBACK_HOSTS.has(trimmed) ||
    isBlockedMetadataOrInternalHost(trimmed) ||
    parseStrictIpv4Octets(trimmed) !== null ||
    looksLikeNonCanonicalIpv4(trimmed)
  ) {
    throw new NotificationsValidationError(
      "Refusing blocked loopback, IP literal, metadata, or internal host in 'allowedWebhookHosts'.",
    );
  }

  const labels = trimmed.split(".");
  if (labels.length < 2) {
    throw new NotificationsValidationError(
      "Invalid allowed webhook host: expected a fully qualified public DNS hostname.",
    );
  }
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) {
      throw new NotificationsValidationError(
        "Invalid allowed webhook host: hostname contains invalid DNS label characters.",
      );
    }
  }
  const tld = labels[labels.length - 1] ?? "";
  if (!DNS_TLD_RE.test(tld)) {
    throw new NotificationsValidationError(
      "Invalid allowed webhook host: top-level domain must be a valid public DNS label.",
    );
  }

  return trimmed;
}

function extractRawAuthorityHost(
  rawUrl: string,
): { hostLower: string; hasUserinfo: boolean } | null {
  const match = /^https?:\/\/([^/?#]+)/i.exec(rawUrl);
  if (!match?.[1]) return null;
  const authority = match[1];
  if (authority.includes("@")) {
    return { hostLower: "", hasUserinfo: true };
  }
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx < 0) return null;
    const rest = authority.slice(closeIdx + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    return { hostLower: authority.slice(0, closeIdx + 1).toLowerCase(), hasUserinfo: false };
  }
  const colonIdx = authority.indexOf(":");
  if (colonIdx >= 0) {
    const portPart = authority.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portPart)) return null;
    return { hostLower: authority.slice(0, colonIdx).toLowerCase(), hasUserinfo: false };
  }
  return { hostLower: authority.toLowerCase(), hasUserinfo: false };
}

/**
 * Validates a notification webhook URL with strict SSRF defense-in-depth:
 * - Canonical loopback (`http(s)://127.0.0.1:...`, `http(s)://localhost:...`, `http(s)://[::1]:...`)
 *   is allowed for local receivers/testing (rejects non-canonical `127.0.0.2`, `0.0.0.0`, hex/octal/integer IPs).
 * - Non-loopback URLs MUST use `https://`, have zero embedded credentials, MUST NOT be an IP literal
 *   or metadata/internal domain, AND `parsed.hostname.toLowerCase()` MUST explicitly be listed in
 *   `allowedWebhookHosts` (fail-closed allowlist).
 */
export function validateNotificationWebhookUrl(
  rawUrl: string,
  allowedWebhookHosts: readonly string[] = [],
): URL {
  if (typeof rawUrl !== "string") {
    throw new NotificationsValidationError("Webhook URL must be a string.");
  }
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_WEBHOOK_URL_CHARS ||
    hasControlChar(trimmed) ||
    /\s/.test(trimmed)
  ) {
    throw new NotificationsValidationError(
      "Invalid webhook URL: must be a non-empty URL without whitespace or control characters.",
    );
  }
  if (trimmed === REDACTED_WEBHOOK_PLACEHOLDER || trimmed.endsWith(REDACTED_PATH_SUFFIX)) {
    throw new NotificationsValidationError(
      "Webhook URL cannot be a redacted placeholder; supply a full webhook URL.",
    );
  }

  const rawAuthority = extractRawAuthorityHost(trimmed);
  if (!rawAuthority) {
    throw new NotificationsValidationError(
      "Invalid webhook URL: expected an http:// (loopback only) or https:// URL.",
    );
  }
  if (rawAuthority.hasUserinfo) {
    throw new NotificationsValidationError("Webhook URL must not embed credentials.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new NotificationsValidationError("Invalid webhook URL format.");
  }

  if (parsed.username || parsed.password) {
    throw new NotificationsValidationError("Webhook URL must not embed credentials.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new NotificationsValidationError("Webhook URL must use http: (loopback) or https:.");
  }

  const parsedHostLower = parsed.hostname.toLowerCase();
  const isCanonicalLoopback =
    CANONICAL_LOOPBACK_HOSTS.has(rawAuthority.hostLower) &&
    CANONICAL_LOOPBACK_HOSTS.has(parsedHostLower);

  if (isCanonicalLoopback) {
    return parsed;
  }

  // Non-loopback host checks: fail closed on non-HTTPS, IP literals, hex/octal tricks, metadata/internal domains, and allowlist.
  if (parsed.protocol !== "https:") {
    throw new NotificationsValidationError(
      "Non-loopback webhook URLs must use https:// (insecure http:// is only allowed for canonical loopback hosts).",
    );
  }

  const bareHost = parsedHostLower.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    !bareHost ||
    rawAuthority.hostLower !== parsedHostLower ||
    parsedHostLower.endsWith(".") ||
    parseStrictIpv4Octets(bareHost) !== null ||
    looksLikeNonCanonicalIpv4(rawAuthority.hostLower) ||
    bareHost.includes(":") ||
    !bareHost.includes(".") ||
    isBlockedMetadataOrInternalHost(bareHost)
  ) {
    throw new NotificationsValidationError(
      "Refusing webhook URL to blocked IP literal, non-canonical loopback, metadata, or internal host.",
    );
  }

  const normalizedAllowed = new Set<string>();
  for (const host of allowedWebhookHosts) {
    if (typeof host === "string" && host.trim()) {
      normalizedAllowed.add(host.trim().toLowerCase());
    }
  }

  if (!normalizedAllowed.has(parsedHostLower)) {
    const safeHost = scrubNotificationText(parsedHostLower) || "supplied";
    throw new NotificationsValidationError(
      `Webhook host '${safeHost}' is not in 'allowedWebhookHosts'. Add it to allowedWebhookHosts first.`,
    );
  }

  return parsed;
}

export function isLoopbackWebhookUrl(parsedUrl: URL): boolean {
  return CANONICAL_LOOPBACK_HOSTS.has(parsedUrl.hostname.toLowerCase());
}

/**
 * Masks any webhook URL path/query/fragment so tokenized webhook endpoints
 * (Slack/Discord/Teams) are NEVER exposed in GET responses, CLI output,
 * delivery receipts, or error logs.
 */
export function maskWebhookUrlForDisplay(rawUrl: string): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return REDACTED_WEBHOOK_PLACEHOLDER;
  }
  const trimmed = rawUrl.trim();
  if (trimmed === REDACTED_WEBHOOK_PLACEHOLDER) {
    return REDACTED_WEBHOOK_PLACEHOLDER;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return REDACTED_WEBHOOK_PLACEHOLDER;
    }
    const hasPathOrSearch =
      parsed.pathname !== "/" || parsed.search.length > 0 || parsed.hash.length > 0;
    return hasPathOrSearch ? `${parsed.origin}${REDACTED_PATH_SUFFIX}` : parsed.origin;
  } catch {
    return REDACTED_WEBHOOK_PLACEHOLDER;
  }
}

export function isMaskedWebhookPlaceholder(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  return trimmed === REDACTED_WEBHOOK_PLACEHOLDER || trimmed.endsWith(REDACTED_PATH_SUFFIX);
}

/**
 * Strips any occurrence of a raw webhook URL, its path, or its query string from an error/log message.
 */
export function redactWebhookUrlInText(rawText: string, webhookUrl?: string): string {
  if (typeof rawText !== "string" || !rawText) return "";
  if (!webhookUrl) return rawText;
  let out = rawText;
  const trimmed = webhookUrl.trim();
  if (trimmed) {
    out = out.split(trimmed).join(REDACTED_WEBHOOK_PLACEHOLDER);
  }
  try {
    const parsed = new URL(trimmed);
    const full = parsed.toString();
    if (full) out = out.split(full).join(REDACTED_WEBHOOK_PLACEHOLDER);
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    if (pathAndQuery && pathAndQuery !== "/") {
      out = out.split(pathAndQuery).join(REDACTED_PATH_SUFFIX);
    }
    if (parsed.pathname && parsed.pathname !== "/") {
      out = out.split(parsed.pathname).join(REDACTED_PATH_SUFFIX);
    }
    if (parsed.search && parsed.search.length > 1) {
      out = out.split(parsed.search).join("?[REDACTED_QUERY]");
    }
  } catch {
    // Ignore unparseable webhook URL.
  }
  return out;
}

export function isInQuietHoursUtc(
  quietHours: NotificationQuietHoursUtc | undefined,
  nowMs: number,
  severity: NotificationSeverity,
): boolean {
  if (!quietHours || !quietHours.enabled) return false;
  if (severity === "critical" && quietHours.bypassCritical) return false;
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const hour = new Date(safeNow).getUTCHours();
  const start = quietHours.startHour;
  const end = quietHours.endHour;
  if (start === end) return true;
  if (start < end) {
    return hour >= start && hour < end;
  }
  return hour >= start || hour < end;
}

function sanitizeSafeAccountId(
  raw: unknown,
  ctx: ScrubContext,
  homeDir?: string,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripAllAnsiAndControlChars(raw).trim();
  if (
    !cleaned ||
    !SAFE_ACCOUNT_ID_RE.test(cleaned) ||
    SECRET_CHECK_REGEX.test(cleaned) ||
    UUID_CHECK_REGEX.test(cleaned) ||
    HEX_CHECK_REGEX.test(cleaned) ||
    redactPotentialSecrets(cleaned) !== cleaned ||
    containsHostOsUsername(cleaned, ctx) ||
    scrubWithContext(cleaned, ctx, homeDir) !== cleaned
  ) {
    return undefined;
  }
  return cleaned;
}

function sanitizeSafePoolId(raw: unknown, ctx: ScrubContext, homeDir?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripAllAnsiAndControlChars(raw).trim();
  if (
    !cleaned ||
    !SAFE_POOL_ID_RE.test(cleaned) ||
    SECRET_CHECK_REGEX.test(cleaned) ||
    UUID_CHECK_REGEX.test(cleaned) ||
    HEX_CHECK_REGEX.test(cleaned) ||
    redactPotentialSecrets(cleaned) !== cleaned ||
    containsHostOsUsername(cleaned, ctx) ||
    scrubWithContext(cleaned, ctx, homeDir) !== cleaned
  ) {
    return undefined;
  }
  return cleaned;
}

function sanitizeRecommendedCommand(
  raw: unknown,
  ctx: ScrubContext,
  homeDir?: string,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripAllAnsiAndControlChars(raw).trim();
  if (!cleaned) return undefined;
  if (!CLOSED_RECOMMENDED_COMMAND_PATTERNS.some((re) => re.test(cleaned))) {
    return undefined;
  }
  if (
    SECRET_CHECK_REGEX.test(cleaned) ||
    UUID_CHECK_REGEX.test(cleaned) ||
    HEX_CHECK_REGEX.test(cleaned) ||
    containsHostOsUsername(cleaned, ctx) ||
    scrubWithContext(cleaned, ctx, homeDir) !== cleaned
  ) {
    return undefined;
  }
  return cleaned;
}

function round1(value: number): number {
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Builds a strictly closed-template, zero-PII notification payload constructed
 * exclusively from validated enumerated metadata fields (zero raw upstream error
 * strings, prompt text, host paths, emails, secrets, or ANSI escapes).
 */
export function renderClosedNotificationPayload(
  event: ClosedNotificationEventInput,
  homeDir?: string,
): ClosedNotificationPayload {
  const ctx = buildScrubContext(homeDir);
  const eventType: NotificationEventKind = VALID_NOTIFICATION_EVENT_KINDS.has(event.eventType)
    ? event.eventType
    : "test";
  const severity: NotificationSeverity = VALID_NOTIFICATION_SEVERITIES.has(event.severity)
    ? event.severity
    : "info";
  const parsedTs =
    typeof event.timestamp === "string" && Number.isFinite(Date.parse(event.timestamp))
      ? new Date(Date.parse(event.timestamp)).toISOString()
      : new Date().toISOString();

  const safeAccountId = sanitizeSafeAccountId(event.safeAccountId, ctx, homeDir);
  const provider =
    event.provider && VALID_PROVIDERS.has(event.provider) ? event.provider : undefined;
  const poolId = sanitizeSafePoolId(event.poolId, ctx, homeDir);
  const windowKind =
    event.windowKind && VALID_WINDOW_KINDS.has(event.windowKind) ? event.windowKind : undefined;

  const remainingPercent =
    typeof event.remainingPercent === "number" && Number.isFinite(event.remainingPercent)
      ? round1(Math.max(0, Math.min(100, event.remainingPercent)))
      : undefined;
  const hoursUntilReset =
    typeof event.hoursUntilReset === "number" && Number.isFinite(event.hoursUntilReset)
      ? round1(Math.max(0, Math.min(8_760, event.hoursUntilReset)))
      : undefined;
  const budgetPct =
    typeof event.budgetPct === "number" && Number.isFinite(event.budgetPct)
      ? round1(Math.max(0, Math.min(10_000, event.budgetPct)))
      : undefined;
  const recommendedCommand = sanitizeRecommendedCommand(event.recommendedCommand, ctx, homeDir);

  const scopeParts: string[] = [];
  if (safeAccountId) scopeParts.push(safeAccountId);
  if (provider) scopeParts.push(poolId ? `${provider}:${poolId}` : provider);
  if (windowKind) scopeParts.push(windowKind);
  const scopeLabel = scopeParts.length > 0 ? scopeParts.join(" · ") : "pool";

  const remText = remainingPercent !== undefined ? `${remainingPercent}% remaining` : "quota low";
  const resetText = hoursUntilReset !== undefined ? `, resets in ${hoursUntilReset}h` : "";
  const nextText = recommendedCommand ? ` Next: ${recommendedCommand}` : "";

  let title: string;
  let subtitle: string;
  let body: string;

  switch (eventType) {
    case "low_quota_warning":
      title = "Headrace · Quota Warning";
      subtitle = scopeLabel;
      body = `Quota threshold warning (${remText}${resetText}).${nextText}`;
      break;
    case "low_quota_critical":
      title = "Headrace · Quota Critical";
      subtitle = scopeLabel;
      body = `Critical quota level (${remText}${resetText}).${nextText}`;
      break;
    case "quota_exhausted":
      title = "Headrace · Quota Exhausted";
      subtitle = scopeLabel;
      body = `Quota exhausted (${remainingPercent !== undefined ? `${remainingPercent}% remaining` : "0% remaining"}${resetText}).${nextText}`;
      break;
    case "surplus_expiring":
      title = "Headrace · Surplus Expiring";
      subtitle = scopeLabel;
      body = `Unused quota surplus (${remText}${resetText}) will expire soon.${nextText}`;
      break;
    case "reset_recovered":
      title = "Headrace · Quota Reset Recovered";
      subtitle = scopeLabel;
      body = `Quota window recovered (${remainingPercent !== undefined ? `${remainingPercent}% remaining` : "capacity restored"}).${nextText}`;
      break;
    case "guardrail_soft_budget":
      title = "Headrace · Soft Budget Cap Reached";
      subtitle = windowKind ? `guardrails · ${windowKind}` : "guardrails";
      body = `Spend reached ${budgetPct !== undefined ? `${budgetPct}% of ` : ""}soft budget threshold.${nextText}`;
      break;
    case "guardrail_hard_budget":
      title = "Headrace · Hard Budget Cap Breached";
      subtitle = windowKind ? `guardrails · ${windowKind}` : "guardrails";
      body = `Spend reached ${budgetPct !== undefined ? `${budgetPct}% of ` : ""}hard budget cap.${nextText}`;
      break;
    case "auth_expired":
      title = "Headrace · Auth Expired";
      subtitle = scopeLabel;
      body = `Account authentication expired and requires re-authentication.${nextText}`;
      break;
    case "auth_expiring_soon":
      title = "Headrace · Auth Expiring Soon";
      subtitle = scopeLabel;
      body = `Account authentication token is expiring soon.${nextText}`;
      break;
    case "autopilot_window_open":
      title = "Headrace · Heavy Swarm Window Open";
      subtitle = scopeLabel;
      body = `Fresh quota window open (${remainingPercent !== undefined ? `${remainingPercent}% remaining` : "high capacity"}) for heavy swarm workloads.${nextText}`;
      break;
    default:
      title = "Headrace · Test Notification";
      subtitle = "diagnostic verification";
      body = "Closed-template Headrace notification delivery test succeeded.";
      break;
  }

  return {
    source: "headrace",
    schemaVersion: 1,
    eventType,
    severity,
    timestamp: parsedTs,
    title: scrubWithContext(title, ctx, homeDir),
    subtitle: scrubWithContext(subtitle, ctx, homeDir),
    body: scrubWithContext(body, ctx, homeDir),
    fields: {
      eventType,
      severity,
      ...(safeAccountId !== undefined ? { safeAccountId } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(poolId !== undefined ? { poolId } : {}),
      ...(windowKind !== undefined ? { windowKind } : {}),
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      ...(hoursUntilReset !== undefined ? { hoursUntilReset } : {}),
      ...(budgetPct !== undefined ? { budgetPct } : {}),
      ...(recommendedCommand !== undefined ? { recommendedCommand } : {}),
    },
  };
}

/**
 * Formats a closed-template notification payload into the target webhook wire schema.
 */
export function formatWebhookBody(
  payload: ClosedNotificationPayload,
  format: NotificationWebhookFormat = "headrace_v1",
): Record<string, unknown> {
  if (format === "slack_text") {
    return {
      text: `[${payload.severity.toUpperCase()}] ${payload.title} — ${payload.subtitle}: ${payload.body}`.slice(
        0,
        1_000,
      ),
    };
  }
  if (format === "discord_content") {
    return {
      content:
        `**[${payload.severity.toUpperCase()}] ${payload.title}** — ${payload.subtitle}\n${payload.body}`.slice(
          0,
          1_000,
        ),
    };
  }
  return {
    source: payload.source,
    schemaVersion: payload.schemaVersion,
    eventType: payload.eventType,
    severity: payload.severity,
    timestamp: payload.timestamp,
    title: payload.title,
    subtitle: payload.subtitle,
    body: payload.body,
    fields: { ...payload.fields },
  };
}

export function createDefaultNotificationsConfig(): NotificationsConfig {
  return {
    schemaVersion: 1,
    enabled: false,
    rateLimitPerMinute: DEFAULT_RATE_LIMIT_PER_MINUTE,
    defaultCooldownMinutes: DEFAULT_COOLDOWN_MINUTES,
    allowedWebhookHosts: [],
    rules: [],
  };
}

export function createDefaultNotificationsState(nowMs?: number): NotificationsPersistedState {
  const ts =
    typeof nowMs === "number" && Number.isFinite(nowMs)
      ? new Date(nowMs).toISOString()
      : new Date().toISOString();
  return {
    schemaVersion: 1,
    updatedAt: ts,
    recentDeliveries: [],
    lastDeliveredByKey: {},
  };
}

function assertCleanKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  contextLabel: string,
  ctx: ScrubContext,
  homeDir?: string,
): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    const lower = key.trim().toLowerCase();
    const keyLabel = formatSafeKeyLabel(key, ctx, homeDir);
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new NotificationsValidationError(
        `Forbidden prototype key ${keyLabel} in ${contextLabel}.`,
      );
    }
    if (FORBIDDEN_HOST_PATH_AND_EXEC_KEYS.has(lower)) {
      throw new NotificationsValidationError(`Forbidden key ${keyLabel} in ${contextLabel}.`);
    }
    if (!allowed.has(key)) {
      throw new NotificationsValidationError(
        `Unknown field ${keyLabel} in ${contextLabel}. Allowed fields: ${[...allowed].join(", ")}.`,
      );
    }
  }
}

function validateQuietHoursUtc(
  raw: unknown,
  ctx: ScrubContext,
  homeDir?: string,
): NotificationQuietHoursUtc {
  if (!isPlainObject(raw)) {
    throw new NotificationsValidationError("Field 'quietHoursUtc' must be a plain object.");
  }
  assertCleanKeys(raw, ALLOWED_QUIET_HOURS_KEYS, "quietHoursUtc", ctx, homeDir);

  if (typeof raw.enabled !== "boolean") {
    throw new NotificationsValidationError("Field 'quietHoursUtc.enabled' must be a boolean.");
  }
  if (
    typeof raw.startHour !== "number" ||
    !Number.isInteger(raw.startHour) ||
    raw.startHour < 0 ||
    raw.startHour > 23
  ) {
    throw new NotificationsValidationError(
      "Field 'quietHoursUtc.startHour' must be an integer between 0 and 23.",
    );
  }
  if (
    typeof raw.endHour !== "number" ||
    !Number.isInteger(raw.endHour) ||
    raw.endHour < 0 ||
    raw.endHour > 23
  ) {
    throw new NotificationsValidationError(
      "Field 'quietHoursUtc.endHour' must be an integer between 0 and 23.",
    );
  }
  const bypassCritical = raw.bypassCritical === undefined ? true : raw.bypassCritical;
  if (typeof bypassCritical !== "boolean") {
    throw new NotificationsValidationError(
      "Field 'quietHoursUtc.bypassCritical' must be a boolean.",
    );
  }
  return {
    enabled: raw.enabled,
    startHour: raw.startHour,
    endHour: raw.endHour,
    bypassCritical,
  };
}

function validateAllowedWebhookHostsList(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new NotificationsValidationError("Field 'allowedWebhookHosts' must be an array.");
  }
  if (raw.length > MAX_ALLOWED_WEBHOOK_HOSTS) {
    throw new NotificationsValidationError(
      `Field 'allowedWebhookHosts' exceeds maximum of ${MAX_ALLOWED_WEBHOOK_HOSTS} hosts.`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const normalized = validateAllowedWebhookHost(item as string);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function resolvePreservedWebhookUrl(
  suppliedUrl: unknown,
  suppliedMasked: unknown,
  existingRule: NotificationRule | undefined,
): string | undefined {
  const existingUrl = existingRule?.channel === "webhook" ? existingRule.webhookUrl : undefined;

  if (suppliedUrl !== undefined) {
    if (typeof suppliedUrl !== "string") {
      throw new NotificationsValidationError("Field 'webhookUrl' must be a string.");
    }
    const trimmed = suppliedUrl.trim();
    if (isMaskedWebhookPlaceholder(trimmed)) {
      if (existingUrl && maskWebhookUrlForDisplay(existingUrl) === trimmed) {
        return existingUrl;
      }
      throw new NotificationsValidationError(
        "Cannot save a redacted webhook URL placeholder without a matching existing rule; supply the full webhook URL.",
      );
    }
    return trimmed;
  }

  if (suppliedMasked !== undefined) {
    if (typeof suppliedMasked !== "string") {
      throw new NotificationsValidationError("Field 'maskedWebhookUrl' must be a string.");
    }
    const trimmedMasked = suppliedMasked.trim();
    if (existingUrl && maskWebhookUrlForDisplay(existingUrl) === trimmedMasked) {
      return existingUrl;
    }
    throw new NotificationsValidationError(
      "Cannot create or retarget a webhook rule from 'maskedWebhookUrl'; supply 'webhookUrl'.",
    );
  }

  return existingUrl;
}

export function validateNotificationRule(
  raw: unknown,
  opts: {
    allowedWebhookHosts: readonly string[];
    existingRule?: NotificationRule;
    homeDir?: string;
  },
): NotificationRule {
  if (!isPlainObject(raw)) {
    throw new NotificationsValidationError("Each notification rule must be a plain object.");
  }
  const ctx = buildScrubContext(opts.homeDir);
  assertCleanKeys(raw, ALLOWED_RULE_KEYS, "notification rule", ctx, opts.homeDir);

  if (typeof raw.id !== "string" || !isSafeRuleIdWithContext(raw.id, ctx)) {
    throw new NotificationsValidationError(
      "Invalid rule 'id': expected 2..64 lowercase letters, digits, '-' or '_' without secrets, UUIDs, or host usernames.",
    );
  }
  const id = raw.id;

  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== "boolean") {
    throw new NotificationsValidationError(`Rule '${id}' field 'enabled' must be a boolean.`);
  }

  if (
    typeof raw.channel !== "string" ||
    !VALID_NOTIFICATION_CHANNELS.has(raw.channel as NotificationChannel)
  ) {
    throw new NotificationsValidationError(
      `Rule '${id}' field 'channel' must be one of: macos, webhook.`,
    );
  }
  const channel = raw.channel as NotificationChannel;

  if (!Array.isArray(raw.events) || raw.events.length === 0) {
    throw new NotificationsValidationError(
      `Rule '${id}' field 'events' must be a non-empty array of valid event kinds.`,
    );
  }
  if (raw.events.length > NOTIFICATION_EVENT_KINDS.length) {
    throw new NotificationsValidationError(
      `Rule '${id}' field 'events' exceeds maximum of ${NOTIFICATION_EVENT_KINDS.length} event kinds.`,
    );
  }
  const seenEvents = new Set<NotificationEventKind>();
  const events: NotificationEventKind[] = [];
  for (const ev of raw.events) {
    if (
      typeof ev !== "string" ||
      !VALID_NOTIFICATION_EVENT_KINDS.has(ev as NotificationEventKind)
    ) {
      throw new NotificationsValidationError(
        `Rule '${id}' contains invalid event kind. Allowed: ${NOTIFICATION_EVENT_KINDS.join(", ")}.`,
      );
    }
    const validEv = ev as NotificationEventKind;
    if (!seenEvents.has(validEv)) {
      seenEvents.add(validEv);
      events.push(validEv);
    }
  }

  const minSeverityRaw = raw.minSeverity === undefined ? "warning" : raw.minSeverity;
  if (
    typeof minSeverityRaw !== "string" ||
    !VALID_NOTIFICATION_SEVERITIES.has(minSeverityRaw as NotificationSeverity)
  ) {
    throw new NotificationsValidationError(
      `Rule '${id}' field 'minSeverity' must be one of: info, warning, critical.`,
    );
  }
  const minSeverity = minSeverityRaw as NotificationSeverity;

  let cooldownMinutes: number | undefined;
  if (raw.cooldownMinutes !== undefined) {
    if (
      typeof raw.cooldownMinutes !== "number" ||
      !Number.isInteger(raw.cooldownMinutes) ||
      raw.cooldownMinutes < MIN_COOLDOWN_MINUTES ||
      raw.cooldownMinutes > MAX_COOLDOWN_MINUTES
    ) {
      throw new NotificationsValidationError(
        `Rule '${id}' field 'cooldownMinutes' must be an integer between ${MIN_COOLDOWN_MINUTES} and ${MAX_COOLDOWN_MINUTES}.`,
      );
    }
    cooldownMinutes = raw.cooldownMinutes;
  }

  let label: string | undefined;
  if (raw.label !== undefined) {
    if (typeof raw.label !== "string") {
      throw new NotificationsValidationError(`Rule '${id}' field 'label' must be a string.`);
    }
    if (raw.label.length > MAX_RULE_LABEL_CHARS) {
      throw new NotificationsValidationError(
        `Rule '${id}' field 'label' must be at most ${MAX_RULE_LABEL_CHARS} characters.`,
      );
    }
    const scrubbed = scrubWithContext(raw.label, ctx, opts.homeDir).slice(0, MAX_RULE_LABEL_CHARS);
    if (scrubbed) label = scrubbed;
  }

  let webhookUrl: string | undefined;
  let webhookFormat: NotificationWebhookFormat | undefined;

  if (channel === "webhook") {
    const resolvedUrl = resolvePreservedWebhookUrl(
      raw.webhookUrl,
      raw.maskedWebhookUrl,
      opts.existingRule,
    );
    if (!resolvedUrl) {
      throw new NotificationsValidationError(`Webhook rule '${id}' requires a valid 'webhookUrl'.`);
    }
    const validatedUrl = validateNotificationWebhookUrl(resolvedUrl, opts.allowedWebhookHosts);
    webhookUrl = validatedUrl.toString();

    const formatRaw = raw.webhookFormat === undefined ? "headrace_v1" : raw.webhookFormat;
    if (
      typeof formatRaw !== "string" ||
      !VALID_WEBHOOK_FORMATS.has(formatRaw as NotificationWebhookFormat)
    ) {
      throw new NotificationsValidationError(
        `Webhook rule '${id}' field 'webhookFormat' must be one of: headrace_v1, slack_text, discord_content.`,
      );
    }
    webhookFormat = formatRaw as NotificationWebhookFormat;
  } else {
    if (
      raw.webhookUrl !== undefined ||
      raw.maskedWebhookUrl !== undefined ||
      raw.webhookFormat !== undefined
    ) {
      throw new NotificationsValidationError(
        `macOS rule '${id}' cannot specify 'webhookUrl', 'maskedWebhookUrl', or 'webhookFormat'.`,
      );
    }
  }

  return {
    id,
    enabled,
    channel,
    events,
    minSeverity,
    ...(cooldownMinutes !== undefined ? { cooldownMinutes } : {}),
    ...(webhookUrl !== undefined ? { webhookUrl } : {}),
    ...(webhookFormat !== undefined ? { webhookFormat } : {}),
    ...(label !== undefined ? { label } : {}),
  };
}

/**
 * Strictly validates a notifications configuration patch or full document.
 * Preserves existing stored `webhookUrl` values when merging unchanged rules or
 * masked placeholders (`/[REDACTED_PATH]`) matching the same rule ID & origin.
 */
export function validateNotificationsConfig(
  raw: unknown,
  opts?: {
    mode?: "merge" | "replace";
    base?: NotificationsConfig;
    nowMs?: number;
    homeDir?: string;
  },
): NotificationsConfig {
  if (!isPlainObject(raw)) {
    throw new NotificationsValidationError("Notifications configuration must be a plain object.");
  }

  const mode = opts?.mode ?? "merge";
  if (mode !== "merge" && mode !== "replace") {
    throw new NotificationsValidationError("Invalid 'mode': expected 'merge' or 'replace'.");
  }

  const ctx = buildScrubContext(opts?.homeDir);
  assertCleanKeys(raw, ALLOWED_CONFIG_KEYS, "notifications config", ctx, opts?.homeDir);

  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw new NotificationsValidationError("Field 'schemaVersion' must be 1.");
  }

  const existingById = new Map<string, NotificationRule>();
  for (const r of opts?.base?.rules ?? []) {
    existingById.set(r.id, r);
  }

  const base: NotificationsConfig =
    mode === "replace"
      ? createDefaultNotificationsConfig()
      : {
          ...createDefaultNotificationsConfig(),
          ...(opts?.base ?? {}),
          allowedWebhookHosts: [...(opts?.base?.allowedWebhookHosts ?? [])],
          rules: [...(opts?.base?.rules ?? [])],
        };

  let enabled = base.enabled;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      throw new NotificationsValidationError("Field 'enabled' must be a boolean.");
    }
    enabled = raw.enabled;
  }

  let rateLimitPerMinute = base.rateLimitPerMinute;
  if (raw.rateLimitPerMinute !== undefined) {
    if (
      typeof raw.rateLimitPerMinute !== "number" ||
      !Number.isInteger(raw.rateLimitPerMinute) ||
      raw.rateLimitPerMinute < MIN_RATE_LIMIT_PER_MINUTE ||
      raw.rateLimitPerMinute > MAX_RATE_LIMIT_PER_MINUTE
    ) {
      throw new NotificationsValidationError(
        `Field 'rateLimitPerMinute' must be an integer between ${MIN_RATE_LIMIT_PER_MINUTE} and ${MAX_RATE_LIMIT_PER_MINUTE}.`,
      );
    }
    rateLimitPerMinute = raw.rateLimitPerMinute;
  }

  let defaultCooldownMinutes = base.defaultCooldownMinutes;
  if (raw.defaultCooldownMinutes !== undefined) {
    if (
      typeof raw.defaultCooldownMinutes !== "number" ||
      !Number.isInteger(raw.defaultCooldownMinutes) ||
      raw.defaultCooldownMinutes < MIN_COOLDOWN_MINUTES ||
      raw.defaultCooldownMinutes > MAX_COOLDOWN_MINUTES
    ) {
      throw new NotificationsValidationError(
        `Field 'defaultCooldownMinutes' must be an integer between ${MIN_COOLDOWN_MINUTES} and ${MAX_COOLDOWN_MINUTES}.`,
      );
    }
    defaultCooldownMinutes = raw.defaultCooldownMinutes;
  }

  let quietHoursUtc = base.quietHoursUtc;
  if (raw.quietHoursUtc !== undefined) {
    if (raw.quietHoursUtc === null) {
      quietHoursUtc = undefined;
    } else {
      quietHoursUtc = validateQuietHoursUtc(raw.quietHoursUtc, ctx, opts?.homeDir);
    }
  }

  const allowedWebhookHosts =
    raw.allowedWebhookHosts !== undefined
      ? validateAllowedWebhookHostsList(raw.allowedWebhookHosts)
      : validateAllowedWebhookHostsList(base.allowedWebhookHosts);

  let rules: NotificationRule[];
  if (raw.rules !== undefined) {
    if (!Array.isArray(raw.rules)) {
      throw new NotificationsValidationError("Field 'rules' must be an array.");
    }
    if (raw.rules.length > MAX_NOTIFICATION_RULES) {
      throw new NotificationsValidationError(
        `Field 'rules' exceeds maximum of ${MAX_NOTIFICATION_RULES} rules.`,
      );
    }
    const seenIds = new Set<string>();
    rules = [];
    for (const item of raw.rules) {
      const candidateId = isPlainObject(item) && typeof item.id === "string" ? item.id : undefined;
      const validated = validateNotificationRule(item, {
        allowedWebhookHosts,
        existingRule: candidateId ? existingById.get(candidateId) : undefined,
        homeDir: opts?.homeDir,
      });
      if (seenIds.has(validated.id)) {
        throw new NotificationsValidationError(
          `Duplicate notification rule ID '${validated.id}' is not allowed.`,
        );
      }
      seenIds.add(validated.id);
      rules.push(validated);
    }
  } else {
    // Re-validate inherited rules against the effective allowedWebhookHosts!
    rules = [];
    for (const existingRule of base.rules) {
      if (existingRule.channel === "webhook" && existingRule.webhookUrl) {
        validateNotificationWebhookUrl(existingRule.webhookUrl, allowedWebhookHosts);
      }
      rules.push({
        ...existingRule,
        events: [...existingRule.events],
      });
    }
  }

  const updatedAt =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs)
      ? new Date(opts.nowMs).toISOString()
      : new Date().toISOString();

  return {
    schemaVersion: 1,
    enabled,
    rateLimitPerMinute,
    defaultCooldownMinutes,
    ...(quietHoursUtc !== undefined ? { quietHoursUtc } : {}),
    allowedWebhookHosts,
    rules,
    updatedAt,
  };
}

/**
 * Projects a rule to a safe public view that NEVER exposes raw `webhookUrl`.
 */
export function projectSafeNotificationRule(
  rule: NotificationRule | SafeNotificationRule,
  homeDir?: string,
): SafeNotificationRule {
  const ctx = buildScrubContext(homeDir);
  const safeId = isSafeRuleIdWithContext(rule.id, ctx) ? rule.id : "redacted-rule";
  const channel: NotificationChannel = VALID_NOTIFICATION_CHANNELS.has(rule.channel)
    ? rule.channel
    : "macos";
  const events = Array.isArray(rule.events)
    ? [
        ...new Set(
          rule.events.filter((e): e is NotificationEventKind =>
            VALID_NOTIFICATION_EVENT_KINDS.has(e),
          ),
        ),
      ]
    : [];
  const minSeverity: NotificationSeverity = VALID_NOTIFICATION_SEVERITIES.has(rule.minSeverity)
    ? rule.minSeverity
    : "warning";

  const rawWebhook =
    "webhookUrl" in rule && typeof rule.webhookUrl === "string"
      ? rule.webhookUrl
      : "maskedWebhookUrl" in rule && typeof rule.maskedWebhookUrl === "string"
        ? rule.maskedWebhookUrl
        : undefined;
  const maskedWebhookUrl =
    channel === "webhook" && rawWebhook ? maskWebhookUrlForDisplay(rawWebhook) : undefined;
  const webhookFormat =
    channel === "webhook" && rule.webhookFormat && VALID_WEBHOOK_FORMATS.has(rule.webhookFormat)
      ? rule.webhookFormat
      : channel === "webhook"
        ? "headrace_v1"
        : undefined;
  const label =
    typeof rule.label === "string"
      ? scrubWithContext(rule.label, ctx, homeDir).slice(0, MAX_RULE_LABEL_CHARS) || undefined
      : undefined;

  return {
    id: safeId,
    enabled: Boolean(rule.enabled),
    channel,
    events,
    minSeverity,
    ...(typeof rule.cooldownMinutes === "number" &&
    Number.isInteger(rule.cooldownMinutes) &&
    rule.cooldownMinutes >= MIN_COOLDOWN_MINUTES &&
    rule.cooldownMinutes <= MAX_COOLDOWN_MINUTES
      ? { cooldownMinutes: rule.cooldownMinutes }
      : {}),
    ...(maskedWebhookUrl !== undefined ? { maskedWebhookUrl } : {}),
    ...(webhookFormat !== undefined ? { webhookFormat } : {}),
    ...(label !== undefined ? { label } : {}),
  };
}

/**
 * Projects a notifications config to a safe view (strips all raw `webhookUrl` fields,
 * emitting ONLY `maskedWebhookUrl`).
 */
export function projectSafeNotificationsConfig(
  config: NotificationsConfig | SafeNotificationsConfig,
  homeDir?: string,
): SafeNotificationsConfig {
  const safeHosts: string[] = [];
  if (Array.isArray(config.allowedWebhookHosts)) {
    for (const h of config.allowedWebhookHosts) {
      if (typeof h === "string") {
        try {
          const normalized = validateAllowedWebhookHost(h);
          if (!safeHosts.includes(normalized)) safeHosts.push(normalized);
        } catch {
          // Skip invalid host from untrusted input cleanly.
        }
      }
      if (safeHosts.length >= MAX_ALLOWED_WEBHOOK_HOSTS) break;
    }
  }

  const safeRules: SafeNotificationRule[] = [];
  if (Array.isArray(config.rules)) {
    for (const r of config.rules) {
      if (r && typeof r === "object") {
        safeRules.push(projectSafeNotificationRule(r, homeDir));
      }
      if (safeRules.length >= MAX_NOTIFICATION_RULES) break;
    }
  }

  const rateLimitPerMinute =
    typeof config.rateLimitPerMinute === "number" &&
    Number.isInteger(config.rateLimitPerMinute) &&
    config.rateLimitPerMinute >= MIN_RATE_LIMIT_PER_MINUTE &&
    config.rateLimitPerMinute <= MAX_RATE_LIMIT_PER_MINUTE
      ? config.rateLimitPerMinute
      : DEFAULT_RATE_LIMIT_PER_MINUTE;

  const defaultCooldownMinutes =
    typeof config.defaultCooldownMinutes === "number" &&
    Number.isInteger(config.defaultCooldownMinutes) &&
    config.defaultCooldownMinutes >= MIN_COOLDOWN_MINUTES &&
    config.defaultCooldownMinutes <= MAX_COOLDOWN_MINUTES
      ? config.defaultCooldownMinutes
      : DEFAULT_COOLDOWN_MINUTES;

  let quietHoursUtc: NotificationQuietHoursUtc | undefined;
  if (config.quietHoursUtc && typeof config.quietHoursUtc === "object") {
    const q = config.quietHoursUtc;
    if (
      typeof q.enabled === "boolean" &&
      typeof q.startHour === "number" &&
      Number.isInteger(q.startHour) &&
      q.startHour >= 0 &&
      q.startHour <= 23 &&
      typeof q.endHour === "number" &&
      Number.isInteger(q.endHour) &&
      q.endHour >= 0 &&
      q.endHour <= 23
    ) {
      quietHoursUtc = {
        enabled: q.enabled,
        startHour: q.startHour,
        endHour: q.endHour,
        bypassCritical: typeof q.bypassCritical === "boolean" ? q.bypassCritical : true,
      };
    }
  }

  const updatedAt =
    typeof config.updatedAt === "string" && Number.isFinite(Date.parse(config.updatedAt))
      ? new Date(Date.parse(config.updatedAt)).toISOString()
      : undefined;

  return {
    schemaVersion: 1,
    enabled: Boolean(config.enabled),
    rateLimitPerMinute,
    defaultCooldownMinutes,
    ...(quietHoursUtc !== undefined ? { quietHoursUtc } : {}),
    allowedWebhookHosts: safeHosts,
    rules: safeRules,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function projectSafeNotificationReceipt(
  receipt: NotificationDeliveryReceipt,
  homeDir?: string,
): NotificationDeliveryReceipt {
  const ctx = buildScrubContext(homeDir);
  const safeId =
    typeof receipt.id === "string" && /^[a-zA-Z0-9._-]{1,64}$/.test(receipt.id)
      ? receipt.id
      : "receipt";
  const timestamp =
    typeof receipt.timestamp === "string" && Number.isFinite(Date.parse(receipt.timestamp))
      ? new Date(Date.parse(receipt.timestamp)).toISOString()
      : new Date().toISOString();
  const ruleId = isSafeRuleIdWithContext(receipt.ruleId, ctx) ? receipt.ruleId : "redacted-rule";
  const channel: NotificationChannel = VALID_NOTIFICATION_CHANNELS.has(receipt.channel)
    ? receipt.channel
    : "macos";
  const eventType: NotificationEventKind = VALID_NOTIFICATION_EVENT_KINDS.has(receipt.eventType)
    ? receipt.eventType
    : "test";
  const severity: NotificationSeverity = VALID_NOTIFICATION_SEVERITIES.has(receipt.severity)
    ? receipt.severity
    : "info";
  const outcome: NotificationDeliveryOutcome = VALID_DELIVERY_OUTCOMES.has(receipt.outcome)
    ? receipt.outcome
    : "failed";

  const rawEpisode =
    typeof receipt.episodeKey === "string"
      ? stripAllAnsiAndControlChars(receipt.episodeKey).trim()
      : "";
  const episodeKey =
    rawEpisode &&
    SAFE_EPISODE_KEY_RE.test(rawEpisode) &&
    !SECRET_CHECK_REGEX.test(rawEpisode) &&
    !UUID_CHECK_REGEX.test(rawEpisode) &&
    !HEX_CHECK_REGEX.test(rawEpisode) &&
    !containsHostOsUsername(rawEpisode, ctx)
      ? rawEpisode
      : "episode";

  const maskedWebhookUrl =
    channel === "webhook" && typeof receipt.maskedWebhookUrl === "string"
      ? maskWebhookUrlForDisplay(receipt.maskedWebhookUrl)
      : undefined;
  const httpStatus =
    typeof receipt.httpStatus === "number" &&
    Number.isInteger(receipt.httpStatus) &&
    receipt.httpStatus >= 100 &&
    receipt.httpStatus <= 599
      ? receipt.httpStatus
      : undefined;
  const reason =
    typeof receipt.reason === "string"
      ? scrubWithContext(receipt.reason, ctx, homeDir).slice(0, 240) || undefined
      : undefined;
  const title =
    typeof receipt.title === "string"
      ? scrubWithContext(receipt.title, ctx, homeDir).slice(0, 160) || "Headrace Notification"
      : "Headrace Notification";

  return {
    id: safeId,
    timestamp,
    ruleId,
    channel,
    eventType,
    severity,
    episodeKey,
    outcome,
    ...(receipt.dryRun === true ? { dryRun: true } : {}),
    ...(maskedWebhookUrl !== undefined ? { maskedWebhookUrl } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(reason !== undefined ? { reason } : {}),
    title,
  };
}

export function computeNotificationsSummary(
  config: NotificationsConfig | SafeNotificationsConfig,
  state: NotificationsPersistedState,
  opts?: { nowMs?: number; legacyEnvActive?: boolean },
): NotificationsSummary {
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const cutoffMs = nowMs - DAY_MS;

  let sent24h = 0;
  let suppressed24h = 0;
  let failed24h = 0;

  for (const delivery of state.recentDeliveries) {
    if (delivery.dryRun === true || delivery.outcome === "dry_run") continue;
    const ts = Date.parse(delivery.timestamp);
    if (!Number.isFinite(ts) || ts < cutoffMs || ts > nowMs + 60_000) continue;
    if (delivery.outcome === "sent") {
      sent24h += 1;
    } else if (delivery.outcome === "failed") {
      failed24h += 1;
    } else if (delivery.outcome.startsWith("suppressed_")) {
      suppressed24h += 1;
    }
  }

  return {
    enabled: Boolean(config.enabled),
    ruleCount: config.rules.length,
    enabledRuleCount: config.rules.filter((r) => r.enabled).length,
    sent24h,
    suppressed24h,
    failed24h,
    legacyEnvActive: Boolean(opts?.legacyEnvActive),
  };
}

function assertRegularFileOrMissing(filePath: string): void {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symlinked path: ${filePath}`);
    }
    if (!st.isFile()) {
      throw new Error(`Refusing to operate on non-regular notifications file: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

function assertNotificationsConfigPathSafe(store: HeadraceStore): void {
  assertNotSymlink(store.homeDir);
  assertNotSymlink(store.notificationsPath);
  assertRegularFileOrMissing(store.notificationsPath);
}

function assertNotificationsStatePathSafe(store: HeadraceStore): void {
  assertNotSymlink(store.homeDir);
  assertNotSymlink(path.join(store.homeDir, "state"));
  assertNotSymlink(store.notificationsStatePath);
  assertRegularFileOrMissing(store.notificationsStatePath);
}

function loadRawConfigUnchecked(store: HeadraceStore, homeDir?: string): NotificationsConfig {
  assertNotificationsConfigPathSafe(store);
  let raw: unknown;
  try {
    raw = readJsonIfExists<unknown>(store.notificationsPath, null);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return createDefaultNotificationsConfig();
    }
    throw err;
  }
  if (!isPlainObject(raw) || raw.schemaVersion !== 1) {
    return createDefaultNotificationsConfig();
  }

  const allowedWebhookHosts: string[] = [];
  if (Array.isArray(raw.allowedWebhookHosts)) {
    for (const h of raw.allowedWebhookHosts) {
      if (typeof h === "string") {
        try {
          const norm = validateAllowedWebhookHost(h);
          if (!allowedWebhookHosts.includes(norm)) allowedWebhookHosts.push(norm);
        } catch {
          // Ignore malformed persisted host.
        }
      }
      if (allowedWebhookHosts.length >= MAX_ALLOWED_WEBHOOK_HOSTS) break;
    }
  }

  const rules: NotificationRule[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(raw.rules)) {
    for (const item of raw.rules) {
      try {
        const validated = validateNotificationRule(item, {
          allowedWebhookHosts,
          homeDir,
        });
        if (!seenIds.has(validated.id)) {
          seenIds.add(validated.id);
          rules.push(validated);
        }
      } catch {
        // Skip invalid persisted rule entry gracefully.
      }
      if (rules.length >= MAX_NOTIFICATION_RULES) break;
    }
  }

  const rateLimitPerMinute =
    typeof raw.rateLimitPerMinute === "number" &&
    Number.isInteger(raw.rateLimitPerMinute) &&
    raw.rateLimitPerMinute >= MIN_RATE_LIMIT_PER_MINUTE &&
    raw.rateLimitPerMinute <= MAX_RATE_LIMIT_PER_MINUTE
      ? raw.rateLimitPerMinute
      : DEFAULT_RATE_LIMIT_PER_MINUTE;

  const defaultCooldownMinutes =
    typeof raw.defaultCooldownMinutes === "number" &&
    Number.isInteger(raw.defaultCooldownMinutes) &&
    raw.defaultCooldownMinutes >= MIN_COOLDOWN_MINUTES &&
    raw.defaultCooldownMinutes <= MAX_COOLDOWN_MINUTES
      ? raw.defaultCooldownMinutes
      : DEFAULT_COOLDOWN_MINUTES;

  let quietHoursUtc: NotificationQuietHoursUtc | undefined;
  if (isPlainObject(raw.quietHoursUtc)) {
    try {
      quietHoursUtc = validateQuietHoursUtc(raw.quietHoursUtc, buildScrubContext(homeDir), homeDir);
    } catch {
      quietHoursUtc = undefined;
    }
  }

  const updatedAt =
    typeof raw.updatedAt === "string" && Number.isFinite(Date.parse(raw.updatedAt))
      ? new Date(Date.parse(raw.updatedAt)).toISOString()
      : undefined;

  return {
    schemaVersion: 1,
    enabled: raw.enabled === true,
    rateLimitPerMinute,
    defaultCooldownMinutes,
    ...(quietHoursUtc !== undefined ? { quietHoursUtc } : {}),
    allowedWebhookHosts,
    rules,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function loadNotificationsConfig(
  store: HeadraceStore,
  homeDir?: string,
): NotificationsConfig {
  return loadRawConfigUnchecked(store, homeDir ?? store.homeDir);
}

export async function saveNotificationsConfig(
  store: HeadraceStore,
  patch: unknown,
  opts?: {
    mode?: "merge" | "replace" | "reset";
    nowMs?: number;
    homeDir?: string;
  },
): Promise<NotificationsConfig> {
  const mode = opts?.mode ?? "merge";
  const effectiveHome = opts?.homeDir ?? store.homeDir;
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  // Fail closed BEFORE acquiring vault lock.
  assertNotificationsConfigPathSafe(store);
  store.initDirs();

  return withVaultLock(store.locksDir, NOTIFICATIONS_LOCK_KEY, async () => {
    // Re-check symlink & regular-file invariants INSIDE lock.
    assertNotificationsConfigPathSafe(store);
    const existing = loadRawConfigUnchecked(store, effectiveHome);

    let next: NotificationsConfig;
    if (mode === "reset") {
      next = {
        ...createDefaultNotificationsConfig(),
        updatedAt: new Date(nowMs).toISOString(),
      };
    } else {
      next = validateNotificationsConfig(patch, {
        mode,
        base: existing,
        nowMs,
        homeDir: effectiveHome,
      });
    }

    writeJsonAtomic(store.notificationsPath, next);
    return next;
  });
}

export interface AtomicNotificationsMutation {
  upsertRule?: unknown;
  enabled?: boolean;
  quietHoursBypassCritical?: boolean;
}

/**
 * Atomically reads persisted notifications config inside the `"notifications"` vault lock,
 * exposes ONLY `SafeNotificationsConfig` (zero raw webhook URLs) to `compute`, and commits
 * rule upsert + `enabled` + `quietHoursUtc.bypassCritical` in a single `writeJsonAtomic`
 * while preserving live `quietHoursUtc` hours/enabled state and all existing webhook secrets.
 */
export async function mutateNotificationsConfigAtomic<T>(
  store: HeadraceStore,
  compute: (safeExisting: SafeNotificationsConfig) => {
    mutation: AtomicNotificationsMutation;
    result: T;
  },
  opts?: { nowMs?: number; homeDir?: string },
): Promise<{ safeConfig: SafeNotificationsConfig; result: T }> {
  const effectiveHome = opts?.homeDir ?? store.homeDir;
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  assertNotificationsConfigPathSafe(store);
  store.initDirs();

  return withVaultLock(store.locksDir, NOTIFICATIONS_LOCK_KEY, async () => {
    assertNotificationsConfigPathSafe(store);
    const existing = loadRawConfigUnchecked(store, effectiveHome);
    const safeExisting = projectSafeNotificationsConfig(existing, effectiveHome);
    const { mutation, result } = compute(safeExisting);

    const nextRules = existing.rules.map((r) => ({ ...r, events: [...r.events] }));
    if (mutation.upsertRule !== undefined) {
      const ruleInput = mutation.upsertRule;
      const candidateId =
        isPlainObject(ruleInput) && typeof ruleInput.id === "string" ? ruleInput.id : undefined;
      const existingIdx = candidateId ? existing.rules.findIndex((r) => r.id === candidateId) : -1;
      const existingRule = existingIdx >= 0 ? existing.rules[existingIdx] : undefined;

      const validatedRule = validateNotificationRule(ruleInput, {
        allowedWebhookHosts: existing.allowedWebhookHosts,
        existingRule,
        homeDir: effectiveHome,
      });

      if (existingIdx >= 0) {
        nextRules[existingIdx] = validatedRule;
      } else {
        if (nextRules.length >= MAX_NOTIFICATION_RULES) {
          throw new NotificationsConflictError(
            `Maximum of ${MAX_NOTIFICATION_RULES} notification rules reached.`,
          );
        }
        nextRules.push(validatedRule);
      }
    }

    const nextEnabled =
      mutation.enabled !== undefined ? Boolean(mutation.enabled) : existing.enabled;

    let nextQuietHours = existing.quietHoursUtc ? { ...existing.quietHoursUtc } : undefined;
    if (mutation.quietHoursBypassCritical === true && nextQuietHours) {
      nextQuietHours = {
        ...nextQuietHours,
        bypassCritical: true,
      };
    }

    const nextConfig: NotificationsConfig = {
      ...existing,
      enabled: nextEnabled,
      ...(nextQuietHours !== undefined ? { quietHoursUtc: nextQuietHours } : {}),
      rules: nextRules,
      updatedAt: new Date(nowMs).toISOString(),
    };

    writeJsonAtomic(store.notificationsPath, nextConfig);
    return {
      safeConfig: projectSafeNotificationsConfig(nextConfig, effectiveHome),
      result,
    };
  });
}

export async function upsertNotificationRule(
  store: HeadraceStore,
  ruleInput: unknown,
  opts?: {
    allowHosts?: readonly string[];
    nowMs?: number;
    homeDir?: string;
  },
): Promise<{ config: NotificationsConfig; rule: NotificationRule; created: boolean }> {
  const effectiveHome = opts?.homeDir ?? store.homeDir;
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  assertNotificationsConfigPathSafe(store);
  store.initDirs();

  return withVaultLock(store.locksDir, NOTIFICATIONS_LOCK_KEY, async () => {
    assertNotificationsConfigPathSafe(store);
    const existing = loadRawConfigUnchecked(store, effectiveHome);

    const nextHosts = [...existing.allowedWebhookHosts];
    for (const host of opts?.allowHosts ?? []) {
      const validatedHost = validateAllowedWebhookHost(host);
      if (!nextHosts.includes(validatedHost)) {
        nextHosts.push(validatedHost);
      }
    }
    if (nextHosts.length > MAX_ALLOWED_WEBHOOK_HOSTS) {
      throw new NotificationsValidationError(
        `Allowed webhook hosts limit (${MAX_ALLOWED_WEBHOOK_HOSTS}) exceeded.`,
      );
    }

    const candidateId =
      isPlainObject(ruleInput) && typeof ruleInput.id === "string" ? ruleInput.id : undefined;
    const existingIdx = candidateId ? existing.rules.findIndex((r) => r.id === candidateId) : -1;
    const existingRule = existingIdx >= 0 ? existing.rules[existingIdx] : undefined;

    const validatedRule = validateNotificationRule(ruleInput, {
      allowedWebhookHosts: nextHosts,
      existingRule,
      homeDir: effectiveHome,
    });

    const nextRules = existing.rules.map((r) => ({ ...r, events: [...r.events] }));
    let created = false;
    if (existingIdx >= 0) {
      nextRules[existingIdx] = validatedRule;
    } else {
      if (nextRules.length >= MAX_NOTIFICATION_RULES) {
        throw new NotificationsConflictError(
          `Maximum of ${MAX_NOTIFICATION_RULES} notification rules reached.`,
        );
      }
      nextRules.push(validatedRule);
      created = true;
    }

    const nextConfig: NotificationsConfig = {
      ...existing,
      allowedWebhookHosts: nextHosts,
      rules: nextRules,
      updatedAt: new Date(nowMs).toISOString(),
    };
    writeJsonAtomic(store.notificationsPath, nextConfig);
    return { config: nextConfig, rule: validatedRule, created };
  });
}

export async function removeNotificationRule(
  store: HeadraceStore,
  ruleId: string,
  opts?: { nowMs?: number; homeDir?: string },
): Promise<{ deleted: boolean; config: NotificationsConfig }> {
  const effectiveHome = opts?.homeDir ?? store.homeDir;
  const safeId = assertSafeNotificationRuleId(ruleId, effectiveHome);
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  assertNotificationsConfigPathSafe(store);
  store.initDirs();

  return withVaultLock(store.locksDir, NOTIFICATIONS_LOCK_KEY, async () => {
    assertNotificationsConfigPathSafe(store);
    const existing = loadRawConfigUnchecked(store, effectiveHome);
    const filtered = existing.rules.filter((r) => r.id !== safeId);
    if (filtered.length === existing.rules.length) {
      return { deleted: false, config: existing };
    }
    const nextConfig: NotificationsConfig = {
      ...existing,
      rules: filtered,
      updatedAt: new Date(nowMs).toISOString(),
    };
    writeJsonAtomic(store.notificationsPath, nextConfig);
    return { deleted: true, config: nextConfig };
  });
}

export async function setNotificationsEnabled(
  store: HeadraceStore,
  enabled: boolean,
  opts?: { ruleId?: string; nowMs?: number; homeDir?: string },
): Promise<NotificationsConfig> {
  const effectiveHome = opts?.homeDir ?? store.homeDir;
  const safeId =
    opts?.ruleId !== undefined
      ? assertSafeNotificationRuleId(opts.ruleId, effectiveHome)
      : undefined;
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  assertNotificationsConfigPathSafe(store);
  store.initDirs();

  return withVaultLock(store.locksDir, NOTIFICATIONS_LOCK_KEY, async () => {
    assertNotificationsConfigPathSafe(store);
    const existing = loadRawConfigUnchecked(store, effectiveHome);

    if (safeId === undefined) {
      const nextConfig: NotificationsConfig = {
        ...existing,
        enabled: Boolean(enabled),
        updatedAt: new Date(nowMs).toISOString(),
      };
      writeJsonAtomic(store.notificationsPath, nextConfig);
      return nextConfig;
    }

    const idx = existing.rules.findIndex((r) => r.id === safeId);
    if (idx < 0) {
      throw new NotificationsNotFoundError(`Notification rule '${safeId}' not found.`);
    }
    const nextRules = existing.rules.map((r, i) =>
      i === idx ? { ...r, enabled: Boolean(enabled), events: [...r.events] } : r,
    );
    const nextConfig: NotificationsConfig = {
      ...existing,
      rules: nextRules,
      updatedAt: new Date(nowMs).toISOString(),
    };
    writeJsonAtomic(store.notificationsPath, nextConfig);
    return nextConfig;
  });
}

function loadRawStateUnchecked(
  store: HeadraceStore,
  homeDir?: string,
): NotificationsPersistedState {
  assertNotificationsStatePathSafe(store);
  let raw: unknown;
  try {
    raw = readJsonIfExists<unknown>(store.notificationsStatePath, null);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return createDefaultNotificationsState();
    }
    throw err;
  }
  if (!isPlainObject(raw) || raw.schemaVersion !== 1) {
    return createDefaultNotificationsState();
  }

  const recentDeliveries: NotificationDeliveryReceipt[] = [];
  if (Array.isArray(raw.recentDeliveries)) {
    for (const item of raw.recentDeliveries) {
      if (isPlainObject(item)) {
        recentDeliveries.push(
          projectSafeNotificationReceipt(item as unknown as NotificationDeliveryReceipt, homeDir),
        );
      }
      if (recentDeliveries.length >= MAX_RECENT_DELIVERIES) break;
    }
  }

  const lastDeliveredByKey: Record<string, string> = {};
  if (isPlainObject(raw.lastDeliveredByKey)) {
    const entries: Array<[string, string, number]> = [];
    for (const key of Object.getOwnPropertyNames(raw.lastDeliveredByKey)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
      const val = raw.lastDeliveredByKey[key];
      if (typeof val === "string") {
        const ms = Date.parse(val);
        if (Number.isFinite(ms)) {
          entries.push([key, new Date(ms).toISOString(), ms]);
        }
      }
    }
    entries.sort((a, b) => b[2] - a[2]);
    for (const [k, iso] of entries.slice(0, MAX_LAST_DELIVERED_KEYS)) {
      Object.defineProperty(lastDeliveredByKey, k, {
        value: iso,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  const updatedAt =
    typeof raw.updatedAt === "string" && Number.isFinite(Date.parse(raw.updatedAt))
      ? new Date(Date.parse(raw.updatedAt)).toISOString()
      : new Date().toISOString();

  return {
    schemaVersion: 1,
    updatedAt,
    recentDeliveries,
    lastDeliveredByKey,
  };
}

export function loadNotificationsState(
  store: HeadraceStore,
  homeDir?: string,
): NotificationsPersistedState {
  return loadRawStateUnchecked(store, homeDir ?? store.homeDir);
}

export async function recordNotificationDeliveries(
  store: HeadraceStore,
  receipts: readonly NotificationDeliveryReceipt[],
  cooldownUpdates: ReadonlyArray<{ key: string; deliveredAt: string }> = [],
  opts?: { nowMs?: number; homeDir?: string },
): Promise<NotificationsPersistedState> {
  const effectiveHome = opts?.homeDir ?? store.homeDir;
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  assertNotificationsStatePathSafe(store);
  store.initDirs();

  return withVaultLock(store.locksDir, NOTIFICATIONS_LOCK_KEY, async () => {
    assertNotificationsStatePathSafe(store);
    const current = loadRawStateUnchecked(store, effectiveHome);

    const safeNew = receipts.map((r) => projectSafeNotificationReceipt(r, effectiveHome));
    // Newest-first delivery history capped at MAX_RECENT_DELIVERIES (50).
    const mergedDeliveries = [...safeNew.reverse(), ...current.recentDeliveries].slice(
      0,
      MAX_RECENT_DELIVERIES,
    );

    const keyMap = new Map<string, { iso: string; ms: number }>();
    for (const key of Object.getOwnPropertyNames(current.lastDeliveredByKey)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
      const iso = current.lastDeliveredByKey[key];
      const ms = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
      if (typeof iso === "string" && Number.isFinite(ms)) {
        keyMap.set(key, { iso, ms });
      }
    }
    for (const upd of cooldownUpdates) {
      if (!upd.key || FORBIDDEN_PROTO_KEYS.has(upd.key)) continue;
      const ms = Date.parse(upd.deliveredAt);
      if (Number.isFinite(ms)) {
        keyMap.set(upd.key, { iso: new Date(ms).toISOString(), ms });
      }
    }
    const sortedKeys = [...keyMap.entries()]
      .sort((a, b) => b[1].ms - a[1].ms)
      .slice(0, MAX_LAST_DELIVERED_KEYS);
    const nextLastDelivered: Record<string, string> = {};
    for (const [k, v] of sortedKeys) {
      Object.defineProperty(nextLastDelivered, k, {
        value: v.iso,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    const nextState: NotificationsPersistedState = {
      schemaVersion: 1,
      updatedAt: new Date(nowMs).toISOString(),
      recentDeliveries: mergedDeliveries,
      lastDeliveredByKey: nextLastDelivered,
    };

    writeJsonAtomic(store.notificationsStatePath, nextState);
    return nextState;
  });
}

export function formatNotificationsStatusText(
  config: SafeNotificationsConfig,
  summary: NotificationsSummary,
  homeDir?: string,
): string {
  const quiet = config.quietHoursUtc?.enabled
    ? `${String(config.quietHoursUtc.startHour).padStart(2, "0")}:00-${String(config.quietHoursUtc.endHour).padStart(2, "0")}:00 UTC (bypassCritical=${config.quietHoursUtc.bypassCritical ? "yes" : "no"})`
    : "off";
  const hosts =
    config.allowedWebhookHosts.length > 0 ? config.allowedWebhookHosts.join(", ") : "(none)";
  const lines = [
    `Notifications: ${summary.enabled ? "enabled" : "disabled"}`,
    `  Rules:            ${summary.enabledRuleCount} enabled / ${summary.ruleCount} total`,
    `  Rate Limit:       ${config.rateLimitPerMinute}/min`,
    `  Default Cooldown: ${config.defaultCooldownMinutes}m`,
    `  Quiet Hours:      ${quiet}`,
    `  Allowed Hosts:    ${scrubNotificationText(hosts, homeDir)}`,
    `  Last 24h:         ${summary.sent24h} sent, ${summary.suppressed24h} suppressed, ${summary.failed24h} failed`,
    `  Legacy Env Hooks: ${summary.legacyEnvActive ? "active" : "inactive"}`,
  ];
  return lines.join("\n");
}

export function formatNotificationRulesTable(
  rules: readonly SafeNotificationRule[],
  homeDir?: string,
): string {
  if (rules.length === 0) {
    return "No notification rules configured.";
  }
  const lines = ["ID | ENABLED | CHANNEL | SEVERITY | COOLDOWN | EVENTS | TARGET"];
  for (const rule of rules) {
    const safe = projectSafeNotificationRule(rule, homeDir);
    const target =
      safe.channel === "webhook"
        ? `${safe.maskedWebhookUrl ?? REDACTED_WEBHOOK_PLACEHOLDER} (${safe.webhookFormat ?? "headrace_v1"})`
        : "macOS desktop";
    lines.push(
      `${safe.id} | ${safe.enabled ? "yes" : "no"} | ${safe.channel} | ${safe.minSeverity} | ${safe.cooldownMinutes !== undefined ? `${safe.cooldownMinutes}m` : "default"} | ${safe.events.join(",")} | ${target}`,
    );
  }
  return lines.join("\n");
}

export function formatNotificationHistoryTable(
  deliveries: readonly NotificationDeliveryReceipt[],
  homeDir?: string,
): string {
  if (deliveries.length === 0) {
    return "No notification deliveries recorded.";
  }
  const lines = ["TIMESTAMP | RULE | CHANNEL | EVENT | SEVERITY | OUTCOME | DETAIL"];
  for (const item of deliveries) {
    const safe = projectSafeNotificationReceipt(item, homeDir);
    const detail = safe.reason
      ? safe.reason
      : safe.maskedWebhookUrl
        ? `${safe.maskedWebhookUrl}${safe.httpStatus ? ` (HTTP ${safe.httpStatus})` : ""}`
        : safe.title;
    lines.push(
      `${safe.timestamp} | ${safe.ruleId} | ${safe.channel} | ${safe.eventType} | ${safe.severity} | ${safe.outcome} | ${detail}`,
    );
  }
  return lines.join("\n");
}
