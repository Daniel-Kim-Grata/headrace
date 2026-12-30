import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyStoreCalibration, computeStoreCalibration } from "./calibration.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import { normalizePoolId } from "./quotaWindow.js";
import {
  type HeadraceStore,
  assertNotSymlink,
  readJsonIfExists,
  writeJsonAtomic,
} from "./store.js";
import type { AccountRecord, ProviderKind, QuotaWindowKind } from "./types.js";
import { withVaultLock } from "./vaultLock.js";

export const AUTOPILOT_LOCK_KEY = "autopilot";
export const AUTOPILOT_LOCK_TIMEOUT_MS = 5_000;
export const MAX_AUTOPILOT_SNAPSHOT_ENTRIES = 128;
export const MAX_AUTOPILOT_RECENT_TRANSITIONS = 25;
export const MAX_AUTOPILOT_RECOMMENDATIONS = 64;
export const MIN_AUTOPILOT_LEDGER_SAMPLES = 1;
export const MAX_AUTOPILOT_LEDGER_SAMPLES = 1_000;
export const MIN_AUTOPILOT_COOLDOWN_HOURS = 1;
export const MAX_AUTOPILOT_COOLDOWN_HOURS = 720;
export const MIN_AUTOPILOT_MAX_DRIFT_PCT = 1;
export const MAX_AUTOPILOT_MAX_DRIFT_PCT = 50;

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const RESET_ADVANCE_MIN_MS = 30 * MINUTE_MS;
const RESET_JUMP_PREV_THRESHOLD = 0.3;
const RESET_JUMP_NEXT_THRESHOLD = 0.85;
const RESET_ADVANCE_DELTA_THRESHOLD = 0.2;
const RESET_ADVANCE_NEXT_THRESHOLD = 0.7;
const HEAVY_SWARM_REMAINING_THRESHOLD = 0.85;
const WAIT_FOR_RESET_REMAINING_THRESHOLD = 0.25;
const WAIT_FOR_RESET_MAX_MINUTES = 180;

export type AutopilotCalibrationOutcome =
  | "never"
  | "skipped_disabled"
  | "skipped_cooldown"
  | "skipped_insufficient_samples"
  | "skipped_no_updates"
  | "skipped_drift_guard"
  | "dry_run_ready"
  | "applied";

export interface AutopilotConfig {
  schemaVersion: 1;
  autoCalibrateEnabled: boolean;
  resetAlertsEnabled: boolean;
  minNewLedgerSamples: number;
  calibrateCooldownHours: number;
  maxAutoDriftPct: number;
  updatedAt?: string;
}

export interface AutopilotConfigPatch {
  schemaVersion?: 1;
  autoCalibrateEnabled?: boolean;
  resetAlertsEnabled?: boolean;
  minNewLedgerSamples?: number;
  calibrateCooldownHours?: number;
  maxAutoDriftPct?: number;
}

export interface AutopilotWindowSnapshotEntry {
  key: string;
  accountId: string;
  label: string;
  provider: ProviderKind;
  poolId?: string;
  kind: QuotaWindowKind;
  remainingFraction: number;
  resetsAt: string;
  capturedAt: string;
}

export interface QuotaResetTransition {
  key: string;
  accountId: string;
  label: string;
  provider: ProviderKind;
  poolId?: string;
  kind: QuotaWindowKind;
  previousRemainingPct: number;
  currentRemainingPct: number;
  deltaPct: number;
  previousResetsAt: string;
  currentResetsAt: string;
  detectedAt: string;
  reason: "threshold_recovery_jump" | "reset_window_advanced";
  recommendation: string;
}

export interface ResetWindowRecommendation {
  accountId: string;
  label: string;
  provider: ProviderKind;
  poolId?: string;
  windowKind: QuotaWindowKind;
  action: "heavy_swarm_open" | "wait_for_reset" | "normal";
  waitMinutes: number | null;
  remainingPct: number;
  message: string;
}

export interface AutopilotPersistedState {
  schemaVersion: 1;
  lastTickAt: string | null;
  lastCalibratedAt: string | null;
  lastCalibratedLedgerCount: number;
  lastCalibrationAppliedCount: number;
  lastCalibrationOutcome: AutopilotCalibrationOutcome;
  lastDriftBlockedPairs?: number;
  recentResetTransitions: QuotaResetTransition[];
  lastWindowSnapshot: AutopilotWindowSnapshotEntry[];
}

export interface AutopilotDocument {
  schemaVersion: 1;
  config: AutopilotConfig;
  state: AutopilotPersistedState;
}

export interface AutopilotCalibrationPreview {
  totalLedgerEntries: number;
  newLedgerSamples: number;
  minNewLedgerSamples: number;
  eligiblePairs: number;
  proposedUpdates: number;
  maxObservedDriftPct: number;
  driftBlockedPairs: number;
  nextOutcome: AutopilotCalibrationOutcome;
  cooldownRemainingMinutes: number;
}

export interface AutopilotTickResult {
  capturedAt: string;
  dryRun: boolean;
  config: AutopilotConfig;
  state: AutopilotPersistedState;
  resetTransitions: QuotaResetTransition[];
  recommendations: ResetWindowRecommendation[];
  calibrationOutcome: AutopilotCalibrationOutcome;
  newLedgerSamples: number;
  appliedCount: number;
  maxObservedDriftPct?: number;
  driftBlockedPairs?: number;
  proposedUpdatesCount?: number;
  totalLedgerEntries?: number;
}

export interface AutopilotStatusDisplayInput {
  capturedAt?: string;
  dryRun?: boolean;
  config: AutopilotConfig;
  state: AutopilotPersistedState;
  resetTransitions?: QuotaResetTransition[];
  recommendations: ResetWindowRecommendation[];
  calibrationOutcome?: AutopilotCalibrationOutcome;
  newLedgerSamples?: number;
  appliedCount?: number;
  maxObservedDriftPct?: number;
  driftBlockedPairs?: number;
  calibrationPreview?: AutopilotCalibrationPreview;
}

export const DEFAULT_AUTOPILOT_CONFIG: Readonly<AutopilotConfig> = Object.freeze({
  schemaVersion: 1,
  autoCalibrateEnabled: false,
  resetAlertsEnabled: false,
  minNewLedgerSamples: 10,
  calibrateCooldownHours: 24,
  maxAutoDriftPct: 15,
});

export class AutopilotValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutopilotValidationError";
  }
}

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set<ProviderKind>([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_WINDOW_KINDS: ReadonlySet<QuotaWindowKind> = new Set<QuotaWindowKind>([
  "burst_5h",
  "daily",
  "weekly",
  "monthly",
  "credits",
]);

const VALID_OUTCOMES: ReadonlySet<AutopilotCalibrationOutcome> =
  new Set<AutopilotCalibrationOutcome>([
    "never",
    "skipped_disabled",
    "skipped_cooldown",
    "skipped_insufficient_samples",
    "skipped_no_updates",
    "skipped_drift_guard",
    "dry_run_ready",
    "applied",
  ]);

const VALID_TRANSITION_REASONS = new Set<QuotaResetTransition["reason"]>([
  "threshold_recovery_jump",
  "reset_window_advanced",
]);

const VALID_RECOMMENDATION_ACTIONS = new Set<ResetWindowRecommendation["action"]>([
  "heavy_swarm_open",
  "wait_for_reset",
  "normal",
]);

const ALLOWED_CONFIG_KEYS = new Set([
  "schemaVersion",
  "autoCalibrateEnabled",
  "resetAlertsEnabled",
  "minNewLedgerSamples",
  "calibrateCooldownHours",
  "maxAutoDriftPct",
]);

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

const SAFE_POOL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
const SAFE_ACCOUNT_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_USER_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)]+/g;
const WINDOWS_USER_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)]+/gi;
const TEMP_PATH_REGEX = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`<>|;:,)]+/g;
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|usr|user|sub|cus|proj|sess|workspace)_[A-Za-z0-9_-]{4,}(?![A-Za-z0-9])/gi;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{4,}/gi;
const HEADRACE_TOKEN_REGEX = /(?<![A-Za-z0-9_])hr(?:gw)?_[A-Za-z0-9._-]{6,}(?![A-Za-z0-9])/gi;
const SECRET_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}|sk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{8,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9._-]{6,}|AIza[0-9A-Za-z_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|xai-[A-Za-z0-9]{10,}|(?:gsk|hf)_[A-Za-z0-9]{10,}|ya29\.[A-Za-z0-9_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{12,})(?![A-Za-z0-9])/gi;
const STANDALONE_HEX_TOKEN_REGEX = /(?<![A-Za-z0-9])[a-f0-9]{32,}(?![A-Za-z0-9])/gi;
const REDACTION_PLACEHOLDER_REGEX = /\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]/g;

const RESERVED_AUTOPILOT_WORDS = new Set([
  "headrace",
  "autopilot",
  "gateway",
  "node",
  "root",
  "admin",
  "user",
  "home",
  "local",
  "custom",
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "claude",
  "codex",
  "gemini",
  "ollama",
  "account",
  "accounts",
  "pool",
  "quota",
  "reset",
  "resets",
  "window",
  "windows",
  "heavy",
  "swarm",
  "open",
  "now",
  "wait",
  "normal",
  "burst",
  "daily",
  "weekly",
  "monthly",
  "credits",
  "enabled",
  "disabled",
  "never",
  "applied",
  "skipped",
  "cooldown",
  "drift",
  "guard",
  "samples",
  "status",
  "healthy",
  "degraded",
  "redacted",
  "default",
  "primary",
  "max",
  "pro",
  "plus",
  "ultra",
  "tier",
  "plan",
  "remaining",
  "for",
  "now",
  "calibration",
  "calibrate",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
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

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function parseIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Linear-time O(n) stripper for all 7-bit CSI/OSC/DCS/SOS/PM/APC/ESC and 8-bit C1
 * (0x80..0x9f, including 0x9b CSI, 0x9d OSC, 0x90 DCS, 0x98 SOS, 0x9e PM, 0x9f APC, 0x9c ST)
 * escape sequences and C0/DEL control characters.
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
        // 7-bit DCS (P), SOS (X), PM (^), APC (_): ESC <intro> ... (0x9c | ESC \)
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
      // 8-bit C1 DCS (0x90), SOS (0x98), PM (0x9e), APC (0x9f)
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
    const trimmed = candidate.trim();
    if (!trimmed || trimmed === "/") return;
    const resolved = path.resolve(trimmed);
    if (resolved && resolved !== "/") target.add(resolved);
    if (trimmed !== resolved && trimmed !== "/") target.add(trimmed);
    try {
      const real = fs.realpathSync(resolved);
      if (real && real !== "/") target.add(real);
    } catch {
      // Path may not exist yet.
    }
  };

  addPathVariants(homeSet, homeDir);
  try {
    addPathVariants(homeSet, os.homedir());
  } catch {
    // Ignore environments without home dir.
  }
  try {
    addPathVariants(tmpSet, os.tmpdir());
  } catch {
    // Ignore environments without tmpdir.
  }

  try {
    const u = os.userInfo().username?.trim();
    if (u && u.length >= 3) userSet.add(u);
  } catch {
    // Ignore environments without /etc/passwd entry.
  }
  const homeUser = extractUsernameFromPath(homeDir);
  if (homeUser && homeUser.length >= 3) userSet.add(homeUser);
  try {
    const osHomeUser = extractUsernameFromPath(os.homedir());
    if (osHomeUser && osHomeUser.length >= 3) userSet.add(osHomeUser);
  } catch {
    // Ignore.
  }

  const osUsernames = [...userSet]
    .filter((u) => u.length >= 3 && !RESERVED_AUTOPILOT_WORDS.has(u.toLowerCase()))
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

function scrubWithContext(raw: string, ctx: ScrubContext): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripAllAnsiAndControlChars(raw);

  // Redact explicit paths before username/token passes.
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

  out = redactLocalPathsInTelemetryText(out);
  out = out
    .replace(POSIX_USER_PATH_REGEX, "[redacted-path]")
    .replace(WINDOWS_USER_PATH_REGEX, "[redacted-path]")
    .replace(TEMP_PATH_REGEX, "[redacted-path]")
    .replace(FILE_URI_REGEX, "[redacted-path]");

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

export function scrubAutopilotText(raw: string, homeDir?: string): string {
  return scrubWithContext(raw, buildScrubContext(homeDir));
}

function containsSensitiveContent(value: string, ctx: ScrubContext): boolean {
  if (!value) return false;
  if (value.includes("@") || value.includes("/") || value.includes("\\")) return true;
  if (scrubWithContext(value, ctx) !== value) return true;
  return false;
}

function sanitizeSafePoolId(raw: unknown, ctx: ScrubContext): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripAllAnsiAndControlChars(raw).trim();
  const normalized = normalizePoolId(cleaned);
  if (!normalized || !SAFE_POOL_ID_REGEX.test(normalized)) return undefined;
  if (containsSensitiveContent(normalized, ctx)) return undefined;
  return normalized;
}

function sanitizeSafeAccountId(raw: unknown, provider: ProviderKind, ctx: ScrubContext): string {
  if (typeof raw === "string") {
    const cleaned = stripAllAnsiAndControlChars(raw).trim();
    if (cleaned && SAFE_ACCOUNT_ID_REGEX.test(cleaned) && !containsSensitiveContent(cleaned, ctx)) {
      return cleaned;
    }
  }
  return `${provider}-account`;
}

function sanitizeSafeAccountLabel(raw: unknown, provider: ProviderKind, ctx: ScrubContext): string {
  if (typeof raw === "string") {
    const scrubbed = scrubWithContext(raw, ctx).slice(0, 120);
    if (scrubbed) return scrubbed;
  }
  return `${provider} account`;
}

function formatProviderScope(provider: ProviderKind, poolId?: string): string {
  return poolId ? `${provider}:${poolId}` : provider;
}

function buildSnapshotKey(
  accountId: string,
  poolId: string | undefined,
  kind: QuotaWindowKind,
): string {
  return `${accountId}:${poolId ?? "default"}:${kind}`;
}

function assertNotRegularViolation(filePath: string): void {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symlinked path: ${filePath}`);
    }
    if (!st.isFile()) {
      throw new Error(`Refusing to operate on non-regular autopilot file: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

export function createDefaultAutopilotState(): AutopilotPersistedState {
  return {
    schemaVersion: 1,
    lastTickAt: null,
    lastCalibratedAt: null,
    lastCalibratedLedgerCount: 0,
    lastCalibrationAppliedCount: 0,
    lastCalibrationOutcome: "never",
    recentResetTransitions: [],
    lastWindowSnapshot: [],
  };
}

export function createDefaultAutopilotDocument(): AutopilotDocument {
  return {
    schemaVersion: 1,
    config: { ...DEFAULT_AUTOPILOT_CONFIG },
    state: createDefaultAutopilotState(),
  };
}

/**
 * Strictly validates an AutopilotConfig patch or full configuration object.
 * Rejects non-plain objects, unknown/prototype/host-path keys, non-boolean toggles,
 * non-integer counts, non-finite numbers, and out-of-range thresholds.
 */
export function validateAutopilotConfig(
  raw: unknown,
  opts?: { mode?: "merge" | "replace"; base?: AutopilotConfig; nowMs?: number },
): AutopilotConfig {
  if (!isPlainObject(raw)) {
    throw new AutopilotValidationError("Autopilot configuration must be a plain JSON object.");
  }

  const mode = opts?.mode ?? "merge";
  if (mode !== "merge" && mode !== "replace") {
    throw new AutopilotValidationError(
      `Invalid mode '${String(mode)}'. Expected 'merge' or 'replace'.`,
    );
  }

  if (
    opts?.nowMs !== undefined &&
    (typeof opts.nowMs !== "number" || !Number.isFinite(opts.nowMs))
  ) {
    throw new AutopilotValidationError("Option 'nowMs' must be a finite number.");
  }

  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new AutopilotValidationError(`Forbidden prototype key '${key}' in autopilot config.`);
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      throw new AutopilotValidationError(`Forbidden host-path key '${key}' in autopilot config.`);
    }
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new AutopilotValidationError(
        `Unknown field '${key}' in autopilot config. Allowed fields: ${[...ALLOWED_CONFIG_KEYS].join(", ")}.`,
      );
    }
  }

  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw new AutopilotValidationError(
      `Invalid 'schemaVersion': expected 1, got ${String(raw.schemaVersion)}.`,
    );
  }

  const base: AutopilotConfig =
    mode === "replace"
      ? { ...DEFAULT_AUTOPILOT_CONFIG }
      : { ...DEFAULT_AUTOPILOT_CONFIG, ...(opts?.base ?? {}) };

  let autoCalibrateEnabled = base.autoCalibrateEnabled;
  if (raw.autoCalibrateEnabled !== undefined) {
    if (typeof raw.autoCalibrateEnabled !== "boolean") {
      throw new AutopilotValidationError("Field 'autoCalibrateEnabled' must be a boolean.");
    }
    autoCalibrateEnabled = raw.autoCalibrateEnabled;
  }

  let resetAlertsEnabled = base.resetAlertsEnabled;
  if (raw.resetAlertsEnabled !== undefined) {
    if (typeof raw.resetAlertsEnabled !== "boolean") {
      throw new AutopilotValidationError("Field 'resetAlertsEnabled' must be a boolean.");
    }
    resetAlertsEnabled = raw.resetAlertsEnabled;
  }

  let minNewLedgerSamples = base.minNewLedgerSamples;
  if (raw.minNewLedgerSamples !== undefined) {
    if (
      typeof raw.minNewLedgerSamples !== "number" ||
      !Number.isInteger(raw.minNewLedgerSamples) ||
      raw.minNewLedgerSamples < MIN_AUTOPILOT_LEDGER_SAMPLES ||
      raw.minNewLedgerSamples > MAX_AUTOPILOT_LEDGER_SAMPLES
    ) {
      throw new AutopilotValidationError(
        `Field 'minNewLedgerSamples' must be an integer between ${MIN_AUTOPILOT_LEDGER_SAMPLES} and ${MAX_AUTOPILOT_LEDGER_SAMPLES}.`,
      );
    }
    minNewLedgerSamples = raw.minNewLedgerSamples;
  }

  let calibrateCooldownHours = base.calibrateCooldownHours;
  if (raw.calibrateCooldownHours !== undefined) {
    if (
      typeof raw.calibrateCooldownHours !== "number" ||
      !Number.isInteger(raw.calibrateCooldownHours) ||
      raw.calibrateCooldownHours < MIN_AUTOPILOT_COOLDOWN_HOURS ||
      raw.calibrateCooldownHours > MAX_AUTOPILOT_COOLDOWN_HOURS
    ) {
      throw new AutopilotValidationError(
        `Field 'calibrateCooldownHours' must be an integer between ${MIN_AUTOPILOT_COOLDOWN_HOURS} and ${MAX_AUTOPILOT_COOLDOWN_HOURS}.`,
      );
    }
    calibrateCooldownHours = raw.calibrateCooldownHours;
  }

  let maxAutoDriftPct = base.maxAutoDriftPct;
  if (raw.maxAutoDriftPct !== undefined) {
    if (
      typeof raw.maxAutoDriftPct !== "number" ||
      !Number.isFinite(raw.maxAutoDriftPct) ||
      raw.maxAutoDriftPct < MIN_AUTOPILOT_MAX_DRIFT_PCT ||
      raw.maxAutoDriftPct > MAX_AUTOPILOT_MAX_DRIFT_PCT
    ) {
      throw new AutopilotValidationError(
        `Field 'maxAutoDriftPct' must be a finite number between ${MIN_AUTOPILOT_MAX_DRIFT_PCT} and ${MAX_AUTOPILOT_MAX_DRIFT_PCT}.`,
      );
    }
    maxAutoDriftPct = round2(raw.maxAutoDriftPct);
  }

  const updatedAt =
    opts?.nowMs !== undefined
      ? new Date(opts.nowMs).toISOString()
      : mode === "merge" && base.updatedAt
        ? (parseIsoTimestamp(base.updatedAt) ?? undefined)
        : undefined;

  return {
    schemaVersion: 1,
    autoCalibrateEnabled,
    resetAlertsEnabled,
    minNewLedgerSamples,
    calibrateCooldownHours,
    maxAutoDriftPct,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function sanitizePersistedConfig(raw: unknown): AutopilotConfig {
  if (!isPlainObject(raw)) {
    return { ...DEFAULT_AUTOPILOT_CONFIG };
  }
  const updatedAt = parseIsoTimestamp(raw.updatedAt) ?? undefined;
  const candidate: Record<string, unknown> = {};
  for (const key of ALLOWED_CONFIG_KEYS) {
    if (Object.hasOwn(raw, key)) {
      candidate[key] = raw[key];
    }
  }
  try {
    const validated = validateAutopilotConfig(candidate, { mode: "replace" });
    return {
      ...validated,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  } catch {
    return { ...DEFAULT_AUTOPILOT_CONFIG };
  }
}

function sanitizeSnapshotEntries(
  rawEntries: unknown,
  ctx: ScrubContext,
): AutopilotWindowSnapshotEntry[] {
  if (!Array.isArray(rawEntries)) return [];
  const byKey = new Map<string, AutopilotWindowSnapshotEntry>();
  for (const item of rawEntries) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<AutopilotWindowSnapshotEntry>;
    if (typeof rec.provider !== "string" || !VALID_PROVIDERS.has(rec.provider as ProviderKind)) {
      continue;
    }
    if (typeof rec.kind !== "string" || !VALID_WINDOW_KINDS.has(rec.kind as QuotaWindowKind)) {
      continue;
    }
    if (typeof rec.remainingFraction !== "number" || !Number.isFinite(rec.remainingFraction)) {
      continue;
    }
    const resetsAt = parseIsoTimestamp(rec.resetsAt);
    const capturedAt = parseIsoTimestamp(rec.capturedAt);
    if (!resetsAt || !capturedAt) continue;

    const provider = rec.provider as ProviderKind;
    const kind = rec.kind as QuotaWindowKind;
    const accountId = sanitizeSafeAccountId(rec.accountId, provider, ctx);
    const label = sanitizeSafeAccountLabel(rec.label, provider, ctx);
    const poolId = sanitizeSafePoolId(rec.poolId, ctx);
    const key = buildSnapshotKey(accountId, poolId, kind);

    if (!byKey.has(key) && byKey.size >= MAX_AUTOPILOT_SNAPSHOT_ENTRIES) {
      continue;
    }
    byKey.set(key, {
      key,
      accountId,
      label,
      provider,
      ...(poolId !== undefined ? { poolId } : {}),
      kind,
      remainingFraction: round4(clamp01(rec.remainingFraction)),
      resetsAt,
      capturedAt,
    });
  }
  return [...byKey.values()];
}

function sanitizeResetTransitions(
  rawTransitions: unknown,
  ctx: ScrubContext,
): QuotaResetTransition[] {
  if (!Array.isArray(rawTransitions)) return [];
  const out: QuotaResetTransition[] = [];
  for (const item of rawTransitions) {
    if (out.length >= MAX_AUTOPILOT_RECENT_TRANSITIONS) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<QuotaResetTransition>;
    if (typeof rec.provider !== "string" || !VALID_PROVIDERS.has(rec.provider as ProviderKind)) {
      continue;
    }
    if (typeof rec.kind !== "string" || !VALID_WINDOW_KINDS.has(rec.kind as QuotaWindowKind)) {
      continue;
    }
    if (
      typeof rec.reason !== "string" ||
      !VALID_TRANSITION_REASONS.has(rec.reason as QuotaResetTransition["reason"])
    ) {
      continue;
    }
    const previousResetsAt = parseIsoTimestamp(rec.previousResetsAt);
    const currentResetsAt = parseIsoTimestamp(rec.currentResetsAt);
    const detectedAt = parseIsoTimestamp(rec.detectedAt);
    if (!previousResetsAt || !currentResetsAt || !detectedAt) continue;

    const provider = rec.provider as ProviderKind;
    const kind = rec.kind as QuotaWindowKind;
    const accountId = sanitizeSafeAccountId(rec.accountId, provider, ctx);
    const label = sanitizeSafeAccountLabel(rec.label, provider, ctx);
    const poolId = sanitizeSafePoolId(rec.poolId, ctx);
    const key = buildSnapshotKey(accountId, poolId, kind);
    const previousRemainingPct = round1(
      Math.max(0, Math.min(100, Number(rec.previousRemainingPct) || 0)),
    );
    const currentRemainingPct = round1(
      Math.max(0, Math.min(100, Number(rec.currentRemainingPct) || 0)),
    );
    const deltaPct = round1(
      typeof rec.deltaPct === "number" && Number.isFinite(rec.deltaPct)
        ? Math.max(-100, Math.min(100, rec.deltaPct))
        : currentRemainingPct - previousRemainingPct,
    );
    const fallbackRec = `Heavy swarm window open now on ${formatProviderScope(provider, poolId)} (${label}).`;
    const recommendation =
      typeof rec.recommendation === "string" && rec.recommendation.trim()
        ? scrubWithContext(rec.recommendation, ctx) || fallbackRec
        : fallbackRec;

    out.push({
      key,
      accountId,
      label,
      provider,
      ...(poolId !== undefined ? { poolId } : {}),
      kind,
      previousRemainingPct,
      currentRemainingPct,
      deltaPct,
      previousResetsAt,
      currentResetsAt,
      detectedAt,
      reason: rec.reason as QuotaResetTransition["reason"],
      recommendation,
    });
  }
  return out;
}

function sanitizePersistedState(raw: unknown, ctx: ScrubContext): AutopilotPersistedState {
  if (!isPlainObject(raw)) {
    return createDefaultAutopilotState();
  }
  const outcome =
    typeof raw.lastCalibrationOutcome === "string" &&
    VALID_OUTCOMES.has(raw.lastCalibrationOutcome as AutopilotCalibrationOutcome)
      ? (raw.lastCalibrationOutcome as AutopilotCalibrationOutcome)
      : "never";
  const lastDriftBlockedPairs =
    typeof raw.lastDriftBlockedPairs === "number" &&
    Number.isInteger(raw.lastDriftBlockedPairs) &&
    raw.lastDriftBlockedPairs > 0
      ? raw.lastDriftBlockedPairs
      : undefined;

  return {
    schemaVersion: 1,
    lastTickAt: parseIsoTimestamp(raw.lastTickAt),
    lastCalibratedAt: parseIsoTimestamp(raw.lastCalibratedAt),
    lastCalibratedLedgerCount: nonNegInt(raw.lastCalibratedLedgerCount),
    lastCalibrationAppliedCount: nonNegInt(raw.lastCalibrationAppliedCount),
    lastCalibrationOutcome: outcome,
    ...(lastDriftBlockedPairs !== undefined ? { lastDriftBlockedPairs } : {}),
    recentResetTransitions: sanitizeResetTransitions(raw.recentResetTransitions, ctx),
    lastWindowSnapshot: sanitizeSnapshotEntries(raw.lastWindowSnapshot, ctx),
  };
}

export function projectSafeAutopilotDocument(
  doc: AutopilotDocument,
  homeDir?: string,
): AutopilotDocument {
  const ctx = buildScrubContext(homeDir);
  return {
    schemaVersion: 1,
    config: sanitizePersistedConfig(doc.config),
    state: sanitizePersistedState(doc.state, ctx),
  };
}

export function projectSafeResetRecommendations(
  recs: readonly ResetWindowRecommendation[],
  homeDir?: string,
): ResetWindowRecommendation[] {
  const ctx = buildScrubContext(homeDir);
  const out: ResetWindowRecommendation[] = [];
  for (const item of recs ?? []) {
    if (out.length >= MAX_AUTOPILOT_RECOMMENDATIONS) break;
    if (!item || typeof item !== "object") continue;
    if (typeof item.provider !== "string" || !VALID_PROVIDERS.has(item.provider as ProviderKind)) {
      continue;
    }
    if (
      typeof item.windowKind !== "string" ||
      !VALID_WINDOW_KINDS.has(item.windowKind as QuotaWindowKind)
    ) {
      continue;
    }
    if (
      typeof item.action !== "string" ||
      !VALID_RECOMMENDATION_ACTIONS.has(item.action as ResetWindowRecommendation["action"])
    ) {
      continue;
    }

    const provider = item.provider as ProviderKind;
    const windowKind = item.windowKind as QuotaWindowKind;
    const accountId = sanitizeSafeAccountId(item.accountId, provider, ctx);
    const label = sanitizeSafeAccountLabel(item.label, provider, ctx);
    const poolId = sanitizeSafePoolId(item.poolId, ctx);
    const remainingPct = round1(Math.max(0, Math.min(100, Number(item.remainingPct) || 0)));
    const waitMinutes =
      typeof item.waitMinutes === "number" &&
      Number.isFinite(item.waitMinutes) &&
      item.waitMinutes > 0
        ? Math.ceil(item.waitMinutes)
        : null;
    const rawMsg = typeof item.message === "string" ? scrubWithContext(item.message, ctx) : "";
    const message =
      rawMsg ||
      `${formatProviderScope(provider, poolId)} ${windowKind} at ${remainingPct}% remaining (${label}).`;

    out.push({
      accountId,
      label,
      provider,
      ...(poolId !== undefined ? { poolId } : {}),
      windowKind,
      action: item.action as ResetWindowRecommendation["action"],
      waitMinutes,
      remainingPct,
      message,
    });
  }
  return out;
}

export function projectSafeAutopilotCalibrationPreview(
  raw: unknown,
): AutopilotCalibrationPreview | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (
    typeof raw.nextOutcome !== "string" ||
    !VALID_OUTCOMES.has(raw.nextOutcome as AutopilotCalibrationOutcome)
  ) {
    return undefined;
  }

  const minNewLedgerSamples =
    typeof raw.minNewLedgerSamples === "number" &&
    Number.isFinite(raw.minNewLedgerSamples) &&
    raw.minNewLedgerSamples >= MIN_AUTOPILOT_LEDGER_SAMPLES
      ? Math.min(MAX_AUTOPILOT_LEDGER_SAMPLES, Math.floor(raw.minNewLedgerSamples))
      : DEFAULT_AUTOPILOT_CONFIG.minNewLedgerSamples;

  const maxObservedDriftPct =
    typeof raw.maxObservedDriftPct === "number" &&
    Number.isFinite(raw.maxObservedDriftPct) &&
    raw.maxObservedDriftPct > 0
      ? round2(Math.min(100, raw.maxObservedDriftPct))
      : 0;

  return {
    totalLedgerEntries: nonNegInt(raw.totalLedgerEntries),
    newLedgerSamples: nonNegInt(raw.newLedgerSamples),
    minNewLedgerSamples,
    eligiblePairs: nonNegInt(raw.eligiblePairs),
    proposedUpdates: nonNegInt(raw.proposedUpdates),
    maxObservedDriftPct,
    driftBlockedPairs: nonNegInt(raw.driftBlockedPairs),
    nextOutcome: raw.nextOutcome as AutopilotCalibrationOutcome,
    cooldownRemainingMinutes: nonNegInt(raw.cooldownRemainingMinutes),
  };
}

export function projectSafeAutopilotResult(
  result: AutopilotTickResult,
  homeDir?: string,
): AutopilotTickResult {
  const ctx = buildScrubContext(homeDir);
  const capturedAt = parseIsoTimestamp(result.capturedAt) ?? new Date(0).toISOString();
  const safeDoc = projectSafeAutopilotDocument(
    { schemaVersion: 1, config: result.config, state: result.state },
    homeDir,
  );
  const outcome =
    typeof result.calibrationOutcome === "string" &&
    VALID_OUTCOMES.has(result.calibrationOutcome as AutopilotCalibrationOutcome)
      ? (result.calibrationOutcome as AutopilotCalibrationOutcome)
      : "skipped_disabled";

  return {
    capturedAt,
    dryRun: result.dryRun === true,
    config: safeDoc.config,
    state: safeDoc.state,
    resetTransitions: sanitizeResetTransitions(result.resetTransitions, ctx),
    recommendations: projectSafeResetRecommendations(result.recommendations, homeDir),
    calibrationOutcome: outcome,
    newLedgerSamples: nonNegInt(result.newLedgerSamples),
    appliedCount: nonNegInt(result.appliedCount),
    ...(typeof result.maxObservedDriftPct === "number" &&
    Number.isFinite(result.maxObservedDriftPct)
      ? { maxObservedDriftPct: round2(Math.max(0, result.maxObservedDriftPct)) }
      : {}),
    ...(typeof result.driftBlockedPairs === "number" &&
    Number.isInteger(result.driftBlockedPairs) &&
    result.driftBlockedPairs >= 0
      ? { driftBlockedPairs: result.driftBlockedPairs }
      : {}),
    ...(typeof result.proposedUpdatesCount === "number" &&
    Number.isInteger(result.proposedUpdatesCount) &&
    result.proposedUpdatesCount >= 0
      ? { proposedUpdatesCount: result.proposedUpdatesCount }
      : {}),
    ...(typeof result.totalLedgerEntries === "number" &&
    Number.isInteger(result.totalLedgerEntries) &&
    result.totalLedgerEntries >= 0
      ? { totalLedgerEntries: result.totalLedgerEntries }
      : {}),
  };
}

/**
 * Loads `$HEADRACE_HOME/autopilot.json`.
 * Refuses symlinks and non-regular files; recovers gracefully to safe opt-in defaults
 * on ENOENT or corrupt JSON.
 */
export function loadAutopilotDocument(store: HeadraceStore, homeDir?: string): AutopilotDocument {
  assertNotSymlink(store.homeDir);
  assertNotRegularViolation(store.autopilotPath);
  let raw: unknown;
  try {
    raw = readJsonIfExists<unknown>(store.autopilotPath, null);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return createDefaultAutopilotDocument();
    }
    throw err;
  }
  if (raw === null || !isPlainObject(raw) || raw.schemaVersion !== 1) {
    return createDefaultAutopilotDocument();
  }
  const ctx = buildScrubContext(homeDir ?? store.homeDir);
  return {
    schemaVersion: 1,
    config: sanitizePersistedConfig(raw.config),
    state: sanitizePersistedState(raw.state, ctx),
  };
}

/**
 * Atomically saves autopilot configuration (`0600`, symlink-safe) under `"autopilot"` vault lock,
 * preserving persisted state.
 */
export async function saveAutopilotConfig(
  store: HeadraceStore,
  patch: unknown,
  opts?: { mode?: "merge" | "replace"; nowMs?: number; homeDir?: string },
): Promise<AutopilotDocument> {
  const mode = opts?.mode ?? "merge";
  if (mode !== "merge" && mode !== "replace") {
    throw new AutopilotValidationError(
      `Invalid mode '${String(mode)}'. Expected 'merge' or 'replace'.`,
    );
  }
  if (
    opts?.nowMs !== undefined &&
    (typeof opts.nowMs !== "number" || !Number.isFinite(opts.nowMs))
  ) {
    throw new AutopilotValidationError("Option 'nowMs' must be a finite number.");
  }
  const nowMs = opts?.nowMs ?? Date.now();
  const effectiveHome = opts?.homeDir ?? store.homeDir;

  // Validate patch strictly BEFORE touching disk or acquiring lock.
  validateAutopilotConfig(patch, { mode, nowMs });

  // Symlink & regular-file hygiene BEFORE initDirs or acquiring lock.
  assertNotSymlink(store.homeDir);
  assertNotRegularViolation(store.autopilotPath);
  store.initDirs();

  return withVaultLock(
    store.locksDir,
    AUTOPILOT_LOCK_KEY,
    async () => {
      assertNotSymlink(store.homeDir);
      assertNotRegularViolation(store.autopilotPath);
      const existing = loadAutopilotDocument(store, effectiveHome);
      const nextConfig = validateAutopilotConfig(patch, {
        mode,
        base: existing.config,
        nowMs,
      });
      const nextDoc: AutopilotDocument = {
        schemaVersion: 1,
        config: nextConfig,
        state: existing.state,
      };
      writeJsonAtomic(store.autopilotPath, nextDoc);
      return projectSafeAutopilotDocument(nextDoc, effectiveHome);
    },
    { timeoutMs: AUTOPILOT_LOCK_TIMEOUT_MS },
  );
}

/**
 * Atomically resets autopilot config to safe opt-in defaults under `"autopilot"` vault lock,
 * preserving persisted state.
 */
export async function resetAutopilotConfig(
  store: HeadraceStore,
  nowMs?: number,
  homeDir?: string,
): Promise<AutopilotDocument> {
  if (nowMs !== undefined && (typeof nowMs !== "number" || !Number.isFinite(nowMs))) {
    throw new AutopilotValidationError("Option 'nowMs' must be a finite number.");
  }
  const atMs = nowMs ?? Date.now();
  const effectiveHome = homeDir ?? store.homeDir;

  assertNotSymlink(store.homeDir);
  assertNotRegularViolation(store.autopilotPath);
  store.initDirs();

  return withVaultLock(
    store.locksDir,
    AUTOPILOT_LOCK_KEY,
    async () => {
      assertNotSymlink(store.homeDir);
      assertNotRegularViolation(store.autopilotPath);
      const existing = loadAutopilotDocument(store, effectiveHome);
      const nextDoc: AutopilotDocument = {
        schemaVersion: 1,
        config: {
          ...DEFAULT_AUTOPILOT_CONFIG,
          updatedAt: new Date(atMs).toISOString(),
        },
        state: existing.state,
      };
      writeJsonAtomic(store.autopilotPath, nextDoc);
      return projectSafeAutopilotDocument(nextDoc, effectiveHome);
    },
    { timeoutMs: AUTOPILOT_LOCK_TIMEOUT_MS },
  );
}

/**
 * Captures a bounded (max 128), zero-PII snapshot of quota windows across active accounts.
 */
export function captureQuotaWindowSnapshot(
  accounts: readonly AccountRecord[],
  nowMs?: number,
  homeDir?: string,
): AutopilotWindowSnapshotEntry[] {
  const atMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const defaultCapturedAt = new Date(atMs).toISOString();
  const ctx = buildScrubContext(homeDir);
  const byKey = new Map<string, AutopilotWindowSnapshotEntry>();

  for (const account of accounts ?? []) {
    if (!account || typeof account !== "object") continue;
    if (account.health === "disabled" || account.billingKind === "local_free") continue;
    if (!VALID_PROVIDERS.has(account.provider)) continue;
    const windows = account.quota?.windows;
    if (!Array.isArray(windows) || windows.length === 0) continue;

    const safeAccountId = sanitizeSafeAccountId(account.id, account.provider, ctx);
    const safeLabel = sanitizeSafeAccountLabel(account.label, account.provider, ctx);
    const accountCapturedAt = parseIsoTimestamp(account.quota?.capturedAt) ?? defaultCapturedAt;

    for (const w of windows) {
      if (!w || typeof w !== "object") continue;
      if (!VALID_WINDOW_KINDS.has(w.kind)) continue;
      if (typeof w.remainingFraction !== "number" || !Number.isFinite(w.remainingFraction)) {
        continue;
      }
      const resetsAt = parseIsoTimestamp(w.resetsAt);
      if (!resetsAt) continue;

      const poolId = sanitizeSafePoolId(w.poolId, ctx);
      const key = buildSnapshotKey(safeAccountId, poolId, w.kind);
      if (!byKey.has(key) && byKey.size >= MAX_AUTOPILOT_SNAPSHOT_ENTRIES) {
        break;
      }
      byKey.set(key, {
        key,
        accountId: safeAccountId,
        label: safeLabel,
        provider: account.provider,
        ...(poolId !== undefined ? { poolId } : {}),
        kind: w.kind,
        remainingFraction: round4(clamp01(w.remainingFraction)),
        resetsAt,
        capturedAt: parseIsoTimestamp(w.capturedAt) ?? accountCapturedAt,
      });
    }
    if (byKey.size >= MAX_AUTOPILOT_SNAPSHOT_ENTRIES) break;
  }

  return [...byKey.values()];
}

/**
 * Pure quota-reset transition detector:
 * 1) `threshold_recovery_jump`: previous remainingFraction < 0.30 AND current >= 0.85
 * 2) `reset_window_advanced`: resetsAt advanced >= 30m AND remaining delta >= +0.20 AND current >= 0.70
 */
export function detectQuotaResetTransitions(
  prevSnapshot: readonly AutopilotWindowSnapshotEntry[],
  nextSnapshot: readonly AutopilotWindowSnapshotEntry[],
  opts?: { nowMs?: number; homeDir?: string },
): QuotaResetTransition[] {
  const atMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const detectedAt = new Date(atMs).toISOString();
  const ctx = buildScrubContext(opts?.homeDir);

  const prevByKey = new Map<string, AutopilotWindowSnapshotEntry>();
  for (const entry of prevSnapshot ?? []) {
    if (!entry || typeof entry !== "object" || typeof entry.key !== "string") continue;
    prevByKey.set(entry.key, entry);
  }

  const transitions: QuotaResetTransition[] = [];
  for (const next of nextSnapshot ?? []) {
    if (!next || typeof next !== "object" || typeof next.key !== "string") continue;
    if (!VALID_PROVIDERS.has(next.provider) || !VALID_WINDOW_KINDS.has(next.kind)) continue;
    const prev = prevByKey.get(next.key);
    if (!prev) continue;

    if (
      typeof prev.remainingFraction !== "number" ||
      !Number.isFinite(prev.remainingFraction) ||
      typeof next.remainingFraction !== "number" ||
      !Number.isFinite(next.remainingFraction)
    ) {
      continue;
    }

    const prevCapturedMs =
      typeof prev.capturedAt === "string" ? Date.parse(prev.capturedAt) : Number.NaN;
    const nextCapturedMs =
      typeof next.capturedAt === "string" ? Date.parse(next.capturedAt) : Number.NaN;
    if (
      Number.isFinite(prevCapturedMs) &&
      Number.isFinite(nextCapturedMs) &&
      nextCapturedMs < prevCapturedMs
    ) {
      continue;
    }

    const prevResetsIso = parseIsoTimestamp(prev.resetsAt);
    const nextResetsIso = parseIsoTimestamp(next.resetsAt);
    if (!prevResetsIso || !nextResetsIso) continue;

    const prevFrac = clamp01(prev.remainingFraction);
    const nextFrac = clamp01(next.remainingFraction);
    const prevResetMs = Date.parse(prevResetsIso);
    const nextResetMs = Date.parse(nextResetsIso);

    let reason: QuotaResetTransition["reason"] | null = null;
    if (prevFrac < RESET_JUMP_PREV_THRESHOLD && nextFrac >= RESET_JUMP_NEXT_THRESHOLD) {
      reason = "threshold_recovery_jump";
    } else if (
      Number.isFinite(prevResetMs) &&
      Number.isFinite(nextResetMs) &&
      nextResetMs - prevResetMs >= RESET_ADVANCE_MIN_MS &&
      nextFrac - prevFrac >= RESET_ADVANCE_DELTA_THRESHOLD &&
      nextFrac >= RESET_ADVANCE_NEXT_THRESHOLD
    ) {
      reason = "reset_window_advanced";
    }

    if (!reason) continue;

    const safeAccountId = sanitizeSafeAccountId(next.accountId, next.provider, ctx);
    const safeLabel = sanitizeSafeAccountLabel(next.label, next.provider, ctx);
    const poolId = sanitizeSafePoolId(next.poolId, ctx);
    const key = buildSnapshotKey(safeAccountId, poolId, next.kind);
    const prevPct = round1(prevFrac * 100);
    const currPct = round1(nextFrac * 100);
    const deltaPct = round1((nextFrac - prevFrac) * 100);
    const scope = formatProviderScope(next.provider, poolId);
    const recommendation = scrubWithContext(
      `Heavy swarm window open now on ${scope} (${safeLabel}).`,
      ctx,
    );

    transitions.push({
      key,
      accountId: safeAccountId,
      label: safeLabel,
      provider: next.provider,
      ...(poolId !== undefined ? { poolId } : {}),
      kind: next.kind,
      previousRemainingPct: prevPct,
      currentRemainingPct: currPct,
      deltaPct,
      previousResetsAt: prevResetsIso,
      currentResetsAt: nextResetsIso,
      detectedAt,
      reason,
      recommendation,
    });
  }

  transitions.sort((a, b) => {
    if (b.deltaPct !== a.deltaPct) return b.deltaPct - a.deltaPct;
    return a.key.localeCompare(b.key);
  });

  return transitions.slice(0, MAX_AUTOPILOT_RECENT_TRANSITIONS);
}

const RECOMMENDATION_ACTION_RANK: Record<ResetWindowRecommendation["action"], number> = {
  heavy_swarm_open: 0,
  wait_for_reset: 1,
  normal: 2,
};

/**
 * Builds deterministic, zero-PII reset-window scheduling recommendations sorted by priority:
 * `heavy_swarm_open` first, then `wait_for_reset` (soonest first), then `normal`.
 */
export function buildResetWindowRecommendations(
  accounts: readonly AccountRecord[],
  transitions: readonly QuotaResetTransition[],
  nowMs?: number,
  homeDir?: string,
): ResetWindowRecommendation[] {
  const atMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const ctx = buildScrubContext(homeDir);

  const transitionByKey = new Map<string, QuotaResetTransition>();
  for (const t of transitions ?? []) {
    if (t && typeof t === "object" && typeof t.key === "string") {
      transitionByKey.set(t.key, t);
    }
  }

  const recommendations: ResetWindowRecommendation[] = [];
  const coveredKeys = new Set<string>();

  for (const account of accounts ?? []) {
    if (!account || typeof account !== "object") continue;
    if (
      account.health === "disabled" ||
      account.health === "auth_expired" ||
      account.health === "circuit_open" ||
      account.billingKind === "local_free"
    ) {
      continue;
    }
    if (!VALID_PROVIDERS.has(account.provider)) continue;

    const windows = account.quota?.windows;
    if (!Array.isArray(windows) || windows.length === 0) continue;

    const safeAccountId = sanitizeSafeAccountId(account.id, account.provider, ctx);
    const safeLabel = sanitizeSafeAccountLabel(account.label, account.provider, ctx);
    const isSubscriptionLike =
      account.billingKind === "subscription" || account.billingKind === "prepaid_credits";

    for (const w of windows) {
      if (!w || typeof w !== "object") continue;
      if (!VALID_WINDOW_KINDS.has(w.kind)) continue;
      if (typeof w.remainingFraction !== "number" || !Number.isFinite(w.remainingFraction)) {
        continue;
      }

      const poolId = sanitizeSafePoolId(w.poolId, ctx);
      const key = buildSnapshotKey(safeAccountId, poolId, w.kind);
      if (coveredKeys.has(key)) continue;
      coveredKeys.add(key);

      const remainingFraction = clamp01(w.remainingFraction);
      const remainingPct = round1(remainingFraction * 100);
      const resetMs = Date.parse(w.resetsAt);
      const rawWaitMinutes = Number.isFinite(resetMs)
        ? Math.ceil((resetMs - atMs) / MINUTE_MS)
        : null;
      const scope = formatProviderScope(account.provider, poolId);
      const hasFreshTransition = transitionByKey.has(key);

      let action: ResetWindowRecommendation["action"] = "normal";
      let waitMinutes: number | null =
        rawWaitMinutes !== null && rawWaitMinutes > 0 ? rawWaitMinutes : null;
      let message: string;

      if (
        hasFreshTransition ||
        (account.health === "healthy" &&
          isSubscriptionLike &&
          remainingFraction >= HEAVY_SWARM_REMAINING_THRESHOLD)
      ) {
        action = "heavy_swarm_open";
        waitMinutes = null;
        message = scrubWithContext(`Heavy swarm window open now on ${scope} (${safeLabel}).`, ctx);
      } else if (
        remainingFraction < WAIT_FOR_RESET_REMAINING_THRESHOLD &&
        rawWaitMinutes !== null &&
        rawWaitMinutes >= 1 &&
        rawWaitMinutes <= WAIT_FOR_RESET_MAX_MINUTES
      ) {
        action = "wait_for_reset";
        waitMinutes = rawWaitMinutes;
        message = scrubWithContext(
          `Wait ${rawWaitMinutes}m for ${scope} ${w.kind} reset (${safeLabel}).`,
          ctx,
        );
      } else {
        action = "normal";
        message = scrubWithContext(
          `${scope} ${w.kind} at ${remainingPct}% remaining (${safeLabel}).`,
          ctx,
        );
      }

      recommendations.push({
        accountId: safeAccountId,
        label: safeLabel,
        provider: account.provider,
        ...(poolId !== undefined ? { poolId } : {}),
        windowKind: w.kind,
        action,
        waitMinutes,
        remainingPct,
        message,
      });
    }
  }

  // Include any synthetic fresh transitions whose window wasn't already covered.
  for (const [key, t] of transitionByKey.entries()) {
    if (coveredKeys.has(key)) continue;
    if (!VALID_PROVIDERS.has(t.provider) || !VALID_WINDOW_KINDS.has(t.kind)) continue;
    const safeAccountId = sanitizeSafeAccountId(t.accountId, t.provider, ctx);
    const safeLabel = sanitizeSafeAccountLabel(t.label, t.provider, ctx);
    const poolId = sanitizeSafePoolId(t.poolId, ctx);
    const scope = formatProviderScope(t.provider, poolId);
    recommendations.push({
      accountId: safeAccountId,
      label: safeLabel,
      provider: t.provider,
      ...(poolId !== undefined ? { poolId } : {}),
      windowKind: t.kind,
      action: "heavy_swarm_open",
      waitMinutes: null,
      remainingPct: round1(Math.max(0, Math.min(100, t.currentRemainingPct))),
      message: scrubWithContext(`Heavy swarm window open now on ${scope} (${safeLabel}).`, ctx),
    });
  }

  recommendations.sort((a, b) => {
    const rankDiff = RECOMMENDATION_ACTION_RANK[a.action] - RECOMMENDATION_ACTION_RANK[b.action];
    if (rankDiff !== 0) return rankDiff;
    if (a.action === "wait_for_reset") {
      const aWait = a.waitMinutes ?? Number.POSITIVE_INFINITY;
      const bWait = b.waitMinutes ?? Number.POSITIVE_INFINITY;
      if (aWait !== bWait) return aWait - bWait;
    } else if (b.remainingPct !== a.remainingPct) {
      return b.remainingPct - a.remainingPct;
    }
    const idCmp = a.accountId.localeCompare(b.accountId);
    if (idCmp !== 0) return idCmp;
    return a.windowKind.localeCompare(b.windowKind);
  });

  return recommendations.slice(0, MAX_AUTOPILOT_RECOMMENDATIONS);
}

function countLedgerEntriesStreaming(store: HeadraceStore): number {
  let count = 0;
  for (const _entry of store.iterateLedgerEntries()) {
    count += 1;
  }
  return count;
}

interface GateEvaluation {
  totalLedgerEntries: number;
  newLedgerSamples: number;
  eligiblePairs: number;
  proposedUpdates: number;
  maxObservedDriftPct: number;
  driftBlockedPairs: number;
  cooldownRemainingMinutes: number;
  outcome: AutopilotCalibrationOutcome;
}

function evaluateCalibrationGates(
  store: HeadraceStore,
  doc: AutopilotDocument,
  nowMs: number,
  dryRun: boolean,
): GateEvaluation {
  const { config, state } = doc;
  const totalLedgerEntries = countLedgerEntriesStreaming(store);
  const newLedgerSamples =
    totalLedgerEntries < state.lastCalibratedLedgerCount
      ? totalLedgerEntries
      : Math.max(0, totalLedgerEntries - state.lastCalibratedLedgerCount);

  const report = computeStoreCalibration(store, { nowMs });
  const pendingUpdates = report.entries.filter((e) => e.eligible && !e.alreadyApplied);

  let maxObservedDriftPct = 0;
  let driftBlockedPairs = 0;
  for (const entry of pendingUpdates) {
    const driftPct = round2(Math.abs(entry.deltaFromCurrent) * 100);
    if (driftPct > maxObservedDriftPct) maxObservedDriftPct = driftPct;
    if (driftPct > config.maxAutoDriftPct) driftBlockedPairs += 1;
  }

  let cooldownRemainingMinutes = 0;
  if (state.lastCalibratedAt !== null) {
    const lastCalMs = Date.parse(state.lastCalibratedAt);
    const cooldownMs = config.calibrateCooldownHours * HOUR_MS;
    if (Number.isFinite(lastCalMs) && nowMs - lastCalMs < cooldownMs) {
      cooldownRemainingMinutes = Math.max(
        1,
        Math.ceil((cooldownMs - (nowMs - lastCalMs)) / MINUTE_MS),
      );
    }
  }

  // Strictly enforce gates in exact order:
  // 1. disabled -> 2. cooldown -> 3. insufficient samples -> 4. no updates -> 5. drift guard -> 6. dry_run -> 7. applied
  let outcome: AutopilotCalibrationOutcome;
  if (!config.autoCalibrateEnabled) {
    outcome = "skipped_disabled";
  } else if (cooldownRemainingMinutes > 0) {
    outcome = "skipped_cooldown";
  } else if (newLedgerSamples < config.minNewLedgerSamples) {
    outcome = "skipped_insufficient_samples";
  } else if (pendingUpdates.length === 0) {
    outcome = "skipped_no_updates";
  } else if (driftBlockedPairs > 0) {
    outcome = "skipped_drift_guard";
  } else if (dryRun) {
    outcome = "dry_run_ready";
  } else {
    outcome = "applied";
  }

  return {
    totalLedgerEntries,
    newLedgerSamples,
    eligiblePairs: report.summary.eligiblePairs,
    proposedUpdates: pendingUpdates.length,
    maxObservedDriftPct: round2(maxObservedDriftPct),
    driftBlockedPairs,
    cooldownRemainingMinutes,
    outcome,
  };
}

/**
 * Pure read-only preview of what the next autopilot calibration evaluation would do.
 */
export function computeAutopilotCalibrationPreview(
  store: HeadraceStore,
  doc: AutopilotDocument,
  opts?: { nowMs?: number },
): AutopilotCalibrationPreview {
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const gate = evaluateCalibrationGates(store, doc, nowMs, true);
  return {
    totalLedgerEntries: gate.totalLedgerEntries,
    newLedgerSamples: gate.newLedgerSamples,
    minNewLedgerSamples: doc.config.minNewLedgerSamples,
    eligiblePairs: gate.eligiblePairs,
    proposedUpdates: gate.proposedUpdates,
    maxObservedDriftPct: gate.maxObservedDriftPct,
    driftBlockedPairs: gate.driftBlockedPairs,
    nextOutcome: gate.outcome,
    cooldownRemainingMinutes: gate.cooldownRemainingMinutes,
  };
}

/**
 * Evaluates a single Quota-Reset Autopilot & Auto-Calibration tick.
 * - ZERO external LLM calls.
 * - When `dryRun === true`: strictly read-only (zero disk writes, zero vault lock).
 * - When `dryRun !== true`: holds `"autopilot"` vault lock (lock order `"autopilot"` -> `"eval-observations"`),
 *   enforces fail-closed `maxAutoDriftPct` guard, persists `autopilot.json` atomically (`0600`),
 *   updates `lastWindowSnapshot` (capped 128), appends reset transitions (capped 25) when `resetAlertsEnabled`,
 *   and appends an `"autopilot"` audit entry when calibration is applied.
 */
export async function evaluateAutopilotTick(
  store: HeadraceStore,
  accounts: readonly AccountRecord[],
  opts?: { dryRun?: boolean; nowMs?: number; homeDir?: string },
): Promise<AutopilotTickResult> {
  const dryRun = opts?.dryRun === true;
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const capturedAt = new Date(nowMs).toISOString();
  const effectiveHome = opts?.homeDir ?? store.homeDir;

  assertNotSymlink(store.homeDir);
  assertNotRegularViolation(store.autopilotPath);

  const runCore = async (): Promise<AutopilotTickResult> => {
    const doc = loadAutopilotDocument(store, effectiveHome);
    const { config, state: prevState } = doc;

    const nextSnapshot = captureQuotaWindowSnapshot(accounts, nowMs, effectiveHome);
    const detectedTransitions = detectQuotaResetTransitions(
      prevState.lastWindowSnapshot,
      nextSnapshot,
      { nowMs, homeDir: effectiveHome },
    );
    const recommendations = buildResetWindowRecommendations(
      accounts,
      detectedTransitions,
      nowMs,
      effectiveHome,
    );

    const gate = evaluateCalibrationGates(store, doc, nowMs, dryRun);

    if (dryRun) {
      return projectSafeAutopilotResult(
        {
          capturedAt,
          dryRun: true,
          config,
          state: prevState,
          resetTransitions: detectedTransitions,
          recommendations,
          calibrationOutcome: gate.outcome,
          newLedgerSamples: gate.newLedgerSamples,
          appliedCount: 0,
          maxObservedDriftPct: gate.maxObservedDriftPct,
          driftBlockedPairs: gate.driftBlockedPairs,
          proposedUpdatesCount: gate.proposedUpdates,
          totalLedgerEntries: gate.totalLedgerEntries,
        },
        effectiveHome,
      );
    }

    let appliedCount = 0;
    let finalOutcome: AutopilotCalibrationOutcome = gate.outcome;
    let finalMaxObservedDriftPct = gate.maxObservedDriftPct;
    let finalDriftBlockedPairs = gate.driftBlockedPairs;
    let finalProposedUpdates = gate.proposedUpdates;

    if (gate.outcome === "applied") {
      // Lock hierarchy strictly maintained: "autopilot" (already held) -> "eval-observations".
      const applyRes = await applyStoreCalibration(store, {
        mode: "merge",
        dryRun: false,
        nowMs,
        maxAutoDriftPct: config.maxAutoDriftPct,
      });

      if (applyRes.blockedByDriftGuard) {
        finalOutcome = "skipped_drift_guard";
        appliedCount = 0;
        finalDriftBlockedPairs = applyRes.driftBlockedPairs ?? 1;
        finalMaxObservedDriftPct = applyRes.maxObservedDriftPct ?? gate.maxObservedDriftPct;
        finalProposedUpdates = applyRes.report.summary.proposedUpdates;
      } else if (applyRes.applied) {
        appliedCount = applyRes.appliedCount;
        finalMaxObservedDriftPct = applyRes.maxObservedDriftPct ?? gate.maxObservedDriftPct;
        finalDriftBlockedPairs = 0;

        store.appendAudit({
          timestamp: capturedAt,
          kind: "autopilot",
          summary: `Autopilot applied empirical model calibration: ${appliedCount} pair(s) updated (${gate.newLedgerSamples} new ledger sample(s), max drift ${finalMaxObservedDriftPct.toFixed(1)}%).`,
          payload: {
            action: "auto_calibrate",
            outcome: "applied",
            appliedCount,
            newLedgerSamples: gate.newLedgerSamples,
            totalLedgerEntries: gate.totalLedgerEntries,
            maxObservedDriftPct: finalMaxObservedDriftPct,
            maxAutoDriftPct: config.maxAutoDriftPct,
            resetTransitionsDetected: detectedTransitions.length,
          },
        });
      } else {
        finalOutcome = "skipped_no_updates";
        appliedCount = 0;
        finalDriftBlockedPairs = 0;
      }
    }

    const nextRecentTransitions =
      config.resetAlertsEnabled && detectedTransitions.length > 0
        ? [...detectedTransitions, ...prevState.recentResetTransitions].slice(
            0,
            MAX_AUTOPILOT_RECENT_TRANSITIONS,
          )
        : prevState.recentResetTransitions.slice(0, MAX_AUTOPILOT_RECENT_TRANSITIONS);

    const nextState: AutopilotPersistedState = {
      schemaVersion: 1,
      lastTickAt: capturedAt,
      lastCalibratedAt: finalOutcome === "applied" ? capturedAt : prevState.lastCalibratedAt,
      lastCalibratedLedgerCount:
        finalOutcome === "applied" ? gate.totalLedgerEntries : prevState.lastCalibratedLedgerCount,
      lastCalibrationAppliedCount:
        finalOutcome === "applied" ? appliedCount : prevState.lastCalibrationAppliedCount,
      lastCalibrationOutcome: finalOutcome,
      ...(finalOutcome === "skipped_drift_guard" && finalDriftBlockedPairs > 0
        ? { lastDriftBlockedPairs: finalDriftBlockedPairs }
        : {}),
      recentResetTransitions: nextRecentTransitions,
      lastWindowSnapshot: nextSnapshot,
    };

    const nextDoc: AutopilotDocument = {
      schemaVersion: 1,
      config,
      state: nextState,
    };
    writeJsonAtomic(store.autopilotPath, nextDoc);

    return projectSafeAutopilotResult(
      {
        capturedAt,
        dryRun: false,
        config,
        state: nextState,
        resetTransitions: detectedTransitions,
        recommendations,
        calibrationOutcome: finalOutcome,
        newLedgerSamples: gate.newLedgerSamples,
        appliedCount,
        maxObservedDriftPct: finalMaxObservedDriftPct,
        driftBlockedPairs: finalDriftBlockedPairs,
        proposedUpdatesCount: finalProposedUpdates,
        totalLedgerEntries: gate.totalLedgerEntries,
      },
      effectiveHome,
    );
  };

  if (dryRun) {
    return runCore();
  }

  store.initDirs();
  return withVaultLock(
    store.locksDir,
    AUTOPILOT_LOCK_KEY,
    async () => {
      assertNotSymlink(store.homeDir);
      assertNotRegularViolation(store.autopilotPath);
      return runCore();
    },
    { timeoutMs: AUTOPILOT_LOCK_TIMEOUT_MS },
  );
}

/**
 * Zero-PII, ANSI-free human-readable formatter for `headrace autopilot [status|set|run|reset]`.
 */
export function formatAutopilotStatus(
  input: AutopilotStatusDisplayInput,
  homeDir?: string,
): string {
  const ctx = buildScrubContext(homeDir);
  const safeDoc = projectSafeAutopilotDocument(
    { schemaVersion: 1, config: input.config, state: input.state },
    homeDir,
  );
  const safeRecs = projectSafeResetRecommendations(input.recommendations, homeDir);
  const safeTransitions = sanitizeResetTransitions(
    input.resetTransitions ?? safeDoc.state.recentResetTransitions,
    ctx,
  );
  const { config, state } = safeDoc;

  const modeBadge = input.dryRun ? " (DRY RUN)" : "";
  const lines: string[] = [
    `HEADRACE QUOTA-RESET AUTOPILOT${modeBadge}`,
    `Auto-Calibrate: ${config.autoCalibrateEnabled ? "ON" : "OFF"} | Reset Alerts: ${config.resetAlertsEnabled ? "ON" : "OFF"} | Min Samples: ${config.minNewLedgerSamples} | Cooldown: ${config.calibrateCooldownHours}h | Max Drift: ${config.maxAutoDriftPct}%`,
  ];

  const outcome = input.calibrationOutcome ?? state.lastCalibrationOutcome;
  const lastTickLabel = state.lastTickAt ?? "never";
  const lastCalLabel = state.lastCalibratedAt ?? "never";
  lines.push(
    `Outcome: ${outcome} | Last Tick: ${lastTickLabel} | Last Calibrated: ${lastCalLabel} (applied: ${input.appliedCount ?? state.lastCalibrationAppliedCount})`,
  );

  const safePreview = projectSafeAutopilotCalibrationPreview(input.calibrationPreview);
  if (safePreview) {
    lines.push(
      `Calibration Preview: next=${safePreview.nextOutcome} | newSamples=${safePreview.newLedgerSamples}/${safePreview.minNewLedgerSamples} (ledger=${safePreview.totalLedgerEntries}) | proposed=${safePreview.proposedUpdates} | maxDrift=${safePreview.maxObservedDriftPct}% (blocked=${safePreview.driftBlockedPairs})${safePreview.cooldownRemainingMinutes > 0 ? ` | cooldown=${safePreview.cooldownRemainingMinutes}m` : ""}`,
    );
  } else if (typeof input.newLedgerSamples === "number") {
    const driftNote =
      typeof input.maxObservedDriftPct === "number"
        ? ` | maxDrift=${input.maxObservedDriftPct}%`
        : "";
    lines.push(
      `Tick Summary: newSamples=${input.newLedgerSamples}/${config.minNewLedgerSamples} | applied=${input.appliedCount ?? 0}${driftNote}`,
    );
  }

  if (state.lastDriftBlockedPairs && state.lastDriftBlockedPairs > 0) {
    lines.push(
      `Drift Guard: ${state.lastDriftBlockedPairs} pair(s) exceeded maxAutoDriftPct (${config.maxAutoDriftPct}%) and were held back.`,
    );
  }

  const actionableRecs = safeRecs.filter((r) => r.action !== "normal");
  const normalCount = safeRecs.length - actionableRecs.length;
  if (actionableRecs.length > 0) {
    lines.push("Reset-Window Recommendations:");
    for (const rec of actionableRecs) {
      const tag = rec.action === "heavy_swarm_open" ? "OPEN" : "WAIT";
      lines.push(`  - [${tag}] ${scrubWithContext(rec.message, ctx)}`);
    }
    if (normalCount > 0) {
      lines.push(`  (${normalCount} other quota window(s) in normal range)`);
    }
  } else if (safeRecs.length > 0) {
    lines.push(`Reset-Window Recommendations: ${safeRecs.length} window(s) in normal range.`);
  } else {
    lines.push("Reset-Window Recommendations: none (no active subscription windows observed).");
  }

  if (safeTransitions.length > 0) {
    lines.push(`Recent Reset Transitions (${safeTransitions.length}):`);
    for (const t of safeTransitions.slice(0, 5)) {
      lines.push(
        `  - ${t.detectedAt} ${formatProviderScope(t.provider, t.poolId)} ${t.kind} (${t.label}): ${t.previousRemainingPct}% -> ${t.currentRemainingPct}% [${t.reason}]`,
      );
    }
  }

  return lines.map((line) => scrubWithContext(line, ctx)).join("\n");
}
