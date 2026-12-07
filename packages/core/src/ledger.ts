import { lookupModelSpec } from "./benchmarks.js";
import { computeAccountSpilloverUrgency } from "./router.js";
import type {
  AccountRecord,
  SpilloverAccountSavings,
  SpilloverLedgerEntry,
  SpilloverLedgerSummary,
  TaskClass,
} from "./types.js";

const RESCUE_URGENCY_THRESHOLD = 0.55;
const RESCUE_PACE_THRESHOLD = 1.25;

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Builds an immutable Spillover-Rescue Savings Ledger entry from a completed
 * routed invocation. Estimates equivalent PAYG USD avoided using the model
 * catalog's blended per-1M token rate whenever work runs on subscription,
 * prepaid-credit, or local_free capacity instead of PAYG API billing.
 */
export function buildSpilloverLedgerEntry(params: {
  account: AccountRecord;
  modelId: string;
  taskClass: TaskClass;
  promptTokens: number;
  completionTokens: number;
  nowMs?: number;
}): SpilloverLedgerEntry {
  const nowMs = params.nowMs ?? Date.now();
  const promptTokens = clampNonNegativeInt(params.promptTokens);
  const completionTokens = clampNonNegativeInt(params.completionTokens);
  const totalTokens = promptTokens + completionTokens;

  const urgency = computeAccountSpilloverUrgency(params.account, nowMs);
  const longWindows = urgency.metrics.filter(
    (m) =>
      m.kind === "weekly" || m.kind === "monthly" || m.kind === "credits" || m.kind === "daily",
  );
  const primary =
    longWindows.length > 0
      ? longWindows.reduce((best, cur) => (cur.urgencyScore > best.urgencyScore ? cur : best))
      : undefined;

  const paceRatio = primary ? round4(primary.paceRatio) : 0;
  const spilloverUrgency = round4(urgency.score);
  const isExpiringPlan =
    params.account.billingKind === "subscription" ||
    params.account.billingKind === "prepaid_credits";
  const rescuedSpillover =
    isExpiringPlan &&
    (spilloverUrgency >= RESCUE_URGENCY_THRESHOLD || paceRatio >= RESCUE_PACE_THRESHOLD);

  const spec = lookupModelSpec(params.modelId);
  const estimatedAvoidedPaygUsd =
    params.account.billingKind === "api_payg"
      ? 0
      : round4((totalTokens / 1_000_000) * spec.paygBlendedCostPer1M);

  return {
    timestamp: new Date(nowMs).toISOString(),
    accountId: params.account.id,
    accountLabel: params.account.label,
    provider: params.account.provider,
    billingKind: params.account.billingKind,
    modelId: params.modelId,
    taskClass: params.taskClass,
    promptTokens,
    completionTokens,
    totalTokens,
    spilloverUrgency,
    paceRatio,
    rescuedSpillover,
    estimatedAvoidedPaygUsd,
  };
}

/**
 * Aggregates historical spillover-rescue savings entries into per-account and
 * pool-wide totals.
 */
/**
 * Aggregates ledger entries. Accepts any iterable, so callers can stream the full ledger file
 * (`HeadraceStore.iterateLedgerEntries()`) rather than a bounded tail. Sums are kept unrounded
 * and rounded once at the end, so per-account figures add up to the pool totals.
 */
export function summarizeSpilloverLedger(
  entries: Iterable<SpilloverLedgerEntry>,
  nowMs = Date.now(),
): SpilloverLedgerSummary {
  let entryCount = 0;
  const byAccountMap = new Map<string, SpilloverAccountSavings>();
  let rescuedRequestCount = 0;
  let totalTokens = 0;
  let rescuedTokens = 0;
  let estimatedAvoidedPaygUsd = 0;
  let estimatedRescuedSpilloverUsd = 0;

  for (const entry of entries) {
    entryCount += 1;
    const tokens = clampNonNegativeInt(entry.totalTokens);
    const avoided = Number.isFinite(entry.estimatedAvoidedPaygUsd)
      ? Math.max(0, entry.estimatedAvoidedPaygUsd)
      : 0;
    const rescuedUsd = entry.rescuedSpillover ? avoided : 0;

    totalTokens += tokens;
    estimatedAvoidedPaygUsd += avoided;
    if (entry.rescuedSpillover) {
      rescuedRequestCount += 1;
      rescuedTokens += tokens;
      estimatedRescuedSpilloverUsd += rescuedUsd;
    }

    let acc = byAccountMap.get(entry.accountId);
    if (!acc) {
      acc = {
        accountId: entry.accountId,
        accountLabel: entry.accountLabel,
        provider: entry.provider,
        billingKind: entry.billingKind,
        requests: 0,
        rescuedRequests: 0,
        totalTokens: 0,
        rescuedTokens: 0,
        estimatedAvoidedPaygUsd: 0,
        estimatedRescuedSpilloverUsd: 0,
      };
      byAccountMap.set(entry.accountId, acc);
    }

    acc.requests += 1;
    acc.totalTokens += tokens;
    acc.estimatedAvoidedPaygUsd += avoided;
    if (entry.rescuedSpillover) {
      acc.rescuedRequests += 1;
      acc.rescuedTokens += tokens;
      acc.estimatedRescuedSpilloverUsd += rescuedUsd;
    }
  }

  const byAccount = [...byAccountMap.values()]
    .map((acc) => ({
      ...acc,
      estimatedAvoidedPaygUsd: round4(acc.estimatedAvoidedPaygUsd),
      estimatedRescuedSpilloverUsd: round4(acc.estimatedRescuedSpilloverUsd),
    }))
    .sort(
      (a, b) =>
        b.estimatedRescuedSpilloverUsd - a.estimatedRescuedSpilloverUsd ||
        b.estimatedAvoidedPaygUsd - a.estimatedAvoidedPaygUsd ||
        b.totalTokens - a.totalTokens,
    );

  return {
    capturedAt: new Date(nowMs).toISOString(),
    entryCount,
    rescuedRequestCount,
    totalTokens,
    rescuedTokens,
    estimatedAvoidedPaygUsd: round4(estimatedAvoidedPaygUsd),
    estimatedRescuedSpilloverUsd: round4(estimatedRescuedSpilloverUsd),
    byAccount,
  };
}
