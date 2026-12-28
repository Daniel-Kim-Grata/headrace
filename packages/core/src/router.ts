import { computeEvalScore, lookupModelSpec } from "./benchmarks.js";
import type { QuotaReservationBook } from "./quotaReservation.js";
import { getQuotaWindowDurationMs } from "./quotaWindow.js";
import type {
  AccountHealthState,
  AccountRecord,
  AccountTrajectoryForecast,
  CandidateEvaluation,
  DisqualifiedCandidate,
  EmpiricalObservation,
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
  /** Which accounts can carry a request with `requireClientTools`. All of them when left out. */
  supportsClientTools?: (account: AccountRecord) => boolean;
  /** Minimum headroom fraction before session stickiness yields. */
  stickyBurstFloor?: number;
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
  const safeReserved =
    Number.isFinite(reservedFraction) && reservedFraction > 0 ? clamp(reservedFraction, 0, 1) : 0;

  const resetMs = Date.parse(window.resetsAt);
  const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
  if (rolledOver && safeReserved <= 0) {
    return {
      kind: window.kind,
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
 * Combines multi-horizon windows into a single spillover urgency score in [0, 1].
 */
export function computeAccountSpilloverUrgency(
  account: AccountRecord,
  nowMs = Date.now(),
  accountForecast?: AccountTrajectoryForecast,
  quotaReservations?: QuotaReservationBook,
): { score: number; metrics: WindowUrgencyMetric[] } {
  if (account.billingKind === "api_payg") {
    return { score: 0, metrics: [] };
  }
  if (account.billingKind === "local_free") {
    return { score: 0.2, metrics: [] };
  }

  const metrics = account.quota.windows.map((w) => {
    const resetMs = Date.parse(w.resetsAt);
    const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
    const reserved = quotaReservations
      ? quotaReservations.getReservedFraction(
          account.id,
          w.kind,
          nowMs,
          rolledOver ? resetMs : undefined,
        )
      : 0;
    return computeWindowUrgency(w, nowMs, accountForecast?.windows[w.kind], reserved);
  });
  if (metrics.length === 0) {
    return { score: 0.5, metrics: [] };
  }

  const longHorizon = metrics.filter(
    (m) =>
      m.kind === "weekly" || m.kind === "monthly" || m.kind === "credits" || m.kind === "daily",
  );
  const burst = metrics.find((m) => m.kind === "burst_5h");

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
 * Computes safety headroom across ALL active quota windows (`burst_5h`, `daily`,
 * `weekly`, `monthly`, `credits`) so exhaustion on any horizon disqualifies cleanly
 * and sticky affinity yields whenever the tightest active window drops below floor.
 */
export function computeBurstHeadroomScore(
  account: AccountRecord,
  weight: TaskWeight = "medium",
  nowMs = Date.now(),
  accountForecast?: AccountTrajectoryForecast,
  quotaReservations?: QuotaReservationBook,
): { score: number; exhausted: boolean; burstRemaining: number; reservedOnTightest?: number } {
  const needed = Object.hasOwn(TASK_WEIGHT_BURST_NEED, weight)
    ? TASK_WEIGHT_BURST_NEED[weight]
    : undefined;
  if (needed === undefined) {
    throw new Error(`Unsupported task weight: '${String(weight)}'`);
  }

  let minWindow = 1;
  let reservedOnTightest = 0;
  for (const w of account.quota.windows) {
    const resetMs = Date.parse(w.resetsAt);
    const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
    const baseRemaining = rolledOver
      ? 1
      : Number.isFinite(w.remainingFraction)
        ? clamp(w.remainingFraction, 0, 1)
        : 0;
    const reserved = quotaReservations
      ? quotaReservations.getReservedFraction(
          account.id,
          w.kind,
          nowMs,
          rolledOver ? resetMs : undefined,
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
  const burstForecast = accountForecast?.windows.burst_5h;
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
 * Providers where a subscription is at its limit right now, by reported cooldown or by a quota
 * window that has run out, mapped to that account. Empty when plan limits are not respected.
 */
export function findPlanLimitedProviders(
  pool: readonly AccountRecord[],
  nowMs: number,
  respectPlanLimits = respectPlanLimitsByDefault(),
): Map<ProviderKind, AccountRecord> {
  const limited = new Map<ProviderKind, AccountRecord>();
  if (!respectPlanLimits) return limited;
  for (const account of pool) {
    if (account.billingKind !== "subscription" || limited.has(account.provider)) continue;
    // "custom" is not one provider: two such accounts can belong to unrelated services.
    if (account.provider === "custom") continue;
    const health = effectiveHealthState(account, nowMs);
    if (health === "disabled") continue;
    const windowSpent = account.quota.windows.some(
      (w) => Date.parse(w.resetsAt) > nowMs && w.remainingFraction <= BURST_HARD_FLOOR,
    );
    if (health === "throttled_burst" || health === "throttled_weekly" || windowSpent) {
      limited.set(account.provider, account);
    }
  }
  return limited;
}

/** When the last plan limit at a provider ends, if known. */
function planLimitEndsAt(
  pool: readonly AccountRecord[],
  provider: ProviderKind,
  nowMs: number,
): string | undefined {
  const ends = pool
    .filter((a) => a.provider === provider && a.billingKind === "subscription")
    .filter((a) => a.health !== "disabled")
    .flatMap((a) => [
      ...a.quota.windows
        .filter((w) => w.remainingFraction <= BURST_HARD_FLOOR)
        .map((w) => Date.parse(w.resetsAt)),
      a.health === "throttled_burst" || a.health === "throttled_weekly"
        ? Date.parse(a.cooldownUntil ?? "")
        : 0,
    ])
    .filter((ms) => ms > nowMs);
  return ends.length > 0 ? new Date(Math.max(...ends)).toISOString() : undefined;
}

/**
 * True when an account that was already chosen must not be used after all: its own health changed,
 * or another subscription at its provider reached the plan limit in the meantime.
 */
export function isAccountUnavailable(
  account: AccountRecord,
  pool: readonly AccountRecord[],
  nowMs: number,
): boolean {
  if (UNAVAILABLE_HEALTH_STATES.has(effectiveHealthState(account, nowMs))) return true;
  return (
    account.billingKind === "subscription" &&
    findPlanLimitedProviders(pool, nowMs).has(account.provider)
  );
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
  const trustTier = request.trustTier ?? "private";
  const needZeroRetention = request.requireZeroDataRetention === true || trustTier === "regulated";

  const disqualified: DisqualifiedCandidate[] = [];
  const candidates: CandidateEvaluation[] = [];
  const planLimited = findPlanLimitedProviders(pool, nowMs, options.respectPlanLimits);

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

    const limitedBy =
      account.billingKind === "subscription" ? planLimited.get(account.provider) : undefined;
    // The account that ran out is reported as `burst_exhausted` below, not as its own sibling.
    if (limitedBy && limitedBy !== account) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "plan_limit_reached",
        detail: `${limitedBy.label} reached its ${account.provider} plan limit, so no other ${account.provider} subscription is used until it resets.`,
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
    const headroom = computeBurstHeadroomScore(
      account,
      weight,
      nowMs,
      accountForecast,
      options.quotaReservations,
    );
    if (headroom.exhausted) {
      const resNote =
        headroom.reservedOnTightest && headroom.reservedOnTightest > 0
          ? `, including ${(headroom.reservedOnTightest * 100).toFixed(1)}% reserved in-flight`
          : "";
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "burst_exhausted",
        detail: `Quota floor breached (remaining ${(headroom.burstRemaining * 100).toFixed(1)}%${resNote}).`,
      });
      continue;
    }

    const unsupported = new Set(account.unsupportedModels ?? []);
    const candidateModels = account.models.filter((m) => !unsupported.has(m));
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

    const spillover = computeAccountSpilloverUrgency(
      account,
      nowMs,
      accountForecast,
      options.quotaReservations,
    );
    const providerMult = options.providerHealthMultipliers?.[account.provider] ?? 1;
    const baseHealth =
      (healthState === "degraded" ? 0.6 : 1) *
      clamp(account.reliabilityScore, 0.1, 1) *
      providerMult;

    const isSticky =
      Boolean(request.stickyAccountId && request.stickyAccountId === account.id) &&
      headroom.burstRemaining >= stickyFloor;
    const isPreferredAccount = Boolean(
      request.preferredAccountId && request.preferredAccountId === account.id,
    );

    const longMetrics = spillover.metrics.filter(
      (m) =>
        m.kind === "weekly" || m.kind === "monthly" || m.kind === "credits" || m.kind === "daily",
    );
    const primaryUrgent =
      longMetrics.length > 0
        ? longMetrics.reduce((best, cur) => (cur.urgencyScore > best.urgencyScore ? cur : best))
        : undefined;

    for (const modelId of filteredModels) {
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
      const marginalCostPenalty = computeMarginalCostPenalty(account, spec);

      const totalScore = round4(
        weights.eval * evalScore +
          weights.spillover * spillover.score +
          weights.headroom * headroom.score +
          weights.affinity * cacheAffinity +
          weights.health * baseHealth -
          weights.cost * marginalCostPenalty +
          modelPreferenceBonus,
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
        reasons.push(
          `${Math.round(primaryUrgent.remainingFraction * 100)}% ${primaryUrgent.kind} quota resets in ${formatDurationShort(primaryUrgent.timeToResetMs)} (${primaryUrgent.paceRatio.toFixed(2)}x drain urgency${spilloverNote})`,
        );
      } else if (primaryUrgent && primaryUrgent.riskLevel === "conserve") {
        const exhaustNote =
          primaryUrgent.trajectoryState === "will_exhaust_early" &&
          primaryUrgent.projectedExhaustionHours !== null &&
          primaryUrgent.projectedExhaustionHours !== undefined
            ? `, burn trajectory ~${primaryUrgent.projectedExhaustionHours.toFixed(1)}h to exhaustion`
            : "";
        reasons.push(
          `conserving ${primaryUrgent.kind} pool (${Math.round(primaryUrgent.remainingFraction * 100)}% left, ${formatDurationShort(primaryUrgent.timeToResetMs)} until reset${exhaustNote})`,
        );
      }
      reasons.push(`eval(${request.taskClass})=${evalScore.toFixed(2)}`);
      if (isSticky) {
        reasons.push("warm prompt-cache affinity");
      }
      if (account.billingKind === "api_payg") {
        reasons.push(`PAYG fallback (~$${spec.paygBlendedCostPer1M}/1M)`);
      }

      candidates.push({
        accountId: account.id,
        accountLabel: account.label,
        provider: account.provider,
        family: spec.family,
        modelId,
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
  } else if (candidates.length > 0) {
    selected = candidates[0] ?? null;
    usedQualityFloorFallback = true;
  }

  const ordered =
    aboveFloor.length > 0
      ? [...aboveFloor, ...candidates.filter((c) => c.belowQualityFloor)]
      : candidates;

  let explanation: string;
  if (!selected) {
    // Names the provider, not the account: this text also reaches notes that sandboxes can read.
    const limits = [...planLimited.keys()].map((provider) => {
      const until = planLimitEndsAt(pool, provider, nowMs);
      return ` The ${provider} subscriptions are at a plan limit${until ? ` until ${until}` : ""}.`;
    });
    explanation = `No eligible account found for ${request.taskClass} (${disqualified.length} disqualified).${limits.join("")}`;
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
    const primaryLong =
      longWindows.length > 0
        ? longWindows.reduce((best, cur) => (cur.urgencyScore > best.urgencyScore ? cur : best))
        : undefined;

    if (primaryLong) {
      if (primaryLong.kind === "weekly" || primaryLong.kind === "monthly") {
        weeklyRemainings.push(primaryLong.remainingFraction * 100);
      }
      if (
        (state === "healthy" || state === "degraded") &&
        !(account.billingKind === "subscription" && planLimited.has(account.provider)) &&
        (primaryLong.riskLevel === "critical" || primaryLong.riskLevel === "high")
      ) {
        urgentDrainAccounts.push({
          accountId: account.id,
          label: account.label,
          provider: account.provider,
          remainingPercent: Math.round(primaryLong.remainingFraction * 100),
          timeToResetHours: round4(primaryLong.timeToResetMs / 3_600_000),
          paceRatio: primaryLong.paceRatio,
          urgencyScore: primaryLong.urgencyScore,
        });
      }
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
