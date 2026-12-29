import {
  getQuotaWindowDurationMs,
  normalizePoolId,
  parseQuotaWindowKey,
  quotaWindowKey,
} from "./quotaWindow.js";
import type {
  AccountRecord,
  AccountTrajectoryForecast,
  QuotaSnapshot,
  QuotaTrajectoryKey,
  QuotaTrajectorySample,
  QuotaWindow,
  QuotaWindowKind,
  WindowTrajectoryForecast,
  WindowTrajectoryState,
} from "./types.js";

const HOUR_MS = 60 * 60 * 1000;
const MIN_SAMPLE_SPAN_MS = 60_000; // 1 minute minimum span for reliable slope
const DEDUPE_INTERVAL_MS = 10_000;
const MAX_SAMPLES_PER_WINDOW = 48;
const RESET_SHIFT_THRESHOLD_MS = 60_000;
const RESET_JUMP_THRESHOLD = 0.05;

const VALID_WINDOW_KINDS = new Set<QuotaWindowKind>([
  "burst_5h",
  "daily",
  "weekly",
  "monthly",
  "credits",
]);

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function halfLifeMsForWindow(kind: QuotaWindowKind): number {
  switch (kind) {
    case "burst_5h":
      return 2 * HOUR_MS;
    case "daily":
      return 12 * HOUR_MS;
    default:
      return 36 * HOUR_MS;
  }
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

/**
 * Pure trajectory forecaster for a single quota window given its current state
 * and recent bounded quota samples. Never fabricates a synthetic `nowMs` point,
 * preventing false 2-sample triggers or burn-rate dilution between periodic probes.
 */
export function forecastWindowTrajectory(
  window: QuotaWindow,
  samples: readonly QuotaTrajectorySample[],
  nowMs = Date.now(),
  capturedAtMs?: number,
): WindowTrajectoryForecast {
  const durationMs = getQuotaWindowDurationMs(window);
  const resetMs = Date.parse(window.resetsAt);
  const poolId = normalizePoolId(window.poolId);

  // If the quota cycle already rolled over, match `computeWindowUrgency` / `computeBurstHeadroomScore`
  // by treating the window as freshly reset and idle (never discounting headroom with stale velocity).
  if (Number.isFinite(resetMs) && resetMs <= nowMs) {
    return {
      kind: window.kind,
      ...(poolId ? { poolId } : {}),
      sampleCount: 1,
      burnRateFractionPerHour: 0,
      projectedRemainingAtReset: 1,
      projectedExhaustionMs: null,
      trajectoryState: "idle",
    };
  }

  const remaining = clamp01(window.remainingFraction);
  const timeToResetMs = Number.isFinite(resetMs) ? Math.max(0, resetMs - nowMs) : durationMs;
  const timeToResetHours = timeToResetMs / HOUR_MS;
  const timeRemainingFraction = clamp01(timeToResetMs / durationMs);

  // Retain only samples belonging to the active cycle (matching resetsAt within tolerance).
  const ordered = samples
    .filter((s) => {
      if (
        !Number.isFinite(s.timestampMs) ||
        !Number.isFinite(s.remainingFraction) ||
        s.timestampMs > nowMs + 60_000
      ) {
        return false;
      }
      if (Number.isFinite(resetMs)) {
        const sResetMs = Date.parse(s.resetsAt);
        if (Number.isFinite(sResetMs) && Math.abs(sResetMs - resetMs) > RESET_SHIFT_THRESHOLD_MS) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => a.timestampMs - b.timestampMs);

  // Incorporate current snapshot using its real `capturedAtMs` (if provided and distinct) without
  // fabricating a fake sample at `nowMs`.
  const obsTs =
    capturedAtMs !== undefined && Number.isFinite(capturedAtMs) && capturedAtMs <= nowMs + 60_000
      ? capturedAtMs
      : ordered.length === 0
        ? nowMs
        : undefined;
  if (obsTs !== undefined) {
    const last = ordered[ordered.length - 1];
    if (
      !last ||
      (obsTs >= last.timestampMs &&
        (obsTs - last.timestampMs > DEDUPE_INTERVAL_MS ||
          Math.abs(last.remainingFraction - remaining) > 1e-4))
    ) {
      ordered.push({
        timestampMs: obsTs,
        remainingFraction: remaining,
        resetsAt: window.resetsAt,
      });
      ordered.sort((a, b) => a.timestampMs - b.timestampMs);
    }
  }

  if (remaining <= 0.005) {
    return {
      kind: window.kind,
      ...(poolId ? { poolId } : {}),
      sampleCount: Math.max(1, ordered.length),
      burnRateFractionPerHour: 0,
      projectedRemainingAtReset: 0,
      projectedExhaustionMs: 0,
      trajectoryState: "exhausted",
    };
  }

  let burnRateFractionPerHour = 0;
  if (ordered.length >= 2) {
    const first = ordered[0];
    const latest = ordered[ordered.length - 1];
    if (first && latest && latest.timestampMs - first.timestampMs >= MIN_SAMPLE_SPAN_MS) {
      const halfLifeMs = halfLifeMsForWindow(window.kind);
      let weightedRateSum = 0;
      let weightSum = 0;

      for (let i = 1; i < ordered.length; i += 1) {
        const prev = ordered[i - 1];
        const curr = ordered[i];
        if (!prev || !curr) continue;
        const dtMs = curr.timestampMs - prev.timestampMs;
        if (dtMs <= 0) continue;
        const deltaBurn = Math.max(0, prev.remainingFraction - curr.remainingFraction);
        const dtHours = dtMs / HOUR_MS;
        const segRate = Math.min(1, deltaBurn / dtHours);
        const midTime = (prev.timestampMs + curr.timestampMs) / 2;
        const ageMs = Math.max(0, nowMs - midTime);
        const durationWeight = Math.min(dtHours, 6);
        const recencyWeight = Math.exp((-Math.LN2 * ageMs) / halfLifeMs);
        const weight = Math.max(1e-4, durationWeight * recencyWeight);
        weightedRateSum += segRate * weight;
        weightSum += weight;
      }

      if (weightSum > 0) {
        burnRateFractionPerHour = clamp01(weightedRateSum / weightSum);
      }
    }
  }

  const projectedRemainingAtReset = clamp01(remaining - burnRateFractionPerHour * timeToResetHours);
  const projectedExhaustionMs =
    burnRateFractionPerHour > 1e-6
      ? Math.round((remaining / burnRateFractionPerHour) * HOUR_MS)
      : null;

  let trajectoryState: WindowTrajectoryState;
  if (burnRateFractionPerHour <= 1e-6) {
    trajectoryState = remaining >= 0.12 && timeRemainingFraction <= 0.7 ? "will_spillover" : "idle";
  } else if (
    projectedExhaustionMs !== null &&
    timeToResetMs > 0 &&
    projectedExhaustionMs < timeToResetMs * 0.85
  ) {
    trajectoryState = "will_exhaust_early";
  } else if (projectedRemainingAtReset >= 0.12) {
    trajectoryState = "will_spillover";
  } else {
    trajectoryState = "on_pace";
  }

  return {
    kind: window.kind,
    ...(poolId ? { poolId } : {}),
    sampleCount: Math.max(1, ordered.length),
    burnRateFractionPerHour: Number(burnRateFractionPerHour.toFixed(6)),
    projectedRemainingAtReset: Number(projectedRemainingAtReset.toFixed(4)),
    projectedExhaustionMs,
    trajectoryState,
  };
}

/**
 * Merges two persisted per-account trajectory histories per `(accountId, poolId:windowKind)`,
 * deduplicating by timestamp and retaining only samples from the newest reset cycle.
 */
export function mergeTrajectoryHistories(
  existing:
    | Record<string, Partial<Record<QuotaTrajectoryKey, QuotaTrajectorySample[]>>>
    | undefined
    | null,
  incoming:
    | Record<string, Partial<Record<QuotaTrajectoryKey, QuotaTrajectorySample[]>>>
    | undefined
    | null,
): Record<string, Partial<Record<QuotaTrajectoryKey, QuotaTrajectorySample[]>>> {
  const merged = new QuotaTrajectoryTracker();
  merged.hydrateHistory(existing);
  merged.mergeFromHistory(incoming);
  return merged.exportHistory();
}

/**
 * Bounded per-account quota trajectory tracker. Records quota snapshots over time,
 * safely rejects out-of-order snapshots before rollover detection, resets window history
 * on cycle rollovers, and computes burn-velocity forecasts for spillover-aware routing.
 */
export class QuotaTrajectoryTracker {
  private readonly history = new Map<string, Map<QuotaTrajectoryKey, QuotaTrajectorySample[]>>();

  recordSnapshot(accountId: string, quota: QuotaSnapshot, nowMs = Date.now()): void {
    if (!accountId || isUnsafeKey(accountId) || !quota || !Array.isArray(quota.windows)) return;
    const capturedMs = Date.parse(quota.capturedAt);
    const fallbackTimeMs = Number.isFinite(capturedMs) ? capturedMs : nowMs;

    let byWindow = this.history.get(accountId);
    if (!byWindow) {
      byWindow = new Map();
      this.history.set(accountId, byWindow);
    }

    for (const w of quota.windows) {
      if (!VALID_WINDOW_KINDS.has(w.kind)) continue;
      const key = quotaWindowKey(w.kind, w.poolId);
      const winCapturedMs =
        typeof w.capturedAt === "string" ? Date.parse(w.capturedAt) : Number.NaN;
      const sampleTimeMs = Number.isFinite(winCapturedMs) ? winCapturedMs : fallbackTimeMs;
      const rem = clamp01(w.remainingFraction);
      const samples = byWindow.get(key) ?? [];
      const prev = samples[samples.length - 1];

      if (prev) {
        // Reject out-of-order older snapshots FIRST so concurrent completions never trigger
        // a false upward-jump rollover reset.
        if (sampleTimeMs < prev.timestampMs) {
          continue;
        }
        const prevResetMs = Date.parse(prev.resetsAt);
        const nextResetMs = Date.parse(w.resetsAt);
        const resetRolledForward =
          Number.isFinite(prevResetMs) &&
          Number.isFinite(nextResetMs) &&
          nextResetMs - prevResetMs > RESET_SHIFT_THRESHOLD_MS;
        const quotaJumpedUp = rem > prev.remainingFraction + RESET_JUMP_THRESHOLD;

        if (resetRolledForward || quotaJumpedUp) {
          samples.length = 0;
        } else if (
          sampleTimeMs - prev.timestampMs < DEDUPE_INTERVAL_MS &&
          Math.abs(prev.remainingFraction - rem) < 1e-4
        ) {
          continue;
        }
      }

      samples.push({
        timestampMs: sampleTimeMs,
        remainingFraction: rem,
        resetsAt: w.resetsAt,
      });
      if (samples.length > MAX_SAMPLES_PER_WINDOW) {
        samples.splice(0, samples.length - MAX_SAMPLES_PER_WINDOW);
      }
      byWindow.set(key, samples);
    }
  }

  recordPool(accounts: readonly AccountRecord[], nowMs = Date.now()): void {
    for (const account of accounts) {
      this.recordSnapshot(account.id, account.quota, nowMs);
    }
  }

  clearAccount(accountId: string): void {
    this.history.delete(accountId);
  }

  clearWindow(accountId: string, kind: QuotaWindowKind, poolId?: string): void {
    const byWindow = this.history.get(accountId);
    if (!byWindow) return;
    const safePool = normalizePoolId(poolId);
    if (safePool !== undefined) {
      byWindow.delete(quotaWindowKey(kind, safePool));
    } else {
      for (const key of [...byWindow.keys()]) {
        if (parseQuotaWindowKey(key)?.kind === kind) {
          byWindow.delete(key);
        }
      }
    }
    if (byWindow.size === 0) {
      this.history.delete(accountId);
    }
  }

  forecastAccount(account: AccountRecord, nowMs = Date.now()): AccountTrajectoryForecast {
    const byWindow = this.history.get(account.id);
    const snapshotCapturedMs = Date.parse(account.quota.capturedAt);
    const windows: Partial<Record<QuotaTrajectoryKey, WindowTrajectoryForecast>> = {};
    for (const w of account.quota.windows) {
      const key = quotaWindowKey(w.kind, w.poolId);
      const samples = byWindow?.get(key) ?? [];
      const winCapturedMs =
        typeof w.capturedAt === "string" ? Date.parse(w.capturedAt) : Number.NaN;
      const obsCapturedMs = Number.isFinite(winCapturedMs)
        ? winCapturedMs
        : Number.isFinite(snapshotCapturedMs)
          ? snapshotCapturedMs
          : undefined;
      windows[key] = forecastWindowTrajectory(w, samples, nowMs, obsCapturedMs);
    }
    return {
      accountId: account.id,
      capturedAt: new Date(nowMs).toISOString(),
      windows,
    };
  }

  forecastPool(
    accounts: readonly AccountRecord[],
    nowMs = Date.now(),
  ): Record<string, AccountTrajectoryForecast> {
    const out: Record<string, AccountTrajectoryForecast> = Object.create(null);
    for (const account of accounts) {
      if (isUnsafeKey(account.id)) continue;
      out[account.id] = this.forecastAccount(account, nowMs);
    }
    return out;
  }

  exportHistory(): Record<string, Partial<Record<QuotaTrajectoryKey, QuotaTrajectorySample[]>>> {
    const out: Record<
      string,
      Partial<Record<QuotaTrajectoryKey, QuotaTrajectorySample[]>>
    > = Object.create(null);
    for (const [accountId, byWindow] of this.history.entries()) {
      if (isUnsafeKey(accountId)) continue;
      const windows: Partial<Record<QuotaTrajectoryKey, QuotaTrajectorySample[]>> =
        Object.create(null);
      let count = 0;
      for (const [key, samples] of byWindow.entries()) {
        if (samples.length > 0) {
          windows[key] = samples.slice(-MAX_SAMPLES_PER_WINDOW).map((s) => ({ ...s }));
          count += 1;
        }
      }
      if (count > 0) {
        out[accountId] = windows;
      }
    }
    return out;
  }

  hydrateHistory(
    raw:
      | Record<string, Partial<Record<QuotaTrajectoryKey, QuotaTrajectorySample[]>>>
      | undefined
      | null,
  ): void {
    this.mergeFromHistory(raw, true);
  }

  mergeFromHistory(
    raw:
      | Record<string, Partial<Record<QuotaTrajectoryKey, QuotaTrajectorySample[]>>>
      | undefined
      | null,
    replaceExisting = false,
  ): void {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    for (const accountId of Object.keys(raw)) {
      if (isUnsafeKey(accountId)) continue;
      const winMap = raw[accountId];
      if (!winMap || typeof winMap !== "object" || Array.isArray(winMap)) continue;
      let byWindow = this.history.get(accountId);
      if (!byWindow) {
        byWindow = new Map();
        this.history.set(accountId, byWindow);
      }
      for (const rawKey of Object.keys(winMap)) {
        const parsedKey = parseQuotaWindowKey(rawKey);
        if (!parsedKey) continue;
        const key = quotaWindowKey(parsedKey.kind, parsedKey.poolId);
        const arr = winMap[rawKey as QuotaTrajectoryKey];
        if (!Array.isArray(arr)) continue;
        const existing = replaceExisting ? [] : (byWindow.get(key) ?? []);
        const combined = [...existing, ...arr]
          .filter((s): s is QuotaTrajectorySample =>
            Boolean(
              s &&
                typeof s === "object" &&
                typeof s.timestampMs === "number" &&
                Number.isFinite(s.timestampMs) &&
                typeof s.remainingFraction === "number" &&
                Number.isFinite(s.remainingFraction) &&
                typeof s.resetsAt === "string",
            ),
          )
          .map((s) => ({
            timestampMs: s.timestampMs,
            remainingFraction: clamp01(s.remainingFraction),
            resetsAt: s.resetsAt,
          }))
          .sort((a, b) => a.timestampMs - b.timestampMs);

        // Replay sequentially to preserve cycle rollovers and deduplicate identical samples.
        const replayed: QuotaTrajectorySample[] = [];
        for (const s of combined) {
          const prev = replayed[replayed.length - 1];
          if (prev) {
            const prevReset = Date.parse(prev.resetsAt);
            const nextReset = Date.parse(s.resetsAt);
            const rolled =
              Number.isFinite(prevReset) &&
              Number.isFinite(nextReset) &&
              nextReset - prevReset > RESET_SHIFT_THRESHOLD_MS;
            const jumped = s.remainingFraction > prev.remainingFraction + RESET_JUMP_THRESHOLD;
            if (rolled || jumped) {
              replayed.length = 0;
            } else if (
              s.timestampMs - prev.timestampMs < DEDUPE_INTERVAL_MS &&
              Math.abs(prev.remainingFraction - s.remainingFraction) < 1e-4
            ) {
              continue;
            }
          }
          replayed.push(s);
        }
        if (replayed.length > 0) {
          byWindow.set(key, replayed.slice(-MAX_SAMPLES_PER_WINDOW));
        }
      }
    }
  }
}
