import { computeEvalScore, lookupModelSpec } from "./benchmarks.js";
import {
  computePoolTightestRemainingFraction,
  evaluateGuardrails,
  resolveAccountReserveFloor,
} from "./guardrails.js";
import { normalizePlanGroup } from "./poolOps.js";
import type { QuotaReservationBook } from "./quotaReservation.js";
import {
  filterWindowsForPool,
  getQuotaWindowDurationMs,
  hasPoolScopedQuota,
  normalizePoolId,
  quotaWindowKey,
  resolveModelQuotaPool,
} from "./quotaWindow.js";
import type {
  AccountHealthState,
  AccountRecord,
  AccountTrajectoryForecast,
  CandidateEvaluation,
  DisqualifiedCandidate,
  EmpiricalObservation,
  GuardrailCurrentSpend,
  GuardrailEvaluationResult,
  GuardrailsConfig,
  ModelSpec,
  PoolSpilloverSummary,
  ProviderKind,
  QuotaWindow,
  RoutingDecision,
  RoutingPreset,
  RoutingRequest,
  RoutingWeights,
  TaskClass,
  TaskWeight,
  TrafficClass,
  WindowTrajectoryForecast,
  WindowUrgencyMetric,
} from "./types.js";

export const ROUTING_PRESETS: Record<RoutingPreset, RoutingWeights> = {
  balanced: {
    eval: 0.34,
    spillover: 0.28,
    headroom: 0.14,
    affinity: 0.1,
    health: 0.08,
    cost: 0.06,
    qualityFloor: 0.65,
  },
  drain_first: {
    eval: 0.22,
    spillover: 0.44,
    headroom: 0.12,
    affinity: 0.08,
    health: 0.08,
    cost: 0.06,
    qualityFloor: 0.58,
  },
  quality_first: {
    eval: 0.52,
    spillover: 0.14,
    headroom: 0.12,
    affinity: 0.08,
    health: 0.08,
    cost: 0.06,
    qualityFloor: 0.8,
  },
  conserve_cost: {
    eval: 0.24,
    spillover: 0.26,
    headroom: 0.12,
    affinity: 0.08,
    health: 0.08,
    cost: 0.22,
    qualityFloor: 0.55,
  },
};

export interface RouterOptions {
  nowMs?: number;
  observations?: EmpiricalObservation[];
  customModelCatalog?: Record<string, ModelSpec>;
  /** Optional user benchmark prior overrides loaded from `$HEADRACE_HOME/models.json`. */
  customBenchmarkPriors?: Record<string, Partial<Record<TaskClass, number>>>;
  /** Optional workspace ID for workspace-weighted empirical evaluation scoring. */
  workspaceId?: string;
  /** Optional per-account quota burn trajectory forecasts for spillover/exhaustion prediction. */
  trajectories?: Record<string, AccountTrajectoryForecast>;
  /** Provider-wide outage health multipliers in [0.1, 1.0]. */
  providerHealthMultipliers?: Partial<Record<ProviderKind, number>>;
  /** Optional in-flight pre-dispatch quota reservations deducted from effective remaining headroom. */
  quotaReservations?: QuotaReservationBook;
  /**
   * When one subscription hits its limit, stop using every other subscription at that provider
   * until the limit resets, instead of continuing on a second plan. Work can still move to another
   * provider, an API key or a local model. On unless `HEADRACE_RESPECT_PLAN_LIMITS=false`.
   */
  respectPlanLimits?: boolean;
  /** Optional allowlist restricting candidate selection to specific model IDs. */
  allowedModels?: readonly string[];
  /** Which accounts can carry a request with `requireClientTools`. All of them when left out. */
  supportsClientTools?: (account: AccountRecord) => boolean;
  /** Minimum headroom fraction before session stickiness yields. */
  stickyBurstFloor?: number;
  /** Optional autonomous quota & spend guardrails configuration. */
  guardrails?: GuardrailsConfig;
  /** Optional traffic class override (defaults to request.trafficClass ?? "interactive"). */
  trafficClass?: TrafficClass;
  /** Optional pre-computed daily/monthly spend snapshot for guardrail budget checks. */
  currentSpend?: GuardrailCurrentSpend;
}

const MIN_TIME_FRACTION = 0.05;
const LOGISTIC_SLOPE = 0.85;
const BURST_HARD_FLOOR = 0.02;
const STICKY_DEFAULT_FLOOR = 0.12;
const NEAR_RESET_BURST_MS = 90 * 60 * 1000;

const TASK_WEIGHT_BURST_NEED: Record<TaskWeight, number> = {
  light: 0.03,
  medium: 0.08,
  heavy: 0.18,
};

export const UNAVAILABLE_HEALTH_STATES: ReadonlySet<AccountHealthState> = new Set([
  "disabled",
  "auth_expired",
  "auth_refreshing",
  "circuit_open",
  "throttled_burst",
  "throttled_weekly",
]);

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Computes spillover pressure and drain urgency for a single quota window.
 *
 * When a window's `resetsAt` has already passed (`resetMs <= nowMs`), it is
 * treated consistently with `computeBurstHeadroomScore` as freshly reset
 * (100% remaining, neutral urgency 0.5).
 */
export function computeWindowUrgency(
  window: QuotaWindow,
  nowMs = Date.now(),
  forecast?: WindowTrajectoryForecast,
  reservedFraction = 0,
): WindowUrgencyMetric {
  const durationMs = getQuotaWindowDurationMs(window);
  const poolId = normalizePoolId(window.poolId);
  const safeReserved =
    Number.isFinite(reservedFraction) && reservedFraction > 0 ? clamp(reservedFraction, 0, 1) : 0;

  const resetMs = Date.parse(window.resetsAt);
  const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
  if (rolledOver && safeReserved <= 0) {
    return {
      kind: window.kind,
      ...(poolId ? { poolId } : {}),
      remainingFraction: 1,
      timeRemainingFraction: 1,
      timeToResetMs: durationMs,
      paceRatio: 1,
      surplusFraction: 0,
      urgencyScore: 0.5,
      riskLevel: "normal",
    };
  }

  const baseRemaining = rolledOver
    ? 1
    : Number.isFinite(window.remainingFraction)
      ? clamp(window.remainingFraction, 0, 1)
      : 0;
  const remainingFraction = round4(clamp(baseRemaining - safeReserved, 0, 1));
  const timeToResetMs = rolledOver
    ? durationMs
    : Number.isFinite(resetMs)
      ? Math.max(0, resetMs - nowMs)
      : durationMs;
  const rawTimeFraction = rolledOver ? 1 : clamp(timeToResetMs / durationMs, 0, 1);
  const timeRemainingFraction = Math.max(MIN_TIME_FRACTION, rawTimeFraction);

  if (remainingFraction <= BURST_HARD_FLOOR) {
    return {
      kind: window.kind,
      ...(poolId ? { poolId } : {}),
      remainingFraction: round4(remainingFraction),
      timeRemainingFraction: round4(rawTimeFraction),
      timeToResetMs,
      paceRatio: 0,
      surplusFraction: 0,
      urgencyScore: 0,
      riskLevel: "exhausted",
      ...(forecast
        ? {
            burnRateFractionPerHour: forecast.burnRateFractionPerHour,
            projectedRemainingAtReset: 0,
            projectedExhaustionHours: 0,
            trajectoryState: "exhausted" as const,
          }
        : {}),
    };
  }

  const paceRatio = remainingFraction / timeRemainingFraction;
  const surplusFraction = Math.max(0, remainingFraction - rawTimeFraction);
  const logLogistic = 0.5 + 0.5 * Math.tanh(LOGISTIC_SLOPE * Math.log(Math.max(paceRatio, 0.01)));
  let urgencyScore = clamp(logLogistic + 0.25 * surplusFraction, 0, 1);

  let riskLevel: WindowUrgencyMetric["riskLevel"] = "normal";
  if (paceRatio >= 1.85 && surplusFraction >= 0.25) {
    riskLevel = "critical";
  } else if (paceRatio >= 1.25 && surplusFraction >= 0.1) {
    riskLevel = "high";
  } else if (paceRatio < 0.7) {
    riskLevel = "conserve";
  }

  // Trajectory adjustment when real multi-sample burn velocity is observed:
  // aggressively drain projected spillover while conserving accounts racing toward early lockout.
  if (forecast && forecast.sampleCount >= 2) {
    if (forecast.trajectoryState === "will_exhaust_early") {
      urgencyScore = clamp(urgencyScore * 0.55, 0, 1);
      riskLevel = "conserve";
    } else if (forecast.trajectoryState === "will_spillover") {
      urgencyScore = clamp(urgencyScore + 0.25 * forecast.projectedRemainingAtReset, 0, 1);
      if (forecast.projectedRemainingAtReset >= 0.35 && riskLevel === "normal") {
        riskLevel = "high";
      }
    }
  }

  return {
    kind: window.kind,
    ...(poolId ? { poolId } : {}),
    remainingFraction: round4(remainingFraction),
    timeRemainingFraction: round4(rawTimeFraction),
    timeToResetMs,
    paceRatio: round4(paceRatio),
    surplusFraction: round4(surplusFraction),
    urgencyScore: round4(urgencyScore),
    riskLevel,
    ...(forecast
      ? {
          burnRateFractionPerHour: forecast.burnRateFractionPerHour,
          projectedRemainingAtReset: forecast.projectedRemainingAtReset,
          projectedExhaustionHours:
            forecast.projectedExhaustionMs !== null
              ? round4(forecast.projectedExhaustionMs / 3_600_000)
              : null,
          trajectoryState: forecast.trajectoryState,
        }
      : {}),
  };
}

/**
 * Combines multi-horizon windows (optionally scoped to `poolId`) into a single spillover urgency score in [0, 1].
 */
export function computeAccountSpilloverUrgency(
  account: AccountRecord,
  nowMs = Date.now(),
  accountForecast?: AccountTrajectoryForecast,
  quotaReservations?: QuotaReservationBook,
  poolId?: string,
  strictUnscoped = false,
): { score: number; metrics: WindowUrgencyMetric[] } {
  if (account.billingKind === "api_payg") {
    return { score: 0, metrics: [] };
  }
  if (account.billingKind === "local_free") {
    return { score: 0.2, metrics: [] };
  }

  const scopedWindows = filterWindowsForPool(account.quota.windows, poolId, strictUnscoped);
  const metrics = scopedWindows.map((w) => {
    const resetMs = Date.parse(w.resetsAt);
    const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
    const effectivePool = normalizePoolId(w.poolId) ?? normalizePoolId(poolId);
    const reserved = quotaReservations
      ? quotaReservations.getReservedFraction(
          account.id,
          w.kind,
          nowMs,
          rolledOver ? resetMs : undefined,
          effectivePool,
        )
      : 0;
    const trajKey = quotaWindowKey(w.kind, w.poolId);
    const forecast =
      accountForecast?.windows[trajKey] ??
      (!w.poolId ? accountForecast?.windows[w.kind] : undefined);
    return computeWindowUrgency(w, nowMs, forecast, reserved);
  });
  if (metrics.length === 0) {
    return { score: 0.5, metrics: [] };
  }

  const longHorizon = metrics.filter(
    (m) =>
      m.kind === "weekly" || m.kind === "monthly" || m.kind === "credits" || m.kind === "daily",
  );
  const burstWindows = metrics.filter((m) => m.kind === "burst_5h");
  const burst =
    burstWindows.length > 0
      ? burstWindows.reduce((best, cur) => (cur.urgencyScore > best.urgencyScore ? cur : best))
      : undefined;

  const longScore =
    longHorizon.length > 0
      ? Math.max(...longHorizon.map((m) => m.urgencyScore))
      : burst
        ? burst.urgencyScore
        : 0.5;

  const burstDrainBoost =
    burst && burst.timeToResetMs <= NEAR_RESET_BURST_MS && burst.remainingFraction > 0.25
      ? burst.urgencyScore
      : burst
        ? burst.urgencyScore * 0.5
        : longScore;

  const combined =
    longHorizon.length > 0 && burst ? 0.8 * longScore + 0.2 * burstDrainBoost : longScore;

  return { score: round4(clamp(combined, 0, 1)), metrics };
}

/**
 * Computes safety headroom across active quota windows (`burst_5h`, `daily`,
 * `weekly`, `monthly`, `credits`), optionally scoped to `poolId`, so exhaustion on
 * any horizon disqualifies cleanly and sticky affinity yields whenever the tightest
 * active window drops below floor.
 */
export function computeBurstHeadroomScore(
  account: AccountRecord,
  weight: TaskWeight = "medium",
  nowMs = Date.now(),
  accountForecast?: AccountTrajectoryForecast,
  quotaReservations?: QuotaReservationBook,
  poolId?: string,
  strictUnscoped = false,
): { score: number; exhausted: boolean; burstRemaining: number; reservedOnTightest?: number } {
  const needed = Object.hasOwn(TASK_WEIGHT_BURST_NEED, weight)
    ? TASK_WEIGHT_BURST_NEED[weight]
    : undefined;
  if (needed === undefined) {
    throw new Error(`Unsupported task weight: '${String(weight)}'`);
  }

  const scopedWindows = filterWindowsForPool(account.quota.windows, poolId, strictUnscoped);
  const normalizedPool = normalizePoolId(poolId);
  let minWindow = 1;
  let reservedOnTightest = 0;
  for (const w of scopedWindows) {
    const resetMs = Date.parse(w.resetsAt);
    const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
    const baseRemaining = rolledOver
      ? 1
      : Number.isFinite(w.remainingFraction)
        ? clamp(w.remainingFraction, 0, 1)
        : 0;
    const effectivePool = normalizePoolId(w.poolId) ?? normalizedPool;
    const reserved = quotaReservations
      ? quotaReservations.getReservedFraction(
          account.id,
          w.kind,
          nowMs,
          rolledOver ? resetMs : undefined,
          effectivePool,
        )
      : 0;
    const remaining = round4(clamp(baseRemaining - reserved, 0, 1));
    if (remaining < minWindow) {
      minWindow = remaining;
      reservedOnTightest = reserved;
    }
  }

  if (minWindow <= BURST_HARD_FLOOR) {
    return {
      score: 0,
      exhausted: true,
      burstRemaining: minWindow,
      ...(reservedOnTightest > 0 ? { reservedOnTightest } : {}),
    };
  }

  const ratio = minWindow / (needed * 2.5);
  const concurrencyFactor =
    account.maxConcurrency > 0 ? 1 - 0.15 * (account.activeTasks / account.maxConcurrency) : 1;

  // Velocity-aware burst protection: discount headroom if rapid burn is about to trip the 5h cap.
  let velocityFactor = 1;
  const burstForecast =
    (normalizedPool
      ? accountForecast?.windows[quotaWindowKey("burst_5h", normalizedPool)]
      : undefined) ?? accountForecast?.windows.burst_5h;
  if (
    burstForecast &&
    burstForecast.sampleCount >= 2 &&
    burstForecast.projectedExhaustionMs !== null
  ) {
    const horizonMs = weight === "heavy" ? 45 * 60_000 : weight === "medium" ? 20 * 60_000 : 0;
    if (horizonMs > 0 && burstForecast.projectedExhaustionMs < horizonMs) {
      const floor = weight === "heavy" ? 0.35 : 0.45;
      velocityFactor = clamp(
        floor + (1 - floor) * (burstForecast.projectedExhaustionMs / horizonMs),
        floor,
        1,
      );
    }
  }

  return {
    score: round4(clamp(Math.min(1, ratio) * concurrencyFactor * velocityFactor, 0, 1)),
    exhausted: false,
    burstRemaining: minWindow,
  };
}

export function effectiveHealthState(account: AccountRecord, nowMs: number): AccountHealthState {
  if (
    (account.health === "throttled_burst" ||
      account.health === "throttled_weekly" ||
      account.health === "circuit_open") &&
    account.cooldownUntil
  ) {
    const untilMs = Date.parse(account.cooldownUntil);
    if (Number.isFinite(untilMs) && untilMs <= nowMs) {
      return account.health === "circuit_open" ? "degraded" : "healthy";
    }
  }
  return account.health;
}

/** On unless `HEADRACE_RESPECT_PLAN_LIMITS` is an explicit no. A typo keeps the limit in place. */
export function respectPlanLimitsByDefault(): boolean {
  const setting = process.env.HEADRACE_RESPECT_PLAN_LIMITS?.trim().toLowerCase() ?? "";
  return !["false", "0", "off", "no"].includes(setting);
}

/**
 * Collision-proof scope key for plan-limited subscriptions:
 * - Grouped accounts (explicit `planGroup`):
 *   - account-wide: `"group/${provider}/${planGroup}"`
 *   - pool-scoped:  `"group/${provider}/${planGroup}/${poolId}"`
 *   Because `/` is forbidden in `ProviderKind`, `SAFE_PLAN_GROUP_REGEX`, and `SAFE_POOL_ID_REGEX`,
 *   grouped keys can never collide with ungrouped provider or `provider:poolId` keys.
 * - Ungrouped accounts (no `planGroup`, 100% backwards-compatible with v0.9.0):
 *   - account-wide: `"${provider}"`
 *   - pool-scoped:  `"${provider}:${poolId}"`
 */
export type PlanLimitScopeKey = string;

/**
 * Resolves the collision-proof plan-limit scope key for an account (and optional `poolId`).
 * Explicit `planGroup` values are namespaced under `group/${provider}/${planGroup}[/${poolId}]`
 * so an ungrouped account exhausting an attacker-controlled `poolId` can never collide with a
 * grouped subscription's `planGroup`.
 */
export function resolvePlanLimitScopeKey(
  account: Pick<AccountRecord, "provider" | "planGroup">,
  poolId?: string,
): PlanLimitScopeKey {
  const explicitGroup = normalizePlanGroup(account.planGroup);
  const safePool = normalizePoolId(poolId);
  if (explicitGroup) {
    return safePool
      ? `group/${account.provider}/${explicitGroup}/${safePool}`
      : `group/${account.provider}/${explicitGroup}`;
  }
  return safePool ? `${account.provider}:${safePool}` : account.provider;
}

/**
 * Resolves the account-wide subscription plan-limit grouping key for an account.
 * Delegates to `resolvePlanLimitScopeKey(account)` so all callers share one canonical key format.
 */
export function resolvePlanGroupScope(
  account: Pick<AccountRecord, "provider" | "planGroup">,
): PlanLimitScopeKey {
  return resolvePlanLimitScopeKey(account);
}

function extractPoolIdFromPlanLimitScopeKey(
  account: Pick<AccountRecord, "provider" | "planGroup">,
  scopeKey: PlanLimitScopeKey,
): string | undefined {
  const baseScope = resolvePlanLimitScopeKey(account);
  if (scopeKey === baseScope) return undefined;
  const separator = normalizePlanGroup(account.planGroup) ? "/" : ":";
  const prefix = `${baseScope}${separator}`;
  if (scopeKey.startsWith(prefix)) {
    return normalizePoolId(scopeKey.slice(prefix.length));
  }
  return undefined;
}

function collectAccountPoolIds(account: AccountRecord): string[] {
  const ids = new Set<string>();
  if (account.quotaPools && typeof account.quotaPools === "object") {
    for (const k of Object.keys(account.quotaPools)) {
      const safe = normalizePoolId(k);
      if (safe) ids.add(safe);
    }
  }
  for (const w of account.quota.windows) {
    const safe = normalizePoolId(w.poolId);
    if (safe) ids.add(safe);
  }
  for (const m of account.models) {
    const resolved = resolveModelQuotaPool(account, m);
    if (resolved) ids.add(resolved);
  }
  return [...ids];
}

/**
 * Subscription plan scopes (`planGroup ?? provider`, or `(${planGroup ?? provider}, poolId)` for
 * dual-pool providers such as Antigravity) where a subscription is at its limit right now, by
 * reported cooldown or by a quota window that has run out, mapped to that account. Empty when
 * plan limits are not respected.
 *
 * Distinct subscription orgs carrying different `planGroup` hashes stay isolated so spillover
 * routing can move cleanly to an independent subscription, while multiple directories sharing
 * the same `planGroup` (or legacy accounts without `planGroup` on the same provider) continue
 * to respect shared plan limits.
 *
 * Crucially, exhausting a pool-scoped window (e.g. `antigravity:3p`) records only that
 * `(scope, poolId)` key so sibling pools (e.g. `antigravity:gemini`) remain eligible.
 */
export function findPlanLimitedProviders(
  pool: readonly AccountRecord[],
  nowMs: number,
  respectPlanLimits = respectPlanLimitsByDefault(),
): Map<PlanLimitScopeKey, AccountRecord> {
  const limited = new Map<PlanLimitScopeKey, AccountRecord>();
  if (!respectPlanLimits) return limited;
  for (const account of pool) {
    if (account.billingKind !== "subscription") continue;
    const explicitPlanGroup = normalizePlanGroup(account.planGroup);
    // "custom" is not one provider: two such accounts without an explicit planGroup can belong to unrelated services.
    if (account.provider === "custom" && !explicitPlanGroup) continue;
    const health = effectiveHealthState(account, nowMs);
    if (health === "disabled") continue;

    const baseScope = resolvePlanLimitScopeKey(account);
    const accountWideThrottled = health === "throttled_burst" || health === "throttled_weekly";
    const unscopedSpent = account.quota.windows.some(
      (w) =>
        !normalizePoolId(w.poolId) &&
        Date.parse(w.resetsAt) > nowMs &&
        w.remainingFraction <= BURST_HARD_FLOOR,
    );
    if (accountWideThrottled || unscopedSpent) {
      if (!limited.has(baseScope)) {
        limited.set(baseScope, account);
      }
      continue;
    }

    for (const w of account.quota.windows) {
      const pid = normalizePoolId(w.poolId);
      if (!pid) continue;
      if (Date.parse(w.resetsAt) > nowMs && w.remainingFraction <= BURST_HARD_FLOOR) {
        const scopeKey = resolvePlanLimitScopeKey(account, pid);
        if (!limited.has(scopeKey)) {
          limited.set(scopeKey, account);
        }
      }
    }
  }
  return limited;
}

/** When the last plan limit in a plan scope (or `(scope, poolId)`) ends, if known. */
function planLimitEndsAt(
  pool: readonly AccountRecord[],
  baseScope: PlanLimitScopeKey,
  nowMs: number,
  poolId?: string,
): string | undefined {
  const safePool = normalizePoolId(poolId);
  const ends = pool
    .filter((a) => resolvePlanLimitScopeKey(a) === baseScope && a.billingKind === "subscription")
    .filter((a) => a.health !== "disabled")
    .flatMap((a) => [
      ...a.quota.windows
        .filter((w) => {
          if (w.remainingFraction > BURST_HARD_FLOOR) return false;
          const winPool = normalizePoolId(w.poolId);
          return safePool !== undefined ? winPool === safePool || !winPool : !winPool;
        })
        .map((w) => Date.parse(w.resetsAt)),
      a.health === "throttled_burst" || a.health === "throttled_weekly"
        ? Date.parse(a.cooldownUntil ?? "")
        : 0,
    ])
    .filter((ms) => ms > nowMs);
  return ends.length > 0 ? new Date(Math.max(...ends)).toISOString() : undefined;
}

export interface AccountAvailabilityOptions {
  /** Optional model identifier to resolve its quota pool on dual-pool accounts. */
  modelId?: string;
  /** Optional explicit quota pool identifier (takes precedence over `modelId`). */
  poolId?: string;
  respectPlanLimits?: boolean;
  /** Optional allowlist restricting candidate selection to specific model IDs. */
  allowedModels?: readonly string[];
}

/**
 * True when an account (or a specific `(account, poolId / modelId)` scope on a dual-pool account)
 * must not be used: its own health changed, or another subscription sharing its plan group
 * (and pool) reached the plan limit in the meantime.
 */
export function isAccountUnavailable(
  account: AccountRecord,
  pool: readonly AccountRecord[],
  nowMs: number,
  options?: AccountAvailabilityOptions,
): boolean {
  if (UNAVAILABLE_HEALTH_STATES.has(effectiveHealthState(account, nowMs))) return true;
  if (account.billingKind !== "subscription") return false;
  const planLimited = findPlanLimitedProviders(pool, nowMs, options?.respectPlanLimits);
  const baseScope = resolvePlanLimitScopeKey(account);
  if (planLimited.has(baseScope)) return true;

  const targetPool =
    normalizePoolId(options?.poolId) ??
    (options?.modelId ? resolveModelQuotaPool(account, options.modelId) : undefined);
  if (targetPool) {
    return planLimited.has(resolvePlanLimitScopeKey(account, targetPool));
  }

  const poolIds = collectAccountPoolIds(account);
  if (poolIds.length === 0) return false;
  const hasUnscopedModel = account.models.some((m) => !resolveModelQuotaPool(account, m));
  if (hasUnscopedModel) return false;
  return poolIds.every((pid) => planLimited.has(resolvePlanLimitScopeKey(account, pid)));
}

function computeMarginalCostPenalty(account: AccountRecord, model: ModelSpec): number {
  if (account.billingKind === "subscription" || account.billingKind === "local_free") {
    return 0;
  }
  if (account.billingKind === "prepaid_credits") {
    return clamp(model.paygBlendedCostPer1M / 60, 0, 0.35);
  }
  return round4(clamp(model.paygBlendedCostPer1M / 25, 0.05, 1));
}

function formatDurationShort(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function routeTask(
  pool: AccountRecord[],
  request: RoutingRequest,
  options: RouterOptions = {},
): RoutingDecision {
  const nowMs = options.nowMs ?? Date.now();
  const preset: RoutingPreset = request.preset ?? "balanced";
  const baseWeights = Object.hasOwn(ROUTING_PRESETS, preset) ? ROUTING_PRESETS[preset] : undefined;
  if (!baseWeights) {
    throw new Error(`Invalid routing preset: '${String(preset)}'`);
  }

  const weight: TaskWeight = request.weight ?? "medium";
  if (!Object.hasOwn(TASK_WEIGHT_BURST_NEED, weight)) {
    throw new Error(`Invalid task weight: '${String(weight)}'`);
  }

  const weights: RoutingWeights = {
    ...baseWeights,
    ...request.customWeights,
  };
  const stickyFloor = options.stickyBurstFloor ?? STICKY_DEFAULT_FLOOR;
  const requiredCaps = request.requiredCapabilities ?? [];
  const excludedAccounts = new Set(request.excludeAccountIds ?? []);
  const excludedFamilies = new Set(request.excludeFamilies ?? []);
  const excludedProviders = new Set(request.excludedProviders ?? []);
  const preferredProviders = new Set(request.preferredProviders ?? []);
  const trustTier = request.trustTier ?? "private";
  const needZeroRetention = request.requireZeroDataRetention === true || trustTier === "regulated";

  const disqualified: DisqualifiedCandidate[] = [];
  const candidates: CandidateEvaluation[] = [];
  const planLimited = findPlanLimitedProviders(pool, nowMs, options.respectPlanLimits);

  const activeGuardrails = options.guardrails?.enabled === true ? options.guardrails : undefined;
  const effectiveTrafficClass: TrafficClass =
    options.trafficClass ?? request.trafficClass ?? "interactive";
  const guardrailEvaluation: GuardrailEvaluationResult | undefined = activeGuardrails
    ? evaluateGuardrails({
        accounts: pool,
        config: activeGuardrails,
        trafficClass: effectiveTrafficClass,
        currentSpend: options.currentSpend,
        nowMs,
        quotaReservations: options.quotaReservations,
      })
    : undefined;
  const hardBudgetBlockingPolicy: "downgrade_local" | "block_non_free" | null =
    guardrailEvaluation?.hardBudgetExceeded &&
    (guardrailEvaluation.policy === "downgrade_local" ||
      guardrailEvaluation.policy === "block_non_free")
      ? guardrailEvaluation.policy
      : null;

  for (const account of pool) {
    if (excludedAccounts.has(account.id)) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "account_excluded",
        detail: "Excluded by caller (already attempted or explicitly skipped).",
      });
      continue;
    }

    if (excludedProviders.has(account.provider)) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "provider_excluded",
        detail: `Provider '${account.provider}' excluded by routing profile/policy.`,
      });
      continue;
    }

    if (request.requireClientTools && options.supportsClientTools?.(account) === false) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "client_tools_unsupported",
        detail:
          "Account only exchanges text, so it cannot carry tools, images or a response format.",
      });
      continue;
    }

    const healthState = effectiveHealthState(account, nowMs);
    if (UNAVAILABLE_HEALTH_STATES.has(healthState)) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "health_unavailable",
        detail: account.cooldownUntil
          ? `Account is ${healthState} until ${account.cooldownUntil}.`
          : `Account is ${healthState}.`,
      });
      continue;
    }

    if (hardBudgetBlockingPolicy && account.billingKind !== "local_free") {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "guardrail_budget_blocked",
        detail: `Hard spend guardrail breached under policy '${hardBudgetBlockingPolicy}'; non-free '${account.billingKind}' account blocked.`,
      });
      continue;
    }

    const accountPlanScope = resolvePlanLimitScopeKey(account);
    const limitedBy =
      account.billingKind === "subscription" ? planLimited.get(accountPlanScope) : undefined;
    // The account that ran out is reported as `burst_exhausted` below, not as its own sibling.
    if (limitedBy && limitedBy !== account) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "plan_limit_reached",
        detail: `${limitedBy.label} reached its ${account.provider} plan limit, so no other ${account.provider} subscription in the same plan is used until it resets.`,
      });
      continue;
    }

    if (account.activeTasks >= account.maxConcurrency) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "concurrency_full",
        detail: `Concurrency cap reached (${account.activeTasks}/${account.maxConcurrency}).`,
      });
      continue;
    }

    if (!account.allowedTrustTiers.includes(trustTier)) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "trust_tier_denied",
        detail: `Account does not allow trust tier '${trustTier}'.`,
      });
      continue;
    }

    if (needZeroRetention && !account.zeroDataRetention) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "zero_retention_required",
        detail: "Task requires zero data retention; account is not tagged zeroDataRetention.",
      });
      continue;
    }

    const accountForecast = options.trajectories?.[account.id];
    const dualPoolAccount = hasPoolScopedQuota(account);

    let legacyHeadroom: ReturnType<typeof computeBurstHeadroomScore> | undefined;
    let legacySpillover: ReturnType<typeof computeAccountSpilloverUrgency> | undefined;

    if (!dualPoolAccount) {
      legacyHeadroom = computeBurstHeadroomScore(
        account,
        weight,
        nowMs,
        accountForecast,
        options.quotaReservations,
      );
      if (legacyHeadroom.exhausted) {
        const resNote =
          legacyHeadroom.reservedOnTightest && legacyHeadroom.reservedOnTightest > 0
            ? `, including ${(legacyHeadroom.reservedOnTightest * 100).toFixed(1)}% reserved in-flight`
            : "";
        disqualified.push({
          accountId: account.id,
          accountLabel: account.label,
          reasonCode: "burst_exhausted",
          detail: `Quota floor breached (remaining ${(legacyHeadroom.burstRemaining * 100).toFixed(1)}%${resNote}).`,
        });
        continue;
      }
      if (
        activeGuardrails &&
        effectiveTrafficClass !== "interactive" &&
        account.billingKind !== "local_free"
      ) {
        const resolvedFloor = resolveAccountReserveFloor(activeGuardrails, account, undefined);
        if (resolvedFloor && resolvedFloor.floorPct > 0) {
          const tightest = computePoolTightestRemainingFraction(
            account,
            undefined,
            nowMs,
            options.quotaReservations,
            false,
          );
          if (tightest !== null) {
            const remPct = Math.round(tightest * 10_000) / 100;
            if (remPct <= resolvedFloor.floorPct) {
              disqualified.push({
                accountId: account.id,
                accountLabel: account.label,
                reasonCode: "guardrail_reserve_floor",
                detail: `Interactive reserve floor active for '${effectiveTrafficClass}' traffic (remaining ${remPct.toFixed(1)}% <= ${resolvedFloor.floorPct}% ${resolvedFloor.source} floor).`,
              });
              continue;
            }
          }
        }
      }
      legacySpillover = computeAccountSpilloverUrgency(
        account,
        nowMs,
        accountForecast,
        options.quotaReservations,
      );
    }

    const unsupported = new Set(account.unsupportedModels ?? []);
    const allowedModelsSet =
      options.allowedModels && options.allowedModels.length > 0
        ? new Set(options.allowedModels)
        : undefined;
    const candidateModels = account.models.filter(
      (m) => !unsupported.has(m) && (!allowedModelsSet || allowedModelsSet.has(m)),
    );
    const filteredModels =
      request.preferredModel && request.requireModel
        ? candidateModels.filter((m) => m === request.preferredModel)
        : candidateModels;

    if (filteredModels.length === 0) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        modelId: request.preferredModel,
        reasonCode: "model_unsupported",
        detail: request.preferredModel
          ? `Account does not support required model '${request.preferredModel}'.`
          : "Account exposes no supported models.",
      });
      continue;
    }

    const providerMult = options.providerHealthMultipliers?.[account.provider] ?? 1;
    const baseHealth =
      (healthState === "degraded" ? 0.6 : 1) *
      clamp(account.reliabilityScore, 0.1, 1) *
      providerMult;
    const isPreferredAccount = Boolean(
      request.preferredAccountId && request.preferredAccountId === account.id,
    );

    const poolCache = new Map<
      string,
      {
        headroom: ReturnType<typeof computeBurstHeadroomScore>;
        spillover: ReturnType<typeof computeAccountSpilloverUrgency>;
      }
    >();

    for (const modelId of filteredModels) {
      const modelPoolId = resolveModelQuotaPool(account, modelId);

      if (modelPoolId && account.billingKind === "subscription") {
        const poolLimitedBy = planLimited.get(resolvePlanLimitScopeKey(account, modelPoolId));
        if (poolLimitedBy && poolLimitedBy !== account) {
          disqualified.push({
            accountId: account.id,
            accountLabel: account.label,
            modelId,
            reasonCode: "plan_limit_reached",
            detail: `${poolLimitedBy.label} reached its ${account.provider} (${modelPoolId} pool) plan limit, so no other ${account.provider} subscription in the same plan uses the '${modelPoolId}' pool until it resets.`,
          });
          continue;
        }
      }

      let headroom: ReturnType<typeof computeBurstHeadroomScore>;
      let spillover: ReturnType<typeof computeAccountSpilloverUrgency>;
      if (dualPoolAccount) {
        const cacheKey = modelPoolId ?? "__default__";
        let cached = poolCache.get(cacheKey);
        if (!cached) {
          const strictUnscoped = modelPoolId === undefined;
          cached = {
            headroom: computeBurstHeadroomScore(
              account,
              weight,
              nowMs,
              accountForecast,
              options.quotaReservations,
              modelPoolId,
              strictUnscoped,
            ),
            spillover: computeAccountSpilloverUrgency(
              account,
              nowMs,
              accountForecast,
              options.quotaReservations,
              modelPoolId,
              strictUnscoped,
            ),
          };
          poolCache.set(cacheKey, cached);
        }
        headroom = cached.headroom;
        spillover = cached.spillover;
        if (headroom.exhausted) {
          const resNote =
            headroom.reservedOnTightest && headroom.reservedOnTightest > 0
              ? `, including ${(headroom.reservedOnTightest * 100).toFixed(1)}% reserved in-flight`
              : "";
          disqualified.push({
            accountId: account.id,
            accountLabel: account.label,
            modelId,
            reasonCode: "burst_exhausted",
            detail: `Quota floor breached${modelPoolId ? ` on '${modelPoolId}' pool` : ""} (remaining ${(headroom.burstRemaining * 100).toFixed(1)}%${resNote}).`,
          });
          continue;
        }
        if (
          activeGuardrails &&
          effectiveTrafficClass !== "interactive" &&
          account.billingKind !== "local_free"
        ) {
          const resolvedFloor = resolveAccountReserveFloor(activeGuardrails, account, modelPoolId);
          if (resolvedFloor && resolvedFloor.floorPct > 0) {
            const tightest = computePoolTightestRemainingFraction(
              account,
              modelPoolId,
              nowMs,
              options.quotaReservations,
              modelPoolId === undefined,
            );
            if (tightest !== null) {
              const remPct = Math.round(tightest * 10_000) / 100;
              if (remPct <= resolvedFloor.floorPct) {
                disqualified.push({
                  accountId: account.id,
                  accountLabel: account.label,
                  modelId,
                  reasonCode: "guardrail_reserve_floor",
                  detail: `Interactive reserve floor active${modelPoolId ? ` on '${modelPoolId}' pool` : ""} for '${effectiveTrafficClass}' traffic (remaining ${remPct.toFixed(1)}% <= ${resolvedFloor.floorPct}% ${resolvedFloor.source} floor).`,
                });
                continue;
              }
            }
          }
        }
      } else {
        headroom = legacyHeadroom as ReturnType<typeof computeBurstHeadroomScore>;
        spillover = legacySpillover as ReturnType<typeof computeAccountSpilloverUrgency>;
      }

      const spec = lookupModelSpec(modelId, options.customModelCatalog);

      if (excludedFamilies.has(spec.family)) {
        disqualified.push({
          accountId: account.id,
          accountLabel: account.label,
          modelId,
          reasonCode: "family_excluded",
          detail: `Model family '${spec.family}' excluded (cross-family diversity policy).`,
        });
        continue;
      }

      const missingCap = requiredCaps.find((c) => !spec.capabilities.includes(c));
      if (missingCap) {
        disqualified.push({
          accountId: account.id,
          accountLabel: account.label,
          modelId,
          reasonCode: "missing_capability",
          detail: `Model '${modelId}' lacks required capability '${missingCap}'.`,
        });
        continue;
      }

      if (request.minContextWindow && spec.contextWindow < request.minContextWindow) {
        disqualified.push({
          accountId: account.id,
          accountLabel: account.label,
          modelId,
          reasonCode: "context_too_small",
          detail: `Model context (${spec.contextWindow}) < required (${request.minContextWindow}).`,
        });
        continue;
      }

      const isSticky =
        Boolean(request.stickyAccountId && request.stickyAccountId === account.id) &&
        headroom.burstRemaining >= stickyFloor;

      const longMetrics = spillover.metrics.filter(
        (m) =>
          m.kind === "weekly" || m.kind === "monthly" || m.kind === "credits" || m.kind === "daily",
      );
      const primaryUrgent =
        longMetrics.length > 0
          ? longMetrics.reduce((best, cur) => (cur.urgencyScore > best.urgencyScore ? cur : best))
          : undefined;

      const evalScore = round4(
        computeEvalScore(modelId, request.taskClass, options.observations ?? [], {
          customBenchmarkPriors: options.customBenchmarkPriors,
          workspaceId: options.workspaceId,
          nowMs,
        }),
      );
      const cacheAffinity = isSticky ? 1 : isPreferredAccount ? 0.65 : 0;
      const modelPreferenceBonus =
        request.preferredModel && request.preferredModel === modelId ? 0.05 : 0;
      const providerPreferenceBonus = preferredProviders.has(account.provider) ? 0.08 : 0;
      const marginalCostPenalty = computeMarginalCostPenalty(account, spec);

      const totalScore = round4(
        weights.eval * evalScore +
          weights.spillover * spillover.score +
          weights.headroom * headroom.score +
          weights.affinity * cacheAffinity +
          weights.health * baseHealth -
          weights.cost * marginalCostPenalty +
          modelPreferenceBonus +
          providerPreferenceBonus,
      );

      const reasons: string[] = [];
      if (
        primaryUrgent &&
        (primaryUrgent.riskLevel === "critical" || primaryUrgent.riskLevel === "high")
      ) {
        const spilloverNote =
          primaryUrgent.trajectoryState === "will_spillover" &&
          primaryUrgent.projectedRemainingAtReset !== undefined
            ? `, projected ${Math.round(primaryUrgent.projectedRemainingAtReset * 100)}% unused at reset`
            : "";
        const poolLabel = primaryUrgent.poolId ? `${primaryUrgent.poolId} ` : "";
        reasons.push(
          `${Math.round(primaryUrgent.remainingFraction * 100)}% ${poolLabel}${primaryUrgent.kind} quota resets in ${formatDurationShort(primaryUrgent.timeToResetMs)} (${primaryUrgent.paceRatio.toFixed(2)}x drain urgency${spilloverNote})`,
        );
      } else if (primaryUrgent && primaryUrgent.riskLevel === "conserve") {
        const exhaustNote =
          primaryUrgent.trajectoryState === "will_exhaust_early" &&
          primaryUrgent.projectedExhaustionHours !== null &&
          primaryUrgent.projectedExhaustionHours !== undefined
            ? `, burn trajectory ~${primaryUrgent.projectedExhaustionHours.toFixed(1)}h to exhaustion`
            : "";
        const poolLabel = primaryUrgent.poolId ? `${primaryUrgent.poolId} ` : "";
        reasons.push(
          `conserving ${poolLabel}${primaryUrgent.kind} pool (${Math.round(primaryUrgent.remainingFraction * 100)}% left, ${formatDurationShort(primaryUrgent.timeToResetMs)} until reset${exhaustNote})`,
        );
      }
      reasons.push(`eval(${request.taskClass})=${evalScore.toFixed(2)}`);
      if (isSticky) {
        reasons.push("warm prompt-cache affinity");
      }
      if (providerPreferenceBonus > 0) {
        reasons.push(`preferred provider '${account.provider}'`);
      }
      if (account.billingKind === "api_payg") {
        reasons.push(`PAYG fallback (~$${spec.paygBlendedCostPer1M}/1M)`);
      }
      if (hardBudgetBlockingPolicy === "downgrade_local" && account.billingKind === "local_free") {
        reasons.push("guardrail budget auto-downgrade to local_free");
      }

      candidates.push({
        accountId: account.id,
        accountLabel: account.label,
        provider: account.provider,
        family: spec.family,
        modelId,
        ...(modelPoolId ? { poolId: modelPoolId } : {}),
        billingKind: account.billingKind,
        breakdown: {
          evalScore,
          spilloverUrgency: spillover.score,
          burstHeadroom: headroom.score,
          cacheAffinity,
          healthScore: round4(baseHealth),
          marginalCostPenalty,
          totalScore,
        },
        windowUrgencies: spillover.metrics,
        belowQualityFloor: evalScore < weights.qualityFloor,
        reasons,
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.breakdown.totalScore !== a.breakdown.totalScore) {
      return b.breakdown.totalScore - a.breakdown.totalScore;
    }
    if (b.breakdown.evalScore !== a.breakdown.evalScore) {
      return b.breakdown.evalScore - a.breakdown.evalScore;
    }
    if (b.breakdown.spilloverUrgency !== a.breakdown.spilloverUrgency) {
      return b.breakdown.spilloverUrgency - a.breakdown.spilloverUrgency;
    }
    return a.accountId.localeCompare(b.accountId);
  });

  const aboveFloor = candidates.filter((c) => !c.belowQualityFloor);
  let selected: CandidateEvaluation | null = null;
  let usedQualityFloorFallback = false;

  if (aboveFloor.length > 0) {
    selected = aboveFloor[0] ?? null;
  } else if (candidates.length > 0 && hardBudgetBlockingPolicy !== "block_non_free") {
    selected = candidates[0] ?? null;
    usedQualityFloorFallback = true;
  }

  const ordered =
    aboveFloor.length > 0
      ? [...aboveFloor, ...candidates.filter((c) => c.belowQualityFloor)]
      : candidates;

  let explanation: string;
  if (!selected) {
    // Names the provider (and pool when pool-scoped), not the account: this text also reaches notes that sandboxes can read.
    const limits = [
      ...new Set(
        [...planLimited.entries()].map(([scopeKey, limitedAccount]) => {
          const baseScope = resolvePlanLimitScopeKey(limitedAccount);
          const poolId = extractPoolIdFromPlanLimitScopeKey(limitedAccount, scopeKey);
          const until = planLimitEndsAt(pool, baseScope, nowMs, poolId);
          const label = poolId
            ? `${limitedAccount.provider} (${poolId} pool)`
            : limitedAccount.provider;
          return ` The ${label} subscriptions are at a plan limit${until ? ` until ${until}` : ""}.`;
        }),
      ),
    ];
    const guardrailNote = hardBudgetBlockingPolicy
      ? ` Spend guardrail policy '${hardBudgetBlockingPolicy}' blocked non-free accounts${candidates.length > 0 ? " and no local_free model met the quality floor" : ""}.`
      : guardrailEvaluation && guardrailEvaluation.protectedPools.length > 0
        ? ` Interactive reserve floors protected ${guardrailEvaluation.protectedPools.length} pool(s) for '${effectiveTrafficClass}' traffic.`
        : "";
    explanation = `No eligible account found for ${request.taskClass} (${disqualified.length} disqualified).${limits.join("")}${guardrailNote}`;
  } else {
    const runnerUp = ordered[1];
    const runnerNote = runnerUp
      ? ` over ${runnerUp.accountLabel} (${runnerUp.modelId}, score ${runnerUp.breakdown.totalScore.toFixed(3)})`
      : "";
    const floorNote = usedQualityFloorFallback
      ? ` [quality floor ${weights.qualityFloor.toFixed(2)} relaxed: no connected model met floor]`
      : "";
    explanation = `Selected ${selected.accountLabel} (${selected.modelId}, score ${selected.breakdown.totalScore.toFixed(3)})${runnerNote}: ${selected.reasons.join("; ")}.${floorNote}`;
  }

  return {
    decidedAt: new Date(nowMs).toISOString(),
    preset,
    taskClass: request.taskClass,
    selected,
    rankedCandidates: ordered,
    disqualified,
    usedQualityFloorFallback,
    explanation,
    ...(guardrailEvaluation ? { guardrails: guardrailEvaluation } : {}),
  };
}

export function summarizePoolSpillover(
  pool: AccountRecord[],
  nowMs = Date.now(),
  trajectories?: Record<string, AccountTrajectoryForecast>,
): PoolSpilloverSummary {
  let healthyAccounts = 0;
  let degradedAccounts = 0;
  let throttledAccounts = 0;
  let authExpiredAccounts = 0;
  const urgentDrainAccounts: PoolSpilloverSummary["urgentDrainAccounts"] = [];
  const weeklyRemainings: number[] = [];
  const planLimited = findPlanLimitedProviders(pool, nowMs);

  for (const account of pool) {
    const state = effectiveHealthState(account, nowMs);
    if (state === "healthy") healthyAccounts += 1;
    else if (state === "degraded") degradedAccounts += 1;
    else if (state === "throttled_burst" || state === "throttled_weekly") throttledAccounts += 1;
    else if (state === "auth_expired") authExpiredAccounts += 1;

    const spillover = computeAccountSpilloverUrgency(account, nowMs, trajectories?.[account.id]);
    const longWindows = spillover.metrics.filter(
      (m) =>
        m.kind === "weekly" || m.kind === "monthly" || m.kind === "credits" || m.kind === "daily",
    );
    const accountPlanScope = resolvePlanLimitScopeKey(account);
    const eligibleLongWindows = longWindows.filter((m) => {
      if (account.billingKind !== "subscription") return true;
      if (planLimited.has(accountPlanScope)) return false;
      if (m.poolId && planLimited.has(resolvePlanLimitScopeKey(account, m.poolId))) return false;
      return true;
    });
    const primaryLong =
      longWindows.length > 0
        ? longWindows.reduce((best, cur) => (cur.urgencyScore > best.urgencyScore ? cur : best))
        : undefined;
    const primaryEligibleLong =
      eligibleLongWindows.length > 0
        ? eligibleLongWindows.reduce((best, cur) =>
            cur.urgencyScore > best.urgencyScore ? cur : best,
          )
        : undefined;

    if (primaryLong && (primaryLong.kind === "weekly" || primaryLong.kind === "monthly")) {
      weeklyRemainings.push(primaryLong.remainingFraction * 100);
    }
    if (
      primaryEligibleLong &&
      (state === "healthy" || state === "degraded") &&
      (primaryEligibleLong.riskLevel === "critical" || primaryEligibleLong.riskLevel === "high")
    ) {
      urgentDrainAccounts.push({
        accountId: account.id,
        label: account.label,
        provider: account.provider,
        remainingPercent: Math.round(primaryEligibleLong.remainingFraction * 100),
        timeToResetHours: round4(primaryEligibleLong.timeToResetMs / 3_600_000),
        paceRatio: primaryEligibleLong.paceRatio,
        urgencyScore: primaryEligibleLong.urgencyScore,
      });
    }
  }

  urgentDrainAccounts.sort((a, b) => b.urgencyScore - a.urgencyScore);

  const avgWeekly =
    weeklyRemainings.length > 0
      ? round4(weeklyRemainings.reduce((acc, v) => acc + v, 0) / weeklyRemainings.length)
      : null;

  return {
    capturedAt: new Date(nowMs).toISOString(),
    totalAccounts: pool.length,
    healthyAccounts,
    degradedAccounts,
    throttledAccounts,
    authExpiredAccounts,
    urgentDrainAccounts,
    averageWeeklyRemainingPercent: avgWeekly,
  };
}
