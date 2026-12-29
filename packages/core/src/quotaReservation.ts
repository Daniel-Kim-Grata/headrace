import { randomUUID } from "node:crypto";
import { getQuotaWindowDurationMs, normalizePoolId, quotaWindowKey } from "./quotaWindow.js";
import type { AccountRecord, QuotaTrajectoryKey, QuotaWindowKind, TaskWeight } from "./types.js";

const DEFAULT_RESERVATION_TTL_MS = 120_000;
const MAX_RESERVATION_TTL_MS = 3_600_000;
const MAX_ACTIVE_PER_ACCOUNT = 256;

const VALID_WINDOW_KINDS: ReadonlySet<QuotaWindowKind> = new Set([
  "burst_5h",
  "daily",
  "weekly",
  "monthly",
  "credits",
]);

/**
 * Default fractional window capacity reserved per in-flight request before
 * upstream completion returns fresh quota headers/telemetry. Prevents parallel
 * sub-agents from thundering-herding a nearly exhausted burst window.
 */
export const TASK_WEIGHT_RESERVATION_FRACTIONS: Record<
  TaskWeight,
  Readonly<Partial<Record<QuotaWindowKind, number>>>
> = {
  light: {
    burst_5h: 0.03,
    daily: 0.01,
    weekly: 0.003,
    monthly: 0.001,
    credits: 0.003,
  },
  medium: {
    burst_5h: 0.08,
    daily: 0.025,
    weekly: 0.008,
    monthly: 0.003,
    credits: 0.008,
  },
  heavy: {
    burst_5h: 0.18,
    daily: 0.06,
    weekly: 0.018,
    monthly: 0.006,
    credits: 0.018,
  },
};

export interface QuotaReservationHandle {
  readonly id: string;
  readonly accountId: string;
  readonly poolId?: string;
  readonly fractions: Readonly<Partial<Record<QuotaWindowKind, number>>>;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface AccountReservationSummary {
  activeCount: number;
  reservedByWindow: Partial<Record<QuotaWindowKind, number>>;
  reservedByPoolWindow?: Partial<Record<QuotaTrajectoryKey, number>>;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function sanitizeFractions(
  input: Partial<Record<QuotaWindowKind, number>>,
): Partial<Record<QuotaWindowKind, number>> {
  const clean: Partial<Record<QuotaWindowKind, number>> = {};
  for (const kind of VALID_WINDOW_KINDS) {
    const raw = input[kind];
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      const rounded = round4(Math.min(1, raw));
      if (rounded > 0) {
        clean[kind] = rounded;
      }
    }
  }
  return clean;
}

/**
 * In-flight pre-dispatch quota reservation book.
 *
 * When multiple agents or gateway requests route concurrently against the same
 * pool, each selected account immediately reserves estimated fractional window
 * capacity until the upstream response finishes (or TTL expires). Subsequent
 * concurrent `routeTask()` evaluations deduct active reservations from effective
 * remaining headroom so parallel bursts spread smoothly across healthy accounts
 * instead of colliding on a near-empty 5-hour burst window.
 */
export class QuotaReservationBook {
  private readonly byAccount = new Map<string, Map<string, QuotaReservationHandle>>();
  private readonly accountByReservationId = new Map<string, string>();

  reserve(
    accountId: string,
    fractions: Partial<Record<QuotaWindowKind, number>>,
    ttlMs = DEFAULT_RESERVATION_TTL_MS,
    nowMs = Date.now(),
    poolId?: string,
  ): QuotaReservationHandle {
    this.sweepAccount(accountId, nowMs);
    const boundedTtl =
      typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0
        ? Math.min(MAX_RESERVATION_TTL_MS, Math.max(1, Math.floor(ttlMs)))
        : DEFAULT_RESERVATION_TTL_MS;
    const cleanFractions = sanitizeFractions(fractions);
    const safePoolId = normalizePoolId(poolId);
    const handle: QuotaReservationHandle = {
      id: `qres_${randomUUID().slice(0, 12)}`,
      accountId,
      ...(safePoolId ? { poolId: safePoolId } : {}),
      fractions: cleanFractions,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + boundedTtl,
    };

    if (Object.keys(cleanFractions).length === 0) {
      return handle;
    }

    let bucket = this.byAccount.get(accountId);
    if (!bucket) {
      bucket = new Map();
      this.byAccount.set(accountId, bucket);
    }

    // Bound memory per account by evicting the oldest active entry if full.
    while (bucket.size >= MAX_ACTIVE_PER_ACCOUNT) {
      const oldestKey = bucket.keys().next().value;
      if (oldestKey === undefined) break;
      bucket.delete(oldestKey);
      this.accountByReservationId.delete(oldestKey);
    }

    bucket.set(handle.id, handle);
    this.accountByReservationId.set(handle.id, accountId);
    return handle;
  }

  reserveForTaskWeight(
    accountId: string,
    weight: TaskWeight = "medium",
    ttlMs = DEFAULT_RESERVATION_TTL_MS,
    nowMs = Date.now(),
    poolId?: string,
  ): QuotaReservationHandle {
    const template = Object.hasOwn(TASK_WEIGHT_RESERVATION_FRACTIONS, weight)
      ? TASK_WEIGHT_RESERVATION_FRACTIONS[weight]
      : TASK_WEIGHT_RESERVATION_FRACTIONS.medium;
    return this.reserve(accountId, { ...template }, ttlMs, nowMs, poolId);
  }

  release(reservationId: string): boolean {
    const accountId = this.accountByReservationId.get(reservationId);
    if (!accountId) return false;
    this.accountByReservationId.delete(reservationId);
    const bucket = this.byAccount.get(accountId);
    if (!bucket) return false;
    const removed = bucket.delete(reservationId);
    if (bucket.size === 0) {
      this.byAccount.delete(accountId);
    }
    return removed;
  }

  sweepExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const accountId of [...this.byAccount.keys()]) {
      removed += this.sweepAccount(accountId, nowMs);
    }
    return removed;
  }

  private sweepAccount(accountId: string, nowMs: number): number {
    const bucket = this.byAccount.get(accountId);
    if (!bucket) return 0;
    let removed = 0;
    for (const [id, entry] of bucket.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        bucket.delete(id);
        this.accountByReservationId.delete(id);
        removed += 1;
      }
    }
    if (bucket.size === 0) {
      this.byAccount.delete(accountId);
    }
    return removed;
  }

  /**
   * Returns total active reserved fraction for `(accountId, windowKind, poolId?)` in `[0, 1]`.
   * When `poolId` is supplied, counts reservations targeting that `poolId` plus account-wide
   * (un-scoped) reservations, while isolating other pools. When `poolId` is omitted, counts
   * un-scoped reservations only.
   * When `minCreatedAtMs` is supplied (e.g. a window reset boundary), only
   * reservations created at or after `minCreatedAtMs` are counted.
   */
  getReservedFraction(
    accountId: string,
    windowKind: QuotaWindowKind,
    nowMs = Date.now(),
    minCreatedAtMs?: number,
    poolId?: string,
  ): number {
    this.sweepAccount(accountId, nowMs);
    const bucket = this.byAccount.get(accountId);
    if (!bucket || bucket.size === 0) return 0;
    const targetPool = normalizePoolId(poolId);
    let sum = 0;
    for (const entry of bucket.values()) {
      if (minCreatedAtMs !== undefined && entry.createdAtMs < minCreatedAtMs) {
        continue;
      }
      if (targetPool !== undefined) {
        if (entry.poolId !== undefined && entry.poolId !== targetPool) continue;
      } else if (entry.poolId !== undefined) {
        continue;
      }
      const val = entry.fractions[windowKind];
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        sum += val;
      }
    }
    return round4(clampUnit(sum));
  }

  /**
   * Returns a shallow, non-mutating view of `account` with active reservations
   * deducted from each non-expired quota window's `remainingFraction`.
   */
  applyToAccount(account: AccountRecord, nowMs = Date.now()): AccountRecord {
    this.sweepAccount(account.id, nowMs);
    const bucket = this.byAccount.get(account.id);
    if (!bucket || bucket.size === 0) return account;
    return {
      ...account,
      quota: {
        ...account.quota,
        windows: account.quota.windows.map((w) => {
          const resetMs = Date.parse(w.resetsAt);
          const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
          const reserved = this.getReservedFraction(
            account.id,
            w.kind,
            nowMs,
            rolledOver ? resetMs : undefined,
            w.poolId,
          );
          if (reserved <= 0) return w;
          const base = rolledOver ? 1 : clampUnit(w.remainingFraction);
          const nextResetsAt = rolledOver
            ? new Date(nowMs + getQuotaWindowDurationMs(w)).toISOString()
            : w.resetsAt;
          return {
            ...w,
            resetsAt: nextResetsAt,
            remainingFraction: round4(clampUnit(base - reserved)),
          };
        }),
      },
    };
  }

  snapshot(nowMs = Date.now()): Record<string, AccountReservationSummary> {
    this.sweepExpired(nowMs);
    const out: Record<string, AccountReservationSummary> = Object.create(null) as Record<
      string,
      AccountReservationSummary
    >;
    for (const [accountId, bucket] of this.byAccount.entries()) {
      if (bucket.size === 0) continue;
      const reservedByWindow: Partial<Record<QuotaWindowKind, number>> = Object.create(
        null,
      ) as Partial<Record<QuotaWindowKind, number>>;
      const reservedByPoolWindow: Partial<Record<QuotaTrajectoryKey, number>> = Object.create(
        null,
      ) as Partial<Record<QuotaTrajectoryKey, number>>;
      let hasPoolEntries = false;
      for (const entry of bucket.values()) {
        if (entry.poolId) hasPoolEntries = true;
        for (const kind of VALID_WINDOW_KINDS) {
          const val = entry.fractions[kind];
          if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) continue;
          reservedByWindow[kind] = round4(clampUnit((reservedByWindow[kind] ?? 0) + val));
          const key = quotaWindowKey(kind, entry.poolId);
          reservedByPoolWindow[key] = round4(clampUnit((reservedByPoolWindow[key] ?? 0) + val));
        }
      }
      out[accountId] = {
        activeCount: bucket.size,
        reservedByWindow,
        ...(hasPoolEntries ? { reservedByPoolWindow } : {}),
      };
    }
    return out;
  }

  activeCount(accountId?: string, nowMs = Date.now()): number {
    if (accountId !== undefined) {
      this.sweepAccount(accountId, nowMs);
      return this.byAccount.get(accountId)?.size ?? 0;
    }
    this.sweepExpired(nowMs);
    return this.accountByReservationId.size;
  }

  clear(): void {
    this.byAccount.clear();
    this.accountByReservationId.clear();
  }
}
