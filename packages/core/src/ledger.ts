import { lookupModelSpec } from "./benchmarks.js";
import { computeAccountSpilloverUrgency } from "./router.js";
import type { HeadraceStore } from "./store.js";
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
 * Incremental savings aggregator. Sums are kept unrounded and rounded once in `snapshot()`,
 * so per-account figures add up to the pool totals.
 */
export class SpilloverLedgerAccumulator {
  private readonly byAccountMap = new Map<string, SpilloverAccountSavings>();
  private entryCount = 0;
  private rescuedRequestCount = 0;
  private totalTokens = 0;
  private rescuedTokens = 0;
  private estimatedAvoidedPaygUsd = 0;
  private estimatedRescuedSpilloverUsd = 0;

  add(entry: SpilloverLedgerEntry): void {
    this.entryCount += 1;
    const tokens = clampNonNegativeInt(entry.totalTokens);
    const avoided = Number.isFinite(entry.estimatedAvoidedPaygUsd)
      ? Math.max(0, entry.estimatedAvoidedPaygUsd)
      : 0;
    const rescuedUsd = entry.rescuedSpillover ? avoided : 0;

    this.totalTokens += tokens;
    this.estimatedAvoidedPaygUsd += avoided;
    if (entry.rescuedSpillover) {
      this.rescuedRequestCount += 1;
      this.rescuedTokens += tokens;
      this.estimatedRescuedSpilloverUsd += rescuedUsd;
    }

    let acc = this.byAccountMap.get(entry.accountId);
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
      this.byAccountMap.set(entry.accountId, acc);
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

  snapshot(nowMs = Date.now()): SpilloverLedgerSummary {
    const byAccount = [...this.byAccountMap.values()]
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
      entryCount: this.entryCount,
      rescuedRequestCount: this.rescuedRequestCount,
      totalTokens: this.totalTokens,
      rescuedTokens: this.rescuedTokens,
      estimatedAvoidedPaygUsd: round4(this.estimatedAvoidedPaygUsd),
      estimatedRescuedSpilloverUsd: round4(this.estimatedRescuedSpilloverUsd),
      byAccount,
    };
  }
}

/** Aggregates ledger entries from any iterable (e.g. `HeadraceStore.iterateLedgerEntries()`). */
export function summarizeSpilloverLedger(
  entries: Iterable<SpilloverLedgerEntry>,
  nowMs = Date.now(),
): SpilloverLedgerSummary {
  const acc = new SpilloverLedgerAccumulator();
  for (const entry of entries) acc.add(entry);
  return acc.snapshot(nowMs);
}

interface LedgerScanState {
  accumulator: SpilloverLedgerAccumulator;
  offset: number;
  skipping: boolean;
  identity: string;
}

const ledgerScanStates = new WeakMap<HeadraceStore, LedgerScanState>();

/**
 * Whole-ledger savings summary for a long-lived process (gateway, MCP). Each call reads only
 * the bytes appended since the previous call, so request handlers never re-parse the entire
 * history; if the file shrank (rotated or truncated), it starts over.
 */
export function summarizeStoreLedger(
  store: HeadraceStore,
  nowMs = Date.now(),
): SpilloverLedgerSummary {
  let state = ledgerScanStates.get(store);
  const { size, identity } = store.ledgerFileInfo();
  // Start over if the file shrank or was replaced (different dev:ino), e.g. rotated.
  if (!state || size < state.offset || identity !== state.identity) {
    state = {
      accumulator: new SpilloverLedgerAccumulator(),
      offset: 0,
      skipping: false,
      identity,
    };
    ledgerScanStates.set(store, state);
  }
  const current = state;
  const next = store.scanLedgerFrom(current, (entry) => current.accumulator.add(entry));
  current.offset = next.offset;
  current.skipping = next.skipping;
  return current.accumulator.snapshot(nowMs);
}
