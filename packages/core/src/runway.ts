import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import { normalizePlanGroup } from "./poolOps.js";
import {
  filterWindowsForPool,
  getQuotaWindowDurationMs,
  normalizePoolId,
  quotaWindowKey,
  resolveModelQuotaPool,
} from "./quotaWindow.js";
import { mergeRepoUsageBreakdowns, sanitizeSafeRepoName } from "./repoAttribution.js";
import {
  type PlanLimitScopeKey,
  effectiveHealthState,
  findPlanLimitedProviders,
  resolvePlanLimitScopeKey,
} from "./router.js";
import type {
  AccountHealthState,
  AccountQuotaPoolConfig,
  AccountRecord,
  AccountRunwayForecast,
  AccountTrajectoryForecast,
  ActiveSessionRecord,
  AdapterKind,
  LocalProviderTelemetry,
  LocalTelemetrySnapshot,
  LocalUsageBreakdown,
  OllamaLoadedModelInfo,
  PoolRunwayReport,
  ProviderKind,
  QuotaWindow,
  QuotaWindowKind,
  QuotaWindowRunway,
  RepoUsageBreakdown,
  RunwayPaceStatus,
  SpilloverLedgerSummary,
  StalledSessionRecord,
  WindowTrajectoryForecast,
} from "./types.js";

const HOUR_MS = 3_600_000;
const EXHAUSTED_REMAINING_FLOOR = 0.02;
const MIN_BURN_RATE_EPS = 1e-6;
const DEFAULT_WINDOW_HOURS = 24;

const LONG_HORIZON_KIND_PRIORITY: Record<QuotaWindowKind, number> = {
  weekly: 0,
  monthly: 1,
  credits: 2,
  daily: 3,
  burst_5h: 4,
};

const PACE_STATUS_SEVERITY: Record<RunwayPaceStatus, number> = {
  exhausted: 3,
  burning_fast: 2,
  surplus_expiring: 1,
  on_pace: 0,
};

const ENTRY_SORT_RANK: Record<RunwayPaceStatus, number> = {
  exhausted: 0,
  burning_fast: 1,
  surplus_expiring: 2,
  on_pace: 3,
};

export interface ComputeWindowRunwayOptions {
  nowMs?: number;
  trajectory?: WindowTrajectoryForecast;
  recentTurns?: number;
  usageWindowHours?: number;
  accountHealth?: AccountHealthState;
}

export interface ComputePoolRunwayOptions {
  accounts: readonly AccountRecord[];
  telemetry?: LocalTelemetrySnapshot;
  trajectories?: Record<string, AccountTrajectoryForecast>;
  windowHours?: number;
  nowMs?: number;
}

export interface UsageProviderBucket {
  provider: ProviderKind;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalLocalTokens: number;
  turns: number;
  estimatedCostUsd: number;
  ledgerRequests: number;
  ledgerTokens: number;
  rescuedRequests: number;
  rescuedTokens: number;
  estimatedAvoidedPaygUsd: number;
  estimatedRescuedSpilloverUsd: number;
}

export interface UsageReportLiveQuota {
  accountId: string;
  label: string;
  provider: ProviderKind;
  adapterKind: AdapterKind;
  installed: boolean;
  authenticated: boolean;
  planTier?: string;
  subscriptionType?: string;
  quotaPools?: Record<string, AccountQuotaPoolConfig>;
  windows: QuotaWindow[];
  models: string[];
}

export interface UsageReportPayload {
  capturedAt: string;
  windowHours: number;
  totals: {
    inputTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    totalLocalTokens: number;
    localEstimatedCostUsd: number;
    ledgerEntryCount: number;
    ledgerTotalTokens: number;
    ledgerRescuedRequests: number;
    ledgerRescuedTokens: number;
    estimatedAvoidedPaygUsd: number;
    estimatedRescuedSpilloverUsd: number;
  };
  byProvider: UsageProviderBucket[];
  byModel: LocalUsageBreakdown[];
  byRepo: RepoUsageBreakdown[];
  spilloverSavings: SpilloverLedgerSummary;
  liveQuotas: UsageReportLiveQuota[];
  activeSessions: ActiveSessionRecord[];
  stalledSessions: StalledSessionRecord[];
  ollamaLoadedModels: OllamaLoadedModelInfo[];
  advisories: string[];
  runway: PoolRunwayReport;
}

export interface BuildUsageReportPayloadParams {
  safeTelemetry: LocalTelemetrySnapshot;
  savings: SpilloverLedgerSummary;
  runway: PoolRunwayReport;
  windowHours: number;
  providerFilter?: ProviderKind;
  repoFilter?: string;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function round6(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

function normalizeLabelKey(raw: string): string {
  return scrubSensitiveTelemetryText(raw).trim().toLowerCase();
}

function formatHoursShort(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "0m";
  if (hours < 1) {
    return `${Math.max(1, Math.round(hours * 60))}m`;
  }
  if (hours < 48) {
    return `${hours.toFixed(1)}h`;
  }
  return `${(hours / 24).toFixed(1)}d`;
}

function formatWindowKindLabel(kind?: QuotaWindowKind): string {
  switch (kind) {
    case "burst_5h":
      return "5h burst";
    case "daily":
      return "daily";
    case "weekly":
      return "weekly";
    case "monthly":
      return "monthly";
    case "credits":
      return "credits";
    default:
      return "quota";
  }
}

function formatEntryDisplayName(entry: {
  label: string;
  poolId?: string;
  poolLabel?: string;
}): string {
  if (entry.poolLabel && entry.poolLabel !== entry.label) {
    return `${entry.label} (${entry.poolLabel})`;
  }
  if (entry.poolId) {
    return `${entry.label} (${entry.poolId})`;
  }
  return entry.label;
}

function sanitizeRunwayText(raw: string, homeDir?: string): string {
  if (typeof raw !== "string" || !raw) return "";
  return scrubSensitiveTelemetryText(redactLocalPathsInTelemetryText(raw, homeDir));
}

function isWindowThrottledByHealth(
  kind: QuotaWindowKind,
  accountHealth?: AccountHealthState,
): boolean {
  if (accountHealth === "throttled_weekly") return true;
  if (accountHealth === "throttled_burst") return kind === "burst_5h";
  return false;
}

/**
 * Computes burn rate, exhaustion runway, projected leftover quota at reset,
 * and pace classification for a single quota window.
 */
export function computeWindowRunway(
  window: QuotaWindow,
  options: ComputeWindowRunwayOptions = {},
): QuotaWindowRunway {
  const nowMs = options.nowMs ?? Date.now();
  const durationMs = getQuotaWindowDurationMs(window);
  const durationHoursRaw = durationMs / HOUR_MS;
  const windowDurationHours = round2(durationHoursRaw);
  const poolId = normalizePoolId(window.poolId);
  const resetMs = Date.parse(window.resetsAt);
  const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
  const throttledByHealth = isWindowThrottledByHealth(window.kind, options.accountHealth);

  if (rolledOver) {
    if (throttledByHealth) {
      const remainingFraction = clamp01(window.remainingFraction);
      return {
        kind: window.kind,
        ...(poolId ? { poolId } : {}),
        remainingFraction: round4(remainingFraction),
        remainingPercent: Math.round(remainingFraction * 100),
        resetsAt: window.resetsAt,
        hoursUntilReset: 0,
        windowDurationHours,
        burnRateFractionPerHour: 0,
        burnRateSource: "idle",
        projectedHoursToExhaustion: 0,
        projectedRemainingAtReset: 0,
        paceRatio: 0,
        paceStatus: "exhausted",
      };
    }
    return {
      kind: window.kind,
      ...(poolId ? { poolId } : {}),
      remainingFraction: 1,
      remainingPercent: 100,
      resetsAt: window.resetsAt,
      hoursUntilReset: windowDurationHours,
      windowDurationHours,
      burnRateFractionPerHour: 0,
      burnRateSource: "idle",
      projectedHoursToExhaustion: null,
      projectedRemainingAtReset: 1,
      paceRatio: 1,
      paceStatus: "on_pace",
    };
  }

  const remainingFraction = clamp01(window.remainingFraction);
  const remainingPercent = Math.round(remainingFraction * 100);
  const hoursUntilResetRaw = Number.isFinite(resetMs)
    ? Math.max(0, (resetMs - nowMs) / HOUR_MS)
    : durationHoursRaw;
  const hoursUntilReset = round2(hoursUntilResetRaw);
  const timeRemainingFraction =
    durationHoursRaw > 0 ? clamp01(hoursUntilResetRaw / durationHoursRaw) : 0;
  const elapsedHours = Math.max(0, durationHoursRaw - hoursUntilResetRaw);
  const usedFraction = clamp01(1 - remainingFraction);

  let burnRate = 0;
  let burnRateSource: QuotaWindowRunway["burnRateSource"] = "idle";
  if (
    options.trajectory &&
    options.trajectory.sampleCount >= 2 &&
    Number.isFinite(options.trajectory.burnRateFractionPerHour) &&
    options.trajectory.burnRateFractionPerHour > MIN_BURN_RATE_EPS
  ) {
    burnRate = Math.max(0, options.trajectory.burnRateFractionPerHour);
    burnRateSource = "trajectory";
  } else if (elapsedHours >= 0.25 && usedFraction > 0.01) {
    let rawRate = usedFraction / elapsedHours;
    if (options.recentTurns === 0 && (options.usageWindowHours ?? 0) >= 24 && elapsedHours > 24) {
      rawRate *= 0.5;
    }
    if (Number.isFinite(rawRate) && rawRate > MIN_BURN_RATE_EPS) {
      burnRate = rawRate;
      burnRateSource = "window_elapsed";
    }
  }

  const paceRatioRaw =
    timeRemainingFraction > 0.001
      ? remainingFraction / timeRemainingFraction
      : remainingFraction > 0
        ? 10
        : 0;

  const exhausted = remainingFraction <= EXHAUSTED_REMAINING_FLOOR || throttledByHealth;

  if (exhausted) {
    return {
      kind: window.kind,
      ...(poolId ? { poolId } : {}),
      remainingFraction: round4(remainingFraction),
      remainingPercent,
      resetsAt: window.resetsAt,
      hoursUntilReset,
      windowDurationHours,
      burnRateFractionPerHour: round6(burnRate),
      burnRateSource,
      projectedHoursToExhaustion: 0,
      projectedRemainingAtReset: 0,
      paceRatio: round2(paceRatioRaw),
      paceStatus: "exhausted",
    };
  }

  const projectedHoursToExhaustionRaw =
    burnRate > MIN_BURN_RATE_EPS ? remainingFraction / burnRate : null;
  const projectedHoursToExhaustion =
    projectedHoursToExhaustionRaw !== null ? round2(projectedHoursToExhaustionRaw) : null;
  const projectedRemainingAtResetRaw = clamp01(remainingFraction - burnRate * hoursUntilResetRaw);

  let paceStatus: RunwayPaceStatus = "on_pace";
  if (
    (projectedHoursToExhaustionRaw !== null &&
      projectedHoursToExhaustionRaw < hoursUntilResetRaw * 0.85) ||
    (paceRatioRaw < 0.7 && remainingFraction < 0.45)
  ) {
    paceStatus = "burning_fast";
  } else if (
    (projectedRemainingAtResetRaw >= 0.2 &&
      hoursUntilResetRaw <= Math.min(durationHoursRaw * 0.65, 72)) ||
    (paceRatioRaw >= 1.3 && remainingFraction >= 0.25)
  ) {
    paceStatus = "surplus_expiring";
  }

  return {
    kind: window.kind,
    ...(poolId ? { poolId } : {}),
    remainingFraction: round4(remainingFraction),
    remainingPercent,
    resetsAt: window.resetsAt,
    hoursUntilReset,
    windowDurationHours,
    burnRateFractionPerHour: round6(burnRate),
    burnRateSource,
    projectedHoursToExhaustion,
    projectedRemainingAtReset: round4(projectedRemainingAtResetRaw),
    paceRatio: round2(paceRatioRaw),
    paceStatus,
  };
}

function compareWindowRunwaysForPrimary(a: QuotaWindowRunway, b: QuotaWindowRunway): number {
  const sevDiff = PACE_STATUS_SEVERITY[b.paceStatus] - PACE_STATUS_SEVERITY[a.paceStatus];
  if (sevDiff !== 0) return sevDiff;

  if (a.paceStatus === "exhausted" || a.paceStatus === "burning_fast") {
    if (a.remainingFraction !== b.remainingFraction) {
      return a.remainingFraction - b.remainingFraction;
    }
    const aExh = a.projectedHoursToExhaustion ?? Number.POSITIVE_INFINITY;
    const bExh = b.projectedHoursToExhaustion ?? Number.POSITIVE_INFINITY;
    if (aExh !== bExh) return aExh - bExh;
  } else if (a.paceStatus === "surplus_expiring") {
    if (b.projectedRemainingAtReset !== a.projectedRemainingAtReset) {
      return b.projectedRemainingAtReset - a.projectedRemainingAtReset;
    }
    if (a.hoursUntilReset !== b.hoursUntilReset) {
      return a.hoursUntilReset - b.hoursUntilReset;
    }
  }

  const kindDiff = LONG_HORIZON_KIND_PRIORITY[a.kind] - LONG_HORIZON_KIND_PRIORITY[b.kind];
  if (kindDiff !== 0) return kindDiff;
  return a.hoursUntilReset - b.hoursUntilReset;
}

function selectPrimaryWindowRunway(
  windows: readonly QuotaWindowRunway[],
): QuotaWindowRunway | undefined {
  if (windows.length === 0) return undefined;
  const longHorizon = windows.filter((w) => w.kind !== "burst_5h");
  const burstWindows = windows.filter((w) => w.kind === "burst_5h");

  const bestLong =
    longHorizon.length > 0 ? [...longHorizon].sort(compareWindowRunwaysForPrimary)[0] : undefined;
  const bestBurst =
    burstWindows.length > 0 ? [...burstWindows].sort(compareWindowRunwaysForPrimary)[0] : undefined;

  if (bestLong && bestBurst) {
    if (bestBurst.paceStatus === "exhausted" && bestLong.paceStatus !== "exhausted") {
      return bestBurst;
    }
    if (
      (bestBurst.paceStatus === "exhausted" || bestBurst.paceStatus === "burning_fast") &&
      bestLong.paceStatus === "on_pace"
    ) {
      return bestBurst;
    }
    return bestLong;
  }

  return bestLong ?? bestBurst;
}

function matchesProviderTelemetryToAccount(
  account: AccountRecord,
  providerTelemetry: LocalProviderTelemetry,
): boolean {
  if (account.id === providerTelemetry.accountId) return true;
  if (account.provider !== providerTelemetry.provider) return false;
  if (
    account.adapterKind &&
    account.adapterKind === providerTelemetry.adapterKind &&
    ((providerTelemetry.configDir && account.configDir === providerTelemetry.configDir) ||
      (providerTelemetry.useHostHome === true && account.useHostHome === true))
  ) {
    return true;
  }
  const accNorm = normalizeLabelKey(account.label);
  const provNorm = normalizeLabelKey(providerTelemetry.label);
  return accNorm.length > 0 && accNorm === provNorm;
}

function buildVirtualDiscoveredAccount(
  providerTelemetry: LocalProviderTelemetry,
  capturedAt: string,
): AccountRecord {
  const safeLabel =
    scrubSensitiveTelemetryText(providerTelemetry.label) || providerTelemetry.accountId;
  const safePlanGroup = normalizePlanGroup(providerTelemetry.planGroup);
  return {
    id: providerTelemetry.accountId,
    label: safeLabel,
    provider: providerTelemetry.provider,
    planName: providerTelemetry.planTier ?? providerTelemetry.subscriptionType ?? "discovered",
    ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
    billingKind: providerTelemetry.provider === "local" ? "local_free" : "subscription",
    adapterKind: providerTelemetry.adapterKind,
    ...(providerTelemetry.quotaPools ? { quotaPools: providerTelemetry.quotaPools } : {}),
    models: [...providerTelemetry.models],
    maxConcurrency: 2,
    activeTasks: 0,
    zeroDataRetention: false,
    allowedTrustTiers: ["public", "private"],
    health: "healthy",
    reliabilityScore: 0.95,
    quota: {
      capturedAt,
      source: "local_telemetry",
      windows: providerTelemetry.windows.map((w) => ({ ...w })),
    },
  };
}

function collectExpansionPoolIds(
  account: AccountRecord,
  windows: readonly QuotaWindow[],
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  if (account.quotaPools && typeof account.quotaPools === "object") {
    for (const rawKey of Object.keys(account.quotaPools)) {
      const safe = normalizePoolId(rawKey);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        ids.push(safe);
      }
    }
  }
  for (const w of windows) {
    const safe = normalizePoolId(w.poolId);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      ids.push(safe);
    }
  }
  return ids;
}

function sumRecentUsage(
  usageRows: readonly LocalUsageBreakdown[],
  account: AccountRecord,
  matchedProvider: LocalProviderTelemetry | undefined,
  providerAccountCount: number,
  poolId: string | undefined,
  windowHours: number,
): AccountRunwayForecast["recentUsage"] {
  const accIdLower = account.id.trim().toLowerCase();
  const accLabelNorm = normalizeLabelKey(account.label);
  const provIdLower = matchedProvider?.accountId.trim().toLowerCase();
  const provLabelNorm = matchedProvider ? normalizeLabelKey(matchedProvider.label) : "";

  let turns = 0;
  let totalTokens = 0;
  let estimatedCostUsd = 0;

  for (const row of usageRows) {
    if (row.provider !== account.provider) continue;
    const rowLabelNorm = normalizeLabelKey(row.accountLabel);
    const matchesAccount =
      rowLabelNorm === accLabelNorm ||
      rowLabelNorm === accIdLower ||
      (provLabelNorm.length > 0 && rowLabelNorm === provLabelNorm) ||
      (provIdLower !== undefined && rowLabelNorm === provIdLower) ||
      providerAccountCount === 1;

    if (!matchesAccount) continue;

    if (poolId !== undefined) {
      const resolvedPool = resolveModelQuotaPool(account, row.model);
      if (resolvedPool !== poolId) continue;
    }

    turns += row.turns;
    totalTokens +=
      row.inputTokens +
      row.outputTokens +
      (row.thinkingTokens ?? 0) +
      (row.cacheReadTokens ?? 0) +
      (row.cacheCreationTokens ?? 0);
    estimatedCostUsd += row.estimatedCostUsd;
  }

  const safeWindowHours = windowHours > 0 ? windowHours : DEFAULT_WINDOW_HOURS;
  const roundedCost = round4(estimatedCostUsd);
  return {
    windowHours: safeWindowHours,
    turns,
    totalTokens,
    estimatedCostUsd: roundedCost,
    tokensPerHour: round2(totalTokens / safeWindowHours),
    usdPerHour: round4(roundedCost / safeWindowHours),
  };
}

interface InternalRunwayEntry {
  account: AccountRecord;
  entry: AccountRunwayForecast;
  planScopeKey: PlanLimitScopeKey;
  basePlanScopeKey: PlanLimitScopeKey;
  hasRunnableModels: boolean;
}

function isEntryPlanLimited(
  item: InternalRunwayEntry,
  planLimited: ReadonlyMap<PlanLimitScopeKey, AccountRecord>,
): boolean {
  if (item.account.billingKind !== "subscription") return false;
  if (planLimited.has(item.basePlanScopeKey)) return true;
  if (item.entry.poolId && planLimited.has(item.planScopeKey)) return true;
  return false;
}

function formatShiftTargetId(entry: Pick<AccountRunwayForecast, "accountId" | "poolId">): string {
  return entry.poolId ? `${entry.accountId}:${entry.poolId}` : entry.accountId;
}

function buildRecommendedAction(
  entry: AccountRunwayForecast,
  shiftTargetLabels: readonly string[],
  hasRunnableModels = true,
): string {
  if (entry.health === "disabled") {
    return "Account disabled; re-enable to restore routing capacity.";
  }
  if (entry.health === "auth_expired" || entry.health === "auth_refreshing") {
    return "Authentication expired; re-authenticate account to restore capacity.";
  }
  if (entry.health === "circuit_open") {
    return "Circuit open after upstream errors; wait for cooldown or reset account health.";
  }

  const winLabel = formatWindowKindLabel(entry.primaryWindowKind);

  if (entry.paceStatus === "exhausted") {
    const resetClause =
      entry.hoursUntilReset !== null
        ? ` (${winLabel} resets in ${formatHoursShort(entry.hoursUntilReset)})`
        : "";
    const shiftClause =
      shiftTargetLabels.length > 0
        ? `; shift traffic to ${shiftTargetLabels.join(", ")}`
        : "; wait for reset or route to fallback capacity";
    return `Exhausted${resetClause}${shiftClause}.`;
  }

  if (entry.paceStatus === "burning_fast") {
    const runwayClause =
      entry.projectedHoursToExhaustion !== null && entry.hoursUntilReset !== null
        ? ` (~${formatHoursShort(entry.projectedHoursToExhaustion)} runway vs ${formatHoursShort(entry.hoursUntilReset)} to ${winLabel} reset)`
        : entry.remainingFraction !== null
          ? ` (${Math.round(entry.remainingFraction * 100)}% ${winLabel} left)`
          : "";
    const shiftClause =
      shiftTargetLabels.length > 0
        ? `; shift workload to ${shiftTargetLabels.join(", ")}`
        : "; conserve heavy tasks until reset";
    return `Burning fast${runwayClause}${shiftClause}.`;
  }

  if (entry.paceStatus === "surplus_expiring") {
    const pctLeft =
      entry.remainingFraction !== null
        ? `${Math.round(entry.remainingFraction * 100)}%`
        : "surplus";
    const resetClause =
      entry.hoursUntilReset !== null ? ` in ${formatHoursShort(entry.hoursUntilReset)}` : "";
    const unusedClause =
      entry.projectedRemainingAtReset !== null
        ? ` (~${Math.round(entry.projectedRemainingAtReset * 100)}% projected unused)`
        : "";
    return `Surplus expiring: ${pctLeft} ${winLabel} resets${resetClause}${unusedClause}; drain first with headrace/drain_first.`;
  }

  if (
    entry.primaryWindowKind &&
    entry.remainingFraction !== null &&
    entry.hoursUntilReset !== null
  ) {
    return `On pace (${Math.round(entry.remainingFraction * 100)}% ${winLabel} remaining, resets in ${formatHoursShort(entry.hoursUntilReset)}).`;
  }
  if (entry.billingKind === "api_payg") {
    return "Pay-as-you-go fallback ready (billed per token).";
  }
  if (entry.billingKind === "local_free") {
    return hasRunnableModels
      ? "Local free capacity ready (no vendor quota limit)."
      : "No local models installed; pull a model to enable local fallback capacity.";
  }
  return "On pace (no active quota window reported).";
}

function summarizeRunwayEntries(
  entries: readonly AccountRunwayForecast[],
): PoolRunwayReport["summary"] {
  let surplusExpiringCount = 0;
  let onPaceCount = 0;
  let burningFastCount = 0;
  let exhaustedCount = 0;

  let firstExhausted: AccountRunwayForecast | undefined;
  let firstBurningFast: AccountRunwayForecast | undefined;
  let firstSurplus: AccountRunwayForecast | undefined;

  for (const e of entries) {
    switch (e.paceStatus) {
      case "exhausted":
        exhaustedCount += 1;
        if (!firstExhausted) firstExhausted = e;
        break;
      case "burning_fast":
        burningFastCount += 1;
        if (!firstBurningFast) firstBurningFast = e;
        break;
      case "surplus_expiring":
        surplusExpiringCount += 1;
        if (!firstSurplus) firstSurplus = e;
        break;
      default:
        onPaceCount += 1;
        break;
    }
  }

  const topEntry = firstExhausted ?? firstBurningFast ?? firstSurplus;
  const topAction = topEntry
    ? `${formatEntryDisplayName(topEntry)}: ${topEntry.recommendedAction}`
    : null;

  return {
    surplusExpiringCount,
    onPaceCount,
    burningFastCount,
    exhaustedCount,
    topAction,
  };
}

/**
 * Computes a pool-wide quota runway forecast across all configured accounts (expanding
 * dual-pool accounts into per-pool entries) plus any discovered authenticated local
 * providers from `telemetry.providers` not yet present in `accounts`.
 */
export function computePoolRunwayReport(options: ComputePoolRunwayOptions): PoolRunwayReport {
  const nowMs = options.nowMs ?? Date.now();
  const capturedAt = new Date(nowMs).toISOString();
  const windowHours =
    typeof options.windowHours === "number" &&
    Number.isFinite(options.windowHours) &&
    options.windowHours > 0
      ? options.windowHours
      : DEFAULT_WINDOW_HOURS;

  const telemetry = options.telemetry;
  const telemetryProviders = telemetry?.providers ?? [];
  const usageRows =
    telemetry && telemetry.usageByModel.length > 0
      ? telemetry.usageByModel
      : telemetryProviders.flatMap((p) => p.usage);

  const matchedProviderByAccountId = new Map<string, LocalProviderTelemetry>();
  const matchedProviderIndices = new Set<number>();

  for (const account of options.accounts) {
    for (let i = 0; i < telemetryProviders.length; i += 1) {
      if (matchedProviderIndices.has(i)) continue;
      const prov = telemetryProviders[i];
      if (prov && matchesProviderTelemetryToAccount(account, prov)) {
        matchedProviderByAccountId.set(account.id, prov);
        matchedProviderIndices.add(i);
        break;
      }
    }
  }

  const allAccounts: AccountRecord[] = [...options.accounts];
  for (let i = 0; i < telemetryProviders.length; i += 1) {
    if (matchedProviderIndices.has(i)) continue;
    const prov = telemetryProviders[i];
    if (!prov || !prov.authenticated) continue;
    const virtualAcc = buildVirtualDiscoveredAccount(prov, telemetry?.capturedAt ?? capturedAt);
    allAccounts.push(virtualAcc);
    matchedProviderByAccountId.set(virtualAcc.id, prov);
  }

  const accountsPerProvider = new Map<ProviderKind, number>();
  for (const acc of allAccounts) {
    accountsPerProvider.set(acc.provider, (accountsPerProvider.get(acc.provider) ?? 0) + 1);
  }

  const planLimited = findPlanLimitedProviders(allAccounts, nowMs);
  const internalEntries: InternalRunwayEntry[] = [];

  for (const account of allAccounts) {
    const matchedProv = matchedProviderByAccountId.get(account.id);
    const providerAccountCount = accountsPerProvider.get(account.provider) ?? 1;
    const health = effectiveHealthState(account, nowMs);
    const effectiveWindows =
      account.quota.windows.length > 0 ? account.quota.windows : (matchedProv?.windows ?? []);
    const expansionPools = collectExpansionPoolIds(account, effectiveWindows);
    const accountTraj = options.trajectories?.[account.id];
    const safePlanGroup = normalizePlanGroup(account.planGroup);
    const safeLabel = scrubSensitiveTelemetryText(account.label) || account.id;
    const basePlanScopeKey = resolvePlanLimitScopeKey(account);
    const unsupportedModels = new Set(account.unsupportedModels ?? []);
    const runnableModelCount = account.models.filter(
      (m) => typeof m === "string" && m.trim().length > 0 && !unsupportedModels.has(m),
    ).length;
    const localTelemetryHasZeroModels =
      matchedProv !== undefined &&
      matchedProv.provider === "local" &&
      matchedProv.models.length === 0;
    const hasRunnableModels = runnableModelCount > 0 && !localTelemetryHasZeroModels;

    const poolSlots: Array<string | undefined> =
      expansionPools.length > 0 ? expansionPools : [undefined];

    for (const poolId of poolSlots) {
      const scopedWindows =
        poolId !== undefined ? filterWindowsForPool(effectiveWindows, poolId) : effectiveWindows;
      const recentUsage = sumRecentUsage(
        usageRows,
        account,
        matchedProv,
        providerAccountCount,
        poolId,
        windowHours,
      );

      const windowRunways = scopedWindows.map((w) => {
        const trajKey = quotaWindowKey(w.kind, w.poolId ?? poolId);
        const traj =
          accountTraj?.windows[trajKey] ??
          (!w.poolId && !poolId ? accountTraj?.windows[w.kind] : undefined);
        return computeWindowRunway(w, {
          nowMs,
          trajectory: traj,
          recentTurns: recentUsage.turns,
          usageWindowHours: windowHours,
          accountHealth: health,
        });
      });

      const primary = selectPrimaryWindowRunway(windowRunways);
      const accountThrottled = health === "throttled_burst" || health === "throttled_weekly";

      let paceStatus: RunwayPaceStatus = primary?.paceStatus ?? "on_pace";
      const remainingFraction: number | null = primary ? primary.remainingFraction : null;
      const hoursUntilReset: number | null = primary ? primary.hoursUntilReset : null;
      let projectedHoursToExhaustion: number | null = primary
        ? primary.projectedHoursToExhaustion
        : null;
      let projectedRemainingAtReset: number | null = primary
        ? primary.projectedRemainingAtReset
        : null;
      let burnRateFractionPerHour = primary ? primary.burnRateFractionPerHour : 0;

      if (accountThrottled) {
        paceStatus = "exhausted";
        projectedHoursToExhaustion = 0;
        projectedRemainingAtReset = 0;
        if (!primary) {
          burnRateFractionPerHour = 0;
        }
      }

      const rawPoolLabel = poolId !== undefined ? account.quotaPools?.[poolId]?.label : undefined;
      const safePoolLabel =
        poolId !== undefined
          ? (rawPoolLabel ? scrubSensitiveTelemetryText(rawPoolLabel) : undefined) || poolId
          : undefined;

      const entry: AccountRunwayForecast = {
        accountId: account.id,
        label: safeLabel,
        provider: account.provider,
        ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
        ...(poolId !== undefined ? { poolId } : {}),
        ...(safePoolLabel !== undefined ? { poolLabel: safePoolLabel } : {}),
        billingKind: account.billingKind,
        health,
        ...(primary ? { primaryWindowKind: primary.kind } : {}),
        remainingFraction,
        hoursUntilReset,
        projectedHoursToExhaustion,
        projectedRemainingAtReset,
        burnRateFractionPerHour,
        paceStatus,
        recentUsage,
        windows: windowRunways,
        recommendedAction: "",
      };

      internalEntries.push({
        account,
        entry,
        planScopeKey: resolvePlanLimitScopeKey(account, poolId),
        basePlanScopeKey,
        hasRunnableModels,
      });
    }
  }

  // Second pass: compute plan-group-respecting shift targets and actionable guidance.
  for (const item of internalEntries) {
    const { entry, account } = item;
    let shiftTargetLabels: string[] = [];

    if (entry.paceStatus === "exhausted" || entry.paceStatus === "burning_fast") {
      const srcAccountThrottled =
        entry.health === "throttled_burst" || entry.health === "throttled_weekly";
      const candidates = internalEntries
        .filter((cand) => {
          if (cand.entry.accountId === entry.accountId && cand.entry.poolId === entry.poolId) {
            return false;
          }
          if (!cand.hasRunnableModels) return false;
          if (cand.entry.health !== "healthy") return false;
          if (cand.entry.paceStatus === "exhausted" || cand.entry.paceStatus === "burning_fast") {
            return false;
          }
          if (isEntryPlanLimited(cand, planLimited)) return false;

          // Subscriptions sharing a plan scope (or base plan group when account-wide throttled)
          // must never be suggested as shift targets for each other. Ungrouped `custom` accounts
          // belong to independent services and remain eligible.
          const srcIsUngroupedCustom =
            account.provider === "custom" && !normalizePlanGroup(account.planGroup);
          const candIsUngroupedCustom =
            cand.account.provider === "custom" && !normalizePlanGroup(cand.account.planGroup);
          if (
            account.billingKind === "subscription" &&
            cand.account.billingKind === "subscription" &&
            !(srcIsUngroupedCustom && candIsUngroupedCustom)
          ) {
            if (cand.planScopeKey === item.planScopeKey) return false;
            if (
              (srcAccountThrottled || !entry.poolId || !cand.entry.poolId) &&
              cand.basePlanScopeKey === item.basePlanScopeKey
            ) {
              return false;
            }
          }
          return true;
        })
        .sort((a, b) => {
          const aSurplus = a.entry.paceStatus === "surplus_expiring" ? 1 : 0;
          const bSurplus = b.entry.paceStatus === "surplus_expiring" ? 1 : 0;
          if (bSurplus !== aSurplus) return bSurplus - aSurplus;

          const aRem =
            a.entry.remainingFraction ?? (a.entry.billingKind === "local_free" ? -0.5 : -1);
          const bRem =
            b.entry.remainingFraction ?? (b.entry.billingKind === "local_free" ? -0.5 : -1);
          if (bRem !== aRem) return bRem - aRem;

          const idCmp = a.entry.accountId.localeCompare(b.entry.accountId);
          if (idCmp !== 0) return idCmp;
          return (a.entry.poolId ?? "").localeCompare(b.entry.poolId ?? "");
        })
        .slice(0, 2);

      if (candidates.length > 0) {
        entry.shiftTargets = candidates.map((c) => formatShiftTargetId(c.entry));
        shiftTargetLabels = candidates.map((c) => formatEntryDisplayName(c.entry));
      }
    }

    entry.recommendedAction = buildRecommendedAction(
      entry,
      shiftTargetLabels,
      item.hasRunnableModels,
    );
  }

  internalEntries.sort((a, b) => {
    const rankDiff = ENTRY_SORT_RANK[a.entry.paceStatus] - ENTRY_SORT_RANK[b.entry.paceStatus];
    if (rankDiff !== 0) return rankDiff;

    if (a.entry.paceStatus === "exhausted") {
      const aReset = a.entry.hoursUntilReset ?? Number.POSITIVE_INFINITY;
      const bReset = b.entry.hoursUntilReset ?? Number.POSITIVE_INFINITY;
      if (aReset !== bReset) return aReset - bReset;
    } else if (a.entry.paceStatus === "burning_fast") {
      const aExh = a.entry.projectedHoursToExhaustion ?? Number.POSITIVE_INFINITY;
      const bExh = b.entry.projectedHoursToExhaustion ?? Number.POSITIVE_INFINITY;
      if (aExh !== bExh) return aExh - bExh;
    } else if (a.entry.paceStatus === "surplus_expiring") {
      const aProj = a.entry.projectedRemainingAtReset ?? 0;
      const bProj = b.entry.projectedRemainingAtReset ?? 0;
      if (bProj !== aProj) return bProj - aProj;
      const aReset = a.entry.hoursUntilReset ?? Number.POSITIVE_INFINITY;
      const bReset = b.entry.hoursUntilReset ?? Number.POSITIVE_INFINITY;
      if (aReset !== bReset) return aReset - bReset;
    } else {
      const aRem = a.entry.remainingFraction ?? -1;
      const bRem = b.entry.remainingFraction ?? -1;
      if (bRem !== aRem) return bRem - aRem;
    }

    const idCmp = a.entry.accountId.localeCompare(b.entry.accountId);
    if (idCmp !== 0) return idCmp;
    return (a.entry.poolId ?? "").localeCompare(b.entry.poolId ?? "");
  });

  const entries = internalEntries.map((item) => item.entry);
  return {
    capturedAt,
    windowHours,
    entries,
    summary: summarizeRunwayEntries(entries),
  };
}

/**
 * Scrubs sensitive strings (emails, opaque org/user IDs, UUIDs, secrets, and local
 * home paths) from a `PoolRunwayReport` and normalizes `planGroup` before HTTP/MCP emission.
 */
export function projectSafePoolRunwayReport(
  report: PoolRunwayReport,
  homeDir?: string,
): PoolRunwayReport {
  return {
    capturedAt: report.capturedAt,
    windowHours: report.windowHours,
    entries: report.entries.map((entry) => {
      const {
        planGroup: rawPlanGroup,
        poolLabel: rawPoolLabel,
        shiftTargets: rawShiftTargets,
        ...rest
      } = entry;
      const safePlanGroup = normalizePlanGroup(rawPlanGroup);
      const safeLabel = sanitizeRunwayText(entry.label, homeDir) || entry.accountId;
      const safePoolLabel =
        rawPoolLabel !== undefined
          ? sanitizeRunwayText(rawPoolLabel, homeDir) || entry.poolId
          : undefined;
      const safeAction = sanitizeRunwayText(entry.recommendedAction, homeDir);
      const safeShiftTargets = rawShiftTargets
        ?.map((t) => sanitizeRunwayText(t, homeDir))
        .filter((t) => t.length > 0);

      return {
        ...rest,
        label: safeLabel,
        ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
        ...(safePoolLabel !== undefined ? { poolLabel: safePoolLabel } : {}),
        recentUsage: { ...entry.recentUsage },
        windows: entry.windows.map((w) => ({ ...w })),
        recommendedAction: safeAction,
        ...(safeShiftTargets && safeShiftTargets.length > 0
          ? { shiftTargets: safeShiftTargets }
          : {}),
      };
    }),
    summary: {
      ...report.summary,
      topAction:
        report.summary.topAction !== null
          ? sanitizeRunwayText(report.summary.topAction, homeDir) || null
          : null,
    },
  };
}

function stalledToolToProvider(tool: StalledSessionRecord["tool"]): ProviderKind {
  if (tool === "claude") return "anthropic";
  if (tool === "antigravity") return "antigravity";
  return "openai";
}

/**
 * Single canonical payload builder for `/api/usage` and MCP `headrace_usage`,
 * preserving 100% backwards compatibility with the existing `/api/usage` response
 * shape while attaching a scrubbed `runway` forecast report.
 */
export function buildUsageReportPayload(params: BuildUsageReportPayloadParams): UsageReportPayload {
  const { safeTelemetry, savings, runway, windowHours, providerFilter } = params;

  const filteredUsageByModel = providerFilter
    ? safeTelemetry.usageByModel.filter((u) => u.provider === providerFilter)
    : safeTelemetry.usageByModel;

  const filteredSavings: SpilloverLedgerSummary = providerFilter
    ? (() => {
        const byAccount = savings.byAccount.filter((a) => a.provider === providerFilter);
        return {
          capturedAt: savings.capturedAt,
          entryCount: byAccount.reduce((sum, a) => sum + a.requests, 0),
          rescuedRequestCount: byAccount.reduce((sum, a) => sum + a.rescuedRequests, 0),
          totalTokens: byAccount.reduce((sum, a) => sum + a.totalTokens, 0),
          rescuedTokens: byAccount.reduce((sum, a) => sum + a.rescuedTokens, 0),
          estimatedAvoidedPaygUsd: round4(
            byAccount.reduce((sum, a) => sum + a.estimatedAvoidedPaygUsd, 0),
          ),
          estimatedRescuedSpilloverUsd: round4(
            byAccount.reduce((sum, a) => sum + a.estimatedRescuedSpilloverUsd, 0),
          ),
          byAccount,
        };
      })()
    : savings;

  const filteredProviders = providerFilter
    ? safeTelemetry.providers.filter((p) => p.provider === providerFilter)
    : safeTelemetry.providers;

  const filteredActiveSessions = providerFilter
    ? safeTelemetry.activeSessions.filter((s) => s.provider === providerFilter)
    : safeTelemetry.activeSessions;

  const filteredStalledSessions = providerFilter
    ? safeTelemetry.stalledSessions.filter((s) => stalledToolToProvider(s.tool) === providerFilter)
    : safeTelemetry.stalledSessions;

  const filteredOllamaLoadedModels =
    !providerFilter || providerFilter === "local" ? safeTelemetry.ollamaLoadedModels : [];

  const filteredRunway: PoolRunwayReport = providerFilter
    ? (() => {
        const entries = runway.entries.filter((e) => e.provider === providerFilter);
        return {
          capturedAt: runway.capturedAt,
          windowHours: runway.windowHours,
          entries,
          summary: summarizeRunwayEntries(entries),
        };
      })()
    : runway;

  let inputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;

  const byProviderMap = new Map<ProviderKind, UsageProviderBucket>();
  const ensureBucket = (provider: ProviderKind): UsageProviderBucket => {
    let bucket = byProviderMap.get(provider);
    if (!bucket) {
      bucket = {
        provider,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalLocalTokens: 0,
        turns: 0,
        estimatedCostUsd: 0,
        ledgerRequests: 0,
        ledgerTokens: 0,
        rescuedRequests: 0,
        rescuedTokens: 0,
        estimatedAvoidedPaygUsd: 0,
        estimatedRescuedSpilloverUsd: 0,
      };
      byProviderMap.set(provider, bucket);
    }
    return bucket;
  };

  let filteredLocalCostUsd = 0;
  for (const item of filteredUsageByModel) {
    inputTokens += item.inputTokens;
    outputTokens += item.outputTokens;
    thinkingTokens += item.thinkingTokens ?? 0;
    cacheReadTokens += item.cacheReadTokens ?? 0;
    cacheCreationTokens += item.cacheCreationTokens ?? 0;
    filteredLocalCostUsd += item.estimatedCostUsd;
    const b = ensureBucket(item.provider);
    b.inputTokens += item.inputTokens;
    b.outputTokens += item.outputTokens;
    b.thinkingTokens += item.thinkingTokens ?? 0;
    b.cacheReadTokens += item.cacheReadTokens ?? 0;
    b.cacheCreationTokens += item.cacheCreationTokens ?? 0;
    b.totalLocalTokens +=
      item.inputTokens +
      item.outputTokens +
      (item.thinkingTokens ?? 0) +
      (item.cacheReadTokens ?? 0) +
      (item.cacheCreationTokens ?? 0);
    b.turns += item.turns;
    b.estimatedCostUsd = round4(b.estimatedCostUsd + item.estimatedCostUsd);
  }

  for (const acc of filteredSavings.byAccount) {
    const b = ensureBucket(acc.provider);
    b.ledgerRequests += acc.requests;
    b.ledgerTokens += acc.totalTokens;
    b.rescuedRequests += acc.rescuedRequests;
    b.rescuedTokens += acc.rescuedTokens;
    b.estimatedAvoidedPaygUsd = round4(b.estimatedAvoidedPaygUsd + acc.estimatedAvoidedPaygUsd);
    b.estimatedRescuedSpilloverUsd = round4(
      b.estimatedRescuedSpilloverUsd + acc.estimatedRescuedSpilloverUsd,
    );
  }

  const byProvider = [...byProviderMap.values()].sort(
    (a, b) =>
      b.estimatedCostUsd +
        b.estimatedAvoidedPaygUsd -
        (a.estimatedCostUsd + a.estimatedAvoidedPaygUsd) ||
      b.totalLocalTokens + b.ledgerTokens - (a.totalLocalTokens + a.ledgerTokens),
  );

  const totalLocalTokens =
    inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheCreationTokens;

  const hasPerProviderRepoData = safeTelemetry.providers.some(
    (p) => Array.isArray(p.usageByRepo) && p.usageByRepo.length > 0,
  );
  const sourceRepoRows: RepoUsageBreakdown[] =
    providerFilter && hasPerProviderRepoData
      ? filteredProviders.flatMap((p) => p.usageByRepo ?? [])
      : safeTelemetry.usageByRepo && safeTelemetry.usageByRepo.length > 0
        ? safeTelemetry.usageByRepo
        : hasPerProviderRepoData
          ? filteredProviders.flatMap((p) => p.usageByRepo ?? [])
          : [];

  const byRepo = mergeRepoUsageBreakdowns(sourceRepoRows, {
    activeSessions: filteredActiveSessions,
    stalledSessions: filteredStalledSessions,
    ...(providerFilter ? { providerFilter } : {}),
    ...(params.repoFilter ? { repoFilter: params.repoFilter } : {}),
    windowHours,
  }).map((row) => ({
    ...row,
    repo: sanitizeSafeRepoName(row.repo),
  }));

  return {
    capturedAt: safeTelemetry.capturedAt,
    windowHours,
    totals: {
      inputTokens,
      outputTokens,
      thinkingTokens,
      cacheReadTokens,
      cacheCreationTokens,
      totalLocalTokens,
      localEstimatedCostUsd: providerFilter
        ? round4(filteredLocalCostUsd)
        : safeTelemetry.totalEstimatedCostUsd,
      ledgerEntryCount: filteredSavings.entryCount,
      ledgerTotalTokens: filteredSavings.totalTokens,
      ledgerRescuedRequests: filteredSavings.rescuedRequestCount,
      ledgerRescuedTokens: filteredSavings.rescuedTokens,
      estimatedAvoidedPaygUsd: filteredSavings.estimatedAvoidedPaygUsd,
      estimatedRescuedSpilloverUsd: filteredSavings.estimatedRescuedSpilloverUsd,
    },
    byProvider,
    byModel: filteredUsageByModel,
    byRepo,
    spilloverSavings: filteredSavings,
    liveQuotas: filteredProviders.map((p) => ({
      accountId: p.accountId,
      label: p.label,
      provider: p.provider,
      adapterKind: p.adapterKind,
      installed: p.installed,
      authenticated: p.authenticated,
      ...(p.planTier ? { planTier: p.planTier } : {}),
      ...(p.subscriptionType ? { subscriptionType: p.subscriptionType } : {}),
      ...(p.quotaPools ? { quotaPools: p.quotaPools } : {}),
      windows: p.windows,
      models: p.models,
    })),
    activeSessions: filteredActiveSessions,
    stalledSessions: filteredStalledSessions,
    ollamaLoadedModels: filteredOllamaLoadedModels,
    advisories: safeTelemetry.advisories,
    runway: projectSafePoolRunwayReport(filteredRunway),
  };
}
