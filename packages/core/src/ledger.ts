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
    const isRescued = entry.rescuedSpillover === true;
    const rescuedUsd = isRescued ? avoided : 0;

    this.totalTokens += tokens;
    this.estimatedAvoidedPaygUsd += avoided;
    if (isRescued) {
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
    if (isRescued) {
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

export type LedgerAuditAnomalyKind =
  | "corrupt_line"
  | "malformed_entry"
  | "invalid_timestamp"
  | "non_monotonic_timestamp"
  | "token_sum_mismatch"
  | "negative_or_non_finite_metric"
  | "urgency_out_of_range"
  | "payg_avoided_usd_nonzero"
  | "invalid_rescued_billing_kind"
  | "unknown_account"
  | "account_metadata_mismatch";

export interface LedgerAuditAnomaly {
  index: number;
  accountId: string;
  kind: LedgerAuditAnomalyKind;
  detail: string;
}

export interface LedgerAuditOptions {
  /** Optional pool accounts used to cross-check account existence, provider, and billingKind. */
  accounts?: AccountRecord[];
  /** Allowed backward timestamp jitter in milliseconds before flagging non_monotonic_timestamp (default 5000). */
  allowedClockSkewMs?: number;
  /** Maximum anomalies collected before stopping anomaly recording (default 100). */
  maxAnomalies?: number;
  nowMs?: number;
}

export interface LedgerAuditReport {
  valid: boolean;
  checkedCount: number;
  anomalyCount: number;
  truncatedAnomalies: boolean;
  anomalies: LedgerAuditAnomaly[];
  summary: SpilloverLedgerSummary;
}

const VALID_LEDGER_PROVIDERS = new Set([
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "local",
  "custom",
]);
const VALID_LEDGER_BILLING_KINDS = new Set([
  "subscription",
  "prepaid_credits",
  "api_payg",
  "local_free",
]);

function createLedgerEntryAuditor(options: LedgerAuditOptions = {}) {
  const allowedSkewMs =
    typeof options.allowedClockSkewMs === "number" &&
    Number.isFinite(options.allowedClockSkewMs) &&
    options.allowedClockSkewMs >= 0
      ? options.allowedClockSkewMs
      : 5_000;
  const maxAnomalies =
    typeof options.maxAnomalies === "number" &&
    Number.isFinite(options.maxAnomalies) &&
    options.maxAnomalies >= 1
      ? Math.floor(options.maxAnomalies)
      : 100;
  const accountMap = options.accounts ? new Map(options.accounts.map((a) => [a.id, a])) : undefined;

  const acc = new SpilloverLedgerAccumulator();
  const anomalies: LedgerAuditAnomaly[] = [];
  let anomalyCount = 0;
  let checkedCount = 0;
  let maxSeenTs = Number.NEGATIVE_INFINITY;

  const recordAnomaly = (
    index: number,
    accountId: string,
    kind: LedgerAuditAnomalyKind,
    detail: string,
  ): void => {
    anomalyCount += 1;
    if (anomalies.length < maxAnomalies) {
      anomalies.push({ index, accountId, kind, detail });
    }
  };

  const inspectEntry = (entry: SpilloverLedgerEntry, indexOverride?: number): void => {
    const idx = indexOverride ?? checkedCount;
    checkedCount += 1;
    acc.add(entry);

    const accId =
      typeof entry.accountId === "string" && entry.accountId.trim().length > 0
        ? entry.accountId
        : "<missing>";
    if (accId === "<missing>") {
      recordAnomaly(
        idx,
        accId,
        "malformed_entry",
        "Entry is missing a non-empty string accountId.",
      );
    }
    if (typeof entry.accountLabel !== "string" || !entry.accountLabel.trim()) {
      recordAnomaly(
        idx,
        accId,
        "malformed_entry",
        "Entry is missing a non-empty string accountLabel.",
      );
    }
    if (typeof entry.provider !== "string" || !VALID_LEDGER_PROVIDERS.has(entry.provider)) {
      recordAnomaly(
        idx,
        accId,
        "malformed_entry",
        `Entry has invalid provider '${String(entry.provider)}'.`,
      );
    }
    if (
      typeof entry.billingKind !== "string" ||
      !VALID_LEDGER_BILLING_KINDS.has(entry.billingKind)
    ) {
      recordAnomaly(
        idx,
        accId,
        "malformed_entry",
        `Entry has invalid billingKind '${String(entry.billingKind)}'.`,
      );
    }
    if (typeof entry.modelId !== "string" || !entry.modelId.trim()) {
      recordAnomaly(idx, accId, "malformed_entry", "Entry is missing a non-empty string modelId.");
    }
    if (typeof entry.taskClass !== "string" || !entry.taskClass.trim()) {
      recordAnomaly(
        idx,
        accId,
        "malformed_entry",
        "Entry is missing a non-empty string taskClass.",
      );
    }
    if (typeof entry.rescuedSpillover !== "boolean") {
      recordAnomaly(
        idx,
        accId,
        "malformed_entry",
        `Entry field 'rescuedSpillover' must be a boolean, got ${typeof entry.rescuedSpillover}.`,
      );
    }

    const tsMs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    if (!Number.isFinite(tsMs)) {
      recordAnomaly(
        idx,
        accId,
        "invalid_timestamp",
        `Invalid ISO timestamp '${String(entry.timestamp)}'.`,
      );
    } else {
      if (maxSeenTs !== Number.NEGATIVE_INFINITY && tsMs + allowedSkewMs < maxSeenTs) {
        recordAnomaly(
          idx,
          accId,
          "non_monotonic_timestamp",
          `Timestamp ${entry.timestamp} regressed by ${Math.round(maxSeenTs - tsMs)}ms past prior high-water mark.`,
        );
      }
      if (tsMs > maxSeenTs) {
        maxSeenTs = tsMs;
      }
    }

    const promptOk =
      typeof entry.promptTokens === "number" &&
      Number.isFinite(entry.promptTokens) &&
      entry.promptTokens >= 0 &&
      Number.isInteger(entry.promptTokens);
    const compOk =
      typeof entry.completionTokens === "number" &&
      Number.isFinite(entry.completionTokens) &&
      entry.completionTokens >= 0 &&
      Number.isInteger(entry.completionTokens);
    const totalOk =
      typeof entry.totalTokens === "number" &&
      Number.isFinite(entry.totalTokens) &&
      entry.totalTokens >= 0 &&
      Number.isInteger(entry.totalTokens);
    const usdOk =
      typeof entry.estimatedAvoidedPaygUsd === "number" &&
      Number.isFinite(entry.estimatedAvoidedPaygUsd) &&
      entry.estimatedAvoidedPaygUsd >= 0;
    const paceOk =
      typeof entry.paceRatio === "number" &&
      Number.isFinite(entry.paceRatio) &&
      entry.paceRatio >= 0;

    if (!promptOk || !compOk || !totalOk || !usdOk || !paceOk) {
      recordAnomaly(
        idx,
        accId,
        "negative_or_non_finite_metric",
        "Entry has negative, non-integer token, or non-finite numeric fields.",
      );
    } else if (entry.promptTokens + entry.completionTokens !== entry.totalTokens) {
      recordAnomaly(
        idx,
        accId,
        "token_sum_mismatch",
        `promptTokens (${entry.promptTokens}) + completionTokens (${entry.completionTokens}) !== totalTokens (${entry.totalTokens}).`,
      );
    }

    if (
      typeof entry.spilloverUrgency !== "number" ||
      !Number.isFinite(entry.spilloverUrgency) ||
      entry.spilloverUrgency < 0 ||
      entry.spilloverUrgency > 1
    ) {
      recordAnomaly(
        idx,
        accId,
        "urgency_out_of_range",
        `spilloverUrgency (${String(entry.spilloverUrgency)}) outside [0, 1].`,
      );
    }

    if (entry.billingKind === "api_payg" && entry.estimatedAvoidedPaygUsd > 0) {
      recordAnomaly(
        idx,
        accId,
        "payg_avoided_usd_nonzero",
        `PAYG entry reported non-zero avoided PAYG cost ($${entry.estimatedAvoidedPaygUsd}).`,
      );
    }

    if (
      entry.rescuedSpillover === true &&
      entry.billingKind !== "subscription" &&
      entry.billingKind !== "prepaid_credits"
    ) {
      recordAnomaly(
        idx,
        accId,
        "invalid_rescued_billing_kind",
        `Billing kind '${entry.billingKind}' cannot be counted as rescued expiring spillover.`,
      );
    }

    if (accountMap) {
      const poolAcc = accountMap.get(accId);
      if (!poolAcc) {
        recordAnomaly(idx, accId, "unknown_account", `Account '${accId}' is not present in pool.`);
      } else if (poolAcc.provider !== entry.provider || poolAcc.billingKind !== entry.billingKind) {
        recordAnomaly(
          idx,
          accId,
          "account_metadata_mismatch",
          `Entry (${entry.provider}/${entry.billingKind}) mismatches pool account (${poolAcc.provider}/${poolAcc.billingKind}).`,
        );
      }
    }
  };

  const countRawLine = (): void => {
    checkedCount += 1;
  };

  const finish = (): LedgerAuditReport => ({
    valid: anomalyCount === 0,
    checkedCount,
    anomalyCount,
    truncatedAnomalies: anomalyCount > anomalies.length,
    anomalies,
    summary: acc.snapshot(options.nowMs ?? Date.now()),
  });

  return { inspectEntry, recordAnomaly, countRawLine, finish };
}

/**
 * Independent Spillover Ledger auditor.
 *
 * Verifies observed ledger entries strictly from persisted facts without calling
 * the router or admission logic: checks timestamp validity & monotonicity, token
 * arithmetic, urgency bounds, PAYG avoided-cost invariants, rescued-spillover
 * billing eligibility, and optional pool metadata consistency.
 */
export function auditSpilloverLedger(
  entries: Iterable<SpilloverLedgerEntry>,
  options: LedgerAuditOptions = {},
): LedgerAuditReport {
  const auditor = createLedgerEntryAuditor(options);
  for (const entry of entries) {
    auditor.inspectEntry(entry);
  }
  return auditor.finish();
}

/**
 * Strict streaming raw-file ledger auditor for `HeadraceStore`: parses every
 * NDJSON line in constant memory so corrupt JSON, truncated crash writes,
 * oversized lines, non-regular files, and schema-invalid objects are always
 * reported as explicit anomalies rather than silently skipped.
 */
export function auditStoreLedger(
  store: HeadraceStore,
  options: LedgerAuditOptions = {},
): LedgerAuditReport {
  const auditor = createLedgerEntryAuditor(options);

  for (const ev of store.iterateRawLedgerLines()) {
    if (ev.kind === "non_regular_file") {
      auditor.recordAnomaly(0, "<ledger>", "corrupt_line", "Ledger path is not a regular file.");
      break;
    }
    const lineIdx = ev.lineNumber - 1;
    if (ev.kind === "oversized") {
      auditor.countRawLine();
      auditor.recordAnomaly(
        lineIdx,
        "<ledger>",
        "corrupt_line",
        `Line ${ev.lineNumber} exceeds maximum safe ledger line length.`,
      );
      continue;
    }
    let obj: unknown;
    try {
      obj = JSON.parse(ev.text);
    } catch {
      auditor.countRawLine();
      auditor.recordAnomaly(
        lineIdx,
        "<ledger>",
        "corrupt_line",
        `Line ${ev.lineNumber} is not valid JSON.`,
      );
      continue;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      auditor.countRawLine();
      auditor.recordAnomaly(
        lineIdx,
        "<ledger>",
        "malformed_entry",
        `Line ${ev.lineNumber} must be a JSON object.`,
      );
      continue;
    }
    const rec = obj as Record<string, unknown>;
    if (typeof rec.accountId !== "string" || !rec.accountId.trim()) {
      auditor.countRawLine();
      auditor.recordAnomaly(
        lineIdx,
        "<missing>",
        "malformed_entry",
        `Line ${ev.lineNumber} is missing a non-empty string accountId.`,
      );
      continue;
    }
    auditor.inspectEntry(obj as SpilloverLedgerEntry, lineIdx);
  }

  return auditor.finish();
}
