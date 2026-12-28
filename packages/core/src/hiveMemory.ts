import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type PrecomputedHiveFeatures,
  detectHiveContradictions,
  precomputeHiveFeatures,
  rankHiveRecordsHybrid,
  sanitizeEmbeddingVector,
} from "./hiveRag.js";
import type {
  HiveBlackboardKind,
  HiveMemoryKind,
  HivePostInput,
  HiveProvenance,
  HiveQueryOptions,
  HiveRecord,
  HiveRecordKind,
  HiveScope,
  HiveSearchHit,
  HiveVerificationStatus,
  HiveWorkspaceSnapshot,
  HiveWorkspaceSummary,
} from "./hiveTypes.js";
import {
  HeadraceStore,
  assertNotSymlink,
  ensurePrivateDir,
  resolveHeadraceHome,
  writeJsonAtomic,
} from "./store.js";
import type { ModelFamily, TrustTier } from "./types.js";
import { withVaultLock } from "./vaultLock.js";

const SAFE_WORKSPACE_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const SAFE_RECORD_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const SAFE_COMMIT_SHA_REGEX = /^[a-f0-9]{7,40}$/i;
const MAX_HIVE_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB safety bound per workspace file
const MAX_TITLE_CHARS = 160;
const MAX_SUMMARY_CHARS = 4_000;
const MAX_DETAILS_CHARS = 16_000;
const MAX_RELATED_FILES = 32;
const MAX_TAGS = 20;
const MAX_BLACKBOARD_RECORDS = 400;
const MAX_MEMORY_RECORDS = 600;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BLACKBOARD_TTL_MS = 14 * DAY_MS;
const MAX_QUERY_CHARS = 2_000;
const MAX_QUERY_TERMS = 64;

export class HiveNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HiveNotFoundError";
  }
}

export class HiveValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HiveValidationError";
  }
}

function redactPemPrivateKeys(text: string): string {
  const keyClose = "PRIVATE KEY-----";
  if (!text.includes(keyClose)) return text;
  const parts: string[] = [];
  let cursor = 0;
  // Monotonic search cursor for closing "-----END ... PRIVATE KEY-----" footers so both outer
  // `cursor` and `endSearchCursor` advance strictly monotonically in O(N) time and an inner
  // decoy "-----BEGIN " or "-----END FOOBAR-----" can never prematurely terminate redaction.
  let endSearchCursor = 0;

  while (cursor < text.length) {
    const beginIdx = text.indexOf("-----BEGIN ", cursor);
    if (beginIdx < 0) {
      parts.push(text.slice(cursor));
      break;
    }
    const labelStart = beginIdx + 11;
    // Valid PEM key labels are <= 40 uppercase/space chars immediately followed by "PRIVATE KEY-----".
    const headerWindow = text.slice(
      labelStart,
      Math.min(text.length, labelStart + 40 + keyClose.length),
    );
    const relClose = headerWindow.indexOf(keyClose);
    if (relClose < 0) {
      parts.push(text.slice(cursor, labelStart));
      cursor = labelStart;
      continue;
    }
    const keyLabel = headerWindow.slice(0, relClose);
    if (keyLabel.length > 40 || !/^[A-Z0-9 ]*$/.test(keyLabel)) {
      parts.push(text.slice(cursor, labelStart));
      cursor = labelStart;
      continue;
    }

    parts.push(text.slice(cursor, beginIdx), "[REDACTED]");
    const bodyStart = labelStart + relClose + keyClose.length;
    endSearchCursor = Math.max(endSearchCursor, bodyStart);

    let closedAt = -1;
    while (endSearchCursor < text.length) {
      const endIdx = text.indexOf("-----END ", endSearchCursor);
      if (endIdx < 0) {
        endSearchCursor = text.length;
        break;
      }
      const endLabelStart = endIdx + 9;
      const endWindow = text.slice(
        endLabelStart,
        Math.min(text.length, endLabelStart + 40 + keyClose.length),
      );
      const relEndClose = endWindow.indexOf(keyClose);
      if (relEndClose >= 0 && relEndClose <= 40) {
        const endKeyLabel = endWindow.slice(0, relEndClose);
        if (/^[A-Z0-9 ]*$/.test(endKeyLabel)) {
          closedAt = endLabelStart + relEndClose + keyClose.length;
          endSearchCursor = closedAt;
          break;
        }
      }
      endSearchCursor = endLabelStart;
    }

    cursor = closedAt >= 0 ? closedAt : text.length;
  }

  return parts.join("");
}

/** A key can also follow an escaped newline ("\nsk-...") or a terminal color code ("[31msk-..."). */
const KEY_START = String.raw`(?:\b|(?<=\\[nrt]|\[\d[\d;]*m))`;

const SECRET_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  ...[
    String.raw`sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b`,
    String.raw`(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b`,
    String.raw`(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b`,
    String.raw`AIza[A-Za-z0-9_-]{20,}\b`,
    String.raw`xox[baprs]-[A-Za-z0-9-]{12,}\b`,
    String.raw`xai-[A-Za-z0-9]{20,}\b`,
    String.raw`(?:gsk|hf)_[A-Za-z0-9]{20,}\b`,
    String.raw`ya29\.[A-Za-z0-9_-]{20,}`,
    String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
    String.raw`eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`,
  ].map((key) => new RegExp(KEY_START + key, "g")),
  /((?:https?|postgres(?:ql)?|redis(?:s)?|mongodb(?:\+srv)?|mysql|amqp(?:s)?):\/\/)[^/\s:@]*:[^/\s@]+@/gi,
];

/**
 * Redacts common bearer tokens, private keys, URL credentials, and API key prefixes
 * before persisting text into Hive Blackboard/Memory records or Handoff Capsules.
 */
export function redactPotentialSecrets(text: string): string {
  if (!text) return text;
  let clean = redactPemPrivateKeys(text);
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, (_match, p1) =>
      typeof p1 === "string" && p1.endsWith("://") ? `${p1}[REDACTED]@` : "[REDACTED]",
    );
  }
  return clean;
}

export const HIVE_BLACKBOARD_KINDS: ReadonlySet<HiveBlackboardKind> = new Set([
  "fact",
  "decision",
  "interface_contract",
  "failed_attempt",
  "open_question",
  "artifact_ref",
  "handoff_note",
]);

export const HIVE_MEMORY_KINDS: ReadonlySet<HiveMemoryKind> = new Set([
  "architecture_invariant",
  "build_test_quirk",
  "known_pitfall",
  "verified_pattern",
  "domain_rule",
]);

export const HIVE_RECORD_KINDS: ReadonlySet<HiveRecordKind> = new Set([
  ...HIVE_BLACKBOARD_KINDS,
  ...HIVE_MEMORY_KINDS,
]);

export const TRUST_TIER_RANK: Record<TrustTier, number> = {
  public: 0,
  private: 1,
  regulated: 2,
};

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "has",
  "have",
  "in",
  "into",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "that",
  "the",
  "their",
  "this",
  "to",
  "was",
  "were",
  "with",
]);

export function assertSafeWorkspaceId(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    !SAFE_WORKSPACE_ID_REGEX.test(trimmed) ||
    trimmed === "__proto__" ||
    trimmed === "constructor" ||
    trimmed === "prototype"
  ) {
    throw new HiveValidationError(
      `Invalid hive workspaceId '${raw.slice(0, 80)}': must be 1-80 chars matching [a-zA-Z0-9._-] starting with alphanumeric.`,
    );
  }
  return trimmed;
}

export function assertSafeRecordId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || !SAFE_RECORD_ID_REGEX.test(trimmed)) {
    throw new HiveValidationError(`Invalid hive record ID '${raw.slice(0, 96)}'.`);
  }
  return trimmed;
}

/**
 * Collision-free, disjoint <=65-char VaultLock keys for workspace mutations (`hive-rw-*`) and
 * workspace consolidation (`hive-gc-*`), preventing 80-char lock truncation self-deadlocks or
 * cross-workspace prefix aliasing.
 */
export function hiveWorkspaceWriteLockKey(workspaceId: string): string {
  const safeId = assertSafeWorkspaceId(workspaceId);
  const digest = createHash("sha256").update(safeId, "utf8").digest("hex").slice(0, 16);
  return `hive-rw-${safeId.slice(0, 40)}-${digest}`;
}

export function hiveWorkspaceConsolidateLockKey(workspaceId: string): string {
  const safeId = assertSafeWorkspaceId(workspaceId);
  const digest = createHash("sha256").update(safeId, "utf8").digest("hex").slice(0, 16);
  return `hive-gc-${safeId.slice(0, 40)}-${digest}`;
}

function isNarrativeHiveKind(kind: HiveRecordKind): boolean {
  return kind === "decision" || kind === "handoff_note" || kind === "open_question";
}

function isUnattributedNonHumanProvenance(prov: HiveProvenance): boolean {
  if (prov.unattributedSource === true) return true;
  if (prov.origin === "human") return false;
  return !prov.modelFamily && !(prov.sourceFamilies && prov.sourceFamilies.length > 0);
}

function mergeHiveProvenance(
  base: HiveProvenance,
  incoming: HiveProvenance,
  incomingNarrative: boolean,
  taintHumanOrigin: boolean,
  trustedEvidencePackId?: string,
): HiveProvenance {
  const families = new Set<ModelFamily>();
  if (base.modelFamily) families.add(base.modelFamily);
  for (const f of base.sourceFamilies ?? []) families.add(f);
  if (incoming.modelFamily) families.add(incoming.modelFamily);
  for (const f of incoming.sourceFamilies ?? []) families.add(f);

  const accounts = new Set<string>();
  if (base.accountId) accounts.add(base.accountId);
  for (const a of base.sourceAccountIds ?? []) accounts.add(a);
  if (incoming.accountId) accounts.add(incoming.accountId);
  for (const a of incoming.sourceAccountIds ?? []) accounts.add(a);

  const stages = new Set<string>();
  if (base.stageId) stages.add(base.stageId);
  for (const s of base.sourceStageIds ?? []) stages.add(s);
  if (incoming.stageId) stages.add(incoming.stageId);
  for (const s of incoming.sourceStageIds ?? []) stages.add(s);

  const containsNarrativeRationale = Boolean(
    base.containsNarrativeRationale || incoming.containsNarrativeRationale || incomingNarrative,
  );
  const unattributedSource = Boolean(
    isUnattributedNonHumanProvenance(base) ||
      (taintHumanOrigin && isUnattributedNonHumanProvenance(incoming)),
  );
  let origin = base.origin;
  if (taintHumanOrigin) {
    if (
      (base.origin === "human" || base.origin === "dag") &&
      incoming.origin !== "human" &&
      incoming.origin !== "dag"
    ) {
      origin = incoming.origin;
    } else if (base.origin === "human" && incoming.origin === "dag") {
      origin = "dag";
    }
  }

  const next: HiveProvenance = {
    ...base,
    origin,
    ...(incoming.commitSha ? { commitSha: incoming.commitSha } : {}),
    ...(families.size > 0 ? { sourceFamilies: [...families] } : {}),
    ...(accounts.size > 0 ? { sourceAccountIds: [...accounts] } : {}),
    ...(stages.size > 0 ? { sourceStageIds: [...stages] } : {}),
    ...(containsNarrativeRationale ? { containsNarrativeRationale: true } : {}),
    ...(unattributedSource ? { unattributedSource: true } : {}),
  };
  if (trustedEvidencePackId) {
    next.evidencePackId = trustedEvidencePackId;
  } else {
    next.evidencePackId = undefined;
  }
  return next;
}

const FILE_LINE_ANCHOR_REGEX = /^(.*?):(\d+)(?:-(\d+))?$/;

/**
 * Strips an optional `:line` or `:start-end` anchor from a sanitized repo-relative path
 * so `packages/core/src/router.ts:120-145` matches `packages/core/src/router.ts` in git diffs.
 */
export function stripFileLineAnchor(relPath: string): string {
  const match = FILE_LINE_ANCHOR_REGEX.exec(relPath);
  return match?.[1] ? match[1] : relPath;
}

function hasAsciiControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function sanitizeRelativeRepoPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/g, "/");
  // Reject empty, oversized, or any ASCII control char (including \r/\n) to prevent prompt/header injection.
  if (!trimmed || trimmed.length > 240 || hasAsciiControlChar(trimmed)) return null;
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("-") ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.includes("://")
  ) {
    return null;
  }

  let pathPart = trimmed;
  let lineAnchor = "";
  const anchorMatch = FILE_LINE_ANCHOR_REGEX.exec(trimmed);
  if (anchorMatch?.[1] && anchorMatch[2]) {
    const startLine = Number(anchorMatch[2]);
    const endLine = anchorMatch[3] !== undefined ? Number(anchorMatch[3]) : undefined;
    if (!Number.isSafeInteger(startLine) || startLine < 1) return null;
    if (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < startLine)) {
      return null;
    }
    pathPart = anchorMatch[1];
    lineAnchor = endLine !== undefined ? `:${startLine}-${endLine}` : `:${startLine}`;
  } else if (trimmed.includes(":")) {
    return null;
  }

  const normalized = path.posix.normalize(pathPart).replace(/^\.\//, "");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/") ||
    normalized.startsWith("-")
  ) {
    return null;
  }
  return `${normalized}${lineAnchor}`;
}

export function sanitizeRelatedFiles(files: string[] | undefined): string[] {
  if (!Array.isArray(files)) return [];
  const unique = new Set<string>();
  for (const raw of files) {
    if (typeof raw !== "string") continue;
    const clean = sanitizeRelativeRepoPath(raw);
    if (clean) unique.add(clean);
    if (unique.size >= MAX_RELATED_FILES) break;
  }
  return [...unique].sort();
}

export function sanitizeTags(tags: string[] | undefined): string[] {
  if (!Array.isArray(tags)) return [];
  const unique = new Set<string>();
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    // Bound raw tag length upfront and trim leading/trailing hyphens linearly (no O(N^2) `-+$` backtracking).
    const normalized = raw
      .trim()
      .slice(0, 128)
      .toLowerCase()
      .replace(/[^a-z0-9._:/-]+/g, "-");
    let start = 0;
    while (start < normalized.length && normalized.charCodeAt(start) === 45) {
      start += 1;
    }
    let end = normalized.length;
    while (end > start && normalized.charCodeAt(end - 1) === 45) {
      end -= 1;
    }
    const clean = normalized.slice(start, end).slice(0, 48);
    if (clean) unique.add(clean);
    if (unique.size >= MAX_TAGS) break;
  }
  return [...unique].sort();
}

export function isTrustTierAllowed(recordTier: TrustTier, maxTrustTier: TrustTier): boolean {
  return TRUST_TIER_RANK[recordTier] <= TRUST_TIER_RANK[maxTrustTier];
}

export function maxTrustTierOf(a: TrustTier, b: TrustTier): TrustTier {
  return TRUST_TIER_RANK[a] >= TRUST_TIER_RANK[b] ? a : b;
}

export function computeHiveContentHash(input: {
  kind: HiveRecordKind;
  title: string;
  summary: string;
  relatedFiles: string[];
}): string {
  const canonical = JSON.stringify({
    kind: input.kind,
    title: input.title.trim().toLowerCase().replace(/\s+/g, " "),
    summary: input.summary.trim().toLowerCase().replace(/\s+/g, " "),
    relatedFiles: [...input.relatedFiles].sort(),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Code-aware tokenizer that splits camelCase, snake_case, kebab-case, and repo paths
 * so searches for `"playwright driver"` match `packages/sandboxes/src/qaDrivers.ts`.
 */
export function tokenizeForHive(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];
  const rawParts = text.split(/[^a-zA-Z0-9]+/);
  for (const part of rawParts) {
    if (!part) continue;
    const lowerWhole = part.toLowerCase();
    if (lowerWhole.length >= 2 && !STOPWORDS.has(lowerWhole)) {
      tokens.push(lowerWhole);
    }
    const camelSplit = part.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(" ");
    if (camelSplit.length > 1) {
      for (const sub of camelSplit) {
        const lowerSub = sub.toLowerCase();
        if (lowerSub.length >= 2 && lowerSub !== lowerWhole && !STOPWORDS.has(lowerSub)) {
          tokens.push(lowerSub);
        }
      }
    }
  }
  return tokens;
}

/**
 * Resolves a stable, collision-free `workspaceId` for a local directory without leaking
 * host paths. Anchors to `git rev-parse --git-common-dir` when inside a git repository so
 * parallel Tier 0 worktrees of the same repository share one Hive Blackboard & Memory.
 */
export function resolveWorkspaceId(cwd: string): string {
  const resolved = path.resolve(cwd);
  let anchor = resolved;
  try {
    anchor = fs.realpathSync.native(resolved);
  } catch {
    // Non-existent path falls back to path.resolve.
  }

  try {
    const commonDir = execFileSync("git", ["-C", anchor, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (commonDir) {
      const resolvedCommon = path.resolve(anchor, commonDir);
      let realCommon = resolvedCommon;
      try {
        realCommon = fs.realpathSync.native(resolvedCommon);
      } catch {
        // Keep resolved path.
      }
      anchor = path.basename(realCommon) === ".git" ? path.dirname(realCommon) : realCommon;
    }
  } catch {
    // Not a git repository or git unavailable; use canonical directory.
  }

  const baseName = path
    .basename(anchor)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, 32);
  const hash = createHash("sha256").update(anchor, "utf8").digest("hex").slice(0, 8);
  const slug = baseName || "workspace";
  return `${slug}-${hash}`;
}

function readBoundedPrivateJson<T>(filePath: string, fallback: T): T {
  assertNotSymlink(filePath);
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing to read non-regular hive file: ${filePath}`);
    }
    if (st.size === 0) return fallback;
    if (st.size > MAX_HIVE_FILE_BYTES) {
      throw new Error(`Hive workspace file exceeds ${MAX_HIVE_FILE_BYTES} byte limit: ${filePath}`);
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const parsed = JSON.parse(buf.subarray(0, offset).toString("utf8"));
    return parsed as T;
  } finally {
    fs.closeSync(fd);
  }
}

function defaultScopeForKind(kind: HiveRecordKind): HiveScope {
  return HIVE_MEMORY_KINDS.has(kind as HiveMemoryKind) ? "memory" : "blackboard";
}

function isRecordExpired(record: HiveRecord, nowMs: number): boolean {
  if (record.status === "expired" || record.staleness === "expired") return true;
  if (!record.expiresAt) return false;
  const expMs = Date.parse(record.expiresAt);
  return Number.isFinite(expMs) && expMs <= nowMs;
}

function trimWorkspaceRecords(records: HiveRecord[]): HiveRecord[] {
  const trimScope = (scope: HiveScope, cap: number): HiveRecord[] => {
    const scoped = records.filter((r) => r.scope === scope);
    if (scoped.length <= cap) return scoped;
    // Retain active verified records first, evicting superseded/expired/oldest unverified first.
    const sorted = [...scoped].sort((a, b) => {
      const aActive = a.status === "active" ? 1 : 0;
      const bActive = b.status === "active" ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const aVer =
        a.verificationStatus === "verified" ? 2 : a.verificationStatus === "unverified" ? 1 : 0;
      const bVer =
        b.verificationStatus === "verified" ? 2 : b.verificationStatus === "unverified" ? 1 : 0;
      if (aVer !== bVer) return bVer - aVer;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
    return sorted.slice(0, cap);
  };

  return [
    ...trimScope("blackboard", MAX_BLACKBOARD_RECORDS),
    ...trimScope("memory", MAX_MEMORY_RECORDS),
  ];
}

interface CachedWorkspaceIndex {
  fileSig: string;
  snapshot: HiveWorkspaceSnapshot;
  featuresById: Map<string, PrecomputedHiveFeatures>;
}

function normalizeLoadedWorkspaceSnapshot(
  safeId: string,
  loaded: HiveWorkspaceSnapshot | null | undefined,
): HiveWorkspaceSnapshot {
  const fallback: HiveWorkspaceSnapshot = {
    schemaVersion: 1,
    workspaceId: safeId,
    updatedAt: new Date(0).toISOString(),
    records: [],
  };
  if (!loaded || loaded.schemaVersion !== 1 || !Array.isArray(loaded.records)) {
    return fallback;
  }
  return {
    schemaVersion: 1,
    workspaceId: safeId,
    updatedAt: typeof loaded.updatedAt === "string" ? loaded.updatedAt : fallback.updatedAt,
    lastConsolidatedAt:
      typeof loaded.lastConsolidatedAt === "string" ? loaded.lastConsolidatedAt : undefined,
    lastEmptyConsolidationDigest:
      typeof loaded.lastEmptyConsolidationDigest === "string"
        ? loaded.lastEmptyConsolidationDigest
        : undefined,
    ingestedDagFailureKeys: Array.isArray(loaded.ingestedDagFailureKeys)
      ? loaded.ingestedDagFailureKeys.filter((k): k is string => typeof k === "string").slice(-400)
      : undefined,
    records: loaded.records
      .filter((r): r is HiveRecord =>
        Boolean(
          r &&
            typeof r === "object" &&
            typeof r.id === "string" &&
            typeof r.title === "string" &&
            typeof r.summary === "string",
        ),
      )
      .map((r) => {
        const cleanLinks = Array.isArray(r.linkedRecordIds)
          ? r.linkedRecordIds
              .filter((id): id is string => typeof id === "string" && SAFE_RECORD_ID_REGEX.test(id))
              .slice(0, 16)
          : undefined;
        const cleanEmbedding = sanitizeEmbeddingVector(r.embedding);
        const trustTier: TrustTier =
          typeof r.trustTier === "string" && Object.hasOwn(TRUST_TIER_RANK, r.trustTier)
            ? r.trustTier
            : "private";
        const requireZdr = r.requireZeroDataRetention === true || trustTier === "regulated";
        return {
          ...r,
          repoId: typeof r.repoId === "string" && r.repoId ? r.repoId : safeId,
          relatedFiles: Array.isArray(r.relatedFiles) ? sanitizeRelatedFiles(r.relatedFiles) : [],
          tags: Array.isArray(r.tags) ? sanitizeTags(r.tags) : [],
          ...(cleanLinks && cleanLinks.length > 0
            ? { linkedRecordIds: cleanLinks }
            : { linkedRecordIds: undefined }),
          ...(cleanEmbedding ? { embedding: cleanEmbedding } : { embedding: undefined }),
          trustTier,
          ...(requireZdr ? { requireZeroDataRetention: true } : {}),
          provenance:
            r.provenance && typeof r.provenance === "object" && !Array.isArray(r.provenance)
              ? r.provenance
              : { origin: "agent" },
        };
      }),
  };
}

function cloneHiveRecord(r: HiveRecord): HiveRecord {
  return {
    ...r,
    relatedFiles: [...r.relatedFiles],
    tags: [...r.tags],
    ...(r.supersedesIds ? { supersedesIds: [...r.supersedesIds] } : {}),
    ...(r.linkedRecordIds ? { linkedRecordIds: [...r.linkedRecordIds] } : {}),
    ...(r.embedding ? { embedding: [...r.embedding] } : {}),
    provenance: {
      ...r.provenance,
      ...(r.provenance.sourceFamilies ? { sourceFamilies: [...r.provenance.sourceFamilies] } : {}),
      ...(r.provenance.sourceAccountIds
        ? { sourceAccountIds: [...r.provenance.sourceAccountIds] }
        : {}),
      ...(r.provenance.sourceStageIds ? { sourceStageIds: [...r.provenance.sourceStageIds] } : {}),
    },
  };
}

export interface HiveSummarizeOptions {
  nowMs?: number;
  maxTrustTier?: TrustTier;
  allowZeroDataRetention?: boolean;
}

const MAX_CACHED_WORKSPACES = 16;

/**
 * Persistent, lock-protected, zero-dependency Hive Memory & Workspace Blackboard store.
 * Stores one atomic `0600` JSON snapshot per workspace under `$HEADRACE_HOME/state/hive/`.
 */
export class HiveMemoryStore {
  readonly homeDir: string;
  readonly hiveDir: string;
  readonly locksDir: string;
  private readonly readCache = new Map<string, CachedWorkspaceIndex>();

  constructor(headraceHomeOrStore?: string | HeadraceStore) {
    if (headraceHomeOrStore instanceof HeadraceStore) {
      this.homeDir = headraceHomeOrStore.homeDir;
      this.hiveDir = headraceHomeOrStore.hiveDir;
      this.locksDir = headraceHomeOrStore.locksDir;
    } else {
      this.homeDir = resolveHeadraceHome(headraceHomeOrStore);
      this.hiveDir = path.join(this.homeDir, "state", "hive");
      this.locksDir = path.join(this.homeDir, "vault", "locks");
    }
  }

  private initDirs(): void {
    ensurePrivateDir(this.homeDir);
    ensurePrivateDir(path.join(this.homeDir, "state"));
    ensurePrivateDir(this.hiveDir);
    ensurePrivateDir(path.join(this.homeDir, "vault"));
    ensurePrivateDir(this.locksDir);
  }

  workspacePath(workspaceId: string): string {
    const safeId = assertSafeWorkspaceId(workspaceId);
    const target = path.join(this.hiveDir, `${safeId}.json`);
    const resolvedRoot = path.resolve(this.hiveDir);
    if (!path.resolve(target).startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`Workspace path escaped hive directory: ${safeId}`);
    }
    return target;
  }

  private assertSafeAncestors(): void {
    assertNotSymlink(this.homeDir);
    assertNotSymlink(path.join(this.homeDir, "state"));
    assertNotSymlink(this.hiveDir);
  }

  loadWorkspace(workspaceId: string): HiveWorkspaceSnapshot {
    const safeId = assertSafeWorkspaceId(workspaceId);
    this.assertSafeAncestors();
    const filePath = this.workspacePath(safeId);
    const loaded = readBoundedPrivateJson<HiveWorkspaceSnapshot | null>(filePath, null);
    return normalizeLoadedWorkspaceSnapshot(safeId, loaded);
  }

  listWorkspaces(limit = 50): string[] {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    this.assertSafeAncestors();
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.hiveDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, -".json".length);
      try {
        ids.push(assertSafeWorkspaceId(id));
      } catch {
        // Ignore unexpected files.
      }
      if (ids.length >= safeLimit) break;
    }
    ids.sort();
    return ids;
  }

  private loadCachedWorkspaceForRead(safeId: string): CachedWorkspaceIndex {
    this.assertSafeAncestors();
    const filePath = this.workspacePath(safeId);
    assertNotSymlink(filePath);
    const flags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    let fd: number | undefined;
    try {
      fd = fs.openSync(filePath, flags);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    if (fd === undefined) {
      const cachedMissing = this.readCache.get(safeId);
      if (cachedMissing && cachedMissing.fileSig === "missing") {
        this.readCache.delete(safeId);
        this.readCache.set(safeId, cachedMissing);
        return cachedMissing;
      }
      const emptyEntry: CachedWorkspaceIndex = {
        fileSig: "missing",
        snapshot: normalizeLoadedWorkspaceSnapshot(safeId, null),
        featuresById: new Map(),
      };
      this.readCache.set(safeId, emptyEntry);
      if (this.readCache.size > MAX_CACHED_WORKSPACES) {
        const oldest = this.readCache.keys().next().value;
        if (oldest !== undefined) this.readCache.delete(oldest);
      }
      return emptyEntry;
    }

    try {
      // Single-fd nanosecond fstat avoids lstat-to-open TOCTOU and sub-millisecond cache staleness.
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isFile()) {
        throw new Error(`Refusing to read non-regular hive file: ${filePath}`);
      }
      const fileSig = `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
      const cached = this.readCache.get(safeId);
      if (cached && cached.fileSig === fileSig) {
        this.readCache.delete(safeId);
        this.readCache.set(safeId, cached);
        return cached;
      }

      const byteSize = Number(st.size);
      if (byteSize > MAX_HIVE_FILE_BYTES) {
        throw new Error(
          `Hive workspace file exceeds ${MAX_HIVE_FILE_BYTES} byte limit: ${filePath}`,
        );
      }
      let parsed: HiveWorkspaceSnapshot | null = null;
      if (byteSize > 0) {
        const buf = Buffer.alloc(byteSize);
        let offset = 0;
        while (offset < byteSize) {
          const n = fs.readSync(fd, buf, offset, byteSize - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        parsed = JSON.parse(buf.subarray(0, offset).toString("utf8")) as HiveWorkspaceSnapshot;
      }
      const snapshot = normalizeLoadedWorkspaceSnapshot(safeId, parsed);
      const featuresById = new Map<string, PrecomputedHiveFeatures>();
      for (const r of snapshot.records) {
        featuresById.set(r.id, precomputeHiveFeatures(r, tokenizeForHive, stripFileLineAnchor));
      }
      const entry: CachedWorkspaceIndex = { fileSig, snapshot, featuresById };
      this.readCache.set(safeId, entry);
      if (this.readCache.size > MAX_CACHED_WORKSPACES) {
        const oldest = this.readCache.keys().next().value;
        if (oldest !== undefined) this.readCache.delete(oldest);
      }
      return entry;
    } finally {
      fs.closeSync(fd);
    }
  }

  async withWorkspaceWrite<T>(
    workspaceId: string,
    fn: (snapshot: HiveWorkspaceSnapshot) => Promise<T> | T,
    nowMs = Date.now(),
  ): Promise<T> {
    const safeId = assertSafeWorkspaceId(workspaceId);
    this.initDirs();
    return withVaultLock(
      this.locksDir,
      hiveWorkspaceWriteLockKey(safeId),
      async () => {
        const snapshot = this.loadWorkspace(safeId);
        const result = await fn(snapshot);
        snapshot.records = trimWorkspaceRecords(snapshot.records);
        snapshot.updatedAt = new Date(nowMs).toISOString();
        writeJsonAtomic(this.workspacePath(safeId), snapshot);
        this.readCache.delete(safeId);
        return result;
      },
      { timeoutMs: 10_000 },
    );
  }

  /**
   * Posts a new finding, contract, failed attempt, decision, or memory into a workspace.
   * Automatically deduplicates by `contentHash` (separated across the quarantine boundary so
   * untrusted sandbox writes can never mutate or confirm trusted records).
   */
  async post(
    input: HivePostInput,
    nowMs = Date.now(),
  ): Promise<{ record: HiveRecord; deduplicated: boolean }> {
    const safeWorkspaceId = assertSafeWorkspaceId(input.workspaceId);
    const safeRepoId = input.repoId ? assertSafeWorkspaceId(input.repoId) : safeWorkspaceId;
    if (!HIVE_RECORD_KINDS.has(input.kind)) {
      throw new HiveValidationError(`Invalid hive record kind: '${String(input.kind)}'`);
    }
    // Always redact full input BEFORE truncating so real-world JWTs, long URL creds,
    // or tokens following a multi-KB PEM block can never bypass secret redaction.
    const title = redactPotentialSecrets(input.title).trim().slice(0, MAX_TITLE_CHARS);
    const summary = redactPotentialSecrets(input.summary).trim().slice(0, MAX_SUMMARY_CHARS);
    if (!title || !summary) {
      throw new HiveValidationError("Hive record requires non-empty 'title' and 'summary'.");
    }
    const redactedDetails =
      typeof input.details === "string" ? redactPotentialSecrets(input.details).trim() : "";
    const details =
      redactedDetails.length > 0 ? redactedDetails.slice(0, MAX_DETAILS_CHARS) : undefined;
    const relatedFiles = sanitizeRelatedFiles(input.relatedFiles);
    const tags = sanitizeTags(input.tags);
    const trustTier: TrustTier = input.trustTier ?? "private";
    if (!Object.hasOwn(TRUST_TIER_RANK, trustTier)) {
      throw new HiveValidationError(`Invalid trustTier '${String(trustTier)}'.`);
    }
    const requireZdr = input.requireZeroDataRetention === true || trustTier === "regulated";

    // Security invariant: sandbox-originated writes are ALWAYS quarantined on the blackboard.
    const isSandboxOrigin = input.provenance.origin === "sandbox";
    const scope: HiveScope = isSandboxOrigin
      ? "blackboard"
      : (input.scope ?? defaultScopeForKind(input.kind));
    const verificationStatus: HiveVerificationStatus = isSandboxOrigin
      ? "quarantined"
      : (input.verificationStatus ?? "unverified");

    const commitSha =
      typeof input.provenance.commitSha === "string" &&
      SAFE_COMMIT_SHA_REGEX.test(input.provenance.commitSha.trim())
        ? input.provenance.commitSha.trim().toLowerCase()
        : undefined;

    const linkedRecordIds: string[] = [];
    if (!isSandboxOrigin && Array.isArray(input.linkedRecordIds)) {
      for (const rawLink of input.linkedRecordIds) {
        if (typeof rawLink !== "string" || !rawLink.trim()) continue;
        const safeLink = assertSafeRecordId(rawLink);
        if (!linkedRecordIds.includes(safeLink)) {
          linkedRecordIds.push(safeLink);
        }
        if (linkedRecordIds.length >= 16) break;
      }
    }
    const embedding = sanitizeEmbeddingVector(input.embedding);

    const contentHash = computeHiveContentHash({
      kind: input.kind,
      title,
      summary,
      relatedFiles,
    });
    const nowIso = new Date(nowMs).toISOString();

    return this.withWorkspaceWrite(
      safeWorkspaceId,
      (snapshot) => {
        const requestedSupersedes: string[] = [];
        if (!isSandboxOrigin) {
          const rawSupList = [
            ...(input.supersedesId ? [input.supersedesId] : []),
            ...(input.supersedesIds ?? []),
          ];
          for (const rawId of rawSupList) {
            if (!rawId) continue;
            const targetId = assertSafeRecordId(rawId);
            if (!requestedSupersedes.includes(targetId)) {
              requestedSupersedes.push(targetId);
            }
            if (requestedSupersedes.length >= 12) break;
          }
        }

        const applySupersessions = (supersededByRecordId: string): string[] => {
          const applied: string[] = [];
          for (const targetId of requestedSupersedes) {
            if (targetId === supersededByRecordId) continue;
            const prior = snapshot.records.find(
              (r) =>
                r.id === targetId &&
                r.status === "active" &&
                r.verificationStatus !== "quarantined" &&
                (r.verificationStatus !== "verified" || verificationStatus === "verified") &&
                (r.scope !== "memory" || scope === "memory") &&
                isTrustTierAllowed(r.trustTier, trustTier) &&
                (!r.requireZeroDataRetention || requireZdr),
            );
            if (prior) {
              prior.status = "superseded";
              prior.supersededById = supersededByRecordId;
              prior.updatedAt = nowIso;
              applied.push(prior.id);
            }
          }
          return applied;
        };

        const evidencePackId =
          typeof input.provenance.evidencePackId === "string" &&
          input.provenance.evidencePackId.trim().length > 0
            ? assertSafeRecordId(input.provenance.evidencePackId.trim())
            : undefined;

        // Deduplicate against active records in the same scope, trust tier, ZDR, quarantine, and
        // sandbox-origin partition, enforcing strict verification monotonicity so unverified posts
        // can never mutate, forge evidencePackId on, clear staleness of, or confirm verified records.
        const existing = snapshot.records.find(
          (r) =>
            r.scope === scope &&
            r.trustTier === trustTier &&
            Boolean(r.requireZeroDataRetention) === requireZdr &&
            r.status === "active" &&
            !isRecordExpired(r, nowMs) &&
            r.contentHash === contentHash &&
            (verificationStatus === "quarantined"
              ? r.verificationStatus === "quarantined"
              : verificationStatus === "unverified"
                ? r.verificationStatus === "unverified"
                : r.verificationStatus !== "quarantined") &&
            (r.provenance.origin === "sandbox") === isSandboxOrigin,
        );

        if (existing) {
          const wasUnverified = existing.verificationStatus !== "verified";
          const upgradedVerification =
            verificationStatus === "verified" && existing.verificationStatus === "unverified";
          const incomingOrigin = isSandboxOrigin ? "sandbox" : input.provenance.origin;
          const incomingTrustedOrigin = incomingOrigin === "dag" || incomingOrigin === "human";
          existing.confirmations += 1;
          existing.updatedAt = nowIso;
          if (upgradedVerification) {
            existing.verificationStatus = "verified";
          }
          if (existing.staleness === "potentially_stale" && commitSha) {
            existing.staleness = "fresh";
            existing.staleReason = undefined;
          }
          const resolvedEvidencePackId = upgradedVerification
            ? incomingTrustedOrigin
              ? evidencePackId
              : undefined
            : wasUnverified
              ? (existing.provenance.evidencePackId ?? evidencePackId)
              : (existing.provenance.evidencePackId ??
                (incomingTrustedOrigin ? evidencePackId : undefined));
          const willOverwriteOrExpandDetails = upgradedVerification
            ? true
            : Boolean(details && (!existing.details || details.length > existing.details.length));
          existing.provenance = mergeHiveProvenance(
            existing.provenance,
            {
              ...input.provenance,
              origin: incomingOrigin,
              commitSha: commitSha ?? existing.provenance.commitSha,
            },
            isNarrativeHiveKind(input.kind),
            wasUnverified || willOverwriteOrExpandDetails,
            resolvedEvidencePackId,
          );
          const mergedTags = new Set([...existing.tags, ...tags]);
          existing.tags = [...mergedTags].sort().slice(0, MAX_TAGS);
          if (linkedRecordIds.length > 0) {
            existing.linkedRecordIds = [
              ...new Set([...(existing.linkedRecordIds ?? []), ...linkedRecordIds]),
            ]
              .filter((id) => id !== existing.id)
              .slice(0, 16);
          }
          if (embedding && !existing.embedding) {
            existing.embedding = embedding;
          }
          if (upgradedVerification) {
            // Never elevate unreviewed `details` planted on a prior unverified record to "verified".
            existing.details = details;
          } else if (details && (!existing.details || details.length > existing.details.length)) {
            existing.details = details;
          }
          const newlySuperseded = applySupersessions(existing.id);
          if (newlySuperseded.length > 0) {
            const combined = [...new Set([...(existing.supersedesIds ?? []), ...newlySuperseded])];
            existing.supersedesIds = combined;
            existing.supersedesId = existing.supersedesId ?? combined[0];
          }
          return { record: { ...existing }, deduplicated: true };
        }

        const ttlMs =
          input.ttlMs !== undefined
            ? Math.max(60_000, Math.min(input.ttlMs, 365 * DAY_MS))
            : scope === "blackboard"
              ? DEFAULT_BLACKBOARD_TTL_MS
              : undefined;

        const newId = `hive_${randomBytes(6).toString("hex")}`;
        const validatedSupersedes = applySupersessions(newId);

        const initialProvenance: HiveProvenance = {
          ...input.provenance,
          origin: isSandboxOrigin ? "sandbox" : input.provenance.origin,
          commitSha,
          evidencePackId,
        };
        if (isUnattributedNonHumanProvenance(initialProvenance)) {
          initialProvenance.unattributedSource = true;
        }

        const record: HiveRecord = {
          schemaVersion: 1,
          id: newId,
          workspaceId: safeWorkspaceId,
          repoId: safeRepoId,
          scope,
          kind: input.kind,
          title,
          summary,
          details,
          relatedFiles,
          tags,
          trustTier,
          ...(requireZdr ? { requireZeroDataRetention: true } : {}),
          verificationStatus,
          status: "active",
          staleness: "fresh",
          contentHash,
          confirmations: 1,
          supersedesId: validatedSupersedes[0],
          ...(validatedSupersedes.length > 0 ? { supersedesIds: validatedSupersedes } : {}),
          ...(linkedRecordIds.length > 0
            ? { linkedRecordIds: linkedRecordIds.filter((id) => id !== newId) }
            : {}),
          ...(embedding ? { embedding } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          expiresAt: ttlMs ? new Date(nowMs + ttlMs).toISOString() : undefined,
          provenance: initialProvenance,
        };

        snapshot.records.push(record);
        return { record: { ...record }, deduplicated: false };
      },
      nowMs,
    );
  }

  /**
   * Promotes an active blackboard (or quarantined) record into verified status and/or
   * durable long-term consolidated memory, recording evidence pack provenance when supplied.
   */
  async promote(options: {
    workspaceId: string;
    recordId: string;
    targetScope?: HiveScope;
    targetKind?: HiveMemoryKind;
    evidencePackId?: string;
    verifierId?: string;
    maxTrustTier?: TrustTier;
    nowMs?: number;
  }): Promise<HiveRecord> {
    const safeWorkspaceId = assertSafeWorkspaceId(options.workspaceId);
    const safeRecordId = assertSafeRecordId(options.recordId);
    const maxTrustTier: TrustTier = options.maxTrustTier ?? "private";
    if (!Object.hasOwn(TRUST_TIER_RANK, maxTrustTier)) {
      throw new HiveValidationError(`Invalid maxTrustTier '${String(maxTrustTier)}'.`);
    }
    if (options.targetKind !== undefined && options.targetScope === "blackboard") {
      throw new HiveValidationError(
        "Cannot specify a memory 'targetKind' when 'targetScope' is 'blackboard'.",
      );
    }
    if (options.targetKind !== undefined && !HIVE_MEMORY_KINDS.has(options.targetKind)) {
      throw new HiveValidationError(`Invalid target memory kind '${String(options.targetKind)}'.`);
    }
    const effectiveTargetScope: HiveScope | undefined =
      options.targetScope ?? (options.targetKind !== undefined ? "memory" : undefined);
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    return this.withWorkspaceWrite(
      safeWorkspaceId,
      (snapshot) => {
        const record = snapshot.records.find((r) => r.id === safeRecordId);
        if (!record || !isTrustTierAllowed(record.trustTier, maxTrustTier)) {
          throw new HiveNotFoundError(
            `Hive record '${safeRecordId}' not found in workspace '${safeWorkspaceId}'.`,
          );
        }
        if (record.status !== "active") {
          throw new HiveValidationError(
            `Cannot promote hive record '${safeRecordId}' with status '${record.status}'.`,
          );
        }
        if (isRecordExpired(record, nowMs)) {
          record.status = "expired";
          record.staleness = "expired";
          record.updatedAt = nowIso;
          throw new HiveValidationError(`Cannot promote expired hive record '${safeRecordId}'.`);
        }

        const wasNarrative =
          record.kind === "decision" ||
          record.kind === "handoff_note" ||
          record.kind === "open_question";

        const wasUnverifiedBeforePromote = record.verificationStatus !== "verified";
        const explicitVerifierPackId = options.evidencePackId
          ? assertSafeRecordId(options.evidencePackId.trim())
          : undefined;
        const recordHasTrustedOrigin =
          record.provenance.origin === "dag" || record.provenance.origin === "human";
        const trustedPromotedPackId =
          explicitVerifierPackId ??
          (!wasUnverifiedBeforePromote || recordHasTrustedOrigin
            ? record.provenance.evidencePackId
            : undefined);

        record.verificationStatus = "verified";
        record.staleness = "fresh";
        record.staleReason = undefined;
        record.updatedAt = nowIso;
        if (effectiveTargetScope === "memory") {
          record.scope = "memory";
          record.expiresAt = undefined;
          if (options.targetKind !== undefined) {
            record.kind = options.targetKind;
          } else if (!HIVE_MEMORY_KINDS.has(record.kind as HiveMemoryKind)) {
            record.kind = "verified_pattern";
          }
          if (wasNarrative) {
            record.provenance = {
              ...record.provenance,
              containsNarrativeRationale: true,
            };
          }
        }
        record.provenance = {
          ...record.provenance,
          evidencePackId: trustedPromotedPackId,
        };
        if (options.verifierId) {
          record.provenance = {
            ...record.provenance,
            agentId: options.verifierId.trim().slice(0, 80),
          };
        }
        record.contentHash = computeHiveContentHash({
          kind: record.kind,
          title: record.title,
          summary: record.summary,
          relatedFiles: record.relatedFiles,
        });

        const duplicate = snapshot.records.find(
          (r) =>
            r.id !== record.id &&
            r.scope === record.scope &&
            r.trustTier === record.trustTier &&
            Boolean(r.requireZeroDataRetention) === Boolean(record.requireZeroDataRetention) &&
            r.status === "active" &&
            !isRecordExpired(r, nowMs) &&
            r.verificationStatus !== "quarantined" &&
            r.contentHash === record.contentHash,
        );
        if (duplicate) {
          const upgradedDuplicate = duplicate.verificationStatus !== "verified";
          duplicate.confirmations += record.confirmations;
          duplicate.verificationStatus = "verified";
          duplicate.staleness = "fresh";
          duplicate.staleReason = undefined;
          duplicate.updatedAt = nowIso;
          if (upgradedDuplicate) {
            // Replace any unreviewed `details` on an unverified duplicate with the promoted record's details.
            duplicate.details = record.details;
          }
          duplicate.tags = [...new Set([...duplicate.tags, ...record.tags])]
            .sort()
            .slice(0, MAX_TAGS);
          const mergedDupPackId = upgradedDuplicate
            ? trustedPromotedPackId
            : (duplicate.provenance.evidencePackId ??
              explicitVerifierPackId ??
              (recordHasTrustedOrigin ? trustedPromotedPackId : undefined));
          duplicate.provenance = mergeHiveProvenance(
            duplicate.provenance,
            record.provenance,
            Boolean(record.provenance.containsNarrativeRationale) || wasNarrative,
            upgradedDuplicate,
            mergedDupPackId,
          );
          record.status = "superseded";
          record.supersededById = duplicate.id;
          return { ...duplicate };
        }

        return { ...record };
      },
      nowMs,
    );
  }

  /**
   * Marks an open_question, quarantined write, or blackboard item resolved, superseded, or rejected.
   */
  async resolve(options: {
    workspaceId: string;
    recordId: string;
    status?: "resolved" | "superseded" | "rejected";
    maxTrustTier?: TrustTier;
    nowMs?: number;
  }): Promise<HiveRecord> {
    const safeWorkspaceId = assertSafeWorkspaceId(options.workspaceId);
    const safeRecordId = assertSafeRecordId(options.recordId);
    const maxTrustTier: TrustTier = options.maxTrustTier ?? "private";
    if (!Object.hasOwn(TRUST_TIER_RANK, maxTrustTier)) {
      throw new HiveValidationError(`Invalid maxTrustTier '${String(maxTrustTier)}'.`);
    }
    const nextStatus = options.status ?? "resolved";
    if (nextStatus !== "resolved" && nextStatus !== "superseded" && nextStatus !== "rejected") {
      throw new HiveValidationError(`Invalid resolve status '${String(nextStatus)}'.`);
    }
    const nowMs = options.nowMs ?? Date.now();
    return this.withWorkspaceWrite(
      safeWorkspaceId,
      (snapshot) => {
        const record = snapshot.records.find((r) => r.id === safeRecordId);
        if (!record || !isTrustTierAllowed(record.trustTier, maxTrustTier)) {
          throw new HiveNotFoundError(
            `Hive record '${safeRecordId}' not found in workspace '${safeWorkspaceId}'.`,
          );
        }
        if (isRecordExpired(record, nowMs)) {
          throw new HiveValidationError(`Cannot resolve expired hive record '${safeRecordId}'.`);
        }
        if (record.status !== "active") {
          throw new HiveValidationError(
            `Cannot resolve hive record '${safeRecordId}' with status '${record.status}'.`,
          );
        }
        record.status = nextStatus;
        record.updatedAt = new Date(nowMs).toISOString();
        return { ...record };
      },
      nowMs,
    );
  }

  /**
   * Rejects an active quarantined or unverified blackboard write so it can never be promoted or queried.
   */
  async reject(options: {
    workspaceId: string;
    recordId: string;
    reason?: string;
    verifierId?: string;
    maxTrustTier?: TrustTier;
    nowMs?: number;
  }): Promise<HiveRecord> {
    const safeWorkspaceId = assertSafeWorkspaceId(options.workspaceId);
    const safeRecordId = assertSafeRecordId(options.recordId);
    const maxTrustTier: TrustTier = options.maxTrustTier ?? "private";
    if (!Object.hasOwn(TRUST_TIER_RANK, maxTrustTier)) {
      throw new HiveValidationError(`Invalid maxTrustTier '${String(maxTrustTier)}'.`);
    }
    const nowMs = options.nowMs ?? Date.now();
    const cleanReason =
      typeof options.reason === "string" && options.reason.trim().length > 0
        ? redactPotentialSecrets(options.reason).trim().slice(0, 300)
        : undefined;
    return this.withWorkspaceWrite(
      safeWorkspaceId,
      (snapshot) => {
        const record = snapshot.records.find((r) => r.id === safeRecordId);
        if (!record || !isTrustTierAllowed(record.trustTier, maxTrustTier)) {
          throw new HiveNotFoundError(
            `Hive record '${safeRecordId}' not found in workspace '${safeWorkspaceId}'.`,
          );
        }
        if (isRecordExpired(record, nowMs)) {
          throw new HiveValidationError(`Cannot reject expired hive record '${safeRecordId}'.`);
        }
        if (record.status !== "active") {
          throw new HiveValidationError(
            `Cannot reject hive record '${safeRecordId}' with status '${record.status}'.`,
          );
        }
        if (record.scope !== "blackboard" || record.verificationStatus === "verified") {
          throw new HiveValidationError(
            `Cannot reject verified or consolidated memory record '${safeRecordId}' via blackboard reject.`,
          );
        }
        record.status = "rejected";
        if (cleanReason) {
          record.staleReason = cleanReason;
        }
        if (options.verifierId) {
          record.provenance = {
            ...record.provenance,
            agentId: options.verifierId.trim().slice(0, 80),
          };
        }
        record.updatedAt = new Date(nowMs).toISOString();
        return { ...record };
      },
      nowMs,
    );
  }

  /**
   * Checks referenced repo files against live `git diff` + `git status` (read-only, safe argv)
   * and flags entries whose cited files changed since `provenance.commitSha` as `potentially_stale`.
   */
  async reconcileGitStaleness(
    workspaceId: string,
    repoDir: string,
    nowMs = Date.now(),
  ): Promise<{ headSha?: string; markedStale: number; checkedRecords: number }> {
    const safeWorkspaceId = assertSafeWorkspaceId(workspaceId);
    const resolvedRepo = path.resolve(repoDir);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolvedRepo);
    } catch {
      throw new Error(`Git staleness check requires an existing directory: ${resolvedRepo}`);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Git staleness check requires a non-symlink directory: ${resolvedRepo}`);
    }

    let headSha: string | undefined;
    try {
      const rawHead = execFileSync("git", ["-C", resolvedRepo, "rev-parse", "--verify", "HEAD"], {
        encoding: "utf8",
        timeout: 3_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (SAFE_COMMIT_SHA_REGEX.test(rawHead)) {
        headSha = rawHead.toLowerCase();
      }
    } catch {
      return { markedStale: 0, checkedRecords: 0 };
    }

    const dirtyFiles = new Set<string>();
    try {
      const porcelain = execFileSync(
        "git",
        ["--no-optional-locks", "-C", resolvedRepo, "status", "--porcelain=v1", "-z", "-uall"],
        {
          encoding: "utf8",
          timeout: 3_000,
          maxBuffer: 2 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const entries = porcelain.split("\0");
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i] ?? "";
        if (entry.length < 4) continue;
        const xy = entry.slice(0, 2);
        const pathPart = entry.slice(3);
        const clean = sanitizeRelativeRepoPath(pathPart);
        if (clean) dirtyFiles.add(stripFileLineAnchor(clean));
        if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
          const origPath = entries[i + 1];
          if (origPath) {
            const cleanOrig = sanitizeRelativeRepoPath(origPath);
            if (cleanOrig) dirtyFiles.add(stripFileLineAnchor(cleanOrig));
            i += 1;
          }
        }
      }
    } catch {
      // Ignore status errors gracefully.
    }

    const snapshotPre = this.loadWorkspace(safeWorkspaceId);
    const uniqueShas = new Set<string>();
    for (const r of snapshotPre.records) {
      if (
        r.status === "active" &&
        r.relatedFiles.length > 0 &&
        r.provenance.commitSha &&
        SAFE_COMMIT_SHA_REGEX.test(r.provenance.commitSha) &&
        r.provenance.commitSha.toLowerCase() !== headSha
      ) {
        uniqueShas.add(r.provenance.commitSha.toLowerCase());
        if (uniqueShas.size >= 25) break;
      }
    }

    const diffByCommit = new Map<string, Set<string>>();
    for (const sha of uniqueShas) {
      try {
        const diffOut = execFileSync(
          "git",
          ["-C", resolvedRepo, "diff", "--name-only", "-z", `${sha}..HEAD`],
          {
            encoding: "utf8",
            timeout: 3_000,
            maxBuffer: 2 * 1024 * 1024,
            stdio: ["ignore", "pipe", "ignore"],
          },
        );
        const changed = new Set<string>();
        for (const item of diffOut.split("\0")) {
          const clean = sanitizeRelativeRepoPath(item);
          if (clean) changed.add(stripFileLineAnchor(clean));
        }
        diffByCommit.set(sha, changed);
      } catch {
        // Commit may be unreachable/shallow; leave unchecked.
      }
    }

    return this.withWorkspaceWrite(
      safeWorkspaceId,
      (snapshot) => {
        let markedStale = 0;
        let checkedRecords = 0;
        const nowIso = new Date(nowMs).toISOString();

        for (const r of snapshot.records) {
          if (r.status !== "active" || r.relatedFiles.length === 0) continue;
          checkedRecords += 1;
          const commitFiles = r.provenance.commitSha
            ? diffByCommit.get(r.provenance.commitSha.toLowerCase())
            : undefined;
          const touched: string[] = [];
          for (const rel of r.relatedFiles) {
            const baseRel = stripFileLineAnchor(rel);
            if (dirtyFiles.has(baseRel) || commitFiles?.has(baseRel)) {
              touched.push(rel);
            }
          }
          if (touched.length > 0) {
            if (r.staleness !== "potentially_stale") {
              markedStale += 1;
            }
            r.staleness = "potentially_stale";
            const shaLabel = r.provenance.commitSha
              ? ` since ${r.provenance.commitSha.slice(0, 7)}`
              : "";
            const preview = touched.slice(0, 5).join(", ");
            const suffix = touched.length > 5 ? ` (+${touched.length - 5} more)` : "";
            r.staleReason = `Referenced file(s) modified${shaLabel}: ${preview}${suffix}`;
            r.updatedAt = nowIso;
          }
        }

        return { headSha, markedStale, checkedRecords };
      },
      nowMs,
    );
  }

  /**
   * Hybrid Reciprocal Rank Fusion (RRF) search combining code-aware BM25,
   * zero-dependency character n-gram similarity, optional dense embeddings,
   * focus-file overlap, 1-hop knowledge graph expansion, and MMR diversity
   * while strictly enforcing trust-tier, ZDR, quarantine, and adversarial filters.
   */
  query(options: HiveQueryOptions): HiveSearchHit[] {
    const safeWorkspaceId = assertSafeWorkspaceId(options.workspaceId);
    const nowMs = options.nowMs ?? Date.now();
    const maxTrustTier: TrustTier = options.maxTrustTier ?? "private";
    const allowZeroDataRetention = options.allowZeroDataRetention ?? maxTrustTier === "regulated";
    const scope = options.scope ?? "all";
    const includeStale = options.includeStale !== false;
    const includeQuarantined = options.includeQuarantined === true;
    const includeInactive = options.includeInactive === true;
    const limit = Math.max(1, Math.min(options.limit ?? 15, 100));
    const kindSet = options.kinds && options.kinds.length > 0 ? new Set(options.kinds) : null;
    const focusFiles = sanitizeRelatedFiles(options.focusFiles);

    const cached = this.loadCachedWorkspaceForRead(safeWorkspaceId);
    const eligible: HiveRecord[] = [];
    const features: PrecomputedHiveFeatures[] = [];

    for (const r of cached.snapshot.records) {
      const expired = isRecordExpired(r, nowMs);
      if (!includeInactive && (r.status !== "active" || expired)) continue;
      if (scope !== "all" && r.scope !== scope) continue;
      if (kindSet && !kindSet.has(r.kind)) continue;
      if (!isTrustTierAllowed(r.trustTier, maxTrustTier)) continue;
      if (
        (r.requireZeroDataRetention === true || r.trustTier === "regulated") &&
        !allowZeroDataRetention
      ) {
        continue;
      }
      if (!includeQuarantined && r.verificationStatus === "quarantined") continue;
      if (!includeStale && r.staleness === "potentially_stale") continue;
      if (options.runId && r.provenance.runId !== options.runId) continue;
      if (options.filter && !options.filter(r)) continue;

      if (options.transformRecord) {
        // Always compute fresh features on transformed records (e.g., sandbox account scrubber)
        // so pre-scrubbed tokens/ngrams never leak into ranking or IDF.
        const projected = options.transformRecord(cloneHiveRecord(r));
        eligible.push(projected);
        features.push(precomputeHiveFeatures(projected, tokenizeForHive, stripFileLineAnchor));
      } else {
        eligible.push(cloneHiveRecord(r));
        features.push(
          cached.featuresById.get(r.id) ??
            precomputeHiveFeatures(r, tokenizeForHive, stripFileLineAnchor),
        );
      }
    }

    if (eligible.length === 0) return [];

    const queryText = (options.query ?? "").slice(0, MAX_QUERY_CHARS);
    const queryTerms = [...new Set(tokenizeForHive(queryText))].slice(0, MAX_QUERY_TERMS);

    return rankHiveRecordsHybrid(eligible, features, {
      queryText,
      queryTerms,
      queryEmbedding: options.queryEmbedding,
      focusFiles,
      limit,
      nowMs,
      diverse: options.diverse !== false,
      mmrLambda: options.mmrLambda ?? 0.72,
      enableGraphExpansion: options.enableGraphExpansion !== false,
      stripLineAnchor: stripFileLineAnchor,
    });
  }

  summarize(
    workspaceId: string,
    nowMsOrOptions: number | HiveSummarizeOptions = Date.now(),
  ): HiveWorkspaceSummary {
    const safeWorkspaceId = assertSafeWorkspaceId(workspaceId);
    const opts: HiveSummarizeOptions =
      typeof nowMsOrOptions === "number" ? { nowMs: nowMsOrOptions } : nowMsOrOptions;
    const nowMs = opts.nowMs ?? Date.now();
    const maxTrustTier: TrustTier = opts.maxTrustTier ?? "private";
    const allowZeroDataRetention = opts.allowZeroDataRetention ?? maxTrustTier === "regulated";
    const snapshot = this.loadCachedWorkspaceForRead(safeWorkspaceId).snapshot;
    const visibleRecords = snapshot.records.filter(
      (r) =>
        isTrustTierAllowed(r.trustTier, maxTrustTier) &&
        (allowZeroDataRetention || (!r.requireZeroDataRetention && r.trustTier !== "regulated")),
    );
    const byKind = new Map<string, number>();

    let activeBlackboardCount = 0;
    let activeMemoryCount = 0;
    let verifiedCount = 0;
    let quarantinedCount = 0;
    let potentiallyStaleCount = 0;
    let supersededCount = 0;
    let rejectedCount = 0;
    let expiredCount = 0;

    for (const r of visibleRecords) {
      byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + 1);
      if (r.status === "superseded") {
        supersededCount += 1;
        continue;
      }
      if (r.status === "rejected") {
        rejectedCount += 1;
        continue;
      }
      if (isRecordExpired(r, nowMs)) {
        expiredCount += 1;
        continue;
      }
      if (r.status !== "active") continue;
      if (r.scope === "blackboard") activeBlackboardCount += 1;
      else activeMemoryCount += 1;
      if (r.verificationStatus === "verified") verifiedCount += 1;
      if (r.verificationStatus === "quarantined") quarantinedCount += 1;
      if (r.staleness === "potentially_stale") potentiallyStaleCount += 1;
    }

    const byKindObj: Record<string, number> = Object.create(null);
    for (const [k, v] of [...byKind.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      byKindObj[k] = v;
    }

    const contradictions = detectHiveContradictions(
      visibleRecords,
      tokenizeForHive,
      stripFileLineAnchor,
      nowMs,
    );

    return {
      workspaceId: safeWorkspaceId,
      updatedAt: visibleRecords.length > 0 ? snapshot.updatedAt : null,
      lastConsolidatedAt: snapshot.lastConsolidatedAt,
      totalRecords: visibleRecords.length,
      activeBlackboardCount,
      activeMemoryCount,
      verifiedCount,
      quarantinedCount,
      potentiallyStaleCount,
      supersededCount,
      rejectedCount,
      expiredCount,
      potentialContradictionCount: contradictions.length,
      ...(contradictions.length > 0 ? { contradictions } : {}),
      byKind: { ...byKindObj },
    };
  }
}
