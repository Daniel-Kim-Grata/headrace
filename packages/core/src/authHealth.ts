import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import { assertSafeAccountId } from "./poolOps.js";
import type {
  AccountAuthDiagnostics,
  AccountBillingKind,
  AccountHealthState,
  AccountRecord,
  AdapterKind,
  LocalProviderTelemetry,
  LocalTelemetrySnapshot,
  ProviderKind,
} from "./types.js";

export type AuthSupervisorStatus =
  | "healthy"
  | "expiring_soon"
  | "auth_expired"
  | "degraded"
  | "no_models"
  | "offline";

export interface AuthRecoveryAction {
  id: string;
  label: string;
  command: string;
  kind: "reauth" | "pull_model" | "start_service" | "configure_secret" | "verify";
}

export interface AuthHealthEntry {
  accountId: string;
  label: string;
  provider: ProviderKind;
  adapterKind?: AdapterKind;
  billingKind: AccountBillingKind;
  status: AuthSupervisorStatus;
  urgencyRank: number;
  effectiveHealth: AccountHealthState;
  profileAlias?: string;
  authenticated: boolean;
  installed?: boolean;
  modelCount: number;
  reliabilityScore: number;
  consecutiveFailures: number;
  cooldownRemainingMs: number;
  needsProactiveRefresh: boolean;
  tokenTtlFractionRemaining: number | null;
  tokenExpiresAt?: string;
  lastProbedAt?: string;
  lastRefreshedAt?: string;
  summary: string;
  recoveryActions: AuthRecoveryAction[];
}

export interface AuthHealthSupervisorReport {
  schemaVersion: 1;
  capturedAt: string;
  summary: {
    total: number;
    healthy: number;
    expiring_soon: number;
    auth_expired: number;
    degraded: number;
    no_models: number;
    offline: number;
    actionRequiredCount: number;
  };
  entries: AuthHealthEntry[];
  advisories: string[];
}

export interface BuildAuthHealthReportInput {
  accounts: readonly AccountRecord[];
  diagnostics?: readonly AccountAuthDiagnostics[];
  telemetry?: LocalTelemetrySnapshot;
  nowMs?: number;
  homeDir?: string;
  expiringSoonThresholdMs?: number;
}

export class AuthHealthValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthHealthValidationError";
  }
}

export const DEFAULT_EXPIRING_SOON_THRESHOLD_MS = 2 * 60 * 60 * 1000;

export const AUTH_SUPERVISOR_URGENCY_RANK: Readonly<Record<AuthSupervisorStatus, number>> = {
  auth_expired: 0,
  expiring_soon: 1,
  no_models: 2,
  offline: 3,
  degraded: 4,
  healthy: 5,
};

const VALID_STATUSES: ReadonlySet<AuthSupervisorStatus> = new Set([
  "healthy",
  "expiring_soon",
  "auth_expired",
  "degraded",
  "no_models",
  "offline",
]);

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_ADAPTER_KINDS: ReadonlySet<AdapterKind> = new Set([
  "openai_compat",
  "anthropic_compat",
  "codex_cli",
  "claude_cli",
  "gemini_cli",
  "agy_cli",
  "ollama",
  "mock",
]);

const VALID_BILLING_KINDS: ReadonlySet<AccountBillingKind> = new Set([
  "subscription",
  "prepaid_credits",
  "api_payg",
  "local_free",
]);

const VALID_HEALTH_STATES: ReadonlySet<AccountHealthState> = new Set([
  "healthy",
  "degraded",
  "throttled_burst",
  "throttled_weekly",
  "auth_refreshing",
  "auth_expired",
  "circuit_open",
  "disabled",
]);

const VALID_ACTION_KINDS: ReadonlySet<AuthRecoveryAction["kind"]> = new Set([
  "reauth",
  "pull_model",
  "start_service",
  "configure_secret",
  "verify",
]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_PROFILE_BASENAME_REGEX = /^\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const SAFE_SECRET_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_ENV_VAR_REGEX = /^[A-Z][A-Z0-9_]{1,63}$/;
const SAFE_OLLAMA_MODEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,63}$/;
const SAFE_ACTION_ID_REGEX = /^[a-zA-Z0-9._-]{1,64}$/;
const SHELL_META_REGEX = /[;&|$`()<>*?[\]{}!'"\s\\]/;

const BLOCKED_ENV_VAR_PREFIXES = ["HEADRACE_", "AWS_"];
const BLOCKED_ENV_VAR_NAMES = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "SSH_AUTH_SOCK",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "DATABASE_URL",
  "STRIPE_SECRET_KEY",
  "VERCEL_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "FLY_API_TOKEN",
  "TWILIO_AUTH_TOKEN",
  "SENDGRID_API_KEY",
  "SLACK_BOT_TOKEN",
  "DISCORD_TOKEN",
  "PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "NODE_OPTIONS",
  "BASH_ENV",
  "PROMPT_COMMAND",
  "IFS",
  "HOME",
  "SHELL",
]);

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_USER_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)]+/g;
const WINDOWS_USER_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)]+/gi;
const TEMP_OR_PRIVATE_PATH_REGEX = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>()[\]{}]+/g;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{4,}/gi;
const HEADRACE_TOKEN_REGEX = /(?<![A-Za-z0-9_])hr(?:gw)?_[A-Za-z0-9._-]{6,}(?![A-Za-z0-9])/gi;
const API_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}|sk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{8,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9._-]{6,}|AIza[0-9A-Za-z_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|xai-[A-Za-z0-9]{12,}|(?:gsk|hf)_[A-Za-z0-9]{12,}|ya29\.[A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9]))/gi;
const STANDALONE_HEX_TOKEN_REGEX = /(?<![A-Za-z0-9])[a-f0-9]{32,}(?![A-Za-z0-9])/gi;
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|usr|user|sub|cus|proj|sess|workspace)_[A-Za-z0-9_-]{4,}(?![A-Za-z0-9])/gi;
const SECRET_SEGMENT_CHECK_REGEX =
  /(?<![A-Za-z0-9])(?:hr_|hrgw_|sk-|sk_live_|sk_test_|rk_live_|rk_test_|pk_live_|pk_test_|gh[pousr]_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|hf_|eyJ[A-Za-z0-9_-]{6,}\.|acct_|account_|org_|usr_|user_|sub_|cus_)/i;
const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_AUTH_USERNAME_WORDS = new Set([
  "headrace",
  "gateway",
  "auth",
  "status",
  "guide",
  "verify",
  "healthy",
  "degraded",
  "offline",
  "expired",
  "expiring",
  "soon",
  "disabled",
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "ollama",
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "local",
  "custom",
  "account",
  "accounts",
  "profile",
  "pool",
  "model",
  "models",
  "token",
  "secret",
  "login",
  "serve",
  "pull",
  "root",
  "user",
  "home",
  "bin",
  "opt",
  "usr",
  "var",
  "tmp",
  "admin",
  "config",
  "default",
  "session",
  "subscription",
  "credits",
  "redacted",
  "action",
  "required",
  "recovery",
  "refresh",
  "clear",
  "stale",
  "failure",
  "failures",
  "probe",
  "work",
  "personal",
]);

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
 * Strips 7-bit ANSI CSI/OSC/DCS/SOS/PM/APC/2-byte-ESC and 8-bit C1
 * (`0x80..0x9f`, `\u009b`, `\u009d`, `\u0090`, `\u0098`, `\u009e`, `\u009f`, `\u009c`)
 * terminal sequences and control characters in O(n) time.
 */
function stripAnsiAndC1Controls(raw: string): string {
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
        // 7-bit OSC: ESC ] ... (BEL | 0x9C | ESC \)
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
        // 7-bit DCS / SOS / PM / APC: ESC [PX^_] ... (0x9C | ESC \)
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
      // 2-byte ESC sequence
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

function extractUsernameFromHomeDir(dir: string | undefined): string | undefined {
  if (typeof dir !== "string" || !dir.trim()) return undefined;
  const normalized = dir.trim().replace(/[\\/]+$/, "");
  const posixMatch = /^(?:\/private)?\/(?:Users|home)\/([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (posixMatch?.[1]) return posixMatch[1].trim();
  const winMatch = /^[A-Za-z]:[\\/]Users[\\/]([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (winMatch?.[1]) return winMatch[1].trim();
  return undefined;
}

interface ScrubContext {
  homeDirs: string[];
  tmpDirs: string[];
  osUsernames: string[];
}

function buildScrubContext(homeDir?: string): ScrubContext {
  const homeSet = new Set<string>();
  const tmpSet = new Set<string>();

  const addPathVariants = (target: Set<string>, rawPath: string | undefined) => {
    if (!rawPath || typeof rawPath !== "string") return;
    const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
    if (!trimmed || trimmed === "/") return;
    const resolved = path.resolve(trimmed).replace(/[\\/]+$/, "");
    if (resolved && resolved !== "/") target.add(resolved);
    if (trimmed !== resolved && trimmed.length > 1) target.add(trimmed);
    try {
      const real = fs.realpathSync(resolved).replace(/[\\/]+$/, "");
      if (real && real !== "/") target.add(real);
    } catch {
      // Unresolvable synthetic paths in tests are fine.
    }
  };

  addPathVariants(homeSet, homeDir);
  try {
    addPathVariants(homeSet, os.homedir());
  } catch {
    // Ignore environments without a home directory.
  }
  try {
    addPathVariants(tmpSet, os.tmpdir());
  } catch {
    // Ignore environments without tmpdir.
  }

  const userCandidates = new Set<string>();
  try {
    const u = os.userInfo().username?.trim();
    if (u && u.length >= 3) userCandidates.add(u);
  } catch {
    // Container/sandbox environments without /etc/passwd may throw.
  }
  const fromProvidedHome = extractUsernameFromHomeDir(homeDir);
  if (fromProvidedHome && fromProvidedHome.length >= 3) {
    userCandidates.add(fromProvidedHome);
  }
  try {
    const fromProcessHome = extractUsernameFromHomeDir(os.homedir());
    if (fromProcessHome && fromProcessHome.length >= 3) {
      userCandidates.add(fromProcessHome);
    }
  } catch {
    // Ignore missing process homedir.
  }

  const osUsernames = [...userCandidates]
    .filter((u) => u.length >= 3 && !RESERVED_AUTH_USERNAME_WORDS.has(u.toLowerCase()))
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

function containsOsUsername(value: string, ctx: ScrubContext, strictSubstring = false): boolean {
  if (!value) return false;
  const lowerVal = value.toLowerCase();
  for (const username of ctx.osUsernames) {
    const boundaryRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegexLiteral(username)}(?![A-Za-z0-9])`,
      "i",
    );
    if (boundaryRegex.test(value)) {
      return true;
    }
    if (strictSubstring && username.length >= 4) {
      const lowerU = username.toLowerCase();
      let insideReservedWord = false;
      for (const word of RESERVED_AUTH_USERNAME_WORDS) {
        if (word.includes(lowerU)) {
          insideReservedWord = true;
          break;
        }
      }
      if (!insideReservedWord && lowerVal.includes(lowerU)) {
        return true;
      }
    }
  }
  return false;
}

function containsSensitiveTokenOrPii(value: string, ctx: ScrubContext): boolean {
  if (!value) return false;
  if (value.includes("@") || EMAIL_REGEX.test(value)) {
    EMAIL_REGEX.lastIndex = 0;
    return true;
  }
  EMAIL_REGEX.lastIndex = 0;
  if (UUID_REGEX.test(value)) {
    UUID_REGEX.lastIndex = 0;
    return true;
  }
  UUID_REGEX.lastIndex = 0;
  if (OPAQUE_ID_REGEX.test(value)) {
    OPAQUE_ID_REGEX.lastIndex = 0;
    return true;
  }
  OPAQUE_ID_REGEX.lastIndex = 0;
  if (SECRET_SEGMENT_CHECK_REGEX.test(value)) return true;
  if (API_TOKEN_REGEX.test(value)) {
    API_TOKEN_REGEX.lastIndex = 0;
    return true;
  }
  API_TOKEN_REGEX.lastIndex = 0;
  if (HEADRACE_TOKEN_REGEX.test(value)) {
    HEADRACE_TOKEN_REGEX.lastIndex = 0;
    return true;
  }
  HEADRACE_TOKEN_REGEX.lastIndex = 0;
  if (STANDALONE_HEX_TOKEN_REGEX.test(value)) {
    STANDALONE_HEX_TOKEN_REGEX.lastIndex = 0;
    return true;
  }
  STANDALONE_HEX_TOKEN_REGEX.lastIndex = 0;
  if (redactPotentialSecrets(value) !== value) return true;
  if (containsOsUsername(value, ctx, true)) return true;
  return false;
}

/**
 * Scrubs ANSI/C1 control sequences, host/temp paths, file:// URIs, secrets, tokens,
 * emails, UUIDs, opaque IDs, and host OS usernames from free-form auth health text.
 */
export function scrubAuthHealthText(raw: string, homeDir?: string): string {
  if (typeof raw !== "string" || !raw) return "";
  const ctx = buildScrubContext(homeDir);
  return scrubWithContext(raw, ctx, homeDir);
}

function scrubWithContext(raw: string, ctx: ScrubContext, homeDir?: string): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripAnsiAndC1Controls(raw);

  // Redact explicit URIs and host/temp paths first.
  out = out
    .replace(FILE_URI_REGEX, "[redacted-path]")
    .replace(WINDOWS_USER_PATH_REGEX, "[redacted-path]");

  for (const dir of ctx.homeDirs) {
    if (dir && dir !== "/" && dir.length > 1) {
      out = out.replace(
        new RegExp(`${escapeRegexLiteral(dir)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "g"),
        "[redacted-path]",
      );
    }
  }
  for (const tmpDir of ctx.tmpDirs) {
    if (tmpDir && tmpDir !== "/" && tmpDir.length > 1) {
      out = out.replace(
        new RegExp(`${escapeRegexLiteral(tmpDir)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "g"),
        "[redacted-path]",
      );
    }
  }

  out = out
    .replace(POSIX_USER_PATH_REGEX, "[redacted-path]")
    .replace(WINDOWS_USER_PATH_REGEX, "[redacted-path]")
    .replace(TEMP_OR_PRIVATE_PATH_REGEX, "[redacted-path]")
    .replace(FILE_URI_REGEX, "[redacted-path]");

  out = redactLocalPathsInTelemetryText(out, homeDir ?? os.homedir());
  out = redactPotentialSecrets(out);
  out = scrubSensitiveTelemetryText(out);

  out = out
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(API_TOKEN_REGEX, "[REDACTED]")
    .replace(STANDALONE_HEX_TOKEN_REGEX, "[REDACTED]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]");

  for (const username of ctx.osUsernames) {
    const boundaryUserRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegexLiteral(username)}(?![A-Za-z0-9])`,
      "gi",
    );
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(boundaryUserRegex, "[redacted-user]"),
    );
  }

  return out.replace(/\s+/g, " ").trim();
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "darwin" || process.platform === "win32"
    ? resolved.toLowerCase()
    : resolved;
}

function tryRealpath(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

/**
 * Resolves `configDir` against `homeDir` and emits a strict `~/.<slug>` alias ONLY if
 * `configDir` is a direct single-level dot-prefixed child of `homeDir` whose basename
 * matches `/^\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/` and contains no emails, UUIDs,
 * secrets, OS usernames, or shell metacharacters. Never emits raw host paths.
 */
export function toSafeProfileAlias(configDir?: string, homeDir?: string): string | undefined {
  if (typeof configDir !== "string") return undefined;
  if (!configDir || configDir.length > 512 || hasControlChar(configDir)) return undefined;

  const trimmed = configDir.trim();
  if (!trimmed || trimmed !== configDir) return undefined;
  if (/^file:/i.test(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.includes("\\")) {
    return undefined;
  }
  if (SHELL_META_REGEX.test(trimmed)) return undefined;

  const rawSegments = trimmed.split("/");
  if (rawSegments.includes("..")) return undefined;

  const effectiveHome =
    typeof homeDir === "string" && homeDir.trim() ? homeDir.trim() : os.homedir();
  const resolvedHome = path.resolve(effectiveHome);

  let expanded: string;
  if (trimmed.startsWith("~/")) {
    const rest = trimmed.slice(2).replace(/\/+$/, "");
    // Must be a single-level child right under ~/, no nested slashes.
    if (!rest || rest.includes("/")) return undefined;
    expanded = path.join(resolvedHome, rest);
  } else if (trimmed.startsWith("~")) {
    // Reject `~` alone or `~otheruser/...`.
    return undefined;
  } else if (path.isAbsolute(trimmed)) {
    expanded = path.resolve(trimmed);
  } else {
    return undefined;
  }

  const parentDir = path.dirname(expanded);
  const normHome = normalizePathForCompare(resolvedHome);
  const normParent = normalizePathForCompare(parentDir);

  let parentMatchesHome = normParent === normHome;
  if (!parentMatchesHome) {
    const realHome = tryRealpath(resolvedHome);
    const realParent = tryRealpath(parentDir);
    if (realHome && realParent) {
      parentMatchesHome = normalizePathForCompare(realParent) === normalizePathForCompare(realHome);
    }
  }
  if (!parentMatchesHome) return undefined;

  // Reject symlinks if the target path exists on disk.
  try {
    const st = fs.lstatSync(expanded);
    if (st.isSymbolicLink()) return undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return undefined;
    }
  }

  const base = path.basename(expanded);
  if (
    !SAFE_PROFILE_BASENAME_REGEX.test(base) ||
    base.includes("..") ||
    FORBIDDEN_PROTO_KEYS.has(base.toLowerCase()) ||
    FORBIDDEN_PROTO_KEYS.has(base.slice(1).toLowerCase())
  ) {
    return undefined;
  }

  const ctx = buildScrubContext(effectiveHome);
  if (containsSensitiveTokenOrPii(base, ctx)) {
    return undefined;
  }

  return `~/${base}`;
}

function isSafeSecretRefSlug(raw: unknown, ctx: ScrubContext): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return false;
  if (
    !SAFE_SECRET_SLUG_REGEX.test(trimmed) ||
    trimmed.includes("..") ||
    FORBIDDEN_PROTO_KEYS.has(trimmed.toLowerCase())
  ) {
    return false;
  }
  return !containsSensitiveTokenOrPii(trimmed, ctx);
}

function isSafeApiEnvVar(raw: unknown, ctx: ScrubContext): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return false;
  if (!SAFE_ENV_VAR_REGEX.test(trimmed)) return false;
  if (
    BLOCKED_ENV_VAR_NAMES.has(trimmed) ||
    BLOCKED_ENV_VAR_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
  ) {
    return false;
  }
  return !containsSensitiveTokenOrPii(trimmed, ctx);
}

function isSafePoolAccountSlug(raw: string, ctx: ScrubContext): boolean {
  try {
    const checked = assertSafeAccountId(raw);
    if (checked !== raw) return false;
  } catch {
    return false;
  }
  return !containsSensitiveTokenOrPii(raw, ctx);
}

function sanitizePoolAccountIdWithContext(
  rawAccountId: unknown,
  fallbackIndex: number,
  ctx: ScrubContext,
  usedSafeIds?: Set<string>,
): string {
  const cleaned =
    typeof rawAccountId === "string" ? stripAnsiAndC1Controls(rawAccountId).trim() : "";
  if (isSafePoolAccountSlug(cleaned, ctx)) {
    usedSafeIds?.add(cleaned);
    return cleaned;
  }
  let idx = Math.max(1, Math.floor(fallbackIndex));
  while (usedSafeIds?.has(`account-${idx}`)) {
    idx += 1;
  }
  const safe = `account-${idx}`;
  usedSafeIds?.add(safe);
  return safe;
}

function buildSafeAccountIdMapWithContext(
  rawAccountIds: readonly string[],
  ctx: ScrubContext,
  usedSafeIds: Set<string> = new Set(),
): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of rawAccountIds) {
    const cleaned = typeof raw === "string" ? stripAnsiAndC1Controls(raw).trim() : "";
    if (isSafePoolAccountSlug(cleaned, ctx)) {
      usedSafeIds.add(cleaned);
    }
  }
  for (let i = 0; i < rawAccountIds.length; i += 1) {
    const raw = rawAccountIds[i];
    if (typeof raw !== "string" || map.has(raw)) continue;
    map.set(raw, sanitizePoolAccountIdWithContext(raw, i + 1, ctx, usedSafeIds));
  }
  return map;
}

function replaceUnsafeRawAccountIdInText(text: string, rawId: string, safeId: string): string {
  if (!text || !rawId || rawId === safeId) return text;
  const cleanedRaw = stripAnsiAndC1Controls(rawId).trim();
  const cleanedText = stripAnsiAndC1Controls(text).trim();
  if (cleanedRaw && cleanedText === cleanedRaw) {
    return safeId;
  }
  let out = text;
  if (rawId.length >= 3 && out.includes(rawId)) {
    out = out.split(rawId).join(safeId);
  }
  if (cleanedRaw.length >= 3 && cleanedRaw !== rawId && out.includes(cleanedRaw)) {
    out = out.split(cleanedRaw).join(safeId);
  }
  return out;
}

/**
 * Projects a single pool account identifier to a safe slug (or deterministic `account-<n>`
 * placeholder) using strict substring host OS username and PII/secret checks.
 */
export function sanitizePoolAccountId(
  rawAccountId: unknown,
  fallbackIndex = 1,
  homeDir?: string,
): string {
  const effectiveHome =
    typeof homeDir === "string" && homeDir.trim() ? homeDir.trim() : os.homedir();
  const ctx = buildScrubContext(effectiveHome);
  return sanitizePoolAccountIdWithContext(rawAccountId, fallbackIndex, ctx);
}

/**
 * Builds a deterministic, collision-free mapping from raw pool account IDs to their
 * projected safe account IDs so entries, advisories, diagnostics, and clearedAccountIds agree.
 */
export function buildSafeAccountIdMap(
  rawAccountIds: readonly string[],
  homeDir?: string,
): Map<string, string> {
  const effectiveHome =
    typeof homeDir === "string" && homeDir.trim() ? homeDir.trim() : os.homedir();
  const ctx = buildScrubContext(effectiveHome);
  return buildSafeAccountIdMapWithContext(rawAccountIds, ctx);
}

function normalizeComparableConfigDir(
  rawDir: string | undefined,
  homeDir: string,
): string | undefined {
  if (typeof rawDir !== "string" || !rawDir.trim()) return undefined;
  const trimmed = rawDir.trim();
  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/")
        ? path.join(homeDir, trimmed.slice(2))
        : trimmed;
  if (!path.isAbsolute(expanded)) return undefined;
  const resolved = path.resolve(expanded);
  const real = tryRealpath(resolved);
  return normalizePathForCompare(real ?? resolved);
}

function defaultHostConfigDirForAccount(
  account: Pick<AccountRecord, "adapterKind" | "provider" | "useHostHome" | "configDir">,
  homeDir: string,
): string | undefined {
  if (account.configDir) {
    return normalizeComparableConfigDir(account.configDir, homeDir);
  }
  if (!account.useHostHome) return undefined;
  if (account.adapterKind === "claude_cli" || account.provider === "anthropic") {
    return normalizeComparableConfigDir(path.join(homeDir, ".claude"), homeDir);
  }
  if (account.adapterKind === "codex_cli" || account.provider === "openai") {
    return normalizeComparableConfigDir(path.join(homeDir, ".codex"), homeDir);
  }
  if (account.adapterKind === "gemini_cli" || account.provider === "google") {
    return normalizeComparableConfigDir(path.join(homeDir, ".gemini"), homeDir);
  }
  return undefined;
}

function isCustomApiAccount(account: AccountRecord): boolean {
  if (account.adapterKind === "ollama" || account.provider === "local") return false;
  return (
    account.adapterKind === "openai_compat" ||
    account.adapterKind === "anthropic_compat" ||
    account.billingKind === "api_payg" ||
    account.billingKind === "prepaid_credits" ||
    Boolean(account.apiKeyEnvVar) ||
    Boolean(account.apiKeySecretRef)
  );
}

/**
 * Matches a pool `AccountRecord` to its corresponding `LocalProviderTelemetry` entry
 * without cross-matching distinct multi-account CLI profile directories (e.g. `~/.claude` vs `~/.claude-account2`).
 */
export function findMatchingTelemetryProvider(
  account: AccountRecord,
  providers: readonly LocalProviderTelemetry[],
  homeDir = os.homedir(),
  claimedIndices?: ReadonlySet<number>,
): { provider: LocalProviderTelemetry; index: number } | undefined {
  const isAvailable = (idx: number) => !claimedIndices || !claimedIndices.has(idx);

  // Pass 1: exact accountId match
  for (let i = 0; i < providers.length; i += 1) {
    if (!isAvailable(i)) continue;
    const p = providers[i];
    if (p && p.accountId === account.id) {
      return { provider: p, index: i };
    }
  }

  // Never auto-match custom PAYG API accounts to local subscription CLI telemetry.
  if (isCustomApiAccount(account)) {
    return undefined;
  }

  const isLocalOllama =
    account.adapterKind === "ollama" ||
    account.provider === "local" ||
    account.billingKind === "local_free";

  // Pass 2: Ollama / local match
  if (isLocalOllama) {
    for (let i = 0; i < providers.length; i += 1) {
      if (!isAvailable(i)) continue;
      const p = providers[i];
      if (p && (p.adapterKind === "ollama" || p.provider === "local")) {
        return { provider: p, index: i };
      }
    }
    return undefined;
  }

  // Pass 3: matching provider + adapterKind + normalized configDir
  const accDir = defaultHostConfigDirForAccount(account, homeDir);
  if (accDir) {
    for (let i = 0; i < providers.length; i += 1) {
      if (!isAvailable(i)) continue;
      const p = providers[i];
      if (!p || p.provider !== account.provider) continue;
      if (account.adapterKind && p.adapterKind !== account.adapterKind) continue;
      const pDir = defaultHostConfigDirForAccount(p, homeDir);
      if (pDir && pDir === accDir) {
        return { provider: p, index: i };
      }
    }
  }

  // Pass 4: single unambiguous host-bound provider+adapter match when account has no explicit configDir.
  // Match liveTelemetry.ts / runway.ts invariant: NEVER match an isolated-vault account
  // (useHostHome !== true, e.g. useHostHome === false) against host telemetry (p.useHostHome === true).
  if (!account.configDir && account.useHostHome === true) {
    const candidates: Array<{ provider: LocalProviderTelemetry; index: number }> = [];
    for (let i = 0; i < providers.length; i += 1) {
      if (!isAvailable(i)) continue;
      const p = providers[i];
      if (!p || p.provider !== account.provider) continue;
      if (account.adapterKind && p.adapterKind !== account.adapterKind) continue;
      if (p.useHostHome !== true) continue;
      if (p.configDir && accDir && defaultHostConfigDirForAccount(p, homeDir) !== accDir) continue;
      candidates.push({ provider: p, index: i });
    }
    if (candidates.length === 1) {
      return candidates[0];
    }
  }

  return undefined;
}

function parseIsoMs(raw: string | undefined): number | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function pickNewerValidIso(a?: string, b?: string): string | undefined {
  const ma = parseIsoMs(a);
  const mb = parseIsoMs(b);
  if (ma === undefined && mb === undefined) return undefined;
  if (ma === undefined) return new Date(mb as number).toISOString();
  if (mb === undefined) return new Date(ma).toISOString();
  return new Date(Math.max(ma, mb)).toISOString();
}

function computeCooldownRemainingMs(cooldownUntil: string | undefined, nowMs: number): number {
  const ms = parseIsoMs(cooldownUntil);
  if (ms === undefined || ms <= nowMs) return 0;
  return Math.round(ms - nowMs);
}

function computeTokenTtlFractionRemaining(
  tokenIssuedAt: string | undefined,
  tokenExpiresAt: string | undefined,
  nowMs: number,
): number | null {
  const expMs = parseIsoMs(tokenExpiresAt);
  if (expMs === undefined) return null;
  if (nowMs >= expMs) return 0;
  const issuedMs = parseIsoMs(tokenIssuedAt);
  if (issuedMs !== undefined && expMs > issuedMs) {
    return Number(Math.max(0, Math.min(1, (expMs - nowMs) / (expMs - issuedMs))).toFixed(4));
  }
  return Number(Math.max(0, Math.min(1, (expMs - nowMs) / (60 * 60_000))).toFixed(4));
}

function formatShortDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0m";
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function buildRecoveryActionsForEntry(params: {
  accountId: string;
  isPoolAccount: boolean;
  provider: ProviderKind;
  adapterKind?: AdapterKind;
  billingKind: AccountBillingKind;
  status: AuthSupervisorStatus;
  configuredHealth: AccountHealthState;
  profileAlias?: string;
  apiKeySecretRef?: string;
  apiKeyEnvVar?: string;
  ctx: ScrubContext;
}): AuthRecoveryAction[] {
  const {
    accountId,
    isPoolAccount,
    provider,
    adapterKind,
    billingKind,
    status,
    configuredHealth,
    profileAlias,
    apiKeySecretRef,
    apiKeyEnvVar,
    ctx,
  } = params;

  if (status === "healthy" || configuredHealth === "disabled") {
    return [];
  }

  const actions: AuthRecoveryAction[] = [];
  const isLocalOllama =
    adapterKind === "ollama" || provider === "local" || billingKind === "local_free";
  const isApiKey =
    !isLocalOllama &&
    (adapterKind === "openai_compat" ||
      adapterKind === "anthropic_compat" ||
      billingKind === "api_payg" ||
      billingKind === "prepaid_credits" ||
      Boolean(apiKeySecretRef || apiKeyEnvVar));

  if (isLocalOllama) {
    if (status === "offline") {
      actions.push({
        id: "start_service",
        label: "Start local Ollama daemon",
        command: "ollama serve",
        kind: "start_service",
      });
    } else if (status === "no_models") {
      actions.push({
        id: "pull_model",
        label: "Pull default local coding model",
        command: "ollama pull qwen2.5-coder:7b",
        kind: "pull_model",
      });
    }
  } else if (isApiKey) {
    if (status === "auth_expired" || status === "expiring_soon" || status === "offline") {
      if (isSafeSecretRefSlug(apiKeySecretRef, ctx)) {
        actions.push({
          id: "configure_secret",
          label: "Update encrypted vault API key secret",
          command: `headrace auth set-secret ${apiKeySecretRef}`,
          kind: "configure_secret",
        });
      } else if (isSafeApiEnvVar(apiKeyEnvVar, ctx)) {
        actions.push({
          id: "configure_secret",
          label: `Set ${apiKeyEnvVar} environment variable`,
          command: `export ${apiKeyEnvVar}="<api-key>"`,
          kind: "configure_secret",
        });
      } else if (isSafeSecretRefSlug(accountId, ctx)) {
        actions.push({
          id: "configure_secret",
          label: "Store API key in encrypted Headrace vault",
          command: `headrace auth set-secret ${accountId}`,
          kind: "configure_secret",
        });
      }
    }
  } else if (status === "auth_expired" || status === "expiring_soon" || status === "offline") {
    if (adapterKind === "claude_cli" || provider === "anthropic") {
      const cmd =
        profileAlias && profileAlias !== "~/.claude"
          ? `CLAUDE_CONFIG_DIR=${profileAlias} claude auth login`
          : "claude auth login";
      actions.push({
        id: "reauth",
        label:
          profileAlias && profileAlias !== "~/.claude"
            ? `Re-authenticate Claude Code (${profileAlias})`
            : "Re-authenticate Claude Code",
        command: cmd,
        kind: "reauth",
      });
    } else if (adapterKind === "codex_cli" || provider === "openai") {
      actions.push({
        id: "reauth",
        label: "Re-authenticate OpenAI Codex CLI",
        command: "codex login",
        kind: "reauth",
      });
    } else if (adapterKind === "gemini_cli" || provider === "google") {
      actions.push({
        id: "reauth",
        label: "Re-authenticate Gemini CLI",
        command: "gemini auth login",
        kind: "reauth",
      });
    } else if (adapterKind === "agy_cli" || provider === "antigravity") {
      actions.push({
        id: "reauth",
        label: "Re-authenticate Antigravity CLI",
        command: "agy login",
        kind: "reauth",
      });
    }
  }

  const verifyCmd =
    isPoolAccount && isSafePoolAccountSlug(accountId, ctx)
      ? `headrace auth verify --account ${accountId}`
      : "headrace auth verify";
  actions.push({
    id: "verify",
    label: "Verify authentication and clear stale failures",
    command: verifyCmd,
    kind: "verify",
  });

  return actions;
}

function classifyAndBuildEntry(params: {
  account?: AccountRecord;
  diag?: AccountAuthDiagnostics;
  telemetry?: LocalProviderTelemetry;
  nowMs: number;
  homeDir: string;
  expiringSoonThresholdMs: number;
  ctx: ScrubContext;
  fallbackIndex: number;
  safeAccountId?: string;
}): AuthHealthEntry {
  const {
    account,
    diag,
    telemetry,
    nowMs,
    homeDir,
    expiringSoonThresholdMs,
    ctx,
    fallbackIndex,
    safeAccountId: precomputedSafeAccountId,
  } = params;

  const isPoolAccount = account !== undefined;
  const rawAccountId = account?.id ?? telemetry?.accountId ?? `account-${fallbackIndex}`;
  const safeAccountId =
    precomputedSafeAccountId ?? sanitizePoolAccountIdWithContext(rawAccountId, fallbackIndex, ctx);
  const provider: ProviderKind = account?.provider ?? telemetry?.provider ?? "custom";
  const adapterKind: AdapterKind | undefined = account?.adapterKind ?? telemetry?.adapterKind;
  const isLocalOllama =
    adapterKind === "ollama" || provider === "local" || account?.billingKind === "local_free";
  const billingKind: AccountBillingKind =
    account?.billingKind ?? (isLocalOllama ? "local_free" : "subscription");

  const configuredHealth: AccountHealthState =
    account?.health ??
    (telemetry
      ? telemetry.authenticated
        ? "healthy"
        : isLocalOllama
          ? "degraded"
          : "auth_expired"
      : "degraded");
  const effectiveHealth: AccountHealthState = diag?.effectiveHealth ?? configuredHealth;

  const consecutiveFailures = Math.max(0, Math.floor(diag?.consecutiveFailures ?? 0));
  const cooldownRemainingMs =
    diag?.cooldownRemainingMs !== undefined
      ? Math.max(0, Math.round(diag.cooldownRemainingMs))
      : computeCooldownRemainingMs(account?.cooldownUntil, nowMs);
  const reliabilityScore =
    typeof diag?.reliabilityScore === "number" && Number.isFinite(diag.reliabilityScore)
      ? Math.max(0, Math.min(1, diag.reliabilityScore))
      : typeof account?.reliabilityScore === "number" && Number.isFinite(account.reliabilityScore)
        ? Math.max(0, Math.min(1, account.reliabilityScore))
        : telemetry?.authenticated
          ? 1
          : 0;
  const providerHealthMultiplier =
    typeof diag?.providerHealthMultiplier === "number" &&
    Number.isFinite(diag.providerHealthMultiplier)
      ? diag.providerHealthMultiplier
      : 1;

  const tokenExpiresAt = pickNewerValidIso(account?.tokenExpiresAt, telemetry?.loginExpiresAt);
  const tokenExpMs = parseIsoMs(tokenExpiresAt);
  const isTokenAlreadyExpired = tokenExpMs !== undefined && tokenExpMs <= nowMs;
  const tokenTtlFractionRemaining =
    diag?.tokenTtlFractionRemaining !== undefined && diag.tokenTtlFractionRemaining !== null
      ? diag.tokenTtlFractionRemaining
      : computeTokenTtlFractionRemaining(account?.tokenIssuedAt, tokenExpiresAt, nowMs);

  const isWithinExpiryThreshold =
    tokenExpMs !== undefined && tokenExpMs > nowMs && tokenExpMs - nowMs <= expiringSoonThresholdMs;
  const needsProactiveRefresh =
    configuredHealth !== "disabled" &&
    effectiveHealth !== "auth_expired" &&
    !isTokenAlreadyExpired &&
    (diag?.needsProactiveRefresh === true ||
      isWithinExpiryThreshold ||
      (tokenTtlFractionRemaining !== null &&
        tokenTtlFractionRemaining > 0 &&
        tokenTtlFractionRemaining <= 0.3));

  // Compute available model count.
  let modelCount: number;
  if (isLocalOllama && telemetry) {
    modelCount = telemetry.authenticated ? telemetry.models.length : 0;
  } else if (account) {
    const unsupported = new Set(account.unsupportedModels ?? []);
    const activePoolModels = account.models.filter((m) => !unsupported.has(m));
    const telemetryModels = telemetry?.models ?? [];
    modelCount = Math.max(activePoolModels.length, telemetryModels.length);
  } else {
    modelCount = telemetry?.models.length ?? 0;
  }

  const rawConfigDir = account?.configDir ?? telemetry?.configDir;
  const profileAlias = toSafeProfileAlias(rawConfigDir, homeDir);

  let authenticated: boolean;
  if (configuredHealth === "disabled") {
    authenticated = telemetry ? telemetry.authenticated : false;
  } else if (telemetry) {
    authenticated =
      telemetry.authenticated && effectiveHealth !== "auth_expired" && !isTokenAlreadyExpired;
  } else {
    authenticated = effectiveHealth !== "auth_expired" && !isTokenAlreadyExpired;
  }

  const installed = telemetry?.installed;

  // Strict 6-state classification precedence:
  // 1. Disabled pool account -> offline (never spurious auth_expired)
  // 2. Local Ollama -> offline | no_models | degraded | healthy
  // 3. Non-local -> offline (uninstalled CLI) | auth_expired | expiring_soon | no_models | degraded | healthy
  let status: AuthSupervisorStatus;
  let summary: string;

  if (configuredHealth === "disabled") {
    status = "offline";
    summary = `Account disabled in pool; run 'headrace pool enable ${safeAccountId}' to re-enable.`;
  } else if (isLocalOllama) {
    if ((telemetry && !telemetry.authenticated) || effectiveHealth === "circuit_open") {
      status = "offline";
      summary =
        telemetry && !telemetry.installed
          ? "Local Ollama CLI is not installed or daemon is unreachable."
          : "Local Ollama daemon is offline; run 'ollama serve' to bring it online.";
    } else if (modelCount === 0) {
      status = "no_models";
      summary =
        "Local Ollama daemon is online, but zero models are installed; run 'ollama pull qwen2.5-coder:7b'.";
    } else if (
      effectiveHealth === "degraded" ||
      effectiveHealth === "throttled_burst" ||
      effectiveHealth === "throttled_weekly" ||
      consecutiveFailures > 0 ||
      cooldownRemainingMs > 0 ||
      providerHealthMultiplier < 1 ||
      reliabilityScore < 0.7
    ) {
      status = "degraded";
      summary = `Local Ollama degraded (${consecutiveFailures} failure(s), reliability ${Math.round(reliabilityScore * 100)}%).`;
    } else {
      status = "healthy";
      summary = `Local Ollama online with ${modelCount} model(s) ready.`;
    }
  } else if (
    telemetry &&
    telemetry.installed === false &&
    !telemetry.authenticated &&
    effectiveHealth !== "auth_expired"
  ) {
    status = "offline";
    summary = "Provider CLI is not installed or offline on this host.";
  } else if (
    effectiveHealth === "auth_expired" ||
    isTokenAlreadyExpired ||
    (telemetry !== undefined && telemetry.installed !== false && !telemetry.authenticated)
  ) {
    status = "auth_expired";
    if (effectiveHealth === "auth_expired" && telemetry?.authenticated) {
      summary =
        "Pool state is auth_expired while live local telemetry shows an active login; run 'headrace auth verify' to re-probe and clear stale failure.";
    } else if (isTokenAlreadyExpired) {
      summary = "Authentication token has expired; re-authenticate and verify.";
    } else if (telemetry && !telemetry.authenticated) {
      summary = profileAlias
        ? `Local CLI profile ${profileAlias} is not authenticated; sign in and verify.`
        : "Local CLI is installed but not authenticated; sign in and verify.";
    } else {
      summary = "Authentication expired or rejected by upstream; re-authenticate and verify.";
    }
  } else if (needsProactiveRefresh || effectiveHealth === "auth_refreshing") {
    status = "expiring_soon";
    if (tokenExpMs !== undefined && tokenExpMs > nowMs) {
      summary = `Authentication token expires in ${formatShortDuration(tokenExpMs - nowMs)}; refresh proactively to avoid interruption.`;
    } else {
      summary = "Authentication session approaching refresh threshold; refresh proactively.";
    }
  } else if (modelCount === 0) {
    status = "no_models";
    summary = "Account is authenticated, but zero supported models are available.";
  } else if (
    effectiveHealth === "degraded" ||
    effectiveHealth === "circuit_open" ||
    effectiveHealth === "throttled_burst" ||
    effectiveHealth === "throttled_weekly" ||
    consecutiveFailures > 0 ||
    cooldownRemainingMs > 0 ||
    providerHealthMultiplier < 1 ||
    reliabilityScore < 0.7
  ) {
    status = "degraded";
    const parts: string[] = [];
    if (effectiveHealth !== "healthy") parts.push(`state=${effectiveHealth}`);
    if (consecutiveFailures > 0) parts.push(`${consecutiveFailures} failure(s)`);
    if (cooldownRemainingMs > 0) {
      parts.push(`cooldown ${formatShortDuration(cooldownRemainingMs)}`);
    }
    if (providerHealthMultiplier < 1) {
      parts.push(`provider health ${Math.round(providerHealthMultiplier * 100)}%`);
    }
    if (reliabilityScore < 0.7) {
      parts.push(`reliability ${Math.round(reliabilityScore * 100)}%`);
    }
    summary = `Account degraded (${parts.join(", ") || "elevated error rate"}).`;
  } else {
    status = "healthy";
    summary = profileAlias
      ? `Authenticated (${profileAlias}) with ${modelCount} model(s) ready.`
      : `Authenticated with ${modelCount} model(s) ready.`;
  }

  const recoveryActions = buildRecoveryActionsForEntry({
    accountId: rawAccountId,
    isPoolAccount,
    provider,
    adapterKind,
    billingKind,
    status,
    configuredHealth,
    profileAlias,
    apiKeySecretRef: account?.apiKeySecretRef,
    apiKeyEnvVar: account?.apiKeyEnvVar,
    ctx,
  });

  const lastProbedAt = pickNewerValidIso(account?.lastProbedAt, diag?.lastProbedAt);
  const lastRefreshedAt = pickNewerValidIso(account?.lastRefreshedAt, diag?.lastRefreshedAt);
  const rawLabel = account?.label ?? telemetry?.label ?? safeAccountId;
  const sanitizedLabel = replaceUnsafeRawAccountIdInText(rawLabel, rawAccountId, safeAccountId);

  return {
    accountId: safeAccountId,
    label: sanitizedLabel,
    provider,
    ...(adapterKind ? { adapterKind } : {}),
    billingKind,
    status,
    urgencyRank: AUTH_SUPERVISOR_URGENCY_RANK[status],
    effectiveHealth,
    ...(profileAlias ? { profileAlias } : {}),
    authenticated,
    ...(installed !== undefined ? { installed } : {}),
    modelCount,
    reliabilityScore: Math.round(reliabilityScore * 1000) / 1000,
    consecutiveFailures,
    cooldownRemainingMs,
    needsProactiveRefresh,
    tokenTtlFractionRemaining,
    ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
    ...(lastProbedAt ? { lastProbedAt } : {}),
    ...(lastRefreshedAt ? { lastRefreshedAt } : {}),
    summary,
    recoveryActions,
  };
}

function summarizeEntries(
  entries: readonly AuthHealthEntry[],
): AuthHealthSupervisorReport["summary"] {
  let healthy = 0;
  let expiring_soon = 0;
  let auth_expired = 0;
  let degraded = 0;
  let no_models = 0;
  let offline = 0;

  for (const entry of entries) {
    switch (entry.status) {
      case "healthy":
        healthy += 1;
        break;
      case "expiring_soon":
        expiring_soon += 1;
        break;
      case "auth_expired":
        auth_expired += 1;
        break;
      case "degraded":
        degraded += 1;
        break;
      case "no_models":
        no_models += 1;
        break;
      case "offline":
        offline += 1;
        break;
    }
  }

  const total = entries.length;
  return {
    total,
    healthy,
    expiring_soon,
    auth_expired,
    degraded,
    no_models,
    offline,
    actionRequiredCount: total - healthy,
  };
}

function buildSupervisorAdvisories(
  summary: AuthHealthSupervisorReport["summary"],
  entries: readonly AuthHealthEntry[],
): string[] {
  const advisories: string[] = [];
  if (summary.total === 0) {
    advisories.push(
      "No accounts or local providers detected; run 'headrace discover --apply' or 'headrace pool add'.",
    );
    return advisories;
  }
  if (summary.auth_expired > 0) {
    const expiredIds = entries
      .filter((e) => e.status === "auth_expired")
      .map((e) => e.accountId)
      .slice(0, 5);
    advisories.push(
      `${summary.auth_expired} account(s) have expired auth (${expiredIds.join(", ")}); run 'headrace auth guide' for recovery commands.`,
    );
  }
  if (summary.expiring_soon > 0) {
    advisories.push(
      `${summary.expiring_soon} account(s) have tokens expiring soon; refresh proactively and run 'headrace auth verify'.`,
    );
  }
  if (summary.no_models > 0) {
    advisories.push(
      `${summary.no_models} account(s) have zero available models; pull a local model or check account model configuration.`,
    );
  }
  if (summary.offline > 0) {
    advisories.push(`${summary.offline} account(s) are offline or disabled.`);
  }
  if (summary.degraded > 0) {
    advisories.push(
      `${summary.degraded} account(s) are degraded or cooling down; run 'headrace auth verify' once recovered.`,
    );
  }
  return advisories;
}

function sortAuthEntries(entries: AuthHealthEntry[]): AuthHealthEntry[] {
  return [...entries].sort(
    (a, b) =>
      a.urgencyRank - b.urgencyRank ||
      a.provider.localeCompare(b.provider) ||
      a.accountId.localeCompare(b.accountId),
  );
}

/**
 * Builds an urgency-ranked 6-state Multi-Account Auth Health Supervisor report
 * across pool accounts and any discovered local telemetry providers.
 */
export function buildAuthHealthReport(
  input: BuildAuthHealthReportInput,
): AuthHealthSupervisorReport {
  if (!input || !Array.isArray(input.accounts)) {
    throw new AuthHealthValidationError("BuildAuthHealthReportInput.accounts must be an array.");
  }

  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const homeDir =
    typeof input.homeDir === "string" && input.homeDir.trim() ? input.homeDir.trim() : os.homedir();
  const expiringSoonThresholdMs =
    typeof input.expiringSoonThresholdMs === "number" &&
    Number.isFinite(input.expiringSoonThresholdMs) &&
    input.expiringSoonThresholdMs > 0
      ? input.expiringSoonThresholdMs
      : DEFAULT_EXPIRING_SOON_THRESHOLD_MS;

  const ctx = buildScrubContext(homeDir);
  const diagById = new Map<string, AccountAuthDiagnostics>();
  for (const diag of input.diagnostics ?? []) {
    if (diag && typeof diag.accountId === "string") {
      diagById.set(diag.accountId, diag);
    }
  }

  const telemetryProviders = input.telemetry?.providers ?? [];
  const claimedTelemetry = new Set<number>();
  const rawEntries: AuthHealthEntry[] = [];
  const usedSafeIds = new Set<string>();
  const poolSafeIdMap = buildSafeAccountIdMapWithContext(
    input.accounts.map((a) => a.id),
    ctx,
    usedSafeIds,
  );

  for (let i = 0; i < input.accounts.length; i += 1) {
    const account = input.accounts[i];
    if (!account) continue;
    const matched = findMatchingTelemetryProvider(
      account,
      telemetryProviders,
      homeDir,
      claimedTelemetry,
    );
    if (matched) {
      claimedTelemetry.add(matched.index);
    }
    rawEntries.push(
      classifyAndBuildEntry({
        account,
        diag: diagById.get(account.id),
        telemetry: matched?.provider,
        nowMs,
        homeDir,
        expiringSoonThresholdMs,
        ctx,
        fallbackIndex: i + 1,
        safeAccountId:
          poolSafeIdMap.get(account.id) ??
          sanitizePoolAccountIdWithContext(account.id, i + 1, ctx, usedSafeIds),
      }),
    );
  }

  // Include discovered local telemetry providers not yet represented in pool.
  for (let i = 0; i < telemetryProviders.length; i += 1) {
    if (claimedTelemetry.has(i)) continue;
    const providerTelemetry = telemetryProviders[i];
    if (!providerTelemetry) continue;
    const fallbackIdx = rawEntries.length + 1;
    const safeTelemetryId = sanitizePoolAccountIdWithContext(
      providerTelemetry.accountId,
      fallbackIdx,
      ctx,
      usedSafeIds,
    );
    rawEntries.push(
      classifyAndBuildEntry({
        telemetry: providerTelemetry,
        nowMs,
        homeDir,
        expiringSoonThresholdMs,
        ctx,
        fallbackIndex: fallbackIdx,
        safeAccountId: safeTelemetryId,
      }),
    );
  }

  const sorted = sortAuthEntries(rawEntries);
  const summary = summarizeEntries(sorted);
  const advisories = buildSupervisorAdvisories(summary, sorted);

  const report: AuthHealthSupervisorReport = {
    schemaVersion: 1,
    capturedAt: new Date(nowMs).toISOString(),
    summary,
    entries: sorted,
    advisories,
  };

  return projectSafeAuthHealthReport(report, homeDir);
}

const CLAUDE_REAUTH_WITH_ALIAS_REGEX =
  /^CLAUDE_CONFIG_DIR=(~\/\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}) claude auth login$/;
const OLLAMA_PULL_CMD_REGEX = /^ollama pull ([a-zA-Z0-9][a-zA-Z0-9._:/-]{0,63})$/;
const SET_SECRET_CMD_REGEX = /^headrace auth set-secret ([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})$/;
const EXPORT_ENV_CMD_REGEX = /^export ([A-Z][A-Z0-9_]{1,63})="<api-key>"$/;
const VERIFY_ACCOUNT_CMD_REGEX =
  /^headrace auth verify --account ([a-zA-Z0-9][a-zA-Z0-9._-]{0,79})$/;

function sanitizeRecoveryCommand(
  rawCommand: unknown,
  homeDir: string,
  ctx: ScrubContext,
): string | undefined {
  if (typeof rawCommand !== "string") return undefined;
  const cleaned = stripAnsiAndC1Controls(rawCommand).trim();
  if (!cleaned || cleaned.length > 200) return undefined;

  if (
    cleaned === "claude auth login" ||
    cleaned === "codex login" ||
    cleaned === "gemini auth login" ||
    cleaned === "agy login" ||
    cleaned === "ollama serve" ||
    cleaned === "headrace auth verify"
  ) {
    return cleaned;
  }

  const claudeAliasMatch = CLAUDE_REAUTH_WITH_ALIAS_REGEX.exec(cleaned);
  if (claudeAliasMatch?.[1]) {
    const safeAlias = toSafeProfileAlias(claudeAliasMatch[1], homeDir);
    return safeAlias ? `CLAUDE_CONFIG_DIR=${safeAlias} claude auth login` : undefined;
  }

  const ollamaPullMatch = OLLAMA_PULL_CMD_REGEX.exec(cleaned);
  if (ollamaPullMatch?.[1]) {
    const model = ollamaPullMatch[1];
    if (SAFE_OLLAMA_MODEL_REGEX.test(model) && !containsSensitiveTokenOrPii(model, ctx)) {
      return `ollama pull ${model}`;
    }
    return undefined;
  }

  const setSecretMatch = SET_SECRET_CMD_REGEX.exec(cleaned);
  if (setSecretMatch?.[1]) {
    return isSafeSecretRefSlug(setSecretMatch[1], ctx)
      ? `headrace auth set-secret ${setSecretMatch[1]}`
      : undefined;
  }

  const exportEnvMatch = EXPORT_ENV_CMD_REGEX.exec(cleaned);
  if (exportEnvMatch?.[1]) {
    return isSafeApiEnvVar(exportEnvMatch[1], ctx)
      ? `export ${exportEnvMatch[1]}="<api-key>"`
      : undefined;
  }

  const verifyAccountMatch = VERIFY_ACCOUNT_CMD_REGEX.exec(cleaned);
  if (verifyAccountMatch?.[1]) {
    return isSafePoolAccountSlug(verifyAccountMatch[1], ctx)
      ? `headrace auth verify --account ${verifyAccountMatch[1]}`
      : undefined;
  }

  return undefined;
}

/**
 * Projects an `AuthHealthSupervisorReport` into a strictly zero-PII, zero-secret,
 * zero-host-path, ANSI-free, enum-validated report safe for HTTP, JSON, and terminal output.
 */
export function projectSafeAuthHealthReport(
  report: AuthHealthSupervisorReport,
  homeDir?: string,
): AuthHealthSupervisorReport {
  const effectiveHome =
    typeof homeDir === "string" && homeDir.trim() ? homeDir.trim() : os.homedir();
  const ctx = buildScrubContext(effectiveHome);

  const capturedAt =
    typeof report?.capturedAt === "string" && Number.isFinite(Date.parse(report.capturedAt))
      ? new Date(Date.parse(report.capturedAt)).toISOString()
      : new Date().toISOString();

  const rawEntries = Array.isArray(report?.entries) ? report.entries : [];
  const safeEntries: AuthHealthEntry[] = [];
  const usedSafeIds = new Set<string>();
  const rawEntryIds = rawEntries.map((e) =>
    e && typeof e.accountId === "string" ? e.accountId : "",
  );
  const entrySafeIdMap = buildSafeAccountIdMapWithContext(rawEntryIds, ctx, usedSafeIds);
  const unsafeRawToSafe: Array<[string, string]> = [];

  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i];
    if (!entry || typeof entry !== "object") continue;

    const rawOriginalId = typeof entry.accountId === "string" ? entry.accountId : "";
    const safeAccountId =
      rawOriginalId.length > 0 && entrySafeIdMap.has(rawOriginalId)
        ? (entrySafeIdMap.get(rawOriginalId) as string)
        : sanitizePoolAccountIdWithContext(rawOriginalId, i + 1, ctx, usedSafeIds);
    if (rawOriginalId && rawOriginalId !== safeAccountId) {
      unsafeRawToSafe.push([rawOriginalId, safeAccountId]);
    }

    const rawLabel =
      typeof entry.label === "string"
        ? replaceUnsafeRawAccountIdInText(entry.label, rawOriginalId, safeAccountId)
        : safeAccountId;
    const scrubbedLabel = scrubWithContext(rawLabel, ctx, effectiveHome);
    const safeLabel = scrubbedLabel || safeAccountId;

    const safeProvider: ProviderKind = VALID_PROVIDERS.has(entry.provider)
      ? entry.provider
      : "custom";
    const safeAdapterKind: AdapterKind | undefined =
      entry.adapterKind && VALID_ADAPTER_KINDS.has(entry.adapterKind)
        ? entry.adapterKind
        : undefined;
    const safeBillingKind: AccountBillingKind = VALID_BILLING_KINDS.has(entry.billingKind)
      ? entry.billingKind
      : "subscription";
    const safeStatus: AuthSupervisorStatus = VALID_STATUSES.has(entry.status)
      ? entry.status
      : "degraded";
    const safeEffectiveHealth: AccountHealthState = VALID_HEALTH_STATES.has(entry.effectiveHealth)
      ? entry.effectiveHealth
      : "degraded";

    const safeProfileAlias = toSafeProfileAlias(entry.profileAlias, effectiveHome);

    const safeSummary =
      scrubWithContext(
        typeof entry.summary === "string" ? entry.summary : "",
        ctx,
        effectiveHome,
      ) || `Status: ${safeStatus}.`;

    const safeActions: AuthRecoveryAction[] = [];
    if (Array.isArray(entry.recoveryActions)) {
      for (const act of entry.recoveryActions) {
        if (!act || typeof act !== "object") continue;
        if (!VALID_ACTION_KINDS.has(act.kind)) continue;
        const safeCmd = sanitizeRecoveryCommand(act.command, effectiveHome, ctx);
        if (!safeCmd) continue;
        const rawActId = typeof act.id === "string" ? stripAnsiAndC1Controls(act.id).trim() : "";
        const safeActId =
          SAFE_ACTION_ID_REGEX.test(rawActId) && !containsSensitiveTokenOrPii(rawActId, ctx)
            ? rawActId
            : act.kind;
        const safeActLabel =
          scrubWithContext(
            typeof act.label === "string" ? act.label : act.kind,
            ctx,
            effectiveHome,
          ) || act.kind;
        safeActions.push({
          id: safeActId,
          label: safeActLabel,
          command: safeCmd,
          kind: act.kind,
        });
      }
    }

    const tokenExpiresAt = parseIsoMs(entry.tokenExpiresAt)
      ? new Date(Date.parse(entry.tokenExpiresAt as string)).toISOString()
      : undefined;
    const lastProbedAt = parseIsoMs(entry.lastProbedAt)
      ? new Date(Date.parse(entry.lastProbedAt as string)).toISOString()
      : undefined;
    const lastRefreshedAt = parseIsoMs(entry.lastRefreshedAt)
      ? new Date(Date.parse(entry.lastRefreshedAt as string)).toISOString()
      : undefined;

    safeEntries.push({
      accountId: safeAccountId,
      label: safeLabel,
      provider: safeProvider,
      ...(safeAdapterKind ? { adapterKind: safeAdapterKind } : {}),
      billingKind: safeBillingKind,
      status: safeStatus,
      urgencyRank: AUTH_SUPERVISOR_URGENCY_RANK[safeStatus],
      effectiveHealth: safeEffectiveHealth,
      ...(safeProfileAlias ? { profileAlias: safeProfileAlias } : {}),
      authenticated: entry.authenticated === true,
      ...(typeof entry.installed === "boolean" ? { installed: entry.installed } : {}),
      modelCount:
        typeof entry.modelCount === "number" &&
        Number.isFinite(entry.modelCount) &&
        entry.modelCount > 0
          ? Math.floor(entry.modelCount)
          : 0,
      reliabilityScore:
        typeof entry.reliabilityScore === "number" && Number.isFinite(entry.reliabilityScore)
          ? Math.round(Math.max(0, Math.min(1, entry.reliabilityScore)) * 1000) / 1000
          : 0,
      consecutiveFailures:
        typeof entry.consecutiveFailures === "number" &&
        Number.isFinite(entry.consecutiveFailures) &&
        entry.consecutiveFailures > 0
          ? Math.floor(entry.consecutiveFailures)
          : 0,
      cooldownRemainingMs:
        typeof entry.cooldownRemainingMs === "number" &&
        Number.isFinite(entry.cooldownRemainingMs) &&
        entry.cooldownRemainingMs > 0
          ? Math.round(entry.cooldownRemainingMs)
          : 0,
      needsProactiveRefresh: entry.needsProactiveRefresh === true,
      tokenTtlFractionRemaining:
        typeof entry.tokenTtlFractionRemaining === "number" &&
        Number.isFinite(entry.tokenTtlFractionRemaining)
          ? Math.max(0, Math.min(1, entry.tokenTtlFractionRemaining))
          : null,
      ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
      ...(lastProbedAt ? { lastProbedAt } : {}),
      ...(lastRefreshedAt ? { lastRefreshedAt } : {}),
      summary: safeSummary,
      recoveryActions: safeActions,
    });
  }

  const sortedEntries = sortAuthEntries(safeEntries);
  const summary = summarizeEntries(sortedEntries);

  const seenAdvisories = new Set<string>();
  const safeAdvisories: string[] = [];
  unsafeRawToSafe.sort((a, b) => b[0].length - a[0].length);
  if (Array.isArray(report?.advisories)) {
    for (const rawAdv of report.advisories) {
      if (typeof rawAdv !== "string") continue;
      let normalizedAdv = rawAdv;
      for (const [rawId, safeId] of unsafeRawToSafe) {
        normalizedAdv = replaceUnsafeRawAccountIdInText(normalizedAdv, rawId, safeId);
      }
      const scrubbed = scrubWithContext(normalizedAdv, ctx, effectiveHome);
      if (scrubbed && !seenAdvisories.has(scrubbed)) {
        seenAdvisories.add(scrubbed);
        safeAdvisories.push(scrubbed);
      }
    }
  }

  return {
    schemaVersion: 1,
    capturedAt,
    summary,
    entries: sortedEntries,
    advisories: safeAdvisories,
  };
}

export interface SelectClearableStaleAuthInput {
  accounts: readonly AccountRecord[];
  diagnostics?: readonly AccountAuthDiagnostics[];
  preDiagnostics?: readonly AccountAuthDiagnostics[];
  telemetry?: LocalTelemetrySnapshot;
  accountId?: string;
  probedCount?: number;
  refreshedCount?: number;
  probedOkIds?: ReadonlySet<string> | readonly string[];
  probeAuthExpiredIds?: ReadonlySet<string> | readonly string[];
  preLastProbedAt?: ReadonlyMap<string, string | undefined>;
  preLastRefreshedAt?: ReadonlyMap<string, string | undefined>;
  preTokenExpiresAt?: ReadonlyMap<string, string | undefined>;
  transitions?: readonly string[];
  preNowMs: number;
  nowMs: number;
  homeDir?: string;
}

/**
 * Determines which non-`disabled` pool accounts had stale failures/lockouts/expired auth
 * and are now confirmed healthy or authenticated by fresh probe or live local telemetry.
 * NEVER selects `disabled` accounts.
 */
export function selectClearableStaleAuthAccountIds(input: SelectClearableStaleAuthInput): string[] {
  const homeDir = input.homeDir ?? os.homedir();
  const diagById = new Map<string, AccountAuthDiagnostics>();
  for (const d of input.diagnostics ?? []) {
    diagById.set(d.accountId, d);
  }
  const preDiagById = new Map<string, AccountAuthDiagnostics>();
  for (const d of input.preDiagnostics ?? []) {
    preDiagById.set(d.accountId, d);
  }
  const probedOkSet: ReadonlySet<string> | undefined =
    input.probedOkIds === undefined
      ? undefined
      : input.probedOkIds instanceof Set
        ? input.probedOkIds
        : new Set(input.probedOkIds);
  const probeAuthExpiredSet: ReadonlySet<string> | undefined =
    input.probeAuthExpiredIds === undefined
      ? undefined
      : input.probeAuthExpiredIds instanceof Set
        ? input.probeAuthExpiredIds
        : new Set(input.probeAuthExpiredIds);

  const telemetryProviders = input.telemetry?.providers ?? [];
  const claimed = new Set<number>();
  const clearable: string[] = [];

  for (const account of input.accounts) {
    const matched = findMatchingTelemetryProvider(account, telemetryProviders, homeDir, claimed);
    if (matched) claimed.add(matched.index);

    if (input.accountId && account.id !== input.accountId) continue;
    // Hard invariant: never re-enable operator-disabled accounts.
    if (account.health === "disabled") continue;

    const diag = diagById.get(account.id);
    const preDiag = preDiagById.get(account.id);
    const effectiveHealth = diag?.effectiveHealth ?? account.health;
    const accountTokenExpMs = parseIsoMs(account.tokenExpiresAt);
    const preAccountTokenExpMs = parseIsoMs(input.preTokenExpiresAt?.get(account.id));

    const hadStaleIssue =
      account.health !== "healthy" ||
      effectiveHealth !== "healthy" ||
      (accountTokenExpMs !== undefined && accountTokenExpMs <= input.nowMs) ||
      (preAccountTokenExpMs !== undefined && preAccountTokenExpMs <= input.preNowMs) ||
      (diag?.consecutiveFailures ?? 0) > 0 ||
      (diag?.cooldownRemainingMs ?? 0) > 0 ||
      diag?.circuitHalfOpen === true ||
      Boolean(account.cooldownUntil) ||
      account.reliabilityScore < 0.95 ||
      (preDiag !== undefined &&
        (preDiag.effectiveHealth !== "healthy" ||
          preDiag.consecutiveFailures > 0 ||
          preDiag.cooldownRemainingMs > 0 ||
          preDiag.circuitHalfOpen));

    if (!hadStaleIssue) continue;

    // Negative vetoes: refuse clearing if fresh probe or telemetry indicates still broken.
    if (probeAuthExpiredSet?.has(account.id)) continue;
    if (
      input.transitions?.some(
        (t) => t.startsWith(`${account.id}:`) && t.includes("-> auth_expired"),
      )
    ) {
      continue;
    }

    const isLocalOllama =
      account.adapterKind === "ollama" ||
      account.provider === "local" ||
      account.billingKind === "local_free";

    const tele = matched?.provider;
    if (tele && !tele.authenticated) continue;
    if (isLocalOllama && tele && tele.models.length === 0) continue;

    // Require explicit per-account `probedOkIds` confirmation (never infer from unscoped probedCount).
    const probedNowOk = probedOkSet?.has(account.id) === true;

    const telemetryNowOk =
      tele !== undefined &&
      tele.authenticated === true &&
      (!isLocalOllama || tele.models.length > 0);

    const prevRefreshedAt = input.preLastRefreshedAt?.get(account.id);
    const refreshedNowOk =
      (input.refreshedCount ?? 0) > 0 &&
      account.lastRefreshedAt !== undefined &&
      account.lastRefreshedAt !== prevRefreshedAt &&
      account.health !== "auth_expired";

    const effectiveExpiryMs = parseIsoMs(
      pickNewerValidIso(account.tokenExpiresAt, tele?.loginExpiresAt),
    );
    const tokenStillExpired =
      effectiveExpiryMs !== undefined &&
      effectiveExpiryMs <= input.nowMs &&
      !probedNowOk &&
      !(
        telemetryNowOk &&
        (!tele?.loginExpiresAt || (parseIsoMs(tele.loginExpiresAt) ?? 0) > input.nowMs)
      );

    if (tokenStillExpired) continue;

    const recoveredByClock =
      effectiveHealth === "healthy" && (tele === undefined || tele.authenticated === true);

    if (probedNowOk || telemetryNowOk || refreshedNowOk || recoveredByClock) {
      clearable.push(account.id);
    }
  }

  return clearable;
}

function statusBadge(status: AuthSupervisorStatus): string {
  switch (status) {
    case "auth_expired":
      return "[EXPIRED] ";
    case "expiring_soon":
      return "[EXPIRING]";
    case "no_models":
      return "[NO MODEL]";
    case "offline":
      return "[OFFLINE] ";
    case "degraded":
      return "[DEGRADED]";
    case "healthy":
      return "[HEALTHY] ";
  }
}

/**
 * Formats an ANSI-free, zero-PII CLI status table for the Auth Health Supervisor report.
 */
export function formatAuthHealthTable(report: AuthHealthSupervisorReport): string {
  const safe = projectSafeAuthHealthReport(report);
  const lines: string[] = [];

  lines.push(
    `HEADRACE AUTH HEALTH SUPERVISOR (${safe.summary.total} monitored: ${safe.summary.healthy} healthy, ${safe.summary.actionRequiredCount} action required)`,
  );
  lines.push("─".repeat(108));

  if (safe.entries.length === 0) {
    lines.push("No pool accounts or local providers discovered.");
  } else {
    lines.push(
      `${"STATUS".padEnd(11)} ${"ACCOUNT".padEnd(22)} ${"PROVIDER".padEnd(12)} ${"PROFILE".padEnd(20)} ${"MODELS".padEnd(7)} ${"REL".padEnd(5)} SUMMARY`,
    );
    for (const entry of safe.entries) {
      const badge = statusBadge(entry.status).padEnd(11);
      const acct = entry.accountId.slice(0, 21).padEnd(22);
      const prov = entry.provider.slice(0, 11).padEnd(12);
      const prof = (entry.profileAlias ?? "—").slice(0, 19).padEnd(20);
      const models = String(entry.modelCount).padEnd(7);
      const rel = `${Math.round(entry.reliabilityScore * 100)}%`.padEnd(5);
      lines.push(`${badge} ${acct} ${prov} ${prof} ${models} ${rel} ${entry.summary}`);
    }
  }

  if (safe.advisories.length > 0) {
    lines.push("");
    lines.push("Advisories:");
    for (const adv of safe.advisories) {
      lines.push(`  ! ${adv}`);
    }
  }

  if (safe.summary.actionRequiredCount > 0) {
    lines.push("");
    lines.push(
      "Next: run 'headrace auth guide' for copy-paste recovery steps or 'headrace auth verify' to re-probe.",
    );
  }

  return lines.join("\n");
}

/**
 * Formats an ANSI-free, zero-PII, copy-pasteable guided recovery checklist.
 */
export function formatAuthRecoveryGuide(
  report: AuthHealthSupervisorReport,
  opts?: { accountId?: string },
): string {
  const safe = projectSafeAuthHealthReport(report);
  const targetAccountId = opts?.accountId?.trim();
  const lines: string[] = [];

  if (targetAccountId) {
    const entry = safe.entries.find((e) => e.accountId === targetAccountId);
    if (!entry) {
      return `Account '${stripAnsiAndC1Controls(targetAccountId)}' was not found in the auth health report.`;
    }
    lines.push(`HEADRACE AUTH RECOVERY GUIDE — ${entry.accountId} (${entry.provider})`);
    lines.push("─".repeat(88));
    lines.push(`Status:  ${statusBadge(entry.status).trim()} (${entry.status})`);
    if (entry.profileAlias) {
      lines.push(`Profile: ${entry.profileAlias}`);
    }
    lines.push(`Detail:  ${entry.summary}`);
    if (entry.status === "healthy") {
      lines.push("");
      lines.push("No recovery action required; this account is healthy.");
      return lines.join("\n");
    }
    if (entry.recoveryActions.length > 0) {
      lines.push("");
      lines.push("Steps:");
      for (let i = 0; i < entry.recoveryActions.length; i += 1) {
        const act = entry.recoveryActions[i];
        if (!act) continue;
        lines.push(`  ${i + 1}. ${act.label}`);
        lines.push(`     $ ${act.command}`);
      }
    }
    return lines.join("\n");
  }

  const actionable = safe.entries.filter((e) => e.status !== "healthy");
  if (actionable.length === 0) {
    return `All ${safe.summary.total} monitored account(s) are healthy. No auth recovery actions required.`;
  }

  lines.push(
    `HEADRACE AUTH RECOVERY GUIDE (${actionable.length} of ${safe.summary.total} account(s) need attention)`,
  );
  lines.push("─".repeat(96));

  for (let i = 0; i < actionable.length; i += 1) {
    const entry = actionable[i];
    if (!entry) continue;
    const profileSuffix = entry.profileAlias ? ` · profile ${entry.profileAlias}` : "";
    lines.push(
      `${i + 1}. ${statusBadge(entry.status).trim()} ${entry.accountId} (${entry.provider}${profileSuffix})`,
    );
    lines.push(`   ${entry.summary}`);
    for (const act of entry.recoveryActions) {
      lines.push(`   - ${act.label}:`);
      lines.push(`     $ ${act.command}`);
    }
    if (i < actionable.length - 1) {
      lines.push("");
    }
  }

  return lines.join("\n");
}
