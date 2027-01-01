import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ArenaRunRecord } from "./arena.js";
import type { HarnessId } from "./harnessSetup.js";
import type { HiveCoordinationStore } from "./hiveCoordination.js";
import {
  type HiveMemoryStore,
  assertSafeWorkspaceId,
  redactPotentialSecrets,
  sanitizeRelativeRepoPath,
} from "./hiveMemory.js";
import type {
  HiveLeaseMode,
  HiveRecord,
  HiveRecordKind,
  HiveScope,
  HiveScopeLease,
  HiveSignal,
  HiveSignalKind,
  HiveStalenessState,
} from "./hiveTypes.js";
import {
  UNKNOWN_REPO_NAME,
  extractSafeRepoName,
  mergeRepoUsageBreakdowns,
  sanitizeSafeRepoName,
} from "./repoAttribution.js";
import type { RecoverableStalledSession } from "./sessionHandoff.js";
import {
  type UnifiedSessionRecord,
  type UnifiedSessionsReport,
  assertSafeUnifiedSessionId,
  buildUnifiedSessionsReport,
  projectSafeUnifiedSessionsReport,
} from "./sessions.js";
import { type HeadraceStore, assertNotSymlink } from "./store.js";
import type {
  AccountRecord,
  ActiveSessionRecord,
  ActiveSessionStatus,
  LocalTelemetrySnapshot,
  ProviderKind,
  RepoUsageBreakdown,
  StalledStopReason,
  SwarmRunRecord,
  SwarmRunStatus,
  SwarmTopology,
  TaskClass,
} from "./types.js";

export const DEFAULT_WORKSPACE_HOURS = 24;
export const MIN_WORKSPACE_HOURS = 1;
export const MAX_WORKSPACE_HOURS = 720;
export const DEFAULT_WORKSPACE_LIMIT = 20;
export const MIN_WORKSPACE_LIMIT = 1;
export const MAX_WORKSPACE_LIMIT = 100;

export type WorkspaceHarness = HarnessId;

const HOUR_MS = 3_600_000;
const IDLE_THRESHOLD_MS = 10 * 60_000;
const MAX_HIVE_WORKSPACES_SCAN = 200;
const MAX_HIVE_HIGHLIGHTS_PER_SCOPE = 8;
const MAX_HIVE_CLAIMS_PER_WORKSPACE = 12;
const MAX_HIVE_SIGNALS_PER_WORKSPACE = 8;
const MAX_SIGNAL_POLL_PAGES = 25;
const SIGNAL_POLL_PAGE_SIZE = 50;
const MAX_SWARMS_PER_WORKSPACE = 6;
const MAX_ARENAS_PER_WORKSPACE = 6;
const MAX_FOCUS_FILES = 24;
const MAX_TOP_MODELS = 6;
const MAX_NEXT_COMMANDS = 6;
const MAX_SESSIONS_PER_WORKSPACE = 24;
const MAX_DOSSIER_ITEMS_PER_SECTION = 12;

const STRICT_WORKSPACE_REPO_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const HIVE_WORKSPACE_HASH_SUFFIX_RE = /^(.+)-([0-9a-f]{8})$/;
const SAFE_ENTITY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SAFE_MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,120}$/;

const FORBIDDEN_REPO_SLUGS = new Set([
  ".",
  "..",
  "unknown",
  "~home",
  "__proto__",
  "constructor",
  "prototype",
]);

const VALID_HARNESSES: ReadonlySet<WorkspaceHarness> = new Set([
  "antigravity",
  "claude",
  "codex",
  "cursor",
  "gemini",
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

const VALID_ACTIVE_STATUSES: ReadonlySet<ActiveSessionStatus> = new Set([
  "active",
  "idle",
  "running",
  "waiting",
  "stalled",
]);

const VALID_STOP_REASONS: ReadonlySet<StalledStopReason> = new Set([
  "rate_limit_burst",
  "rate_limit_weekly",
  "auth_expired",
  "needs_human",
  "normal",
]);

const VALID_LEASE_MODES: ReadonlySet<HiveLeaseMode> = new Set(["exclusive_write", "shared_read"]);

const VALID_HIVE_SCOPES: ReadonlySet<HiveScope> = new Set(["blackboard", "memory"]);

const VALID_HIVE_KINDS: ReadonlySet<HiveRecordKind> = new Set([
  "fact",
  "decision",
  "interface_contract",
  "failed_attempt",
  "open_question",
  "artifact_ref",
  "handoff_note",
  "architecture_invariant",
  "build_test_quirk",
  "known_pitfall",
  "verified_pattern",
  "domain_rule",
]);

const VALID_HIVE_STALENESS: ReadonlySet<HiveStalenessState> = new Set([
  "fresh",
  "potentially_stale",
  "expired",
]);

const VALID_SIGNAL_KINDS: ReadonlySet<HiveSignalKind> = new Set([
  "blocker",
  "contract_ready",
  "file_conflict",
  "handoff_ready",
  "verification_result",
  "question",
  "answer",
]);

const VALID_SWARM_TOPOLOGIES: ReadonlySet<SwarmTopology> = new Set([
  "dag",
  "fanout",
  "pipeline",
  "debate",
]);

const VALID_SWARM_STATUSES: ReadonlySet<SwarmRunStatus> = new Set([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

const VALID_ARENA_STATUSES: ReadonlySet<ArenaRunRecord["status"]> = new Set([
  "completed",
  "partial",
  "failed",
  "dry_run",
]);

const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set([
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

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,)]+/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)]+/gi;
const PRIVATE_OR_TEMP_PATH_REGEX =
  /(?:\/private\/[^\s"'`:,;<>|()[\]{}]+|(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`:,;<>|()[\]{}]+)/gi;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_CHECK_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{3,}/gi;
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

const SECRET_PREFIX_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const UUID_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;
const HEX_CHECK_REGEX = /[0-9a-f]{32,}/i;

const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const CLOSED_NEXT_COMMAND_PATTERNS: readonly RegExp[] = [
  /^headrace handoff [a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/,
  /^headrace sessions --repo [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
  /^headrace workspace show [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
  /^headrace workspace handoff [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(?: --format (?:markdown|json))?$/,
  /^headrace efficiency --hours \d{1,3}$/,
  /^headrace swarm status [a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/,
];

const RESERVED_WORKSPACE_WORDS = new Set([
  "headrace",
  "claude",
  "codex",
  "cursor",
  "gemini",
  "antigravity",
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "local",
  "custom",
  "workspace",
  "workspaces",
  "handoff",
  "dossier",
  "session",
  "sessions",
  "active",
  "stalled",
  "idle",
  "running",
  "waiting",
  "hive",
  "swarm",
  "swarms",
  "arena",
  "arenas",
  "memory",
  "blackboard",
  "claim",
  "claims",
  "lease",
  "leases",
  "signal",
  "signals",
  "cache",
  "tokens",
  "spend",
  "cost",
  "unknown",
  "redacted",
  "admin",
  "root",
  "user",
  "home",
  "private",
  "public",
  "verified",
  "unverified",
  "fresh",
  "stale",
  "expired",
  "completed",
  "failed",
  "pending",
  "cancelled",
  "partial",
  "markdown",
  "json",
  "none",
  "hours",
  "limit",
  "repo",
  "repos",
  "files",
  "next",
  "commands",
  "brief",
  "summary",
  "context",
  "focus",
  "blockers",
  "decisions",
  "invariants",
  "pitfalls",
  "questions",
  "attempts",
  "exclusive",
  "shared",
  "write",
  "read",
]);

/**
 * Strict privacy boundary enforced on every Hive Memory & Coordination query inside
 * workspace reports and handoff dossiers: regulated/ZDR records and quarantined
 * sandbox records/leases/signals can never enter workspace context.
 */
export const WORKSPACE_HIVE_PRIVACY_BOUNDARY = Object.freeze({
  maxTrustTier: "private" as const,
  allowZeroDataRetention: false as const,
  includeQuarantined: false as const,
});

export class WorkspacesValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacesValidationError";
  }
}

export class WorkspacesNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacesNotFoundError";
  }
}

export interface WorkspaceSessionDigest {
  sessionId: string;
  harness: WorkspaceHarness;
  provider: ProviderKind;
  state: "active" | "stalled";
  activityState: ActiveSessionStatus;
  idle: boolean;
  ageHuman: string;
  accountLabel: string;
  model?: string;
  lastActivityAt: string;
  stopReason?: StalledStopReason;
  resetsAt?: string;
  stallDetail?: string;
  handoffTarget?: {
    accountId: string;
    accountLabel: string;
    provider: ProviderKind;
    modelId: string;
  };
  handoffCommand?: string;
}

export interface WorkspaceUsageSummary {
  turns: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  cacheHitPct: number | null;
  estimatedCostUsd: number;
  providers: ProviderKind[];
  topModels: string[];
}

export interface WorkspaceHiveClaimDigest {
  leaseId: string;
  agentId: string;
  role?: string;
  mode: HiveLeaseMode;
  scopePaths: string[];
  intent: string;
  expiresAt: string;
}

export interface WorkspaceHiveHighlight {
  id: string;
  scope: HiveScope;
  kind: HiveRecordKind;
  title: string;
  summary: string;
  verificationStatus: "verified" | "unverified";
  staleness: HiveStalenessState;
  relatedFiles: string[];
  updatedAt: string;
}

export interface WorkspaceHiveSignalDigest {
  seq: number;
  signalId: string;
  kind: HiveSignalKind;
  fromAgentId: string;
  fromRole?: string;
  scopeFiles: string[];
  summary: string;
  createdAt: string;
}

export interface WorkspaceHiveSummary {
  workspaceIds: string[];
  activeClaimCount: number;
  blackboardCount: number;
  memoryCount: number;
  verifiedCount: number;
  potentiallyStaleCount: number;
  signalCount: number;
  activeClaims: WorkspaceHiveClaimDigest[];
  blackboardHighlights: WorkspaceHiveHighlight[];
  memoryHighlights: WorkspaceHiveHighlight[];
  recentSignals: WorkspaceHiveSignalDigest[];
}

export interface WorkspaceSwarmDigest {
  swarmId: string;
  topology: SwarmTopology;
  status: SwarmRunStatus;
  goal: string;
  workerCount: number;
  completedWorkers: number;
  failedWorkers: number;
  updatedAt: string;
  summary?: string;
}

export interface WorkspaceArenaDigest {
  arenaId: string;
  taskClass: TaskClass;
  status: ArenaRunRecord["status"];
  promptPreview: string;
  contestantCount: number;
  winnerModelId?: string;
  winnerAccountLabel?: string;
  completedAt: string;
}

export interface WorkspaceContextSummary {
  repo: string;
  harnesses: WorkspaceHarness[];
  activeSessions: number;
  stalledSessions: number;
  idleSessions: number;
  sessions: WorkspaceSessionDigest[];
  usage: WorkspaceUsageSummary;
  hive: WorkspaceHiveSummary;
  recentSwarms: WorkspaceSwarmDigest[];
  recentArenas: WorkspaceArenaDigest[];
  lastActivityAt: string | null;
  nextCommands: string[];
}

export interface WorkspacesReport {
  schemaVersion: 1;
  capturedAt: string;
  hours: number;
  limit: number;
  totalCount: number;
  workspaces: WorkspaceContextSummary[];
}

export interface WorkspaceHandoffDossier {
  schemaVersion: 1;
  capturedAt: string;
  hours: number;
  repo: string;
  workspace: WorkspaceContextSummary;
  focusFiles: string[];
  activeBlockers: string[];
  keyDecisions: string[];
  verifiedInvariants: string[];
  knownPitfalls: string[];
  openQuestions: string[];
  failedAttempts: string[];
  nextCommands: string[];
  markdown: string;
}

export interface BuildWorkspacesReportInput {
  store?: HeadraceStore;
  hiveStore?: HiveMemoryStore;
  coordStore?: HiveCoordinationStore;
  telemetry?: LocalTelemetrySnapshot;
  accounts?: readonly AccountRecord[];
  recoverableStalled?: readonly RecoverableStalledSession[];
  unifiedSessions?: UnifiedSessionsReport;
  swarms?: readonly SwarmRunRecord[];
  arenas?: readonly ArenaRunRecord[];
  hours?: number;
  limit?: number;
  repo?: string;
  nowMs?: number;
  homeDir?: string;
}

export interface BuildWorkspaceHandoffDossierInput extends BuildWorkspacesReportInput {
  repo: string;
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

function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * Strips 7-bit ANSI (CSI, OSC, DCS, SOS, PM, APC, 2-byte ESC), 8-bit C1 (`0x80..0x9f`),
 * and all C0/DEL control characters in O(n) time.
 */
function stripWorkspaceAnsiAndControlChars(raw: string, preserveNewlines = false): string {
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
    // Container/sandbox environments without /etc/passwd may throw.
  }
  const homeUser = extractUsernameFromHomeDir(homeDir);
  if (homeUser && homeUser.length >= 3) candidates.add(homeUser);
  const realHomeUser = extractUsernameFromHomeDir(safeRealpathSync(homeDir));
  if (realHomeUser && realHomeUser.length >= 3) candidates.add(realHomeUser);
  const procHomeUser = extractUsernameFromHomeDir(os.homedir());
  if (procHomeUser && procHomeUser.length >= 3) candidates.add(procHomeUser);

  return [...candidates]
    .filter((u) => u.length >= 3 && !RESERVED_WORKSPACE_WORDS.has(u.toLowerCase()))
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

function scrubWorkspaceTextCore(raw: string, homeDir: string, preserveNewlines: boolean): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripWorkspaceAnsiAndControlChars(raw, preserveNewlines);

  // Redact file:// URIs and Windows user paths first.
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
 * unanchored secret prefixes, opaque account IDs, and 32+ hex tokens from workspace text.
 */
export function scrubWorkspaceText(raw: string, homeDir = os.homedir()): string {
  return scrubWorkspaceTextCore(raw, homeDir, false);
}

function scrubWorkspaceMultiline(raw: string, homeDir = os.homedir()): string {
  return scrubWorkspaceTextCore(raw, homeDir, true);
}

/**
 * Strictly validates a workspace repository slug matching `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/`.
 * Rejects untrimmed strings, `unknown`, `~home`, `.`, `..`, prototype keys, paths, emails,
 * UUIDs, 32+ hex hashes, unanchored secret prefixes, ANSI/control chars, and host OS usernames.
 */
export function assertSafeWorkspaceRepoSlug(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string") {
    throw new WorkspacesValidationError(
      "Invalid workspace repository slug: expected a non-empty string.",
    );
  }
  if (raw !== raw.trim()) {
    throw new WorkspacesValidationError(
      "Invalid workspace repository slug: leading or trailing whitespace is not allowed.",
    );
  }
  if (!raw || raw.length > 64 || hasControlChar(raw)) {
    throw new WorkspacesValidationError(
      "Invalid workspace repository slug: expected 1-64 safe characters with no control characters.",
    );
  }
  const lower = raw.toLowerCase();
  if (
    FORBIDDEN_REPO_SLUGS.has(raw) ||
    FORBIDDEN_REPO_SLUGS.has(lower) ||
    raw === UNKNOWN_REPO_NAME ||
    raw.includes("..") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("@") ||
    raw.includes(":") ||
    !STRICT_WORKSPACE_REPO_SLUG_RE.test(raw) ||
    EMAIL_CHECK_REGEX.test(raw) ||
    UUID_CHECK_REGEX.test(raw) ||
    HEX_CHECK_REGEX.test(raw) ||
    SECRET_PREFIX_CHECK_REGEX.test(raw) ||
    redactPotentialSecrets(raw) !== raw ||
    containsHostOsUsername(raw, homeDir)
  ) {
    throw new WorkspacesValidationError(
      "Invalid workspace repository slug: expected 1-64 safe characters matching ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$ (no paths, emails, UUIDs, secrets, host usernames, or reserved names).",
    );
  }
  return raw;
}

function trySafeWorkspaceRepoSlug(raw: unknown, homeDir: string): string | null {
  if (typeof raw !== "string") return null;
  try {
    return assertSafeWorkspaceRepoSlug(raw, homeDir);
  } catch {
    return null;
  }
}

/**
 * Extracts a safe repository slug from a deterministic Hive `workspaceId` (e.g.
 * `headrace-a1b2c3d4` produced by `resolveWorkspaceId()` -> `headrace`), stripping
 * the trailing `-[0-9a-f]{8}` hash suffix and validating with `assertSafeWorkspaceRepoSlug`.
 * Returns `null` for unsafe, unknown, path-like, secret-bearing, or host-username IDs.
 */
export function extractRepoSlugFromHiveWorkspaceId(
  wsId: string,
  homeDir = os.homedir(),
): string | null {
  if (typeof wsId !== "string" || !wsId || wsId !== wsId.trim() || hasControlChar(wsId)) {
    return null;
  }
  if (
    UUID_CHECK_REGEX.test(wsId) ||
    HEX_CHECK_REGEX.test(wsId) ||
    SECRET_PREFIX_CHECK_REGEX.test(wsId) ||
    EMAIL_CHECK_REGEX.test(wsId) ||
    wsId.includes("/") ||
    wsId.includes("\\") ||
    wsId.includes("..") ||
    redactPotentialSecrets(wsId) !== wsId
  ) {
    return null;
  }

  const hashMatch = HIVE_WORKSPACE_HASH_SUFFIX_RE.exec(wsId);
  const candidate = hashMatch?.[1] ? hashMatch[1] : wsId;
  return trySafeWorkspaceRepoSlug(candidate, homeDir);
}

/**
 * Strictly validates the `hours` workspace window (`1..720`, integer only).
 * Returns `DEFAULT_WORKSPACE_HOURS` (24) when `raw === undefined`.
 */
export function parseWorkspaceHours(raw: unknown): number {
  if (raw === undefined) return DEFAULT_WORKSPACE_HOURS;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < MIN_WORKSPACE_HOURS || raw > MAX_WORKSPACE_HOURS) {
      throw new WorkspacesValidationError(
        `Invalid workspace window 'hours': expected an integer between ${MIN_WORKSPACE_HOURS} and ${MAX_WORKSPACE_HOURS}.`,
      );
    }
    return raw;
  }
  if (typeof raw === "string") {
    if (raw !== raw.trim() || !/^\d+$/.test(raw)) {
      throw new WorkspacesValidationError(
        `Invalid workspace window 'hours': expected an integer between ${MIN_WORKSPACE_HOURS} and ${MAX_WORKSPACE_HOURS}.`,
      );
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < MIN_WORKSPACE_HOURS || parsed > MAX_WORKSPACE_HOURS) {
      throw new WorkspacesValidationError(
        `Invalid workspace window 'hours': expected an integer between ${MIN_WORKSPACE_HOURS} and ${MAX_WORKSPACE_HOURS}.`,
      );
    }
    return parsed;
  }
  throw new WorkspacesValidationError(
    `Invalid workspace window 'hours': expected an integer between ${MIN_WORKSPACE_HOURS} and ${MAX_WORKSPACE_HOURS}.`,
  );
}

/**
 * Strictly validates the `limit` workspace list bound (`1..100`, integer only).
 * Returns `DEFAULT_WORKSPACE_LIMIT` (20) when `raw === undefined`.
 */
export function parseWorkspaceLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_WORKSPACE_LIMIT;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < MIN_WORKSPACE_LIMIT || raw > MAX_WORKSPACE_LIMIT) {
      throw new WorkspacesValidationError(
        `Invalid workspace 'limit': expected an integer between ${MIN_WORKSPACE_LIMIT} and ${MAX_WORKSPACE_LIMIT}.`,
      );
    }
    return raw;
  }
  if (typeof raw === "string") {
    if (raw !== raw.trim() || !/^\d+$/.test(raw)) {
      throw new WorkspacesValidationError(
        `Invalid workspace 'limit': expected an integer between ${MIN_WORKSPACE_LIMIT} and ${MAX_WORKSPACE_LIMIT}.`,
      );
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < MIN_WORKSPACE_LIMIT || parsed > MAX_WORKSPACE_LIMIT) {
      throw new WorkspacesValidationError(
        `Invalid workspace 'limit': expected an integer between ${MIN_WORKSPACE_LIMIT} and ${MAX_WORKSPACE_LIMIT}.`,
      );
    }
    return parsed;
  }
  throw new WorkspacesValidationError(
    `Invalid workspace 'limit': expected an integer between ${MIN_WORKSPACE_LIMIT} and ${MAX_WORKSPACE_LIMIT}.`,
  );
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim() && raw.length <= 64) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function formatAgeHuman(ageMs: number): string {
  const safeMs = Number.isFinite(ageMs) && ageMs > 0 ? ageMs : 0;
  const totalSeconds = Math.floor(safeMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(safeMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function sanitizeSafeModelSlug(raw: unknown, homeDir: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripWorkspaceAnsiAndControlChars(raw).trim();
  if (
    !cleaned ||
    cleaned.includes("@") ||
    cleaned.includes("..") ||
    cleaned.includes("\\") ||
    cleaned.startsWith("/") ||
    /^file:/i.test(cleaned) ||
    UUID_CHECK_REGEX.test(cleaned) ||
    HEX_CHECK_REGEX.test(cleaned) ||
    SECRET_PREFIX_CHECK_REGEX.test(cleaned) ||
    redactPotentialSecrets(cleaned) !== cleaned ||
    containsHostOsUsername(cleaned, homeDir) ||
    !SAFE_MODEL_SLUG_RE.test(cleaned)
  ) {
    return undefined;
  }
  return cleaned;
}

function sanitizeSafeEntityId(raw: unknown, homeDir: string, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = stripWorkspaceAnsiAndControlChars(raw).trim();
  if (
    !cleaned ||
    cleaned.includes("..") ||
    cleaned.includes("/") ||
    cleaned.includes("\\") ||
    cleaned.includes("@") ||
    !SAFE_ENTITY_ID_RE.test(cleaned) ||
    UUID_CHECK_REGEX.test(cleaned) ||
    HEX_CHECK_REGEX.test(cleaned) ||
    SECRET_PREFIX_CHECK_REGEX.test(cleaned) ||
    redactPotentialSecrets(cleaned) !== cleaned ||
    containsHostOsUsername(cleaned, homeDir)
  ) {
    return fallback;
  }
  return cleaned;
}

function sanitizeSafeRelatedFileList(
  files: readonly unknown[] | undefined,
  homeDir: string,
  cap = MAX_FOCUS_FILES,
): string[] {
  if (!Array.isArray(files)) return [];
  const out = new Set<string>();
  for (const raw of files) {
    if (typeof raw !== "string") continue;
    const stripped = stripWorkspaceAnsiAndControlChars(raw).trim();
    const rel = sanitizeRelativeRepoPath(stripped);
    if (!rel) continue;
    if (
      SECRET_PREFIX_CHECK_REGEX.test(rel) ||
      UUID_CHECK_REGEX.test(rel) ||
      HEX_CHECK_REGEX.test(rel) ||
      EMAIL_CHECK_REGEX.test(rel) ||
      redactPotentialSecrets(rel) !== rel ||
      containsHostOsUsername(rel, homeDir)
    ) {
      continue;
    }
    const scrubbed = scrubWorkspaceText(rel, homeDir);
    if (scrubbed !== rel) continue;
    out.add(rel);
    if (out.size >= cap) break;
  }
  return [...out].sort();
}

function isSafeNonQuarantinedNonRegulatedRecord(record: HiveRecord): boolean {
  return (
    record.status === "active" &&
    record.verificationStatus !== "quarantined" &&
    record.provenance.origin !== "sandbox" &&
    (record.trustTier === "public" || record.trustTier === "private") &&
    record.requireZeroDataRetention !== true
  );
}

function isSafeNonQuarantinedNonRegulatedLease(lease: HiveScopeLease): boolean {
  return (
    lease.quarantined !== true &&
    lease.origin !== "sandbox" &&
    (lease.trustTier === "public" || lease.trustTier === "private") &&
    lease.requireZeroDataRetention !== true
  );
}

function isSafeNonQuarantinedNonRegulatedSignal(signal: HiveSignal): boolean {
  return (
    signal.quarantined !== true &&
    signal.origin !== "sandbox" &&
    (signal.trustTier === "public" || signal.trustTier === "private") &&
    signal.requireZeroDataRetention !== true
  );
}

function isUnexpiredHiveSignal(signal: HiveSignal, nowMs: number): boolean {
  const exp = Date.parse(signal.expiresAt);
  return Number.isFinite(exp) && exp > nowMs;
}

function listCoordStoreWorkspaceIds(coordStore: HiveCoordinationStore | undefined): string[] {
  if (!coordStore) return [];
  try {
    assertNotSymlink(coordStore.homeDir);
    assertNotSymlink(path.join(coordStore.homeDir, "state"));
    assertNotSymlink(coordStore.coordDir);
    const entries = fs.readdirSync(coordStore.coordDir, { withFileTypes: true });
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json")) continue;
      const rawId = entry.name.slice(0, -".json".length);
      try {
        ids.push(assertSafeWorkspaceId(rawId));
      } catch {
        // Ignore unexpected files.
      }
      if (ids.length >= MAX_HIVE_WORKSPACES_SCAN) break;
    }
    ids.sort();
    return ids;
  } catch {
    return [];
  }
}

function inferHarnessFromAgentId(agentId: string): WorkspaceHarness | null {
  const lower = agentId.trim().toLowerCase();
  for (const h of VALID_HARNESSES) {
    if (
      lower === h ||
      lower.startsWith(`${h}-`) ||
      lower.startsWith(`${h}_`) ||
      lower.startsWith(`${h}:`) ||
      lower.startsWith(`${h}/`)
    ) {
      return h;
    }
  }
  return null;
}

function isCursorActiveSession(session: ActiveSessionRecord): boolean {
  const source = typeof session.source === "string" ? session.source.toLowerCase() : "";
  const label = typeof session.accountLabel === "string" ? session.accountLabel.toLowerCase() : "";
  return source.includes("cursor") || label.includes("cursor");
}

function resolveSwarmRepoSlug(
  run: SwarmRunRecord,
  homeDir: string,
): { repo: string; preferDisplaySlug: boolean } | null {
  const wsPath = run.workspacePath ?? run.spec?.workspacePath;
  let fromPath: string | null = null;
  if (typeof wsPath === "string" && wsPath.trim()) {
    const extracted = extractSafeRepoName(wsPath, homeDir);
    fromPath = trySafeWorkspaceRepoSlug(extracted, homeDir);
  }
  const wsId = run.workspaceId ?? run.spec?.workspaceId;
  if (typeof wsId === "string" && wsId.trim()) {
    const fromWs = extractRepoSlugFromHiveWorkspaceId(wsId.trim(), homeDir);
    if (fromWs) {
      if (fromPath && fromPath.toLowerCase() === fromWs.toLowerCase()) {
        return { repo: fromPath, preferDisplaySlug: true };
      }
      return { repo: fromWs, preferDisplaySlug: false };
    }
  }
  if (fromPath) {
    return { repo: fromPath, preferDisplaySlug: true };
  }
  return null;
}

function resolveArenaRepoSlugs(
  run: ArenaRunRecord,
  knownRepos: ReadonlySet<string>,
  homeDir: string,
): string[] {
  const matches = new Set<string>();
  const extra = run as unknown as { workspaceId?: unknown; repo?: unknown };
  if (typeof extra.workspaceId === "string" && extra.workspaceId.trim()) {
    const fromWs = extractRepoSlugFromHiveWorkspaceId(extra.workspaceId.trim(), homeDir);
    if (fromWs) matches.add(fromWs);
  }
  if (typeof extra.repo === "string" && extra.repo.trim()) {
    const fromRepo = trySafeWorkspaceRepoSlug(extra.repo.trim(), homeDir);
    if (fromRepo) matches.add(fromRepo);
  }
  if (matches.size > 0) {
    return [...matches];
  }

  const prompt = typeof run.prompt === "string" ? run.prompt : "";
  if (!prompt.trim()) return [];

  // Check explicit `repo:<slug>` or `workspace:<slug>` markers in prompt.
  const tagRegex = /\b(?:repo|workspace):([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\b/gi;
  for (const m of prompt.matchAll(tagRegex)) {
    const candidate = m[1];
    if (!candidate) continue;
    const fromWs = extractRepoSlugFromHiveWorkspaceId(candidate, homeDir);
    if (fromWs) {
      matches.add(fromWs);
    } else {
      const safe = trySafeWorkspaceRepoSlug(candidate, homeDir);
      if (safe) matches.add(safe);
    }
  }
  if (matches.size > 0) {
    return [...matches];
  }

  // Otherwise match against already-discovered repo slugs (length >= 3) at token boundaries.
  for (const repo of knownRepos) {
    if (repo.length < 3) continue;
    const re = new RegExp(`(?<![a-zA-Z0-9._-])${escapeRegex(repo)}(?![a-zA-Z0-9._-])`, "i");
    if (re.test(prompt)) {
      matches.add(repo);
    }
  }
  return [...matches];
}

function isClosedNextCommand(cmd: string, homeDir: string): boolean {
  if (typeof cmd !== "string" || !cmd || cmd !== cmd.trim() || hasControlChar(cmd)) return false;
  if (scrubWorkspaceText(cmd, homeDir) !== cmd) return false;
  return CLOSED_NEXT_COMMAND_PATTERNS.some((re) => re.test(cmd));
}

function buildClosedNextCommands(params: {
  repo: string;
  hours: number;
  sessions: readonly WorkspaceSessionDigest[];
  usage: WorkspaceUsageSummary;
  hive: WorkspaceHiveSummary;
  recentSwarms: readonly WorkspaceSwarmDigest[];
  forDossier: boolean;
  homeDir: string;
}): string[] {
  const cmds: string[] = [];
  const pushIfValid = (cmd: string) => {
    if (cmds.length >= MAX_NEXT_COMMANDS) return;
    if (!cmds.includes(cmd) && isClosedNextCommand(cmd, params.homeDir)) {
      cmds.push(cmd);
    }
  };

  for (const s of params.sessions) {
    if (s.state === "stalled") {
      pushIfValid(`headrace handoff ${s.sessionId}`);
      if (cmds.length >= 2) break;
    }
  }

  if (params.sessions.length > 0) {
    pushIfValid(`headrace sessions --repo ${params.repo}`);
  }

  if (!params.forDossier) {
    pushIfValid(`headrace workspace handoff ${params.repo} --format markdown`);
  } else {
    pushIfValid(`headrace workspace show ${params.repo}`);
  }

  const totalPromptTokens =
    params.usage.inputTokens + params.usage.cacheReadTokens + params.usage.cacheCreationTokens;
  if (
    params.usage.cacheHitPct !== null &&
    params.usage.cacheHitPct < 50 &&
    totalPromptTokens >= 50_000
  ) {
    pushIfValid(`headrace efficiency --hours ${params.hours}`);
  }

  const activeOrLatestSwarm =
    params.recentSwarms.find((sw) => sw.status === "running" || sw.status === "pending") ??
    params.recentSwarms[0];
  if (activeOrLatestSwarm) {
    pushIfValid(`headrace swarm status ${activeOrLatestSwarm.swarmId}`);
  }

  if (params.forDossier && cmds.length < MAX_NEXT_COMMANDS) {
    pushIfValid(`headrace workspace handoff ${params.repo} --format markdown`);
  } else if (!params.forDossier && cmds.length < MAX_NEXT_COMMANDS) {
    pushIfValid(`headrace workspace show ${params.repo}`);
  }

  return cmds;
}

interface WorkspaceAccumulator {
  repo: string;
  hasPreferredDisplaySlug: boolean;
  harnesses: Set<WorkspaceHarness>;
  sessionsById: Map<string, WorkspaceSessionDigest>;
  usage: {
    turns: number;
    sessions: number;
    inputTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    providers: Set<ProviderKind>;
    topModels: string[];
  };
  hiveWorkspaceIds: Set<string>;
  hiveClaimsById: Map<string, WorkspaceHiveClaimDigest>;
  hiveBlackboardById: Map<string, WorkspaceHiveHighlight>;
  hiveMemoryById: Map<string, WorkspaceHiveHighlight>;
  hiveSignalsById: Map<string, WorkspaceHiveSignalDigest>;
  verifiedRecordIds: Set<string>;
  staleRecordIds: Set<string>;
  swarmsById: Map<string, WorkspaceSwarmDigest>;
  arenasById: Map<string, WorkspaceArenaDigest>;
  lastActivityMs: number;
}

function hasUppercaseChars(value: string): boolean {
  return value !== value.toLowerCase();
}

function createWorkspaceAccumulator(
  repo: string,
  hasPreferredDisplaySlug: boolean,
): WorkspaceAccumulator {
  return {
    repo,
    hasPreferredDisplaySlug,
    harnesses: new Set<WorkspaceHarness>(),
    sessionsById: new Map(),
    usage: {
      turns: 0,
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      providers: new Set<ProviderKind>(),
      topModels: [],
    },
    hiveWorkspaceIds: new Set<string>(),
    hiveClaimsById: new Map(),
    hiveBlackboardById: new Map(),
    hiveMemoryById: new Map(),
    hiveSignalsById: new Map(),
    verifiedRecordIds: new Set<string>(),
    staleRecordIds: new Set<string>(),
    swarmsById: new Map(),
    arenasById: new Map(),
    lastActivityMs: 0,
  };
}

function recordActivity(acc: WorkspaceAccumulator, tsMs: number | null): void {
  if (tsMs !== null && Number.isFinite(tsMs) && tsMs > acc.lastActivityMs) {
    acc.lastActivityMs = tsMs;
  }
}

function sessionRecordToDigest(
  session: UnifiedSessionRecord,
  homeDir: string,
): WorkspaceSessionDigest {
  const safeId = sanitizeSafeEntityId(session.sessionId, homeDir, "session-unknown");
  const safeHarness: WorkspaceHarness = VALID_HARNESSES.has(session.tool as WorkspaceHarness)
    ? (session.tool as WorkspaceHarness)
    : "claude";
  const safeProvider: ProviderKind = VALID_PROVIDERS.has(session.provider)
    ? session.provider
    : "custom";
  const safeModel = sanitizeSafeModelSlug(session.model, homeDir);
  const safeAccountLabel = scrubWorkspaceText(session.accountLabel, homeDir) || safeHarness;
  const safeStallDetail = session.stallDetail
    ? scrubWorkspaceText(session.stallDetail, homeDir) || undefined
    : undefined;
  const safeStopReason =
    session.stopReason && VALID_STOP_REASONS.has(session.stopReason)
      ? session.stopReason
      : undefined;

  let handoffTarget: WorkspaceSessionDigest["handoffTarget"];
  if (session.handoffTarget && typeof session.handoffTarget === "object") {
    const targetAccountId = sanitizeSafeEntityId(
      session.handoffTarget.accountId,
      homeDir,
      "account",
    );
    const targetLabel =
      scrubWorkspaceText(session.handoffTarget.accountLabel, homeDir) || targetAccountId;
    const targetProvider = VALID_PROVIDERS.has(session.handoffTarget.provider)
      ? session.handoffTarget.provider
      : "custom";
    const targetModel = sanitizeSafeModelSlug(session.handoffTarget.modelId, homeDir) ?? "unknown";
    handoffTarget = {
      accountId: targetAccountId,
      accountLabel: targetLabel,
      provider: targetProvider,
      modelId: targetModel,
    };
  }

  let safeCmd: string | undefined;
  try {
    const validatedId = assertSafeUnifiedSessionId(safeId);
    safeCmd = `headrace handoff ${validatedId}`;
  } catch {
    safeCmd = undefined;
  }

  return {
    sessionId: safeId,
    harness: safeHarness,
    provider: safeProvider,
    state: session.state === "stalled" ? "stalled" : "active",
    activityState: VALID_ACTIVE_STATUSES.has(session.activityState)
      ? session.activityState
      : session.state === "stalled"
        ? "stalled"
        : "active",
    idle: session.state !== "stalled" && Boolean(session.idle),
    ageHuman: scrubWorkspaceText(session.ageHuman, homeDir) || "0s",
    accountLabel: safeAccountLabel,
    ...(safeModel ? { model: safeModel } : {}),
    lastActivityAt:
      parseTimestampMs(session.lastActivityAt) !== null
        ? new Date(parseTimestampMs(session.lastActivityAt) ?? 0).toISOString()
        : new Date(0).toISOString(),
    ...(safeStopReason ? { stopReason: safeStopReason } : {}),
    ...(parseTimestampMs(session.resetsAt) !== null
      ? { resetsAt: new Date(parseTimestampMs(session.resetsAt) ?? 0).toISOString() }
      : {}),
    ...(safeStallDetail ? { stallDetail: safeStallDetail } : {}),
    ...(handoffTarget ? { handoffTarget } : {}),
    ...(safeCmd ? { handoffCommand: safeCmd } : {}),
  };
}

function hiveRecordToHighlight(record: HiveRecord, homeDir: string): WorkspaceHiveHighlight {
  const safeId = sanitizeSafeEntityId(record.id, homeDir, "hive_record");
  const safeScope: HiveScope = VALID_HIVE_SCOPES.has(record.scope) ? record.scope : "blackboard";
  const safeKind: HiveRecordKind = VALID_HIVE_KINDS.has(record.kind) ? record.kind : "fact";
  const safeTitle = scrubWorkspaceText(record.title, homeDir).slice(0, 140) || "Untitled finding";
  const safeSummary = scrubWorkspaceText(record.summary, homeDir).slice(0, 320) || safeTitle;
  const safeFiles = sanitizeSafeRelatedFileList(record.relatedFiles, homeDir, 12);
  const safeUpdatedMs = parseTimestampMs(record.updatedAt);

  return {
    id: safeId,
    scope: safeScope,
    kind: safeKind,
    title: safeTitle,
    summary: safeSummary,
    verificationStatus: record.verificationStatus === "verified" ? "verified" : "unverified",
    staleness: VALID_HIVE_STALENESS.has(record.staleness) ? record.staleness : "fresh",
    relatedFiles: safeFiles,
    updatedAt:
      safeUpdatedMs !== null ? new Date(safeUpdatedMs).toISOString() : new Date(0).toISOString(),
  };
}

function hiveLeaseToClaimDigest(lease: HiveScopeLease, homeDir: string): WorkspaceHiveClaimDigest {
  const safeLeaseId = sanitizeSafeEntityId(lease.leaseId, homeDir, "lease");
  const safeAgentId = scrubWorkspaceText(lease.agentId, homeDir).slice(0, 80) || "agent";
  const safeRole = lease.role ? scrubWorkspaceText(lease.role, homeDir).slice(0, 64) : undefined;
  const safeMode: HiveLeaseMode = VALID_LEASE_MODES.has(lease.mode)
    ? lease.mode
    : "exclusive_write";
  const safePaths = sanitizeSafeRelatedFileList(lease.scopePaths, homeDir, 12);
  const safeIntent = scrubWorkspaceText(lease.intent, homeDir).slice(0, 200) || "Active work";
  const safeExpiresMs = parseTimestampMs(lease.expiresAt);

  return {
    leaseId: safeLeaseId,
    agentId: safeAgentId,
    ...(safeRole ? { role: safeRole } : {}),
    mode: safeMode,
    scopePaths: safePaths,
    intent: safeIntent,
    expiresAt:
      safeExpiresMs !== null ? new Date(safeExpiresMs).toISOString() : new Date(0).toISOString(),
  };
}

function hiveSignalToDigest(signal: HiveSignal, homeDir: string): WorkspaceHiveSignalDigest {
  const safeSignalId = sanitizeSafeEntityId(signal.signalId, homeDir, "sig");
  const safeKind: HiveSignalKind = VALID_SIGNAL_KINDS.has(signal.kind) ? signal.kind : "blocker";
  const safeFromAgentId = scrubWorkspaceText(signal.fromAgentId, homeDir).slice(0, 80) || "agent";
  const safeFromRole = signal.fromRole
    ? scrubWorkspaceText(signal.fromRole, homeDir).slice(0, 64)
    : undefined;
  const safeScopeFiles = sanitizeSafeRelatedFileList(signal.scopeFiles, homeDir, 12);
  const safeSummary = scrubWorkspaceText(signal.summary, homeDir).slice(0, 240) || "Signal";
  const safeCreatedMs = parseTimestampMs(signal.createdAt);

  return {
    seq: nonNegInt(signal.seq),
    signalId: safeSignalId,
    kind: safeKind,
    fromAgentId: safeFromAgentId,
    ...(safeFromRole ? { fromRole: safeFromRole } : {}),
    scopeFiles: safeScopeFiles,
    summary: safeSummary,
    createdAt:
      safeCreatedMs !== null ? new Date(safeCreatedMs).toISOString() : new Date(0).toISOString(),
  };
}

interface FullWorkspaceHiveCollections {
  allClaims: WorkspaceHiveClaimDigest[];
  allBlackboard: WorkspaceHiveHighlight[];
  allMemory: WorkspaceHiveHighlight[];
  allSignals: WorkspaceHiveSignalDigest[];
}

function sortWorkspaceHighlights(list: WorkspaceHiveHighlight[]): WorkspaceHiveHighlight[] {
  return [...list].sort((a, b) => {
    const aVer = a.verificationStatus === "verified" ? 1 : 0;
    const bVer = b.verificationStatus === "verified" ? 1 : 0;
    if (aVer !== bVer) return bVer - aVer;
    const dt = (parseTimestampMs(b.updatedAt) ?? 0) - (parseTimestampMs(a.updatedAt) ?? 0);
    if (dt !== 0) return dt;
    return a.id.localeCompare(b.id);
  });
}

function finalizeWorkspaceSummary(
  acc: WorkspaceAccumulator,
  hours: number,
  homeDir: string,
): { summary: WorkspaceContextSummary; fullHive: FullWorkspaceHiveCollections } {
  const sessions = [...acc.sessionsById.values()]
    .sort((a, b) => {
      if (a.state !== b.state) return a.state === "stalled" ? -1 : 1;
      const dt =
        (parseTimestampMs(b.lastActivityAt) ?? 0) - (parseTimestampMs(a.lastActivityAt) ?? 0);
      if (dt !== 0) return dt;
      return a.sessionId.localeCompare(b.sessionId);
    })
    .slice(0, MAX_SESSIONS_PER_WORKSPACE);

  let activeSessions = 0;
  let stalledSessions = 0;
  let idleSessions = 0;
  for (const s of sessions) {
    if (s.state === "stalled") {
      stalledSessions += 1;
    } else {
      activeSessions += 1;
      if (s.idle) idleSessions += 1;
    }
  }

  const totalPromptTokens =
    acc.usage.inputTokens + acc.usage.cacheReadTokens + acc.usage.cacheCreationTokens;
  const cacheHitPct =
    totalPromptTokens > 0 ? round2((acc.usage.cacheReadTokens / totalPromptTokens) * 100) : null;

  const usage: WorkspaceUsageSummary = {
    turns: acc.usage.turns,
    sessions: acc.usage.sessions,
    inputTokens: acc.usage.inputTokens,
    outputTokens: acc.usage.outputTokens,
    thinkingTokens: acc.usage.thinkingTokens,
    cacheReadTokens: acc.usage.cacheReadTokens,
    cacheCreationTokens: acc.usage.cacheCreationTokens,
    totalTokens: acc.usage.totalTokens,
    cacheHitPct,
    estimatedCostUsd: round4(acc.usage.estimatedCostUsd),
    providers: [...acc.usage.providers].sort(),
    topModels: acc.usage.topModels.slice(0, MAX_TOP_MODELS),
  };

  const allClaims = [...acc.hiveClaimsById.values()].sort((a, b) => {
    const dt = (parseTimestampMs(a.expiresAt) ?? 0) - (parseTimestampMs(b.expiresAt) ?? 0);
    if (dt !== 0) return dt;
    return a.leaseId.localeCompare(b.leaseId);
  });
  const activeClaims = allClaims.slice(0, MAX_HIVE_CLAIMS_PER_WORKSPACE);

  const allBlackboard = sortWorkspaceHighlights([...acc.hiveBlackboardById.values()]);
  const allMemory = sortWorkspaceHighlights([...acc.hiveMemoryById.values()]);
  const allSignals = [...acc.hiveSignalsById.values()].sort((a, b) => {
    const dt = (parseTimestampMs(b.createdAt) ?? 0) - (parseTimestampMs(a.createdAt) ?? 0);
    if (dt !== 0) return dt;
    return b.seq - a.seq;
  });

  const blackboardHighlights = allBlackboard.slice(0, MAX_HIVE_HIGHLIGHTS_PER_SCOPE);
  const memoryHighlights = allMemory.slice(0, MAX_HIVE_HIGHLIGHTS_PER_SCOPE);
  const recentSignals = allSignals.slice(0, MAX_HIVE_SIGNALS_PER_WORKSPACE);

  const hive: WorkspaceHiveSummary = {
    workspaceIds: [...acc.hiveWorkspaceIds].sort(),
    activeClaimCount: acc.hiveClaimsById.size,
    blackboardCount: acc.hiveBlackboardById.size,
    memoryCount: acc.hiveMemoryById.size,
    verifiedCount: acc.verifiedRecordIds.size,
    potentiallyStaleCount: acc.staleRecordIds.size,
    signalCount: acc.hiveSignalsById.size,
    activeClaims,
    blackboardHighlights,
    memoryHighlights,
    recentSignals,
  };

  const recentSwarms = [...acc.swarmsById.values()]
    .sort(
      (a, b) =>
        (parseTimestampMs(b.updatedAt) ?? 0) - (parseTimestampMs(a.updatedAt) ?? 0) ||
        a.swarmId.localeCompare(b.swarmId),
    )
    .slice(0, MAX_SWARMS_PER_WORKSPACE);

  const recentArenas = [...acc.arenasById.values()]
    .sort(
      (a, b) =>
        (parseTimestampMs(b.completedAt) ?? 0) - (parseTimestampMs(a.completedAt) ?? 0) ||
        a.arenaId.localeCompare(b.arenaId),
    )
    .slice(0, MAX_ARENAS_PER_WORKSPACE);

  const harnessSet = new Set<WorkspaceHarness>();
  for (const s of sessions) {
    harnessSet.add(s.harness);
  }
  for (const c of activeClaims) {
    const inferred = inferHarnessFromAgentId(c.agentId);
    if (inferred) harnessSet.add(inferred);
  }
  const harnesses = [...harnessSet].sort();
  const lastActivityAt = acc.lastActivityMs > 0 ? new Date(acc.lastActivityMs).toISOString() : null;

  const nextCommands = buildClosedNextCommands({
    repo: acc.repo,
    hours,
    sessions,
    usage,
    hive,
    recentSwarms,
    forDossier: false,
    homeDir,
  });

  return {
    summary: {
      repo: acc.repo,
      harnesses,
      activeSessions,
      stalledSessions,
      idleSessions,
      sessions,
      usage,
      hive,
      recentSwarms,
      recentArenas,
      lastActivityAt,
      nextCommands,
    },
    fullHive: {
      allClaims,
      allBlackboard,
      allMemory,
      allSignals,
    },
  };
}

function buildWorkspacesInternal(input: BuildWorkspacesReportInput): {
  report: WorkspacesReport;
  fullHiveByRepoLower: Map<string, FullWorkspaceHiveCollections>;
} {
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const homeDir = input.homeDir ?? os.homedir();
  const hours = parseWorkspaceHours(input.hours);
  const limit = parseWorkspaceLimit(input.limit);
  const targetRepo =
    input.repo !== undefined ? assertSafeWorkspaceRepoSlug(input.repo, homeDir) : undefined;
  const targetRepoLower = targetRepo?.toLowerCase();
  const matchesTarget = (repo: string): boolean =>
    targetRepoLower === undefined || repo.toLowerCase() === targetRepoLower;
  const cutoffMs = nowMs - hours * HOUR_MS;

  const byRepo = new Map<string, WorkspaceAccumulator>();
  const ensureRepo = (repo: string, preferDisplaySlug: boolean): WorkspaceAccumulator => {
    const key = repo.toLowerCase();
    let acc = byRepo.get(key);
    if (!acc) {
      let displayRepo = repo;
      let hasPreferred = preferDisplaySlug;
      if (targetRepo && targetRepoLower === key) {
        if (preferDisplaySlug) {
          displayRepo = hasUppercaseChars(repo)
            ? repo
            : hasUppercaseChars(targetRepo)
              ? targetRepo
              : repo;
        } else {
          displayRepo = targetRepo;
          hasPreferred = hasUppercaseChars(targetRepo);
        }
      }
      acc = createWorkspaceAccumulator(displayRepo, hasPreferred);
      byRepo.set(key, acc);
      return acc;
    }
    if (preferDisplaySlug) {
      if (!acc.hasPreferredDisplaySlug) {
        if (hasUppercaseChars(repo) || !hasUppercaseChars(acc.repo)) {
          acc.repo = repo;
        }
        acc.hasPreferredDisplaySlug = true;
      } else if (!hasUppercaseChars(acc.repo) && hasUppercaseChars(repo)) {
        acc.repo = repo;
      }
    } else if (
      !acc.hasPreferredDisplaySlug &&
      !hasUppercaseChars(acc.repo) &&
      hasUppercaseChars(repo)
    ) {
      acc.repo = repo;
    }
    return acc;
  };

  // 1. Multi-harness sessions (claude, codex, antigravity, gemini + cursor from raw activeSessions)
  const unifiedSessions =
    input.unifiedSessions !== undefined
      ? projectSafeUnifiedSessionsReport(input.unifiedSessions, homeDir)
      : input.telemetry !== undefined || input.recoverableStalled !== undefined
        ? buildUnifiedSessionsReport({
            telemetry: input.telemetry,
            accounts: input.accounts ?? [],
            recoverableStalled: input.recoverableStalled,
            filter: { status: "all" },
            nowMs,
            homeDir,
          })
        : null;

  if (unifiedSessions) {
    for (const s of unifiedSessions.sessions) {
      const repo = trySafeWorkspaceRepoSlug(s.repo, homeDir);
      if (!repo) continue;
      if (!matchesTarget(repo)) continue;
      const acc = ensureRepo(repo, true);
      const digest = sessionRecordToDigest(s, homeDir);
      acc.sessionsById.set(digest.sessionId, digest);
      acc.harnesses.add(digest.harness);
      acc.usage.providers.add(digest.provider);
      recordActivity(acc, parseTimestampMs(digest.lastActivityAt));
    }
  }

  // Fold raw Cursor active sessions (which UnifiedSessionTool does not enumerate directly).
  const rawActiveSessions: ActiveSessionRecord[] = [
    ...(input.telemetry?.activeSessions ?? []),
    ...(input.telemetry?.providers ?? []).flatMap((p) => p.activeSessions ?? []),
  ];
  for (const rawSess of rawActiveSessions) {
    if (!rawSess || typeof rawSess !== "object" || !isCursorActiveSession(rawSess)) continue;
    if (typeof rawSess.cwd !== "string" || !rawSess.cwd.trim()) continue;
    const extracted = extractSafeRepoName(rawSess.cwd, homeDir);
    const repo = trySafeWorkspaceRepoSlug(extracted, homeDir);
    if (!repo) continue;
    if (!matchesTarget(repo)) continue;
    const safeSessionId = sanitizeSafeEntityId(rawSess.sessionId, homeDir, "cursor-session");
    const acc = ensureRepo(repo, true);
    if (acc.sessionsById.has(safeSessionId)) {
      const existing = acc.sessionsById.get(safeSessionId);
      if (existing) {
        existing.harness = "cursor";
        acc.harnesses.add("cursor");
      }
      continue;
    }
    const updatedMs = parseTimestampMs(rawSess.updatedAt) ?? nowMs;
    const ageMs = Math.max(0, nowMs - updatedMs);
    const isStalled = rawSess.status === "stalled";
    const isIdle = !isStalled && (rawSess.status === "idle" || ageMs >= IDLE_THRESHOLD_MS);
    const safeModel = sanitizeSafeModelSlug(rawSess.model, homeDir);
    const safeProvider: ProviderKind = VALID_PROVIDERS.has(rawSess.provider)
      ? rawSess.provider
      : "custom";
    let safeCmd: string | undefined;
    try {
      safeCmd = `headrace handoff ${assertSafeUnifiedSessionId(safeSessionId)}`;
    } catch {
      safeCmd = undefined;
    }
    const digest: WorkspaceSessionDigest = {
      sessionId: safeSessionId,
      harness: "cursor",
      provider: safeProvider,
      state: isStalled ? "stalled" : "active",
      activityState: VALID_ACTIVE_STATUSES.has(rawSess.status) ? rawSess.status : "active",
      idle: isIdle,
      ageHuman: formatAgeHuman(ageMs),
      accountLabel: scrubWorkspaceText(rawSess.accountLabel, homeDir) || "Cursor",
      ...(safeModel ? { model: safeModel } : {}),
      lastActivityAt: new Date(updatedMs).toISOString(),
      ...(safeCmd ? { handoffCommand: safeCmd } : {}),
    };
    acc.sessionsById.set(safeSessionId, digest);
    acc.harnesses.add("cursor");
    acc.usage.providers.add(safeProvider);
    recordActivity(acc, updatedMs);
  }

  // 2. Per-repo spend & prompt-cache hit ratio
  const rawRepoRows: RepoUsageBreakdown[] =
    Array.isArray(input.telemetry?.usageByRepo) && input.telemetry.usageByRepo.length > 0
      ? input.telemetry.usageByRepo
      : (input.telemetry?.providers ?? []).flatMap((p) =>
          Array.isArray(p.usageByRepo) ? p.usageByRepo : [],
        );

  if (rawRepoRows.length > 0) {
    const merged = mergeRepoUsageBreakdowns(rawRepoRows, {
      windowHours: hours,
      homeDir,
    });
    for (const row of merged) {
      const repo = trySafeWorkspaceRepoSlug(row.repo, homeDir);
      if (!repo) continue;
      if (!matchesTarget(repo)) continue;
      if (
        row.totalTokens <= 0 &&
        row.turns <= 0 &&
        row.estimatedCostUsd <= 0 &&
        row.activeSessions <= 0 &&
        row.stalledSessions <= 0
      ) {
        continue;
      }
      const acc = ensureRepo(repo, true);
      acc.usage.turns += nonNegInt(row.turns);
      acc.usage.sessions += nonNegInt(row.sessions);
      acc.usage.inputTokens += nonNegInt(row.inputTokens);
      acc.usage.outputTokens += nonNegInt(row.outputTokens);
      acc.usage.thinkingTokens += nonNegInt(row.thinkingTokens);
      acc.usage.cacheReadTokens += nonNegInt(row.cacheReadTokens);
      acc.usage.cacheCreationTokens += nonNegInt(row.cacheCreationTokens);
      const sumTokens =
        acc.usage.inputTokens +
        acc.usage.outputTokens +
        acc.usage.thinkingTokens +
        acc.usage.cacheReadTokens +
        acc.usage.cacheCreationTokens;
      acc.usage.totalTokens = Math.max(
        acc.usage.totalTokens + nonNegInt(row.totalTokens),
        sumTokens,
      );
      acc.usage.estimatedCostUsd += nonNegFloat(row.estimatedCostUsd);
      for (const p of row.providers ?? []) {
        if (VALID_PROVIDERS.has(p)) acc.usage.providers.add(p);
      }
      for (const rawModel of row.topModels ?? []) {
        const cleanModel = sanitizeSafeModelSlug(rawModel, homeDir);
        if (cleanModel && !acc.usage.topModels.includes(cleanModel)) {
          acc.usage.topModels.push(cleanModel);
        }
      }
      recordActivity(acc, parseTimestampMs(input.telemetry?.capturedAt));
    }
  }

  // 3. Hive Memory, Blackboard & Coordination Claims/Signals (STRICT PRIVACY BOUNDARY!)
  const discoveredHiveIds = new Set<string>();
  if (input.hiveStore) {
    try {
      for (const id of input.hiveStore.listWorkspaces(MAX_HIVE_WORKSPACES_SCAN)) {
        discoveredHiveIds.add(id);
      }
    } catch {
      // Degrade gracefully if hive dir is absent or unreadable.
    }
  }
  for (const id of listCoordStoreWorkspaceIds(input.coordStore)) {
    discoveredHiveIds.add(id);
  }

  for (const wsId of [...discoveredHiveIds].sort()) {
    const repo = extractRepoSlugFromHiveWorkspaceId(wsId, homeDir);
    if (!repo) continue;
    if (!matchesTarget(repo)) continue;

    let blackboardRecords: HiveRecord[] = [];
    let memoryRecords: HiveRecord[] = [];
    if (input.hiveStore) {
      try {
        blackboardRecords = input.hiveStore
          .query({
            workspaceId: wsId,
            scope: "blackboard",
            ...WORKSPACE_HIVE_PRIVACY_BOUNDARY,
            includeStale: true,
            includeInactive: false,
            diverse: false,
            enableGraphExpansion: false,
            limit: 100,
            nowMs,
            filter: isSafeNonQuarantinedNonRegulatedRecord,
          })
          .map((hit) => hit.record)
          .filter(isSafeNonQuarantinedNonRegulatedRecord);
      } catch {
        blackboardRecords = [];
      }
      try {
        memoryRecords = input.hiveStore
          .query({
            workspaceId: wsId,
            scope: "memory",
            ...WORKSPACE_HIVE_PRIVACY_BOUNDARY,
            includeStale: true,
            includeInactive: false,
            diverse: false,
            enableGraphExpansion: false,
            limit: 100,
            nowMs,
            filter: isSafeNonQuarantinedNonRegulatedRecord,
          })
          .map((hit) => hit.record)
          .filter(isSafeNonQuarantinedNonRegulatedRecord);
      } catch {
        memoryRecords = [];
      }
    }

    let activeLeases: HiveScopeLease[] = [];
    let signals: HiveSignal[] = [];
    if (input.coordStore) {
      try {
        activeLeases = input.coordStore
          .listActiveLeases(wsId, {
            nowMs,
            ...WORKSPACE_HIVE_PRIVACY_BOUNDARY,
          })
          .filter(isSafeNonQuarantinedNonRegulatedLease);
      } catch {
        activeLeases = [];
      }
      try {
        const collectedSignals = new Map<string, HiveSignal>();
        const maxCollectedSignals = MAX_SIGNAL_POLL_PAGES * SIGNAL_POLL_PAGE_SIZE;
        let sinceSeq = 0;
        for (let page = 0; page < MAX_SIGNAL_POLL_PAGES; page += 1) {
          const delta = input.coordStore.pollDelta({
            workspaceId: wsId,
            sinceSeq,
            nowMs,
            ...WORKSPACE_HIVE_PRIVACY_BOUNDARY,
            limit: SIGNAL_POLL_PAGE_SIZE,
          });
          for (const sig of delta.signals) {
            if (
              isSafeNonQuarantinedNonRegulatedSignal(sig) &&
              (sig.expiresAt === undefined || isUnexpiredHiveSignal(sig, nowMs))
            ) {
              collectedSignals.set(sig.signalId, sig);
            }
          }
          if (delta.signals.length === 0) break;
          if (delta.cursor <= sinceSeq) break;
          if (delta.latestSeq > 0 && delta.cursor >= delta.latestSeq) break;
          if (delta.signals.length < SIGNAL_POLL_PAGE_SIZE) break;
          sinceSeq = delta.cursor;
        }

        // `pollDelta` omits directed signals (`toAgentId`/`toRole`) when called without an
        // agentId/role filter; include unexpired, privacy-boundary-compliant directed signals
        // from `loadSnapshot()` without weakening `WORKSPACE_HIVE_PRIVACY_BOUNDARY`.
        if (typeof input.coordStore.loadSnapshot === "function") {
          try {
            const snapshot = input.coordStore.loadSnapshot(wsId);
            let addedDirected = 0;
            for (let i = snapshot.signals.length - 1; i >= 0; i -= 1) {
              const sig = snapshot.signals[i];
              if (!sig || collectedSignals.has(sig.signalId)) continue;
              if (!sig.toAgentId && !sig.toRole) continue;
              if (
                isSafeNonQuarantinedNonRegulatedSignal(sig) &&
                isUnexpiredHiveSignal(sig, nowMs)
              ) {
                collectedSignals.set(sig.signalId, sig);
                addedDirected += 1;
                if (addedDirected >= maxCollectedSignals) break;
              }
            }
          } catch {
            // Keep paginated pollDelta signals if loadSnapshot fails.
          }
        }

        signals = [...collectedSignals.values()];
      } catch {
        signals = [];
      }
    }

    // Do NOT expose workspaces that contain ONLY regulated/ZDR or quarantined items.
    if (
      blackboardRecords.length === 0 &&
      memoryRecords.length === 0 &&
      activeLeases.length === 0 &&
      signals.length === 0
    ) {
      continue;
    }

    const acc = ensureRepo(repo, false);
    if (scrubWorkspaceText(wsId, homeDir) === wsId) {
      acc.hiveWorkspaceIds.add(wsId);
    }

    for (const rec of blackboardRecords) {
      const highlight = hiveRecordToHighlight(rec, homeDir);
      acc.hiveBlackboardById.set(highlight.id, highlight);
      if (highlight.verificationStatus === "verified") acc.verifiedRecordIds.add(highlight.id);
      if (highlight.staleness === "potentially_stale") acc.staleRecordIds.add(highlight.id);
      recordActivity(acc, parseTimestampMs(rec.updatedAt));
    }
    for (const rec of memoryRecords) {
      const highlight = hiveRecordToHighlight(rec, homeDir);
      acc.hiveMemoryById.set(highlight.id, highlight);
      if (highlight.verificationStatus === "verified") acc.verifiedRecordIds.add(highlight.id);
      if (highlight.staleness === "potentially_stale") acc.staleRecordIds.add(highlight.id);
      recordActivity(acc, parseTimestampMs(rec.updatedAt));
    }
    for (const lease of activeLeases) {
      const claim = hiveLeaseToClaimDigest(lease, homeDir);
      acc.hiveClaimsById.set(claim.leaseId, claim);
      const inferred = inferHarnessFromAgentId(claim.agentId);
      if (inferred) acc.harnesses.add(inferred);
      recordActivity(acc, parseTimestampMs(lease.updatedAt));
    }
    for (const sig of signals) {
      const digest = hiveSignalToDigest(sig, homeDir);
      acc.hiveSignalsById.set(digest.signalId, digest);
      recordActivity(acc, parseTimestampMs(sig.createdAt));
    }
  }

  // 4. Recent Swarms matching each repo (excluding regulated/ZDR runs)
  let swarms: readonly SwarmRunRecord[] = [];
  if (input.swarms !== undefined) {
    swarms = input.swarms;
  } else if (input.store) {
    try {
      swarms = input.store.listSwarmRuns(100);
    } catch {
      swarms = [];
    }
  }

  for (const run of swarms) {
    if (!run || typeof run !== "object") continue;
    if (run.spec?.trustTier === "regulated" || run.spec?.requireZeroDataRetention === true) {
      continue;
    }
    const resolvedSwarm = resolveSwarmRepoSlug(run, homeDir);
    if (!resolvedSwarm) continue;
    if (!matchesTarget(resolvedSwarm.repo)) continue;

    const updatedMs =
      parseTimestampMs(run.updatedAt) ??
      parseTimestampMs(run.completedAt) ??
      parseTimestampMs(run.createdAt);
    const isLiveSwarm = run.status === "running" || run.status === "pending";
    if (!isLiveSwarm && updatedMs !== null && updatedMs < cutoffMs) {
      continue;
    }

    const acc = ensureRepo(resolvedSwarm.repo, resolvedSwarm.preferDisplaySlug);
    const safeSwarmId = sanitizeSafeEntityId(run.swarmId, homeDir, "swarm");
    const results = Array.isArray(run.results) ? run.results : [];
    const workerCount = Math.max(results.length, run.spec?.workers?.length ?? 0);
    const completedWorkers = results.filter((r) => r && r.status === "completed").length;
    const failedWorkers = results.filter((r) => r && r.status === "failed").length;
    const safeGoal = scrubWorkspaceText(run.goal, homeDir).slice(0, 160) || "Swarm run";
    const safeSummary = run.summary
      ? scrubWorkspaceText(run.summary, homeDir).slice(0, 220) || undefined
      : undefined;

    acc.swarmsById.set(safeSwarmId, {
      swarmId: safeSwarmId,
      topology: VALID_SWARM_TOPOLOGIES.has(run.topology) ? run.topology : "dag",
      status: VALID_SWARM_STATUSES.has(run.status) ? run.status : "completed",
      goal: safeGoal,
      workerCount,
      completedWorkers,
      failedWorkers,
      updatedAt:
        updatedMs !== null ? new Date(updatedMs).toISOString() : new Date(nowMs).toISOString(),
      ...(safeSummary ? { summary: safeSummary } : {}),
    });
    recordActivity(acc, updatedMs);
  }

  // 5. Recent Arenas matching each repo (excluding regulated/ZDR runs)
  let arenas: readonly ArenaRunRecord[] = [];
  if (input.arenas !== undefined) {
    arenas = input.arenas;
  } else if (input.store) {
    try {
      arenas = input.store.listArenaRuns(100);
    } catch {
      arenas = [];
    }
  }

  const knownRepoSet = new Set<string>([...byRepo.values()].map((acc) => acc.repo));
  if (targetRepo && targetRepoLower && !byRepo.has(targetRepoLower)) {
    knownRepoSet.add(targetRepo);
  }

  for (const run of arenas) {
    if (!run || typeof run !== "object") continue;
    if (run.trustTier === "regulated" || run.requireZeroDataRetention === true) {
      continue;
    }
    const completedMs = parseTimestampMs(run.completedAt) ?? parseTimestampMs(run.createdAt);
    if (completedMs !== null && completedMs < cutoffMs) {
      continue;
    }
    const matchedRepos = resolveArenaRepoSlugs(run, knownRepoSet, homeDir);
    if (matchedRepos.length === 0) continue;

    const safeArenaId = sanitizeSafeEntityId(run.arenaId, homeDir, "arena");
    const safePromptPreview =
      scrubWorkspaceText(run.prompt, homeDir).slice(0, 140) || "Arena benchmark";
    const winnerBadge =
      run.winners?.highestQuality ?? run.winners?.bestQuality ?? run.winners?.fastest;
    const winnerModelId = sanitizeSafeModelSlug(
      run.judge?.winnerModelId ?? winnerBadge?.modelId,
      homeDir,
    );
    const winnerAccountLabel = winnerBadge?.accountLabel
      ? scrubWorkspaceText(winnerBadge.accountLabel, homeDir) || undefined
      : undefined;

    for (const repo of matchedRepos) {
      if (!matchesTarget(repo)) continue;
      const acc = ensureRepo(repo, false);
      acc.arenasById.set(safeArenaId, {
        arenaId: safeArenaId,
        taskClass: VALID_TASK_CLASSES.has(run.taskClass) ? run.taskClass : "backend_implementation",
        status: VALID_ARENA_STATUSES.has(run.status) ? run.status : "completed",
        promptPreview: safePromptPreview,
        contestantCount: Array.isArray(run.contestants) ? run.contestants.length : 0,
        ...(winnerModelId ? { winnerModelId } : {}),
        ...(winnerAccountLabel ? { winnerAccountLabel } : {}),
        completedAt:
          completedMs !== null
            ? new Date(completedMs).toISOString()
            : new Date(nowMs).toISOString(),
      });
      recordActivity(acc, completedMs);
    }
  }

  // Finalize & sort deterministically
  const fullHiveByRepoLower = new Map<string, FullWorkspaceHiveCollections>();
  const allWorkspaces = [...byRepo.values()]
    .map((acc) => {
      const finalized = finalizeWorkspaceSummary(acc, hours, homeDir);
      fullHiveByRepoLower.set(acc.repo.toLowerCase(), finalized.fullHive);
      return finalized.summary;
    })
    .sort((a, b) => {
      const aLive = a.activeSessions + a.stalledSessions;
      const bLive = b.activeSessions + b.stalledSessions;
      if (aLive !== bLive) return bLive - aLive;
      if (a.hive.activeClaimCount !== b.hive.activeClaimCount) {
        return b.hive.activeClaimCount - a.hive.activeClaimCount;
      }
      if (a.usage.estimatedCostUsd !== b.usage.estimatedCostUsd) {
        return b.usage.estimatedCostUsd - a.usage.estimatedCostUsd;
      }
      const aHive = a.hive.blackboardCount + a.hive.memoryCount;
      const bHive = b.hive.blackboardCount + b.hive.memoryCount;
      if (aHive !== bHive) return bHive - aHive;
      const aLast = parseTimestampMs(a.lastActivityAt) ?? 0;
      const bLast = parseTimestampMs(b.lastActivityAt) ?? 0;
      if (aLast !== bLast) return bLast - aLast;
      return a.repo.localeCompare(b.repo);
    });

  const report: WorkspacesReport = {
    schemaVersion: 1,
    capturedAt: new Date(nowMs).toISOString(),
    hours,
    limit,
    totalCount: allWorkspaces.length,
    workspaces: allWorkspaces.slice(0, limit),
  };

  return {
    report: projectSafeWorkspacesReport(report, homeDir),
    fullHiveByRepoLower,
  };
}

/**
 * Aggregates cross-harness active/stalled sessions, per-repo spend & prompt-cache hit ratio,
 * strictly privacy-bounded Hive Memory/Blackboard/Coordination claims & signals, and recent
 * Swarm & Arena runs into a unified, zero-PII `WorkspacesReport`.
 */
export function buildWorkspacesReport(input: BuildWorkspacesReportInput): WorkspacesReport {
  return buildWorkspacesInternal(input).report;
}

/**
 * Builds a zero-PII, cross-harness `WorkspaceHandoffDossier` (structured JSON + paste-ready
 * Markdown brief) for a single validated repository slug. Throws `WorkspacesValidationError`
 * on invalid slugs and `WorkspacesNotFoundError` when no workspace context exists for `repo`.
 */
export function buildWorkspaceHandoffDossier(
  input: BuildWorkspaceHandoffDossierInput,
): WorkspaceHandoffDossier {
  const homeDir = input.homeDir ?? os.homedir();
  const safeRepo = assertSafeWorkspaceRepoSlug(input.repo, homeDir);
  const hours = parseWorkspaceHours(input.hours);

  const { report, fullHiveByRepoLower } = buildWorkspacesInternal({
    ...input,
    repo: safeRepo,
    hours,
    limit: MAX_WORKSPACE_LIMIT,
    homeDir,
  });

  const workspace = report.workspaces.find((w) => w.repo.toLowerCase() === safeRepo.toLowerCase());
  if (!workspace) {
    throw new WorkspacesNotFoundError(`Workspace '${safeRepo}' not found.`);
  }

  const canonicalRepo = workspace.repo;
  const fullHive = fullHiveByRepoLower.get(canonicalRepo.toLowerCase());
  const fullClaims = fullHive?.allClaims ?? workspace.hive.activeClaims;
  const fullSignals = fullHive?.allSignals ?? workspace.hive.recentSignals;
  const fullBlackboard = fullHive?.allBlackboard ?? workspace.hive.blackboardHighlights;
  const fullMemory = fullHive?.allMemory ?? workspace.hive.memoryHighlights;

  const focusFileSet = new Set<string>();
  const addFocusFiles = (files: readonly string[]) => {
    for (const f of files) {
      if (focusFileSet.size >= MAX_FOCUS_FILES) break;
      focusFileSet.add(f);
    }
  };
  for (const claim of fullClaims) addFocusFiles(claim.scopePaths);
  for (const sig of fullSignals) addFocusFiles(sig.scopeFiles);
  for (const rec of fullBlackboard) addFocusFiles(rec.relatedFiles);
  for (const rec of fullMemory) addFocusFiles(rec.relatedFiles);
  const focusFiles = [...focusFileSet].sort();

  const activeBlockers: string[] = [];
  for (const sig of fullSignals) {
    if (sig.kind === "blocker" || sig.kind === "file_conflict") {
      const filesTag =
        sig.scopeFiles.length > 0 ? ` [${sig.scopeFiles.slice(0, 3).join(", ")}]` : "";
      activeBlockers.push(`[${sig.kind}] ${sig.fromAgentId}: ${sig.summary}${filesTag}`);
    }
  }
  for (const sess of workspace.sessions) {
    if (sess.state === "stalled") {
      const reason = sess.stopReason ?? "stalled";
      const detail = sess.stallDetail ? ` — ${sess.stallDetail}` : "";
      activeBlockers.push(`Stalled ${sess.harness} session ${sess.sessionId} (${reason})${detail}`);
    }
  }

  const formatHighlightLine = (h: WorkspaceHiveHighlight): string => {
    const staleTag = h.staleness === "potentially_stale" ? " [potentially_stale]" : "";
    const verTag = h.verificationStatus === "verified" ? " [verified]" : "";
    const body = h.summary && h.summary !== h.title ? `${h.title}: ${h.summary}` : h.title;
    return `${body}${verTag}${staleTag}`;
  };

  const keyDecisions = fullBlackboard
    .filter(
      (h) =>
        h.kind === "decision" ||
        h.kind === "interface_contract" ||
        h.kind === "handoff_note" ||
        h.kind === "fact",
    )
    .slice(0, MAX_DOSSIER_ITEMS_PER_SECTION)
    .map(formatHighlightLine);

  const verifiedInvariants = fullMemory
    .filter(
      (h) =>
        h.kind === "architecture_invariant" ||
        h.kind === "domain_rule" ||
        h.kind === "verified_pattern",
    )
    .slice(0, MAX_DOSSIER_ITEMS_PER_SECTION)
    .map(formatHighlightLine);

  const knownPitfalls = fullMemory
    .filter((h) => h.kind === "known_pitfall" || h.kind === "build_test_quirk")
    .slice(0, MAX_DOSSIER_ITEMS_PER_SECTION)
    .map(formatHighlightLine);

  const openQuestions = fullBlackboard
    .filter((h) => h.kind === "open_question")
    .slice(0, MAX_DOSSIER_ITEMS_PER_SECTION)
    .map(formatHighlightLine);

  const failedAttempts = fullBlackboard
    .filter((h) => h.kind === "failed_attempt")
    .slice(0, MAX_DOSSIER_ITEMS_PER_SECTION)
    .map(formatHighlightLine);

  const nextCommands = buildClosedNextCommands({
    repo: canonicalRepo,
    hours,
    sessions: workspace.sessions,
    usage: workspace.usage,
    hive: workspace.hive,
    recentSwarms: workspace.recentSwarms,
    forDossier: true,
    homeDir,
  });

  const draft: WorkspaceHandoffDossier = {
    schemaVersion: 1,
    capturedAt: report.capturedAt,
    hours,
    repo: canonicalRepo,
    workspace,
    focusFiles,
    activeBlockers: activeBlockers.slice(0, MAX_DOSSIER_ITEMS_PER_SECTION),
    keyDecisions,
    verifiedInvariants,
    knownPitfalls,
    openQuestions,
    failedAttempts,
    nextCommands,
    markdown: "",
  };

  draft.markdown = formatWorkspaceHandoffMarkdown(draft, homeDir);
  return projectSafeWorkspaceHandoffDossier(draft, homeDir);
}

/**
 * Strictly projects a single `WorkspaceContextSummary` through whitelisted fields,
 * re-validating the repo slug, session IDs, repo-relative file paths, model slugs,
 * closed-template commands, and zero-PII/zero-ANSI scrubbing.
 */
export function projectSafeWorkspaceContextSummary(
  ws: WorkspaceContextSummary,
  homeDir = os.homedir(),
): WorkspaceContextSummary | null {
  if (!ws || typeof ws !== "object") return null;
  const safeRepo = trySafeWorkspaceRepoSlug(ws.repo, homeDir);
  if (!safeRepo) return null;

  const rawSessions = Array.isArray(ws.sessions) ? ws.sessions : [];
  const safeSessions: WorkspaceSessionDigest[] = [];
  for (const s of rawSessions.slice(0, MAX_SESSIONS_PER_WORKSPACE)) {
    if (!s || typeof s !== "object") continue;
    const safeSessionId = sanitizeSafeEntityId(s.sessionId, homeDir, "session-unknown");
    const safeHarness: WorkspaceHarness = VALID_HARNESSES.has(s.harness) ? s.harness : "claude";
    const safeProvider: ProviderKind = VALID_PROVIDERS.has(s.provider) ? s.provider : "custom";
    const safeState = s.state === "stalled" ? "stalled" : "active";
    const safeModel = sanitizeSafeModelSlug(s.model, homeDir);
    const safeStallDetail = s.stallDetail
      ? scrubWorkspaceText(s.stallDetail, homeDir) || undefined
      : undefined;
    const safeStopReason =
      s.stopReason && VALID_STOP_REASONS.has(s.stopReason) ? s.stopReason : undefined;

    let handoffTarget: WorkspaceSessionDigest["handoffTarget"];
    if (s.handoffTarget && typeof s.handoffTarget === "object") {
      const targetAccountId = sanitizeSafeEntityId(s.handoffTarget.accountId, homeDir, "account");
      handoffTarget = {
        accountId: targetAccountId,
        accountLabel: scrubWorkspaceText(s.handoffTarget.accountLabel, homeDir) || targetAccountId,
        provider: VALID_PROVIDERS.has(s.handoffTarget.provider)
          ? s.handoffTarget.provider
          : "custom",
        modelId: sanitizeSafeModelSlug(s.handoffTarget.modelId, homeDir) ?? "unknown",
      };
    }

    let handoffCommand: string | undefined;
    try {
      handoffCommand = `headrace handoff ${assertSafeUnifiedSessionId(safeSessionId)}`;
    } catch {
      handoffCommand = undefined;
    }

    safeSessions.push({
      sessionId: safeSessionId,
      harness: safeHarness,
      provider: safeProvider,
      state: safeState,
      activityState: VALID_ACTIVE_STATUSES.has(s.activityState)
        ? s.activityState
        : safeState === "stalled"
          ? "stalled"
          : "active",
      idle: safeState !== "stalled" && Boolean(s.idle),
      ageHuman: scrubWorkspaceText(s.ageHuman, homeDir) || "0s",
      accountLabel: scrubWorkspaceText(s.accountLabel, homeDir) || safeHarness,
      ...(safeModel ? { model: safeModel } : {}),
      lastActivityAt:
        parseTimestampMs(s.lastActivityAt) !== null
          ? new Date(parseTimestampMs(s.lastActivityAt) ?? 0).toISOString()
          : new Date(0).toISOString(),
      ...(safeStopReason ? { stopReason: safeStopReason } : {}),
      ...(parseTimestampMs(s.resetsAt) !== null
        ? { resetsAt: new Date(parseTimestampMs(s.resetsAt) ?? 0).toISOString() }
        : {}),
      ...(safeStallDetail ? { stallDetail: safeStallDetail } : {}),
      ...(handoffTarget ? { handoffTarget } : {}),
      ...(handoffCommand ? { handoffCommand } : {}),
    });
  }

  let activeSessions = 0;
  let stalledSessions = 0;
  let idleSessions = 0;
  for (const s of safeSessions) {
    if (s.state === "stalled") stalledSessions += 1;
    else {
      activeSessions += 1;
      if (s.idle) idleSessions += 1;
    }
  }

  const rawUsage = ws.usage && typeof ws.usage === "object" ? ws.usage : undefined;
  const inputTokens = nonNegInt(rawUsage?.inputTokens);
  const outputTokens = nonNegInt(rawUsage?.outputTokens);
  const thinkingTokens = nonNegInt(rawUsage?.thinkingTokens);
  const cacheReadTokens = nonNegInt(rawUsage?.cacheReadTokens);
  const cacheCreationTokens = nonNegInt(rawUsage?.cacheCreationTokens);
  const totalTokens = Math.max(
    nonNegInt(rawUsage?.totalTokens),
    inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheCreationTokens,
  );
  const totalPromptTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
  const cacheHitPct =
    totalPromptTokens > 0 ? round2((cacheReadTokens / totalPromptTokens) * 100) : null;
  const safeProviders = [
    ...new Set(
      (Array.isArray(rawUsage?.providers) ? rawUsage.providers : []).filter(
        (p): p is ProviderKind => VALID_PROVIDERS.has(p),
      ),
    ),
  ].sort();
  const safeTopModels: string[] = [];
  for (const m of Array.isArray(rawUsage?.topModels) ? rawUsage.topModels : []) {
    const clean = sanitizeSafeModelSlug(m, homeDir);
    if (clean && !safeTopModels.includes(clean)) {
      safeTopModels.push(clean);
      if (safeTopModels.length >= MAX_TOP_MODELS) break;
    }
  }

  const safeUsage: WorkspaceUsageSummary = {
    turns: nonNegInt(rawUsage?.turns),
    sessions: nonNegInt(rawUsage?.sessions),
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalTokens,
    cacheHitPct,
    estimatedCostUsd: round4(nonNegFloat(rawUsage?.estimatedCostUsd)),
    providers: safeProviders,
    topModels: safeTopModels,
  };

  const rawHive = ws.hive && typeof ws.hive === "object" ? ws.hive : undefined;
  const safeHiveWsIds = [
    ...new Set(
      (Array.isArray(rawHive?.workspaceIds) ? rawHive.workspaceIds : []).filter(
        (id): id is string =>
          typeof id === "string" &&
          extractRepoSlugFromHiveWorkspaceId(id, homeDir)?.toLowerCase() ===
            safeRepo.toLowerCase() &&
          scrubWorkspaceText(id, homeDir) === id,
      ),
    ),
  ].sort();

  const safeActiveClaims: WorkspaceHiveClaimDigest[] = (
    Array.isArray(rawHive?.activeClaims) ? rawHive.activeClaims : []
  )
    .filter((c): c is WorkspaceHiveClaimDigest => Boolean(c && typeof c === "object"))
    .slice(0, MAX_HIVE_CLAIMS_PER_WORKSPACE)
    .map((c) => {
      const safeRole = c.role ? scrubWorkspaceText(c.role, homeDir).slice(0, 64) : undefined;
      return {
        leaseId: sanitizeSafeEntityId(c.leaseId, homeDir, "lease"),
        agentId: scrubWorkspaceText(c.agentId, homeDir).slice(0, 80) || "agent",
        ...(safeRole ? { role: safeRole } : {}),
        mode: VALID_LEASE_MODES.has(c.mode) ? c.mode : "exclusive_write",
        scopePaths: sanitizeSafeRelatedFileList(c.scopePaths, homeDir, 12),
        intent: scrubWorkspaceText(c.intent, homeDir).slice(0, 200) || "Active work",
        expiresAt:
          parseTimestampMs(c.expiresAt) !== null
            ? new Date(parseTimestampMs(c.expiresAt) ?? 0).toISOString()
            : new Date(0).toISOString(),
      };
    });

  const projectHighlightList = (
    list: unknown,
    expectedScope: HiveScope,
  ): WorkspaceHiveHighlight[] =>
    (Array.isArray(list) ? list : [])
      .filter((h): h is WorkspaceHiveHighlight => {
        if (!h || typeof h !== "object") return false;
        // Never allow quarantined highlights through untrusted deserialized payloads.
        const ver = (h as { verificationStatus?: unknown }).verificationStatus;
        return ver !== "quarantined";
      })
      .slice(0, MAX_HIVE_HIGHLIGHTS_PER_SCOPE)
      .map((h) => {
        const title = scrubWorkspaceText(h.title, homeDir).slice(0, 140) || "Untitled finding";
        return {
          id: sanitizeSafeEntityId(h.id, homeDir, "hive_record"),
          scope: VALID_HIVE_SCOPES.has(h.scope) ? h.scope : expectedScope,
          kind: VALID_HIVE_KINDS.has(h.kind) ? h.kind : "fact",
          title,
          summary: scrubWorkspaceText(h.summary, homeDir).slice(0, 320) || title,
          verificationStatus: h.verificationStatus === "verified" ? "verified" : "unverified",
          staleness: VALID_HIVE_STALENESS.has(h.staleness) ? h.staleness : "fresh",
          relatedFiles: sanitizeSafeRelatedFileList(h.relatedFiles, homeDir, 12),
          updatedAt:
            parseTimestampMs(h.updatedAt) !== null
              ? new Date(parseTimestampMs(h.updatedAt) ?? 0).toISOString()
              : new Date(0).toISOString(),
        };
      });

  const safeBlackboard = projectHighlightList(rawHive?.blackboardHighlights, "blackboard");
  const safeMemory = projectHighlightList(rawHive?.memoryHighlights, "memory");

  const safeSignals: WorkspaceHiveSignalDigest[] = (
    Array.isArray(rawHive?.recentSignals) ? rawHive.recentSignals : []
  )
    .filter((s): s is WorkspaceHiveSignalDigest => Boolean(s && typeof s === "object"))
    .slice(0, MAX_HIVE_SIGNALS_PER_WORKSPACE)
    .map((s) => {
      const safeFromRole = s.fromRole
        ? scrubWorkspaceText(s.fromRole, homeDir).slice(0, 64)
        : undefined;
      return {
        seq: nonNegInt(s.seq),
        signalId: sanitizeSafeEntityId(s.signalId, homeDir, "sig"),
        kind: VALID_SIGNAL_KINDS.has(s.kind) ? s.kind : "blocker",
        fromAgentId: scrubWorkspaceText(s.fromAgentId, homeDir).slice(0, 80) || "agent",
        ...(safeFromRole ? { fromRole: safeFromRole } : {}),
        scopeFiles: sanitizeSafeRelatedFileList(s.scopeFiles, homeDir, 12),
        summary: scrubWorkspaceText(s.summary, homeDir).slice(0, 240) || "Signal",
        createdAt:
          parseTimestampMs(s.createdAt) !== null
            ? new Date(parseTimestampMs(s.createdAt) ?? 0).toISOString()
            : new Date(0).toISOString(),
      };
    });

  const safeHive: WorkspaceHiveSummary = {
    workspaceIds: safeHiveWsIds,
    activeClaimCount: Math.max(nonNegInt(rawHive?.activeClaimCount), safeActiveClaims.length),
    blackboardCount: Math.max(nonNegInt(rawHive?.blackboardCount), safeBlackboard.length),
    memoryCount: Math.max(nonNegInt(rawHive?.memoryCount), safeMemory.length),
    verifiedCount: nonNegInt(rawHive?.verifiedCount),
    potentiallyStaleCount: nonNegInt(rawHive?.potentiallyStaleCount),
    signalCount: Math.max(nonNegInt(rawHive?.signalCount), safeSignals.length),
    activeClaims: safeActiveClaims,
    blackboardHighlights: safeBlackboard,
    memoryHighlights: safeMemory,
    recentSignals: safeSignals,
  };

  const safeSwarms: WorkspaceSwarmDigest[] = (Array.isArray(ws.recentSwarms) ? ws.recentSwarms : [])
    .filter((sw): sw is WorkspaceSwarmDigest => Boolean(sw && typeof sw === "object"))
    .slice(0, MAX_SWARMS_PER_WORKSPACE)
    .map((sw) => {
      const safeSummary = sw.summary
        ? scrubWorkspaceText(sw.summary, homeDir).slice(0, 220) || undefined
        : undefined;
      return {
        swarmId: sanitizeSafeEntityId(sw.swarmId, homeDir, "swarm"),
        topology: VALID_SWARM_TOPOLOGIES.has(sw.topology) ? sw.topology : "dag",
        status: VALID_SWARM_STATUSES.has(sw.status) ? sw.status : "completed",
        goal: scrubWorkspaceText(sw.goal, homeDir).slice(0, 160) || "Swarm run",
        workerCount: nonNegInt(sw.workerCount),
        completedWorkers: nonNegInt(sw.completedWorkers),
        failedWorkers: nonNegInt(sw.failedWorkers),
        updatedAt:
          parseTimestampMs(sw.updatedAt) !== null
            ? new Date(parseTimestampMs(sw.updatedAt) ?? 0).toISOString()
            : new Date(0).toISOString(),
        ...(safeSummary ? { summary: safeSummary } : {}),
      };
    });

  const safeArenas: WorkspaceArenaDigest[] = (Array.isArray(ws.recentArenas) ? ws.recentArenas : [])
    .filter((ar): ar is WorkspaceArenaDigest => Boolean(ar && typeof ar === "object"))
    .slice(0, MAX_ARENAS_PER_WORKSPACE)
    .map((ar) => {
      const winnerModelId = sanitizeSafeModelSlug(ar.winnerModelId, homeDir);
      const winnerAccountLabel = ar.winnerAccountLabel
        ? scrubWorkspaceText(ar.winnerAccountLabel, homeDir) || undefined
        : undefined;
      return {
        arenaId: sanitizeSafeEntityId(ar.arenaId, homeDir, "arena"),
        taskClass: VALID_TASK_CLASSES.has(ar.taskClass) ? ar.taskClass : "backend_implementation",
        status: VALID_ARENA_STATUSES.has(ar.status) ? ar.status : "completed",
        promptPreview:
          scrubWorkspaceText(ar.promptPreview, homeDir).slice(0, 140) || "Arena benchmark",
        contestantCount: nonNegInt(ar.contestantCount),
        ...(winnerModelId ? { winnerModelId } : {}),
        ...(winnerAccountLabel ? { winnerAccountLabel } : {}),
        completedAt:
          parseTimestampMs(ar.completedAt) !== null
            ? new Date(parseTimestampMs(ar.completedAt) ?? 0).toISOString()
            : new Date(0).toISOString(),
      };
    });

  const harnessSet = new Set<WorkspaceHarness>();
  for (const h of Array.isArray(ws.harnesses) ? ws.harnesses : []) {
    if (VALID_HARNESSES.has(h)) harnessSet.add(h);
  }
  for (const s of safeSessions) harnessSet.add(s.harness);

  const safeNextCommands = (Array.isArray(ws.nextCommands) ? ws.nextCommands : [])
    .filter((c): c is string => isClosedNextCommand(c, homeDir))
    .slice(0, MAX_NEXT_COMMANDS);

  const safeLastActivityMs = parseTimestampMs(ws.lastActivityAt);

  return {
    repo: safeRepo,
    harnesses: [...harnessSet].sort(),
    activeSessions,
    stalledSessions,
    idleSessions,
    sessions: safeSessions,
    usage: safeUsage,
    hive: safeHive,
    recentSwarms: safeSwarms,
    recentArenas: safeArenas,
    lastActivityAt: safeLastActivityMs !== null ? new Date(safeLastActivityMs).toISOString() : null,
    nextCommands: safeNextCommands,
  };
}

/**
 * Strictly projects a `WorkspacesReport` through whitelisted fields and zero-PII scrubbing.
 */
export function projectSafeWorkspacesReport(
  report: WorkspacesReport,
  homeDir = os.homedir(),
): WorkspacesReport {
  const safeHours =
    typeof report.hours === "number" &&
    Number.isInteger(report.hours) &&
    report.hours >= MIN_WORKSPACE_HOURS &&
    report.hours <= MAX_WORKSPACE_HOURS
      ? report.hours
      : DEFAULT_WORKSPACE_HOURS;
  const safeLimit =
    typeof report.limit === "number" &&
    Number.isInteger(report.limit) &&
    report.limit >= MIN_WORKSPACE_LIMIT &&
    report.limit <= MAX_WORKSPACE_LIMIT
      ? report.limit
      : DEFAULT_WORKSPACE_LIMIT;

  const safeWorkspaces: WorkspaceContextSummary[] = [];
  for (const ws of Array.isArray(report.workspaces) ? report.workspaces : []) {
    const projected = projectSafeWorkspaceContextSummary(ws, homeDir);
    if (projected) safeWorkspaces.push(projected);
    if (safeWorkspaces.length >= safeLimit) break;
  }

  const safeCapturedMs = parseTimestampMs(report.capturedAt);
  return {
    schemaVersion: 1,
    capturedAt:
      safeCapturedMs !== null ? new Date(safeCapturedMs).toISOString() : new Date(0).toISOString(),
    hours: safeHours,
    limit: safeLimit,
    totalCount: Math.max(nonNegInt(report.totalCount), safeWorkspaces.length),
    workspaces: safeWorkspaces,
  };
}

/**
 * Strictly projects a `WorkspaceHandoffDossier` through whitelisted fields, re-validating
 * the repo slug, relative focus files, closed-template commands, and regenerating zero-PII
 * Markdown so untrusted payloads can never inject PII, ANSI controls, or arbitrary commands.
 */
export function projectSafeWorkspaceHandoffDossier(
  dossier: WorkspaceHandoffDossier,
  homeDir = os.homedir(),
): WorkspaceHandoffDossier {
  const safeRepo = assertSafeWorkspaceRepoSlug(dossier.repo, homeDir);
  const safeHours =
    typeof dossier.hours === "number" &&
    Number.isInteger(dossier.hours) &&
    dossier.hours >= MIN_WORKSPACE_HOURS &&
    dossier.hours <= MAX_WORKSPACE_HOURS
      ? dossier.hours
      : DEFAULT_WORKSPACE_HOURS;

  const safeWorkspace = projectSafeWorkspaceContextSummary(
    { ...dossier.workspace, repo: safeRepo },
    homeDir,
  );
  if (!safeWorkspace) {
    throw new WorkspacesValidationError("Invalid workspace context inside handoff dossier.");
  }

  const scrubList = (items: unknown): string[] =>
    (Array.isArray(items) ? items : [])
      .filter((x): x is string => typeof x === "string")
      .map((x) => scrubWorkspaceText(x, homeDir).slice(0, 320))
      .filter((x) => x.length > 0)
      .slice(0, MAX_DOSSIER_ITEMS_PER_SECTION);

  const safeNextCommands = (Array.isArray(dossier.nextCommands) ? dossier.nextCommands : [])
    .filter((c): c is string => isClosedNextCommand(c, homeDir))
    .slice(0, MAX_NEXT_COMMANDS);

  const safeCapturedMs = parseTimestampMs(dossier.capturedAt);
  const projected: WorkspaceHandoffDossier = {
    schemaVersion: 1,
    capturedAt:
      safeCapturedMs !== null ? new Date(safeCapturedMs).toISOString() : new Date(0).toISOString(),
    hours: safeHours,
    repo: safeRepo,
    workspace: safeWorkspace,
    focusFiles: sanitizeSafeRelatedFileList(dossier.focusFiles, homeDir, MAX_FOCUS_FILES),
    activeBlockers: scrubList(dossier.activeBlockers),
    keyDecisions: scrubList(dossier.keyDecisions),
    verifiedInvariants: scrubList(dossier.verifiedInvariants),
    knownPitfalls: scrubList(dossier.knownPitfalls),
    openQuestions: scrubList(dossier.openQuestions),
    failedAttempts: scrubList(dossier.failedAttempts),
    nextCommands: safeNextCommands,
    markdown: "",
  };
  projected.markdown = formatWorkspaceHandoffMarkdown(projected, homeDir);
  return projected;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function padClip(raw: string, width: number): string {
  const clean = stripWorkspaceAnsiAndControlChars(raw).replace(/\s+/g, " ").trim();
  if (clean.length <= width) return clean.padEnd(width, " ");
  if (width <= 1) return clean.slice(0, width);
  return `${clean.slice(0, width - 1)}…`;
}

/**
 * Formats a zero-ANSI fixed-width CLI table summarizing cross-harness workspaces.
 */
export function formatWorkspacesTable(report: WorkspacesReport, homeDir = os.homedir()): string {
  const safe = projectSafeWorkspacesReport(report, homeDir);
  if (safe.workspaces.length === 0) {
    return `No workspaces found (last ${safe.hours}h).\n`;
  }

  const lines: string[] = [
    `Workspaces (${safe.workspaces.length} of ${safe.totalCount}, last ${safe.hours}h)`,
    `${padClip("REPO", 20)} ${padClip("HARNESSES", 22)} ${padClip("SESSIONS", 13)} ${padClip("HIVE (C/B/M)", 13)} ${padClip("CACHE%", 8)} ${padClip("SPEND", 10)} ${padClip("SWARMS", 7)} LAST ACTIVITY`,
    "-".repeat(118),
  ];

  for (const ws of safe.workspaces) {
    const harnessesStr = ws.harnesses.length > 0 ? ws.harnesses.join(",") : "-";
    const sessStr = `${ws.activeSessions}a/${ws.stalledSessions}s`;
    const hiveStr = `${ws.hive.activeClaimCount}/${ws.hive.blackboardCount}/${ws.hive.memoryCount}`;
    const cacheStr = ws.usage.cacheHitPct !== null ? `${ws.usage.cacheHitPct.toFixed(1)}%` : "-";
    const spendStr = `$${ws.usage.estimatedCostUsd.toFixed(2)}`;
    const swarmsStr = String(ws.recentSwarms.length);
    const lastStr = ws.lastActivityAt ? ws.lastActivityAt.slice(0, 19).replace("T", " ") : "-";
    lines.push(
      `${padClip(ws.repo, 20)} ${padClip(harnessesStr, 22)} ${padClip(sessStr, 13)} ${padClip(hiveStr, 13)} ${padClip(cacheStr, 8)} ${padClip(spendStr, 10)} ${padClip(swarmsStr, 7)} ${lastStr}`,
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Formats a zero-ANSI multi-line detail view for a single workspace (`headrace workspace show <repo>`).
 */
export function formatWorkspaceDetail(
  workspace: WorkspaceContextSummary,
  homeDir = os.homedir(),
): string {
  const safe = projectSafeWorkspaceContextSummary(workspace, homeDir);
  if (!safe) {
    return "Workspace details unavailable.\n";
  }

  const cacheStr =
    safe.usage.cacheHitPct !== null ? `${safe.usage.cacheHitPct.toFixed(1)}%` : "n/a";
  const lines: string[] = [
    `Workspace:       ${safe.repo}`,
    `Harnesses:       ${safe.harnesses.length > 0 ? safe.harnesses.join(", ") : "none"}`,
    `Sessions:        ${safe.activeSessions} active (${safe.idleSessions} idle), ${safe.stalledSessions} stalled`,
    `Usage & Cache:   ${safe.usage.turns} turns · ${formatCompactTokens(safe.usage.totalTokens)} tokens · cache hit ${cacheStr} (read ${formatCompactTokens(safe.usage.cacheReadTokens)}, write ${formatCompactTokens(safe.usage.cacheCreationTokens)}) · $${safe.usage.estimatedCostUsd.toFixed(4)}`,
    `Providers:       ${safe.usage.providers.length > 0 ? safe.usage.providers.join(", ") : "none"}`,
    `Top Models:      ${safe.usage.topModels.length > 0 ? safe.usage.topModels.join(", ") : "none"}`,
    `Hive Context:    ${safe.hive.activeClaimCount} active claims · ${safe.hive.blackboardCount} blackboard · ${safe.hive.memoryCount} memory (${safe.hive.verifiedCount} verified, ${safe.hive.potentiallyStaleCount} stale) · ${safe.hive.signalCount} signals`,
  ];

  if (safe.lastActivityAt) {
    lines.push(`Last Activity:   ${safe.lastActivityAt}`);
  }

  if (safe.sessions.length > 0) {
    lines.push("", "Sessions:");
    for (const s of safe.sessions) {
      const tag =
        s.state === "stalled"
          ? `STALLED(${s.stopReason ?? "unknown"})`
          : s.idle
            ? "IDLE"
            : "ACTIVE";
      const modelPart = s.model ? ` · ${s.model}` : "";
      lines.push(
        `  - [${tag}] ${s.harness} ${s.sessionId} (${s.accountLabel}${modelPart}, ${s.ageHuman})`,
      );
    }
  }

  if (safe.hive.activeClaims.length > 0) {
    lines.push("", "Active Hive Claims:");
    for (const c of safe.hive.activeClaims) {
      const paths = c.scopePaths.length > 0 ? c.scopePaths.join(", ") : "(none)";
      lines.push(`  - [${c.mode}] ${c.agentId}: ${c.intent} -> ${paths}`);
    }
  }

  if (safe.hive.blackboardHighlights.length > 0) {
    lines.push("", "Hive Blackboard Highlights:");
    for (const h of safe.hive.blackboardHighlights) {
      const files = h.relatedFiles.length > 0 ? ` [${h.relatedFiles.slice(0, 3).join(", ")}]` : "";
      lines.push(`  - (${h.kind}) ${h.title}: ${h.summary}${files}`);
    }
  }

  if (safe.hive.memoryHighlights.length > 0) {
    lines.push("", "Hive Memory Highlights:");
    for (const h of safe.hive.memoryHighlights) {
      const files = h.relatedFiles.length > 0 ? ` [${h.relatedFiles.slice(0, 3).join(", ")}]` : "";
      lines.push(`  - (${h.kind}/${h.verificationStatus}) ${h.title}: ${h.summary}${files}`);
    }
  }

  if (safe.recentSwarms.length > 0) {
    lines.push("", "Recent Swarms:");
    for (const sw of safe.recentSwarms) {
      lines.push(
        `  - ${sw.swarmId} [${sw.topology}/${sw.status}] (${sw.completedWorkers}/${sw.workerCount} ok): ${sw.goal}`,
      );
    }
  }

  if (safe.recentArenas.length > 0) {
    lines.push("", "Recent Arenas:");
    for (const ar of safe.recentArenas) {
      const winner = ar.winnerModelId ? ` · winner=${ar.winnerModelId}` : "";
      lines.push(`  - ${ar.arenaId} [${ar.taskClass}/${ar.status}]${winner}: ${ar.promptPreview}`);
    }
  }

  if (safe.nextCommands.length > 0) {
    lines.push("", "Next Commands:");
    for (const cmd of safe.nextCommands) {
      lines.push(`  $ ${cmd}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Formats a zero-PII, zero-ANSI, paste-ready Markdown handoff dossier suitable for
 * pasting directly into Claude Code, Codex, Cursor, Gemini CLI, or Antigravity.
 */
export function formatWorkspaceHandoffMarkdown(
  dossier: WorkspaceHandoffDossier,
  homeDir = os.homedir(),
): string {
  const safeRepo = assertSafeWorkspaceRepoSlug(dossier.repo, homeDir);
  const safeWs = projectSafeWorkspaceContextSummary(
    { ...dossier.workspace, repo: safeRepo },
    homeDir,
  );
  if (!safeWs) {
    throw new WorkspacesValidationError("Invalid workspace context inside handoff dossier.");
  }

  const safeCapturedMs = parseTimestampMs(dossier.capturedAt);
  const safeCapturedAt =
    safeCapturedMs !== null ? new Date(safeCapturedMs).toISOString() : new Date(0).toISOString();
  const safeHours =
    typeof dossier.hours === "number" &&
    Number.isInteger(dossier.hours) &&
    dossier.hours >= MIN_WORKSPACE_HOURS &&
    dossier.hours <= MAX_WORKSPACE_HOURS
      ? dossier.hours
      : DEFAULT_WORKSPACE_HOURS;

  const cacheStr =
    safeWs.usage.cacheHitPct !== null ? `${safeWs.usage.cacheHitPct.toFixed(1)}%` : "n/a";
  const harnessesStr = safeWs.harnesses.length > 0 ? safeWs.harnesses.join(", ") : "none";
  const lines: string[] = [
    `# Workspace Handoff Dossier: ${safeRepo}`,
    "",
    `- **Captured:** ${safeCapturedAt}`,
    `- **Window:** Last ${safeHours}h`,
    `- **Harnesses:** ${harnessesStr}`,
    `- **Sessions:** ${safeWs.activeSessions} active (${safeWs.idleSessions} idle), ${safeWs.stalledSessions} stalled`,
    `- **Usage & Cache:** ${safeWs.usage.turns} turns, ${formatCompactTokens(safeWs.usage.totalTokens)} tokens, cache hit ${cacheStr} (read ${formatCompactTokens(safeWs.usage.cacheReadTokens)}, write ${formatCompactTokens(safeWs.usage.cacheCreationTokens)}), $${safeWs.usage.estimatedCostUsd.toFixed(4)}`,
    `- **Hive:** ${safeWs.hive.activeClaimCount} active claims, ${safeWs.hive.blackboardCount} blackboard, ${safeWs.hive.memoryCount} memory (${safeWs.hive.verifiedCount} verified)`,
  ];

  if (safeWs.sessions.length > 0) {
    lines.push("", "## Active & Stalled Sessions", "");
    for (const s of safeWs.sessions) {
      const stateLabel =
        s.state === "stalled"
          ? `stalled (${s.stopReason ?? "unknown"})`
          : s.idle
            ? "idle"
            : "active";
      const modelPart = s.model ? ` — \`${s.model}\`` : "";
      const targetPart = s.handoffTarget
        ? ` -> handoff target: ${s.handoffTarget.accountLabel} (\`${s.handoffTarget.modelId}\`)`
        : "";
      lines.push(
        `- **${s.harness}** \`${s.sessionId}\` (${stateLabel}, ${s.ageHuman}, ${s.accountLabel})${modelPart}${targetPart}`,
      );
    }
  }

  if (safeWs.hive.activeClaims.length > 0) {
    lines.push("", "## Active Hive Claims", "");
    for (const c of safeWs.hive.activeClaims) {
      const paths = c.scopePaths.map((p) => `\`${p}\``).join(", ") || "none";
      const rolePart = c.role ? ` (${c.role})` : "";
      lines.push(
        `- **${c.agentId}${rolePart}** [${c.mode}]: ${c.intent} — scopes: ${paths} (expires ${c.expiresAt})`,
      );
    }
  }

  const safeFocusFiles = sanitizeSafeRelatedFileList(dossier.focusFiles, homeDir, MAX_FOCUS_FILES);
  if (safeFocusFiles.length > 0) {
    lines.push("", "## Focus Files", "");
    for (const file of safeFocusFiles) {
      lines.push(`- \`${file}\``);
    }
  }

  const appendListSection = (heading: string, items: readonly string[]) => {
    const clean = items
      .map((item) => scrubWorkspaceText(item, homeDir))
      .filter((item) => item.length > 0);
    if (clean.length === 0) return;
    lines.push("", `## ${heading}`, "");
    for (const item of clean) {
      lines.push(`- ${item}`);
    }
  };

  appendListSection("Active Blockers", dossier.activeBlockers);
  appendListSection("Key Decisions & Contracts", dossier.keyDecisions);
  appendListSection("Verified Invariants", dossier.verifiedInvariants);
  appendListSection("Known Pitfalls & Build Quirks", dossier.knownPitfalls);
  appendListSection("Open Questions", dossier.openQuestions);
  appendListSection("Failed Attempts (Do Not Repeat)", dossier.failedAttempts);

  if (safeWs.recentSwarms.length > 0 || safeWs.recentArenas.length > 0) {
    lines.push("", "## Recent Swarms & Arenas", "");
    for (const sw of safeWs.recentSwarms) {
      lines.push(
        `- **Swarm** \`${sw.swarmId}\` (${sw.topology}, ${sw.status}, ${sw.completedWorkers}/${sw.workerCount} workers): ${sw.goal}`,
      );
    }
    for (const ar of safeWs.recentArenas) {
      const winner = ar.winnerModelId ? ` — winner: \`${ar.winnerModelId}\`` : "";
      lines.push(
        `- **Arena** \`${ar.arenaId}\` (${ar.taskClass}, ${ar.status})${winner}: ${ar.promptPreview}`,
      );
    }
  }

  const safeCmds = dossier.nextCommands.filter((c) => isClosedNextCommand(c, homeDir));
  if (safeCmds.length > 0) {
    lines.push("", "## Recommended Next Commands", "", "```bash");
    for (const cmd of safeCmds) {
      lines.push(cmd);
    }
    lines.push("```");
  }

  return `${scrubWorkspaceMultiline(lines.join("\n"), homeDir)}\n`;
}

/**
 * Re-export safe repo sanitizer for callers that inspect workspace slugs alongside repo attribution.
 */
export { sanitizeSafeRepoName };
