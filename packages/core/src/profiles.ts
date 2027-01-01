import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_MODEL_CATALOG, computeEvalScore, lookupModelSpec } from "./benchmarks.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import type { QuotaReservationBook } from "./quotaReservation.js";
import { hasPoolScopedQuota, normalizePoolId, resolveModelQuotaPool } from "./quotaWindow.js";
import {
  UNAVAILABLE_HEALTH_STATES,
  computeBurstHeadroomScore,
  effectiveHealthState,
  isAccountUnavailable,
} from "./router.js";
import { computePoolRunwayReport } from "./runway.js";
import {
  type HeadraceStore,
  assertNotSymlink,
  readJsonIfExists,
  writeJsonAtomic,
} from "./store.js";
import type {
  AccountRecord,
  AccountRunwayForecast,
  AccountTrajectoryForecast,
  CustomModelCatalogConfig,
  EmpiricalObservation,
  LocalTelemetrySnapshot,
  ModelCatalogAccountAvailability,
  ModelCatalogEntry,
  ModelCatalogMatrix,
  ModelFamily,
  ModelSpec,
  ProviderKind,
  RoutingPreset,
  RoutingProfile,
  RoutingProfileSaveInput,
  RoutingRequest,
  TaskClass,
  TaskWeight,
  TrafficClass,
  TrustTier,
} from "./types.js";
import { withVaultLock } from "./vaultLock.js";

export const MAX_USER_PROFILES = 64;
export const SAFE_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
export const CANONICAL_TASK_CLASSES: readonly TaskClass[] = Object.freeze([
  "architecture_planning",
  "backend_implementation",
  "frontend_ui_design",
  "bug_triage_debugging",
  "adversarial_code_review",
  "browser_e2e_qa",
  "mobile_qa",
  "multimodal_creative_review",
  "copy_and_scriptwriting",
  "quant_math_modeling",
  "fast_indexing_grep",
]);

const MAX_PROFILE_DESCRIPTION_CHARS = 400;
const SAFE_CATALOG_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SAFE_ACCOUNT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;

export class ProfileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileValidationError";
  }
}

export class ProfileConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileConflictError";
  }
}

export class ProfileNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileNotFoundError";
  }
}

export interface BuildModelCatalogOptions {
  taskClass?: TaskClass;
  provider?: ProviderKind;
  availableOnly?: boolean;
  observations?: EmpiricalObservation[];
  customModels?: CustomModelCatalogConfig;
  customModelCatalog?: Record<string, ModelSpec>;
  customBenchmarkPriors?: Record<string, Partial<Record<TaskClass, number>>>;
  trajectories?: Record<string, AccountTrajectoryForecast>;
  telemetry?: LocalTelemetrySnapshot;
  quotaReservations?: QuotaReservationBook;
  respectPlanLimits?: boolean;
  workspaceId?: string;
  nowMs?: number;
  homeDir?: string;
}

export interface RoutingRequestExplicitFlags {
  preset?: boolean;
  taskClass?: boolean;
  weight?: boolean;
  trustTier?: boolean;
  requireZeroDataRetention?: boolean;
  trafficClass?: boolean;
  preferredProviders?: boolean;
  excludedProviders?: boolean;
  excludeFamilies?: boolean;
}

interface PersistedUserProfilesFile {
  schemaVersion: 1;
  updatedAt: string;
  profiles: RoutingProfile[];
}

const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set(CANONICAL_TASK_CLASSES);

const VALID_PRESETS: ReadonlySet<RoutingPreset> = new Set([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);

const VALID_WEIGHTS: ReadonlySet<TaskWeight> = new Set(["light", "medium", "heavy"]);

const VALID_TRUST_TIERS: ReadonlySet<TrustTier> = new Set(["public", "private", "regulated"]);

const TRUST_TIER_RANK: Record<TrustTier, number> = {
  public: 0,
  private: 1,
  regulated: 2,
};

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_FAMILIES: ReadonlySet<ModelFamily> = new Set([
  "openai",
  "anthropic",
  "google",
  "open_weights",
]);

const VALID_TRAFFIC_CLASSES: ReadonlySet<TrafficClass> = new Set([
  "interactive",
  "background",
  "swarm",
  "arena",
]);

const VALID_CAPABILITIES: ReadonlySet<ModelSpec["capabilities"][number]> = new Set([
  "tool_use",
  "vision",
  "audio",
  "video",
  "structured_output",
  "extended_thinking",
  "long_context",
]);

const VALID_BILLING_KINDS: ReadonlySet<AccountRecord["billingKind"]> = new Set([
  "subscription",
  "prepaid_credits",
  "api_payg",
  "local_free",
]);

const VALID_PACE_STATUSES: ReadonlySet<NonNullable<ModelCatalogAccountAvailability["paceStatus"]>> =
  new Set(["surplus_expiring", "on_pace", "burning_fast", "exhausted", "unknown"]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "headracehome",
]);
const FORBIDDEN_EXEC_KEYS = new Set([
  "command",
  "shell",
  "script",
  "exec",
  "args",
  "env",
  "hook",
  "hooks",
]);

const ALLOWED_PROFILE_KEYS = new Set([
  "schemaVersion",
  "id",
  "source",
  "description",
  "preset",
  "taskClass",
  "weight",
  "trustTier",
  "requireZeroDataRetention",
  "preferredProviders",
  "excludedProviders",
  "excludedFamilies",
  "trafficClass",
  "createdAt",
  "updatedAt",
]);

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)]+/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)]+/gi;
const TEMP_OR_PRIVATE_PATH_REGEX = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|(){}]+/gi;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{4,}/gi;
const HEADRACE_TOKEN_REGEX = /(?<![A-Za-z0-9])(?:hr|hrgw)_[A-Za-z0-9._-]{6,}(?![A-Za-z0-9])/gi;
const SHORT_SK_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:sk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{8,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{12,}|(?:gsk|hf)_[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_.-]{12,})(?![A-Za-z0-9])/gi;
const SHORT_GH_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})(?![A-Za-z0-9])/gi;
const SHORT_GOOGLE_KEY_REGEX = /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{8,}(?![A-Za-z0-9])/g;
const AWS_KEY_REGEX = /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g;
const GLPAT_TOKEN_REGEX = /(?<![A-Za-z0-9])glpat-[A-Za-z0-9._-]{6,}(?![A-Za-z0-9])/gi;
const JWT_TOKEN_REGEX =
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?![A-Za-z0-9])/g;
const HEX_TOKEN_REGEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/gi;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|usr|user|sub|cus|proj|sess|workspace)_[A-Za-z0-9_-]{4,}(?![A-Za-z0-9])/gi;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;

const SECRET_CHECK_REGEX =
  /(?<![A-Za-z0-9])(?:hr_|hrgw_|sk-|sk_live_|sk_test_|sk_|rk_|pk_|gh[pousr]_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|hf_|eyJ|acct_|account_|org_|usr_|user_|sub_|cus_|proj_|sess_|workspace_)/i;
const HEX_CHECK_REGEX = /[0-9a-f]{32,}/i;
const UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_PROFILE_WORDS = new Set([
  "headrace",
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
  "open_weights",
  "model",
  "models",
  "catalog",
  "profile",
  "profiles",
  "routing",
  "builtin",
  "user",
  "admin",
  "root",
  "home",
  "default",
  "balanced",
  "surplus",
  "drain",
  "regulated",
  "zdr",
  "conserve",
  "cost",
  "quality",
  "first",
  "light",
  "medium",
  "heavy",
  "public",
  "private",
  "interactive",
  "background",
  "swarm",
  "arena",
  "available",
  "unavailable",
  "healthy",
  "degraded",
  "exhausted",
  "throttled",
  "unknown",
  "redacted",
  "provider",
  "providers",
  "family",
  "families",
  "quota",
  "score",
  "scores",
  "trials",
  "reset",
  "resets",
  "pool",
  "pools",
  "account",
  "accounts",
  "subscription",
  "credits",
  "payg",
  "free",
  "none",
]);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const prop of Object.values(value as Record<string, unknown>)) {
      deepFreeze(prop);
    }
  }
  return value;
}

export const BUILTIN_ROUTING_PROFILES: readonly RoutingProfile[] = deepFreeze<RoutingProfile[]>([
  {
    schemaVersion: 1,
    id: "default-balanced",
    source: "builtin",
    description: "Balanced quality, spillover drain, and burst headroom across connected accounts.",
    preset: "balanced",
  },
  {
    schemaVersion: 1,
    id: "surplus-drain",
    source: "builtin",
    description:
      "Prioritize draining expiring subscription surplus before window reset while maintaining quality floor.",
    preset: "drain_first",
  },
  {
    schemaVersion: 1,
    id: "regulated-zdr",
    source: "builtin",
    description:
      "Regulated sensitivity tier with mandatory zero data retention (ZDR) and quality-first routing.",
    preset: "quality_first",
    trustTier: "regulated",
    requireZeroDataRetention: true,
  },
  {
    schemaVersion: 1,
    id: "local-conserve",
    source: "builtin",
    description: "Conserve paid quota and PAYG spend while preferring local free inference models.",
    preset: "conserve_cost",
    preferredProviders: ["local"],
  },
]);

const BUILTIN_PROFILE_IDS: ReadonlySet<string> = new Set(BUILTIN_ROUTING_PROFILES.map((p) => p.id));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function escapeRegex(value: string): string {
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

function extractUsernameFromHomeDir(dir: string | undefined): string | undefined {
  if (typeof dir !== "string" || !dir.trim()) return undefined;
  const normalized = dir.trim().replace(/[\\/]+$/, "");
  const posixMatch = /^(?:\/private)?\/(?:Users|home)\/([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (posixMatch?.[1]) return posixMatch[1].trim();
  const winMatch = /^[A-Za-z]:[\\/]Users[\\/]([^/\\]+)(?:[\\/].*)?$/i.exec(normalized);
  if (winMatch?.[1]) return winMatch[1].trim();
  return undefined;
}

function resolveHostOsUsernames(homeDir: string): string[] {
  const candidates = new Set<string>();
  try {
    const u = os.userInfo().username?.trim();
    if (u && u.length >= 3) candidates.add(u);
  } catch {
    // Environments without /etc/passwd entries may throw.
  }
  const homeUser = extractUsernameFromHomeDir(homeDir);
  if (homeUser && homeUser.length >= 3) candidates.add(homeUser);
  const realHomeUser = extractUsernameFromHomeDir(safeRealpathSync(homeDir));
  if (realHomeUser && realHomeUser.length >= 3) candidates.add(realHomeUser);
  const procHomeUser = extractUsernameFromHomeDir(os.homedir());
  if (procHomeUser && procHomeUser.length >= 3) candidates.add(procHomeUser);

  return [...candidates]
    .filter((u) => u.length >= 3 && !RESERVED_PROFILE_WORDS.has(u.toLowerCase()))
    .sort((a, b) => b.length - a.length);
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
 * Linear-time O(n) stripper for all 7-bit CSI/OSC/DCS/SOS/PM/APC/ESC and 8-bit C1
 * (`0x80..0x9f`) escape sequences plus C0/DEL control characters.
 */
function stripProfileAnsiAndControlChars(raw: string): string {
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
      if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // 7-bit OSC / DCS / SOS / PM / APC terminated by BEL, 8-bit ST, or ESC \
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
      // 8-bit C1 CSI
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
      if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
      continue;
    }
    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      // 8-bit C1 OSC / DCS / SOS / PM / APC terminated by ST (0x9c), BEL (0x07), or ESC \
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
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      if (code === 0x09 || code === 0x0a || code === 0x0d) {
        out += " ";
      }
      i += 1;
      continue;
    }
    out += raw[i] ?? "";
    i += 1;
  }
  return out;
}

/**
 * Scrubs ANSI/C1 escape sequences, host paths (`homeDir` + `realpathSync`, `os.tmpdir()`
 * consuming full trailing suffix with boundary check, `file://`, POSIX/Windows user dirs),
 * credentials/tokens, emails, UUIDs, opaque IDs, and bare host OS usernames.
 */
export function scrubProfileText(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripProfileAnsiAndControlChars(raw);

  out = out
    .replace(FILE_URI_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>");

  const normalizeDirVariant = (value: string | undefined): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.replace(/[\\/]+$/, "");
    if (trimmed.length <= 1 || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) {
      return undefined;
    }
    return trimmed;
  };

  const resolvedHome = path.resolve(homeDir);
  const processHome = path.resolve(os.homedir());
  const homeVariants = [
    ...new Set(
      [
        homeDir,
        resolvedHome,
        safeRealpathSync(homeDir),
        os.homedir(),
        processHome,
        safeRealpathSync(os.homedir()),
      ]
        .map(normalizeDirVariant)
        .filter((v): v is string => typeof v === "string"),
    ),
  ].sort((a, b) => b.length - a.length);

  for (const h of homeVariants) {
    const prefix = h.startsWith("/") && !/^\/private\//i.test(h) ? "(?:/private)?" : "";
    out = out.replace(
      new RegExp(
        `${prefix}${escapeRegex(h)}(?:(?=[\\\\/])[^\\s"'\`<>|;:,)]*)?(?![A-Za-z0-9_-]|\\.(?![\\s)\\]}!?,'";:]|$))`,
        "gi",
      ),
      "<redacted-path>",
    );
  }

  const tmpVariants = [
    ...new Set(
      [os.tmpdir(), path.resolve(os.tmpdir()), safeRealpathSync(os.tmpdir())]
        .map(normalizeDirVariant)
        .filter((v): v is string => typeof v === "string"),
    ),
  ].sort((a, b) => b.length - a.length);

  for (const t of tmpVariants) {
    const prefix = t.startsWith("/") && !/^\/private\//i.test(t) ? "(?:/private)?" : "";
    out = out.replace(
      new RegExp(
        `${prefix}${escapeRegex(t)}(?:(?=[\\\\/])[^\\s"'\`<>|;:,)]*)?(?![A-Za-z0-9_-]|\\.(?![\\s)\\]}!?,'";:]|$))`,
        "gi",
      ),
      "<redacted-path>",
    );
  }

  out = out
    .replace(POSIX_HOME_PATH_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>")
    .replace(TEMP_OR_PRIVATE_PATH_REGEX, "<redacted-path>");

  out = redactPotentialSecrets(out)
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(SHORT_SK_TOKEN_REGEX, "[REDACTED]")
    .replace(GLPAT_TOKEN_REGEX, "[REDACTED]")
    .replace(SHORT_GH_TOKEN_REGEX, "[REDACTED]")
    .replace(SHORT_GOOGLE_KEY_REGEX, "[REDACTED]")
    .replace(AWS_KEY_REGEX, "[REDACTED]")
    .replace(JWT_TOKEN_REGEX, "[REDACTED]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(HEX_TOKEN_REGEX, "[REDACTED]");

  for (const username of resolveHostOsUsernames(homeDir)) {
    const boundaryUserRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegex(username)}(?![A-Za-z0-9])`,
      "gi",
    );
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(boundaryUserRegex, "[redacted-user]"),
    );
  }

  return out.replace(/\s+/g, " ").trim();
}

function containsHostOsUsername(value: string, homeDir: string): boolean {
  if (!value) return false;
  for (const username of resolveHostOsUsernames(homeDir)) {
    const boundaryUserRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegex(username)}(?![A-Za-z0-9])`,
      "i",
    );
    if (boundaryUserRegex.test(value)) {
      return true;
    }
  }
  return false;
}

function sanitizeCatalogModelId(raw: unknown, homeDir: string): string {
  if (typeof raw !== "string") return "unknown-model";
  const cleaned = stripProfileAnsiAndControlChars(raw).trim();
  if (
    !cleaned ||
    cleaned.startsWith("/") ||
    cleaned.includes("..") ||
    cleaned.includes("@") ||
    cleaned.includes("\\") ||
    /^file:/i.test(cleaned) ||
    /(?:\/private)?\/(?:Users|home|tmp|var)\//i.test(cleaned) ||
    SECRET_CHECK_REGEX.test(cleaned) ||
    HEX_CHECK_REGEX.test(cleaned) ||
    UUID_CHECK_REGEX.test(cleaned) ||
    redactPotentialSecrets(cleaned) !== cleaned ||
    containsHostOsUsername(cleaned, homeDir)
  ) {
    return "unknown-model";
  }
  if (!SAFE_CATALOG_MODEL_ID_RE.test(cleaned)) {
    const scrubbed = scrubProfileText(cleaned, homeDir);
    return scrubbed && SAFE_CATALOG_MODEL_ID_RE.test(scrubbed) ? scrubbed : "unknown-model";
  }
  return cleaned;
}

function sanitizeSafeAccountId(raw: unknown, homeDir: string): string {
  if (typeof raw !== "string") return "redacted-account";
  const cleaned = stripProfileAnsiAndControlChars(raw).trim();
  if (
    !cleaned ||
    cleaned.includes("..") ||
    cleaned.includes("/") ||
    cleaned.includes("\\") ||
    cleaned.includes("@") ||
    SECRET_CHECK_REGEX.test(cleaned) ||
    HEX_CHECK_REGEX.test(cleaned) ||
    UUID_CHECK_REGEX.test(cleaned) ||
    redactPotentialSecrets(cleaned) !== cleaned ||
    containsHostOsUsername(cleaned, homeDir) ||
    !SAFE_ACCOUNT_ID_RE.test(cleaned)
  ) {
    return "redacted-account";
  }
  return cleaned;
}

function isSafeProfileIdValue(id: string, homeDir: string): boolean {
  return (
    SAFE_PROFILE_ID_RE.test(id) &&
    !FORBIDDEN_PROTO_KEYS.has(id) &&
    !SECRET_CHECK_REGEX.test(id) &&
    !HEX_CHECK_REGEX.test(id) &&
    !UUID_CHECK_REGEX.test(id) &&
    redactPotentialSecrets(id) === id &&
    !containsHostOsUsername(id, homeDir)
  );
}

/**
 * Validates a routing profile identifier slug.
 * Enforces `SAFE_PROFILE_ID_RE` (`^[a-z0-9][a-z0-9_-]{1,63}$`) and rejects
 * untrimmed input, prototype keys, embedded secret/opaque tokens, UUIDs,
 * 32+-hex tokens, and host OS usernames.
 */
export function assertSafeProfileId(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || raw !== raw.trim()) {
    throw new ProfileValidationError(
      "Invalid profile ID: expected 2..64 lowercase letters, digits, '-' or '_'.",
    );
  }
  if (!isSafeProfileIdValue(raw, homeDir)) {
    throw new ProfileValidationError(
      "Invalid profile ID: must be 2..64 lowercase alphanumeric/'-'/'_' characters and not contain secrets, opaque tokens, or host usernames.",
    );
  }
  return raw;
}

/**
 * Validates a user-supplied model ID for catalog lookup (`models show <modelId>`).
 */
export function assertSafeCatalogModelId(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || raw !== raw.trim()) {
    throw new ProfileValidationError("Invalid model ID: expected a trimmed non-empty model slug.");
  }
  if (
    !SAFE_CATALOG_MODEL_ID_RE.test(raw) ||
    raw.includes("..") ||
    raw.includes("//") ||
    raw.includes("@") ||
    raw.includes("\\") ||
    SECRET_CHECK_REGEX.test(raw) ||
    HEX_CHECK_REGEX.test(raw) ||
    UUID_CHECK_REGEX.test(raw) ||
    redactPotentialSecrets(raw) !== raw ||
    containsHostOsUsername(raw, homeDir)
  ) {
    throw new ProfileValidationError(
      "Invalid model ID: must be a safe model slug without paths, emails, secrets, or host usernames.",
    );
  }
  return raw;
}

const SAFE_PROFILE_KEY_DISPLAY_RE = /^[a-zA-Z0-9_.-]{1,40}$/;

function formatSafeProfileKeyForError(rawKey: string, homeDir: string): string {
  if (
    !SAFE_PROFILE_KEY_DISPLAY_RE.test(rawKey) ||
    SECRET_CHECK_REGEX.test(rawKey) ||
    HEX_CHECK_REGEX.test(rawKey) ||
    UUID_CHECK_REGEX.test(rawKey) ||
    redactPotentialSecrets(rawKey) !== rawKey ||
    containsHostOsUsername(rawKey, homeDir) ||
    scrubProfileText(rawKey, homeDir) !== rawKey
  ) {
    return "supplied";
  }
  return `'${rawKey}'`;
}

function cloneProfile(profile: RoutingProfile): RoutingProfile {
  return {
    schemaVersion: 1,
    id: profile.id,
    source: profile.source,
    ...(profile.description !== undefined ? { description: profile.description } : {}),
    preset: profile.preset,
    ...(profile.taskClass !== undefined ? { taskClass: profile.taskClass } : {}),
    ...(profile.weight !== undefined ? { weight: profile.weight } : {}),
    ...(profile.trustTier !== undefined ? { trustTier: profile.trustTier } : {}),
    ...(profile.requireZeroDataRetention !== undefined
      ? { requireZeroDataRetention: profile.requireZeroDataRetention }
      : {}),
    ...(profile.preferredProviders !== undefined
      ? { preferredProviders: [...profile.preferredProviders] }
      : {}),
    ...(profile.excludedProviders !== undefined
      ? { excludedProviders: [...profile.excludedProviders] }
      : {}),
    ...(profile.excludedFamilies !== undefined
      ? { excludedFamilies: [...profile.excludedFamilies] }
      : {}),
    ...(profile.trafficClass !== undefined ? { trafficClass: profile.trafficClass } : {}),
    ...(profile.createdAt !== undefined ? { createdAt: profile.createdAt } : {}),
    ...(profile.updatedAt !== undefined ? { updatedAt: profile.updatedAt } : {}),
  };
}

function parseProviderList(raw: unknown, fieldName: string): ProviderKind[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new ProfileValidationError(`Field '${fieldName}' must be an array of providers.`);
  }
  if (raw.length > VALID_PROVIDERS.size) {
    throw new ProfileValidationError(
      `Field '${fieldName}' exceeds maximum of ${VALID_PROVIDERS.size} providers.`,
    );
  }
  const seen = new Set<ProviderKind>();
  const out: ProviderKind[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_PROVIDERS.has(item as ProviderKind)) {
      throw new ProfileValidationError(
        `Invalid provider in '${fieldName}'. Expected one of: ${[...VALID_PROVIDERS].join(", ")}.`,
      );
    }
    const provider = item as ProviderKind;
    if (!seen.has(provider)) {
      seen.add(provider);
      out.push(provider);
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseFamilyList(raw: unknown, fieldName: string): ModelFamily[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new ProfileValidationError(`Field '${fieldName}' must be an array of model families.`);
  }
  if (raw.length > VALID_FAMILIES.size) {
    throw new ProfileValidationError(
      `Field '${fieldName}' exceeds maximum of ${VALID_FAMILIES.size} families.`,
    );
  }
  const seen = new Set<ModelFamily>();
  const out: ModelFamily[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_FAMILIES.has(item as ModelFamily)) {
      throw new ProfileValidationError(
        `Invalid model family in '${fieldName}'. Expected one of: ${[...VALID_FAMILIES].join(", ")}.`,
      );
    }
    const family = item as ModelFamily;
    if (!seen.has(family)) {
      seen.add(family);
      out.push(family);
    }
  }
  return out.length > 0 ? out : undefined;
}

export function validateRoutingProfileInput(raw: unknown, homeDir = os.homedir()): RoutingProfile {
  if (!isPlainObject(raw)) {
    throw new ProfileValidationError("Routing profile must be a plain JSON object.");
  }

  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new ProfileValidationError(
        `Forbidden prototype key ${formatSafeProfileKeyForError(key, homeDir)} in routing profile.`,
      );
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      throw new ProfileValidationError(
        `Forbidden host-path field ${formatSafeProfileKeyForError(key, homeDir)} in routing profile.`,
      );
    }
    if (FORBIDDEN_EXEC_KEYS.has(lower)) {
      throw new ProfileValidationError(
        `Forbidden execution field ${formatSafeProfileKeyForError(key, homeDir)} in routing profile.`,
      );
    }
    if (!ALLOWED_PROFILE_KEYS.has(key)) {
      throw new ProfileValidationError(
        `Unknown field ${formatSafeProfileKeyForError(key, homeDir)} in routing profile.`,
      );
    }
  }

  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw new ProfileValidationError("Field 'schemaVersion' must be 1.");
  }
  if (raw.source !== undefined && raw.source !== "user") {
    throw new ProfileValidationError("Field 'source' must be 'user' for saved routing profiles.");
  }

  const id = assertSafeProfileId(raw.id as string, homeDir);

  if (typeof raw.preset !== "string" || !VALID_PRESETS.has(raw.preset as RoutingPreset)) {
    throw new ProfileValidationError(
      `Field 'preset' is required and must be one of: ${[...VALID_PRESETS].join(", ")}.`,
    );
  }
  const preset = raw.preset as RoutingPreset;

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      throw new ProfileValidationError("Field 'description' must be a string.");
    }
    if (raw.description.length > MAX_PROFILE_DESCRIPTION_CHARS) {
      throw new ProfileValidationError(
        `Field 'description' must be <= ${MAX_PROFILE_DESCRIPTION_CHARS} characters.`,
      );
    }
    const scrubbed = scrubProfileText(raw.description, homeDir);
    if (scrubbed.length > MAX_PROFILE_DESCRIPTION_CHARS) {
      throw new ProfileValidationError(
        `Field 'description' must be <= ${MAX_PROFILE_DESCRIPTION_CHARS} characters.`,
      );
    }
    if (scrubbed) {
      description = scrubbed;
    }
  }

  let taskClass: TaskClass | undefined;
  if (raw.taskClass !== undefined) {
    if (typeof raw.taskClass !== "string" || !VALID_TASK_CLASSES.has(raw.taskClass as TaskClass)) {
      throw new ProfileValidationError(
        `Invalid 'taskClass'. Expected one of: ${CANONICAL_TASK_CLASSES.join(", ")}.`,
      );
    }
    taskClass = raw.taskClass as TaskClass;
  }

  let weight: TaskWeight | undefined;
  if (raw.weight !== undefined) {
    if (typeof raw.weight !== "string" || !VALID_WEIGHTS.has(raw.weight as TaskWeight)) {
      throw new ProfileValidationError(
        `Invalid 'weight'. Expected one of: ${[...VALID_WEIGHTS].join(", ")}.`,
      );
    }
    weight = raw.weight as TaskWeight;
  }

  let trustTier: TrustTier | undefined;
  if (raw.trustTier !== undefined) {
    if (typeof raw.trustTier !== "string" || !VALID_TRUST_TIERS.has(raw.trustTier as TrustTier)) {
      throw new ProfileValidationError(
        `Invalid 'trustTier'. Expected one of: ${[...VALID_TRUST_TIERS].join(", ")}.`,
      );
    }
    trustTier = raw.trustTier as TrustTier;
  }

  let requireZeroDataRetention: boolean | undefined;
  if (raw.requireZeroDataRetention !== undefined) {
    if (typeof raw.requireZeroDataRetention !== "boolean") {
      throw new ProfileValidationError("Field 'requireZeroDataRetention' must be a boolean.");
    }
    requireZeroDataRetention = raw.requireZeroDataRetention;
  }

  const preferredProviders = parseProviderList(raw.preferredProviders, "preferredProviders");
  const excludedProviders = parseProviderList(raw.excludedProviders, "excludedProviders");
  if (preferredProviders && excludedProviders) {
    const excludedSet = new Set(excludedProviders);
    const overlap = preferredProviders.find((p) => excludedSet.has(p));
    if (overlap) {
      throw new ProfileValidationError(
        `Provider '${overlap}' cannot appear in both 'preferredProviders' and 'excludedProviders'.`,
      );
    }
  }

  const excludedFamilies = parseFamilyList(raw.excludedFamilies, "excludedFamilies");

  let trafficClass: TrafficClass | undefined;
  if (raw.trafficClass !== undefined) {
    if (
      typeof raw.trafficClass !== "string" ||
      !VALID_TRAFFIC_CLASSES.has(raw.trafficClass as TrafficClass)
    ) {
      throw new ProfileValidationError(
        `Invalid 'trafficClass'. Expected one of: ${[...VALID_TRAFFIC_CLASSES].join(", ")}.`,
      );
    }
    trafficClass = raw.trafficClass as TrafficClass;
  }

  let createdAt: string | undefined;
  if (raw.createdAt !== undefined) {
    if (typeof raw.createdAt !== "string" || !Number.isFinite(Date.parse(raw.createdAt))) {
      throw new ProfileValidationError("Field 'createdAt' must be a valid ISO-8601 timestamp.");
    }
    createdAt = new Date(Date.parse(raw.createdAt)).toISOString();
  }

  let updatedAt: string | undefined;
  if (raw.updatedAt !== undefined) {
    if (typeof raw.updatedAt !== "string" || !Number.isFinite(Date.parse(raw.updatedAt))) {
      throw new ProfileValidationError("Field 'updatedAt' must be a valid ISO-8601 timestamp.");
    }
    updatedAt = new Date(Date.parse(raw.updatedAt)).toISOString();
  }

  return {
    schemaVersion: 1,
    id,
    source: "user",
    ...(description !== undefined ? { description } : {}),
    preset,
    ...(taskClass !== undefined ? { taskClass } : {}),
    ...(weight !== undefined ? { weight } : {}),
    ...(trustTier !== undefined ? { trustTier } : {}),
    ...(requireZeroDataRetention !== undefined ? { requireZeroDataRetention } : {}),
    ...(preferredProviders !== undefined ? { preferredProviders } : {}),
    ...(excludedProviders !== undefined ? { excludedProviders } : {}),
    ...(excludedFamilies !== undefined ? { excludedFamilies } : {}),
    ...(trafficClass !== undefined ? { trafficClass } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function loadUserRoutingProfiles(
  store: HeadraceStore,
  homeDir = os.homedir(),
): RoutingProfile[] {
  assertNotSymlink(store.homeDir);
  assertNotSymlink(store.profilesPath);

  let raw: unknown;
  try {
    raw = readJsonIfExists<unknown>(store.profilesPath, null);
  } catch (err) {
    if (err instanceof SyntaxError) return [];
    throw err;
  }

  if (!isPlainObject(raw)) return [];
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.profiles)) return [];

  const valid: RoutingProfile[] = [];
  const seen = new Set<string>();
  for (const item of raw.profiles) {
    if (valid.length >= MAX_USER_PROFILES) break;
    try {
      const validated = validateRoutingProfileInput(item, homeDir);
      if (BUILTIN_PROFILE_IDS.has(validated.id) || seen.has(validated.id)) {
        continue;
      }
      seen.add(validated.id);
      valid.push({ ...validated, source: "user" });
    } catch {
      // Skip malformed persisted user entries gracefully.
    }
  }
  return valid;
}

export function listRoutingProfiles(
  store: HeadraceStore,
  homeDir = os.homedir(),
): RoutingProfile[] {
  return [
    ...BUILTIN_ROUTING_PROFILES.map(cloneProfile),
    ...loadUserRoutingProfiles(store, homeDir),
  ];
}

export function resolveRoutingProfile(
  store: HeadraceStore,
  id: string,
  homeDir = os.homedir(),
): RoutingProfile | null {
  const safeId = assertSafeProfileId(id, homeDir);
  const builtin = BUILTIN_ROUTING_PROFILES.find((p) => p.id === safeId);
  if (builtin) return cloneProfile(builtin);
  const userProfiles = loadUserRoutingProfiles(store, homeDir);
  const found = userProfiles.find((p) => p.id === safeId);
  return found ? cloneProfile(found) : null;
}

export async function saveUserRoutingProfile(
  store: HeadraceStore,
  input: RoutingProfileSaveInput | unknown,
  nowMs = Date.now(),
  homeDir = os.homedir(),
): Promise<RoutingProfile> {
  const validated = validateRoutingProfileInput(input, homeDir);
  if (BUILTIN_PROFILE_IDS.has(validated.id)) {
    throw new ProfileConflictError(
      `Cannot modify immutable built-in profile '${validated.id}'. Save under a new profile ID instead.`,
    );
  }

  // Symlink & directory hygiene BEFORE acquiring any vault lock.
  assertNotSymlink(store.homeDir);
  assertNotSymlink(store.profilesPath);
  store.initDirs();

  return withVaultLock(store.locksDir, "profiles", async () => {
    assertNotSymlink(store.homeDir);
    assertNotSymlink(store.profilesPath);

    try {
      const existingStat = fs.lstatSync(store.profilesPath);
      if (!existingStat.isFile()) {
        throw new Error(`Refusing to overwrite non-regular profiles file: ${store.profilesPath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const existing = loadUserRoutingProfiles(store, homeDir);
    const existingIdx = existing.findIndex((p) => p.id === validated.id);
    if (existingIdx < 0 && existing.length >= MAX_USER_PROFILES) {
      throw new ProfileValidationError(
        `Maximum of ${MAX_USER_PROFILES} user profiles reached; delete an unused profile before saving another.`,
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    const prior = existingIdx >= 0 ? existing[existingIdx] : undefined;
    const saved: RoutingProfile = {
      ...validated,
      source: "user",
      createdAt: prior?.createdAt ?? validated.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    const nextProfiles =
      existingIdx >= 0
        ? existing.map((p, idx) => (idx === existingIdx ? saved : p))
        : [...existing, saved];
    nextProfiles.sort((a, b) => a.id.localeCompare(b.id));

    const payload: PersistedUserProfilesFile = {
      schemaVersion: 1,
      updatedAt: nowIso,
      profiles: nextProfiles,
    };
    writeJsonAtomic(store.profilesPath, payload);
    return cloneProfile(saved);
  });
}

export async function deleteUserRoutingProfile(
  store: HeadraceStore,
  id: string,
  nowMs = Date.now(),
  homeDir = os.homedir(),
): Promise<{ deleted: boolean; id: string }> {
  const safeId = assertSafeProfileId(id, homeDir);
  if (BUILTIN_PROFILE_IDS.has(safeId)) {
    throw new ProfileConflictError(`Cannot delete immutable built-in profile '${safeId}'.`);
  }

  assertNotSymlink(store.homeDir);
  assertNotSymlink(store.profilesPath);
  store.initDirs();

  return withVaultLock(store.locksDir, "profiles", async () => {
    assertNotSymlink(store.homeDir);
    assertNotSymlink(store.profilesPath);

    try {
      const existingStat = fs.lstatSync(store.profilesPath);
      if (!existingStat.isFile()) {
        throw new Error(`Refusing to operate on non-regular profiles file: ${store.profilesPath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const existing = loadUserRoutingProfiles(store, homeDir);
    const remaining = existing.filter((p) => p.id !== safeId);
    if (remaining.length === existing.length) {
      return { deleted: false, id: safeId };
    }

    const payload: PersistedUserProfilesFile = {
      schemaVersion: 1,
      updatedAt: new Date(nowMs).toISOString(),
      profiles: remaining,
    };
    writeJsonAtomic(store.profilesPath, payload);
    return { deleted: true, id: safeId };
  });
}

/**
 * Applies a named `RoutingProfile` onto a `RoutingRequest` with monotonic security:
 * - Profile fills omitted (or non-explicit) fields (`preset`, `taskClass`, `weight`, `trustTier`,
 *   `requireZeroDataRetention`, `trafficClass`, `preferredProviders`).
 * - Monotonic security: NEVER allows downgrading `trustTier` (`regulated > private > public`)
 *   below `profile.trustTier` or explicitly disabling `requireZeroDataRetention` against a ZDR
 *   profile (`ProfileValidationError`).
 * - Merges `excludedProviders` and `excludeFamilies` as strict unions so exclusions are never dropped.
 */
export function applyProfileToRoutingRequest(
  base: RoutingRequest,
  profile: RoutingProfile,
  explicit?: RoutingRequestExplicitFlags,
): RoutingRequest {
  const isExplicit = (
    key: keyof RoutingRequest,
    flagKey: keyof RoutingRequestExplicitFlags,
  ): boolean => {
    if (base[key] === undefined) return false;
    if (explicit === undefined) return true;
    return explicit[flagKey] !== false;
  };

  // Monotonic ZDR enforcement
  const profileRequiresZdr =
    profile.requireZeroDataRetention === true || profile.trustTier === "regulated";
  const callerSetZdr = isExplicit("requireZeroDataRetention", "requireZeroDataRetention");
  if (profileRequiresZdr && callerSetZdr && base.requireZeroDataRetention === false) {
    throw new ProfileValidationError(
      `Cannot disable zero data retention against profile '${profile.id}' which enforces ZDR.`,
    );
  }

  // Monotonic trustTier enforcement
  const callerSetTrust = isExplicit("trustTier", "trustTier");
  let mergedTrustTier: TrustTier | undefined;
  if (callerSetTrust && base.trustTier !== undefined) {
    if (!VALID_TRUST_TIERS.has(base.trustTier)) {
      throw new ProfileValidationError(`Invalid trustTier '${String(base.trustTier)}'.`);
    }
    if (profile.trustTier !== undefined) {
      if (TRUST_TIER_RANK[base.trustTier] < TRUST_TIER_RANK[profile.trustTier]) {
        throw new ProfileValidationError(
          `Cannot downgrade trustTier from profile '${profile.id}' ('${profile.trustTier}') to '${base.trustTier}'.`,
        );
      }
    }
    mergedTrustTier = base.trustTier;
  } else {
    mergedTrustTier = profile.trustTier ?? base.trustTier;
  }

  let mergedZdr: boolean | undefined;
  if (profile.requireZeroDataRetention === true) {
    mergedZdr = true;
  } else if (callerSetZdr) {
    mergedZdr = base.requireZeroDataRetention;
  } else {
    mergedZdr = profile.requireZeroDataRetention ?? base.requireZeroDataRetention;
  }

  const mergedPreset: RoutingPreset =
    isExplicit("preset", "preset") && base.preset !== undefined ? base.preset : profile.preset;

  const mergedTaskClass: TaskClass =
    isExplicit("taskClass", "taskClass") && base.taskClass !== undefined
      ? base.taskClass
      : (profile.taskClass ?? base.taskClass);

  const mergedWeight: TaskWeight | undefined =
    isExplicit("weight", "weight") && base.weight !== undefined
      ? base.weight
      : (profile.weight ?? base.weight);

  const mergedTrafficClass: TrafficClass | undefined =
    isExplicit("trafficClass", "trafficClass") && base.trafficClass !== undefined
      ? base.trafficClass
      : (profile.trafficClass ?? base.trafficClass);

  // Union exclusions so neither profile nor caller exclusions are ever dropped.
  const mergedExcludedProviders = [
    ...new Set<ProviderKind>([
      ...(profile.excludedProviders ?? []),
      ...(base.excludedProviders ?? []),
    ]),
  ];

  const mergedExcludedFamilies = [
    ...new Set<ModelFamily>([...(profile.excludedFamilies ?? []), ...(base.excludeFamilies ?? [])]),
  ];

  const callerSetPreferred =
    isExplicit("preferredProviders", "preferredProviders") &&
    base.preferredProviders !== undefined &&
    base.preferredProviders.length > 0;
  const rawPreferredProviders = callerSetPreferred
    ? [...new Set<ProviderKind>(base.preferredProviders ?? [])]
    : profile.preferredProviders && profile.preferredProviders.length > 0
      ? [...new Set<ProviderKind>(profile.preferredProviders)]
      : undefined;

  return {
    ...base,
    preset: mergedPreset,
    taskClass: mergedTaskClass,
    ...(mergedWeight !== undefined ? { weight: mergedWeight } : {}),
    ...(mergedTrustTier !== undefined ? { trustTier: mergedTrustTier } : {}),
    ...(mergedZdr !== undefined ? { requireZeroDataRetention: mergedZdr } : {}),
    ...(mergedTrafficClass !== undefined ? { trafficClass: mergedTrafficClass } : {}),
    ...(rawPreferredProviders !== undefined ? { preferredProviders: rawPreferredProviders } : {}),
    ...(mergedExcludedProviders.length > 0 ? { excludedProviders: mergedExcludedProviders } : {}),
    ...(mergedExcludedFamilies.length > 0 ? { excludeFamilies: mergedExcludedFamilies } : {}),
  };
}

function mergeCustomModelCatalog(
  opts?: BuildModelCatalogOptions,
): Record<string, ModelSpec> | undefined {
  const fromConfig = opts?.customModels?.models;
  const direct = opts?.customModelCatalog;
  if (!fromConfig && !direct) return undefined;
  const merged: Record<string, ModelSpec> = Object.create(null);
  for (const source of [fromConfig, direct]) {
    if (!source) continue;
    for (const key of Object.keys(source)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
      const spec = source[key];
      if (spec) merged[key] = spec;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeCustomBenchmarkPriors(
  opts?: BuildModelCatalogOptions,
): Record<string, Partial<Record<TaskClass, number>>> | undefined {
  const fromConfig = opts?.customModels?.benchmarkPriors;
  const direct = opts?.customBenchmarkPriors;
  if (!fromConfig && !direct) return undefined;
  const merged: Record<string, Partial<Record<TaskClass, number>>> = Object.create(null);
  for (const source of [fromConfig, direct]) {
    if (!source) continue;
    for (const key of Object.keys(source)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
      const priors = source[key];
      if (priors) {
        merged[key] = { ...(merged[key] ?? {}), ...priors };
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function buildRunwayLookup(
  accounts: readonly AccountRecord[],
  opts: BuildModelCatalogOptions | undefined,
  nowMs: number,
): Map<string, AccountRunwayForecast> {
  const report = computePoolRunwayReport({
    accounts,
    telemetry: opts?.telemetry,
    trajectories: opts?.trajectories,
    nowMs,
  });
  const map = new Map<string, AccountRunwayForecast>();
  for (const entry of report.entries) {
    const key = `${entry.accountId}::${entry.poolId ?? ""}`;
    if (!map.has(key)) {
      map.set(key, entry);
    }
    const baseKey = `${entry.accountId}::`;
    if (!entry.poolId && !map.has(baseKey)) {
      map.set(baseKey, entry);
    }
  }
  return map;
}

function evaluateAccountModelAvailability(
  account: AccountRecord,
  allAccounts: readonly AccountRecord[],
  modelId: string,
  runwayLookup: ReadonlyMap<string, AccountRunwayForecast>,
  opts: BuildModelCatalogOptions | undefined,
  nowMs: number,
  homeDir: string,
): ModelCatalogAccountAvailability {
  const poolId = resolveModelQuotaPool(account, modelId);
  const dualPool = hasPoolScopedQuota(account);
  const unsupported = (account.unsupportedModels ?? []).includes(modelId);
  const healthState = effectiveHealthState(account, nowMs);
  const headroom = computeBurstHeadroomScore(
    account,
    "medium",
    nowMs,
    opts?.trajectories?.[account.id],
    opts?.quotaReservations,
    poolId,
    dualPool && poolId === undefined,
  );

  let available = true;
  let reason: string | undefined;

  if (unsupported) {
    available = false;
    reason = "model_unsupported";
  } else if (UNAVAILABLE_HEALTH_STATES.has(healthState)) {
    available = false;
    reason = `health_${healthState}`;
  } else if (account.activeTasks >= account.maxConcurrency) {
    available = false;
    reason = "concurrency_full";
  } else if (headroom.exhausted) {
    available = false;
    reason = "quota_exhausted";
  } else if (
    isAccountUnavailable(account, allAccounts, nowMs, {
      modelId,
      poolId,
      respectPlanLimits: opts?.respectPlanLimits,
    })
  ) {
    available = false;
    reason = "plan_limit_reached";
  }

  const runwayEntry =
    (poolId !== undefined ? runwayLookup.get(`${account.id}::${poolId}`) : undefined) ??
    runwayLookup.get(`${account.id}::`);

  let remainingPercent: number | null = null;
  if (runwayEntry && runwayEntry.remainingFraction !== null) {
    remainingPercent = Math.round(runwayEntry.remainingFraction * 100);
  } else if (account.quota.windows.length > 0 && Number.isFinite(headroom.burstRemaining)) {
    remainingPercent = Math.round(headroom.burstRemaining * 100);
  }

  const hoursUntilReset: number | null = runwayEntry?.hoursUntilReset ?? null;
  const paceStatus: ModelCatalogAccountAvailability["paceStatus"] = runwayEntry
    ? runwayEntry.windows.length > 0 || runwayEntry.paceStatus === "exhausted"
      ? runwayEntry.paceStatus
      : "unknown"
    : "unknown";

  const safeAccountId = sanitizeSafeAccountId(account.id, homeDir);
  const safeLabel = scrubProfileText(account.label, homeDir) || safeAccountId;

  return {
    accountId: safeAccountId,
    accountLabel: safeLabel,
    provider: account.provider,
    billingKind: account.billingKind,
    ...(poolId !== undefined ? { poolId } : {}),
    available,
    ...(reason !== undefined ? { reason } : {}),
    remainingPercent,
    hoursUntilReset,
    paceStatus,
  };
}

/**
 * Builds the unified model catalog matrix combining `DEFAULT_MODEL_CATALOG`, custom models,
 * live pool availability & runway telemetry, and Beta-posterior empirical evaluation scores
 * across all 11 canonical `TaskClass`es.
 */
export function buildModelCatalogMatrix(
  accounts: readonly AccountRecord[],
  opts?: BuildModelCatalogOptions,
): ModelCatalogMatrix {
  if (opts?.taskClass !== undefined && !VALID_TASK_CLASSES.has(opts.taskClass)) {
    throw new ProfileValidationError(
      `Invalid taskClass '${String(opts.taskClass)}'. Expected one of: ${CANONICAL_TASK_CLASSES.join(", ")}.`,
    );
  }
  if (opts?.provider !== undefined && !VALID_PROVIDERS.has(opts.provider)) {
    throw new ProfileValidationError(
      `Invalid provider '${String(opts.provider)}'. Expected one of: ${[...VALID_PROVIDERS].join(", ")}.`,
    );
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const capturedAt = new Date(nowMs).toISOString();
  const homeDir = opts?.homeDir ?? os.homedir();
  const observations = opts?.observations ?? [];
  const customCatalog = mergeCustomModelCatalog(opts);
  const customBenchmarkPriors = mergeCustomBenchmarkPriors(opts);
  const runwayLookup = buildRunwayLookup(accounts, opts, nowMs);

  // Union model IDs from DEFAULT_MODEL_CATALOG, customModels, and connected accounts
  const modelIds = new Set<string>();
  for (const id of Object.keys(DEFAULT_MODEL_CATALOG)) {
    modelIds.add(id);
  }
  if (customCatalog) {
    for (const id of Object.keys(customCatalog)) {
      if (!FORBIDDEN_PROTO_KEYS.has(id)) {
        modelIds.add(id);
      }
    }
  }
  for (const account of accounts) {
    for (const m of account.models) {
      if (typeof m === "string" && m.trim().length > 0) {
        modelIds.add(m.trim());
      }
    }
  }

  const entries: ModelCatalogEntry[] = [];
  const summaryProviders = new Set<ProviderKind>();

  for (const rawModelId of modelIds) {
    const spec = lookupModelSpec(rawModelId, customCatalog);
    const inCatalog =
      Object.hasOwn(DEFAULT_MODEL_CATALOG, rawModelId) ||
      Boolean(customCatalog && Object.hasOwn(customCatalog, rawModelId));

    const allMatchingAccounts = accounts.filter((acc) => acc.models.includes(rawModelId));
    const providerSet = new Set<ProviderKind>();
    if (inCatalog || allMatchingAccounts.length === 0) {
      providerSet.add(spec.provider);
    }
    for (const acc of allMatchingAccounts) {
      providerSet.add(acc.provider);
    }
    const providers = [...providerSet].sort((a, b) => a.localeCompare(b));

    if (opts?.provider !== undefined && !providers.includes(opts.provider)) {
      continue;
    }

    const filteredAccounts =
      opts?.provider !== undefined
        ? allMatchingAccounts.filter((acc) => acc.provider === opts.provider)
        : allMatchingAccounts;

    const accountRows = filteredAccounts.map((acc) =>
      evaluateAccountModelAvailability(
        acc,
        accounts,
        rawModelId,
        runwayLookup,
        opts,
        nowMs,
        homeDir,
      ),
    );
    accountRows.sort((a, b) => {
      if (a.available !== b.available) return a.available ? -1 : 1;
      const aRem = a.remainingPercent ?? -1;
      const bRem = b.remainingPercent ?? -1;
      if (bRem !== aRem) return bRem - aRem;
      return a.accountId.localeCompare(b.accountId);
    });

    const availableRows = accountRows.filter((row) => row.available);
    const availableAccountCount = availableRows.length;
    const totalAccountCount = accountRows.length;
    const available = availableAccountCount > 0;

    if (opts?.availableOnly === true && !available) {
      continue;
    }

    let bestRemainingPercent: number | null = null;
    for (const row of availableRows) {
      if (row.remainingPercent !== null) {
        if (bestRemainingPercent === null || row.remainingPercent > bestRemainingPercent) {
          bestRemainingPercent = row.remainingPercent;
        }
      }
    }

    const scores = {} as Record<TaskClass, number>;
    let scoreSum = 0;
    for (const tc of CANONICAL_TASK_CLASSES) {
      const score = round4(
        computeEvalScore(rawModelId, tc, observations, {
          customBenchmarkPriors,
          workspaceId: opts?.workspaceId,
          nowMs,
        }),
      );
      scores[tc] = score;
      scoreSum += score;
    }

    const rankScore =
      opts?.taskClass !== undefined
        ? scores[opts.taskClass]
        : round4(scoreSum / CANONICAL_TASK_CLASSES.length);

    let empiricalTrialsRaw = 0;
    for (const obs of observations) {
      if (obs.modelId !== rawModelId) continue;
      if (opts?.taskClass !== undefined && obs.taskClass !== opts.taskClass) continue;
      if (typeof obs.trials === "number" && Number.isFinite(obs.trials) && obs.trials > 0) {
        empiricalTrialsRaw += obs.trials;
      }
    }
    const empiricalTrials = round2(empiricalTrialsRaw);

    for (const p of providers) {
      summaryProviders.add(p);
    }

    entries.push({
      modelId: rawModelId,
      family: spec.family,
      providers,
      contextWindow: spec.contextWindow,
      capabilities: [...spec.capabilities],
      paygBlendedCostPer1M: spec.paygBlendedCostPer1M,
      available,
      availableAccountCount,
      totalAccountCount,
      bestRemainingPercent,
      empiricalTrials,
      rankScore,
      scores,
      accounts: accountRows,
    });
  }

  entries.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
    const aRem = a.bestRemainingPercent ?? -1;
    const bRem = b.bestRemainingPercent ?? -1;
    if (bRem !== aRem) return bRem - aRem;
    return a.modelId.localeCompare(b.modelId);
  });

  const matrix: ModelCatalogMatrix = {
    schemaVersion: 1,
    capturedAt,
    filter: {
      ...(opts?.taskClass !== undefined ? { taskClass: opts.taskClass } : {}),
      ...(opts?.provider !== undefined ? { provider: opts.provider } : {}),
      availableOnly: opts?.availableOnly === true,
    },
    summary: {
      totalModels: entries.length,
      availableModels: entries.filter((e) => e.available).length,
      providers: [...summaryProviders].sort((a, b) => a.localeCompare(b)),
    },
    entries,
  };

  return projectSafeModelCatalogMatrix(matrix, homeDir);
}

/**
 * Looks up a single model entry from the unified catalog matrix.
 * Returns `null` when the model is not present.
 */
export function getModelCatalogEntry(
  accounts: readonly AccountRecord[],
  modelId: string,
  opts?: BuildModelCatalogOptions,
): ModelCatalogEntry | null {
  const safeModelId = assertSafeCatalogModelId(modelId, opts?.homeDir);
  const matrix = buildModelCatalogMatrix(accounts, {
    ...opts,
    availableOnly: false,
  });
  return matrix.entries.find((e) => e.modelId === safeModelId) ?? null;
}

/**
 * Scrubs all free-form text, identifiers, and labels in a `ModelCatalogMatrix`
 * to guarantee zero PII, zero secrets, zero host paths, zero OS usernames, and zero ANSI.
 */
export function projectSafeModelCatalogMatrix(
  matrix: ModelCatalogMatrix,
  homeDir = os.homedir(),
): ModelCatalogMatrix {
  const safeEntries: ModelCatalogEntry[] = (
    Array.isArray(matrix.entries) ? matrix.entries : []
  ).map((entry) => {
    const safeModelId = sanitizeCatalogModelId(entry.modelId, homeDir);
    const safeProviders = (Array.isArray(entry.providers) ? entry.providers : []).filter(
      (p): p is ProviderKind => typeof p === "string" && VALID_PROVIDERS.has(p as ProviderKind),
    );
    const safeFamily: ModelFamily = VALID_FAMILIES.has(entry.family)
      ? entry.family
      : "open_weights";

    const safeScores = {} as Record<TaskClass, number>;
    for (const tc of CANONICAL_TASK_CLASSES) {
      const rawScore = entry.scores?.[tc];
      safeScores[tc] =
        typeof rawScore === "number" && Number.isFinite(rawScore)
          ? round4(Math.max(0, Math.min(1, rawScore)))
          : 0;
    }

    const safeAccounts: ModelCatalogAccountAvailability[] = (
      Array.isArray(entry.accounts) ? entry.accounts : []
    ).map((acc) => {
      const safeAccountId = sanitizeSafeAccountId(acc.accountId, homeDir);
      const safeLabel = scrubProfileText(acc.accountLabel, homeDir) || safeAccountId;
      const safePoolId = normalizePoolId(acc.poolId);
      const safeReason =
        typeof acc.reason === "string" && acc.reason.trim()
          ? scrubProfileText(acc.reason, homeDir) || undefined
          : undefined;
      const safePace =
        acc.paceStatus && VALID_PACE_STATUSES.has(acc.paceStatus) ? acc.paceStatus : "unknown";
      return {
        accountId: safeAccountId,
        accountLabel: safeLabel,
        provider: VALID_PROVIDERS.has(acc.provider) ? acc.provider : "custom",
        billingKind: VALID_BILLING_KINDS.has(acc.billingKind) ? acc.billingKind : "api_payg",
        ...(safePoolId !== undefined ? { poolId: safePoolId } : {}),
        available: acc.available === true,
        ...(safeReason !== undefined ? { reason: safeReason } : {}),
        remainingPercent:
          typeof acc.remainingPercent === "number" && Number.isFinite(acc.remainingPercent)
            ? Math.max(0, Math.min(100, Math.round(acc.remainingPercent)))
            : null,
        hoursUntilReset:
          typeof acc.hoursUntilReset === "number" && Number.isFinite(acc.hoursUntilReset)
            ? round2(Math.max(0, acc.hoursUntilReset))
            : null,
        paceStatus: safePace,
      };
    });

    const safeCapabilities = Array.isArray(entry.capabilities)
      ? [
          ...new Set(
            entry.capabilities.filter(
              (c): c is ModelSpec["capabilities"][number] =>
                typeof c === "string" &&
                VALID_CAPABILITIES.has(c as ModelSpec["capabilities"][number]),
            ),
          ),
        ]
      : [];

    return {
      modelId: safeModelId,
      family: safeFamily,
      providers: [...new Set(safeProviders)],
      contextWindow:
        typeof entry.contextWindow === "number" &&
        Number.isFinite(entry.contextWindow) &&
        entry.contextWindow > 0
          ? Math.floor(entry.contextWindow)
          : 0,
      capabilities: safeCapabilities,
      paygBlendedCostPer1M:
        typeof entry.paygBlendedCostPer1M === "number" &&
        Number.isFinite(entry.paygBlendedCostPer1M) &&
        entry.paygBlendedCostPer1M >= 0
          ? round2(entry.paygBlendedCostPer1M)
          : 0,
      available: entry.available === true,
      availableAccountCount:
        typeof entry.availableAccountCount === "number" &&
        Number.isFinite(entry.availableAccountCount) &&
        entry.availableAccountCount >= 0
          ? Math.floor(entry.availableAccountCount)
          : 0,
      totalAccountCount:
        typeof entry.totalAccountCount === "number" &&
        Number.isFinite(entry.totalAccountCount) &&
        entry.totalAccountCount >= 0
          ? Math.floor(entry.totalAccountCount)
          : 0,
      bestRemainingPercent:
        typeof entry.bestRemainingPercent === "number" &&
        Number.isFinite(entry.bestRemainingPercent)
          ? Math.max(0, Math.min(100, Math.round(entry.bestRemainingPercent)))
          : null,
      empiricalTrials:
        typeof entry.empiricalTrials === "number" &&
        Number.isFinite(entry.empiricalTrials) &&
        entry.empiricalTrials >= 0
          ? round2(entry.empiricalTrials)
          : 0,
      rankScore:
        typeof entry.rankScore === "number" && Number.isFinite(entry.rankScore)
          ? round4(Math.max(0, Math.min(1, entry.rankScore)))
          : 0,
      scores: safeScores,
      accounts: safeAccounts,
    };
  });

  const summaryProviders = [...new Set(safeEntries.flatMap((e) => e.providers))].sort((a, b) =>
    a.localeCompare(b),
  );

  const safeTaskClass =
    matrix.filter?.taskClass && VALID_TASK_CLASSES.has(matrix.filter.taskClass)
      ? matrix.filter.taskClass
      : undefined;
  const safeProvider =
    matrix.filter?.provider && VALID_PROVIDERS.has(matrix.filter.provider)
      ? matrix.filter.provider
      : undefined;

  const parsedTs =
    typeof matrix.capturedAt === "string" && Number.isFinite(Date.parse(matrix.capturedAt))
      ? new Date(Date.parse(matrix.capturedAt)).toISOString()
      : new Date().toISOString();

  return {
    schemaVersion: 1,
    capturedAt: parsedTs,
    filter: {
      ...(safeTaskClass !== undefined ? { taskClass: safeTaskClass } : {}),
      ...(safeProvider !== undefined ? { provider: safeProvider } : {}),
      availableOnly: matrix.filter?.availableOnly === true,
    },
    summary: {
      totalModels: safeEntries.length,
      availableModels: safeEntries.filter((e) => e.available).length,
      providers: summaryProviders,
    },
    entries: safeEntries,
  };
}

/**
 * Scrubs free-form fields on a `RoutingProfile` for safe HTTP/CLI output.
 */
export function projectSafeRoutingProfile(
  profile: RoutingProfile,
  homeDir = os.homedir(),
): RoutingProfile {
  const rawId = typeof profile.id === "string" ? profile.id.trim() : "";
  const safeId = isSafeProfileIdValue(rawId, homeDir) ? rawId : "redacted-profile";
  const safeDescription =
    typeof profile.description === "string" && profile.description.trim()
      ? scrubProfileText(profile.description, homeDir) || undefined
      : undefined;
  const safePreferred = Array.isArray(profile.preferredProviders)
    ? profile.preferredProviders.filter(
        (p): p is ProviderKind => typeof p === "string" && VALID_PROVIDERS.has(p as ProviderKind),
      )
    : undefined;
  const safeExcludedProviders = Array.isArray(profile.excludedProviders)
    ? profile.excludedProviders.filter(
        (p): p is ProviderKind => typeof p === "string" && VALID_PROVIDERS.has(p as ProviderKind),
      )
    : undefined;
  const safeExcludedFamilies = Array.isArray(profile.excludedFamilies)
    ? profile.excludedFamilies.filter(
        (f): f is ModelFamily => typeof f === "string" && VALID_FAMILIES.has(f as ModelFamily),
      )
    : undefined;

  return {
    schemaVersion: 1,
    id: safeId,
    source: profile.source === "builtin" ? "builtin" : "user",
    ...(safeDescription !== undefined ? { description: safeDescription } : {}),
    preset: VALID_PRESETS.has(profile.preset) ? profile.preset : "balanced",
    ...(profile.taskClass !== undefined && VALID_TASK_CLASSES.has(profile.taskClass)
      ? { taskClass: profile.taskClass }
      : {}),
    ...(profile.weight !== undefined && VALID_WEIGHTS.has(profile.weight)
      ? { weight: profile.weight }
      : {}),
    ...(profile.trustTier !== undefined && VALID_TRUST_TIERS.has(profile.trustTier)
      ? { trustTier: profile.trustTier }
      : {}),
    ...(typeof profile.requireZeroDataRetention === "boolean"
      ? { requireZeroDataRetention: profile.requireZeroDataRetention }
      : {}),
    ...(safePreferred && safePreferred.length > 0 ? { preferredProviders: safePreferred } : {}),
    ...(safeExcludedProviders && safeExcludedProviders.length > 0
      ? { excludedProviders: safeExcludedProviders }
      : {}),
    ...(safeExcludedFamilies && safeExcludedFamilies.length > 0
      ? { excludedFamilies: safeExcludedFamilies }
      : {}),
    ...(profile.trafficClass !== undefined && VALID_TRAFFIC_CLASSES.has(profile.trafficClass)
      ? { trafficClass: profile.trafficClass }
      : {}),
    ...(typeof profile.createdAt === "string" && Number.isFinite(Date.parse(profile.createdAt))
      ? { createdAt: new Date(Date.parse(profile.createdAt)).toISOString() }
      : {}),
    ...(typeof profile.updatedAt === "string" && Number.isFinite(Date.parse(profile.updatedAt))
      ? { updatedAt: new Date(Date.parse(profile.updatedAt)).toISOString() }
      : {}),
  };
}

function formatContextShort(ctx: number): string {
  if (!Number.isFinite(ctx) || ctx <= 0) return "-";
  if (ctx >= 1_000_000) return `${(ctx / 1_000_000).toFixed(ctx % 1_000_000 === 0 ? 0 : 1)}M`;
  if (ctx >= 1_000) return `${Math.round(ctx / 1_000)}k`;
  return String(ctx);
}

export function formatModelCatalogTable(
  matrix: ModelCatalogMatrix,
  homeDir = os.homedir(),
): string {
  const safe = projectSafeModelCatalogMatrix(matrix, homeDir);
  const filterParts: string[] = [];
  if (safe.filter.taskClass) filterParts.push(`class=${safe.filter.taskClass}`);
  if (safe.filter.provider) filterParts.push(`provider=${safe.filter.provider}`);
  if (safe.filter.availableOnly) filterParts.push("availableOnly=true");
  const filterSuffix = filterParts.length > 0 ? ` [${filterParts.join(", ")}]` : "";

  const lines: string[] = [
    `HEADRACE MODEL CATALOG (${safe.summary.availableModels}/${safe.summary.totalModels} available)${filterSuffix}`,
    "-".repeat(108),
  ];

  if (safe.entries.length === 0) {
    lines.push("No models matched the current catalog filter.");
    return lines.join("\n");
  }

  lines.push(
    `${"MODEL".padEnd(28)} ${"FAMILY".padEnd(13)} ${"PROVIDERS".padEnd(16)} ${"AVAIL".padEnd(8)} ${"SCORE".padEnd(7)} ${"QUOTA".padEnd(7)} ${"CTX".padEnd(6)} ${"COST/1M".padEnd(9)} TRIALS`,
  );

  for (const e of safe.entries) {
    const availStr = `${e.availableAccountCount}/${e.totalAccountCount}`;
    const quotaStr = e.bestRemainingPercent !== null ? `${e.bestRemainingPercent}%` : "-";
    const costStr = e.paygBlendedCostPer1M === 0 ? "$0" : `$${e.paygBlendedCostPer1M.toFixed(2)}`;
    const provStr = e.providers.join(",");
    lines.push(
      `${e.modelId.slice(0, 27).padEnd(28)} ${e.family.padEnd(13)} ${provStr.slice(0, 15).padEnd(16)} ${availStr.padEnd(8)} ${e.rankScore.toFixed(2).padEnd(7)} ${quotaStr.padEnd(7)} ${formatContextShort(e.contextWindow).padEnd(6)} ${costStr.padEnd(9)} ${String(e.empiricalTrials)}`,
    );
  }

  return lines.join("\n");
}

export function formatModelCatalogDetail(entry: ModelCatalogEntry, homeDir = os.homedir()): string {
  const safeMatrix = projectSafeModelCatalogMatrix(
    {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      filter: { availableOnly: false },
      summary: {
        totalModels: 1,
        availableModels: entry.available ? 1 : 0,
        providers: entry.providers,
      },
      entries: [entry],
    },
    homeDir,
  );
  const safe = safeMatrix.entries[0] ?? entry;

  const lines: string[] = [
    `MODEL CATALOG ENTRY: ${safe.modelId}`,
    "=".repeat(84),
    `  Family:           ${safe.family}`,
    `  Providers:        ${safe.providers.join(", ") || "-"}`,
    `  Context Window:   ${safe.contextWindow.toLocaleString("en-US")} tokens (${formatContextShort(safe.contextWindow)})`,
    `  PAYG Cost / 1M:   $${safe.paygBlendedCostPer1M.toFixed(2)}`,
    `  Availability:     ${safe.available ? "AVAILABLE" : "UNAVAILABLE"} (${safe.availableAccountCount}/${safe.totalAccountCount} accounts)`,
    `  Best Quota Left:  ${safe.bestRemainingPercent !== null ? `${safe.bestRemainingPercent}%` : "n/a"}`,
    `  Rank Score:       ${safe.rankScore.toFixed(4)} (${safe.empiricalTrials} empirical trials)`,
    `  Capabilities:     ${safe.capabilities.join(", ") || "none"}`,
    "",
    "Task Class Eval Scores (11 Canonical Classes):",
  ];

  for (const tc of CANONICAL_TASK_CLASSES) {
    lines.push(`  ${tc.padEnd(28)} ${safe.scores[tc].toFixed(4)}`);
  }

  lines.push("");
  if (safe.accounts.length === 0) {
    lines.push("Connected Accounts: (none configured for this model)");
  } else {
    lines.push(`Connected Accounts (${safe.accounts.length}):`);
    for (const acc of safe.accounts) {
      const status = acc.available ? "READY" : `UNAVAILABLE(${acc.reason ?? "blocked"})`;
      const poolPart = acc.poolId ? ` pool=${acc.poolId}` : "";
      const remPart = acc.remainingPercent !== null ? ` quota=${acc.remainingPercent}%` : "";
      const resetPart = acc.hoursUntilReset !== null ? ` reset=${acc.hoursUntilReset}h` : "";
      const pacePart = acc.paceStatus ? ` pace=${acc.paceStatus}` : "";
      lines.push(
        `  - ${acc.accountId} (${acc.accountLabel}) [${acc.provider}/${acc.billingKind}${poolPart}] ${status}${remPart}${resetPart}${pacePart}`,
      );
    }
  }

  return lines.join("\n");
}

export function formatProfilesTable(
  profiles: readonly RoutingProfile[],
  homeDir = os.homedir(),
): string {
  const safeProfiles = profiles.map((p) => projectSafeRoutingProfile(p, homeDir));
  if (safeProfiles.length === 0) {
    return "No routing profiles found.";
  }

  const lines: string[] = [
    `HEADRACE ROUTING PROFILES (${safeProfiles.length} total)`,
    "-".repeat(108),
    `${"ID".padEnd(22)} ${"SOURCE".padEnd(9)} ${"PRESET".padEnd(15)} ${"TRUST".padEnd(11)} ${"ZDR".padEnd(5)} ${"PROVIDERS".padEnd(18)} DESCRIPTION`,
  ];

  for (const p of safeProfiles) {
    const trustStr = p.trustTier ?? "-";
    const zdrStr = p.requireZeroDataRetention ? "yes" : "no";
    const provParts: string[] = [];
    if (p.preferredProviders && p.preferredProviders.length > 0) {
      provParts.push(`+${p.preferredProviders.join(",")}`);
    }
    if (p.excludedProviders && p.excludedProviders.length > 0) {
      provParts.push(`-${p.excludedProviders.join(",")}`);
    }
    const provStr = provParts.join(" ") || "-";
    const desc = p.description ?? "";
    lines.push(
      `${p.id.slice(0, 21).padEnd(22)} ${p.source.padEnd(9)} ${p.preset.padEnd(15)} ${trustStr.padEnd(11)} ${zdrStr.padEnd(5)} ${provStr.slice(0, 17).padEnd(18)} ${desc}`,
    );
  }

  return lines.join("\n");
}

export function formatProfileDetail(profile: RoutingProfile, homeDir = os.homedir()): string {
  const safe = projectSafeRoutingProfile(profile, homeDir);
  const lines: string[] = [
    `ROUTING PROFILE: ${safe.id}`,
    "=".repeat(72),
    `  Source:               ${safe.source}`,
    `  Preset:               ${safe.preset}`,
  ];
  if (safe.description) lines.push(`  Description:          ${safe.description}`);
  if (safe.taskClass) lines.push(`  Task Class:           ${safe.taskClass}`);
  if (safe.weight) lines.push(`  Weight:               ${safe.weight}`);
  if (safe.trustTier) lines.push(`  Trust Tier:           ${safe.trustTier}`);
  if (safe.requireZeroDataRetention !== undefined) {
    lines.push(
      `  Zero Data Retention:  ${safe.requireZeroDataRetention ? "required" : "optional"}`,
    );
  }
  if (safe.preferredProviders && safe.preferredProviders.length > 0) {
    lines.push(`  Preferred Providers:  ${safe.preferredProviders.join(", ")}`);
  }
  if (safe.excludedProviders && safe.excludedProviders.length > 0) {
    lines.push(`  Excluded Providers:   ${safe.excludedProviders.join(", ")}`);
  }
  if (safe.excludedFamilies && safe.excludedFamilies.length > 0) {
    lines.push(`  Excluded Families:    ${safe.excludedFamilies.join(", ")}`);
  }
  if (safe.trafficClass) lines.push(`  Traffic Class:        ${safe.trafficClass}`);
  if (safe.createdAt) lines.push(`  Created At:           ${safe.createdAt}`);
  if (safe.updatedAt) lines.push(`  Updated At:           ${safe.updatedAt}`);
  return lines.join("\n");
}
