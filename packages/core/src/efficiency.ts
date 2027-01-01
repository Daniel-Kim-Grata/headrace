import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lookupModelSpec } from "./benchmarks.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import {
  UNKNOWN_REPO_NAME,
  extractSafeRepoName,
  mergeRepoUsageBreakdowns,
  sanitizeSafeRepoName,
} from "./repoAttribution.js";
import type {
  AuditEntry,
  LocalTelemetrySnapshot,
  LocalUsageBreakdown,
  ModelSpec,
  ProviderKind,
  RepoUsageBreakdown,
  SpilloverLedgerEntry,
  StickyRoutingWindowStats,
} from "./types.js";

export const DEFAULT_EFFICIENCY_HOURS = 24;
export const MAX_EFFICIENCY_HOURS = 720;

const HOUR_MS = 3_600_000;
const MAX_HOTSPOTS = 12;
const MAX_ADVISORIES = 8;
const COLD_CACHE_MIN_PROMPT_TOKENS = 50_000;
const COLD_CACHE_RATIO_THRESHOLD = 0.4;
const WASTE_RATIO_THRESHOLD = 0.5;
const TARGET_CACHE_HIT_RATIO = 0.75;

// Pricing alignment with liveTelemetry.ts:554-575:
// uncached input 0.75x, cache read 0.10x (0.65x gross savings),
// cache creation 1.00x (0.25x write overhead vs uncached input).
const UNCACHED_INPUT_WEIGHT = 0.75;
const CACHE_READ_SAVINGS_WEIGHT = 0.65;
const CACHE_CREATION_OVERHEAD_WEIGHT = 0.25;

const VALID_PROVIDER_KINDS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_HOTSPOT_KINDS: ReadonlySet<SessionSwitchHotspot["kind"]> = new Set([
  "sticky_switch",
  "multi_provider_repo",
  "cold_cache_repo",
]);

const VALID_STICKY_REASONS: ReadonlySet<"failover_or_floor" | "account_removed" | "reassigned"> =
  new Set(["failover_or_floor", "account_removed", "reassigned"]);

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)]+/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)]+/gi;
const TEMP_OR_PRIVATE_PATH_REGEX = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|()[\]{}]+/gi;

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
  /(?<![A-Za-z0-9])(?:hr_|hrgw_|sk-|sk_live_|sk_test_|rk_live_|rk_test_|pk_live_|pk_test_|gh[pousr]_|github_pat_|AIza|AKIA|ASIA|xox[baprs]-|glpat-|ya29\.|xai-|gsk_|hf_|eyJ[A-Za-z0-9_-]{6,}\.|acct_|account_|org_|usr_|user_|sub_|cus_)/i;
const HEX_CHECK_REGEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/i;
const UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;
const SAFE_MODEL_KEY_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,120}$/;
const SAFE_ADVISORY_CODE_REGEX = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_EFFICIENCY_WORDS = new Set([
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
  "other",
  "cache",
  "caches",
  "cached",
  "uncached",
  "prompt",
  "token",
  "tokens",
  "model",
  "models",
  "sticky",
  "session",
  "sessions",
  "switch",
  "switches",
  "switching",
  "repo",
  "repos",
  "rate",
  "savings",
  "saved",
  "waste",
  "overhead",
  "window",
  "hours",
  "turns",
  "audit",
  "gateway",
  "live",
  "none",
  "info",
  "warn",
  "admin",
  "root",
  "user",
  "home",
  "unknown",
  "redacted",
  "cold",
  "warm",
  "hit",
  "hits",
  "net",
  "gross",
  "input",
  "output",
  "tool",
  "tools",
  "provider",
  "providers",
  "floor",
  "floors",
  "failover",
  "reserve",
  "efficiency",
  "ledger",
  "payg",
  "stalled",
  "target",
  "avoid",
  "prefer",
  "inspect",
  "keep",
  "low",
  "high",
  "last",
  "over",
]);

export class EfficiencyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EfficiencyValidationError";
  }
}

export interface EfficiencyBreakdownRow {
  key: string;
  provider?: ProviderKind;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalPromptInputTokens: number;
  cacheHitRatio: number | null;
  cacheHitPct: number | null;
  grossCacheSavingsUsd: number;
  cacheCreationOverheadUsd: number;
  netCacheSavingsUsd: number;
  uncachedInputCostUsd: number;
  estimatedUncachedWasteUsd: number;
}

export interface SessionSwitchHotspot {
  label: string;
  kind: "sticky_switch" | "multi_provider_repo" | "cold_cache_repo";
  switches: number;
  turns: number;
  cacheHitPct: number | null;
  providers: ProviderKind[];
  detail: string;
}

export interface EfficiencyAdvisory {
  code: string;
  severity: "info" | "warn";
  message: string;
}

export interface EfficiencyReport {
  schemaVersion: 1;
  capturedAt: string;
  hours: number;
  totals: {
    turns: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    totalPromptInputTokens: number;
    cacheHitRatio: number | null;
    cacheHitPct: number | null;
    grossCacheSavingsUsd: number;
    cacheCreationOverheadUsd: number;
    netCacheSavingsUsd: number;
    uncachedInputCostUsd: number;
    estimatedUncachedWasteUsd: number;
    ledgerRoutedTokens: number;
    ledgerAvoidedPaygUsd: number;
  };
  byTool: EfficiencyBreakdownRow[];
  byModel: EfficiencyBreakdownRow[];
  stickyRouting: {
    trackedSessions: number;
    evaluatedRequests: number;
    stickyHits: number;
    stickySwitches: number;
    newSessions: number;
    hitRate: number | null;
    hitRatePct: number | null;
    source: "gateway_live" | "audit_tail" | "none";
  };
  hotspots: SessionSwitchHotspot[];
  advisories: EfficiencyAdvisory[];
}

export interface ComputeEfficiencyReportInput {
  hours?: number;
  telemetry?: LocalTelemetrySnapshot;
  ledgerEntries?: Iterable<SpilloverLedgerEntry>;
  auditEntries?: readonly AuditEntry[];
  stickySnapshot?: StickyRoutingWindowStats;
  customModels?: Record<string, ModelSpec>;
  nowMs?: number;
  homeDir?: string;
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function nonNegFloat(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function finiteFloat(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return value;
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
    .filter((u) => u.length >= 3 && !RESERVED_EFFICIENCY_WORDS.has(u.toLowerCase()))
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
 * Strips 7-bit CSI/OSC/DCS/SOS/PM/APC/2-byte ESC sequences, 8-bit C1 sequences
 * (`0x80..0x9f`, `\u009b`, `\u009d`, `\u0090`, `\u0098`, `\u009e`, `\u009f`, `\u009c`),
 * and all remaining ASCII control characters in O(n) time.
 */
function stripEfficiencyAnsiAndControlChars(raw: string): string {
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

export function scrubEfficiencyText(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripEfficiencyAnsiAndControlChars(raw);

  // Redact file:// URIs and Windows user paths before generic home/tmp replacements.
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
      new RegExp(`${prefix}${escapeRegex(h)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "gi"),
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
      new RegExp(`${prefix}${escapeRegex(t)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "gi"),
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

function sanitizeModelKey(raw: unknown, homeDir: string): string {
  if (typeof raw !== "string") return "unknown-model";
  const cleaned = stripEfficiencyAnsiAndControlChars(raw).trim();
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
  if (!SAFE_MODEL_KEY_REGEX.test(cleaned)) {
    const scrubbed = scrubEfficiencyText(cleaned, homeDir);
    return scrubbed && SAFE_MODEL_KEY_REGEX.test(scrubbed) ? scrubbed : "unknown-model";
  }
  return cleaned;
}

function sanitizeRepoHotspotLabel(raw: unknown, homeDir: string): string {
  if (typeof raw !== "string" || !raw.trim()) return UNKNOWN_REPO_NAME;
  const cleaned = stripEfficiencyAnsiAndControlChars(raw).trim();
  const base =
    cleaned.includes("/") || cleaned.includes("\\") || /^file:/i.test(cleaned)
      ? extractSafeRepoName(cleaned, homeDir)
      : sanitizeSafeRepoName(cleaned);
  if (
    base === UNKNOWN_REPO_NAME ||
    SECRET_CHECK_REGEX.test(base) ||
    HEX_CHECK_REGEX.test(base) ||
    UUID_CHECK_REGEX.test(base) ||
    containsHostOsUsername(base, homeDir)
  ) {
    return UNKNOWN_REPO_NAME;
  }
  return base;
}

function sanitizeStickyHotspotKey(
  raw: unknown,
  homeDir: string,
): { label: string; provider?: ProviderKind } {
  if (typeof raw !== "string") return { label: "unknown:unknown-model" };
  const cleaned = stripEfficiencyAnsiAndControlChars(raw).trim();
  const colonIdx = cleaned.indexOf(":");
  if (colonIdx > 0) {
    const maybeProv = cleaned.slice(0, colonIdx).toLowerCase() as ProviderKind;
    const rawModel = cleaned.slice(colonIdx + 1);
    const safeModel = sanitizeModelKey(rawModel, homeDir);
    if (VALID_PROVIDER_KINDS.has(maybeProv)) {
      return { label: `${maybeProv}:${safeModel}`, provider: maybeProv };
    }
    return { label: `other:${safeModel}` };
  }
  return { label: sanitizeModelKey(cleaned, homeDir) };
}

function sanitizeProvider(raw: unknown): ProviderKind | undefined {
  if (typeof raw !== "string") return undefined;
  return VALID_PROVIDER_KINDS.has(raw as ProviderKind) ? (raw as ProviderKind) : undefined;
}

function providerToToolKey(provider: ProviderKind | undefined): string {
  switch (provider) {
    case "anthropic":
      return "claude";
    case "openai":
      return "codex";
    case "antigravity":
      return "antigravity";
    case "google":
      return "gemini";
    case "local":
      return "local";
    default:
      return "other";
  }
}

function toolKeyToCanonicalProvider(toolKey: string): ProviderKind | undefined {
  switch (toolKey) {
    case "claude":
      return "anthropic";
    case "codex":
      return "openai";
    case "antigravity":
      return "antigravity";
    case "gemini":
      return "google";
    case "local":
      return "local";
    default:
      return undefined;
  }
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function formatSignedUsd(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return safe < 0 ? `-$${Math.abs(safe).toFixed(2)}` : `$${safe.toFixed(2)}`;
}

/**
 * Strictly validates the `hours` efficiency window parameter (`1..720`, integer only).
 * Returns `DEFAULT_EFFICIENCY_HOURS` (24) when `raw === undefined`.
 */
export function parseEfficiencyHours(raw: unknown): number {
  if (raw === undefined) return DEFAULT_EFFICIENCY_HOURS;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 1 || raw > MAX_EFFICIENCY_HOURS) {
      throw new EfficiencyValidationError(
        `Invalid efficiency window 'hours': expected an integer between 1 and ${MAX_EFFICIENCY_HOURS}.`,
      );
    }
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new EfficiencyValidationError(
        `Invalid efficiency window 'hours': expected an integer between 1 and ${MAX_EFFICIENCY_HOURS}.`,
      );
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_EFFICIENCY_HOURS) {
      throw new EfficiencyValidationError(
        `Invalid efficiency window 'hours': expected an integer between 1 and ${MAX_EFFICIENCY_HOURS}.`,
      );
    }
    return parsed;
  }
  throw new EfficiencyValidationError(
    `Invalid efficiency window 'hours': expected an integer between 1 and ${MAX_EFFICIENCY_HOURS}.`,
  );
}

interface ModelAccumulator {
  modelKey: string;
  provider?: ProviderKind;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

interface ToolAccumulator {
  key: string;
  provider?: ProviderKind;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalPromptInputTokens: number;
  grossCacheSavingsUsd: number;
  cacheCreationOverheadUsd: number;
  uncachedInputCostUsd: number;
  estimatedUncachedWasteUsd: number;
}

function buildModelBreakdownRow(
  acc: ModelAccumulator,
  customModels?: Record<string, ModelSpec>,
): EfficiencyBreakdownRow {
  const spec = lookupModelSpec(acc.modelKey, customModels);
  const blended =
    Number.isFinite(spec.paygBlendedCostPer1M) && spec.paygBlendedCostPer1M > 0
      ? spec.paygBlendedCostPer1M
      : 0;

  const totalPromptInputTokens = acc.inputTokens + acc.cacheReadTokens + acc.cacheCreationTokens;
  const cacheHitRatio =
    totalPromptInputTokens > 0 ? round4(acc.cacheReadTokens / totalPromptInputTokens) : null;
  const cacheHitPct = cacheHitRatio !== null ? round2(cacheHitRatio * 100) : null;

  const grossCacheSavingsUsd = round4(
    (acc.cacheReadTokens / 1_000_000) * CACHE_READ_SAVINGS_WEIGHT * blended,
  );
  const cacheCreationOverheadUsd = round4(
    (acc.cacheCreationTokens / 1_000_000) * CACHE_CREATION_OVERHEAD_WEIGHT * blended,
  );
  const netCacheSavingsUsd = round4(grossCacheSavingsUsd - cacheCreationOverheadUsd);
  const uncachedInputCostUsd = round4(
    (acc.inputTokens / 1_000_000) * UNCACHED_INPUT_WEIGHT * blended,
  );

  let estimatedUncachedWasteUsd = 0;
  if (
    cacheHitRatio !== null &&
    cacheHitRatio < WASTE_RATIO_THRESHOLD &&
    acc.inputTokens > 0 &&
    blended > 0
  ) {
    const gapTokens = Math.max(
      0,
      TARGET_CACHE_HIT_RATIO * totalPromptInputTokens - acc.cacheReadTokens,
    );
    const potentialSavingsUsd = round4(
      (gapTokens / 1_000_000) * CACHE_READ_SAVINGS_WEIGHT * blended,
    );
    estimatedUncachedWasteUsd = Math.min(uncachedInputCostUsd, potentialSavingsUsd);
  }

  return {
    key: acc.modelKey,
    ...(acc.provider ? { provider: acc.provider } : {}),
    turns: acc.turns,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheCreationTokens: acc.cacheCreationTokens,
    totalPromptInputTokens,
    cacheHitRatio,
    cacheHitPct,
    grossCacheSavingsUsd,
    cacheCreationOverheadUsd,
    netCacheSavingsUsd,
    uncachedInputCostUsd,
    estimatedUncachedWasteUsd,
  };
}

function finalizeToolRow(acc: ToolAccumulator): EfficiencyBreakdownRow {
  const cacheHitRatio =
    acc.totalPromptInputTokens > 0
      ? round4(acc.cacheReadTokens / acc.totalPromptInputTokens)
      : null;
  const cacheHitPct = cacheHitRatio !== null ? round2(cacheHitRatio * 100) : null;
  const grossCacheSavingsUsd = round4(acc.grossCacheSavingsUsd);
  const cacheCreationOverheadUsd = round4(acc.cacheCreationOverheadUsd);
  const netCacheSavingsUsd = round4(grossCacheSavingsUsd - cacheCreationOverheadUsd);
  const uncachedInputCostUsd = round4(acc.uncachedInputCostUsd);
  const estimatedUncachedWasteUsd = round4(acc.estimatedUncachedWasteUsd);

  return {
    key: acc.key,
    ...(acc.provider ? { provider: acc.provider } : {}),
    turns: acc.turns,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheCreationTokens: acc.cacheCreationTokens,
    totalPromptInputTokens: acc.totalPromptInputTokens,
    cacheHitRatio,
    cacheHitPct,
    grossCacheSavingsUsd,
    cacheCreationOverheadUsd,
    netCacheSavingsUsd,
    uncachedInputCostUsd,
    estimatedUncachedWasteUsd,
  };
}

function collectUsageRows(telemetry?: LocalTelemetrySnapshot): LocalUsageBreakdown[] {
  if (!telemetry || typeof telemetry !== "object") return [];
  if (Array.isArray(telemetry.usageByModel) && telemetry.usageByModel.length > 0) {
    return telemetry.usageByModel;
  }
  if (Array.isArray(telemetry.providers) && telemetry.providers.length > 0) {
    const flattened: LocalUsageBreakdown[] = [];
    for (const p of telemetry.providers) {
      if (p && Array.isArray(p.usage)) {
        for (const u of p.usage) {
          if (u) flattened.push(u);
        }
      }
    }
    return flattened;
  }
  return [];
}

function collectRepoRows(
  telemetry?: LocalTelemetrySnapshot,
  homeDir?: string,
): RepoUsageBreakdown[] {
  if (!telemetry || typeof telemetry !== "object") return [];
  if (Array.isArray(telemetry.usageByRepo) && telemetry.usageByRepo.length > 0) {
    return telemetry.usageByRepo;
  }
  if (Array.isArray(telemetry.providers) && telemetry.providers.length > 0) {
    const flattened: RepoUsageBreakdown[] = [];
    for (const p of telemetry.providers) {
      if (p && Array.isArray(p.usageByRepo)) {
        for (const r of p.usageByRepo) {
          if (r) flattened.push(r);
        }
      }
    }
    return flattened.length > 0 ? mergeRepoUsageBreakdowns(flattened, { homeDir }) : [];
  }
  return [];
}

interface RankedHotspot extends SessionSwitchHotspot {
  sortWaste: number;
}

/**
 * Computes prompt-cache stickiness, net cache savings vs creation overhead,
 * uncached waste vs 75% hit target, sticky routing hit rate, zero-PII hotspots,
 * and actionable advisories.
 */
export function computeEfficiencyReport(input: ComputeEfficiencyReportInput): EfficiencyReport {
  const hours = parseEfficiencyHours(input.hours);
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const windowStartMs = nowMs - hours * HOUR_MS;
  const homeDir = input.homeDir ?? os.homedir();

  // 1. Aggregate local usage by (provider, model)
  const modelMap = new Map<string, ModelAccumulator>();
  for (const row of collectUsageRows(input.telemetry)) {
    if (!row || typeof row !== "object") continue;
    const provider = sanitizeProvider(row.provider);
    const modelKey = sanitizeModelKey(row.model, homeDir);
    const turns = nonNegInt(row.turns);
    const inputTokens = nonNegInt(row.inputTokens);
    const outputTokens = nonNegInt(row.outputTokens);
    const cacheReadTokens = nonNegInt(row.cacheReadTokens);
    const cacheCreationTokens = nonNegInt(row.cacheCreationTokens);
    if (
      turns === 0 &&
      inputTokens === 0 &&
      outputTokens === 0 &&
      cacheReadTokens === 0 &&
      cacheCreationTokens === 0
    ) {
      continue;
    }
    const bucketKey = `${provider ?? "other"}::${modelKey}`;
    let acc = modelMap.get(bucketKey);
    if (!acc) {
      acc = {
        modelKey,
        provider,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      };
      modelMap.set(bucketKey, acc);
    }
    acc.turns += turns;
    acc.inputTokens += inputTokens;
    acc.outputTokens += outputTokens;
    acc.cacheReadTokens += cacheReadTokens;
    acc.cacheCreationTokens += cacheCreationTokens;
  }

  const byModel = [...modelMap.values()]
    .map((acc) => buildModelBreakdownRow(acc, input.customModels))
    .sort(
      (a, b) =>
        b.totalPromptInputTokens - a.totalPromptInputTokens ||
        b.turns - a.turns ||
        a.key.localeCompare(b.key) ||
        (a.provider ?? "").localeCompare(b.provider ?? ""),
    );

  // 2. Roll up byModel into byTool and totals
  const toolMap = new Map<string, ToolAccumulator>();
  let totalTurns = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheCreationTokens = 0;
  let totalPromptInputTokens = 0;
  let totalGrossSavings = 0;
  let totalCreationOverhead = 0;
  let totalUncachedInputCost = 0;
  let totalEstimatedWaste = 0;

  for (const row of byModel) {
    const toolKey = providerToToolKey(row.provider);
    let toolAcc = toolMap.get(toolKey);
    if (!toolAcc) {
      toolAcc = {
        key: toolKey,
        provider: toolKeyToCanonicalProvider(toolKey),
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalPromptInputTokens: 0,
        grossCacheSavingsUsd: 0,
        cacheCreationOverheadUsd: 0,
        uncachedInputCostUsd: 0,
        estimatedUncachedWasteUsd: 0,
      };
      toolMap.set(toolKey, toolAcc);
    }
    toolAcc.turns += row.turns;
    toolAcc.inputTokens += row.inputTokens;
    toolAcc.outputTokens += row.outputTokens;
    toolAcc.cacheReadTokens += row.cacheReadTokens;
    toolAcc.cacheCreationTokens += row.cacheCreationTokens;
    toolAcc.totalPromptInputTokens += row.totalPromptInputTokens;
    toolAcc.grossCacheSavingsUsd += row.grossCacheSavingsUsd;
    toolAcc.cacheCreationOverheadUsd += row.cacheCreationOverheadUsd;
    toolAcc.uncachedInputCostUsd += row.uncachedInputCostUsd;
    toolAcc.estimatedUncachedWasteUsd += row.estimatedUncachedWasteUsd;

    totalTurns += row.turns;
    totalInputTokens += row.inputTokens;
    totalOutputTokens += row.outputTokens;
    totalCacheReadTokens += row.cacheReadTokens;
    totalCacheCreationTokens += row.cacheCreationTokens;
    totalPromptInputTokens += row.totalPromptInputTokens;
    totalGrossSavings += row.grossCacheSavingsUsd;
    totalCreationOverhead += row.cacheCreationOverheadUsd;
    totalUncachedInputCost += row.uncachedInputCostUsd;
    totalEstimatedWaste += row.estimatedUncachedWasteUsd;
  }

  const byTool = [...toolMap.values()]
    .map(finalizeToolRow)
    .sort(
      (a, b) =>
        b.totalPromptInputTokens - a.totalPromptInputTokens ||
        b.turns - a.turns ||
        a.key.localeCompare(b.key),
    );

  // 3. Stream ledgerEntries inside [nowMs - hours * 3_600_000, nowMs]
  let ledgerRoutedTokens = 0;
  let ledgerAvoidedPaygUsd = 0;
  if (input.ledgerEntries) {
    for (const entry of input.ledgerEntries) {
      if (!entry || typeof entry !== "object") continue;
      const tsMs = parseTimestampMs(entry.timestamp);
      if (tsMs === null || tsMs < windowStartMs || tsMs > nowMs) continue;
      ledgerRoutedTokens += nonNegInt(entry.totalTokens);
      ledgerAvoidedPaygUsd += nonNegFloat(entry.estimatedAvoidedPaygUsd);
    }
  }
  ledgerAvoidedPaygUsd = round4(ledgerAvoidedPaygUsd);

  const totalCacheHitRatio =
    totalPromptInputTokens > 0 ? round4(totalCacheReadTokens / totalPromptInputTokens) : null;
  const totalCacheHitPct = totalCacheHitRatio !== null ? round2(totalCacheHitRatio * 100) : null;
  const grossCacheSavingsUsd = round4(totalGrossSavings);
  const cacheCreationOverheadUsd = round4(totalCreationOverhead);
  const netCacheSavingsUsd = round4(grossCacheSavingsUsd - cacheCreationOverheadUsd);

  // 4. Sticky routing telemetry (live gateway snapshot -> audit tail fallback -> none)
  let stickyRouting: EfficiencyReport["stickyRouting"];
  const auditSwitchHotspots = new Map<
    string,
    { label: string; provider?: ProviderKind; switches: number; hits: number }
  >();

  if (input.stickySnapshot && nonNegInt(input.stickySnapshot.evaluatedRequests) > 0) {
    const trackedSessions = nonNegInt(input.stickySnapshot.trackedSessions);
    const evaluatedRequests = nonNegInt(input.stickySnapshot.evaluatedRequests);
    const stickyHits = nonNegInt(input.stickySnapshot.stickyHits);
    const stickySwitches = nonNegInt(input.stickySnapshot.stickySwitches);
    const newSessions = nonNegInt(input.stickySnapshot.newSessions);
    const denom = stickyHits + stickySwitches;
    const hitRate = denom > 0 ? round4(stickyHits / denom) : null;
    const hitRatePct = hitRate !== null ? round2(hitRate * 100) : null;
    stickyRouting = {
      trackedSessions,
      evaluatedRequests,
      stickyHits,
      stickySwitches,
      newSessions,
      hitRate,
      hitRatePct,
      source: "gateway_live",
    };
  } else {
    let evaluatedRequests = 0;
    let stickyHits = 0;
    let stickySwitches = 0;
    let newSessions = 0;

    if (Array.isArray(input.auditEntries)) {
      for (const entry of input.auditEntries) {
        if (!entry || typeof entry !== "object" || entry.kind !== "route") continue;
        const tsMs = parseTimestampMs(entry.timestamp);
        if (tsMs === null || tsMs < windowStartMs || tsMs > nowMs) continue;
        const payload =
          entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload)
            ? entry.payload
            : null;
        if (!payload) continue;
        const hasHit = typeof payload.stickyHit === "boolean";
        const hasSwitch = typeof payload.stickySwitched === "boolean";
        if (!hasHit && !hasSwitch) continue;

        evaluatedRequests += 1;
        const rawModel = typeof payload.modelId === "string" ? payload.modelId : "unknown-model";
        const safeModel = sanitizeModelKey(rawModel, homeDir);
        const inferredProvider = lookupModelSpec(safeModel, input.customModels).provider;
        const hotspotKey = `${inferredProvider}:${safeModel}`;

        if (payload.stickyHit === true) {
          stickyHits += 1;
          const prev = auditSwitchHotspots.get(hotspotKey);
          if (prev) prev.hits += 1;
        } else if (payload.stickySwitched === true) {
          stickySwitches += 1;
          const prev = auditSwitchHotspots.get(hotspotKey);
          if (prev) {
            prev.switches += 1;
          } else {
            auditSwitchHotspots.set(hotspotKey, {
              label: hotspotKey,
              provider: inferredProvider,
              switches: 1,
              hits: 0,
            });
          }
        } else {
          newSessions += 1;
        }
      }
    }

    if (evaluatedRequests > 0) {
      const denom = stickyHits + stickySwitches;
      const hitRate = denom > 0 ? round4(stickyHits / denom) : null;
      const hitRatePct = hitRate !== null ? round2(hitRate * 100) : null;
      stickyRouting = {
        trackedSessions: nonNegInt(input.stickySnapshot?.trackedSessions),
        evaluatedRequests,
        stickyHits,
        stickySwitches,
        newSessions,
        hitRate,
        hitRatePct,
        source: "audit_tail",
      };
    } else {
      stickyRouting = {
        trackedSessions: nonNegInt(input.stickySnapshot?.trackedSessions),
        evaluatedRequests: 0,
        stickyHits: 0,
        stickySwitches: 0,
        newSessions: 0,
        hitRate: null,
        hitRatePct: null,
        source: "none",
      };
    }
  }

  // 5. Build hotspots (sticky_switch, multi_provider_repo, cold_cache_repo)
  const modelCachePctByKey = new Map<string, number | null>();
  const modelWasteByKey = new Map<string, number>();
  for (const row of byModel) {
    const k = `${row.provider ?? "other"}:${row.key}`;
    modelCachePctByKey.set(k, row.cacheHitPct);
    modelWasteByKey.set(k, row.estimatedUncachedWasteUsd);
    if (!modelCachePctByKey.has(row.key)) {
      modelCachePctByKey.set(row.key, row.cacheHitPct);
      modelWasteByKey.set(row.key, row.estimatedUncachedWasteUsd);
    }
  }

  const rankedHotspots: RankedHotspot[] = [];

  if (
    stickyRouting.source === "gateway_live" &&
    Array.isArray(input.stickySnapshot?.switchHotspots)
  ) {
    for (const h of input.stickySnapshot.switchHotspots) {
      if (!h || typeof h !== "object") continue;
      const switches = nonNegInt(h.switches);
      if (switches <= 0) continue;
      const hits = nonNegInt(h.hits);
      const safe = sanitizeStickyHotspotKey(h.key, homeDir);
      const reason = VALID_STICKY_REASONS.has(h.lastReason) ? h.lastReason : "reassigned";
      rankedHotspots.push({
        label: safe.label,
        kind: "sticky_switch",
        switches,
        turns: switches + hits,
        cacheHitPct: modelCachePctByKey.get(safe.label) ?? null,
        providers: safe.provider ? [safe.provider] : [],
        detail: `${switches} sticky ${switches === 1 ? "switch" : "switches"} (${hits} ${hits === 1 ? "hit" : "hits"}, last: ${reason}) — inspect failover or reserve floors.`,
        sortWaste: modelWasteByKey.get(safe.label) ?? 0,
      });
    }
  } else if (stickyRouting.source === "audit_tail") {
    for (const h of auditSwitchHotspots.values()) {
      if (h.switches <= 0) continue;
      rankedHotspots.push({
        label: h.label,
        kind: "sticky_switch",
        switches: h.switches,
        turns: h.switches + h.hits,
        cacheHitPct: modelCachePctByKey.get(h.label) ?? null,
        providers: h.provider ? [h.provider] : [],
        detail: `${h.switches} sticky ${h.switches === 1 ? "switch" : "switches"} (${h.hits} ${h.hits === 1 ? "hit" : "hits"}) in route audit tail.`,
        sortWaste: modelWasteByKey.get(h.label) ?? 0,
      });
    }
  }

  for (const repoRow of collectRepoRows(input.telemetry, homeDir)) {
    if (!repoRow || typeof repoRow !== "object") continue;
    const safeRepo = sanitizeRepoHotspotLabel(repoRow.repo, homeDir);
    const providers = [
      ...new Set(
        (Array.isArray(repoRow.providers) ? repoRow.providers : [])
          .map(sanitizeProvider)
          .filter((p): p is ProviderKind => p !== undefined),
      ),
    ].sort();
    const turns = nonNegInt(repoRow.turns);
    const inputTokens = nonNegInt(repoRow.inputTokens);
    const cacheReadTokens = nonNegInt(repoRow.cacheReadTokens);
    const cacheCreationTokens = nonNegInt(repoRow.cacheCreationTokens);
    const promptTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
    const repoCacheRatio = promptTokens > 0 ? cacheReadTokens / promptTokens : null;
    const repoCacheHitPct = repoCacheRatio !== null ? round2(repoCacheRatio * 100) : null;
    const stalledSessions = nonNegInt(repoRow.stalledSessions);
    const repoCost = nonNegFloat(repoRow.estimatedCostUsd);

    if (providers.length > 1) {
      rankedHotspots.push({
        label: safeRepo,
        kind: "multi_provider_repo",
        switches: providers.length - 1,
        turns,
        cacheHitPct: repoCacheHitPct,
        providers,
        detail: `Spans ${providers.length} providers (${providers.join(", ")}) across ${turns} ${turns === 1 ? "turn" : "turns"} — cross-provider switching invalidates prompt caches.`,
        sortWaste: repoCost,
      });
    }

    const isColdCache =
      promptTokens >= COLD_CACHE_MIN_PROMPT_TOKENS &&
      repoCacheRatio !== null &&
      repoCacheRatio < COLD_CACHE_RATIO_THRESHOLD;
    if (isColdCache || stalledSessions > 0) {
      let detail: string;
      if (isColdCache && stalledSessions > 0) {
        detail = `Cold prompt cache (${repoCacheHitPct?.toFixed(1) ?? "0.0"}% over ${formatCompactTokens(promptTokens)} prompt tokens) and ${stalledSessions} stalled ${stalledSessions === 1 ? "session" : "sessions"}.`;
      } else if (isColdCache) {
        detail = `Cold prompt cache (${repoCacheHitPct?.toFixed(1) ?? "0.0"}% hit rate over ${formatCompactTokens(promptTokens)} prompt tokens) — keep sessions sticky to one model.`;
      } else {
        detail = `${stalledSessions} stalled ${stalledSessions === 1 ? "session" : "sessions"} in repo — rate-limit stalls force cold-cache handoffs.`;
      }
      rankedHotspots.push({
        label: safeRepo,
        kind: "cold_cache_repo",
        switches: stalledSessions,
        turns,
        cacheHitPct: repoCacheHitPct,
        providers,
        detail,
        sortWaste: isColdCache ? Math.max(repoCost, promptTokens / 1_000_000) : repoCost,
      });
    }
  }

  rankedHotspots.sort(
    (a, b) =>
      b.switches - a.switches ||
      b.sortWaste - a.sortWaste ||
      b.turns - a.turns ||
      a.label.localeCompare(b.label) ||
      a.kind.localeCompare(b.kind),
  );

  const hotspots: SessionSwitchHotspot[] = rankedHotspots
    .slice(0, MAX_HOTSPOTS)
    .map(({ sortWaste: _unused, ...h }) => h);

  // 6. Build actionable advisories
  const advisories: EfficiencyAdvisory[] = [];
  const pushAdvisory = (code: string, severity: "info" | "warn", message: string): void => {
    if (advisories.length >= MAX_ADVISORIES) return;
    if (advisories.some((a) => a.message === message)) return;
    advisories.push({ code, severity, message });
  };

  if (totalCacheHitPct !== null && netCacheSavingsUsd > 0) {
    pushAdvisory(
      "cache_savings_healthy",
      "info",
      `Cache hit rate ${totalCacheHitPct.toFixed(1)}% saved ~${formatSignedUsd(netCacheSavingsUsd)} net over ${hours}h.`,
    );
  } else if (totalCacheHitPct !== null && netCacheSavingsUsd < 0) {
    pushAdvisory(
      "cache_overhead_exceeds_savings",
      "warn",
      `Cache write overhead ($${cacheCreationOverheadUsd.toFixed(2)}) exceeded read savings ($${grossCacheSavingsUsd.toFixed(2)}) over ${hours}h — avoid mid-session resets or switching.`,
    );
  }

  if (
    stickyRouting.stickySwitches > 0 &&
    (stickyRouting.hitRatePct === null || stickyRouting.hitRatePct < 90)
  ) {
    const rateLabel =
      stickyRouting.hitRatePct !== null ? `${stickyRouting.hitRatePct.toFixed(1)}%` : "n/a";
    pushAdvisory(
      "sticky_routing_switches",
      "warn",
      `Sticky session hit rate is ${rateLabel} (${stickyRouting.stickySwitches} ${stickyRouting.stickySwitches === 1 ? "switch" : "switches"}) — inspect failover/reserve floors to keep prompt caches warm.`,
    );
  }

  for (const toolRow of byTool) {
    if (
      toolRow.totalPromptInputTokens >= 1_000 &&
      toolRow.cacheHitPct !== null &&
      toolRow.cacheHitPct < 50
    ) {
      pushAdvisory(
        "low_tool_cache_hit",
        "warn",
        `Low cache hit rate on ${toolRow.key} (${toolRow.cacheHitPct.toFixed(1)}%) — prefer sticky sessions and avoid mid-session model switching.`,
      );
    }
  }

  const roundedWaste = round4(totalEstimatedWaste);
  if (roundedWaste >= 0.05) {
    pushAdvisory(
      "uncached_waste_opportunity",
      "warn",
      `Estimated ~$${roundedWaste.toFixed(2)} uncached input waste vs 75% cache target over ${hours}h.`,
    );
  }

  const topMultiRepo = hotspots.find((h) => h.kind === "multi_provider_repo");
  if (topMultiRepo) {
    pushAdvisory(
      "multi_provider_repo_switching",
      "warn",
      `Repo '${topMultiRepo.label}' spanned ${topMultiRepo.providers.length} providers (${topMultiRepo.providers.join(", ")}) — pin one provider per session to keep caches warm.`,
    );
  }

  if (
    totalPromptInputTokens === 0 &&
    stickyRouting.evaluatedRequests === 0 &&
    ledgerRoutedTokens === 0
  ) {
    pushAdvisory(
      "no_cache_telemetry",
      "info",
      `No prompt-cache or sticky-routing telemetry recorded in the last ${hours}h.`,
    );
  }

  const report: EfficiencyReport = {
    schemaVersion: 1,
    capturedAt: new Date(nowMs).toISOString(),
    hours,
    totals: {
      turns: totalTurns,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cacheReadTokens: totalCacheReadTokens,
      cacheCreationTokens: totalCacheCreationTokens,
      totalPromptInputTokens,
      cacheHitRatio: totalCacheHitRatio,
      cacheHitPct: totalCacheHitPct,
      grossCacheSavingsUsd,
      cacheCreationOverheadUsd,
      netCacheSavingsUsd,
      uncachedInputCostUsd: round4(totalUncachedInputCost),
      estimatedUncachedWasteUsd: roundedWaste,
      ledgerRoutedTokens,
      ledgerAvoidedPaygUsd,
    },
    byTool,
    byModel,
    stickyRouting,
    hotspots,
    advisories,
  };

  return projectSafeEfficiencyReport(report, homeDir);
}

function projectSafeBreakdownRow(
  row: EfficiencyBreakdownRow,
  kind: "tool" | "model",
  homeDir: string,
): EfficiencyBreakdownRow {
  const provider = sanitizeProvider(row.provider);
  const safeKey =
    kind === "tool"
      ? scrubEfficiencyText(String(row.key ?? "other"), homeDir).toLowerCase() || "other"
      : sanitizeModelKey(row.key, homeDir);
  const inputTokens = nonNegInt(row.inputTokens);
  const outputTokens = nonNegInt(row.outputTokens);
  const cacheReadTokens = nonNegInt(row.cacheReadTokens);
  const cacheCreationTokens = nonNegInt(row.cacheCreationTokens);
  const totalPromptInputTokens = Math.max(
    nonNegInt(row.totalPromptInputTokens),
    inputTokens + cacheReadTokens + cacheCreationTokens,
  );
  const cacheHitRatio =
    row.cacheHitRatio === null
      ? null
      : typeof row.cacheHitRatio === "number" && Number.isFinite(row.cacheHitRatio)
        ? Math.max(0, Math.min(1, round4(row.cacheHitRatio)))
        : totalPromptInputTokens > 0
          ? round4(cacheReadTokens / totalPromptInputTokens)
          : null;
  const cacheHitPct = cacheHitRatio !== null ? round2(cacheHitRatio * 100) : null;

  return {
    key: safeKey,
    ...(provider ? { provider } : {}),
    turns: nonNegInt(row.turns),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalPromptInputTokens,
    cacheHitRatio,
    cacheHitPct,
    grossCacheSavingsUsd: round4(nonNegFloat(row.grossCacheSavingsUsd)),
    cacheCreationOverheadUsd: round4(nonNegFloat(row.cacheCreationOverheadUsd)),
    netCacheSavingsUsd: round4(finiteFloat(row.netCacheSavingsUsd)),
    uncachedInputCostUsd: round4(nonNegFloat(row.uncachedInputCostUsd)),
    estimatedUncachedWasteUsd: round4(nonNegFloat(row.estimatedUncachedWasteUsd)),
  };
}

/**
 * Projects an `EfficiencyReport` into a strictly zero-PII, zero-secret, zero-path,
 * zero-ANSI, and OS-username-scrubbed payload safe for HTTP, JSON, and CLI emission.
 */
export function projectSafeEfficiencyReport(
  report: EfficiencyReport,
  homeDir = os.homedir(),
): EfficiencyReport {
  const safeHours =
    typeof report.hours === "number" &&
    Number.isInteger(report.hours) &&
    report.hours >= 1 &&
    report.hours <= MAX_EFFICIENCY_HOURS
      ? report.hours
      : DEFAULT_EFFICIENCY_HOURS;

  const capturedMs = parseTimestampMs(report.capturedAt);
  const capturedAt =
    capturedMs !== null ? new Date(capturedMs).toISOString() : new Date().toISOString();

  const rawTotals = report.totals ?? ({} as EfficiencyReport["totals"]);
  const inputTokens = nonNegInt(rawTotals.inputTokens);
  const outputTokens = nonNegInt(rawTotals.outputTokens);
  const cacheReadTokens = nonNegInt(rawTotals.cacheReadTokens);
  const cacheCreationTokens = nonNegInt(rawTotals.cacheCreationTokens);
  const totalPromptInputTokens = Math.max(
    nonNegInt(rawTotals.totalPromptInputTokens),
    inputTokens + cacheReadTokens + cacheCreationTokens,
  );
  const cacheHitRatio =
    rawTotals.cacheHitRatio === null
      ? null
      : typeof rawTotals.cacheHitRatio === "number" && Number.isFinite(rawTotals.cacheHitRatio)
        ? Math.max(0, Math.min(1, round4(rawTotals.cacheHitRatio)))
        : totalPromptInputTokens > 0
          ? round4(cacheReadTokens / totalPromptInputTokens)
          : null;
  const cacheHitPct = cacheHitRatio !== null ? round2(cacheHitRatio * 100) : null;

  const rawSticky = report.stickyRouting ?? ({} as EfficiencyReport["stickyRouting"]);
  const stickySource: EfficiencyReport["stickyRouting"]["source"] =
    rawSticky.source === "gateway_live" || rawSticky.source === "audit_tail"
      ? rawSticky.source
      : "none";
  const stickyHitRate =
    rawSticky.hitRate === null
      ? null
      : typeof rawSticky.hitRate === "number" && Number.isFinite(rawSticky.hitRate)
        ? Math.max(0, Math.min(1, round4(rawSticky.hitRate)))
        : null;
  const stickyHitRatePct = stickyHitRate !== null ? round2(stickyHitRate * 100) : null;

  const safeByTool = (Array.isArray(report.byTool) ? report.byTool : [])
    .filter((r): r is EfficiencyBreakdownRow => Boolean(r && typeof r === "object"))
    .map((r) => projectSafeBreakdownRow(r, "tool", homeDir));
  const safeByModel = (Array.isArray(report.byModel) ? report.byModel : [])
    .filter((r): r is EfficiencyBreakdownRow => Boolean(r && typeof r === "object"))
    .map((r) => projectSafeBreakdownRow(r, "model", homeDir));

  const safeHotspots: SessionSwitchHotspot[] = (
    Array.isArray(report.hotspots) ? report.hotspots : []
  )
    .filter((h): h is SessionSwitchHotspot => Boolean(h && typeof h === "object"))
    .slice(0, MAX_HOTSPOTS)
    .map((h) => {
      const kind: SessionSwitchHotspot["kind"] = VALID_HOTSPOT_KINDS.has(h.kind)
        ? h.kind
        : "cold_cache_repo";
      const label =
        kind === "sticky_switch"
          ? sanitizeStickyHotspotKey(h.label, homeDir).label
          : sanitizeRepoHotspotLabel(h.label, homeDir);
      const providers = [
        ...new Set(
          (Array.isArray(h.providers) ? h.providers : [])
            .map(sanitizeProvider)
            .filter((p): p is ProviderKind => p !== undefined),
        ),
      ].sort();
      const hitPct =
        h.cacheHitPct === null
          ? null
          : typeof h.cacheHitPct === "number" && Number.isFinite(h.cacheHitPct)
            ? Math.max(0, Math.min(100, round2(h.cacheHitPct)))
            : null;
      return {
        label,
        kind,
        switches: nonNegInt(h.switches),
        turns: nonNegInt(h.turns),
        cacheHitPct: hitPct,
        providers,
        detail: scrubEfficiencyText(String(h.detail ?? ""), homeDir),
      };
    });

  const safeAdvisories: EfficiencyAdvisory[] = (
    Array.isArray(report.advisories) ? report.advisories : []
  )
    .filter((a): a is EfficiencyAdvisory => Boolean(a && typeof a === "object"))
    .slice(0, MAX_ADVISORIES)
    .map((a) => {
      const rawCleanedCode = stripEfficiencyAnsiAndControlChars(
        String(a.code ?? "advisory"),
      ).trim();
      const cleanedCode = rawCleanedCode.toLowerCase();
      const hasSensitiveCode =
        !SAFE_ADVISORY_CODE_REGEX.test(cleanedCode) ||
        SECRET_CHECK_REGEX.test(rawCleanedCode) ||
        SECRET_CHECK_REGEX.test(cleanedCode) ||
        HEX_CHECK_REGEX.test(cleanedCode) ||
        UUID_CHECK_REGEX.test(cleanedCode) ||
        redactPotentialSecrets(rawCleanedCode) !== rawCleanedCode ||
        redactPotentialSecrets(cleanedCode) !== cleanedCode ||
        containsHostOsUsername(rawCleanedCode, homeDir) ||
        containsHostOsUsername(cleanedCode, homeDir);
      const code = hasSensitiveCode ? "advisory" : cleanedCode;
      const severity: "info" | "warn" = a.severity === "warn" ? "warn" : "info";
      return {
        code,
        severity,
        message: scrubEfficiencyText(String(a.message ?? ""), homeDir),
      };
    })
    .filter((a) => a.message.length > 0);

  return {
    schemaVersion: 1,
    capturedAt,
    hours: safeHours,
    totals: {
      turns: nonNegInt(rawTotals.turns),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      totalPromptInputTokens,
      cacheHitRatio,
      cacheHitPct,
      grossCacheSavingsUsd: round4(nonNegFloat(rawTotals.grossCacheSavingsUsd)),
      cacheCreationOverheadUsd: round4(nonNegFloat(rawTotals.cacheCreationOverheadUsd)),
      netCacheSavingsUsd: round4(finiteFloat(rawTotals.netCacheSavingsUsd)),
      uncachedInputCostUsd: round4(nonNegFloat(rawTotals.uncachedInputCostUsd)),
      estimatedUncachedWasteUsd: round4(nonNegFloat(rawTotals.estimatedUncachedWasteUsd)),
      ledgerRoutedTokens: nonNegInt(rawTotals.ledgerRoutedTokens),
      ledgerAvoidedPaygUsd: round4(nonNegFloat(rawTotals.ledgerAvoidedPaygUsd)),
    },
    byTool: safeByTool,
    byModel: safeByModel,
    stickyRouting: {
      trackedSessions: nonNegInt(rawSticky.trackedSessions),
      evaluatedRequests: nonNegInt(rawSticky.evaluatedRequests),
      stickyHits: nonNegInt(rawSticky.stickyHits),
      stickySwitches: nonNegInt(rawSticky.stickySwitches),
      newSessions: nonNegInt(rawSticky.newSessions),
      hitRate: stickyHitRate,
      hitRatePct: stickyHitRatePct,
      source: stickySource,
    },
    hotspots: safeHotspots,
    advisories: safeAdvisories,
  };
}

/**
 * Formats an `EfficiencyReport` as crisp, zero-ANSI, zero-PII CLI text.
 */
export function formatEfficiencyReport(report: EfficiencyReport, homeDir = os.homedir()): string {
  const safe = projectSafeEfficiencyReport(report, homeDir);
  const lines: string[] = [];

  lines.push(`Headrace Prompt-Cache & Token Efficiency (last ${safe.hours}h)`);
  lines.push("=".repeat(64));

  const hitLabel =
    safe.totals.cacheHitPct !== null
      ? `${safe.totals.cacheHitPct.toFixed(1)}% (${formatCompactTokens(safe.totals.cacheReadTokens)} read / ${formatCompactTokens(safe.totals.totalPromptInputTokens)} prompt, ${safe.totals.turns} turns)`
      : "n/a (0 prompt tokens)";
  lines.push(`Cache Hit Rate:    ${hitLabel}`);
  lines.push(
    `Net Cache Savings: ${formatSignedUsd(safe.totals.netCacheSavingsUsd)} (gross $${safe.totals.grossCacheSavingsUsd.toFixed(2)} - write overhead $${safe.totals.cacheCreationOverheadUsd.toFixed(2)})`,
  );
  lines.push(
    `Uncached Input:    $${safe.totals.uncachedInputCostUsd.toFixed(2)} (est. waste vs 75% target: $${safe.totals.estimatedUncachedWasteUsd.toFixed(2)})`,
  );

  const sr = safe.stickyRouting;
  const stickyLabel =
    sr.source === "none"
      ? "n/a (no sticky sessions tracked)"
      : `${sr.hitRatePct !== null ? `${sr.hitRatePct.toFixed(1)}%` : "n/a"} (${sr.stickyHits} hits / ${sr.stickySwitches} switches / ${sr.newSessions} new, ${sr.trackedSessions} tracked; source: ${sr.source})`;
  lines.push(`Sticky Routing:    ${stickyLabel}`);

  if (safe.totals.ledgerRoutedTokens > 0 || safe.totals.ledgerAvoidedPaygUsd > 0) {
    lines.push(
      `Gateway Ledger:    ${formatCompactTokens(safe.totals.ledgerRoutedTokens)} routed tokens · $${safe.totals.ledgerAvoidedPaygUsd.toFixed(2)} avoided PAYG`,
    );
  }

  if (safe.byTool.length > 0) {
    lines.push("");
    lines.push("By Tool:");
    lines.push("  Tool          Turns   Prompt Tok   Cache Hit   Net Savings   Est. Waste");
    for (const row of safe.byTool) {
      const toolCol = row.key.padEnd(12);
      const turnsCol = String(row.turns).padStart(5);
      const promptCol = formatCompactTokens(row.totalPromptInputTokens).padStart(10);
      const hitCol = (row.cacheHitPct !== null ? `${row.cacheHitPct.toFixed(1)}%` : "n/a").padStart(
        9,
      );
      const netCol = formatSignedUsd(row.netCacheSavingsUsd).padStart(11);
      const wasteCol = `$${row.estimatedUncachedWasteUsd.toFixed(2)}`.padStart(10);
      lines.push(`  ${toolCol}  ${turnsCol}   ${promptCol}   ${hitCol}   ${netCol}   ${wasteCol}`);
    }
  }

  if (safe.byModel.length > 0) {
    lines.push("");
    lines.push("By Model:");
    lines.push(
      "  Model                        Turns   Prompt Tok   Cache Hit   Net Savings   Overhead",
    );
    for (const row of safe.byModel.slice(0, 12)) {
      const modelLabel = row.key.length > 27 ? `${row.key.slice(0, 24)}...` : row.key.padEnd(27);
      const turnsCol = String(row.turns).padStart(5);
      const promptCol = formatCompactTokens(row.totalPromptInputTokens).padStart(10);
      const hitCol = (row.cacheHitPct !== null ? `${row.cacheHitPct.toFixed(1)}%` : "n/a").padStart(
        9,
      );
      const netCol = formatSignedUsd(row.netCacheSavingsUsd).padStart(11);
      const ovhCol = `$${row.cacheCreationOverheadUsd.toFixed(2)}`.padStart(8);
      lines.push(`  ${modelLabel}  ${turnsCol}   ${promptCol}   ${hitCol}   ${netCol}   ${ovhCol}`);
    }
  }

  if (safe.hotspots.length > 0) {
    lines.push("");
    lines.push("Hotspots:");
    for (const h of safe.hotspots) {
      const hitStr = h.cacheHitPct !== null ? ` · cache ${h.cacheHitPct.toFixed(1)}%` : "";
      lines.push(`  [${h.kind}] ${h.label} (switches=${h.switches}, turns=${h.turns}${hitStr})`);
      lines.push(`    ${h.detail}`);
    }
  }

  if (safe.advisories.length > 0) {
    lines.push("");
    lines.push("Advisories:");
    for (const a of safe.advisories) {
      lines.push(`  [${a.severity.toUpperCase()}] ${a.message}`);
    }
  }

  return lines.join("\n");
}
