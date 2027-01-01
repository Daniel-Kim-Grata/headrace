import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AccountRecord,
  type AccountTrajectoryForecast,
  type AlertsSummary,
  type AuditEntry,
  AuthBroker,
  type CalibrationReport,
  type CustomModelCatalogConfig,
  DEFAULT_REPORT_DAYS,
  type EfficiencyReport,
  type EmpiricalObservation,
  type ExecutiveReport,
  type ExecutiveReportDrillSummary,
  type GuardrailCurrentSpend,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  MAX_REPORT_DAYS,
  MIN_REPORT_DAYS,
  type ModelSpec,
  type NotificationsSummary,
  type PoolRunwayReport,
  QuotaTrajectoryTracker,
  type ReportFormat,
  ReportValidationError,
  type SafeNotificationsConfig,
  type ScheduledTaskRecord,
  type SpilloverLedgerEntry,
  type SubscriptionCostOverrideConfig,
  type TaskClass,
  type TelemetryHistoryPoint,
  buildExecutiveReport,
  collectLocalTelemetry,
  computeCurrentSpendFromStore,
  computeEfficiencyReport,
  computeNotificationsSummary,
  computePoolRunwayReport,
  computeStoreCalibration,
  evaluateGuardrails,
  formatExecutiveReportMarkdown,
  listSchedules,
  loadAlertStateFromStore,
  loadGuardrailsConfig,
  loadNotificationsConfig,
  loadNotificationsState,
  loadSubscriptionCostOverrides,
  parseReportDays,
  parseReportFormat,
  projectSafeExecutiveReport,
  projectSafeNotificationsConfig,
  readTelemetryHistoryPoints,
  redactPotentialSecrets,
  resolveAlertStatePath,
  resolveHeadraceHome,
  scrubReportText,
  summarizeAlertState,
} from "@headrace/core";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_REPORT_RESPONSE_BYTES = 8 * 1024 * 1024;
const GATEWAY_REPORT_TIMEOUT_MS = 10_000;
const MAX_ERROR_BODY_DISPLAY_CHARS = 240;

const UNREACHABLE_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const ALLOWED_REPORT_FLAGS = new Set([
  "days",
  "format",
  "output",
  "out",
  "json",
  "gateway",
  "auth-token-file",
  "plist-dir",
  "home",
  "help",
]);

const REPORT_USAGE = [
  "Usage:",
  `  headrace report [--days <${MIN_REPORT_DAYS}..${MAX_REPORT_DAYS}>] [--format md|markdown|json] [--output <path> | --out <path>]`,
  "                  [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
].join("\n");

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const HTTP_URL_REGEX = /https?:\/\/[^\s"'`<>|;,)\]}]+/gi;
const WEBHOOK_URL_HINT_REGEX =
  /(?:hooks\.|webhook|\/services\/|\/api\/webhooks\/|\/incoming-webhook)/i;
const SECRET_QUERY_URL_REGEX =
  /(?:[?&](?:token|key|api_key|apikey|secret|auth|sig|signature|access_token|password|passwd|webhook_token)=|https?:\/\/[^/\s:@]*:[^/\s@]+@)/i;
const TILDE_PATH_REGEX = /~\/[^\s"'`<>|;:,)\]}!?]+/g;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)\]}!?]+/gi;
const PRIVATE_OR_TEMP_PATH_REGEX =
  /(?:\/private\/[^\s"'`:,;<>|()[\]{}]+|(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|()[\]{}]+)/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)\]}!?]+/gi;

const BEARER_INLINE_REGEX = /\bBearer[ \t]+\S{3,}/gi;
const HEADRACE_TOKEN_REGEX = /(?:(?<![A-Za-z0-9_])(?:hrgw|hr)_)[A-Za-z0-9._-]+/gi;
const SECRET_PREFIX_TOKEN_REGEX =
  /(?:(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9._-]+|(?:sk|rk|pk)_[A-Za-z0-9._-]+|hf_[A-Za-z0-9._-]+)|xox[baprs]-[A-Za-z0-9._-]+|xai-[A-Za-z0-9._-]+|gsk_[A-Za-z0-9._-]+|ya29\.[A-Za-z0-9._-]+)/gi;
const GH_TOKEN_REGEX = /(?:(?<![A-Za-z0-9])gh[pousr]_|github_pat_)[A-Za-z0-9_-]+/gi;
const GOOGLE_KEY_REGEX = /AIza[0-9A-Za-z_-]{4,}/g;
const AWS_KEY_REGEX = /(?:AKIA|ASIA)[0-9A-Z]{6,}/g;
const GLPAT_TOKEN_REGEX = /glpat-[A-Za-z0-9._-]+/gi;
const JWT_TOKEN_REGEX = /eyJ[A-Za-z0-9._-]{3,}/g;
const EMAIL_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
const EMAIL_CHECK_REGEX = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|cus|usr|user|sub|proj|sess|workspace)_[A-Za-z0-9._-]+/gi;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;
const HEX_TOKEN_REGEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/gi;
const HEX_CHECK_REGEX = /[0-9a-f]{32,}/i;
const SECRET_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED(?:_[A-Z0-9_]+)?|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_MARKDOWN_USERNAME_WORDS = new Set([
  "headrace",
  "executive",
  "report",
  "summary",
  "generated",
  "window",
  "version",
  "overall",
  "health",
  "healthy",
  "attention",
  "action",
  "required",
  "headline",
  "metric",
  "metrics",
  "value",
  "blended",
  "monthly",
  "daily",
  "weekly",
  "horizon",
  "days",
  "hours",
  "cost",
  "spend",
  "projected",
  "observed",
  "rollover",
  "surplus",
  "waste",
  "reset",
  "quota",
  "subscription",
  "subscriptions",
  "billing",
  "unit",
  "units",
  "paid",
  "payg",
  "free",
  "credits",
  "configured",
  "inferred",
  "burn",
  "trend",
  "accelerating",
  "steady",
  "cooling",
  "idle",
  "remaining",
  "status",
  "history",
  "repository",
  "repositories",
  "repo",
  "repos",
  "turns",
  "sessions",
  "tokens",
  "cache",
  "prompt",
  "efficiency",
  "savings",
  "overhead",
  "sticky",
  "routing",
  "tool",
  "model",
  "models",
  "calibration",
  "empirical",
  "auth",
  "supervisor",
  "account",
  "accounts",
  "provider",
  "providers",
  "degraded",
  "offline",
  "disabled",
  "operations",
  "readiness",
  "guardrails",
  "budget",
  "policy",
  "scheduler",
  "alerts",
  "notifications",
  "resilience",
  "failover",
  "chaos",
  "drill",
  "score",
  "grade",
  "recommendations",
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "local",
  "custom",
  "admin",
  "root",
  "user",
  "home",
  "node",
  "unknown",
  "redacted",
  "default",
  "primary",
  "none",
  "json",
  "markdown",
  "utc",
  "total",
]);

export interface ReportCommandIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  signal?: AbortSignal;
}

export interface OfflineReportDrillContext {
  store: HeadraceStore;
  accounts: readonly AccountRecord[];
  guardrailsConfig?: GuardrailsConfig;
  currentSpend?: GuardrailCurrentSpend;
  notificationsConfig?: SafeNotificationsConfig;
  trajectories?: Readonly<Record<string, AccountTrajectoryForecast>>;
  observations?: readonly EmpiricalObservation[];
  customModelCatalog?: Readonly<Record<string, ModelSpec>>;
  customBenchmarkPriors?: Readonly<Record<string, Partial<Record<TaskClass, number>>>>;
  nowMs: number;
  homeDir: string;
}

export interface ReportCommandHelpers extends Partial<CliCommandHelpers> {
  resolveHomeDir?: (homeOverride?: string) => string;
  runOfflineDrillSummary?: (
    ctx: OfflineReportDrillContext,
  ) => ExecutiveReportDrillSummary | undefined | Promise<ExecutiveReportDrillSummary | undefined>;
  [key: string]: unknown;
}

export interface RunReportCommandParams {
  positionals?: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs?: number;
  io: ReportCommandIo;
  helpers?: ReportCommandHelpers;
  deps?: CliRuntimeDeps;
}

export interface ReportCommandCallHelpers extends ReportCommandHelpers {
  store?: HeadraceStore;
  homeOverride?: string;
  nowMs?: number;
  io?: ReportCommandIo;
  deps?: CliRuntimeDeps;
}

export interface ReportOutputMetadata {
  written: string;
  format: ReportFormat;
  days: number;
  source: "gateway" | "local";
  bytes: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function safeRealpathSync(target: string | undefined): string | undefined {
  if (typeof target !== "string" || !target.trim()) return undefined;
  try {
    return fs.realpathSync(target);
  } catch {
    return undefined;
  }
}

function fileExistsNonSymlink(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function resolveUserHomeDir(
  deps?: CliRuntimeDeps,
  helpers?: ReportCommandHelpers,
  homeOverride?: string,
): string {
  const fromEnv = deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME;
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return fromEnv;
  }
  if (helpers && typeof helpers.resolveHomeDir === "function") {
    try {
      const resolved = helpers.resolveHomeDir(homeOverride);
      if (typeof resolved === "string" && resolved.trim()) return resolved;
    } catch {
      // Fall back to os.homedir().
    }
  }
  return os.homedir();
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1];
    if (ch === "/" || ch === "\\") {
      end -= 1;
    } else {
      break;
    }
  }
  return end < value.length ? value.slice(0, end) : value;
}

function extractUsernamesFromPath(dir: string | undefined): string[] {
  if (typeof dir !== "string" || !dir.trim()) return [];
  const found: string[] = [];
  const normalized = stripTrailingSlashes(dir.trim());
  const posixMatch = /^(?:\/private)?\/(?:Users|home)\/([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (posixMatch?.[1]) found.push(posixMatch[1].trim());
  const winMatch = /^[A-Za-z]:[\\/]Users[\\/]([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (winMatch?.[1]) found.push(winMatch[1].trim());
  const nestedMatch = /(?:^|[\\/])(?:Users|home)[\\/]([^/\\]+)(?:$|[\\/])/i.exec(normalized);
  if (nestedMatch?.[1]) found.push(nestedMatch[1].trim());
  return found.filter((u) => u.length >= 3);
}

function collectScrubDirectories(homeDirs: Array<string | undefined>): {
  dirVariants: string[];
  osUsernames: string[];
} {
  const normalize = (value: string | undefined): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = stripTrailingSlashes(value.trim());
    if (trimmed.length <= 1 || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) {
      return undefined;
    }
    return trimmed;
  };

  const dirs = new Set<string>();
  const addDir = (candidate: string | undefined) => {
    for (const raw of [
      candidate,
      candidate ? path.resolve(candidate) : undefined,
      safeRealpathSync(candidate),
    ]) {
      const norm = normalize(raw);
      if (!norm) continue;
      dirs.add(norm);
      if (/^\/private\//i.test(norm)) {
        const stripped = norm.slice("/private".length);
        if (stripped.length > 1) dirs.add(stripped);
      }
    }
  };

  for (const h of homeDirs) addDir(h);
  try {
    addDir(os.homedir());
  } catch {
    // Ignore missing home directory.
  }
  try {
    addDir(os.tmpdir());
  } catch {
    // Ignore missing temp directory.
  }

  const userCandidates = new Set<string>();
  try {
    const username = os.userInfo().username?.trim();
    if (username && username.length >= 3) userCandidates.add(username);
  } catch {
    // Ignore environments without /etc/passwd entries.
  }
  for (const h of homeDirs) {
    for (const u of extractUsernamesFromPath(h)) userCandidates.add(u);
    for (const u of extractUsernamesFromPath(safeRealpathSync(h))) userCandidates.add(u);
  }
  try {
    for (const u of extractUsernamesFromPath(os.homedir())) userCandidates.add(u);
  } catch {
    // Ignore missing home directory.
  }

  const osUsernames = [...userCandidates]
    .filter((u) => u.length >= 3 && !RESERVED_MARKDOWN_USERNAME_WORDS.has(u.toLowerCase()))
    .sort((a, b) => b.length - a.length);

  return {
    dirVariants: [...dirs].sort((a, b) => b.length - a.length),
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

/**
 * Linear-time stripper for 7-bit CSI/OSC/DCS/SOS/PM/APC/ESC, 8-bit C1 (`0x80..0x9f`),
 * and C0/DEL controls while preserving `\n` so full-document multi-line PEM redaction
 * runs before any line splitting.
 */
function stripAnsiPreservingNewlines(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        i += 2;
        while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
        while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
        if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
        continue;
      }
      if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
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
      i += next >= 0x40 && next <= 0x7e ? 2 : 1;
      continue;
    }
    if (code === 0x9b) {
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
      if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
      continue;
    }
    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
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
    if (code === 0x0d) {
      if (i + 1 < len && raw.charCodeAt(i + 1) === 0x0a) {
        i += 1;
        continue;
      }
      out += "\n";
      i += 1;
      continue;
    }
    if (code === 0x0a) {
      out += "\n";
      i += 1;
      continue;
    }
    if (code === 0x09) {
      out += " ";
      i += 1;
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      i += 1;
      continue;
    }
    out += raw[i] ?? "";
    i += 1;
  }
  return out;
}

function makeScrubber(
  tokens: Array<string | undefined>,
  homeDirs: Array<string | undefined>,
): (text: string) => string {
  const activeTokens = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  const activeHomes = [
    ...new Set(homeDirs.filter((h): h is string => typeof h === "string" && h.trim().length > 0)),
  ];
  return (text: string): string => {
    let out = text;
    for (const tok of activeTokens) {
      out = out.split(tok).join("[REDACTED]");
    }
    out = redactPotentialSecrets(out);
    if (activeHomes.length === 0) {
      return scrubReportText(out);
    }
    for (const dir of activeHomes) {
      out = scrubReportText(out, dir);
    }
    return out;
  };
}

/**
 * Defense-in-depth multiline Markdown scrubber for gateway responses:
 * strips 7-bit/8-bit ANSI & control characters while preserving Markdown newlines,
 * runs full-document `redactPotentialSecrets` BEFORE any line splitting (preventing
 * multi-line PEM bypasses), and scrubs exact gateway tokens, webhook URLs, secret
 * prefixes, home/tmp paths, emails, opaque IDs, UUIDs, and host OS usernames.
 */
function scrubGatewayMarkdown(
  raw: string,
  tokens: Array<string | undefined>,
  homeDirs: Array<string | undefined>,
): string {
  const activeTokens = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  const { dirVariants, osUsernames } = collectScrubDirectories(homeDirs);

  let out = stripAnsiPreservingNewlines(raw);
  for (const tok of activeTokens) {
    out = out.split(tok).join("[REDACTED]");
  }

  out = redactPotentialSecrets(out);

  out = out.replace(HTTP_URL_REGEX, (rawUrl) => {
    let coreEnd = rawUrl.length;
    while (coreEnd > 0) {
      const ch = rawUrl[coreEnd - 1];
      if (ch === "." || ch === ":" || ch === "!" || ch === "?") {
        coreEnd -= 1;
      } else {
        break;
      }
    }
    const trailing = coreEnd < rawUrl.length ? rawUrl.slice(coreEnd) : "";
    const core = coreEnd < rawUrl.length ? rawUrl.slice(0, coreEnd) : rawUrl;
    if (WEBHOOK_URL_HINT_REGEX.test(core)) {
      return `[REDACTED_WEBHOOK_URL]${trailing}`;
    }
    const hasUser = osUsernames.some((u) =>
      new RegExp(`(?<![A-Za-z0-9])${escapeRegexLiteral(u)}(?![A-Za-z0-9])`, "i").test(core),
    );
    if (
      SECRET_QUERY_URL_REGEX.test(core) ||
      SECRET_CHECK_REGEX.test(core) ||
      UUID_CHECK_REGEX.test(core) ||
      HEX_CHECK_REGEX.test(core) ||
      EMAIL_CHECK_REGEX.test(core) ||
      hasUser
    ) {
      return `[REDACTED_URL]${trailing}`;
    }
    return rawUrl;
  });

  out = out
    .replace(FILE_URI_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>");

  for (const dir of dirVariants) {
    const prefix = dir.startsWith("/") && !/^\/private\//i.test(dir) ? "(?:/private)?" : "";
    out = out.replace(
      new RegExp(
        `${prefix}${escapeRegexLiteral(dir)}(?:(?=[\\\\/])[^\\s"'\`<>|;:,)\\]}!?]*|(?=$|[\\s"'\`<>|;:,).\\]}!?]))`,
        "gi",
      ),
      "<redacted-path>",
    );
  }

  out = out
    .replace(POSIX_HOME_PATH_REGEX, "<redacted-path>")
    .replace(PRIVATE_OR_TEMP_PATH_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>")
    .replace(TILDE_PATH_REGEX, "<redacted-path>")
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(SECRET_PREFIX_TOKEN_REGEX, "[REDACTED]")
    .replace(GLPAT_TOKEN_REGEX, "[REDACTED]")
    .replace(GH_TOKEN_REGEX, "[REDACTED]")
    .replace(GOOGLE_KEY_REGEX, "[REDACTED]")
    .replace(AWS_KEY_REGEX, "[REDACTED]")
    .replace(JWT_TOKEN_REGEX, "[REDACTED]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(HEX_TOKEN_REGEX, "[REDACTED]");

  for (const username of osUsernames) {
    const userRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegexLiteral(username)}(?![A-Za-z0-9])`,
      "gi",
    );
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(userRegex, "[redacted-user]"),
    );
  }

  return out
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .trim();
}

function scrubTokensInJsonValue(value: unknown, activeTokens: string[], depth = 0): unknown {
  if (activeTokens.length === 0 || depth > 24) return value;
  if (typeof value === "string") {
    let out = value;
    for (const tok of activeTokens) {
      out = out.split(tok).join("[REDACTED]");
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubTokensInJsonValue(item, activeTokens, depth + 1));
  }
  if (isPlainObject(value)) {
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      next[k] = scrubTokensInJsonValue(v, activeTokens, depth + 1);
    }
    return next;
  }
  return value;
}

function isMacOsSystemRootSymlink(dirPath: string): boolean {
  if (process.platform !== "darwin") return false;
  if (dirPath !== "/var" && dirPath !== "/tmp" && dirPath !== "/etc") return false;
  try {
    return fs.readlinkSync(dirPath) === `private${dirPath}`;
  } catch {
    return false;
  }
}

function assertSafeDestinationPath(resolvedOut: string): void {
  let destStat: fs.Stats | null = null;
  try {
    destStat = fs.lstatSync(resolvedOut);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  if (destStat) {
    if (destStat.isSymbolicLink()) {
      throw new Error(`Refusing to write executive report to symlinked path: ${resolvedOut}`);
    }
    if (destStat.isDirectory()) {
      throw new Error(`Refusing to write executive report to directory path: ${resolvedOut}`);
    }
    if (destStat.isFIFO() || !destStat.isFile()) {
      throw new Error(
        `Refusing to write executive report to non-regular file (FIFO/device/socket): ${resolvedOut}`,
      );
    }
  }
}

/**
 * Verifies every ancestor directory component from root down to `parentDir`, strictly
 * refusing symlinks (except OS-managed macOS `/var`, `/tmp`, `/etc` -> `private/...`),
 * FIFOs, and non-directories, and verifying `parentDir` itself exists as a real directory.
 */
function assertSafeParentAndAncestors(parentDir: string): void {
  const parsed = path.parse(parentDir);
  const root = parsed.root;
  const rel = path.relative(root, parentDir);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];

  let cursor = root;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) continue;
    cursor = path.join(cursor, seg);
    const isFinalParent = i === segments.length - 1;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`Output parent directory does not exist: ${parentDir}`);
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      if (isMacOsSystemRootSymlink(cursor)) {
        let targetStat: fs.Stats;
        try {
          targetStat = fs.statSync(cursor);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            throw new Error(`Output parent directory does not exist: ${parentDir}`);
          }
          throw err;
        }
        if (!targetStat.isDirectory()) {
          throw new Error(
            isFinalParent
              ? `Output parent path is not a regular directory: ${parentDir}`
              : `Output ancestor path is not a regular directory: ${cursor}`,
          );
        }
        continue;
      }
      throw new Error(
        isFinalParent
          ? `Refusing to write inside symlinked parent directory: ${cursor}`
          : `Refusing to write under symlinked ancestor directory: ${cursor}`,
      );
    }
    if (st.isFIFO() || !st.isDirectory()) {
      throw new Error(
        isFinalParent
          ? `Output parent path is not a regular directory: ${parentDir}`
          : `Output ancestor path is not a regular directory: ${cursor}`,
      );
    }
  }

  // Final direct check on parentDir itself (covers rootDir and direct macOS `/tmp`, `/var`, `/etc`).
  let finalStat: fs.Stats;
  try {
    finalStat = fs.lstatSync(parentDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Output parent directory does not exist: ${parentDir}`);
    }
    throw err;
  }
  if (finalStat.isSymbolicLink()) {
    if (isMacOsSystemRootSymlink(parentDir)) {
      let resolvedParentStat: fs.Stats;
      try {
        resolvedParentStat = fs.statSync(parentDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(`Output parent directory does not exist: ${parentDir}`);
        }
        throw err;
      }
      if (!resolvedParentStat.isDirectory()) {
        throw new Error(`Output parent path is not a regular directory: ${parentDir}`);
      }
      return;
    }
    throw new Error(`Refusing to write inside symlinked parent directory: ${parentDir}`);
  }
  if (finalStat.isFIFO() || !finalStat.isDirectory()) {
    throw new Error(`Output parent path is not a regular directory: ${parentDir}`);
  }
}

/**
 * Crash-safe atomic output writer for executive reports:
 * 1. Rejects empty paths and control characters (`<= 0x1f` / `0x7f..0x9f`).
 * 2. Walks ancestors + parent with `lstatSync`, refusing any symlink/FIFO/non-directory
 *    except macOS system root symlinks (`/var`, `/tmp`, `/etc`).
 * 3. Refuses existing target symlinks, directories, FIFOs, and non-regular files.
 * 4. Writes `.headrace-report.tmp.<pid>.<uuid>` via `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`
 *    mode `0o600`, `fchmodSync(fd, 0o600)`, full UTF-8 write loop, `fsyncSync(fd)`, `closeSync(fd)`.
 * 5. Re-verifies ancestors/parent/target right before `renameSync`; unlinks temp file on error.
 */
export function writeReportOutputAtomic(rawOutPath: string, content: string): string {
  if (typeof rawOutPath !== "string" || !rawOutPath.trim()) {
    throw new Error("Output path must be a non-empty file path.");
  }
  if (hasControlChar(rawOutPath)) {
    throw new Error("Output path must not contain control characters.");
  }

  const resolvedOut = path.resolve(rawOutPath.trim());
  const parentDir = path.dirname(resolvedOut);
  assertSafeParentAndAncestors(parentDir);
  assertSafeDestinationPath(resolvedOut);

  const tmpPath = path.join(parentDir, `.headrace-report.tmp.${process.pid}.${randomUUID()}`);
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | undefined;
  let createdTmp = false;
  try {
    fd = fs.openSync(tmpPath, openFlags, 0o600);
    createdTmp = true;
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.byteLength) {
      const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
      if (written <= 0) {
        throw new Error("Short write while writing executive report output.");
      }
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    // Re-verify ancestor, parent, and destination safety right before atomic rename (TOCTOU guard).
    assertSafeParentAndAncestors(parentDir);
    assertSafeDestinationPath(resolvedOut);
    fs.renameSync(tmpPath, resolvedOut);
    createdTmp = false;
    return resolvedOut;
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup failure.
      }
    }
    if (createdTmp) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error if temp file was already removed.
      }
    }
    throw err;
  }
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

function parseStrictJsonObject(rawText: string): {
  parsed: Record<string, unknown> | null;
  parseFailed: boolean;
} {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { parsed: null, parseFailed: false };
  }
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (isPlainObject(raw)) {
      return { parsed: raw, parseFailed: false };
    }
    return { parsed: null, parseFailed: true };
  } catch {
    return { parsed: null, parseFailed: true };
  }
}

/**
 * Always scrubs the FULL HTTP error body BEFORE truncating so secrets or host paths
 * straddling the truncation boundary can never evade redaction.
 */
function formatGatewayErrorMessage(
  status: number,
  text: string,
  parsed: Record<string, unknown> | null,
  parseFailed: boolean,
  scrub: (text: string) => string,
): string {
  if (parsed && typeof parsed.error === "string") {
    const scrubbed = scrub(parsed.error);
    const truncated =
      scrubbed.length > MAX_ERROR_BODY_DISPLAY_CHARS
        ? scrubbed.slice(0, MAX_ERROR_BODY_DISPLAY_CHARS)
        : scrubbed;
    return truncated || `Gateway returned HTTP ${status}.`;
  }
  if (parseFailed && text.trim()) {
    const scrubbed = scrub(text);
    const truncated =
      scrubbed.length > MAX_ERROR_BODY_DISPLAY_CHARS
        ? scrubbed.slice(0, MAX_ERROR_BODY_DISPLAY_CHARS)
        : scrubbed;
    return truncated || `Gateway returned HTTP ${status}.`;
  }
  return `Gateway returned HTTP ${status}.`;
}

function isExecutiveReportPayload(value: unknown): value is ExecutiveReport {
  if (!isPlainObject(value)) return false;
  return (
    value.schemaVersion === 1 &&
    typeof value.days === "number" &&
    isPlainObject(value.executiveSummary) &&
    isPlainObject(value.subscriptions) &&
    isPlainObject(value.spendAndHistory) &&
    isPlainObject(value.cacheEfficiency) &&
    isPlainObject(value.calibration) &&
    isPlainObject(value.authHealth) &&
    isPlainObject(value.operationsReadiness) &&
    isPlainObject(value.resilience) &&
    Array.isArray(value.recommendations)
  );
}

function buildRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(GATEWAY_REPORT_TIMEOUT_MS);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const forward = (sig: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(sig.reason);
    }
  };
  if (callerSignal.aborted) {
    forward(callerSignal);
    return controller.signal;
  }
  if (timeoutSignal.aborted) {
    forward(timeoutSignal);
    return controller.signal;
  }
  callerSignal.addEventListener("abort", () => forward(callerSignal), { once: true });
  timeoutSignal.addEventListener("abort", () => forward(timeoutSignal), { once: true });
  return controller.signal;
}

/**
 * Distinguishes loopback gateway connectivity failures (where clean offline fallback is safe)
 * from fail-closed errors such as redirect rejections, response-cap violations, TLS/URL errors,
 * or explicit caller cancellation.
 */
function isGatewayUnreachableError(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false;
  if (!(err instanceof Error)) return false;

  const msg = err.message.toLowerCase();
  const cause = (err as { cause?: unknown }).cause;
  const causeMsg = cause instanceof Error ? cause.message.toLowerCase() : "";
  const combinedMsg = `${msg} ${causeMsg}`;

  if (
    combinedMsg.includes("redirect") ||
    combinedMsg.includes("exceeded") ||
    combinedMsg.includes("limit") ||
    combinedMsg.includes("certificate") ||
    combinedMsg.includes("ssl") ||
    combinedMsg.includes("tls") ||
    combinedMsg.includes("invalid url")
  ) {
    return false;
  }

  const errCode = "code" in err ? String((err as { code?: unknown }).code ?? "").toUpperCase() : "";
  const causeCode =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "").toUpperCase()
      : "";
  const code = errCode || causeCode;
  if (code.startsWith("ERR_TLS_") || code.startsWith("CERT_") || code.includes("SSL")) {
    return false;
  }
  if (UNREACHABLE_NETWORK_CODES.has(code)) {
    return true;
  }
  if (err.name === "TimeoutError") {
    return true;
  }
  return (
    combinedMsg.includes("econnrefused") ||
    combinedMsg.includes("econnreset") ||
    combinedMsg.includes("ehostunreach") ||
    combinedMsg.includes("fetch failed") ||
    combinedMsg.includes("failed to fetch") ||
    combinedMsg.includes("socket hang up") ||
    combinedMsg.includes("network error")
  );
}

function* safeIterateLedgerEntries(store: HeadraceStore): Generator<SpilloverLedgerEntry> {
  try {
    for (const entry of store.iterateLedgerEntries()) {
      yield entry;
    }
  } catch {
    // Gracefully degrade when spillover ledger is absent or unreadable in offline mode.
  }
}

function normalizeInvocation(
  argsOrParams: readonly string[] | RunReportCommandParams,
  flagsArg?: Record<string, string | boolean>,
  helpersArg?: ReportCommandCallHelpers,
): {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs: number;
  io: ReportCommandIo;
  helpers?: ReportCommandHelpers;
  deps?: CliRuntimeDeps;
} {
  if (Array.isArray(argsOrParams)) {
    const flags = flagsArg ?? {};
    const flagHome =
      typeof flags.home === "string" && flags.home.trim() ? flags.home.trim() : undefined;
    const homeOverride = helpersArg?.homeOverride ?? flagHome;
    const store = helpersArg?.store ?? new HeadraceStore(resolveHeadraceHome(homeOverride));
    const io: ReportCommandIo = helpersArg?.io ?? {
      stdout: (line) => console.log(line),
      stderr: (line) => console.error(line),
    };
    const deps = helpersArg?.deps;
    const nowMs = deps?.nowMs ? deps.nowMs() : (helpersArg?.nowMs ?? Date.now());
    return {
      positionals: [...argsOrParams],
      flags,
      store,
      homeOverride,
      nowMs,
      io,
      helpers: helpersArg,
      deps,
    };
  }

  const params = argsOrParams as RunReportCommandParams;
  const flags = params.flags ?? {};
  const flagHome =
    typeof flags.home === "string" && flags.home.trim() ? flags.home.trim() : undefined;
  const homeOverride = params.homeOverride ?? flagHome;
  const nowMs = params.deps?.nowMs ? params.deps.nowMs() : (params.nowMs ?? Date.now());
  return {
    positionals: params.positionals ? [...params.positionals] : [],
    flags,
    store: params.store,
    homeOverride,
    nowMs,
    io: params.io,
    helpers: params.helpers,
    deps: params.deps,
  };
}

/**
 * Executes:
 * `headrace report [--days <7..90>] [--format md|markdown|json] [--output <path> | --out <path>] [--json] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--home <dir>]`
 */
export async function runReportCommand(params: RunReportCommandParams): Promise<number>;
export async function runReportCommand(
  args: readonly string[],
  flags: Record<string, string | boolean>,
  helpers?: ReportCommandCallHelpers,
): Promise<number>;
export async function runReportCommand(
  argsOrParams: readonly string[] | RunReportCommandParams,
  flagsArg?: Record<string, string | boolean>,
  helpersArg?: ReportCommandCallHelpers,
): Promise<number> {
  const { positionals, flags, store, homeOverride, nowMs, io, helpers, deps } = normalizeInvocation(
    argsOrParams,
    flagsArg,
    helpersArg,
  );

  const userHomeDir = resolveUserHomeDir(deps, helpers, homeOverride);
  const scrubHomeDirs = [store.homeDir, homeOverride, userHomeDir];
  const scrubLocal = makeScrubber([], scrubHomeDirs);

  if (flags.help === true) {
    io.stdout(REPORT_USAGE);
    return 0;
  }

  if (flags.help !== undefined && typeof flags.help !== "boolean") {
    io.stderr("Flag '--help' does not accept a value.");
    return 1;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_REPORT_FLAGS.has(key)) {
      const safeFlag = scrubLocal(key) || "unknown";
      io.stderr(
        `Unknown or unsupported flag '--${safeFlag}' for 'headrace report'.\n${REPORT_USAGE}`,
      );
      return 1;
    }
  }

  if (positionals.length > 0) {
    const safeArg = scrubLocal(positionals[0] ?? "") || "arg";
    io.stderr(`Unexpected argument '${safeArg}' for 'headrace report'.\n${REPORT_USAGE}`);
    return 1;
  }

  if (flags.json !== undefined && typeof flags.json !== "boolean") {
    io.stderr("Flag '--json' does not accept a value.");
    return 1;
  }

  if (flags.output !== undefined && flags.out !== undefined) {
    io.stderr("Flags '--output' and '--out' are mutually exclusive; specify only one.");
    return 1;
  }

  let outFilePath: string | undefined;
  const rawOutFlag = flags.output !== undefined ? flags.output : flags.out;
  const outFlagName = flags.output !== undefined ? "--output" : "--out";
  if (rawOutFlag !== undefined) {
    if (typeof rawOutFlag !== "string" || !rawOutFlag.trim()) {
      io.stderr(`Flag '${outFlagName}' requires a non-empty file path.`);
      return 1;
    }
    if (hasControlChar(rawOutFlag)) {
      io.stderr(`Flag '${outFlagName}' path must not contain control characters.`);
      return 1;
    }
    outFilePath = rawOutFlag.trim();
  }

  let days = DEFAULT_REPORT_DAYS;
  if (flags.days !== undefined) {
    if (typeof flags.days !== "string" || !/^\d+$/.test(flags.days.trim())) {
      io.stderr(
        `Flag '--days' requires an integer between ${MIN_REPORT_DAYS} and ${MAX_REPORT_DAYS}.`,
      );
      return 1;
    }
    try {
      days = parseReportDays(flags.days);
    } catch (err) {
      io.stderr(
        scrubLocal(
          err instanceof ReportValidationError || err instanceof Error
            ? err.message
            : `Flag '--days' requires an integer between ${MIN_REPORT_DAYS} and ${MAX_REPORT_DAYS}.`,
        ),
      );
      return 1;
    }
  }

  const asJson = flags.json === true;
  let reportFormat: ReportFormat;
  if (flags.format !== undefined) {
    if (typeof flags.format !== "string") {
      io.stderr("Flag '--format' must be 'md', 'markdown', or 'json'.");
      return 1;
    }
    try {
      reportFormat = parseReportFormat(flags.format);
    } catch (err) {
      io.stderr(
        scrubLocal(
          err instanceof ReportValidationError || err instanceof Error
            ? err.message
            : "Flag '--format' must be 'md', 'markdown', or 'json'.",
        ),
      );
      return 1;
    }
    if (asJson && reportFormat === "markdown" && !outFilePath) {
      io.stderr(
        "Cannot combine '--format md'/'--format markdown' with '--json' without '--output' (or '--out').",
      );
      return 1;
    }
  } else if (outFilePath) {
    reportFormat = "markdown";
  } else {
    reportFormat = asJson ? "json" : "markdown";
  }

  let plistDir: string | undefined;
  if (flags["plist-dir"] !== undefined) {
    if (typeof flags["plist-dir"] !== "string" || !flags["plist-dir"].trim()) {
      io.stderr("Flag '--plist-dir' requires a non-empty directory path.");
      return 1;
    }
    if (hasControlChar(flags["plist-dir"])) {
      io.stderr("Flag '--plist-dir' path must not contain control characters.");
      return 1;
    }
    plistDir = flags["plist-dir"].trim();
  }

  if (flags.home !== undefined) {
    if (typeof flags.home !== "string" || !flags.home.trim()) {
      io.stderr("Flag '--home' requires a non-empty directory path.");
      return 1;
    }
    if (hasControlChar(flags.home)) {
      io.stderr("Flag '--home' path must not contain control characters.");
      return 1;
    }
  }

  const projectSafeForAllHomes = (report: ExecutiveReport): ExecutiveReport => {
    let projected = projectSafeExecutiveReport(report, userHomeDir);
    if (path.resolve(store.homeDir) !== path.resolve(userHomeDir)) {
      projected = projectSafeExecutiveReport(projected, store.homeDir);
    }
    if (homeOverride && path.resolve(homeOverride) !== path.resolve(userHomeDir)) {
      projected = projectSafeExecutiveReport(projected, homeOverride);
    }
    return projected;
  };

  const emitPayload = (
    payload: string,
    meta: { source: "gateway" | "local" },
    scrubErr: (text: string) => string,
  ): number => {
    const filePayload = payload.endsWith("\n") ? payload : `${payload}\n`;
    if (outFilePath) {
      try {
        const writtenPath = writeReportOutputAtomic(outFilePath, filePayload);
        if (asJson) {
          const summary: ReportOutputMetadata = {
            written: writtenPath,
            format: reportFormat,
            days,
            source: meta.source,
            bytes: Buffer.byteLength(filePayload, "utf8"),
          };
          io.stdout(JSON.stringify(summary, null, 2));
        } else {
          io.stdout(`Exported executive report (${reportFormat}, ${days}d) to ${writtenPath}`);
        }
        return 0;
      } catch (err) {
        io.stderr(scrubErr(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    io.stdout(filePayload.endsWith("\n") ? filePayload.slice(0, -1) : filePayload);
    return 0;
  };

  // =========================================================================
  // GATEWAY-FIRST MODE (`resolveLocalGatewayBridgeTarget`, allowAdmin: false)
  // =========================================================================
  let rawGatewayUrl: string | undefined;
  let parsedGatewayUrl: URL | undefined;
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid HTTP or HTTPS URL.");
      return 1;
    }
    rawGatewayUrl = flags.gateway.trim();
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }
  }

  let authTokenFile: string | undefined;
  if (flags["auth-token-file"] !== undefined) {
    if (typeof flags["auth-token-file"] !== "string" || !flags["auth-token-file"].trim()) {
      io.stderr("Flag '--auth-token-file' requires a non-empty file path.");
      return 1;
    }
    if (hasControlChar(flags["auth-token-file"])) {
      io.stderr("Flag '--auth-token-file' path must not contain control characters.");
      return 1;
    }
    authTokenFile = flags["auth-token-file"].trim();
  }

  // CRITICAL pre-read refusal: NEVER touch vault/token files on disk for non-loopback URLs!
  if (parsedGatewayUrl && !isLoopbackUrl(parsedGatewayUrl) && authTokenFile) {
    io.stderr("Refusing to attach gateway auth token for a non-loopback '--gateway' URL.");
    return 1;
  }

  const env = deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv;
  const explicitGatewayConfig =
    rawGatewayUrl !== undefined || authTokenFile !== undefined || plistDir !== undefined;
  const isDefaultHome =
    homeOverride === undefined &&
    path.resolve(store.homeDir) === path.resolve(resolveHeadraceHome(env?.HEADRACE_HOME));
  const shouldTryGateway = explicitGatewayConfig || deps?.fetch !== undefined || isDefaultHome;

  if (shouldTryGateway) {
    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        allowAdmin: false,
        allowLiveSwarms: false,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env,
        readTokenFile:
          typeof helpers?.readGatewayTokenFile === "function"
            ? helpers.readGatewayTokenFile
            : undefined,
      });
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    // Defense-in-depth fail-closed guard after bridge target resolution.
    if (!target.isLoopback && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token for a non-loopback '--gateway' URL.");
      return 1;
    }

    const activeTokens = [target.authToken, target.adminToken].filter(
      (t): t is string => typeof t === "string" && t.length > 0,
    );
    const scrub = makeScrubber(activeTokens, scrubHomeDirs);
    const headers: Record<string, string> = {
      accept: reportFormat === "json" ? "application/json" : "text/markdown",
    };
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }

    const requestUrl = `${target.url}/api/report?days=${days}&format=${reportFormat}`;
    const fetchFn = deps?.fetch ?? fetch;

    let fallbackOffline = false;
    try {
      const res = await fetchFn(requestUrl, {
        method: "GET",
        headers,
        redirect: "error",
        signal: buildRequestSignal(io.signal),
      });
      const bodyText = await readBoundedResponseText(res, MAX_GATEWAY_REPORT_RESPONSE_BYTES);
      if (!res.ok) {
        const { parsed, parseFailed } = parseStrictJsonObject(bodyText);
        io.stderr(formatGatewayErrorMessage(res.status, bodyText, parsed, parseFailed, scrub));
        return 1;
      }

      if (reportFormat === "json") {
        const { parsed } = parseStrictJsonObject(bodyText);
        if (!isExecutiveReportPayload(parsed)) {
          io.stderr("Gateway returned an invalid executive report JSON payload.");
          return 1;
        }
        const tokenScrubbed = scrubTokensInJsonValue(parsed, activeTokens) as ExecutiveReport;
        const safeReport = projectSafeForAllHomes(tokenScrubbed);
        return emitPayload(
          `${JSON.stringify(safeReport, null, 2)}\n`,
          { source: "gateway" },
          scrub,
        );
      }

      const scrubbedMd = scrubGatewayMarkdown(bodyText, activeTokens, scrubHomeDirs);
      if (!scrubbedMd) {
        io.stderr("Gateway returned an empty executive report.");
        return 1;
      }
      return emitPayload(`${scrubbedMd}\n`, { source: "gateway" }, scrub);
    } catch (err) {
      // Only fall back to offline synthesis when a LOOPBACK gateway is unreachable.
      // Non-loopback errors, redirect rejections, response-cap violations, and caller aborts fail closed.
      if (target.isLoopback && isGatewayUnreachableError(err, io.signal)) {
        fallbackOffline = true;
      } else {
        io.stderr(scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    if (!fallbackOffline) {
      return 1;
    }
  }

  // =========================================================================
  // OFFLINE LOCAL SYNTHESIS MODE (strictly read-only across all local stores)
  // =========================================================================
  let accounts: AccountRecord[] = [];
  let trajectories: Record<string, AccountTrajectoryForecast> | undefined;
  let customModels: CustomModelCatalogConfig = {};
  try {
    // Load directly from store.loadPool() — NEVER call loadHydratedPoolContext/loadOrCreatePool
    // which fabricates synthetic demo accounts on an empty $HEADRACE_HOME.
    accounts = store.loadPool();
    if (accounts.length > 0) {
      const authBroker = new AuthBroker({ lockDir: store.locksDir });
      const trajectoryTracker = new QuotaTrajectoryTracker();
      try {
        authBroker.loadFromStore(store, accounts, trajectoryTracker, nowMs);
      } catch {
        // Ignore missing or unreadable auth-state.json in offline read paths.
      }
      try {
        authBroker.reconcileClock(accounts, nowMs);
      } catch {
        // Keep loaded accounts snapshot if clock reconciliation fails.
      }
      trajectoryTracker.recordPool(accounts, nowMs);
      trajectories = trajectoryTracker.forecastPool(accounts, nowMs);
    }
    try {
      customModels = store.loadCustomModels();
    } catch {
      customModels = {};
    }
  } catch {
    accounts = [];
    trajectories = undefined;
    customModels = {};
  }

  let historyPoints: TelemetryHistoryPoint[] = [];
  try {
    historyPoints = readTelemetryHistoryPoints(store, {
      days: Math.max(days, 30),
      nowMs,
    }).points;
  } catch {
    historyPoints = [];
  }

  let costOverrides: SubscriptionCostOverrideConfig = {};
  try {
    costOverrides = loadSubscriptionCostOverrides(store);
  } catch {
    costOverrides = {};
  }

  let telemetry: LocalTelemetrySnapshot | undefined;
  try {
    const collectFn = deps?.collectLocalTelemetry ?? collectLocalTelemetry;
    telemetry = await collectFn({
      pool: accounts,
      homeDir: userHomeDir,
      windowHours: 24,
      nowMs,
    });
  } catch {
    telemetry = undefined;
  }

  let runway: PoolRunwayReport | undefined;
  try {
    if (accounts.length > 0 || telemetry) {
      runway = computePoolRunwayReport({
        accounts,
        telemetry,
        nowMs,
      });
    }
  } catch {
    runway = undefined;
  }

  let efficiency: EfficiencyReport | undefined;
  try {
    let auditEntries: AuditEntry[] = [];
    try {
      auditEntries = store.readRecentAudit(500);
    } catch {
      auditEntries = [];
    }
    efficiency = computeEfficiencyReport({
      hours: 24,
      telemetry,
      ledgerEntries: safeIterateLedgerEntries(store),
      auditEntries,
      customModels: customModels.models,
      nowMs,
      homeDir: userHomeDir,
    });
  } catch {
    efficiency = undefined;
  }

  let calibration: CalibrationReport | undefined;
  try {
    calibration = computeStoreCalibration(store, {
      windowDays: days,
      customBenchmarkPriors: customModels.benchmarkPriors,
      nowMs,
    });
  } catch {
    calibration = undefined;
  }

  let guardrailsConfig: GuardrailsConfig | undefined;
  let currentSpend: GuardrailCurrentSpend | undefined;
  let guardrailsEvaluation: GuardrailEvaluationResult | undefined;
  try {
    if (fileExistsNonSymlink(store.guardrailsPath)) {
      guardrailsConfig = loadGuardrailsConfig(store);
      try {
        currentSpend = computeCurrentSpendFromStore(store, nowMs);
      } catch {
        currentSpend = { dailyUsd: 0, monthlyUsd: 0 };
      }
      guardrailsEvaluation = evaluateGuardrails({
        accounts,
        config: guardrailsConfig,
        trafficClass: "background",
        currentSpend,
        nowMs,
      });
    }
  } catch {
    guardrailsConfig = undefined;
    currentSpend = undefined;
    guardrailsEvaluation = undefined;
  }

  let schedules: ScheduledTaskRecord[] | undefined;
  try {
    const loadedSchedules = listSchedules(store, userHomeDir);
    if (loadedSchedules.length > 0) {
      schedules = loadedSchedules;
    }
  } catch {
    schedules = undefined;
  }

  let alertsSummary: AlertsSummary | undefined;
  try {
    const alertsPath = resolveAlertStatePath(store);
    if (fileExistsNonSymlink(alertsPath)) {
      const alertState = loadAlertStateFromStore(store);
      alertsSummary = summarizeAlertState(alertState);
    }
  } catch {
    alertsSummary = undefined;
  }

  let safeNotificationsConfig: SafeNotificationsConfig | undefined;
  let notificationsSummary: NotificationsSummary | undefined;
  try {
    const env = deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv ?? process.env;
    const legacyEnvActive = Boolean(
      env.HEADRACE_NOTIFY_MACOS === "1" || env.HEADRACE_ALERT_WEBHOOK_URL,
    );
    const hasNotifConfig = fileExistsNonSymlink(store.notificationsPath);
    const hasNotifState = fileExistsNonSymlink(store.notificationsStatePath);
    if (hasNotifConfig || hasNotifState || legacyEnvActive) {
      const rawNotifConfig = loadNotificationsConfig(store, userHomeDir);
      safeNotificationsConfig = projectSafeNotificationsConfig(rawNotifConfig, userHomeDir);
      const notifState = loadNotificationsState(store, userHomeDir);
      notificationsSummary = computeNotificationsSummary(safeNotificationsConfig, notifState, {
        nowMs,
        legacyEnvActive,
      });
    }
  } catch {
    safeNotificationsConfig = undefined;
    notificationsSummary = undefined;
  }

  let drill: ExecutiveReportDrillSummary | undefined;
  if (typeof helpers?.runOfflineDrillSummary === "function") {
    try {
      let observations: EmpiricalObservation[] | undefined;
      try {
        observations = store.loadObservations();
      } catch {
        observations = undefined;
      }
      drill = await helpers.runOfflineDrillSummary({
        store,
        accounts,
        guardrailsConfig,
        currentSpend,
        notificationsConfig: safeNotificationsConfig,
        trajectories,
        observations,
        customModelCatalog: customModels.models,
        customBenchmarkPriors: customModels.benchmarkPriors,
        nowMs,
        homeDir: userHomeDir,
      });
    } catch {
      drill = undefined;
    }
  }

  try {
    const report = buildExecutiveReport({
      days,
      nowMs,
      homeDir: userHomeDir,
      accounts,
      historyPoints,
      telemetry,
      runway,
      costOverrides,
      efficiency,
      calibration,
      guardrailsConfig,
      guardrailsEvaluation,
      schedules,
      alertsSummary,
      notificationsSummary,
      drill,
    });
    const safeReport = projectSafeForAllHomes(report);
    const payload =
      reportFormat === "json"
        ? `${JSON.stringify(safeReport, null, 2)}\n`
        : formatExecutiveReportMarkdown(safeReport, userHomeDir);
    return emitPayload(payload, { source: "local" }, scrubLocal);
  } catch (err) {
    io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
