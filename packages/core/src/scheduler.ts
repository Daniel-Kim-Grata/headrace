import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import { RecipeValidationError, assertSafeRecipeId } from "./recipes.js";
import {
  type HeadraceStore,
  assertNotSymlink,
  readJsonIfExists,
  writeJsonAtomic,
} from "./store.js";
import type {
  GuardrailEvaluationResult,
  ScheduleAdmissionResult,
  ScheduleRunEntry,
  ScheduleRunStatus,
  ScheduledTaskKind,
  ScheduledTaskRecord,
} from "./types.js";
import { withVaultLock } from "./vaultLock.js";

export const MAX_SCHEDULES = 32;
export const MIN_INTERVAL_MINUTES = 15;
export const MAX_INTERVAL_MINUTES = 10_080;
export const MAX_RECENT_RUNS = 10;
export const SCHEDULER_LOCK_KEY = "schedules";
export const SAFE_SCHEDULE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

export const VALID_SCHEDULE_KINDS: ReadonlySet<ScheduledTaskKind> = new Set<ScheduledTaskKind>([
  "alerts_evaluate",
  "autopilot_tick",
  "diagnostic_snapshot",
  "recipe_dry_run",
  "recipe_live",
]);

export const VALID_SCHEDULE_RUN_STATUSES: ReadonlySet<ScheduleRunStatus> =
  new Set<ScheduleRunStatus>(["ok", "skipped_headroom", "skipped_guardrail", "error"]);

const MINUTE_MS = 60_000;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_GOAL_CHARS = 2_000;
const MAX_RUN_SUMMARY_CHARS = 500;
const MAX_RUN_REASON_CHARS = 400;
const DAILY_UTC_RE = /^(\d{2}):(\d{2})$/;

export class ScheduleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleValidationError";
  }
}

export class ScheduleConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleConflictError";
  }
}

export class ScheduleNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleNotFoundError";
  }
}

export interface ScheduleCreateInput {
  id: string;
  kind: ScheduledTaskKind;
  enabled?: boolean;
  description?: string;
  intervalMinutes?: number;
  utcHour?: number;
  utcMinute?: number;
  recipeId?: string;
  goal?: string;
  allowLiveExecution?: boolean;
}

export interface ScheduleUpdatePatch {
  id?: string;
  kind?: ScheduledTaskKind;
  enabled?: boolean;
  description?: string | null;
  intervalMinutes?: number;
  utcHour?: number;
  utcMinute?: number;
  recipeId?: string;
  goal?: string | null;
  allowLiveExecution?: boolean;
}

export type ScheduleHeadroomSignal =
  | { admitted: boolean; reasons?: readonly string[] }
  | { evaluation: { admitted: boolean; reasons?: readonly string[] } };

export interface ScheduleMutationOptions {
  nowMs?: number;
  homeDir?: string;
}

interface PersistedSchedulesFile {
  schemaVersion: 1;
  updatedAt: string;
  schedules: ScheduledTaskRecord[];
}

export interface ValidatedScheduleCore {
  id: string;
  kind: ScheduledTaskKind;
  enabled: boolean;
  description?: string;
  intervalMinutes?: number;
  utcHour?: number;
  utcMinute?: number;
  recipeId?: string;
  goal?: string;
  allowLiveExecution?: boolean;
}

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const FORBIDDEN_EXEC_AND_PATH_KEYS = new Set([
  "command",
  "shell",
  "script",
  "exec",
  "args",
  "env",
  "cwd",
  "repodir",
  "workspacepath",
  "path",
  "home",
  "homedir",
  "configdir",
  "headracehome",
  "hook",
  "hooks",
  "cmd",
  "entrypoint",
  "binary",
]);

const ALLOWED_INPUT_KEYS = new Set([
  "id",
  "kind",
  "enabled",
  "description",
  "intervalMinutes",
  "utcHour",
  "utcMinute",
  "recipeId",
  "goal",
  "allowLiveExecution",
]);

const ALLOWED_PERSISTED_RECORD_KEYS = new Set([
  "schemaVersion",
  "id",
  "kind",
  "enabled",
  "description",
  "intervalMinutes",
  "utcHour",
  "utcMinute",
  "recipeId",
  "goal",
  "allowLiveExecution",
  "createdAt",
  "updatedAt",
  "lastRunAt",
  "lastStatus",
  "lastSkipReason",
  "nextRunAt",
  "runCount",
  "recentRuns",
]);

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_USER_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)\]}!?]+/gi;
const WINDOWS_USER_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)\]}!?]+/gi;
const TEMP_PATH_REGEX = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`<>|;:,)\]}!?]+/gi;
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|usr|user|sub|cus|proj|sess|workspace)_[A-Za-z0-9_-]{4,}(?![A-Za-z0-9])/gi;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{4,}/gi;
const HEADRACE_TOKEN_REGEX = /(?<![A-Za-z0-9])hr(?:gw)?_[A-Za-z0-9._-]{6,}(?![A-Za-z0-9])/gi;
const SECRET_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}|sk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{8,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9._-]{6,}|AIza[0-9A-Za-z_-]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{10,}|(?:gsk|hf)_[A-Za-z0-9_-]{10,}|ya29\.[A-Za-z0-9_.-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{12,})(?![A-Za-z0-9])/gi;
const STANDALONE_HEX_TOKEN_REGEX = /(?<![A-Za-z0-9])[a-f0-9]{32,}(?![A-Za-z0-9])/gi;
const SCHEDULE_ID_FORBIDDEN_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:hr_|hrgw_|sk-|sk_live_|sk_test_|rk_|pk_|gh[pousr]_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|hf_|eyJ|acct_|account_|org_|usr_|user_|sub_|cus_|proj_|sess_|workspace_)/i;
const SCHEDULE_ID_UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;
const SCHEDULE_ID_HEX_CHECK_REGEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/i;
const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;
const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_SCHEDULER_WORDS = new Set([
  "headrace",
  "scheduler",
  "schedule",
  "schedules",
  "gateway",
  "node",
  "root",
  "admin",
  "user",
  "home",
  "local",
  "custom",
  "alerts",
  "autopilot",
  "diagnostic",
  "diagnostics",
  "snapshot",
  "recipe",
  "recipes",
  "live",
  "dry",
  "run",
  "runs",
  "daily",
  "utc",
  "every",
  "interval",
  "enabled",
  "disabled",
  "admitted",
  "skipped",
  "headroom",
  "guardrail",
  "guardrails",
  "budget",
  "error",
  "status",
  "ok",
  "never",
  "none",
  "redacted",
  "default",
  "host",
  "memory",
  "disk",
  "swap",
  "cpu",
  "load",
  "swarm",
  "tick",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function toIsoOrNull(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function resolveMutationOptions(opts?: ScheduleMutationOptions | number): {
  nowMs: number;
  homeDir?: string;
} {
  if (typeof opts === "number") {
    return { nowMs: Number.isFinite(opts) ? opts : Date.now() };
  }
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  return {
    nowMs,
    ...(opts?.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  };
}

/**
 * Linear-time O(n) stripper for all 7-bit CSI/OSC/DCS/SOS/PM/APC/ESC and 8-bit C1
 * (`0x80..0x9f`) escape sequences and C0/DEL control characters.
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
        // 7-bit DCS (P), SOS (X), PM (^), APC (_)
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
    .filter((u) => u.length >= 3 && !RESERVED_SCHEDULER_WORDS.has(u.toLowerCase()))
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

function formatSafeKeyLabel(rawKey: string, ctx?: ScrubContext): string {
  if (
    !SAFE_KEY_DISPLAY_REGEX.test(rawKey) ||
    SCHEDULE_ID_FORBIDDEN_TOKEN_REGEX.test(rawKey) ||
    SCHEDULE_ID_UUID_CHECK_REGEX.test(rawKey) ||
    SCHEDULE_ID_HEX_CHECK_REGEX.test(rawKey) ||
    redactPotentialSecrets(rawKey) !== rawKey ||
    (ctx !== undefined && containsHostOsUsername(rawKey, ctx))
  ) {
    return "supplied";
  }
  return `'${rawKey}'`;
}

function scrubWithContext(raw: string, ctx: ScrubContext): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripAllAnsiAndControlChars(raw);

  // Redact explicit URIs and Windows/POSIX home & tmp paths (case-insensitive,
  // optional /private prefix, consuming full trailing path suffixes and bare-dir punctuation).
  out = out
    .replace(FILE_URI_REGEX, "<redacted-path>")
    .replace(WINDOWS_USER_PATH_REGEX, "<redacted-path>");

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
    .replace(POSIX_USER_PATH_REGEX, "<redacted-path>")
    .replace(WINDOWS_USER_PATH_REGEX, "<redacted-path>")
    .replace(TEMP_PATH_REGEX, "<redacted-path>")
    .replace(FILE_URI_REGEX, "<redacted-path>");

  out = redactPotentialSecrets(out);
  out = scrubSensitiveTelemetryText(out);
  out = out
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(SECRET_TOKEN_REGEX, "[REDACTED]")
    .replace(STANDALONE_HEX_TOKEN_REGEX, "[REDACTED]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]");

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

export function scrubSchedulerText(text: string, homeDir?: string): string {
  return scrubWithContext(text, buildScrubContext(homeDir));
}

function isSafeScheduleIdWithContext(raw: unknown, ctx: ScrubContext): raw is string {
  if (typeof raw !== "string" || raw !== raw.trim()) {
    return false;
  }
  if (
    !SAFE_SCHEDULE_ID_RE.test(raw) ||
    FORBIDDEN_PROTO_KEYS.has(raw) ||
    SCHEDULE_ID_FORBIDDEN_TOKEN_REGEX.test(raw) ||
    SCHEDULE_ID_UUID_CHECK_REGEX.test(raw) ||
    SCHEDULE_ID_HEX_CHECK_REGEX.test(raw) ||
    redactPotentialSecrets(raw) !== raw ||
    containsHostOsUsername(raw, ctx)
  ) {
    return false;
  }
  return true;
}

function assertSafeScheduleIdWithContext(raw: string, ctx: ScrubContext): string {
  if (!isSafeScheduleIdWithContext(raw, ctx)) {
    throw new ScheduleValidationError(
      "Invalid schedule ID: expected 2..64 trimmed lowercase letters, digits, '-' or '_' without secrets, opaque IDs, or host usernames.",
    );
  }
  return raw;
}

export function assertSafeScheduleId(raw: string, homeDir?: string): string {
  return assertSafeScheduleIdWithContext(raw, buildScrubContext(homeDir));
}

export function parseDailyUtcSpec(raw: string): { utcHour: number; utcMinute: number } {
  if (typeof raw !== "string") {
    throw new ScheduleValidationError(
      "Invalid daily UTC time: expected strict HH:MM format (00:00..23:59).",
    );
  }
  const trimmed = raw.trim();
  const match = DAILY_UTC_RE.exec(trimmed);
  if (!match) {
    throw new ScheduleValidationError(
      "Invalid daily UTC time: expected strict HH:MM format (00:00..23:59).",
    );
  }
  const utcHour = Number(match[1]);
  const utcMinute = Number(match[2]);
  if (
    !Number.isInteger(utcHour) ||
    utcHour < 0 ||
    utcHour > 23 ||
    !Number.isInteger(utcMinute) ||
    utcMinute < 0 ||
    utcMinute > 59
  ) {
    throw new ScheduleValidationError(
      `Invalid daily UTC time '${trimmed}': hour must be 00..23 and minute must be 00..59.`,
    );
  }
  return { utcHour, utcMinute };
}

function assertCleanObjectKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  contextLabel: string,
  ctx?: ScrubContext,
): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    const lower = key.trim().toLowerCase();
    const keyLabel = formatSafeKeyLabel(key, ctx);
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new ScheduleValidationError(`Forbidden prototype key ${keyLabel} in ${contextLabel}.`);
    }
    if (FORBIDDEN_EXEC_AND_PATH_KEYS.has(lower)) {
      throw new ScheduleValidationError(`Forbidden key ${keyLabel} in ${contextLabel}.`);
    }
    if (!allowedKeys.has(key)) {
      throw new ScheduleValidationError(
        `Unknown field ${keyLabel} in ${contextLabel}. Allowed fields: ${[...allowedKeys].join(", ")}.`,
      );
    }
  }
}

function validateScheduleCore(
  raw: Record<string, unknown>,
  defaultEnabled: boolean,
  ctx: ScrubContext,
): ValidatedScheduleCore {
  const id = assertSafeScheduleIdWithContext(raw.id as string, ctx);

  if (typeof raw.kind !== "string" || !VALID_SCHEDULE_KINDS.has(raw.kind as ScheduledTaskKind)) {
    throw new ScheduleValidationError(
      `Invalid 'kind': expected one of ${[...VALID_SCHEDULE_KINDS].join(", ")}.`,
    );
  }
  const kind = raw.kind as ScheduledTaskKind;

  let enabled = defaultEnabled;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      throw new ScheduleValidationError("Field 'enabled' must be a boolean.");
    }
    enabled = raw.enabled;
  }

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      throw new ScheduleValidationError("Field 'description' must be a string.");
    }
    if (raw.description.length > MAX_DESCRIPTION_CHARS) {
      throw new ScheduleValidationError(
        `Field 'description' must be at most ${MAX_DESCRIPTION_CHARS} characters.`,
      );
    }
    const scrubbedDesc = scrubWithContext(raw.description, ctx).slice(0, MAX_DESCRIPTION_CHARS);
    if (scrubbedDesc) {
      description = scrubbedDesc;
    }
  }

  // Strictly mutually exclusive cadence validation
  const hasInterval = raw.intervalMinutes !== undefined;
  const hasUtcHour = raw.utcHour !== undefined;
  const hasUtcMinute = raw.utcMinute !== undefined;

  if (hasInterval && (hasUtcHour || hasUtcMinute)) {
    throw new ScheduleValidationError(
      "Cadence fields are mutually exclusive: specify either 'intervalMinutes' or 'utcHour'/'utcMinute', not both.",
    );
  }
  if (!hasInterval && !hasUtcHour) {
    if (hasUtcMinute) {
      throw new ScheduleValidationError("Field 'utcMinute' requires 'utcHour'.");
    }
    throw new ScheduleValidationError(
      `Cadence is required: specify either 'intervalMinutes' (${MIN_INTERVAL_MINUTES}..${MAX_INTERVAL_MINUTES}) or 'utcHour' (0..23).`,
    );
  }

  let intervalMinutes: number | undefined;
  let utcHour: number | undefined;
  let utcMinute: number | undefined;

  if (hasInterval) {
    const val = raw.intervalMinutes;
    if (
      typeof val !== "number" ||
      !Number.isInteger(val) ||
      val < MIN_INTERVAL_MINUTES ||
      val > MAX_INTERVAL_MINUTES
    ) {
      throw new ScheduleValidationError(
        `Field 'intervalMinutes' must be an integer between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES}.`,
      );
    }
    intervalMinutes = val;
  } else {
    const hourVal = raw.utcHour;
    if (typeof hourVal !== "number" || !Number.isInteger(hourVal) || hourVal < 0 || hourVal > 23) {
      throw new ScheduleValidationError("Field 'utcHour' must be an integer between 0 and 23.");
    }
    utcHour = hourVal;

    if (hasUtcMinute) {
      const minVal = raw.utcMinute;
      if (typeof minVal !== "number" || !Number.isInteger(minVal) || minVal < 0 || minVal > 59) {
        throw new ScheduleValidationError("Field 'utcMinute' must be an integer between 0 and 59.");
      }
      utcMinute = minVal;
    } else {
      utcMinute = 0;
    }
  }

  // Kind-specific constraints
  const isRecipeKind = kind === "recipe_dry_run" || kind === "recipe_live";
  let recipeId: string | undefined;
  let goal: string | undefined;
  let allowLiveExecution: boolean | undefined;

  if (raw.allowLiveExecution !== undefined && typeof raw.allowLiveExecution !== "boolean") {
    throw new ScheduleValidationError("Field 'allowLiveExecution' must be a boolean.");
  }

  if (isRecipeKind) {
    if (raw.recipeId === undefined) {
      throw new ScheduleValidationError(`Schedule kind '${kind}' requires 'recipeId'.`);
    }
    try {
      recipeId = assertSafeRecipeId(raw.recipeId);
    } catch (err) {
      if (err instanceof RecipeValidationError) {
        throw new ScheduleValidationError(err.message);
      }
      throw new ScheduleValidationError("Invalid 'recipeId'.");
    }

    if (raw.goal !== undefined) {
      if (typeof raw.goal !== "string") {
        throw new ScheduleValidationError("Field 'goal' must be a string.");
      }
      if (raw.goal.length > MAX_GOAL_CHARS) {
        throw new ScheduleValidationError(
          `Field 'goal' must be at most ${MAX_GOAL_CHARS} characters.`,
        );
      }
      const scrubbedGoal = scrubWithContext(raw.goal, ctx).slice(0, MAX_GOAL_CHARS);
      if (scrubbedGoal) {
        goal = scrubbedGoal;
      }
    }

    if (kind === "recipe_live") {
      if (raw.allowLiveExecution !== true) {
        throw new ScheduleValidationError(
          "Schedule kind 'recipe_live' requires explicit 'allowLiveExecution: true'.",
        );
      }
      allowLiveExecution = true;
    } else if (raw.allowLiveExecution === true) {
      throw new ScheduleValidationError(
        "Field 'allowLiveExecution: true' is only permitted for schedule kind 'recipe_live'.",
      );
    }
  } else {
    if (raw.recipeId !== undefined) {
      throw new ScheduleValidationError(
        `Field 'recipeId' is not allowed for schedule kind '${kind}'.`,
      );
    }
    if (raw.goal !== undefined) {
      throw new ScheduleValidationError(`Field 'goal' is not allowed for schedule kind '${kind}'.`);
    }
    if (raw.allowLiveExecution === true) {
      throw new ScheduleValidationError(
        `Field 'allowLiveExecution: true' is not allowed for schedule kind '${kind}'.`,
      );
    }
  }

  return {
    id,
    kind,
    enabled,
    ...(description !== undefined ? { description } : {}),
    ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
    ...(utcHour !== undefined ? { utcHour, utcMinute: utcMinute ?? 0 } : {}),
    ...(recipeId !== undefined ? { recipeId } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(allowLiveExecution === true ? { allowLiveExecution: true } : {}),
  };
}

export function validateScheduleInput(
  raw: unknown,
  opts?: { defaultEnabled?: boolean; homeDir?: string },
): ValidatedScheduleCore {
  if (!isPlainObject(raw)) {
    throw new ScheduleValidationError("Schedule payload must be a plain JSON object.");
  }
  const ctx = buildScrubContext(opts?.homeDir);
  assertCleanObjectKeys(raw, ALLOWED_INPUT_KEYS, "schedule", ctx);
  return validateScheduleCore(raw, opts?.defaultEnabled ?? false, ctx);
}

/**
 * Pure next-run timestamp calculation in epoch ms (returns `null` when disabled).
 *
 * - Interval schedules: anchors to `lastRunAt ?? createdAt ?? nowMs` plus `intervalMinutes * 60_000`.
 * - Daily UTC schedules: computes today's `utcHour:utcMinute:00.000Z` slot; if `lastRunAt` is on or
 *   after today's slot (already ran today) OR `lastRunAt === null` and `createdAt > todaySlotMs`
 *   (created after today's slot passed), schedules tomorrow's UTC slot to prevent double-fires
 *   or surprise immediate fires on newly created schedules.
 */
export function computeNextRunMs(
  schedule: Pick<
    ScheduledTaskRecord,
    "enabled" | "intervalMinutes" | "utcHour" | "utcMinute" | "lastRunAt" | "createdAt"
  >,
  nowMs: number,
): number | null {
  if (!schedule.enabled) return null;
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const lastRunMs = parseTimestampMs(schedule.lastRunAt);
  const createdMs = parseTimestampMs(schedule.createdAt);

  if (typeof schedule.intervalMinutes === "number" && Number.isFinite(schedule.intervalMinutes)) {
    const intervalMs = Math.floor(schedule.intervalMinutes) * MINUTE_MS;
    if (intervalMs <= 0) return null;
    const anchorMs = lastRunMs ?? createdMs ?? safeNow;
    return anchorMs + intervalMs;
  }

  if (typeof schedule.utcHour === "number" && Number.isFinite(schedule.utcHour)) {
    const utcHour = Math.floor(schedule.utcHour);
    const utcMinute =
      typeof schedule.utcMinute === "number" && Number.isFinite(schedule.utcMinute)
        ? Math.floor(schedule.utcMinute)
        : 0;
    if (utcHour < 0 || utcHour > 23 || utcMinute < 0 || utcMinute > 59) {
      return null;
    }

    const nowDate = new Date(safeNow);
    const year = nowDate.getUTCFullYear();
    const month = nowDate.getUTCMonth();
    const day = nowDate.getUTCDate();
    const todaySlotMs = Date.UTC(year, month, day, utcHour, utcMinute, 0, 0);
    const tomorrowSlotMs = Date.UTC(year, month, day + 1, utcHour, utcMinute, 0, 0);

    if (lastRunMs !== null) {
      if (lastRunMs >= todaySlotMs) {
        return tomorrowSlotMs;
      }
      return todaySlotMs;
    }

    if (safeNow < todaySlotMs) {
      return todaySlotMs;
    }
    if (createdMs !== null && createdMs > todaySlotMs) {
      return tomorrowSlotMs;
    }
    return todaySlotMs;
  }

  return null;
}

export function isScheduleDue(
  schedule: Pick<
    ScheduledTaskRecord,
    "enabled" | "intervalMinutes" | "utcHour" | "utcMinute" | "lastRunAt" | "createdAt"
  >,
  nowMs: number,
): boolean {
  if (!schedule.enabled) return false;
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const nextRunMs = computeNextRunMs(schedule, safeNow);
  return nextRunMs !== null && nextRunMs <= safeNow;
}

/**
 * Pure two-stage admission gate:
 * 1. Host headroom check applies to ALL schedule kinds (`skipped_headroom`).
 * 2. For `recipe_live`: requires `allowLiveExecution === true` AND verifies guardrails do not
 *    report a hard budget breach or `block_non_free` / `downgrade_local` action (`skipped_guardrail`).
 */
export function evaluateScheduleAdmission(
  schedule: Pick<ScheduledTaskRecord, "kind" | "allowLiveExecution">,
  headroom: ScheduleHeadroomSignal | null | undefined,
  guardrails?: GuardrailEvaluationResult | null,
  homeDir?: string,
): ScheduleAdmissionResult {
  const ctx = buildScrubContext(homeDir);

  // Step 1: Headroom check for ALL kinds whenever headroom input is supplied.
  if (headroom !== undefined && headroom !== null) {
    const evalObj =
      typeof headroom === "object" && "evaluation" in headroom ? headroom.evaluation : headroom;
    if (!evalObj || evalObj.admitted !== true) {
      const rawReasons = Array.isArray(evalObj?.reasons)
        ? evalObj.reasons
            .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
            .map((r) => scrubWithContext(r, ctx))
            .filter((r) => r.length > 0)
        : [];
      const reason =
        rawReasons.length > 0
          ? rawReasons.join("; ").slice(0, MAX_RUN_REASON_CHARS)
          : "Host headroom below admission threshold.";
      return {
        admitted: false,
        status: "skipped_headroom",
        reason,
      };
    }
  }

  // Step 2: Live recipe execution requires explicit opt-in and passing guardrails.
  if (schedule.kind === "recipe_live") {
    if (schedule.allowLiveExecution !== true) {
      return {
        admitted: false,
        status: "skipped_guardrail",
        reason: "Live recipe execution requires explicit allowLiveExecution: true.",
      };
    }

    if (guardrails && guardrails.enabled !== false) {
      const blockedByHardBudget = guardrails.hardBudgetExceeded === true;
      const blockedByAction =
        guardrails.action === "block_non_free" || guardrails.action === "downgrade_local";
      if (blockedByHardBudget || blockedByAction) {
        const hardMessages = Array.isArray(guardrails.breaches)
          ? guardrails.breaches
              .filter((b) => b && b.severity === "hard" && typeof b.message === "string")
              .map((b) => scrubWithContext(b.message, ctx))
              .filter((m) => m.length > 0)
          : [];
        const fallbackMsg = blockedByAction
          ? `Guardrail action '${guardrails.action}' blocks scheduled live recipe execution.`
          : "Guardrail hard budget cap exceeded; blocking scheduled live recipe execution.";
        const reason = (hardMessages.length > 0 ? hardMessages.join("; ") : fallbackMsg).slice(
          0,
          MAX_RUN_REASON_CHARS,
        );
        return {
          admitted: false,
          status: "skipped_guardrail",
          reason,
        };
      }
    }
  }

  return { admitted: true };
}

function sanitizeRunEntry(raw: unknown, ctx: ScrubContext): ScheduleRunEntry | null {
  if (!isPlainObject(raw)) return null;
  const runAtMs = parseTimestampMs(raw.runAt);
  if (runAtMs === null) return null;
  if (
    typeof raw.status !== "string" ||
    !VALID_SCHEDULE_RUN_STATUSES.has(raw.status as ScheduleRunStatus)
  ) {
    return null;
  }
  const durationMs =
    typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
      ? Math.floor(raw.durationMs)
      : 0;
  const summary =
    typeof raw.summary === "string"
      ? scrubWithContext(raw.summary, ctx).slice(0, MAX_RUN_SUMMARY_CHARS)
      : "";
  const skipReason =
    typeof raw.skipReason === "string"
      ? scrubWithContext(raw.skipReason, ctx).slice(0, MAX_RUN_REASON_CHARS)
      : undefined;
  const error =
    typeof raw.error === "string"
      ? scrubWithContext(raw.error, ctx).slice(0, MAX_RUN_REASON_CHARS)
      : undefined;

  return {
    runAt: new Date(runAtMs).toISOString(),
    status: raw.status as ScheduleRunStatus,
    durationMs,
    summary: summary || `Run ${raw.status}`,
    ...(skipReason ? { skipReason } : {}),
    ...(error ? { error } : {}),
  };
}

export function projectSafeScheduleRecord(
  record: ScheduledTaskRecord,
  homeDir?: string,
): ScheduledTaskRecord {
  const ctx = buildScrubContext(homeDir);
  const rawId = typeof record.id === "string" ? record.id : "";
  const safeId = isSafeScheduleIdWithContext(rawId, ctx) ? rawId : "redacted-schedule";
  const safeKind: ScheduledTaskKind = VALID_SCHEDULE_KINDS.has(record.kind)
    ? record.kind
    : "alerts_evaluate";
  let safeRecipeId: string | undefined;
  if (typeof record.recipeId === "string") {
    try {
      safeRecipeId = assertSafeRecipeId(record.recipeId);
    } catch {
      safeRecipeId = undefined;
    }
  }
  const description =
    typeof record.description === "string"
      ? scrubWithContext(record.description, ctx).slice(0, MAX_DESCRIPTION_CHARS)
      : undefined;
  const goal =
    typeof record.goal === "string"
      ? scrubWithContext(record.goal, ctx).slice(0, MAX_GOAL_CHARS)
      : undefined;
  const lastSkipReason =
    typeof record.lastSkipReason === "string"
      ? scrubWithContext(record.lastSkipReason, ctx).slice(0, MAX_RUN_REASON_CHARS) || null
      : null;

  const recentRuns: ScheduleRunEntry[] = [];
  if (Array.isArray(record.recentRuns)) {
    for (const item of record.recentRuns) {
      const safeItem = sanitizeRunEntry(item, ctx);
      if (safeItem) {
        recentRuns.push(safeItem);
        if (recentRuns.length >= MAX_RECENT_RUNS) break;
      }
    }
  }

  const createdMs = parseTimestampMs(record.createdAt) ?? Date.now();
  const updatedMs = parseTimestampMs(record.updatedAt) ?? createdMs;
  const lastRunMs = parseTimestampMs(record.lastRunAt);
  const nextRunMs = record.enabled ? parseTimestampMs(record.nextRunAt) : null;
  const lastStatus =
    typeof record.lastStatus === "string" &&
    VALID_SCHEDULE_RUN_STATUSES.has(record.lastStatus as ScheduleRunStatus)
      ? record.lastStatus
      : null;
  const runCount =
    typeof record.runCount === "number" && Number.isFinite(record.runCount) && record.runCount >= 0
      ? Math.floor(record.runCount)
      : 0;

  return {
    schemaVersion: 1,
    id: safeId,
    kind: safeKind,
    enabled: Boolean(record.enabled),
    ...(description ? { description } : {}),
    ...(typeof record.intervalMinutes === "number" && Number.isInteger(record.intervalMinutes)
      ? { intervalMinutes: record.intervalMinutes }
      : {}),
    ...(typeof record.utcHour === "number" && Number.isInteger(record.utcHour)
      ? {
          utcHour: record.utcHour,
          utcMinute:
            typeof record.utcMinute === "number" && Number.isInteger(record.utcMinute)
              ? record.utcMinute
              : 0,
        }
      : {}),
    ...(safeRecipeId ? { recipeId: safeRecipeId } : {}),
    ...(goal ? { goal } : {}),
    ...(safeKind === "recipe_live" && record.allowLiveExecution === true
      ? { allowLiveExecution: true }
      : {}),
    createdAt: new Date(createdMs).toISOString(),
    updatedAt: new Date(updatedMs).toISOString(),
    lastRunAt: toIsoOrNull(lastRunMs),
    lastStatus,
    lastSkipReason,
    nextRunAt: toIsoOrNull(nextRunMs),
    runCount,
    recentRuns,
  };
}

function assertRegularFileOrMissing(filePath: string): void {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symlinked path: ${filePath}`);
    }
    if (!st.isFile()) {
      throw new Error(`Refusing to operate on non-regular schedule file: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

function loadRawSchedulesUnchecked(store: HeadraceStore, ctx: ScrubContext): ScheduledTaskRecord[] {
  assertNotSymlink(store.homeDir);
  assertNotSymlink(store.schedulesPath);
  assertRegularFileOrMissing(store.schedulesPath);

  let raw: unknown;
  try {
    raw = readJsonIfExists<unknown>(store.schedulesPath, null);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return [];
    }
    throw err;
  }
  if (!isPlainObject(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.schedules)) {
    return [];
  }

  const seen = new Set<string>();
  const out: ScheduledTaskRecord[] = [];
  for (const item of raw.schedules) {
    if (out.length >= MAX_SCHEDULES) break;
    if (!isPlainObject(item)) continue;
    try {
      assertCleanObjectKeys(item, ALLOWED_PERSISTED_RECORD_KEYS, "persisted schedule", ctx);
      const core = validateScheduleCore(item, false, ctx);
      if (seen.has(core.id)) continue;
      seen.add(core.id);

      const createdMs = parseTimestampMs(item.createdAt) ?? Date.now();
      const updatedMs = parseTimestampMs(item.updatedAt) ?? createdMs;
      const lastRunMs = parseTimestampMs(item.lastRunAt);
      const nextRunMs = core.enabled ? parseTimestampMs(item.nextRunAt) : null;
      const lastStatus =
        typeof item.lastStatus === "string" &&
        VALID_SCHEDULE_RUN_STATUSES.has(item.lastStatus as ScheduleRunStatus)
          ? (item.lastStatus as ScheduleRunStatus)
          : null;
      const lastSkipReason =
        typeof item.lastSkipReason === "string"
          ? scrubWithContext(item.lastSkipReason, ctx).slice(0, MAX_RUN_REASON_CHARS) || null
          : null;
      const runCount =
        typeof item.runCount === "number" && Number.isFinite(item.runCount) && item.runCount >= 0
          ? Math.floor(item.runCount)
          : 0;
      const recentRuns: ScheduleRunEntry[] = [];
      if (Array.isArray(item.recentRuns)) {
        for (const runItem of item.recentRuns) {
          const safeRun = sanitizeRunEntry(runItem, ctx);
          if (safeRun) {
            recentRuns.push(safeRun);
            if (recentRuns.length >= MAX_RECENT_RUNS) break;
          }
        }
      }

      out.push({
        schemaVersion: 1,
        ...core,
        createdAt: new Date(createdMs).toISOString(),
        updatedAt: new Date(updatedMs).toISOString(),
        lastRunAt: toIsoOrNull(lastRunMs),
        lastStatus,
        lastSkipReason,
        nextRunAt: toIsoOrNull(nextRunMs),
        runCount,
        recentRuns,
      });
    } catch {
      // Skip malformed entries rather than crashing reads.
    }
  }

  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function writeSchedulesFileAtomic(
  store: HeadraceStore,
  schedules: ScheduledTaskRecord[],
  nowMs: number,
): void {
  const sorted = [...schedules].sort((a, b) => a.id.localeCompare(b.id));
  const doc: PersistedSchedulesFile = {
    schemaVersion: 1,
    updatedAt: new Date(nowMs).toISOString(),
    schedules: sorted,
  };
  writeJsonAtomic(store.schedulesPath, doc);
}

async function withSchedulesLock<T>(store: HeadraceStore, fn: () => Promise<T>): Promise<T> {
  assertNotSymlink(store.homeDir);
  assertNotSymlink(store.schedulesPath);
  assertRegularFileOrMissing(store.schedulesPath);
  store.initDirs();

  return withVaultLock(store.locksDir, SCHEDULER_LOCK_KEY, async () => {
    assertNotSymlink(store.homeDir);
    assertNotSymlink(store.schedulesPath);
    assertRegularFileOrMissing(store.schedulesPath);
    return fn();
  });
}

export function listSchedules(store: HeadraceStore, homeDir?: string): ScheduledTaskRecord[] {
  const ctx = buildScrubContext(homeDir ?? store.homeDir);
  return loadRawSchedulesUnchecked(store, ctx);
}

export function getSchedule(
  store: HeadraceStore,
  id: string,
  homeDir?: string,
): ScheduledTaskRecord | null {
  const effectiveHome = homeDir ?? store.homeDir;
  const safeId = assertSafeScheduleId(id, effectiveHome);
  const schedules = listSchedules(store, effectiveHome);
  return schedules.find((s) => s.id === safeId) ?? null;
}

export async function createSchedule(
  store: HeadraceStore,
  rawInput: unknown,
  opts?: ScheduleMutationOptions | number,
): Promise<ScheduledTaskRecord> {
  const { nowMs, homeDir } = resolveMutationOptions(opts);
  const effectiveHome = homeDir ?? store.homeDir;
  const ctx = buildScrubContext(effectiveHome);
  const core = validateScheduleInput(rawInput, { defaultEnabled: false, homeDir: effectiveHome });

  return withSchedulesLock(store, async () => {
    const existing = loadRawSchedulesUnchecked(store, ctx);
    if (existing.some((s) => s.id === core.id)) {
      throw new ScheduleConflictError(`Schedule '${core.id}' already exists.`);
    }
    if (existing.length >= MAX_SCHEDULES) {
      throw new ScheduleValidationError(
        `Maximum of ${MAX_SCHEDULES} schedules reached; delete an unused schedule before creating another.`,
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    const record: ScheduledTaskRecord = {
      schemaVersion: 1,
      ...core,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastRunAt: null,
      lastStatus: null,
      lastSkipReason: null,
      nextRunAt: null,
      runCount: 0,
      recentRuns: [],
    };
    record.nextRunAt = toIsoOrNull(computeNextRunMs(record, nowMs));

    existing.push(record);
    writeSchedulesFileAtomic(store, existing, nowMs);
    return projectSafeScheduleRecord(record, effectiveHome);
  });
}

export async function upsertSchedule(
  store: HeadraceStore,
  rawInput: unknown,
  opts?: ScheduleMutationOptions | number,
): Promise<ScheduledTaskRecord> {
  const { nowMs, homeDir } = resolveMutationOptions(opts);
  const effectiveHome = homeDir ?? store.homeDir;
  const ctx = buildScrubContext(effectiveHome);
  if (!isPlainObject(rawInput)) {
    throw new ScheduleValidationError("Schedule payload must be a plain JSON object.");
  }
  assertCleanObjectKeys(rawInput, ALLOWED_INPUT_KEYS, "schedule", ctx);
  const hasExplicitEnabled = rawInput.enabled !== undefined;
  const validatedNew = validateScheduleCore(rawInput, false, ctx);

  return withSchedulesLock(store, async () => {
    const existing = loadRawSchedulesUnchecked(store, ctx);
    const idx = existing.findIndex((s) => s.id === validatedNew.id);
    const nowIso = new Date(nowMs).toISOString();

    if (idx < 0) {
      if (existing.length >= MAX_SCHEDULES) {
        throw new ScheduleValidationError(
          `Maximum of ${MAX_SCHEDULES} schedules reached; delete an unused schedule before creating another.`,
        );
      }
      const created: ScheduledTaskRecord = {
        schemaVersion: 1,
        ...validatedNew,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastRunAt: null,
        lastStatus: null,
        lastSkipReason: null,
        nextRunAt: null,
        runCount: 0,
        recentRuns: [],
      };
      created.nextRunAt = toIsoOrNull(computeNextRunMs(created, nowMs));
      existing.push(created);
      writeSchedulesFileAtomic(store, existing, nowMs);
      return projectSafeScheduleRecord(created, effectiveHome);
    }

    const prev = existing[idx] as ScheduledTaskRecord;
    const updated: ScheduledTaskRecord = {
      schemaVersion: 1,
      ...validatedNew,
      enabled: hasExplicitEnabled ? validatedNew.enabled : prev.enabled,
      createdAt: prev.createdAt,
      updatedAt: nowIso,
      lastRunAt: prev.lastRunAt,
      lastStatus: prev.lastStatus,
      lastSkipReason: prev.lastSkipReason ?? null,
      nextRunAt: null,
      runCount: prev.runCount,
      recentRuns: prev.recentRuns,
    };
    updated.nextRunAt = toIsoOrNull(computeNextRunMs(updated, nowMs));
    existing[idx] = updated;
    writeSchedulesFileAtomic(store, existing, nowMs);
    return projectSafeScheduleRecord(updated, effectiveHome);
  });
}

export async function updateSchedule(
  store: HeadraceStore,
  id: string,
  rawPatch: unknown,
  opts?: ScheduleMutationOptions | number,
): Promise<ScheduledTaskRecord> {
  const { nowMs, homeDir } = resolveMutationOptions(opts);
  const effectiveHome = homeDir ?? store.homeDir;
  const ctx = buildScrubContext(effectiveHome);
  const safeId = assertSafeScheduleIdWithContext(id, ctx);

  if (!isPlainObject(rawPatch)) {
    throw new ScheduleValidationError("Schedule update payload must be a plain JSON object.");
  }
  assertCleanObjectKeys(rawPatch, ALLOWED_INPUT_KEYS, "schedule update", ctx);
  if (rawPatch.id !== undefined && rawPatch.id !== safeId) {
    throw new ScheduleValidationError(`Body 'id' must match schedule ID '${safeId}'.`);
  }
  const updateKeys = Object.getOwnPropertyNames(rawPatch).filter((k) => k !== "id");
  if (updateKeys.length === 0) {
    throw new ScheduleValidationError("Schedule update must provide at least one field to update.");
  }
  // Reject mutually exclusive cadence fields supplied together in the patch itself.
  if (
    rawPatch.intervalMinutes !== undefined &&
    (rawPatch.utcHour !== undefined || rawPatch.utcMinute !== undefined)
  ) {
    throw new ScheduleValidationError(
      "Cadence fields are mutually exclusive: specify either 'intervalMinutes' or 'utcHour'/'utcMinute', not both.",
    );
  }

  return withSchedulesLock(store, async () => {
    const existing = loadRawSchedulesUnchecked(store, ctx);
    const idx = existing.findIndex((s) => s.id === safeId);
    if (idx < 0) {
      throw new ScheduleNotFoundError(`Schedule '${safeId}' not found.`);
    }
    const prev = existing[idx] as ScheduledTaskRecord;
    const merged: Record<string, unknown> = {
      id: safeId,
      kind: rawPatch.kind !== undefined ? rawPatch.kind : prev.kind,
      enabled: rawPatch.enabled !== undefined ? rawPatch.enabled : prev.enabled,
    };

    if (rawPatch.description !== undefined) {
      if (rawPatch.description !== null) {
        merged.description = rawPatch.description;
      }
    } else if (prev.description !== undefined) {
      merged.description = prev.description;
    }

    // Cadence switching: passing intervalMinutes clears utcHour/utcMinute; passing utcHour clears intervalMinutes.
    if (rawPatch.intervalMinutes !== undefined) {
      merged.intervalMinutes = rawPatch.intervalMinutes;
    } else if (rawPatch.utcHour !== undefined) {
      merged.utcHour = rawPatch.utcHour;
      if (rawPatch.utcMinute !== undefined) {
        merged.utcMinute = rawPatch.utcMinute;
      }
    } else if (rawPatch.utcMinute !== undefined) {
      if (prev.utcHour === undefined) {
        throw new ScheduleValidationError("Field 'utcMinute' requires 'utcHour'.");
      }
      merged.utcHour = prev.utcHour;
      merged.utcMinute = rawPatch.utcMinute;
    } else if (prev.intervalMinutes !== undefined) {
      merged.intervalMinutes = prev.intervalMinutes;
    } else if (prev.utcHour !== undefined) {
      merged.utcHour = prev.utcHour;
      merged.utcMinute = prev.utcMinute ?? 0;
    }

    const nextKind = merged.kind;
    const nextIsRecipe = nextKind === "recipe_dry_run" || nextKind === "recipe_live";
    if (rawPatch.recipeId !== undefined) {
      merged.recipeId = rawPatch.recipeId;
    } else if (nextIsRecipe && prev.recipeId !== undefined) {
      merged.recipeId = prev.recipeId;
    }

    if (rawPatch.goal !== undefined) {
      if (rawPatch.goal !== null) {
        merged.goal = rawPatch.goal;
      }
    } else if (nextIsRecipe && prev.goal !== undefined) {
      merged.goal = prev.goal;
    }

    if (rawPatch.allowLiveExecution !== undefined) {
      merged.allowLiveExecution = rawPatch.allowLiveExecution;
    } else if (nextKind === "recipe_live" && prev.allowLiveExecution === true) {
      merged.allowLiveExecution = true;
    }

    const core = validateScheduleCore(merged, prev.enabled, ctx);
    const nowIso = new Date(nowMs).toISOString();
    const updated: ScheduledTaskRecord = {
      schemaVersion: 1,
      ...core,
      createdAt: prev.createdAt,
      updatedAt: nowIso,
      lastRunAt: prev.lastRunAt,
      lastStatus: prev.lastStatus,
      lastSkipReason: prev.lastSkipReason ?? null,
      nextRunAt: null,
      runCount: prev.runCount,
      recentRuns: prev.recentRuns,
    };
    updated.nextRunAt = toIsoOrNull(computeNextRunMs(updated, nowMs));
    existing[idx] = updated;
    writeSchedulesFileAtomic(store, existing, nowMs);
    return projectSafeScheduleRecord(updated, effectiveHome);
  });
}

export async function setScheduleEnabled(
  store: HeadraceStore,
  id: string,
  enabled: boolean,
  opts?: ScheduleMutationOptions | number,
): Promise<ScheduledTaskRecord> {
  const { nowMs, homeDir } = resolveMutationOptions(opts);
  const effectiveHome = homeDir ?? store.homeDir;
  const ctx = buildScrubContext(effectiveHome);
  const safeId = assertSafeScheduleIdWithContext(id, ctx);
  if (typeof enabled !== "boolean") {
    throw new ScheduleValidationError("Field 'enabled' must be a boolean.");
  }

  return withSchedulesLock(store, async () => {
    const existing = loadRawSchedulesUnchecked(store, ctx);
    const idx = existing.findIndex((s) => s.id === safeId);
    if (idx < 0) {
      throw new ScheduleNotFoundError(`Schedule '${safeId}' not found.`);
    }
    const prev = existing[idx] as ScheduledTaskRecord;
    const updated: ScheduledTaskRecord = {
      ...prev,
      enabled,
      updatedAt: new Date(nowMs).toISOString(),
      nextRunAt: null,
    };
    updated.nextRunAt = toIsoOrNull(computeNextRunMs(updated, nowMs));
    existing[idx] = updated;
    writeSchedulesFileAtomic(store, existing, nowMs);
    return projectSafeScheduleRecord(updated, effectiveHome);
  });
}

export async function deleteSchedule(
  store: HeadraceStore,
  id: string,
  opts?: ScheduleMutationOptions | number,
): Promise<{ deleted: boolean; id: string }> {
  const { nowMs, homeDir } = resolveMutationOptions(opts);
  const effectiveHome = homeDir ?? store.homeDir;
  const ctx = buildScrubContext(effectiveHome);
  const safeId = assertSafeScheduleIdWithContext(id, ctx);

  return withSchedulesLock(store, async () => {
    const existing = loadRawSchedulesUnchecked(store, ctx);
    const idx = existing.findIndex((s) => s.id === safeId);
    if (idx < 0) {
      return { deleted: false, id: safeId };
    }
    existing.splice(idx, 1);
    writeSchedulesFileAtomic(store, existing, nowMs);
    return { deleted: true, id: safeId };
  });
}

export async function recordScheduleRun(
  store: HeadraceStore,
  id: string,
  entry: ScheduleRunEntry,
  opts?: ScheduleMutationOptions | number,
): Promise<ScheduledTaskRecord> {
  const { nowMs, homeDir } = resolveMutationOptions(opts);
  const effectiveHome = homeDir ?? store.homeDir;
  const ctx = buildScrubContext(effectiveHome);
  const safeId = assertSafeScheduleIdWithContext(id, ctx);

  const safeEntry = sanitizeRunEntry(entry, ctx);
  if (!safeEntry) {
    throw new ScheduleValidationError(
      "Invalid schedule run entry: expected valid runAt ISO timestamp and status.",
    );
  }
  const runAtMs = Date.parse(safeEntry.runAt);

  return withSchedulesLock(store, async () => {
    const existing = loadRawSchedulesUnchecked(store, ctx);
    const idx = existing.findIndex((s) => s.id === safeId);
    if (idx < 0) {
      throw new ScheduleNotFoundError(`Schedule '${safeId}' not found.`);
    }
    const prev = existing[idx] as ScheduledTaskRecord;
    const nextRecent = [safeEntry, ...prev.recentRuns].slice(0, MAX_RECENT_RUNS);
    const lastSkipReason =
      safeEntry.status === "skipped_headroom" || safeEntry.status === "skipped_guardrail"
        ? (safeEntry.skipReason ?? safeEntry.summary)
        : null;

    const updated: ScheduledTaskRecord = {
      ...prev,
      updatedAt: new Date(nowMs).toISOString(),
      lastRunAt: safeEntry.runAt,
      lastStatus: safeEntry.status,
      lastSkipReason,
      runCount: prev.runCount + 1,
      recentRuns: nextRecent,
      nextRunAt: null,
    };
    updated.nextRunAt = toIsoOrNull(computeNextRunMs(updated, Math.max(nowMs, runAtMs)));
    existing[idx] = updated;
    writeSchedulesFileAtomic(store, existing, nowMs);
    return projectSafeScheduleRecord(updated, effectiveHome);
  });
}

function formatCadence(record: ScheduledTaskRecord): string {
  if (typeof record.intervalMinutes === "number") {
    return `every ${record.intervalMinutes}m`;
  }
  if (typeof record.utcHour === "number") {
    const hh = String(record.utcHour).padStart(2, "0");
    const mm = String(record.utcMinute ?? 0).padStart(2, "0");
    return `daily ${hh}:${mm} UTC`;
  }
  return "-";
}

export function formatSchedulesTable(
  records: readonly ScheduledTaskRecord[],
  homeDir?: string,
): string {
  if (!records || records.length === 0) {
    return "No schedules configured.";
  }

  const safeRecords = records.map((r) => projectSafeScheduleRecord(r, homeDir));
  const headers = ["ID", "KIND", "STATE", "CADENCE", "NEXT RUN", "LAST STATUS", "RUNS"];
  const rows = safeRecords.map((r) => [
    r.id,
    r.kind,
    r.enabled ? "enabled" : "disabled",
    formatCadence(r),
    r.nextRunAt ?? "-",
    r.lastStatus ?? "never",
    String(r.runCount),
  ]);

  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => (row[i] ?? "").length)),
  );
  const formatRow = (cols: string[]): string =>
    cols.map((c, i) => c.padEnd(widths[i] ?? c.length)).join("  ");

  return [
    formatRow(headers),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...rows.map(formatRow),
  ].join("\n");
}

export function formatScheduleDetail(record: ScheduledTaskRecord, homeDir?: string): string {
  const safe = projectSafeScheduleRecord(record, homeDir);
  const lines: string[] = [
    `Schedule: ${safe.id}`,
    `  Kind:        ${safe.kind}`,
    `  State:       ${safe.enabled ? "enabled" : "disabled"}`,
    `  Cadence:     ${formatCadence(safe)}`,
  ];
  if (safe.description) {
    lines.push(`  Description: ${safe.description}`);
  }
  if (safe.recipeId) {
    lines.push(`  Recipe:      ${safe.recipeId}`);
  }
  if (safe.goal) {
    lines.push(`  Goal:        ${safe.goal}`);
  }
  if (safe.kind === "recipe_live") {
    lines.push(`  Allow Live:  ${safe.allowLiveExecution === true ? "yes" : "no"}`);
  }
  lines.push(`  Created:     ${safe.createdAt}`);
  lines.push(`  Updated:     ${safe.updatedAt}`);
  lines.push(`  Next Run:    ${safe.nextRunAt ?? "none"}`);
  lines.push(`  Last Run:    ${safe.lastRunAt ?? "never"}`);
  lines.push(`  Last Status: ${safe.lastStatus ?? "never"}`);
  if (safe.lastSkipReason) {
    lines.push(`  Skip Reason: ${safe.lastSkipReason}`);
  }
  lines.push(`  Run Count:   ${safe.runCount}`);

  if (safe.recentRuns.length > 0) {
    lines.push(`  Recent Runs (${safe.recentRuns.length}):`);
    for (const run of safe.recentRuns) {
      const detail = run.skipReason
        ? ` [skip: ${run.skipReason}]`
        : run.error
          ? ` [error: ${run.error}]`
          : "";
      lines.push(
        `    - ${run.runAt} | ${run.status} (${run.durationMs}ms) ${run.summary}${detail}`,
      );
    }
  } else {
    lines.push("  Recent Runs: none");
  }

  return lines.join("\n");
}
