import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lookupModelSpec } from "./benchmarks.js";
import { evaluateGuardrails } from "./guardrails.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { normalizePlanGroup, parseVirtualModelAlias } from "./poolOps.js";
import {
  BUILTIN_ROUTING_PROFILES,
  CANONICAL_TASK_CLASSES,
  ProfileValidationError,
  applyProfileToRoutingRequest,
  assertSafeProfileId,
} from "./profiles.js";
import { QuotaReservationBook, TASK_WEIGHT_RESERVATION_FRACTIONS } from "./quotaReservation.js";
import { filterWindowsForPool, hasPoolScopedQuota, normalizePoolId } from "./quotaWindow.js";
import { type RouterOptions, routeTask } from "./router.js";
import type {
  AccountBillingKind,
  AccountRecord,
  AccountTrajectoryForecast,
  EmpiricalObservation,
  GuardrailCurrentSpend,
  GuardrailEvaluationResult,
  GuardrailsConfig,
  ModelFamily,
  ModelSpec,
  ProviderKind,
  QuotaWindowKind,
  RoutingPreset,
  RoutingProfile,
  RoutingRequest,
  TaskClass,
  TaskWeight,
  TrustTier,
} from "./types.js";

export const MAX_BATCH_ITEMS = 100;
export const MAX_BATCH_PROMPT_CHARS = 16_000;
export const MAX_BATCH_SYSTEM_PROMPT_CHARS = 4_000;
export const MAX_BATCH_CONCURRENCY = 16;
export const DEFAULT_BATCH_CONCURRENCY = 4;
export const DEFAULT_ITEM_TIMEOUT_SEC = 120;
export const MAX_ITEM_TIMEOUT_SEC = 600;
export const MAX_BATCH_BYTES = 512 * 1024;
export const MAX_BATCH_OUTPUT_BYTES = 64 * 1024;
export const BATCH_MAX_TOKENS_MIN = 1;
export const BATCH_MAX_TOKENS_MAX = 128_000;

export const SAFE_BATCH_ITEM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SAFE_KEY_DISPLAY_RE = /^[a-zA-Z0-9_.-]{1,40}$/;

export type BatchTrafficClass = "background" | "swarm";

export const VALID_BATCH_TRAFFIC_CLASSES: ReadonlySet<BatchTrafficClass> = new Set([
  "background",
  "swarm",
]);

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

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "outpath",
  "headracehome",
  "scanroots",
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

const ALLOWED_BATCH_REQUEST_KEYS = new Set([
  "items",
  "defaults",
  "maxConcurrency",
  "trafficClass",
  "timeoutSec",
  "failFast",
  "dryRun",
  "stream",
]);

const ALLOWED_BATCH_DEFAULTS_KEYS = new Set([
  "taskClass",
  "preset",
  "weight",
  "profile",
  "model",
  "trustTier",
  "requireZeroDataRetention",
  "maxTokens",
  "systemPrompt",
]);

const ALLOWED_BATCH_ITEM_KEYS = new Set([
  "id",
  "prompt",
  "systemPrompt",
  "taskClass",
  "preset",
  "weight",
  "profile",
  "model",
  "trustTier",
  "requireZeroDataRetention",
  "maxTokens",
]);

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)]+/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)]+/gi;
const PRIVATE_OR_TEMP_PATH_REGEX =
  /(?:\/private\/[^\s"'`:,;<>|()[\]{}]+|(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|()[\]{}]+)/gi;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{3,}/gi;

// Unanchored distinct secret prefixes + boundary-anchored short prefixes.
const HEADRACE_TOKEN_REGEX = /(?:(?<![A-Za-z0-9])hr_|hrgw_)[A-Za-z0-9._-]+/gi;
const SECRET_PREFIX_TOKEN_REGEX =
  /(?:(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9._-]+|(?:sk|rk|pk)_[A-Za-z0-9._-]+|hf_[A-Za-z0-9._-]+)|xox[baprs]-[A-Za-z0-9._-]+|xai-[A-Za-z0-9._-]+|gsk_[A-Za-z0-9._-]+|ya29\.[A-Za-z0-9._-]+)/gi;
const GH_TOKEN_REGEX = /(?:(?<![A-Za-z0-9])gh[pousr]_|github_pat_)[A-Za-z0-9_-]+/gi;
const GOOGLE_KEY_REGEX = /AIza[0-9A-Za-z_-]{4,}/g;
const AWS_KEY_REGEX = /(?:AKIA|ASIA)[0-9A-Z]{6,}/g;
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
const EMAIL_CHECK_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_BATCH_WORDS = new Set([
  "headrace",
  "batch",
  "plan",
  "run",
  "item",
  "items",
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
  "profile",
  "profiles",
  "balanced",
  "drain",
  "quality",
  "conserve",
  "cost",
  "light",
  "medium",
  "heavy",
  "public",
  "private",
  "regulated",
  "background",
  "swarm",
  "planned",
  "completed",
  "failed",
  "timed_out",
  "dry_run",
  "unroutable",
  "blocked",
  "skipped",
  "guardrail",
  "headroom",
  "cancelled",
  "partial",
  "summary",
  "start",
  "account",
  "accounts",
  "pool",
  "pools",
  "quota",
  "subscription",
  "credits",
  "payg",
  "free",
  "admin",
  "root",
  "user",
  "home",
  "default",
  "unknown",
  "redacted",
  "supplied",
  "none",
]);

export class BatchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BatchValidationError";
  }
}

export type BatchPlanItemStatus =
  | "planned"
  | "unroutable"
  | "blocked_guardrail"
  | "blocked_headroom";

export type BatchItemResultStatus =
  | "completed"
  | "failed"
  | "timed_out"
  | "dry_run"
  | "unroutable"
  | "skipped_guardrail"
  | "skipped_headroom"
  | "skipped_fail_fast"
  | "cancelled";

export type BatchRunStatus =
  | "completed"
  | "partial"
  | "failed"
  | "dry_run"
  | "blocked_headroom"
  | "blocked_guardrail"
  | "cancelled";

export interface BatchItemDefaults {
  taskClass?: TaskClass;
  preset?: RoutingPreset;
  weight?: TaskWeight;
  profile?: string;
  model?: string;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  maxTokens?: number;
  systemPrompt?: string;
}

export type BatchRequestDefaults = BatchItemDefaults;

export interface ParsedBatchInputDocument {
  items: BatchItemInput[];
  defaults?: BatchRequestDefaults;
  maxConcurrency?: number;
  trafficClass?: BatchTrafficClass;
  timeoutSec?: number;
  failFast?: boolean;
  dryRun?: boolean;
  stream?: boolean;
}

export interface BatchItemInput {
  id: string;
  index: number;
  prompt: string;
  systemPrompt?: string;
  taskClass?: TaskClass;
  preset?: RoutingPreset;
  weight?: TaskWeight;
  profile?: string;
  model?: string;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  maxTokens?: number;
}

export interface BatchRequest {
  items: BatchItemInput[];
  defaults?: BatchItemDefaults;
  maxConcurrency: number;
  trafficClass: BatchTrafficClass;
  timeoutSec: number;
  failFast: boolean;
  dryRun: boolean;
  stream: boolean;
}

export interface BatchHeadroomSignal {
  admitted: boolean;
  reasons: string[];
  snapshot?: {
    cpuCount?: number;
    loadPerCpu?: number;
    loadAvg1m?: number;
    freeMemoryFraction?: number;
    memoryFreePercent?: number;
    swapUsedFraction?: number;
    swapUsedPercent?: number;
    freeMemMb?: number;
    freeDiskGb?: number;
  };
}

export interface BatchPlanItem {
  index: number;
  id: string;
  status: BatchPlanItemStatus;
  taskClass: TaskClass;
  preset: RoutingPreset;
  weight: TaskWeight;
  trustTier: TrustTier;
  requireZeroDataRetention: boolean;
  profile?: string;
  requestedModel?: string;
  accountId?: string;
  accountLabel?: string;
  planGroup?: string;
  poolId?: string;
  provider?: ProviderKind;
  family?: ModelFamily;
  modelId?: string;
  billingKind?: AccountBillingKind;
  score?: number;
  estimatedUsd: number;
  estimatedAvoidedPaygUsd: number;
  reason?: string;
}

export interface BatchPlanGroupSummary {
  planGroup: string;
  memberAccountIds: string[];
  concurrencyCap: number;
  plannedItems: number;
}

export interface BatchPlanReport {
  schemaVersion: 1;
  plannedAt: string;
  totalItems: number;
  plannedCount: number;
  unroutableCount: number;
  blockedGuardrailCount: number;
  blockedHeadroomCount: number;
  requestedConcurrency: number;
  effectiveConcurrency: number;
  trafficClass: BatchTrafficClass;
  headroomBlocked: boolean;
  headroomThrottled: boolean;
  headroomReasons: string[];
  guardrailBlocked: boolean;
  guardrailSummary?: string;
  totalEstimatedUsd: number;
  totalEstimatedAvoidedPaygUsd: number;
  planGroups: BatchPlanGroupSummary[];
  planItems: BatchPlanItem[];
  advisories: string[];
}

export interface BatchItemUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface BatchItemResult {
  type: "item";
  index: number;
  id: string;
  status: BatchItemResultStatus;
  taskClass: TaskClass;
  weight: TaskWeight;
  accountId?: string;
  accountLabel?: string;
  provider?: ProviderKind;
  family?: ModelFamily;
  modelId?: string;
  poolId?: string;
  planGroup?: string;
  billingKind?: AccountBillingKind;
  latencyMs: number;
  queueWaitMs: number;
  usage: BatchItemUsage;
  estimatedUsd: number;
  estimatedAvoidedPaygUsd: number;
  output?: string;
  outputTruncated?: boolean;
  error?: string;
}

export interface BatchStreamStartEvent {
  type: "start";
  schemaVersion: 1;
  batchId: string;
  startedAt: string;
  totalItems: number;
  requestedConcurrency: number;
  effectiveConcurrency: number;
  trafficClass: BatchTrafficClass;
  dryRun: boolean;
}

export interface BatchRunSummary {
  type: "summary";
  schemaVersion: 1;
  batchId: string;
  status: BatchRunStatus;
  dryRun: boolean;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  totalItems: number;
  completedCount: number;
  failedCount: number;
  timedOutCount: number;
  dryRunCount: number;
  unroutableCount: number;
  skippedGuardrailCount: number;
  skippedHeadroomCount: number;
  skippedFailFastCount: number;
  cancelledCount: number;
  requestedConcurrency: number;
  effectiveConcurrency: number;
  trafficClass: BatchTrafficClass;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  totalEstimatedUsd: number;
  totalEstimatedAvoidedPaygUsd: number;
  advisories: string[];
}

export interface BatchRunResponse {
  schemaVersion: 1;
  batchId: string;
  plan: BatchPlanReport;
  results: BatchItemResult[];
  summary: BatchRunSummary;
}

export interface PlanGroupCapEntry {
  planGroup: string;
  memberAccountIds: string[];
  concurrencyCap: number;
}

export interface BatchResolvedItemRouting {
  routingRequest: RoutingRequest;
  taskClass: TaskClass;
  preset: RoutingPreset;
  weight: TaskWeight;
  trustTier: TrustTier;
  requireZeroDataRetention: boolean;
  profileId?: string;
  requestedModel?: string;
  systemPrompt?: string;
  maxTokens?: number;
}

export interface PlanBatchExecutionOptions {
  accounts: readonly AccountRecord[];
  request: BatchRequest;
  nowMs?: number;
  homeDir?: string;
  headroom?: BatchHeadroomSignal;
  guardrailsConfig?: GuardrailsConfig;
  currentSpend?: GuardrailCurrentSpend;
  guardrailEvaluation?: GuardrailEvaluationResult;
  resolveProfile?: (id: string) => RoutingProfile | null;
  quotaReservations?: QuotaReservationBook;
  trajectories?: Record<string, AccountTrajectoryForecast>;
  observations?: EmpiricalObservation[];
  customModelCatalog?: Record<string, ModelSpec>;
  customBenchmarkPriors?: Record<string, Partial<Record<TaskClass, number>>>;
  providerHealthMultipliers?: Partial<Record<ProviderKind, number>>;
  respectPlanLimits?: boolean;
  planGroupConcurrencyCaps?: Record<string, number>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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
    .filter((u) => u.length >= 3 && !RESERVED_BATCH_WORDS.has(u.toLowerCase()))
    .sort((a, b) => b.length - a.length);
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
 * Linear-time O(n) stripper for all 7-bit ANSI (CSI, OSC, DCS, SOS, PM, APC, Fe ESC),
 * 8-bit C1 (`0x80..0x9f`), and C0/DEL control characters.
 */
function stripBatchAnsiAndControlChars(raw: string, preserveNewlines = false): string {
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
      // 8-bit C1 OSC / DCS / SOS / PM / APC terminated by BEL, 8-bit ST, or ESC \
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
      if (preserveNewlines && code === 0x0a) {
        out += "\n";
      } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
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

function scrubBatchTextCore(raw: string, homeDir: string, preserveNewlines: boolean): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripBatchAnsiAndControlChars(raw, preserveNewlines);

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

  const homeVariants = [
    ...new Set(
      [
        homeDir,
        path.resolve(homeDir),
        safeRealpathSync(homeDir),
        os.homedir(),
        path.resolve(os.homedir()),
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
    .replace(PRIVATE_OR_TEMP_PATH_REGEX, "<redacted-path>");

  out = redactPotentialSecrets(out)
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(SECRET_PREFIX_TOKEN_REGEX, "[REDACTED]")
    .replace(GH_TOKEN_REGEX, "[REDACTED]")
    .replace(GLPAT_TOKEN_REGEX, "[REDACTED]")
    .replace(GOOGLE_KEY_REGEX, "[REDACTED]")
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

  if (preserveNewlines) {
    return out
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
      .join("\n")
      .trim();
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Scrubs ANSI/C1/C0 control sequences, host paths (`/Users/*`, `/home/*`, `/private/*`,
 * `file://`, `C:\Users\*`, `/tmp/*`, `/var/folders/*`), host OS usernames, emails, UUIDs,
 * unanchored distinct secret prefixes, boundary-anchored short prefixes, opaque IDs, and
 * unanchored 32+ hex tokens from batch telemetry, errors, and summaries.
 */
export function scrubBatchText(raw: string, homeDir = os.homedir()): string {
  return scrubBatchTextCore(raw, homeDir, false);
}

/**
 * Scrubs multi-line model output while preserving semantic newlines.
 */
export function scrubBatchOutputText(raw: string, homeDir = os.homedir()): string {
  return scrubBatchTextCore(raw, homeDir, true);
}

/**
 * Masks potentially sensitive, secret-like, UUID, 32-hex, or host-username keys
 * to `"supplied"` before embedding key names into HTTP 400 / validation errors.
 */
export function maskBatchKeyForError(rawKey: string, homeDir = os.homedir()): string {
  if (
    typeof rawKey !== "string" ||
    !SAFE_KEY_DISPLAY_RE.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_CHECK_REGEX.test(rawKey) ||
    HEX_CHECK_REGEX.test(rawKey) ||
    UUID_CHECK_REGEX.test(rawKey) ||
    EMAIL_CHECK_REGEX.test(rawKey) ||
    redactPotentialSecrets(rawKey) !== rawKey ||
    containsHostOsUsername(rawKey, homeDir) ||
    scrubBatchText(rawKey, homeDir) !== rawKey
  ) {
    return "supplied";
  }
  return `'${rawKey}'`;
}

function assertObjectKeysAllowed(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  contextLabel: string,
  homeDir: string,
): void {
  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new BatchValidationError(
        `Forbidden prototype key ${maskBatchKeyForError(key, homeDir)} in ${contextLabel}.`,
      );
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      throw new BatchValidationError(
        `Forbidden host-path field ${maskBatchKeyForError(key, homeDir)} in ${contextLabel}.`,
      );
    }
    if (FORBIDDEN_EXEC_KEYS.has(lower)) {
      throw new BatchValidationError(
        `Forbidden execution field ${maskBatchKeyForError(key, homeDir)} in ${contextLabel}.`,
      );
    }
    if (!allowed.has(key)) {
      throw new BatchValidationError(
        `Unknown field ${maskBatchKeyForError(key, homeDir)} in ${contextLabel}.`,
      );
    }
  }
}

/**
 * Validates a batch item identifier slug.
 * Enforces `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/` and rejects prototype keys,
 * traversal segments, secrets, opaque IDs, UUIDs, 32+ hex tokens, emails, and
 * host OS usernames.
 */
export function assertSafeBatchItemId(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || raw !== raw.trim()) {
    throw new BatchValidationError(
      "Invalid batch item 'id': expected a trimmed slug matching /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.",
    );
  }
  const lower = raw.toLowerCase();
  if (
    !SAFE_BATCH_ITEM_ID_RE.test(raw) ||
    raw === "." ||
    raw === ".." ||
    raw.includes("..") ||
    FORBIDDEN_PROTO_KEYS.has(raw) ||
    FORBIDDEN_PROTO_KEYS.has(lower) ||
    SECRET_CHECK_REGEX.test(raw) ||
    HEX_CHECK_REGEX.test(raw) ||
    UUID_CHECK_REGEX.test(raw) ||
    EMAIL_CHECK_REGEX.test(raw) ||
    redactPotentialSecrets(raw) !== raw ||
    containsHostOsUsername(raw, homeDir)
  ) {
    throw new BatchValidationError(
      "Invalid batch item 'id': must be a safe slug without secrets, UUIDs, 32-hex tokens, paths, or host usernames.",
    );
  }
  return raw;
}

function validateSafeModelField(raw: unknown, fieldPath: string, homeDir: string): string {
  if (typeof raw !== "string" || raw !== raw.trim() || !raw) {
    throw new BatchValidationError(`Field '${fieldPath}' must be a trimmed non-empty model ID.`);
  }
  const lower = raw.toLowerCase();
  if (
    !SAFE_MODEL_ID_RE.test(raw) ||
    raw.includes("..") ||
    raw.includes("//") ||
    raw.includes("@") ||
    raw.includes("\\") ||
    FORBIDDEN_PROTO_KEYS.has(lower) ||
    SECRET_CHECK_REGEX.test(raw) ||
    HEX_CHECK_REGEX.test(raw) ||
    UUID_CHECK_REGEX.test(raw) ||
    redactPotentialSecrets(raw) !== raw ||
    containsHostOsUsername(raw, homeDir)
  ) {
    throw new BatchValidationError(
      `Invalid '${fieldPath}': must be a safe model slug without paths, secrets, UUIDs, or host usernames.`,
    );
  }
  try {
    parseVirtualModelAlias(raw);
  } catch (err) {
    throw new BatchValidationError(
      scrubBatchText(err instanceof Error ? err.message : `Invalid '${fieldPath}'.`, homeDir) ||
        `Invalid '${fieldPath}'.`,
    );
  }
  return raw;
}

function validateOptionalRoutingFields(
  raw: Record<string, unknown>,
  fieldPrefix: string,
  homeDir: string,
): BatchItemDefaults {
  const out: BatchItemDefaults = {};

  if (raw.taskClass !== undefined) {
    if (typeof raw.taskClass !== "string" || !VALID_TASK_CLASSES.has(raw.taskClass as TaskClass)) {
      throw new BatchValidationError(
        `Invalid '${fieldPrefix}taskClass'. Expected one of: ${CANONICAL_TASK_CLASSES.join(", ")}.`,
      );
    }
    out.taskClass = raw.taskClass as TaskClass;
  }

  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !VALID_PRESETS.has(raw.preset as RoutingPreset)) {
      throw new BatchValidationError(
        `Invalid '${fieldPrefix}preset'. Expected one of: ${[...VALID_PRESETS].join(", ")}.`,
      );
    }
    out.preset = raw.preset as RoutingPreset;
  }

  if (raw.weight !== undefined) {
    if (typeof raw.weight !== "string" || !VALID_WEIGHTS.has(raw.weight as TaskWeight)) {
      throw new BatchValidationError(
        `Invalid '${fieldPrefix}weight'. Expected one of: ${[...VALID_WEIGHTS].join(", ")}.`,
      );
    }
    out.weight = raw.weight as TaskWeight;
  }

  if (raw.profile !== undefined) {
    if (typeof raw.profile !== "string") {
      throw new BatchValidationError(`Field '${fieldPrefix}profile' must be a string.`);
    }
    try {
      out.profile = assertSafeProfileId(raw.profile, homeDir);
    } catch (err) {
      throw new BatchValidationError(
        scrubBatchText(
          err instanceof Error ? err.message : `Invalid '${fieldPrefix}profile'.`,
          homeDir,
        ) || `Invalid '${fieldPrefix}profile'.`,
      );
    }
  }

  if (raw.model !== undefined) {
    out.model = validateSafeModelField(raw.model, `${fieldPrefix}model`, homeDir);
  }

  if (raw.trustTier !== undefined) {
    if (typeof raw.trustTier !== "string" || !VALID_TRUST_TIERS.has(raw.trustTier as TrustTier)) {
      throw new BatchValidationError(
        `Invalid '${fieldPrefix}trustTier'. Expected one of: ${[...VALID_TRUST_TIERS].join(", ")}.`,
      );
    }
    out.trustTier = raw.trustTier as TrustTier;
  }

  if (raw.requireZeroDataRetention !== undefined) {
    if (typeof raw.requireZeroDataRetention !== "boolean") {
      throw new BatchValidationError(
        `Field '${fieldPrefix}requireZeroDataRetention' must be a boolean.`,
      );
    }
    out.requireZeroDataRetention = raw.requireZeroDataRetention;
  }

  if (raw.maxTokens !== undefined) {
    if (
      typeof raw.maxTokens !== "number" ||
      !Number.isInteger(raw.maxTokens) ||
      raw.maxTokens < BATCH_MAX_TOKENS_MIN ||
      raw.maxTokens > BATCH_MAX_TOKENS_MAX
    ) {
      throw new BatchValidationError(
        `Field '${fieldPrefix}maxTokens' must be an integer between ${BATCH_MAX_TOKENS_MIN} and ${BATCH_MAX_TOKENS_MAX}.`,
      );
    }
    out.maxTokens = raw.maxTokens;
  }

  if (raw.systemPrompt !== undefined) {
    if (typeof raw.systemPrompt !== "string") {
      throw new BatchValidationError(`Field '${fieldPrefix}systemPrompt' must be a string.`);
    }
    if (raw.systemPrompt.length > MAX_BATCH_SYSTEM_PROMPT_CHARS) {
      throw new BatchValidationError(
        `Field '${fieldPrefix}systemPrompt' exceeds maximum length of ${MAX_BATCH_SYSTEM_PROMPT_CHARS} characters.`,
      );
    }
    const trimmed = raw.systemPrompt.trim();
    if (!trimmed) {
      throw new BatchValidationError(
        `Field '${fieldPrefix}systemPrompt' must be a non-empty string when provided.`,
      );
    }
    out.systemPrompt = trimmed;
  }

  return out;
}

/**
 * Strictly validates a batch execution/plan request payload.
 */
export function validateBatchRequest(raw: unknown, homeDir = os.homedir()): BatchRequest {
  if (!isPlainObject(raw)) {
    throw new BatchValidationError("Batch request must be a plain JSON object.");
  }
  assertObjectKeysAllowed(raw, ALLOWED_BATCH_REQUEST_KEYS, "batch request", homeDir);

  if (!Array.isArray(raw.items)) {
    throw new BatchValidationError("Field 'items' is required and must be a non-empty array.");
  }
  if (raw.items.length === 0) {
    throw new BatchValidationError("Field 'items' must contain at least 1 item.");
  }
  if (raw.items.length > MAX_BATCH_ITEMS) {
    throw new BatchValidationError(
      `Field 'items' exceeds maximum of ${MAX_BATCH_ITEMS} items (got ${raw.items.length}).`,
    );
  }

  let defaults: BatchItemDefaults | undefined;
  if (raw.defaults !== undefined) {
    if (!isPlainObject(raw.defaults)) {
      throw new BatchValidationError("Field 'defaults' must be a plain JSON object.");
    }
    assertObjectKeysAllowed(raw.defaults, ALLOWED_BATCH_DEFAULTS_KEYS, "batch defaults", homeDir);
    const parsedDefaults = validateOptionalRoutingFields(raw.defaults, "defaults.", homeDir);
    if (Object.keys(parsedDefaults).length > 0) {
      defaults = parsedDefaults;
    }
  }

  let maxConcurrency = DEFAULT_BATCH_CONCURRENCY;
  if (raw.maxConcurrency !== undefined) {
    if (
      typeof raw.maxConcurrency !== "number" ||
      !Number.isInteger(raw.maxConcurrency) ||
      raw.maxConcurrency < 1 ||
      raw.maxConcurrency > MAX_BATCH_CONCURRENCY
    ) {
      throw new BatchValidationError(
        `Field 'maxConcurrency' must be an integer between 1 and ${MAX_BATCH_CONCURRENCY}.`,
      );
    }
    maxConcurrency = raw.maxConcurrency;
  }

  let trafficClass: BatchTrafficClass = "background";
  if (raw.trafficClass !== undefined) {
    if (
      typeof raw.trafficClass !== "string" ||
      !VALID_BATCH_TRAFFIC_CLASSES.has(raw.trafficClass as BatchTrafficClass)
    ) {
      throw new BatchValidationError(
        `Invalid 'trafficClass'. Expected one of: ${[...VALID_BATCH_TRAFFIC_CLASSES].join(", ")}.`,
      );
    }
    trafficClass = raw.trafficClass as BatchTrafficClass;
  }

  let timeoutSec = DEFAULT_ITEM_TIMEOUT_SEC;
  if (raw.timeoutSec !== undefined) {
    if (
      typeof raw.timeoutSec !== "number" ||
      !Number.isInteger(raw.timeoutSec) ||
      raw.timeoutSec < 1 ||
      raw.timeoutSec > MAX_ITEM_TIMEOUT_SEC
    ) {
      throw new BatchValidationError(
        `Field 'timeoutSec' must be an integer between 1 and ${MAX_ITEM_TIMEOUT_SEC}.`,
      );
    }
    timeoutSec = raw.timeoutSec;
  }

  let failFast = false;
  if (raw.failFast !== undefined) {
    if (typeof raw.failFast !== "boolean") {
      throw new BatchValidationError("Field 'failFast' must be a boolean.");
    }
    failFast = raw.failFast;
  }

  let dryRun = false;
  if (raw.dryRun !== undefined) {
    if (typeof raw.dryRun !== "boolean") {
      throw new BatchValidationError("Field 'dryRun' must be a boolean.");
    }
    dryRun = raw.dryRun;
  }

  let stream = false;
  if (raw.stream !== undefined) {
    if (typeof raw.stream !== "boolean") {
      throw new BatchValidationError("Field 'stream' must be a boolean.");
    }
    stream = raw.stream;
  }

  // First pass: validate explicit IDs & reserve them so auto-assigned IDs never collide.
  const explicitIds = new Set<string>();
  const validatedRawItems: Array<{
    explicitId?: string;
    prompt: string;
    fields: BatchItemDefaults;
  }> = [];

  let totalPromptBytes = defaults?.systemPrompt
    ? Buffer.byteLength(defaults.systemPrompt, "utf8")
    : 0;

  for (let i = 0; i < raw.items.length; i += 1) {
    const entry = raw.items[i];
    if (!isPlainObject(entry)) {
      throw new BatchValidationError(`Item at index ${i} must be a plain JSON object.`);
    }
    assertObjectKeysAllowed(entry, ALLOWED_BATCH_ITEM_KEYS, `items[${i}]`, homeDir);

    let explicitId: string | undefined;
    if (entry.id !== undefined) {
      if (typeof entry.id !== "string") {
        throw new BatchValidationError(`Field 'items[${i}].id' must be a string.`);
      }
      explicitId = assertSafeBatchItemId(entry.id, homeDir);
      if (explicitIds.has(explicitId)) {
        throw new BatchValidationError(`Duplicate batch item id '${explicitId}'.`);
      }
      explicitIds.add(explicitId);
    }

    if (typeof entry.prompt !== "string") {
      throw new BatchValidationError(
        `Field 'items[${i}].prompt' is required and must be a string.`,
      );
    }
    if (entry.prompt.length > MAX_BATCH_PROMPT_CHARS) {
      throw new BatchValidationError(
        `Field 'items[${i}].prompt' exceeds maximum length of ${MAX_BATCH_PROMPT_CHARS} characters.`,
      );
    }
    const prompt = entry.prompt.trim();
    if (!prompt) {
      throw new BatchValidationError(`Field 'items[${i}].prompt' must be a non-empty string.`);
    }

    const fields = validateOptionalRoutingFields(entry, `items[${i}].`, homeDir);
    totalPromptBytes +=
      Buffer.byteLength(prompt, "utf8") +
      (fields.systemPrompt ? Buffer.byteLength(fields.systemPrompt, "utf8") : 0);
    if (totalPromptBytes > MAX_BATCH_BYTES) {
      throw new BatchValidationError(
        `Total batch prompt payload exceeds ${MAX_BATCH_BYTES}-byte limit.`,
      );
    }

    validatedRawItems.push({ explicitId, prompt, fields });
  }

  // Second pass: assign unique auto IDs ("item-001", "item-002", ...).
  const usedIds = new Set<string>(explicitIds);
  let autoSeq = 1;
  const items: BatchItemInput[] = validatedRawItems.map((entry, index) => {
    let id = entry.explicitId;
    if (!id) {
      while (true) {
        const candidate = `item-${String(autoSeq).padStart(3, "0")}`;
        autoSeq += 1;
        if (!usedIds.has(candidate)) {
          id = candidate;
          usedIds.add(candidate);
          break;
        }
      }
    }
    return {
      id,
      index,
      prompt: entry.prompt,
      ...entry.fields,
    };
  });

  return {
    items,
    ...(defaults ? { defaults } : {}),
    maxConcurrency,
    trafficClass,
    timeoutSec,
    failFast,
    dryRun,
    stream,
  };
}

function maxTrustTier(a?: TrustTier, b?: TrustTier): TrustTier | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return TRUST_TIER_RANK[a] >= TRUST_TIER_RANK[b] ? a : b;
}

function profileEnforcesZdr(profile: RoutingProfile | null | undefined): boolean {
  return profile?.requireZeroDataRetention === true || profile?.trustTier === "regulated";
}

function lookupBuiltinProfile(profileId: string | undefined): RoutingProfile | null {
  if (!profileId) return null;
  return BUILTIN_ROUTING_PROFILES.find((p) => p.id === profileId) ?? null;
}

/**
 * Parses a batch input document from JSONL (one JSON object or plain string prompt per line),
 * a JSON array of items, a single JSON item object, OR a JSON batch-request object
 * (`{ items, defaults?, maxConcurrency?, trafficClass?, timeoutSec?, failFast?, dryRun?, stream? }`),
 * bounded to `MAX_BATCH_BYTES` (512 KiB) and `MAX_BATCH_ITEMS` (100).
 *
 * For JSONL / JSON arrays / single item objects, only `items` is populated; for a JSON
 * batch-request object, validated `defaults` and explicit run options are preserved.
 */
export function parseBatchInputDocument(
  text: string,
  homeDir = os.homedir(),
): ParsedBatchInputDocument {
  if (typeof text !== "string") {
    throw new BatchValidationError("Batch input must be a UTF-8 string.");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_BATCH_BYTES) {
    throw new BatchValidationError(`Batch input exceeds ${MAX_BATCH_BYTES}-byte limit.`);
  }

  const stripped = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const trimmed = stripped.trim();
  if (!trimmed) {
    throw new BatchValidationError("Batch input is empty.");
  }

  const normalizeEntry = (entry: unknown, idxLabel: string): Record<string, unknown> => {
    if (typeof entry === "string") {
      const p = entry.trim();
      if (!p) {
        throw new BatchValidationError(`Empty prompt at ${idxLabel}.`);
      }
      return { prompt: p };
    }
    if (isPlainObject(entry)) {
      return entry;
    }
    throw new BatchValidationError(
      `Invalid batch item at ${idxLabel}: expected a JSON object or non-empty string prompt.`,
    );
  };

  // Try whole-document JSON array or single JSON object first.
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let wholeParsed: unknown;
    let parsedAsWholeJson = false;
    try {
      wholeParsed = JSON.parse(trimmed);
      parsedAsWholeJson = true;
    } catch {
      if (trimmed.startsWith("[")) {
        throw new BatchValidationError("Invalid JSON array in batch input.");
      }
    }

    if (parsedAsWholeJson) {
      if (Array.isArray(wholeParsed)) {
        const rawItems = wholeParsed.map((el, i) => normalizeEntry(el, `index ${i}`));
        return { items: validateBatchRequest({ items: rawItems }, homeDir).items };
      }
      if (isPlainObject(wholeParsed)) {
        if (Object.hasOwn(wholeParsed, "items") && !Object.hasOwn(wholeParsed, "prompt")) {
          assertObjectKeysAllowed(
            wholeParsed,
            ALLOWED_BATCH_REQUEST_KEYS,
            "batch input object",
            homeDir,
          );
          const validated = validateBatchRequest(wholeParsed, homeDir);
          return {
            items: validated.items,
            ...(validated.defaults ? { defaults: validated.defaults } : {}),
            ...(Object.hasOwn(wholeParsed, "maxConcurrency")
              ? { maxConcurrency: validated.maxConcurrency }
              : {}),
            ...(Object.hasOwn(wholeParsed, "trafficClass")
              ? { trafficClass: validated.trafficClass }
              : {}),
            ...(Object.hasOwn(wholeParsed, "timeoutSec")
              ? { timeoutSec: validated.timeoutSec }
              : {}),
            ...(Object.hasOwn(wholeParsed, "failFast") ? { failFast: validated.failFast } : {}),
            ...(Object.hasOwn(wholeParsed, "dryRun") ? { dryRun: validated.dryRun } : {}),
            ...(Object.hasOwn(wholeParsed, "stream") ? { stream: validated.stream } : {}),
          };
        }
        return { items: validateBatchRequest({ items: [wholeParsed] }, homeDir).items };
      }
      throw new BatchValidationError(
        "Batch input JSON must be an array of items, a batch request object, or JSONL lines.",
      );
    }
  }

  // Parse as JSONL (one JSON object or plain string prompt per non-empty line).
  const lines = stripped.split(/\r?\n/);
  const rawItems: Record<string, unknown>[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    if (rawItems.length >= MAX_BATCH_ITEMS) {
      throw new BatchValidationError(`Batch input exceeds maximum of ${MAX_BATCH_ITEMS} items.`);
    }
    if (line.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new BatchValidationError(`Malformed JSON object on line ${i + 1}.`);
      }
      rawItems.push(normalizeEntry(parsed, `line ${i + 1}`));
    } else if (line.startsWith("[")) {
      throw new BatchValidationError(
        `Line ${i + 1}: JSONL line must be a JSON object or string prompt, not an array.`,
      );
    } else if (line.startsWith('"')) {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (typeof parsed === "string") {
          rawItems.push(normalizeEntry(parsed, `line ${i + 1}`));
          continue;
        }
      } catch {
        // Fall through and treat as plain prompt text.
      }
      rawItems.push({ prompt: line });
    } else {
      rawItems.push({ prompt: line });
    }
  }

  if (rawItems.length === 0) {
    throw new BatchValidationError("Batch input contains no items.");
  }

  return { items: validateBatchRequest({ items: rawItems }, homeDir).items };
}

/**
 * Parses JSONL (one JSON object or plain string prompt per line), a JSON array of items,
 * or a JSON batch-request object, bounded to `MAX_BATCH_BYTES` (512 KiB) and
 * `MAX_BATCH_ITEMS` (100). Any file-level `defaults` are propagated monotonically onto
 * returned items (weakening `trustTier` or `requireZeroDataRetention` throws `BatchValidationError`).
 */
export function parseBatchInputContent(text: string, homeDir = os.homedir()): BatchItemInput[] {
  const doc = parseBatchInputDocument(text, homeDir);
  if (!doc.defaults) {
    for (const item of doc.items) {
      if (item.trustTier === "regulated" && item.requireZeroDataRetention === false) {
        throw new BatchValidationError(
          `Item '${item.id}' cannot disable requireZeroDataRetention when trustTier is 'regulated'.`,
        );
      }
    }
    return doc.items;
  }

  const d = doc.defaults;
  if (d.trustTier === "regulated" && d.requireZeroDataRetention === false) {
    throw new BatchValidationError(
      "Batch defaults cannot disable requireZeroDataRetention when trustTier is 'regulated'.",
    );
  }
  const defaultBuiltinProfile = lookupBuiltinProfile(d.profile);
  if (
    defaultBuiltinProfile?.trustTier !== undefined &&
    d.trustTier !== undefined &&
    TRUST_TIER_RANK[d.trustTier] < TRUST_TIER_RANK[defaultBuiltinProfile.trustTier]
  ) {
    throw new BatchValidationError(
      `Batch defaults cannot downgrade trustTier from profile '${defaultBuiltinProfile.id}' ('${defaultBuiltinProfile.trustTier}') to '${d.trustTier}'.`,
    );
  }
  if (profileEnforcesZdr(defaultBuiltinProfile) && d.requireZeroDataRetention === false) {
    throw new BatchValidationError(
      `Batch defaults cannot disable requireZeroDataRetention enforced by profile '${defaultBuiltinProfile?.id}'.`,
    );
  }

  const floorTrustTier = maxTrustTier(d.trustTier, defaultBuiltinProfile?.trustTier);
  const floorZdr =
    d.requireZeroDataRetention === true ||
    profileEnforcesZdr(defaultBuiltinProfile) ||
    floorTrustTier === "regulated";

  return doc.items.map((item) => {
    if (
      floorTrustTier !== undefined &&
      item.trustTier !== undefined &&
      TRUST_TIER_RANK[item.trustTier] < TRUST_TIER_RANK[floorTrustTier]
    ) {
      throw new BatchValidationError(
        `Item '${item.id}' cannot downgrade trustTier from defaults ('${floorTrustTier}') to '${item.trustTier}'.`,
      );
    }
    if (item.requireZeroDataRetention === false && (floorZdr || item.trustTier === "regulated")) {
      throw new BatchValidationError(
        `Item '${item.id}' cannot disable requireZeroDataRetention when ZDR or regulated trustTier is enforced.`,
      );
    }
    if (item.profile && item.profile !== d.profile) {
      const itemBuiltinProfile = lookupBuiltinProfile(item.profile);
      if (itemBuiltinProfile) {
        const effectiveItemProfileTrust: TrustTier = itemBuiltinProfile.trustTier ?? "private";
        if (
          floorTrustTier !== undefined &&
          TRUST_TIER_RANK[effectiveItemProfileTrust] < TRUST_TIER_RANK[floorTrustTier]
        ) {
          throw new BatchValidationError(
            `Item '${item.id}' profile '${itemBuiltinProfile.id}' cannot downgrade trustTier below batch defaults ('${floorTrustTier}').`,
          );
        }
        if (floorZdr && itemBuiltinProfile.requireZeroDataRetention === false) {
          throw new BatchValidationError(
            `Item '${item.id}' profile '${itemBuiltinProfile.id}' cannot disable requireZeroDataRetention enforced by batch defaults.`,
          );
        }
        if (profileEnforcesZdr(defaultBuiltinProfile) && !profileEnforcesZdr(itemBuiltinProfile)) {
          throw new BatchValidationError(
            `Item '${item.id}' cannot switch from ZDR profile '${defaultBuiltinProfile?.id}' to non-ZDR profile '${itemBuiltinProfile.id}'.`,
          );
        }
      }
    }

    const switchesProfile = Boolean(item.profile && item.profile !== d.profile);
    const propagatedTrustTier = switchesProfile
      ? maxTrustTier(floorTrustTier, item.trustTier)
      : maxTrustTier(d.trustTier, item.trustTier);
    const propagatedZdr =
      d.requireZeroDataRetention === true ||
      item.requireZeroDataRetention === true ||
      propagatedTrustTier === "regulated" ||
      (switchesProfile && floorZdr)
        ? true
        : (item.requireZeroDataRetention ?? d.requireZeroDataRetention);

    return {
      ...item,
      ...(item.taskClass === undefined && d.taskClass !== undefined
        ? { taskClass: d.taskClass }
        : {}),
      ...(item.preset === undefined && d.preset !== undefined ? { preset: d.preset } : {}),
      ...(item.weight === undefined && d.weight !== undefined ? { weight: d.weight } : {}),
      ...(item.profile === undefined && d.profile !== undefined ? { profile: d.profile } : {}),
      ...(item.model === undefined && d.model !== undefined ? { model: d.model } : {}),
      ...(propagatedTrustTier !== undefined ? { trustTier: propagatedTrustTier } : {}),
      ...(propagatedZdr !== undefined ? { requireZeroDataRetention: propagatedZdr } : {}),
      ...(item.maxTokens === undefined && d.maxTokens !== undefined
        ? { maxTokens: d.maxTokens }
        : {}),
      ...(item.systemPrompt === undefined && d.systemPrompt !== undefined
        ? { systemPrompt: d.systemPrompt }
        : {}),
    };
  });
}

/**
 * Computes effective batch concurrency under host headroom evaluation:
 * - `admitted === false` -> `0` (`headroomBlocked: true`)
 * - severely constrained memory/swap/CPU -> clamped to `1`
 * - moderately constrained memory/swap/CPU -> clamped to `2`
 * - healthy -> `min(requestedConcurrency, MAX_BATCH_CONCURRENCY)`
 */
export function resolveHeadroomConcurrency(
  requestedConcurrency: number,
  headroom?: BatchHeadroomSignal,
  homeDir = os.homedir(),
): {
  effectiveConcurrency: number;
  headroomBlocked: boolean;
  headroomThrottled: boolean;
  reasons: string[];
} {
  const safeRequested = Math.max(
    1,
    Math.min(Math.floor(requestedConcurrency || DEFAULT_BATCH_CONCURRENCY), MAX_BATCH_CONCURRENCY),
  );
  if (!headroom) {
    return {
      effectiveConcurrency: safeRequested,
      headroomBlocked: false,
      headroomThrottled: false,
      reasons: [],
    };
  }

  const reasons = Array.isArray(headroom.reasons)
    ? headroom.reasons
        .map((r) => scrubBatchText(String(r), homeDir))
        .filter((r): r is string => Boolean(r))
    : [];

  if (headroom.admitted === false) {
    return {
      effectiveConcurrency: 0,
      headroomBlocked: true,
      headroomThrottled: false,
      reasons: reasons.length > 0 ? reasons : ["Host headroom admission denied."],
    };
  }

  const snap = headroom.snapshot;
  if (!snap) {
    return {
      effectiveConcurrency: safeRequested,
      headroomBlocked: false,
      headroomThrottled: false,
      reasons,
    };
  }

  const freeMemFrac =
    typeof snap.freeMemoryFraction === "number" && Number.isFinite(snap.freeMemoryFraction)
      ? snap.freeMemoryFraction
      : typeof snap.memoryFreePercent === "number" && Number.isFinite(snap.memoryFreePercent)
        ? snap.memoryFreePercent / 100
        : undefined;

  const swapFrac =
    typeof snap.swapUsedFraction === "number" && Number.isFinite(snap.swapUsedFraction)
      ? snap.swapUsedFraction
      : typeof snap.swapUsedPercent === "number" && Number.isFinite(snap.swapUsedPercent)
        ? snap.swapUsedPercent / 100
        : undefined;

  const loadPerCpu =
    typeof snap.loadPerCpu === "number" && Number.isFinite(snap.loadPerCpu)
      ? snap.loadPerCpu
      : typeof snap.loadAvg1m === "number" && Number.isFinite(snap.loadAvg1m)
        ? snap.loadAvg1m / Math.max(1, snap.cpuCount ?? 1)
        : undefined;

  let clampCap = safeRequested;
  const pressureReasons = [...reasons];

  const severeMem = freeMemFrac !== undefined && freeMemFrac < 0.15;
  const severeSwap = swapFrac !== undefined && swapFrac >= 0.7;
  const severeCpu = loadPerCpu !== undefined && loadPerCpu >= 2.0;

  const moderateMem = freeMemFrac !== undefined && freeMemFrac < 0.25;
  const moderateSwap = swapFrac !== undefined && swapFrac >= 0.5;
  const moderateCpu = loadPerCpu !== undefined && loadPerCpu >= 1.25;

  if (severeMem || severeSwap || severeCpu) {
    clampCap = Math.min(clampCap, 1);
    if (pressureReasons.length === 0) {
      pressureReasons.push("Constrained host memory/CPU headroom: clamped batch concurrency to 1.");
    }
  } else if (moderateMem || moderateSwap || moderateCpu) {
    clampCap = Math.min(clampCap, 2);
    if (pressureReasons.length === 0) {
      pressureReasons.push(
        "Moderate host memory/CPU headroom pressure: clamped batch concurrency to 2.",
      );
    }
  }

  return {
    effectiveConcurrency: clampCap,
    headroomBlocked: false,
    headroomThrottled: clampCap < safeRequested,
    reasons: pressureReasons,
  };
}

/**
 * Computes per-`planGroup` aggregate concurrency caps across accounts sharing a billing unit.
 * When multiple accounts share a `planGroup`, their aggregate ceiling defaults to
 * `max(member.maxConcurrency)` (capped by `sum(member.maxConcurrency)` and optional explicit override)
 * so shared vendor subscriptions cannot be oversubscribed across parallel slots.
 */
export function computePlanGroupCaps(
  accounts: readonly AccountRecord[],
  overrides?: Record<string, number>,
): Map<string, PlanGroupCapEntry> {
  const byGroup = new Map<string, AccountRecord[]>();
  for (const account of accounts) {
    const pg = normalizePlanGroup(account.planGroup);
    if (!pg) continue;
    let list = byGroup.get(pg);
    if (!list) {
      list = [];
      byGroup.set(pg, list);
    }
    list.push(account);
  }

  const caps = new Map<string, PlanGroupCapEntry>();
  for (const [pg, members] of byGroup.entries()) {
    const memberMaxes = members.map((m) => Math.max(1, Math.floor(m.maxConcurrency || 1)));
    const sumMax = memberMaxes.reduce((acc, v) => acc + v, 0);
    const defaultCap = Math.max(...memberMaxes);
    const explicit = overrides && Object.hasOwn(overrides, pg) ? overrides[pg] : undefined;
    const rawCap =
      typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 1
        ? Math.floor(explicit)
        : defaultCap;
    caps.set(pg, {
      planGroup: pg,
      memberAccountIds: members.map((m) => m.id),
      concurrencyCap: Math.min(sumMax, Math.max(1, rawCap)),
    });
  }
  return caps;
}

/**
 * Resolves effective routing parameters for a single batch item by merging
 * `item`, `request.defaults`, virtual model alias, and optional `RoutingProfile`(s)
 * with strict monotonic security (trustTier, requireZeroDataRetention, and
 * provider/family exclusions from `defaults.profile` can never be weakened or dropped).
 */
export function resolveBatchItemRoutingRequest(
  item: BatchItemInput,
  request: BatchRequest,
  resolveProfile?: (id: string) => RoutingProfile | null,
  homeDir = os.homedir(),
): BatchResolvedItemRouting {
  const defaults = request.defaults;

  // Reject contradictory defaults (regulated trustTier with explicit ZDR=false).
  if (defaults?.trustTier === "regulated" && defaults.requireZeroDataRetention === false) {
    throw new BatchValidationError(
      "Batch defaults cannot disable requireZeroDataRetention when trustTier is 'regulated'.",
    );
  }

  // ALWAYS resolve defaults.profile when present, even if item.profile is also specified.
  let defaultProfile: RoutingProfile | null = null;
  if (defaults?.profile) {
    if (!resolveProfile) {
      throw new BatchValidationError(
        `Routing profile '${defaults.profile}' requested by batch defaults, but no profile resolver is configured.`,
      );
    }
    defaultProfile = resolveProfile(defaults.profile);
    if (!defaultProfile) {
      throw new BatchValidationError(`Routing profile '${defaults.profile}' not found.`);
    }
    if (
      defaultProfile.trustTier !== undefined &&
      defaults.trustTier !== undefined &&
      TRUST_TIER_RANK[defaults.trustTier] < TRUST_TIER_RANK[defaultProfile.trustTier]
    ) {
      throw new BatchValidationError(
        `Batch defaults cannot downgrade trustTier from profile '${defaultProfile.id}' ('${defaultProfile.trustTier}') to '${defaults.trustTier}'.`,
      );
    }
    if (profileEnforcesZdr(defaultProfile) && defaults.requireZeroDataRetention === false) {
      throw new BatchValidationError(
        `Batch defaults cannot disable requireZeroDataRetention enforced by profile '${defaultProfile.id}'.`,
      );
    }
  }

  // Compute monotonic batch-default compliance floor combining BOTH defaults AND defaultProfile.
  const floorTrustTier = maxTrustTier(defaults?.trustTier, defaultProfile?.trustTier);
  const floorZdr =
    defaults?.requireZeroDataRetention === true ||
    defaultProfile?.requireZeroDataRetention === true ||
    floorTrustTier === "regulated";
  const floorExcludedProviders: ProviderKind[] = [
    ...new Set<ProviderKind>(defaultProfile?.excludedProviders ?? []),
  ];
  const floorExcludedFamilies: ModelFamily[] = [
    ...new Set<ModelFamily>(defaultProfile?.excludedFamilies ?? []),
  ];

  // Enforce monotonic batch-default floor -> item trustTier & ZDR (fail-closed, no silent downgrade).
  if (
    floorTrustTier !== undefined &&
    item.trustTier !== undefined &&
    TRUST_TIER_RANK[item.trustTier] < TRUST_TIER_RANK[floorTrustTier]
  ) {
    throw new BatchValidationError(
      `Item '${item.id}' cannot downgrade trustTier from defaults ('${floorTrustTier}') to '${item.trustTier}'.`,
    );
  }
  if (item.requireZeroDataRetention === false && (floorZdr || item.trustTier === "regulated")) {
    throw new BatchValidationError(
      `Item '${item.id}' cannot disable requireZeroDataRetention when ZDR or regulated trustTier is enforced.`,
    );
  }

  // Resolve item.profile when specified and enforce monotonicity against BOTH floor and item fields.
  let itemProfile: RoutingProfile | null = null;
  if (item.profile) {
    if (item.profile === defaults?.profile && defaultProfile) {
      itemProfile = defaultProfile;
    } else {
      if (!resolveProfile) {
        throw new BatchValidationError(
          `Routing profile '${item.profile}' requested by item '${item.id}', but no profile resolver is configured.`,
        );
      }
      itemProfile = resolveProfile(item.profile);
      if (!itemProfile) {
        throw new BatchValidationError(`Routing profile '${item.profile}' not found.`);
      }

      const effectiveItemProfileTrust: TrustTier = itemProfile.trustTier ?? "private";
      if (
        floorTrustTier !== undefined &&
        TRUST_TIER_RANK[effectiveItemProfileTrust] < TRUST_TIER_RANK[floorTrustTier]
      ) {
        throw new BatchValidationError(
          `Item '${item.id}' profile '${itemProfile.id}' cannot downgrade trustTier below batch defaults ('${floorTrustTier}').`,
        );
      }
      if (floorZdr && itemProfile.requireZeroDataRetention === false) {
        throw new BatchValidationError(
          `Item '${item.id}' profile '${itemProfile.id}' cannot disable requireZeroDataRetention enforced by batch defaults.`,
        );
      }
      if (profileEnforcesZdr(defaultProfile) && !profileEnforcesZdr(itemProfile)) {
        throw new BatchValidationError(
          `Item '${item.id}' cannot switch from ZDR profile '${defaultProfile?.id}' to non-ZDR profile '${itemProfile.id}'.`,
        );
      }
    }

    if (
      itemProfile.trustTier !== undefined &&
      item.trustTier !== undefined &&
      TRUST_TIER_RANK[item.trustTier] < TRUST_TIER_RANK[itemProfile.trustTier]
    ) {
      throw new BatchValidationError(
        `Item '${item.id}' cannot downgrade trustTier from profile '${itemProfile.id}' ('${itemProfile.trustTier}') to '${item.trustTier}'.`,
      );
    }
    if (profileEnforcesZdr(itemProfile) && item.requireZeroDataRetention === false) {
      throw new BatchValidationError(
        `Item '${item.id}' cannot disable requireZeroDataRetention enforced by profile '${itemProfile.id}'.`,
      );
    }
  }

  const profileId = item.profile ?? defaults?.profile;

  const requestedModel = item.model ?? defaults?.model;
  let parsedModel: ReturnType<typeof parseVirtualModelAlias> = { isVirtual: true };
  if (requestedModel !== undefined) {
    try {
      parsedModel = parseVirtualModelAlias(requestedModel);
    } catch (err) {
      throw new BatchValidationError(
        scrubBatchText(err instanceof Error ? err.message : "Invalid model alias.", homeDir) ||
          "Invalid model alias.",
      );
    }
  }

  const hasDistinctItemProfile = Boolean(itemProfile && itemProfile !== defaultProfile);
  const itemSetModel = item.model !== undefined;
  const mergedTrustBase = maxTrustTier(
    floorTrustTier,
    maxTrustTier(item.trustTier, itemProfile?.trustTier),
  );
  const mergedZdrBase: boolean | undefined =
    floorZdr ||
    item.requireZeroDataRetention === true ||
    profileEnforcesZdr(itemProfile) ||
    mergedTrustBase === "regulated"
      ? true
      : (item.requireZeroDataRetention ?? defaults?.requireZeroDataRetention);

  const applyProfileSafe = (
    req: RoutingRequest,
    profileToApply: RoutingProfile,
    explicitFlags: Parameters<typeof applyProfileToRoutingRequest>[2],
  ): RoutingRequest => {
    try {
      return applyProfileToRoutingRequest(req, profileToApply, explicitFlags);
    } catch (err) {
      if (err instanceof ProfileValidationError || err instanceof Error) {
        throw new BatchValidationError(
          scrubBatchText(err.message, homeDir) ||
            `Profile '${profileToApply.id}' policy violation on item '${item.id}'.`,
        );
      }
      throw err;
    }
  };

  let routingRequest: RoutingRequest = {
    taskId: item.id,
    // Never leak raw user prompt text into routing explanations/telemetry.
    promptSummary: `batch:${item.id}`,
    taskClass:
      item.taskClass ?? defaults?.taskClass ?? parsedModel.taskClass ?? "backend_implementation",
    ...(item.preset !== undefined ||
    defaults?.preset !== undefined ||
    parsedModel.preset !== undefined
      ? { preset: item.preset ?? defaults?.preset ?? parsedModel.preset }
      : {}),
    ...(item.weight !== undefined || defaults?.weight !== undefined
      ? { weight: item.weight ?? defaults?.weight }
      : {}),
    ...(mergedTrustBase !== undefined ? { trustTier: mergedTrustBase } : {}),
    ...(mergedZdrBase !== undefined ? { requireZeroDataRetention: mergedZdrBase } : {}),
    ...(parsedModel.concreteModel
      ? { preferredModel: parsedModel.concreteModel, requireModel: true }
      : {}),
    ...(floorExcludedProviders.length > 0 ? { excludedProviders: floorExcludedProviders } : {}),
    ...(floorExcludedFamilies.length > 0 ? { excludeFamilies: floorExcludedFamilies } : {}),
    trafficClass: request.trafficClass,
  };

  if (defaultProfile && hasDistinctItemProfile && itemProfile) {
    // Two-stage application: apply defaultProfile first (defaults-level base), then apply
    // itemProfile (item-level override) while monotonically preserving compliance & exclusions.
    const defaultsStageReq: RoutingRequest = {
      ...routingRequest,
      taskClass:
        defaults?.taskClass ??
        (!itemSetModel ? parsedModel.taskClass : undefined) ??
        "backend_implementation",
      ...(defaults?.preset !== undefined || (!itemSetModel && parsedModel.preset !== undefined)
        ? { preset: defaults?.preset ?? parsedModel.preset }
        : { preset: undefined }),
      ...(defaults?.weight !== undefined ? { weight: defaults.weight } : { weight: undefined }),
    };
    routingRequest = applyProfileSafe(defaultsStageReq, defaultProfile, {
      taskClass:
        defaults?.taskClass !== undefined || (!itemSetModel && parsedModel.taskClass !== undefined),
      preset: defaults?.preset !== undefined || (!itemSetModel && parsedModel.preset !== undefined),
      weight: defaults?.weight !== undefined,
      trustTier: mergedTrustBase !== undefined,
      requireZeroDataRetention: mergedZdrBase !== undefined,
      trafficClass: true,
    });

    const itemStageReq: RoutingRequest = {
      ...routingRequest,
      taskClass:
        item.taskClass ??
        (itemSetModel ? parsedModel.taskClass : undefined) ??
        routingRequest.taskClass,
      ...(item.preset !== undefined || (itemSetModel && parsedModel.preset !== undefined)
        ? { preset: item.preset ?? parsedModel.preset }
        : {}),
      ...(item.weight !== undefined ? { weight: item.weight } : {}),
      ...(mergedTrustBase !== undefined ? { trustTier: mergedTrustBase } : {}),
      ...(mergedZdrBase !== undefined ? { requireZeroDataRetention: mergedZdrBase } : {}),
    };
    routingRequest = applyProfileSafe(itemStageReq, itemProfile, {
      taskClass:
        item.taskClass !== undefined || (itemSetModel && parsedModel.taskClass !== undefined),
      preset: item.preset !== undefined || (itemSetModel && parsedModel.preset !== undefined),
      weight: item.weight !== undefined,
      trustTier: mergedTrustBase !== undefined,
      requireZeroDataRetention: mergedZdrBase !== undefined,
      preferredProviders: !itemProfile.preferredProviders?.length,
      trafficClass: true,
    });
  } else {
    const singleProfile = itemProfile ?? defaultProfile;
    if (singleProfile) {
      const explicitTaskClass =
        item.taskClass !== undefined ||
        defaults?.taskClass !== undefined ||
        parsedModel.taskClass !== undefined;
      const explicitPreset =
        item.preset !== undefined ||
        defaults?.preset !== undefined ||
        parsedModel.preset !== undefined;
      const explicitWeight = item.weight !== undefined || defaults?.weight !== undefined;
      routingRequest = applyProfileSafe(routingRequest, singleProfile, {
        taskClass: explicitTaskClass,
        preset: explicitPreset,
        weight: explicitWeight,
        trustTier: mergedTrustBase !== undefined,
        requireZeroDataRetention: mergedZdrBase !== undefined,
        // Batch traffic always stays background/swarm so interactive reserve floors hold.
        trafficClass: true,
      });
    }
  }

  // Union batch-default profile exclusions as defense-in-depth and strip excluded providers from preferredProviders.
  const finalExcludedProviders = [
    ...new Set<ProviderKind>([
      ...floorExcludedProviders,
      ...(routingRequest.excludedProviders ?? []),
    ]),
  ];
  const finalExcludedFamilies = [
    ...new Set<ModelFamily>([...floorExcludedFamilies, ...(routingRequest.excludeFamilies ?? [])]),
  ];
  const excludedProviderSet = new Set<ProviderKind>(finalExcludedProviders);
  const filteredPreferredProviders = routingRequest.preferredProviders?.filter(
    (p) => !excludedProviderSet.has(p),
  );

  // Normalize final defaults after profile application with strict monotonic floor.
  const finalTaskClass: TaskClass = routingRequest.taskClass;
  const finalPreset: RoutingPreset = routingRequest.preset ?? "balanced";
  const finalWeight: TaskWeight = routingRequest.weight ?? "medium";
  const finalTrustTier: TrustTier =
    maxTrustTier(floorTrustTier, routingRequest.trustTier) ?? "private";
  const finalZdr: boolean =
    floorZdr || routingRequest.requireZeroDataRetention === true || finalTrustTier === "regulated";

  const { preferredProviders: _prevPreferred, ...baseFinalRouting } = routingRequest;
  routingRequest = {
    ...baseFinalRouting,
    taskClass: finalTaskClass,
    preset: finalPreset,
    weight: finalWeight,
    trustTier: finalTrustTier,
    requireZeroDataRetention: finalZdr,
    ...(finalExcludedProviders.length > 0 ? { excludedProviders: finalExcludedProviders } : {}),
    ...(finalExcludedFamilies.length > 0 ? { excludeFamilies: finalExcludedFamilies } : {}),
    ...(filteredPreferredProviders && filteredPreferredProviders.length > 0
      ? { preferredProviders: filteredPreferredProviders }
      : {}),
    trafficClass: request.trafficClass,
  };

  const systemPrompt = item.systemPrompt ?? defaults?.systemPrompt;
  const maxTokens = item.maxTokens ?? defaults?.maxTokens;

  return {
    routingRequest,
    taskClass: finalTaskClass,
    preset: finalPreset,
    weight: finalWeight,
    trustTier: finalTrustTier,
    requireZeroDataRetention: finalZdr,
    ...(profileId ? { profileId } : {}),
    ...(requestedModel ? { requestedModel } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

/**
 * Estimates marginal USD and avoided PAYG USD for a batch item execution.
 */
export function computeBatchItemCost(
  account: Pick<AccountRecord, "billingKind">,
  modelId: string,
  usage: BatchItemUsage,
  customModelCatalog?: Record<string, ModelSpec>,
): { estimatedUsd: number; estimatedAvoidedPaygUsd: number } {
  const totalTokens = Math.max(
    nonNegInt(usage.promptTokens) + nonNegInt(usage.completionTokens),
    nonNegInt(usage.totalTokens),
  );
  if (totalTokens <= 0) {
    return { estimatedUsd: 0, estimatedAvoidedPaygUsd: 0 };
  }
  const spec = lookupModelSpec(modelId, customModelCatalog);
  const apiEquivUsd = round4((totalTokens / 1_000_000) * spec.paygBlendedCostPer1M);
  if (account.billingKind === "api_payg") {
    return { estimatedUsd: apiEquivUsd, estimatedAvoidedPaygUsd: 0 };
  }
  return { estimatedUsd: 0, estimatedAvoidedPaygUsd: apiEquivUsd };
}

function estimatePlannedItemUsage(
  item: BatchItemInput,
  systemPrompt: string | undefined,
  weight: TaskWeight,
  maxTokens?: number,
): BatchItemUsage {
  const promptChars = item.prompt.length + (systemPrompt?.length ?? 0);
  const promptTokens = Math.max(64, Math.ceil(promptChars / 4));
  const defaultCompletion = weight === "heavy" ? 2048 : weight === "light" ? 256 : 1024;
  const completionTokens =
    maxTokens !== undefined ? Math.min(maxTokens, defaultCompletion) : defaultCompletion;
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

function cloneQuotaReservationBook(
  source: QuotaReservationBook | undefined,
  nowMs: number,
): QuotaReservationBook {
  const shadow = new QuotaReservationBook();
  if (!source) return shadow;
  const snap = source.snapshot(nowMs);
  for (const [accountId, summary] of Object.entries(snap)) {
    if (summary.reservedByPoolWindow) {
      const unscoped: Partial<Record<QuotaWindowKind, number>> = {};
      const byPool = new Map<string, Partial<Record<QuotaWindowKind, number>>>();
      for (const [key, fraction] of Object.entries(summary.reservedByPoolWindow)) {
        if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction <= 0) continue;
        const colonIdx = key.indexOf(":");
        if (colonIdx > 0) {
          const poolId = key.slice(0, colonIdx);
          const kind = key.slice(colonIdx + 1) as QuotaWindowKind;
          let map = byPool.get(poolId);
          if (!map) {
            map = {};
            byPool.set(poolId, map);
          }
          map[kind] = fraction;
        } else {
          unscoped[key as QuotaWindowKind] = fraction;
        }
      }
      if (Object.keys(unscoped).length > 0) {
        shadow.reserve(accountId, unscoped, 3_600_000, nowMs);
      }
      for (const [poolId, fractions] of byPool.entries()) {
        shadow.reserve(accountId, fractions, 3_600_000, nowMs, poolId);
      }
    } else if (summary.reservedByWindow && Object.keys(summary.reservedByWindow).length > 0) {
      shadow.reserve(accountId, summary.reservedByWindow, 3_600_000, nowMs);
    }
  }
  return shadow;
}

function isDisqualifiedByGuardrails(disqualified: ReadonlyArray<{ reasonCode: string }>): boolean {
  return disqualified.some(
    (d) =>
      d.reasonCode === "guardrail_budget_blocked" || d.reasonCode === "guardrail_reserve_floor",
  );
}

function hasSufficientPoolBudget(
  account: AccountRecord,
  poolId: string | undefined,
  weight: TaskWeight,
  shadowReservations: QuotaReservationBook,
  nowMs: number,
): boolean {
  if (account.billingKind === "api_payg" || account.billingKind === "local_free") {
    return true;
  }
  const normalizedPool = normalizePoolId(poolId);
  const scopedWindows = filterWindowsForPool(
    account.quota.windows,
    normalizedPool,
    normalizedPool === undefined && hasPoolScopedQuota(account),
  );
  if (scopedWindows.length === 0) return true;
  const needed = Object.hasOwn(TASK_WEIGHT_RESERVATION_FRACTIONS, weight)
    ? TASK_WEIGHT_RESERVATION_FRACTIONS[weight]
    : TASK_WEIGHT_RESERVATION_FRACTIONS.medium;

  for (const w of scopedWindows) {
    const reqFrac = needed[w.kind] ?? 0;
    if (reqFrac <= 0) continue;
    const resetMs = Date.parse(w.resetsAt);
    const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
    const baseRemaining = rolledOver
      ? 1
      : Number.isFinite(w.remainingFraction)
        ? Math.max(0, Math.min(1, w.remainingFraction))
        : 0;
    const effectivePool = normalizePoolId(w.poolId) ?? normalizedPool;
    const reserved = shadowReservations.getReservedFraction(
      account.id,
      w.kind,
      nowMs,
      rolledOver ? resetMs : undefined,
      effectivePool,
    );
    const remaining = Math.max(0, baseRemaining - reserved);
    if (remaining + 1e-9 < reqFrac) {
      return false;
    }
  }
  return true;
}

/**
 * Plans a parallel quota-aware batch execution across the account pool.
 *
 * - Enforces host headroom admission & dynamic concurrency clamping (`0`, `1..2`, or requested).
 * - Evaluates autonomous quota/spend guardrails (`trafficClass` defaults to `"background"`).
 * - Tracks per-`accountId` concurrency, per-`planGroup` aggregate concurrency ceilings, and
 *   cumulative fractional quota budget per `(accountId, poolId)` (and shared `planGroup` siblings)
 *   so dual-pool and shared-subscription billing units cannot be oversubscribed.
 * - Routes every item via `applyProfileToRoutingRequest` + `routeTask` with monotonic ZDR/trustTier.
 */
export function planBatchExecution(options: PlanBatchExecutionOptions): BatchPlanReport {
  const nowMs = options.nowMs ?? Date.now();
  const homeDir = options.homeDir ?? os.homedir();
  const { request } = options;
  const accounts = [...options.accounts];
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const advisories: string[] = [];

  // Resolve all item routing configs upfront (validates missing profiles & monotonic ZDR/trustTier).
  const resolvedItems = request.items.map((item) => ({
    item,
    resolved: resolveBatchItemRoutingRequest(item, request, options.resolveProfile, homeDir),
  }));

  const headroomResult = resolveHeadroomConcurrency(
    request.maxConcurrency,
    options.headroom,
    homeDir,
  );
  if (headroomResult.headroomThrottled) {
    advisories.push(
      `Host headroom throttled batch concurrency from ${request.maxConcurrency} to ${headroomResult.effectiveConcurrency}.`,
    );
  }

  const planGroupCaps = computePlanGroupCaps(accounts, options.planGroupConcurrencyCaps);
  const planGroupPlannedCounts = new Map<string, number>();
  for (const pg of planGroupCaps.keys()) {
    planGroupPlannedCounts.set(pg, 0);
  }

  // Headroom admission denied -> effectiveConcurrency = 0, all items blocked_headroom.
  if (headroomResult.headroomBlocked) {
    const reason =
      headroomResult.reasons.join("; ") || "Host headroom admission denied for batch execution.";
    advisories.push(`Batch blocked by host headroom: ${reason}`);
    const blockedItems: BatchPlanItem[] = resolvedItems.map(({ item, resolved }) => ({
      index: item.index,
      id: item.id,
      status: "blocked_headroom",
      taskClass: resolved.taskClass,
      preset: resolved.preset,
      weight: resolved.weight,
      trustTier: resolved.trustTier,
      requireZeroDataRetention: resolved.requireZeroDataRetention,
      ...(resolved.profileId ? { profile: resolved.profileId } : {}),
      ...(resolved.requestedModel ? { requestedModel: resolved.requestedModel } : {}),
      estimatedUsd: 0,
      estimatedAvoidedPaygUsd: 0,
      reason,
    }));

    return projectSafeBatchPlan(
      {
        schemaVersion: 1,
        plannedAt: new Date(nowMs).toISOString(),
        totalItems: blockedItems.length,
        plannedCount: 0,
        unroutableCount: 0,
        blockedGuardrailCount: 0,
        blockedHeadroomCount: blockedItems.length,
        requestedConcurrency: request.maxConcurrency,
        effectiveConcurrency: 0,
        trafficClass: request.trafficClass,
        headroomBlocked: true,
        headroomThrottled: false,
        headroomReasons: headroomResult.reasons,
        guardrailBlocked: false,
        totalEstimatedUsd: 0,
        totalEstimatedAvoidedPaygUsd: 0,
        planGroups: [...planGroupCaps.values()].map((g) => ({
          planGroup: g.planGroup,
          memberAccountIds: [...g.memberAccountIds],
          concurrencyCap: g.concurrencyCap,
          plannedItems: 0,
        })),
        planItems: blockedItems,
        advisories,
      },
      homeDir,
    );
  }

  const shadowReservations = cloneQuotaReservationBook(options.quotaReservations, nowMs);
  const simulatedSpend: GuardrailCurrentSpend = {
    dailyUsd: Math.max(0, options.currentSpend?.dailyUsd ?? 0),
    monthlyUsd: Math.max(0, options.currentSpend?.monthlyUsd ?? 0),
  };

  const initialGuardrailEval: GuardrailEvaluationResult | undefined =
    options.guardrailEvaluation ??
    (options.guardrailsConfig?.enabled
      ? evaluateGuardrails({
          accounts,
          config: options.guardrailsConfig,
          trafficClass: request.trafficClass,
          currentSpend: simulatedSpend,
          nowMs,
          quotaReservations: shadowReservations,
        })
      : undefined);

  const formatGuardrailSummary = (
    evalRes: GuardrailEvaluationResult | undefined,
  ): string | undefined => {
    if (!evalRes) return undefined;
    const breaches = Array.isArray(evalRes.breaches) ? evalRes.breaches : [];
    const actions = Array.isArray(evalRes.recommendedActions) ? evalRes.recommendedActions : [];
    const parts = [...breaches.map((b) => b.message).filter(Boolean), ...actions.filter(Boolean)];
    if (parts.length > 0) return parts.join("; ");
    return evalRes.enabled && evalRes.action !== "allow"
      ? `guardrail action=${evalRes.action}`
      : undefined;
  };
  const initialGuardrailSummary = formatGuardrailSummary(initialGuardrailEval);
  const initialHasSoftBreach =
    Array.isArray(initialGuardrailEval?.breaches) &&
    initialGuardrailEval.breaches.some((b) => b.severity === "soft");

  if (initialHasSoftBreach && !initialGuardrailEval?.hardBudgetExceeded) {
    advisories.push(
      `Guardrail soft budget warning: ${initialGuardrailSummary ?? "soft budget threshold reached"}`,
    );
  }

  // Wave slot tracking: distributes concurrent wave items across distinct accounts & planGroups
  // while resetting wave slots when starting the next wave (keeping cumulative quota reservations!).
  const waveLimit = Math.max(1, headroomResult.effectiveConcurrency);
  const waveAccountUsed = new Map<string, number>();
  const waveGroupUsed = new Map<string, number>();
  let waveCount = 0;

  const resetWave = (): void => {
    waveAccountUsed.clear();
    waveGroupUsed.clear();
    waveCount = 0;
  };

  const collectWaveBusyAccountIds = (): string[] => {
    const busy = new Set<string>();
    for (const account of accounts) {
      const usedOnAccount =
        Math.max(0, account.activeTasks) + (waveAccountUsed.get(account.id) ?? 0);
      if (usedOnAccount >= Math.max(1, account.maxConcurrency)) {
        busy.add(account.id);
        continue;
      }
      const pg = normalizePlanGroup(account.planGroup);
      if (pg) {
        const capEntry = planGroupCaps.get(pg);
        if (capEntry) {
          const initialGroupActive = capEntry.memberAccountIds.reduce(
            (sum, id) => sum + Math.max(0, accountById.get(id)?.activeTasks ?? 0),
            0,
          );
          const totalGroupActive = initialGroupActive + (waveGroupUsed.get(pg) ?? 0);
          if (totalGroupActive >= capEntry.concurrencyCap) {
            busy.add(account.id);
          }
        }
      }
    }
    return [...busy];
  };

  const planItems: BatchPlanItem[] = [];
  let plannedCount = 0;
  let unroutableCount = 0;
  let blockedGuardrailCount = 0;
  let totalEstimatedUsd = 0;
  let totalEstimatedAvoidedPaygUsd = 0;

  for (const { item, resolved } of resolvedItems) {
    if (waveCount >= waveLimit) {
      resetWave();
    }

    const baseRouterOpts: RouterOptions = {
      nowMs,
      observations: options.observations,
      customModelCatalog: options.customModelCatalog,
      customBenchmarkPriors: options.customBenchmarkPriors,
      trajectories: options.trajectories,
      providerHealthMultipliers: options.providerHealthMultipliers,
      quotaReservations: shadowReservations,
      respectPlanLimits: options.respectPlanLimits,
      ...(options.guardrailsConfig?.enabled
        ? {
            guardrails: options.guardrailsConfig,
            trafficClass: request.trafficClass,
            currentSpend: { ...simulatedSpend },
          }
        : {}),
    };

    const busyIds = collectWaveBusyAccountIds();
    const excludeIds = [
      ...new Set([...(resolved.routingRequest.excludeAccountIds ?? []), ...busyIds]),
    ];

    let decision = routeTask(
      accounts,
      {
        ...resolved.routingRequest,
        ...(excludeIds.length > 0 ? { excludeAccountIds: excludeIds } : {}),
      },
      baseRouterOpts,
    );

    const forbidQualityFloorFallback =
      initialGuardrailEval?.hardBudgetExceeded === true &&
      initialGuardrailEval.policy === "block_non_free";

    const pickBudgetSafeCandidate = (
      candidates: typeof decision.rankedCandidates,
    ): (typeof decision.rankedCandidates)[number] | null => {
      for (const cand of candidates) {
        if (forbidQualityFloorFallback && cand.belowQualityFloor) continue;
        const acc = accountById.get(cand.accountId);
        if (!acc) continue;
        if (
          hasSufficientPoolBudget(
            acc,
            normalizePoolId(cand.poolId),
            resolved.weight,
            shadowReservations,
            nowMs,
          )
        ) {
          return cand;
        }
      }
      return null;
    };

    let selected = decision.selected ? pickBudgetSafeCandidate(decision.rankedCandidates) : null;

    // If wave concurrency saturated every eligible account/planGroup, advance to a new wave
    // (freeing simulated wave slots while preserving cumulative quota reservations and real activeTasks).
    if (!selected && waveCount > 0) {
      resetWave();
      const freshBusy = collectWaveBusyAccountIds();
      const freshExcludes = [
        ...new Set([...(resolved.routingRequest.excludeAccountIds ?? []), ...freshBusy]),
      ];
      decision = routeTask(
        accounts,
        {
          ...resolved.routingRequest,
          ...(freshExcludes.length > 0 ? { excludeAccountIds: freshExcludes } : {}),
        },
        baseRouterOpts,
      );
      selected = decision.selected ? pickBudgetSafeCandidate(decision.rankedCandidates) : null;
    }

    if (!selected) {
      const oversubscribedPool = Boolean(decision.selected);
      const guardrailBlockedItem =
        !oversubscribedPool &&
        (isDisqualifiedByGuardrails(decision.disqualified) ||
          (initialGuardrailEval?.hardBudgetExceeded === true &&
            (initialGuardrailEval.policy === "block_non_free" ||
              initialGuardrailEval.policy === "downgrade_local")));

      const status: BatchPlanItemStatus = guardrailBlockedItem ? "blocked_guardrail" : "unroutable";
      if (status === "blocked_guardrail") {
        blockedGuardrailCount += 1;
      } else {
        unroutableCount += 1;
      }
      planItems.push({
        index: item.index,
        id: item.id,
        status,
        taskClass: resolved.taskClass,
        preset: resolved.preset,
        weight: resolved.weight,
        trustTier: resolved.trustTier,
        requireZeroDataRetention: resolved.requireZeroDataRetention,
        ...(resolved.profileId ? { profile: resolved.profileId } : {}),
        ...(resolved.requestedModel ? { requestedModel: resolved.requestedModel } : {}),
        estimatedUsd: 0,
        estimatedAvoidedPaygUsd: 0,
        reason: oversubscribedPool
          ? "Remaining fractional quota budget on eligible pool(s) would be oversubscribed by this item."
          : scrubBatchText(decision.explanation, homeDir) || "No eligible account available.",
      });
      continue;
    }

    const selectedAccount = accountById.get(selected.accountId);
    const planGroup = selectedAccount ? normalizePlanGroup(selectedAccount.planGroup) : undefined;
    const poolId = normalizePoolId(selected.poolId);

    // Record wave concurrency consumption.
    waveAccountUsed.set(selected.accountId, (waveAccountUsed.get(selected.accountId) ?? 0) + 1);
    if (planGroup) {
      waveGroupUsed.set(planGroup, (waveGroupUsed.get(planGroup) ?? 0) + 1);
      planGroupPlannedCounts.set(planGroup, (planGroupPlannedCounts.get(planGroup) ?? 0) + 1);
    }
    waveCount += 1;

    // Deduct cumulative fractional quota budget on (accountId, poolId) AND shared planGroup siblings.
    shadowReservations.reserveForTaskWeight(
      selected.accountId,
      resolved.weight,
      3_600_000,
      nowMs,
      poolId,
    );
    if (planGroup) {
      const capEntry = planGroupCaps.get(planGroup);
      if (capEntry) {
        for (const siblingId of capEntry.memberAccountIds) {
          if (siblingId === selected.accountId) continue;
          const sibling = accountById.get(siblingId);
          if (!sibling) continue;
          const siblingPool = hasPoolScopedQuota(sibling) ? poolId : undefined;
          shadowReservations.reserveForTaskWeight(
            siblingId,
            resolved.weight,
            3_600_000,
            nowMs,
            siblingPool,
          );
        }
      }
    }

    const estUsage = estimatePlannedItemUsage(
      item,
      resolved.systemPrompt,
      resolved.weight,
      resolved.maxTokens,
    );
    const cost = computeBatchItemCost(
      { billingKind: selected.billingKind },
      selected.modelId,
      estUsage,
      options.customModelCatalog,
    );
    totalEstimatedUsd += cost.estimatedUsd;
    totalEstimatedAvoidedPaygUsd += cost.estimatedAvoidedPaygUsd;

    // Reflect guardrail-equivalent USD spend for subsequent items in this plan.
    if (selected.billingKind !== "local_free") {
      const guardrailDeltaUsd =
        selected.billingKind === "api_payg" ? cost.estimatedUsd : cost.estimatedAvoidedPaygUsd;
      simulatedSpend.dailyUsd = round4((simulatedSpend.dailyUsd ?? 0) + guardrailDeltaUsd);
      simulatedSpend.monthlyUsd = round4((simulatedSpend.monthlyUsd ?? 0) + guardrailDeltaUsd);
    }

    plannedCount += 1;
    planItems.push({
      index: item.index,
      id: item.id,
      status: "planned",
      taskClass: resolved.taskClass,
      preset: resolved.preset,
      weight: resolved.weight,
      trustTier: resolved.trustTier,
      requireZeroDataRetention: resolved.requireZeroDataRetention,
      ...(resolved.profileId ? { profile: resolved.profileId } : {}),
      ...(resolved.requestedModel ? { requestedModel: resolved.requestedModel } : {}),
      accountId: selected.accountId,
      accountLabel: selected.accountLabel,
      ...(planGroup ? { planGroup } : {}),
      ...(poolId ? { poolId } : {}),
      provider: selected.provider,
      family: selected.family,
      modelId: selected.modelId,
      billingKind: selected.billingKind,
      score: round4(selected.breakdown.totalScore),
      estimatedUsd: cost.estimatedUsd,
      estimatedAvoidedPaygUsd: cost.estimatedAvoidedPaygUsd,
    });
  }

  const guardrailBlocked = blockedGuardrailCount > 0;
  if (guardrailBlocked) {
    advisories.push(
      `Guardrails blocked ${blockedGuardrailCount} of ${planItems.length} item(s) for '${request.trafficClass}' traffic.`,
    );
  }
  if (unroutableCount > 0) {
    advisories.push(
      `${unroutableCount} item(s) could not be routed with available quota/accounts.`,
    );
  }

  return projectSafeBatchPlan(
    {
      schemaVersion: 1,
      plannedAt: new Date(nowMs).toISOString(),
      totalItems: planItems.length,
      plannedCount,
      unroutableCount,
      blockedGuardrailCount,
      blockedHeadroomCount: 0,
      requestedConcurrency: request.maxConcurrency,
      effectiveConcurrency: headroomResult.effectiveConcurrency,
      trafficClass: request.trafficClass,
      headroomBlocked: false,
      headroomThrottled: headroomResult.headroomThrottled,
      headroomReasons: headroomResult.reasons,
      guardrailBlocked,
      ...(initialGuardrailSummary
        ? { guardrailSummary: scrubBatchText(initialGuardrailSummary, homeDir) }
        : {}),
      totalEstimatedUsd: round4(totalEstimatedUsd),
      totalEstimatedAvoidedPaygUsd: round4(totalEstimatedAvoidedPaygUsd),
      planGroups: [...planGroupCaps.values()].map((g) => ({
        planGroup: g.planGroup,
        memberAccountIds: [...g.memberAccountIds],
        concurrencyCap: g.concurrencyCap,
        plannedItems: planGroupPlannedCounts.get(g.planGroup) ?? 0,
      })),
      planItems,
      advisories,
    },
    homeDir,
  );
}

/**
 * Builds zero-mutation dry-run `BatchItemResult[]` from a `BatchPlanReport`.
 */
export function buildDryRunBatchResults(
  plan: BatchPlanReport,
  homeDir = os.homedir(),
): BatchItemResult[] {
  return plan.planItems.map((item) => {
    const status: BatchItemResultStatus =
      item.status === "planned"
        ? "dry_run"
        : item.status === "blocked_headroom"
          ? "skipped_headroom"
          : item.status === "blocked_guardrail"
            ? "skipped_guardrail"
            : "unroutable";
    return projectSafeBatchItemResult(
      {
        type: "item",
        index: item.index,
        id: item.id,
        status,
        taskClass: item.taskClass,
        weight: item.weight,
        ...(item.accountId ? { accountId: item.accountId } : {}),
        ...(item.accountLabel ? { accountLabel: item.accountLabel } : {}),
        ...(item.provider ? { provider: item.provider } : {}),
        ...(item.family ? { family: item.family } : {}),
        ...(item.modelId ? { modelId: item.modelId } : {}),
        ...(item.poolId ? { poolId: item.poolId } : {}),
        ...(item.planGroup ? { planGroup: item.planGroup } : {}),
        ...(item.billingKind ? { billingKind: item.billingKind } : {}),
        latencyMs: 0,
        queueWaitMs: 0,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        estimatedUsd: item.estimatedUsd,
        estimatedAvoidedPaygUsd: item.estimatedAvoidedPaygUsd,
        ...(item.reason && status !== "dry_run" ? { error: item.reason } : {}),
      },
      homeDir,
    );
  });
}

/**
 * Aggregates item results into a zero-PII `BatchRunSummary`.
 */
export function buildBatchRunSummary(params: {
  batchId: string;
  plan: BatchPlanReport;
  results: readonly BatchItemResult[];
  dryRun: boolean;
  startedAtMs: number;
  completedAtMs: number;
  cancelled?: boolean;
  extraAdvisories?: readonly string[];
  homeDir?: string;
}): BatchRunSummary {
  const homeDir = params.homeDir ?? os.homedir();
  let completedCount = 0;
  let failedCount = 0;
  let timedOutCount = 0;
  let dryRunCount = 0;
  let unroutableCount = 0;
  let skippedGuardrailCount = 0;
  let skippedHeadroomCount = 0;
  let skippedFailFastCount = 0;
  let cancelledCount = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalTokens = 0;
  let totalEstimatedUsd = 0;
  let totalEstimatedAvoidedPaygUsd = 0;

  for (const r of params.results) {
    switch (r.status) {
      case "completed":
        completedCount += 1;
        break;
      case "failed":
        failedCount += 1;
        break;
      case "timed_out":
        timedOutCount += 1;
        break;
      case "dry_run":
        dryRunCount += 1;
        break;
      case "unroutable":
        unroutableCount += 1;
        break;
      case "skipped_guardrail":
        skippedGuardrailCount += 1;
        break;
      case "skipped_headroom":
        skippedHeadroomCount += 1;
        break;
      case "skipped_fail_fast":
        skippedFailFastCount += 1;
        break;
      case "cancelled":
        cancelledCount += 1;
        break;
    }
    totalPromptTokens += nonNegInt(r.usage?.promptTokens);
    totalCompletionTokens += nonNegInt(r.usage?.completionTokens);
    totalTokens += nonNegInt(r.usage?.totalTokens);
    totalEstimatedUsd += Number.isFinite(r.estimatedUsd) ? Math.max(0, r.estimatedUsd) : 0;
    totalEstimatedAvoidedPaygUsd += Number.isFinite(r.estimatedAvoidedPaygUsd)
      ? Math.max(0, r.estimatedAvoidedPaygUsd)
      : 0;
  }

  const totalItems = params.results.length;
  let status: BatchRunStatus;
  if (params.dryRun) {
    if (totalItems > 0 && skippedHeadroomCount === totalItems) {
      status = "blocked_headroom";
    } else if (totalItems > 0 && skippedGuardrailCount === totalItems) {
      status = "blocked_guardrail";
    } else {
      status = "dry_run";
    }
  } else if (params.cancelled || (totalItems > 0 && cancelledCount === totalItems)) {
    status = completedCount > 0 ? "partial" : "cancelled";
  } else if (totalItems > 0 && skippedHeadroomCount === totalItems) {
    status = "blocked_headroom";
  } else if (totalItems > 0 && skippedGuardrailCount === totalItems) {
    status = "blocked_guardrail";
  } else if (completedCount === totalItems) {
    status = "completed";
  } else if (completedCount > 0) {
    status = "partial";
  } else {
    status = "failed";
  }

  const advisories = [...params.plan.advisories, ...(params.extraAdvisories ?? [])];

  return projectSafeBatchSummary(
    {
      type: "summary",
      schemaVersion: 1,
      batchId: params.batchId,
      status,
      dryRun: params.dryRun,
      startedAt: new Date(params.startedAtMs).toISOString(),
      completedAt: new Date(params.completedAtMs).toISOString(),
      durationMs: Math.max(0, Math.round(params.completedAtMs - params.startedAtMs)),
      totalItems,
      completedCount,
      failedCount,
      timedOutCount,
      dryRunCount,
      unroutableCount,
      skippedGuardrailCount,
      skippedHeadroomCount,
      skippedFailFastCount,
      cancelledCount,
      requestedConcurrency: params.plan.requestedConcurrency,
      effectiveConcurrency: params.plan.effectiveConcurrency,
      trafficClass: params.plan.trafficClass,
      totalPromptTokens,
      totalCompletionTokens,
      totalTokens,
      totalEstimatedUsd: round4(totalEstimatedUsd),
      totalEstimatedAvoidedPaygUsd: round4(totalEstimatedAvoidedPaygUsd),
      advisories,
    },
    homeDir,
  );
}

/**
 * Projects a `BatchPlanReport` through strict zero-PII scrubbing.
 */
export function projectSafeBatchPlan(
  plan: BatchPlanReport,
  homeDir = os.homedir(),
): BatchPlanReport {
  const scrubOpt = (v: string | undefined): string | undefined => {
    if (typeof v !== "string") return undefined;
    const cleaned = scrubBatchText(v, homeDir);
    return cleaned || undefined;
  };

  return {
    schemaVersion: 1,
    plannedAt: scrubBatchText(plan.plannedAt, homeDir),
    totalItems: nonNegInt(plan.totalItems),
    plannedCount: nonNegInt(plan.plannedCount),
    unroutableCount: nonNegInt(plan.unroutableCount),
    blockedGuardrailCount: nonNegInt(plan.blockedGuardrailCount),
    blockedHeadroomCount: nonNegInt(plan.blockedHeadroomCount),
    requestedConcurrency: nonNegInt(plan.requestedConcurrency),
    effectiveConcurrency: nonNegInt(plan.effectiveConcurrency),
    trafficClass: plan.trafficClass === "swarm" ? "swarm" : "background",
    headroomBlocked: Boolean(plan.headroomBlocked),
    headroomThrottled: Boolean(plan.headroomThrottled),
    headroomReasons: (plan.headroomReasons ?? [])
      .map((r) => scrubBatchText(r, homeDir))
      .filter(Boolean),
    guardrailBlocked: Boolean(plan.guardrailBlocked),
    ...(plan.guardrailSummary
      ? { guardrailSummary: scrubBatchText(plan.guardrailSummary, homeDir) }
      : {}),
    totalEstimatedUsd: round4(plan.totalEstimatedUsd),
    totalEstimatedAvoidedPaygUsd: round4(plan.totalEstimatedAvoidedPaygUsd),
    planGroups: (plan.planGroups ?? []).map((g) => ({
      planGroup: scrubBatchText(g.planGroup, homeDir) || "group",
      memberAccountIds: (g.memberAccountIds ?? [])
        .map((id) => scrubBatchText(id, homeDir))
        .filter(Boolean),
      concurrencyCap: nonNegInt(g.concurrencyCap),
      plannedItems: nonNegInt(g.plannedItems),
    })),
    planItems: (plan.planItems ?? []).map((item) => {
      const safeProfile = scrubOpt(item.profile);
      const safeReqModel = scrubOpt(item.requestedModel);
      const safeAccId = scrubOpt(item.accountId);
      const safeAccLabel = scrubOpt(item.accountLabel);
      const safePlanGroup = scrubOpt(item.planGroup);
      const safePoolId = scrubOpt(item.poolId);
      const safeModelId = scrubOpt(item.modelId);
      const safeReason = scrubOpt(item.reason);
      return {
        index: nonNegInt(item.index),
        id: scrubBatchText(item.id, homeDir) || `item-${String(item.index + 1).padStart(3, "0")}`,
        status: item.status,
        taskClass: item.taskClass,
        preset: item.preset,
        weight: item.weight,
        trustTier: item.trustTier,
        requireZeroDataRetention: Boolean(item.requireZeroDataRetention),
        ...(safeProfile ? { profile: safeProfile } : {}),
        ...(safeReqModel ? { requestedModel: safeReqModel } : {}),
        ...(safeAccId ? { accountId: safeAccId } : {}),
        ...(safeAccLabel ? { accountLabel: safeAccLabel } : {}),
        ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
        ...(safePoolId ? { poolId: safePoolId } : {}),
        ...(item.provider ? { provider: item.provider } : {}),
        ...(item.family ? { family: item.family } : {}),
        ...(safeModelId ? { modelId: safeModelId } : {}),
        ...(item.billingKind ? { billingKind: item.billingKind } : {}),
        ...(typeof item.score === "number" && Number.isFinite(item.score)
          ? { score: round4(item.score) }
          : {}),
        estimatedUsd: round4(item.estimatedUsd),
        estimatedAvoidedPaygUsd: round4(item.estimatedAvoidedPaygUsd),
        ...(safeReason ? { reason: safeReason } : {}),
      };
    }),
    advisories: [
      ...new Set((plan.advisories ?? []).map((a) => scrubBatchText(a, homeDir)).filter(Boolean)),
    ],
  };
}

/**
 * Projects a single `BatchItemResult` through strict zero-PII scrubbing.
 */
export function projectSafeBatchItemResult(
  result: BatchItemResult,
  homeDir = os.homedir(),
): BatchItemResult {
  const scrubOpt = (v: string | undefined): string | undefined => {
    if (typeof v !== "string") return undefined;
    const cleaned = scrubBatchText(v, homeDir);
    return cleaned || undefined;
  };
  const safeAccId = scrubOpt(result.accountId);
  const safeAccLabel = scrubOpt(result.accountLabel);
  const safeModelId = scrubOpt(result.modelId);
  const safePoolId = scrubOpt(result.poolId);
  const safePlanGroup = scrubOpt(result.planGroup);
  const safeError = scrubOpt(result.error);
  const safeOutput =
    typeof result.output === "string" ? scrubBatchOutputText(result.output, homeDir) : undefined;

  return {
    type: "item",
    index: nonNegInt(result.index),
    id: scrubBatchText(result.id, homeDir) || `item-${String(result.index + 1).padStart(3, "0")}`,
    status: result.status,
    taskClass: result.taskClass,
    weight: result.weight,
    ...(safeAccId ? { accountId: safeAccId } : {}),
    ...(safeAccLabel ? { accountLabel: safeAccLabel } : {}),
    ...(result.provider ? { provider: result.provider } : {}),
    ...(result.family ? { family: result.family } : {}),
    ...(safeModelId ? { modelId: safeModelId } : {}),
    ...(safePoolId ? { poolId: safePoolId } : {}),
    ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
    ...(result.billingKind ? { billingKind: result.billingKind } : {}),
    latencyMs: nonNegInt(result.latencyMs),
    queueWaitMs: nonNegInt(result.queueWaitMs),
    usage: {
      promptTokens: nonNegInt(result.usage?.promptTokens),
      completionTokens: nonNegInt(result.usage?.completionTokens),
      totalTokens: nonNegInt(result.usage?.totalTokens),
    },
    estimatedUsd: round4(result.estimatedUsd),
    estimatedAvoidedPaygUsd: round4(result.estimatedAvoidedPaygUsd),
    ...(safeOutput !== undefined ? { output: safeOutput } : {}),
    ...(result.outputTruncated ? { outputTruncated: true } : {}),
    ...(safeError ? { error: safeError } : {}),
  };
}

/**
 * Projects a `BatchRunSummary` through strict zero-PII scrubbing.
 */
export function projectSafeBatchSummary(
  summary: BatchRunSummary,
  homeDir = os.homedir(),
): BatchRunSummary {
  return {
    type: "summary",
    schemaVersion: 1,
    batchId: scrubBatchText(summary.batchId, homeDir) || "batch",
    status: summary.status,
    dryRun: Boolean(summary.dryRun),
    startedAt: scrubBatchText(summary.startedAt, homeDir),
    completedAt: scrubBatchText(summary.completedAt, homeDir),
    durationMs: nonNegInt(summary.durationMs),
    totalItems: nonNegInt(summary.totalItems),
    completedCount: nonNegInt(summary.completedCount),
    failedCount: nonNegInt(summary.failedCount),
    timedOutCount: nonNegInt(summary.timedOutCount),
    dryRunCount: nonNegInt(summary.dryRunCount),
    unroutableCount: nonNegInt(summary.unroutableCount),
    skippedGuardrailCount: nonNegInt(summary.skippedGuardrailCount),
    skippedHeadroomCount: nonNegInt(summary.skippedHeadroomCount),
    skippedFailFastCount: nonNegInt(summary.skippedFailFastCount),
    cancelledCount: nonNegInt(summary.cancelledCount),
    requestedConcurrency: nonNegInt(summary.requestedConcurrency),
    effectiveConcurrency: nonNegInt(summary.effectiveConcurrency),
    trafficClass: summary.trafficClass === "swarm" ? "swarm" : "background",
    totalPromptTokens: nonNegInt(summary.totalPromptTokens),
    totalCompletionTokens: nonNegInt(summary.totalCompletionTokens),
    totalTokens: nonNegInt(summary.totalTokens),
    totalEstimatedUsd: round4(summary.totalEstimatedUsd),
    totalEstimatedAvoidedPaygUsd: round4(summary.totalEstimatedAvoidedPaygUsd),
    advisories: [
      ...new Set((summary.advisories ?? []).map((a) => scrubBatchText(a, homeDir)).filter(Boolean)),
    ],
  };
}

/**
 * Renders a compact human-readable ASCII table summarizing a `BatchPlanReport`.
 */
export function formatBatchPlanTable(plan: BatchPlanReport, homeDir = os.homedir()): string {
  const safe = projectSafeBatchPlan(plan, homeDir);
  const lines: string[] = [];
  lines.push(
    `BATCH PLAN · items=${safe.totalItems} · planned=${safe.plannedCount} · concurrency=${safe.effectiveConcurrency}/${safe.requestedConcurrency} · traffic=${safe.trafficClass}`,
  );
  if (safe.headroomBlocked) {
    lines.push(`  Headroom: BLOCKED (${safe.headroomReasons.join("; ") || "admission denied"})`);
  } else if (safe.headroomThrottled) {
    lines.push(
      `  Headroom: THROTTLED to ${safe.effectiveConcurrency} (${safe.headroomReasons.join("; ") || "pressure"})`,
    );
  }
  if (safe.guardrailSummary) {
    lines.push(`  Guardrails: ${safe.guardrailSummary}`);
  }
  if (safe.planGroups.length > 0) {
    const groupsStr = safe.planGroups
      .map((g) => `${g.planGroup}(cap=${g.concurrencyCap}, items=${g.plannedItems})`)
      .join(", ");
    lines.push(`  Plan groups: ${groupsStr}`);
  }
  lines.push(
    `  Est. PAYG USD: $${safe.totalEstimatedUsd.toFixed(4)} · Est. avoided PAYG USD: $${safe.totalEstimatedAvoidedPaygUsd.toFixed(4)}`,
  );
  lines.push("");
  lines.push(
    "  IDX  ID                STATUS             ACCOUNT            MODEL                     POOL     SCORE",
  );
  for (const item of safe.planItems) {
    const idx = String(item.index + 1).padStart(3, " ");
    const id = item.id.slice(0, 16).padEnd(16, " ");
    const status = item.status.padEnd(18, " ");
    const acc = (item.accountId ?? "-").slice(0, 18).padEnd(18, " ");
    const model = (item.modelId ?? "-").slice(0, 25).padEnd(25, " ");
    const pool = (item.poolId ?? "-").slice(0, 8).padEnd(8, " ");
    const score = item.score !== undefined ? item.score.toFixed(3) : "-";
    lines.push(`  ${idx}  ${id}  ${status} ${acc} ${model} ${pool} ${score}`);
  }
  if (safe.advisories.length > 0) {
    lines.push("");
    lines.push("  Advisories:");
    for (const adv of safe.advisories) {
      lines.push(`    - ${adv}`);
    }
  }
  return lines.join("\n");
}

/**
 * Formats a single scrubbed NDJSON/JSONL line for a batch start event, item result, or summary.
 */
export function formatBatchResultJsonlLine(
  event: BatchStreamStartEvent | BatchItemResult | BatchRunSummary,
  homeDir = os.homedir(),
): string {
  if (event.type === "item") {
    return JSON.stringify(projectSafeBatchItemResult(event, homeDir));
  }
  if (event.type === "summary") {
    return JSON.stringify(projectSafeBatchSummary(event, homeDir));
  }
  const safeStart: BatchStreamStartEvent = {
    type: "start",
    schemaVersion: 1,
    batchId: scrubBatchText(event.batchId, homeDir) || "batch",
    startedAt: scrubBatchText(event.startedAt, homeDir),
    totalItems: nonNegInt(event.totalItems),
    requestedConcurrency: nonNegInt(event.requestedConcurrency),
    effectiveConcurrency: nonNegInt(event.effectiveConcurrency),
    trafficClass: event.trafficClass === "swarm" ? "swarm" : "background",
    dryRun: Boolean(event.dryRun),
  };
  return JSON.stringify(safeStart);
}
