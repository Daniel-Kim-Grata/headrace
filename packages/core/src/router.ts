import { computeEvalScore, lookupModelSpec } from "./benchmarks.js";
import type {
  AccountHealthState,
  AccountRecord,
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
  TaskWeight,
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
  /** Provider-wide outage health multipliers in [0.1, 1.0]. */
  providerHealthMultipliers?: Partial<Record<ProviderKind, number>>;
  /** Minimum burst remaining fraction before session stickiness yields. */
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

const UNAVAILABLE_STATES: ReadonlySet<AccountHealthState> = new Set([
  "disabled",
  "auth_expired",
  "circuit_open",
  "throttled_burst",
  "throttled_weekly",
]);

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Computes spillover pressure and drain urgency for a single quota window.
 *
 * Example:
 * - 100% remaining on a 7-day weekly window resetting in 3 days:
 *   timeRemainingFraction = 3/7 = 0.4286 -> paceRatio = 2.33x -> urgencyScore ~ 0.95 (critical!)
 * - 100% remaining on a fresh 7-day window resetting in 6.8 days:
 *   timeRemainingFraction = 0.971 -> paceRatio = 1.03x -> urgencyScore ~ 0.52 (normal)
 * - 30% remaining with 5 days left:
 *   timeRemainingFraction = 0.714 -> paceRatio = 0.42x -> urgencyScore ~ 0.19 (conserve)
 */
export function computeWindowUrgency(window: QuotaWindow, nowMs = Date.now()): WindowUrgencyMetric {
  const remainingFraction = clamp(window.remainingFraction, 0, 1);
  const resetMs = Date.parse(window.resetsAt);
  const durationMs = Math.max(1, window.windowDurationMs);
  const timeToResetMs = Number.isFinite(resetMs) ? Math.max(0, resetMs - nowMs) : durationMs;
  const rawTimeFraction = clamp(timeToResetMs / durationMs, 0, 1);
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
    };
  }

  const paceRatio = remainingFraction / timeRemainingFraction;
  const surplusFraction = Math.max(0, remainingFraction - rawTimeFraction);
  const logLogistic = 0.5 + 0.5 * Math.tanh(LOGISTIC_SLOPE * Math.log(Math.max(paceRatio, 0.01)));
  const urgencyScore = clamp(logLogistic + 0.25 * surplusFraction, 0, 1);

  let riskLevel: WindowUrgencyMetric["riskLevel"] = "normal";
  if (paceRatio >= 1.85 && surplusFraction >= 0.25) {
    riskLevel = "critical";
  } else if (paceRatio >= 1.25 && surplusFraction >= 0.1) {
    riskLevel = "high";
  } else if (paceRatio < 0.7) {
    riskLevel = "conserve";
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
  };
}

/**
 * Combines multi-horizon windows into a single spillover urgency score in [0, 1].
 * Long-horizon resetting windows (weekly / monthly / expiring credits) dominate;
 * near-reset burst windows contribute an extra push so near-expiring burst capacity isn't wasted.
 */
export function computeAccountSpilloverUrgency(
  account: AccountRecord,
  nowMs = Date.now(),
): { score: number; metrics: WindowUrgencyMetric[] } {
  if (account.billingKind === "api_payg") {
    return { score: 0, metrics: [] };
  }
  if (account.billingKind === "local_free") {
    return { score: 0.2, metrics: [] };
  }

  const metrics = account.quota.windows.map((w) => computeWindowUrgency(w, nowMs));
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

export function computeBurstHeadroomScore(
  account: AccountRecord,
  weight: TaskWeight = "medium",
  nowMs = Date.now(),
): { score: number; exhausted: boolean; burstRemaining: number } {
  const burst = account.quota.windows.find((w) => w.kind === "burst_5h");
  const weekly = account.quota.windows.find((w) => w.kind === "weekly");

  // If a window's reset timestamp has already passed, treat it as freshly reset.
  const effectiveRemaining = (w: QuotaWindow | undefined): number => {
    if (!w) return 1;
    const resetMs = Date.parse(w.resetsAt);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return 1;
    return clamp(w.remainingFraction, 0, 1);
  };

  const burstRemaining = effectiveRemaining(burst);
  const weeklyRemaining = effectiveRemaining(weekly);

  if (burstRemaining <= BURST_HARD_FLOOR || weeklyRemaining <= BURST_HARD_FLOOR) {
    return { score: 0, exhausted: true, burstRemaining: Math.min(burstRemaining, weeklyRemaining) };
  }

  const needed = TASK_WEIGHT_BURST_NEED[weight];
  const minWindow = Math.min(burstRemaining, weeklyRemaining);

  // Smooth headroom curve: full credit once remaining >= 2.5x estimated task consumption.
  const ratio = minWindow / (needed * 2.5);
  const concurrencyFactor =
    account.maxConcurrency > 0 ? 1 - 0.15 * (account.activeTasks / account.maxConcurrency) : 1;

  return {
    score: round4(clamp(Math.min(1, ratio) * concurrencyFactor, 0, 1)),
    exhausted: false,
    burstRemaining,
  };
}

function effectiveHealthState(account: AccountRecord, nowMs: number): AccountHealthState {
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

function computeMarginalCostPenalty(account: AccountRecord, model: ModelSpec): number {
  if (account.billingKind === "subscription" || account.billingKind === "local_free") {
    return 0;
  }
  if (account.billingKind === "prepaid_credits") {
    return clamp(model.paygBlendedCostPer1M / 60, 0, 0.35);
  }
  // api_payg normalized against expensive frontier models (~$25/1M blended).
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
  const weights: RoutingWeights = {
    ...ROUTING_PRESETS[preset],
    ...request.customWeights,
  };
  const weight: TaskWeight = request.weight ?? "medium";
  const stickyFloor = options.stickyBurstFloor ?? STICKY_DEFAULT_FLOOR;
  const requiredCaps = request.requiredCapabilities ?? [];
  const excludedAccounts = new Set(request.excludeAccountIds ?? []);
  const excludedFamilies = new Set(request.excludeFamilies ?? []);
  const trustTier = request.trustTier ?? "private";
  const needZeroRetention = request.requireZeroDataRetention === true || trustTier === "regulated";

  const disqualified: DisqualifiedCandidate[] = [];
  const candidates: CandidateEvaluation[] = [];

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

    const healthState = effectiveHealthState(account, nowMs);
    if (UNAVAILABLE_STATES.has(healthState)) {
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

    const headroom = computeBurstHeadroomScore(account, weight, nowMs);
    if (headroom.exhausted) {
      disqualified.push({
        accountId: account.id,
        accountLabel: account.label,
        reasonCode: "burst_exhausted",
        detail: `Quota floor breached (remaining ${(headroom.burstRemaining * 100).toFixed(1)}%).`,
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

    const spillover = computeAccountSpilloverUrgency(account, nowMs);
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
        computeEvalScore(modelId, request.taskClass, options.observations ?? []),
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
      const primaryUrgent = spillover.metrics.find(
        (m) => m.kind === "weekly" || m.kind === "monthly" || m.kind === "credits",
      );
      if (
        primaryUrgent &&
        (primaryUrgent.riskLevel === "critical" || primaryUrgent.riskLevel === "high")
      ) {
        reasons.push(
          `${Math.round(primaryUrgent.remainingFraction * 100)}% ${primaryUrgent.kind} quota resets in ${formatDurationShort(primaryUrgent.timeToResetMs)} (${primaryUrgent.paceRatio.toFixed(2)}x drain urgency)`,
        );
      } else if (primaryUrgent && primaryUrgent.riskLevel === "conserve") {
        reasons.push(
          `conserving ${primaryUrgent.kind} pool (${Math.round(primaryUrgent.remainingFraction * 100)}% left, ${formatDurationShort(primaryUrgent.timeToResetMs)} until reset)`,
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
    explanation = `No eligible account found for ${request.taskClass} (${disqualified.length} disqualified).`;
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
): PoolSpilloverSummary {
  let healthyAccounts = 0;
  let degradedAccounts = 0;
  let throttledAccounts = 0;
  let authExpiredAccounts = 0;
  const urgentDrainAccounts: PoolSpilloverSummary["urgentDrainAccounts"] = [];
  const weeklyRemainings: number[] = [];

  for (const account of pool) {
    const state = effectiveHealthState(account, nowMs);
    if (state === "healthy") healthyAccounts += 1;
    else if (state === "degraded") degradedAccounts += 1;
    else if (state === "throttled_burst" || state === "throttled_weekly") throttledAccounts += 1;
    else if (state === "auth_expired") authExpiredAccounts += 1;

    const spillover = computeAccountSpilloverUrgency(account, nowMs);
    const weekly = spillover.metrics.find((m) => m.kind === "weekly" || m.kind === "monthly");
    if (weekly) {
      weeklyRemainings.push(weekly.remainingFraction * 100);
      if (
        (state === "healthy" || state === "degraded") &&
        (weekly.riskLevel === "critical" || weekly.riskLevel === "high")
      ) {
        urgentDrainAccounts.push({
          accountId: account.id,
          label: account.label,
          provider: account.provider,
          remainingPercent: Math.round(weekly.remainingFraction * 100),
          timeToResetHours: round4(weekly.timeToResetMs / 3_600_000),
          paceRatio: weekly.paceRatio,
          urgencyScore: weekly.urgencyScore,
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
