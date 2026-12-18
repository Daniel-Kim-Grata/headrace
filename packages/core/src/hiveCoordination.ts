import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  HiveNotFoundError,
  HiveValidationError,
  TRUST_TIER_RANK,
  assertSafeRecordId,
  assertSafeWorkspaceId,
  isTrustTierAllowed,
  redactPotentialSecrets,
  sanitizeRelatedFiles,
  stripFileLineAnchor,
} from "./hiveMemory.js";
import type {
  HiveCoordinationSnapshot,
  HiveDeltaPollOptions,
  HiveDeltaPollResult,
  HiveLeaseClaimInput,
  HiveLeaseClaimResult,
  HiveLeaseConflict,
  HiveLeaseMode,
  HiveScopeLease,
  HiveSignal,
  HiveSignalEmitInput,
  HiveSignalKind,
  HiveSourceOrigin,
} from "./hiveTypes.js";
import {
  HeadraceStore,
  assertNotSymlink,
  ensurePrivateDir,
  resolveHeadraceHome,
  writeJsonAtomic,
} from "./store.js";
import type { TrustTier } from "./types.js";
import { withVaultLock } from "./vaultLock.js";

const MAX_COORD_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB safety cap
const MAX_ACTIVE_TRUSTED_LEASES = 128;
const MAX_ACTIVE_QUARANTINED_LEASES = 32;
const MAX_QUARANTINED_LEASES_PER_AGENT = 8;
const MAX_TRUSTED_SIGNALS_RING = 256;
const MAX_QUARANTINED_SIGNALS_RING = 64;
const MIN_LEASE_TTL_MS = 30_000;
const DEFAULT_LEASE_TTL_MS = 10 * 60_000; // 10 minutes
const MAX_LEASE_TTL_MS = 2 * 60 * 60_000; // 2 hours
const MIN_SIGNAL_TTL_MS = 60_000;
const DEFAULT_SIGNAL_TTL_MS = 24 * 60 * 60_000; // 24 hours
const MAX_SIGNAL_TTL_MS = 7 * 24 * 60 * 60_000; // 7 days
const MAX_INTENT_CHARS = 240;
const MAX_SIGNAL_SUMMARY_CHARS = 600;
const SAFE_AGENT_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,79}$/;

export const HIVE_SIGNAL_KINDS: ReadonlySet<HiveSignalKind> = new Set([
  "blocker",
  "contract_ready",
  "file_conflict",
  "handoff_ready",
  "verification_result",
  "question",
  "answer",
]);

export const HIVE_LEASE_MODES: ReadonlySet<HiveLeaseMode> = new Set([
  "exclusive_write",
  "shared_read",
]);

const BROADCAST_PRIORITY_KINDS: ReadonlySet<HiveSignalKind> = new Set([
  "blocker",
  "contract_ready",
  "file_conflict",
]);

export function assertSafeAgentId(raw: string, fieldName = "agentId"): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || !SAFE_AGENT_ID_REGEX.test(trimmed)) {
    throw new HiveValidationError(
      `Invalid ${fieldName} '${raw.slice(0, 80)}': must be 1-80 safe identifier chars.`,
    );
  }
  return trimmed;
}

export function hiveWorkspaceCoordLockKey(workspaceId: string): string {
  const safeId = assertSafeWorkspaceId(workspaceId);
  const digest = createHash("sha256").update(safeId, "utf8").digest("hex").slice(0, 16);
  return `hive-co-${safeId.slice(0, 40)}-${digest}`;
}

/**
 * Checks whether two repo-relative scope paths overlap (exact match or parent/child directory prefix).
 */
export function scopePathsOverlap(pathA: string, pathB: string): boolean {
  const a = stripFileLineAnchor(pathA).replace(/\/+$/, "");
  const b = stripFileLineAnchor(pathB).replace(/\/+$/, "");
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function findOverlappingPaths(pathsA: readonly string[], pathsB: readonly string[]): string[] {
  const hits = new Set<string>();
  for (const a of pathsA) {
    for (const b of pathsB) {
      if (scopePathsOverlap(a, b)) {
        hits.add(a.length >= b.length ? a : b);
      }
    }
  }
  return [...hits].sort();
}

function isLeaseExpired(lease: HiveScopeLease, nowMs: number): boolean {
  const exp = Date.parse(lease.expiresAt);
  return !Number.isFinite(exp) || exp <= nowMs;
}

function isSignalExpired(signal: HiveSignal, nowMs: number): boolean {
  const exp = Date.parse(signal.expiresAt);
  return !Number.isFinite(exp) || exp <= nowMs;
}

const VALID_ORIGINS: ReadonlySet<HiveSourceOrigin> = new Set([
  "dag",
  "agent",
  "human",
  "radar",
  "consolidation",
  "sandbox",
]);

function normalizeLoadedLease(l: HiveScopeLease, safeId: string): HiveScopeLease | null {
  const scopePaths = sanitizeRelatedFiles(l.scopePaths);
  if (scopePaths.length === 0) return null;
  const origin: HiveSourceOrigin =
    typeof l.origin === "string" && VALID_ORIGINS.has(l.origin as HiveSourceOrigin)
      ? (l.origin as HiveSourceOrigin)
      : "agent";
  const quarantined = origin === "sandbox" || l.quarantined === true;
  const trustTier: TrustTier =
    typeof l.trustTier === "string" && Object.hasOwn(TRUST_TIER_RANK, l.trustTier)
      ? l.trustTier
      : "private";
  const requireZdr = l.requireZeroDataRetention === true || trustTier === "regulated";
  const mode: HiveLeaseMode = HIVE_LEASE_MODES.has(l.mode) ? l.mode : "exclusive_write";
  return {
    ...l,
    workspaceId: safeId,
    origin,
    quarantined,
    trustTier,
    ...(requireZdr ? { requireZeroDataRetention: true } : { requireZeroDataRetention: undefined }),
    mode,
    scopePaths,
  };
}

function normalizeLoadedSignal(s: HiveSignal, safeId: string): HiveSignal {
  const origin: HiveSourceOrigin =
    typeof s.origin === "string" && VALID_ORIGINS.has(s.origin as HiveSourceOrigin)
      ? (s.origin as HiveSourceOrigin)
      : "agent";
  const quarantined = origin === "sandbox" || s.quarantined === true;
  const trustTier: TrustTier =
    typeof s.trustTier === "string" && Object.hasOwn(TRUST_TIER_RANK, s.trustTier)
      ? s.trustTier
      : "private";
  const requireZdr = s.requireZeroDataRetention === true || trustTier === "regulated";
  return {
    ...s,
    workspaceId: safeId,
    origin,
    quarantined,
    trustTier,
    ...(requireZdr ? { requireZeroDataRetention: true } : { requireZeroDataRetention: undefined }),
    scopeFiles: sanitizeRelatedFiles(s.scopeFiles),
  };
}

export interface HiveLeaseListOptions {
  nowMs?: number;
  maxTrustTier?: TrustTier;
  allowZeroDataRetention?: boolean;
  includeQuarantined?: boolean;
}

function trimPartitionedSignals(signals: HiveSignal[]): HiveSignal[] {
  const trusted = signals.filter((s) => !s.quarantined).slice(-MAX_TRUSTED_SIGNALS_RING);
  const quarantined = signals.filter((s) => s.quarantined).slice(-MAX_QUARANTINED_SIGNALS_RING);
  return [...trusted, ...quarantined].sort((a, b) => a.seq - b.seq);
}

function readBoundedCoordJson(filePath: string, safeId: string): HiveCoordinationSnapshot {
  const fallback: HiveCoordinationSnapshot = {
    schemaVersion: 1,
    workspaceId: safeId,
    updatedAt: new Date(0).toISOString(),
    nextSeq: 1,
    leases: [],
    signals: [],
  };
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
      throw new Error(`Refusing to read non-regular hive coordination file: ${filePath}`);
    }
    if (st.size === 0) return fallback;
    if (st.size > MAX_COORD_FILE_BYTES) {
      throw new Error(`Hive coordination file exceeds ${MAX_COORD_FILE_BYTES} bytes: ${filePath}`);
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const parsed = JSON.parse(buf.subarray(0, offset).toString("utf8")) as HiveCoordinationSnapshot;
    if (!parsed || parsed.schemaVersion !== 1) return fallback;
    const leases = Array.isArray(parsed.leases)
      ? parsed.leases
          .filter((l): l is HiveScopeLease =>
            Boolean(
              l &&
                typeof l === "object" &&
                typeof l.leaseId === "string" &&
                typeof l.agentId === "string" &&
                typeof l.intent === "string" &&
                Array.isArray(l.scopePaths),
            ),
          )
          .map((l) => normalizeLoadedLease(l, safeId))
          .filter((l): l is HiveScopeLease => l !== null)
      : [];
    const signals = Array.isArray(parsed.signals)
      ? parsed.signals
          .filter((s): s is HiveSignal =>
            Boolean(
              s &&
                typeof s === "object" &&
                typeof s.seq === "number" &&
                typeof s.signalId === "string" &&
                typeof s.summary === "string",
            ),
          )
          .map((s) => normalizeLoadedSignal(s, safeId))
      : [];
    const maxSeq = signals.reduce((m, s) => Math.max(m, s.seq), 0);
    const nextSeq =
      typeof parsed.nextSeq === "number" &&
      Number.isInteger(parsed.nextSeq) &&
      parsed.nextSeq > maxSeq
        ? parsed.nextSeq
        : maxSeq + 1;
    return {
      schemaVersion: 1,
      workspaceId: safeId,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : fallback.updatedAt,
      nextSeq,
      leases,
      signals,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Non-disruptive, zero-waste cross-agent coordination store providing:
 * 1. Cooperative TTL-bounded file/scope intent leases (preventing duplicate edits & merge conflicts in 0 LLM tokens),
 * 2. Strictly bounded, typed, idempotent delta signals (preventing chatty ack loops & token burn),
 * 3. Turn-boundary delta polling (`sinceSeq`) enforcing trust-tier, ZDR, and sandbox quarantine boundaries.
 */
export class HiveCoordinationStore {
  readonly homeDir: string;
  readonly coordDir: string;
  readonly locksDir: string;

  constructor(headraceHomeOrStore?: string | HeadraceStore) {
    if (headraceHomeOrStore instanceof HeadraceStore) {
      this.homeDir = headraceHomeOrStore.homeDir;
      this.coordDir = headraceHomeOrStore.hiveCoordDir;
      this.locksDir = headraceHomeOrStore.locksDir;
    } else {
      this.homeDir = resolveHeadraceHome(headraceHomeOrStore);
      this.coordDir = path.join(this.homeDir, "state", "hive-coord");
      this.locksDir = path.join(this.homeDir, "vault", "locks");
    }
  }

  private initDirs(): void {
    ensurePrivateDir(this.homeDir);
    ensurePrivateDir(path.join(this.homeDir, "state"));
    ensurePrivateDir(this.coordDir);
    ensurePrivateDir(path.join(this.homeDir, "vault"));
    ensurePrivateDir(this.locksDir);
  }

  private assertSafeAncestors(): void {
    assertNotSymlink(this.homeDir);
    assertNotSymlink(path.join(this.homeDir, "state"));
    assertNotSymlink(this.coordDir);
  }

  coordPath(workspaceId: string): string {
    const safeId = assertSafeWorkspaceId(workspaceId);
    const target = path.join(this.coordDir, `${safeId}.json`);
    const resolvedRoot = path.resolve(this.coordDir);
    if (!path.resolve(target).startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`Coordination path escaped hive-coord directory: ${safeId}`);
    }
    return target;
  }

  loadSnapshot(workspaceId: string): HiveCoordinationSnapshot {
    const safeId = assertSafeWorkspaceId(workspaceId);
    this.assertSafeAncestors();
    return readBoundedCoordJson(this.coordPath(safeId), safeId);
  }

  private async withCoordWrite<T>(
    workspaceId: string,
    fn: (snapshot: HiveCoordinationSnapshot) => Promise<T> | T,
    nowMs = Date.now(),
  ): Promise<T> {
    const safeId = assertSafeWorkspaceId(workspaceId);
    this.initDirs();
    return withVaultLock(
      this.locksDir,
      hiveWorkspaceCoordLockKey(safeId),
      async () => {
        const snapshot = this.loadSnapshot(safeId);
        // Reap expired leases and signals automatically on every write (never silently evict live leases,
        // and partition trusted vs quarantined signals so untrusted sandboxes can never evict host signals).
        snapshot.leases = snapshot.leases.filter((l) => !isLeaseExpired(l, nowMs));
        snapshot.signals = trimPartitionedSignals(
          snapshot.signals.filter((s) => !isSignalExpired(s, nowMs)),
        );

        const result = await fn(snapshot);
        snapshot.signals = trimPartitionedSignals(snapshot.signals);
        snapshot.updatedAt = new Date(nowMs).toISOString();
        writeJsonAtomic(this.coordPath(safeId), snapshot);
        return result;
      },
      { timeoutMs: 8_000 },
    );
  }

  /**
   * Claims a cooperative TTL-bounded scope lease on repo-relative paths.
   * Rejects overlapping `exclusive_write` conflicts cleanly unless `allowConflict: true`.
   */
  async claimLease(input: HiveLeaseClaimInput, nowMs = Date.now()): Promise<HiveLeaseClaimResult> {
    const safeWorkspaceId = assertSafeWorkspaceId(input.workspaceId);
    const agentId = assertSafeAgentId(input.agentId, "agentId");
    const mode: HiveLeaseMode = input.mode ?? "exclusive_write";
    if (!HIVE_LEASE_MODES.has(mode)) {
      throw new HiveValidationError(`Invalid lease mode '${String(mode)}'.`);
    }
    const scopePaths = sanitizeRelatedFiles(input.scopePaths);
    if (scopePaths.length === 0) {
      throw new HiveValidationError(
        "Scope lease requires at least one valid repo-relative path in 'scopePaths'.",
      );
    }
    // Redact full string BEFORE truncating so long JWTs / URL credentials can never bypass redaction.
    const intent = redactPotentialSecrets(input.intent).trim().slice(0, MAX_INTENT_CHARS);
    if (!intent) {
      throw new HiveValidationError("Scope lease requires a non-empty 'intent'.");
    }
    const expectedDeliverable =
      typeof input.expectedDeliverable === "string" && input.expectedDeliverable.trim()
        ? redactPotentialSecrets(input.expectedDeliverable).trim().slice(0, MAX_INTENT_CHARS)
        : undefined;
    const origin: HiveSourceOrigin = input.origin ?? "agent";
    if (!VALID_ORIGINS.has(origin)) {
      throw new HiveValidationError(`Invalid lease origin '${String(origin)}'.`);
    }
    const quarantined = origin === "sandbox" || input.quarantined === true;
    const trustTier: TrustTier = input.trustTier ?? "private";
    if (!Object.hasOwn(TRUST_TIER_RANK, trustTier)) {
      throw new HiveValidationError(`Invalid trustTier '${String(trustTier)}'.`);
    }
    const requireZdr = input.requireZeroDataRetention === true || trustTier === "regulated";
    const ttlMs =
      input.ttlMs !== undefined && Number.isFinite(input.ttlMs)
        ? Math.max(MIN_LEASE_TTL_MS, Math.min(Math.floor(input.ttlMs), MAX_LEASE_TTL_MS))
        : DEFAULT_LEASE_TTL_MS;
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();

    return this.withCoordWrite(
      safeWorkspaceId,
      (snapshot) => {
        // Asymmetric quarantine partitioning:
        // - Active quarantined sandbox leases NEVER conflict with or leak intent to trusted host
        //   callers OR other sandbox sessions (preventing cross-sandbox DoS, prompt injection, and
        //   echoed-redaction probing while keeping quarantined leases inspectable by operators).
        // - Quarantined sandbox claims still respect trusted host leases strictly within their own
        //   trustTier & ZDR ceiling (never probing higher-tier/ZDR leases).
        const conflicts: HiveLeaseConflict[] = [];
        for (const active of snapshot.leases) {
          if (active.quarantined) continue;
          if (quarantined) {
            if (
              !isTrustTierAllowed(active.trustTier, trustTier) ||
              ((active.requireZeroDataRetention || active.trustTier === "regulated") && !requireZdr)
            ) {
              continue;
            }
          }
          if (
            active.agentId === agentId &&
            active.quarantined === quarantined &&
            active.trustTier === trustTier &&
            Boolean(active.requireZeroDataRetention) === requireZdr
          ) {
            continue;
          }
          if (mode === "shared_read" && active.mode === "shared_read") continue;
          const overlapping = findOverlappingPaths(scopePaths, active.scopePaths);
          if (overlapping.length > 0) {
            const canViewConflictDetails =
              isTrustTierAllowed(active.trustTier, trustTier) &&
              ((!active.requireZeroDataRetention && active.trustTier !== "regulated") ||
                requireZdr);
            // When the active lease is higher trust/ZDR, return ONLY the caller's own requested
            // paths that overlap so child paths from regulated/ZDR leases are never disclosed.
            const safeOverlappingPaths = canViewConflictDetails
              ? overlapping
              : scopePaths
                  .filter((a) => active.scopePaths.some((b) => scopePathsOverlap(a, b)))
                  .sort();
            conflicts.push({
              leaseId: canViewConflictDetails ? active.leaseId : "restricted",
              ownerAgentId: canViewConflictDetails ? active.agentId : "restricted",
              mode: active.mode,
              overlappingPaths: safeOverlappingPaths,
              intent: canViewConflictDetails ? active.intent : "[restricted trust/ZDR lease]",
              expiresAt: active.expiresAt,
            });
          }
        }

        if (conflicts.length > 0 && input.allowConflict !== true) {
          return { granted: false, renewed: false, lease: null, conflicts };
        }

        // Idempotent renewal requires matching (agentId, quarantined, trustTier, requireZdr, scopePaths)
        // so a lower-tier/non-ZDR caller can never downgrade a regulated/ZDR lease or inherit its metadata.
        const scopeKey = scopePaths.join("\0");
        const existing = snapshot.leases.find(
          (l) =>
            l.agentId === agentId &&
            l.quarantined === quarantined &&
            l.trustTier === trustTier &&
            Boolean(l.requireZeroDataRetention) === requireZdr &&
            l.scopePaths.join("\0") === scopeKey,
        );
        if (existing) {
          existing.mode = mode;
          existing.intent = intent;
          existing.expectedDeliverable = expectedDeliverable ?? existing.expectedDeliverable;
          existing.role = input.role ? input.role.trim().slice(0, 64) : existing.role;
          existing.runId = input.runId ? input.runId.trim().slice(0, 80) : existing.runId;
          existing.stageId = input.stageId ? input.stageId.trim().slice(0, 80) : existing.stageId;
          existing.modelFamily = input.modelFamily ?? existing.modelFamily;
          existing.updatedAt = nowIso;
          existing.expiresAt = expiresAt;
          return { granted: true, renewed: true, lease: { ...existing }, conflicts };
        }

        if (quarantined) {
          const agentQuarantinedCount = snapshot.leases.filter(
            (l) => l.quarantined && l.agentId === agentId,
          ).length;
          if (agentQuarantinedCount >= MAX_QUARANTINED_LEASES_PER_AGENT) {
            throw new HiveValidationError(
              `Active quarantined lease limit (${MAX_QUARANTINED_LEASES_PER_AGENT}) reached for agent '${agentId}'; release unused leases before claiming more.`,
            );
          }
        }

        const partitionCount = snapshot.leases.filter((l) => l.quarantined === quarantined).length;
        const partitionCap = quarantined
          ? MAX_ACTIVE_QUARANTINED_LEASES
          : MAX_ACTIVE_TRUSTED_LEASES;
        if (partitionCount >= partitionCap) {
          throw new HiveValidationError(
            `Active ${quarantined ? "quarantined " : ""}lease capacity (${partitionCap}) reached for workspace '${safeWorkspaceId}'; release unused leases before claiming more.`,
          );
        }

        const lease: HiveScopeLease = {
          leaseId: `lease_${randomBytes(6).toString("hex")}`,
          workspaceId: safeWorkspaceId,
          origin,
          quarantined,
          trustTier,
          ...(requireZdr ? { requireZeroDataRetention: true } : {}),
          agentId,
          ...(input.role?.trim() ? { role: input.role.trim().slice(0, 64) } : {}),
          ...(input.runId?.trim() ? { runId: input.runId.trim().slice(0, 80) } : {}),
          ...(input.stageId?.trim() ? { stageId: input.stageId.trim().slice(0, 80) } : {}),
          ...(input.modelFamily ? { modelFamily: input.modelFamily } : {}),
          mode,
          scopePaths,
          intent,
          ...(expectedDeliverable ? { expectedDeliverable } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          expiresAt,
        };
        snapshot.leases.push(lease);
        return { granted: true, renewed: false, lease: { ...lease }, conflicts };
      },
      nowMs,
    );
  }

  /**
   * Renews an active lease owned by `agentId`.
   */
  async renewLease(options: {
    workspaceId: string;
    leaseId: string;
    agentId: string;
    origin?: HiveSourceOrigin;
    ttlMs?: number;
    nowMs?: number;
  }): Promise<HiveScopeLease> {
    const safeWorkspaceId = assertSafeWorkspaceId(options.workspaceId);
    const safeLeaseId = assertSafeRecordId(options.leaseId);
    const agentId = assertSafeAgentId(options.agentId, "agentId");
    const nowMs = options.nowMs ?? Date.now();
    const ttlMs =
      options.ttlMs !== undefined && Number.isFinite(options.ttlMs)
        ? Math.max(MIN_LEASE_TTL_MS, Math.min(Math.floor(options.ttlMs), MAX_LEASE_TTL_MS))
        : DEFAULT_LEASE_TTL_MS;

    return this.withCoordWrite(
      safeWorkspaceId,
      (snapshot) => {
        const lease = snapshot.leases.find((l) => l.leaseId === safeLeaseId);
        if (!lease || (options.origin === "sandbox" && !lease.quarantined)) {
          throw new HiveNotFoundError(`Lease '${safeLeaseId}' not found or expired.`);
        }
        if (lease.agentId !== agentId) {
          throw new HiveValidationError(
            `Lease '${safeLeaseId}' is owned by another agent and cannot be renewed by '${agentId}'.`,
          );
        }
        lease.updatedAt = new Date(nowMs).toISOString();
        lease.expiresAt = new Date(nowMs + ttlMs).toISOString();
        return { ...lease };
      },
      nowMs,
    );
  }

  /**
   * Releases an active lease. Requires either `agentId` (verified against lease owner)
   * or explicit operator `force: true`.
   */
  async releaseLease(options: {
    workspaceId: string;
    leaseId: string;
    agentId?: string;
    origin?: HiveSourceOrigin;
    force?: boolean;
    nowMs?: number;
  }): Promise<{ released: boolean; leaseId: string; releasedLease?: HiveScopeLease }> {
    const safeWorkspaceId = assertSafeWorkspaceId(options.workspaceId);
    const safeLeaseId = assertSafeRecordId(options.leaseId);
    const agentId = options.agentId ? assertSafeAgentId(options.agentId, "agentId") : undefined;
    if (!agentId && options.force !== true) {
      throw new HiveValidationError(
        "Releasing a lease requires either 'agentId' (owner) or explicit 'force: true'.",
      );
    }
    const nowMs = options.nowMs ?? Date.now();

    return this.withCoordWrite(
      safeWorkspaceId,
      (snapshot) => {
        const idx = snapshot.leases.findIndex((l) => l.leaseId === safeLeaseId);
        if (idx < 0) {
          return { released: false, leaseId: safeLeaseId };
        }
        const existing = snapshot.leases[idx];
        if (!existing) {
          return { released: false, leaseId: safeLeaseId };
        }
        if (options.origin === "sandbox" && !existing.quarantined) {
          throw new HiveValidationError(
            `Cannot release lease '${safeLeaseId}': caller is not authorized to release this lease.`,
          );
        }
        if (agentId && !options.force && existing.agentId !== agentId) {
          throw new HiveValidationError(
            `Cannot release lease '${safeLeaseId}': caller '${agentId}' is not the lease owner.`,
          );
        }
        snapshot.leases.splice(idx, 1);
        return {
          released: true,
          leaseId: safeLeaseId,
          releasedLease: { ...existing, scopePaths: [...existing.scopePaths] },
        };
      },
      nowMs,
    );
  }

  listActiveLeases(
    workspaceId: string,
    nowMsOrOptions: number | HiveLeaseListOptions = Date.now(),
  ): HiveScopeLease[] {
    const opts: HiveLeaseListOptions =
      typeof nowMsOrOptions === "number" ? { nowMs: nowMsOrOptions } : nowMsOrOptions;
    const nowMs = opts.nowMs ?? Date.now();
    const maxTrustTier: TrustTier = opts.maxTrustTier ?? "private";
    const allowZdr = opts.allowZeroDataRetention ?? maxTrustTier === "regulated";
    const includeQuarantined = opts.includeQuarantined === true;
    const snapshot = this.loadSnapshot(workspaceId);
    return snapshot.leases
      .filter(
        (l) =>
          !isLeaseExpired(l, nowMs) &&
          (!l.quarantined || includeQuarantined) &&
          isTrustTierAllowed(l.trustTier, maxTrustTier) &&
          (allowZdr || (!l.requireZeroDataRetention && l.trustTier !== "regulated")),
      )
      .map((l) => ({ ...l, scopePaths: [...l.scopePaths] }));
  }

  /**
   * Emits a compact, strictly typed, idempotent cross-agent coordination signal.
   * Signals originating from `"sandbox"` are unconditionally quarantined.
   */
  async emitSignal(
    input: HiveSignalEmitInput,
    nowMs = Date.now(),
  ): Promise<{ signal: HiveSignal; deduplicated: boolean }> {
    const safeWorkspaceId = assertSafeWorkspaceId(input.workspaceId);
    if (!HIVE_SIGNAL_KINDS.has(input.kind)) {
      throw new HiveValidationError(`Invalid hive signal kind '${String(input.kind)}'.`);
    }
    const fromAgentId = assertSafeAgentId(input.fromAgentId, "fromAgentId");
    const toAgentId = input.toAgentId ? assertSafeAgentId(input.toAgentId, "toAgentId") : undefined;
    // Redact full string BEFORE truncating so long JWTs / multi-KB PEM blocks never leak trailing secrets.
    const summary = redactPotentialSecrets(input.summary).trim().slice(0, MAX_SIGNAL_SUMMARY_CHARS);
    if (!summary) {
      throw new HiveValidationError("Hive signal requires a non-empty 'summary'.");
    }
    const trustTier: TrustTier = input.trustTier ?? "private";
    if (!Object.hasOwn(TRUST_TIER_RANK, trustTier)) {
      throw new HiveValidationError(`Invalid trustTier '${String(trustTier)}'.`);
    }
    const requireZdr = input.requireZeroDataRetention === true || trustTier === "regulated";
    const origin: HiveSourceOrigin = input.origin ?? "agent";
    if (!VALID_ORIGINS.has(origin)) {
      throw new HiveValidationError(`Invalid signal origin '${String(origin)}'.`);
    }
    const quarantined = origin === "sandbox";
    const scopeFiles = sanitizeRelatedFiles(input.scopeFiles);
    const refRecordId = input.refRecordId ? assertSafeRecordId(input.refRecordId) : undefined;
    const refLeaseId = input.refLeaseId ? assertSafeRecordId(input.refLeaseId) : undefined;
    const idempotencyKey =
      typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
        ? input.idempotencyKey.trim().slice(0, 96)
        : undefined;
    const ttlMs =
      input.ttlMs !== undefined && Number.isFinite(input.ttlMs)
        ? Math.max(MIN_SIGNAL_TTL_MS, Math.min(Math.floor(input.ttlMs), MAX_SIGNAL_TTL_MS))
        : DEFAULT_SIGNAL_TTL_MS;
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();

    return this.withCoordWrite(
      safeWorkspaceId,
      (snapshot) => {
        if (idempotencyKey) {
          const existing = snapshot.signals.find(
            (s) =>
              s.idempotencyKey === idempotencyKey &&
              s.fromAgentId === fromAgentId &&
              s.kind === input.kind &&
              s.quarantined === quarantined &&
              s.trustTier === trustTier &&
              Boolean(s.requireZeroDataRetention) === requireZdr,
          );
          if (existing) {
            return { signal: { ...existing }, deduplicated: true };
          }
        }

        const seq = snapshot.nextSeq;
        snapshot.nextSeq += 1;

        const signal: HiveSignal = {
          seq,
          signalId: `sig_${randomBytes(6).toString("hex")}`,
          workspaceId: safeWorkspaceId,
          kind: input.kind,
          origin,
          quarantined,
          fromAgentId,
          ...(input.fromRole?.trim() ? { fromRole: input.fromRole.trim().slice(0, 64) } : {}),
          ...(input.fromModelFamily ? { fromModelFamily: input.fromModelFamily } : {}),
          ...(input.runId?.trim() ? { runId: input.runId.trim().slice(0, 80) } : {}),
          ...(input.stageId?.trim() ? { stageId: input.stageId.trim().slice(0, 80) } : {}),
          ...(toAgentId ? { toAgentId } : {}),
          ...(input.toRole?.trim() ? { toRole: input.toRole.trim().slice(0, 64) } : {}),
          scopeFiles,
          summary,
          ...(refRecordId ? { refRecordId } : {}),
          ...(refLeaseId ? { refLeaseId } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          trustTier,
          ...(requireZdr ? { requireZeroDataRetention: true } : {}),
          createdAt: nowIso,
          expiresAt,
        };

        snapshot.signals.push(signal);
        return { signal: { ...signal }, deduplicated: false };
      },
      nowMs,
    );
  }

  /**
   * Turn-boundary delta pull: returns ONLY unseen signals (`seq > sinceSeq`) relevant
   * to the caller's agentId, role, or focusFiles (plus untargeted high-priority blockers/contracts),
   * alongside currently active peer leases. Consumes zero tokens when no new delta exists.
   */
  pollDelta(options: HiveDeltaPollOptions): HiveDeltaPollResult {
    const safeWorkspaceId = assertSafeWorkspaceId(options.workspaceId);
    const nowMs = options.nowMs ?? Date.now();
    const sinceSeq =
      typeof options.sinceSeq === "number" &&
      Number.isFinite(options.sinceSeq) &&
      options.sinceSeq >= 0
        ? Math.floor(options.sinceSeq)
        : 0;
    const maxTrustTier: TrustTier = options.maxTrustTier ?? "private";
    const allowZdr = options.allowZeroDataRetention === true;
    const includeQuarantined = options.includeQuarantined === true;
    const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
    const focusFiles = sanitizeRelatedFiles(options.focusFiles);
    const agentId = options.agentId?.trim() || undefined;
    const role = options.role?.trim() || undefined;
    const hasScopedTarget = Boolean(agentId || role || focusFiles.length > 0);

    const snapshot = this.loadSnapshot(safeWorkspaceId);
    const latestSeq = Math.max(0, snapshot.nextSeq - 1);

    const matchedSignals: HiveSignal[] = [];
    for (const sig of snapshot.signals) {
      if (sig.seq <= sinceSeq) continue;
      if (isSignalExpired(sig, nowMs)) continue;
      if (sig.quarantined && !includeQuarantined) continue;
      if (!isTrustTierAllowed(sig.trustTier, maxTrustTier)) continue;
      if ((sig.requireZeroDataRetention || sig.trustTier === "regulated") && !allowZdr) continue;
      if (agentId && sig.fromAgentId === agentId) continue;

      const isDirected = Boolean(sig.toAgentId || sig.toRole);
      let relevant = false;
      if (agentId && sig.toAgentId === agentId) {
        relevant = true;
      } else if (role && sig.toRole === role) {
        relevant = true;
      } else if (!isDirected) {
        if (
          focusFiles.length > 0 &&
          sig.scopeFiles.length > 0 &&
          findOverlappingPaths(focusFiles, sig.scopeFiles).length > 0
        ) {
          relevant = true;
        } else {
          relevant = !hasScopedTarget || BROADCAST_PRIORITY_KINDS.has(sig.kind);
        }
      }

      if (!relevant) continue;
      const projected = options.transformSignal
        ? options.transformSignal({ ...sig, scopeFiles: [...sig.scopeFiles] })
        : { ...sig, scopeFiles: [...sig.scopeFiles] };
      matchedSignals.push(projected);
      if (matchedSignals.length >= limit) break;
    }

    const activePeerLeases = snapshot.leases
      .filter(
        (l) =>
          !isLeaseExpired(l, nowMs) &&
          (!l.quarantined || includeQuarantined) &&
          isTrustTierAllowed(l.trustTier, maxTrustTier) &&
          (allowZdr || (!l.requireZeroDataRetention && l.trustTier !== "regulated")) &&
          (!agentId || l.agentId !== agentId),
      )
      .map((l) =>
        options.transformLease
          ? options.transformLease({ ...l, scopePaths: [...l.scopePaths] })
          : { ...l, scopePaths: [...l.scopePaths] },
      );

    const cursor =
      matchedSignals.length > 0
        ? (matchedSignals[matchedSignals.length - 1]?.seq ?? latestSeq)
        : Math.max(sinceSeq, latestSeq);

    return {
      workspaceId: safeWorkspaceId,
      cursor,
      latestSeq,
      signals: matchedSignals,
      activePeerLeases,
    };
  }
}
