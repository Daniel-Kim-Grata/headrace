import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import { assertSafeAccountId, normalizePlanGroup } from "./poolOps.js";
import { filterWindowsForPool, normalizePoolId, resolveModelQuotaPool } from "./quotaWindow.js";
import { type HeadraceStore, assertNotSymlink, readJsonIfExists } from "./store.js";
import type {
  AccountBillingKind,
  AccountRecord,
  LocalProviderTelemetry,
  LocalTelemetrySnapshot,
  LocalUsageBreakdown,
  ProviderKind,
  QuotaWindow,
  QuotaWindowKind,
  SpilloverLedgerSummary,
} from "./types.js";
import { withVaultLock } from "./vaultLock.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MONTH_DAYS = 30;
const MONTH_MS = MONTH_DAYS * DAY_MS;

export const TELEMETRY_HISTORY_FILENAME = "telemetry-history.jsonl";
export const SUBSCRIPTION_COSTS_FILENAME = "subscription-costs.json";
export const DEFAULT_HISTORY_MAX_POINTS = 2_016; // 7 days @ 5-min intervals
export const MAX_HISTORY_MAX_POINTS = 8_640; // 30 days @ 5-min intervals
export const TELEMETRY_HISTORY_COMPACT_SLACK = 128;
export const TELEMETRY_HISTORY_MAX_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB compaction cap
export const TELEMETRY_HISTORY_MAX_READ_BYTES = 6 * 1024 * 1024; // 6 MiB bounded read cap
export const SPARKLINE_BARS = "▁▂▃▄▅▆▇█";

const RESET_ADVANCE_THRESHOLD_MS = 30 * MINUTE_MS;
const RESET_REMAINING_JUMP_POINTS = 20;
const MAX_DELTA_GAP_HOURS = 6;
const MAX_OVERRIDE_USD = 10_000;
const MAX_OVERRIDE_ENTRIES = 128;

export const DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD: Readonly<Record<string, number>> =
  Object.freeze({
    claude_max_20x: 200,
    claude_max_5x: 100,
    claude_pro: 20,
    chatgpt_pro: 200,
    chatgpt_promax: 200,
    chatgpt_plus: 20,
    google_ai_ultra: 250,
    google_ai_pro: 20,
    antigravity_default: 20,
    local_free: 0,
  });

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_BILLING_KINDS: ReadonlySet<AccountBillingKind> = new Set([
  "subscription",
  "prepaid_credits",
  "api_payg",
  "local_free",
]);

const VALID_HISTORY_SOURCES: ReadonlySet<TelemetryHistorySource> = new Set([
  "auto_sync",
  "manual_sync",
  "cli_sync",
]);

const PRIMARY_WINDOW_PRIORITY: Readonly<Record<QuotaWindowKind, number>> = {
  weekly: 0,
  monthly: 1,
  credits: 2,
  daily: 3,
  burst_5h: 4,
};

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type TelemetryHistorySource = "auto_sync" | "manual_sync" | "cli_sync";

export interface TelemetryHistoryPoolPoint {
  key: string;
  accountId: string;
  label: string;
  provider: ProviderKind;
  planName?: string;
  planGroup?: string;
  poolId?: string;
  billingKind: AccountBillingKind;
  remainingPercent: number | null;
  weeklyRemainingPercent?: number | null;
  burstRemainingPercent?: number | null;
  resetsAt?: string;
  burnUsd24h: number;
  turns24h: number;
  tokens24h?: number;
}

export interface TelemetryHistoryPoint {
  schemaVersion: 1;
  timestamp: string;
  source: TelemetryHistorySource;
  pools: TelemetryHistoryPoolPoint[];
  totalBurnUsd24h: number;
  totalTurns24h: number;
  totalTokens24h: number;
  ledgerAvoidedPaygUsd: number;
  ledgerRescuedSpilloverUsd: number;
  activeSessions: number;
  stalledSessions: number;
}

export interface SubscriptionCostOverrideConfig {
  schemaVersion?: 1;
  byAccountId?: Record<string, number>;
  byPlanGroup?: Record<string, number>;
  byProvider?: Partial<Record<ProviderKind, number>>;
}

export type SubscriptionCostSource =
  | "configured"
  | "inferred"
  | "local_free"
  | "api_payg"
  | "shared_plan_group";

export interface AccountRoiAnalytics {
  key: string;
  accountId: string;
  label: string;
  provider: ProviderKind;
  planName?: string;
  planGroup?: string;
  poolId?: string;
  billingKind: AccountBillingKind;
  monthlySubscriptionCostUsd: number;
  proratedSubscriptionCostUsd: number;
  costSource: SubscriptionCostSource;
  estimatedApiValueUsd: number;
  projectedMonthlyApiValueUsd: number;
  roiMultiple: number | null;
  netValueSavedUsd: number;
  latestRemainingPercent: number | null;
  minRemainingPercent: number | null;
  weeklyUtilizationPercent: number | null;
  resetCount: number;
  realizedResetWastePercent: number | null;
  realizedResetWasteUsd: number;
  projectedResetWastePercent: number | null;
  projectedResetWasteUsd: number;
  totalTurnsObserved: number;
  sampleCount: number;
}

export interface HourlyBurnProfileEntry {
  hourUtc: number;
  avgBurnUsdPerHour: number;
  avgTurnsPerHour: number;
  sampleCount: number;
  isPeak: boolean;
}

export interface TelemetryHistoryReport {
  capturedAt: string;
  days: number;
  maxPoints: number;
  sampleCount: number;
  totalStoredPoints: number;
  observedHours: number;
  oldestTimestamp: string | null;
  newestTimestamp: string | null;
  roi: {
    estimatedApiValueUsd: number;
    projectedMonthlyApiValueUsd: number;
    monthlySubscriptionCostUsd: number;
    proratedSubscriptionCostUsd: number;
    roiMultiple: number | null;
    netValueSavedUsd: number;
    ledgerAvoidedPaygUsdDelta: number;
    ledgerRescuedSpilloverUsdDelta: number;
    avgWeeklyUtilizationPercent: number | null;
  };
  resetWaste: {
    detectedResets: number;
    realizedWasteUsd: number;
    projectedWasteUsd: number;
    totalEstimatedWasteUsd: number;
    avgPreResetRemainingPercent: number | null;
  };
  peakBurnHours: Array<{
    hourUtc: number;
    labelUtc: string;
    avgBurnUsdPerHour: number;
    avgTurnsPerHour: number;
  }>;
  hourlyBurnProfile: HourlyBurnProfileEntry[];
  byAccount: AccountRoiAnalytics[];
  series: {
    quotaByPool: Array<{
      key: string;
      accountId: string;
      label: string;
      provider: ProviderKind;
      poolId?: string;
      latestRemainingPercent: number | null;
      points: Array<{ ts: string; remainingPercent: number | null }>;
    }>;
    burnTimeline: Array<{
      ts: string;
      totalBurnUsd24h: number;
      totalTurns24h: number;
      activeSessions: number;
      stalledSessions: number;
    }>;
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function nonNegFinite(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

const GENERIC_PROVIDER_USAGE_LABELS: ReadonlySet<string> = new Set([
  "",
  "anthropic",
  "claude",
  "claude code",
  "openai",
  "codex",
  "google",
  "gemini",
  "gemini cli",
  "antigravity",
  "agy",
  "local",
  "ollama",
  "openrouter",
  "custom",
  "default",
  "host",
]);

function normalizeLabelKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeCompactKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function normalizeConfigDirCompare(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const trimmed = dir.trim().replace(/\/+$/, "");
  return trimmed || undefined;
}

function isPrimaryAccountCandidate(
  account: Pick<AccountRecord, "id" | "label" | "useHostHome">,
  matchedProvider?: Pick<LocalProviderTelemetry, "accountId" | "useHostHome">,
): boolean {
  const idLower = account.id.trim().toLowerCase();
  const provIdLower = matchedProvider?.accountId.trim().toLowerCase() ?? "";
  const labelLower = account.label.trim().toLowerCase();
  return (
    idLower === "claude-code-primary" ||
    provIdLower === "claude-code-primary" ||
    account.useHostHome === true ||
    matchedProvider?.useHostHome === true ||
    /(?:^|[-_])(primary|default|host)$/.test(idLower) ||
    /\(default\)|\bprimary\b/.test(labelLower)
  );
}

function isPrimaryPoolIdentifier(
  pool: Pick<TelemetryHistoryPoolPoint, "accountId" | "label">,
): boolean {
  const idLower = pool.accountId.trim().toLowerCase();
  const labelLower = pool.label.trim().toLowerCase();
  return (
    idLower === "claude-code-primary" ||
    /(?:^|[-_])(primary|default|host)$/.test(idLower) ||
    /\(default\)|\bprimary\b/.test(labelLower)
  );
}

/**
 * Scrubs PII, secrets, emails, UUIDs, and raw local filesystem paths from any
 * short string before persisting into the zero-PII telemetry history ring buffer.
 */
function sanitizeHistoryLabel(raw: unknown, homeDir?: string, maxLen = 80): string {
  if (typeof raw !== "string" || !raw) return "";
  const homeScrubbed = redactLocalPathsInTelemetryText(raw, homeDir);
  const cleaned = scrubSensitiveTelemetryText(homeScrubbed)
    .replace(/(?:~\/[^\s,;:'"()[\]{}]+)/g, "<redacted-path>")
    .replace(
      /(?:^|(?<=[\s(["'`=]))\/(?:Users|home|private|var|tmp|etc|opt|mnt|root|Volumes)\/[^\s,;:'"()[\]{}]+/gi,
      "<redacted-path>",
    )
    .replace(/[A-Za-z]:\\[^\s,;:'"()[\]{}]+/g, "<redacted-path>")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, maxLen);
}

function sanitizeSafeIdentifier(raw: unknown, fallback: string, homeDir?: string): string {
  const scrubbed = sanitizeHistoryLabel(raw, homeDir, 80).replace(/[^a-zA-Z0-9._:-]/g, "_");
  if (!scrubbed || UNSAFE_KEYS.has(scrubbed) || scrubbed === "." || scrubbed === "..") {
    return fallback;
  }
  return scrubbed;
}

function sanitizeIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

function normalizeOptionalPercent(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return round1(clampPct(raw));
}

function sanitizePoolPoint(
  pool: TelemetryHistoryPoolPoint,
  homeDir?: string,
): TelemetryHistoryPoolPoint {
  const safeAccountId = sanitizeSafeIdentifier(pool.accountId, "unknown", homeDir);
  const safePoolId = normalizePoolId(pool.poolId);
  const key = safePoolId ? `${safeAccountId}:${safePoolId}` : safeAccountId;
  const safeLabel = sanitizeHistoryLabel(pool.label, homeDir, 96) || key;
  const safePlanName = pool.planName
    ? sanitizeHistoryLabel(pool.planName, homeDir, 64) || undefined
    : undefined;
  const safePlanGroup = normalizePlanGroup(pool.planGroup);
  const safeResetsAt = sanitizeIsoTimestamp(pool.resetsAt);
  const provider: ProviderKind = VALID_PROVIDERS.has(pool.provider) ? pool.provider : "custom";
  const billingKind: AccountBillingKind = VALID_BILLING_KINDS.has(pool.billingKind)
    ? pool.billingKind
    : "subscription";

  return {
    key,
    accountId: safeAccountId,
    label: safeLabel,
    provider,
    ...(safePlanName ? { planName: safePlanName } : {}),
    ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
    ...(safePoolId ? { poolId: safePoolId } : {}),
    billingKind,
    remainingPercent: normalizeOptionalPercent(pool.remainingPercent),
    ...(pool.weeklyRemainingPercent !== undefined
      ? { weeklyRemainingPercent: normalizeOptionalPercent(pool.weeklyRemainingPercent) }
      : {}),
    ...(pool.burstRemainingPercent !== undefined
      ? { burstRemainingPercent: normalizeOptionalPercent(pool.burstRemainingPercent) }
      : {}),
    ...(safeResetsAt ? { resetsAt: safeResetsAt } : {}),
    burnUsd24h: round4(nonNegFinite(pool.burnUsd24h)),
    turns24h: nonNegInt(pool.turns24h),
    ...(pool.tokens24h !== undefined ? { tokens24h: nonNegInt(pool.tokens24h) } : {}),
  };
}

function sanitizeHistoryPoint(
  point: TelemetryHistoryPoint,
  homeDir?: string,
): TelemetryHistoryPoint {
  const timestamp = sanitizeIsoTimestamp(point.timestamp) ?? new Date().toISOString();
  const source: TelemetryHistorySource = VALID_HISTORY_SOURCES.has(point.source)
    ? point.source
    : "manual_sync";
  const pools = Array.isArray(point.pools)
    ? point.pools.slice(0, 256).map((p) => sanitizePoolPoint(p, homeDir))
    : [];

  return {
    schemaVersion: 1,
    timestamp,
    source,
    pools,
    totalBurnUsd24h: round4(nonNegFinite(point.totalBurnUsd24h)),
    totalTurns24h: nonNegInt(point.totalTurns24h),
    totalTokens24h: nonNegInt(point.totalTokens24h),
    ledgerAvoidedPaygUsd: round4(nonNegFinite(point.ledgerAvoidedPaygUsd)),
    ledgerRescuedSpilloverUsd: round4(nonNegFinite(point.ledgerRescuedSpilloverUsd)),
    activeSessions: nonNegInt(point.activeSessions),
    stalledSessions: nonNegInt(point.stalledSessions),
  };
}

function isValidTelemetryHistoryPoint(item: unknown): item is TelemetryHistoryPoint {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const obj = item as Partial<TelemetryHistoryPoint>;
  if (obj.schemaVersion !== 1) return false;
  if (typeof obj.timestamp !== "string" || !Number.isFinite(Date.parse(obj.timestamp))) {
    return false;
  }
  if (!Array.isArray(obj.pools)) return false;
  if (
    typeof obj.totalBurnUsd24h !== "number" ||
    !Number.isFinite(obj.totalBurnUsd24h) ||
    typeof obj.totalTurns24h !== "number" ||
    !Number.isFinite(obj.totalTurns24h)
  ) {
    return false;
  }
  return true;
}

export function resolveTelemetryHistoryPath(store: HeadraceStore): string {
  return path.join(store.homeDir, "state", TELEMETRY_HISTORY_FILENAME);
}

export function resolveSubscriptionCostsPath(store: HeadraceStore): string {
  return path.join(store.homeDir, SUBSCRIPTION_COSTS_FILENAME);
}

function matchesProviderTelemetryToAccount(
  account: AccountRecord,
  providerTelemetry: LocalProviderTelemetry,
): boolean {
  if (account.id === providerTelemetry.accountId) return true;
  if (account.provider !== providerTelemetry.provider) return false;
  const accConfigDir = normalizeConfigDirCompare(account.configDir);
  const provConfigDir = normalizeConfigDirCompare(providerTelemetry.configDir);
  if (
    account.adapterKind &&
    account.adapterKind === providerTelemetry.adapterKind &&
    ((provConfigDir !== undefined && accConfigDir === provConfigDir) ||
      (providerTelemetry.useHostHome === true && account.useHostHome === true))
  ) {
    return true;
  }
  const accNorm = normalizeLabelKey(account.label);
  const provNorm = normalizeLabelKey(providerTelemetry.label);
  return accNorm.length > 0 && accNorm === provNorm;
}

function buildVirtualAccountFromProvider(
  providerTelemetry: LocalProviderTelemetry,
  capturedAt: string,
  homeDir?: string,
): AccountRecord {
  const safeId = sanitizeSafeIdentifier(providerTelemetry.accountId, "discovered", homeDir);
  const safeLabel = sanitizeHistoryLabel(providerTelemetry.label, homeDir, 80) || safeId;
  const safePlanGroup = normalizePlanGroup(providerTelemetry.planGroup);
  return {
    id: safeId,
    label: safeLabel,
    provider: providerTelemetry.provider,
    planName:
      sanitizeHistoryLabel(
        providerTelemetry.planTier ?? providerTelemetry.subscriptionType ?? "local-subscription",
        homeDir,
        64,
      ) || "local-subscription",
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

function collectPoolIdsForAccount(
  account: AccountRecord,
  windows: readonly QuotaWindow[],
  providerTelemetry?: LocalProviderTelemetry,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const addFromConfig = (cfg?: Record<string, unknown>) => {
    if (!cfg || typeof cfg !== "object") return;
    for (const rawKey of Object.keys(cfg)) {
      const safe = normalizePoolId(rawKey);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        ids.push(safe);
      }
    }
  };
  addFromConfig(account.quotaPools);
  addFromConfig(providerTelemetry?.quotaPools);
  for (const w of windows) {
    const safe = normalizePoolId(w.poolId);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      ids.push(safe);
    }
  }
  return ids;
}

function selectPrimaryWindow(windows: readonly QuotaWindow[]): QuotaWindow | undefined {
  if (windows.length === 0) return undefined;
  return [...windows].sort((a, b) => {
    const pa = PRIMARY_WINDOW_PRIORITY[a.kind] ?? 99;
    const pb = PRIMARY_WINDOW_PRIORITY[b.kind] ?? 99;
    if (pa !== pb) return pa - pb;
    const ra = Date.parse(a.resetsAt);
    const rb = Date.parse(b.resetsAt);
    if (Number.isFinite(ra) && Number.isFinite(rb) && ra !== rb) return ra - rb;
    return a.remainingFraction - b.remainingFraction;
  })[0];
}

function usageRowTokens(row: LocalUsageBreakdown): number {
  return (
    nonNegInt(row.inputTokens) +
    nonNegInt(row.outputTokens) +
    nonNegInt(row.thinkingTokens) +
    nonNegInt(row.cacheReadTokens) +
    nonNegInt(row.cacheCreationTokens)
  );
}

function normalizeUsageRowTo24h(row: LocalUsageBreakdown): {
  burnUsd: number;
  turns: number;
  tokens: number;
} {
  const rawCost = nonNegFinite(row.estimatedCostUsd);
  const rawTurns = nonNegInt(row.turns);
  const rawTokens = usageRowTokens(row);
  if (
    typeof row.windowHours === "number" &&
    Number.isFinite(row.windowHours) &&
    row.windowHours > 24
  ) {
    const scale = 24 / row.windowHours;
    return {
      burnUsd: round4(rawCost * scale),
      turns: Math.round(rawTurns * scale),
      tokens: Math.round(rawTokens * scale),
    };
  }
  return { burnUsd: round4(rawCost), turns: rawTurns, tokens: rawTokens };
}

function formatPoolLabel(
  baseLabel: string,
  poolId: string,
  poolLabelRaw?: string,
  homeDir?: string,
): string {
  const poolLabel = poolLabelRaw ? sanitizeHistoryLabel(poolLabelRaw, homeDir, 40) : undefined;
  const suffix = poolLabel && poolLabel !== baseLabel ? poolLabel : poolId;
  if (baseLabel.toLowerCase().endsWith(`(${suffix.toLowerCase()})`)) {
    return baseLabel;
  }
  return `${baseLabel} (${suffix})`;
}

/**
 * Builds a compact, zero-PII telemetry history snapshot from the live pool,
 * local telemetry snapshot, and optional spillover ledger summary.
 * Splits dual-pool accounts (e.g. Antigravity `gemini` + `3p`) into distinct pool entries.
 */
export function buildTelemetryHistoryPoint(params: {
  accounts: readonly AccountRecord[];
  telemetry?: LocalTelemetrySnapshot;
  savings?: SpilloverLedgerSummary;
  source: TelemetryHistorySource;
  nowMs?: number;
  homeDir?: string;
}): TelemetryHistoryPoint {
  const nowMs = params.nowMs ?? Date.now();
  const timestamp = new Date(nowMs).toISOString();
  const homeDir = params.homeDir;
  const telemetry = params.telemetry;

  const effectiveAccounts: AccountRecord[] =
    params.accounts.length > 0
      ? [...params.accounts]
      : (telemetry?.providers ?? [])
          .filter((p) => p.authenticated || p.provider === "local")
          .map((p) => buildVirtualAccountFromProvider(p, timestamp, homeDir));

  // Flatten usage rows (preferring telemetry.usageByModel when populated).
  const usageRows: LocalUsageBreakdown[] =
    telemetry && telemetry.usageByModel.length > 0
      ? telemetry.usageByModel
      : (telemetry?.providers ?? []).flatMap((p) => p.usage ?? []);

  interface PreparedAccountEntry {
    index: number;
    account: AccountRecord;
    matchedProvider?: LocalProviderTelemetry;
    mergedWindows: QuotaWindow[];
    safeAccountId: string;
    safeBaseLabel: string;
    safePlanName?: string;
    safePlanGroup?: string;
    accIdNorm: string;
    accLabelNorm: string;
    accIdCompact: string;
    accLabelCompact: string;
    provIdNorm: string;
    provLabelNorm: string;
    provIdCompact: string;
    provLabelCompact: string;
    isPrimary: boolean;
    targets: Array<{
      poolId?: string;
      burnUsd24h: number;
      turns24h: number;
      tokens24h: number;
    }>;
  }

  const preparedAccounts: PreparedAccountEntry[] = effectiveAccounts.map((account, index) => {
    const matchedProvider = telemetry?.providers.find((p) =>
      matchesProviderTelemetryToAccount(account, p),
    );
    const mergedWindows: QuotaWindow[] =
      account.quota.windows.length > 0 ? account.quota.windows : (matchedProvider?.windows ?? []);
    const poolIds = collectPoolIdsForAccount(account, mergedWindows, matchedProvider);
    const safeAccountId = sanitizeSafeIdentifier(account.id, "account", homeDir);
    const safeBaseLabel = sanitizeHistoryLabel(account.label, homeDir, 80) || safeAccountId;
    const safePlanName =
      sanitizeHistoryLabel(
        account.planName || matchedProvider?.planTier || matchedProvider?.subscriptionType,
        homeDir,
        64,
      ) || undefined;
    const safePlanGroup = normalizePlanGroup(account.planGroup ?? matchedProvider?.planGroup);
    const targets =
      poolIds.length > 0
        ? poolIds.map((pid) => ({ poolId: pid, burnUsd24h: 0, turns24h: 0, tokens24h: 0 }))
        : [{ burnUsd24h: 0, turns24h: 0, tokens24h: 0 }];

    return {
      index,
      account,
      matchedProvider,
      mergedWindows,
      safeAccountId,
      safeBaseLabel,
      safePlanName,
      safePlanGroup,
      accIdNorm: normalizeLabelKey(account.id),
      accLabelNorm: normalizeLabelKey(account.label),
      accIdCompact: normalizeCompactKey(account.id),
      accLabelCompact: normalizeCompactKey(account.label),
      provIdNorm: matchedProvider ? normalizeLabelKey(matchedProvider.accountId) : "",
      provLabelNorm: matchedProvider ? normalizeLabelKey(matchedProvider.label) : "",
      provIdCompact: matchedProvider ? normalizeCompactKey(matchedProvider.accountId) : "",
      provLabelCompact: matchedProvider ? normalizeCompactKey(matchedProvider.label) : "",
      isPrimary: isPrimaryAccountCandidate(account, matchedProvider),
      targets,
    };
  });

  const compareAccountPreference = (a: PreparedAccountEntry, b: PreparedAccountEntry): number => {
    const aPayg = a.account.billingKind === "api_payg" ? 1 : 0;
    const bPayg = b.account.billingKind === "api_payg" ? 1 : 0;
    if (aPayg !== bPayg) return aPayg - bPayg;

    const aInactive =
      a.account.health === "disabled" || a.account.health === "auth_expired" ? 1 : 0;
    const bInactive =
      b.account.health === "disabled" || b.account.health === "auth_expired" ? 1 : 0;
    if (aInactive !== bInactive) return aInactive - bInactive;

    const aPrimary = a.isPrimary ? 0 : 1;
    const bPrimary = b.isPrimary ? 0 : 1;
    if (aPrimary !== bPrimary) return aPrimary - bPrimary;

    const aHealthy = a.account.health === "healthy" ? 0 : 1;
    const bHealthy = b.account.health === "healthy" ? 0 : 1;
    if (aHealthy !== bHealthy) return aHealthy - bHealthy;

    const idCmp = a.account.id.localeCompare(b.account.id);
    return idCmp !== 0 ? idCmp : a.index - b.index;
  };

  const accountsByProvider = new Map<ProviderKind, PreparedAccountEntry[]>();
  for (const entry of preparedAccounts) {
    const list = accountsByProvider.get(entry.account.provider);
    if (list) list.push(entry);
    else accountsByProvider.set(entry.account.provider, [entry]);
  }

  // Attribute each usage row at most once:
  // 1. Strict exact profile/accountLabel match across all accounts for that provider.
  // 2. Canonical host-default alias (e.g. "Claude Code (Default)" -> `claude-code-primary`).
  // 3. Single-account provider match, OR provider-level fallback preferring primary/healthy account
  //    ONLY when the usage row truly has no specific profile label.
  for (let i = 0; i < usageRows.length; i += 1) {
    const row = usageRows[i];
    if (!row) continue;
    const candidates = accountsByProvider.get(row.provider);
    if (!candidates || candidates.length === 0) continue;

    const rowLabelNorm = normalizeLabelKey(row.accountLabel);
    const rowLabelCompact = normalizeCompactKey(row.accountLabel);

    let chosen: PreparedAccountEntry | undefined;

    if (rowLabelNorm.length > 0) {
      const exactMatches = candidates.filter(
        (c) =>
          (c.accLabelNorm.length > 0 && rowLabelNorm === c.accLabelNorm) ||
          (c.accIdNorm.length > 0 && rowLabelNorm === c.accIdNorm) ||
          (c.provLabelNorm.length > 0 && rowLabelNorm === c.provLabelNorm) ||
          (c.provIdNorm.length > 0 && rowLabelNorm === c.provIdNorm) ||
          (rowLabelCompact.length >= 3 &&
            (rowLabelCompact === c.accLabelCompact ||
              rowLabelCompact === c.accIdCompact ||
              rowLabelCompact === c.provLabelCompact ||
              rowLabelCompact === c.provIdCompact)),
      );
      if (exactMatches.length > 0) {
        chosen = [...exactMatches].sort(compareAccountPreference)[0];
      } else if (row.provider === "anthropic" && rowLabelNorm === "claude code default") {
        const primaryMatches = candidates.filter(
          (c) =>
            c.account.id === "claude-code-primary" ||
            c.matchedProvider?.accountId === "claude-code-primary" ||
            c.account.useHostHome === true ||
            c.matchedProvider?.useHostHome === true,
        );
        if (primaryMatches.length > 0) {
          chosen = [...primaryMatches].sort(compareAccountPreference)[0];
        }
      }
    }

    if (!chosen) {
      if (candidates.length === 1) {
        chosen = candidates[0];
      } else if (GENERIC_PROVIDER_USAGE_LABELS.has(rowLabelNorm)) {
        chosen = [...candidates].sort(compareAccountPreference)[0];
      }
    }

    if (!chosen) continue;

    let target = chosen.targets[0];
    if (chosen.targets.length > 1 || chosen.targets[0]?.poolId !== undefined) {
      const resolvedPool = resolveModelQuotaPool(chosen.account, row.model);
      target = chosen.targets.find((t) => t.poolId === resolvedPool);
    }
    if (!target) continue;

    const norm = normalizeUsageRowTo24h(row);
    target.burnUsd24h += norm.burnUsd;
    target.turns24h += norm.turns;
    target.tokens24h += norm.tokens;
  }

  const pools: TelemetryHistoryPoolPoint[] = [];
  for (const entry of preparedAccounts) {
    for (const target of entry.targets) {
      const poolId = target.poolId;
      const poolWindows = filterWindowsForPool(entry.mergedWindows, poolId);
      const primaryWin = selectPrimaryWindow(poolWindows);
      const weeklyWin = poolWindows.find((w) => w.kind === "weekly");
      const burstWin = poolWindows.find((w) => w.kind === "burst_5h");

      const poolCfgLabel =
        poolId !== undefined
          ? (entry.account.quotaPools?.[poolId]?.label ??
            entry.matchedProvider?.quotaPools?.[poolId]?.label)
          : undefined;
      const label =
        poolId !== undefined
          ? formatPoolLabel(entry.safeBaseLabel, poolId, poolCfgLabel, homeDir)
          : entry.safeBaseLabel;

      const key = poolId ? `${entry.safeAccountId}:${poolId}` : entry.safeAccountId;

      pools.push({
        key,
        accountId: entry.safeAccountId,
        label,
        provider: entry.account.provider,
        ...(entry.safePlanName ? { planName: entry.safePlanName } : {}),
        ...(entry.safePlanGroup ? { planGroup: entry.safePlanGroup } : {}),
        ...(poolId ? { poolId } : {}),
        billingKind: entry.account.billingKind,
        remainingPercent: primaryWin ? round1(clamp01(primaryWin.remainingFraction) * 100) : null,
        ...(weeklyWin
          ? { weeklyRemainingPercent: round1(clamp01(weeklyWin.remainingFraction) * 100) }
          : {}),
        ...(burstWin
          ? { burstRemainingPercent: round1(clamp01(burstWin.remainingFraction) * 100) }
          : {}),
        ...(primaryWin && sanitizeIsoTimestamp(primaryWin.resetsAt)
          ? { resetsAt: sanitizeIsoTimestamp(primaryWin.resetsAt) }
          : {}),
        burnUsd24h: round4(target.burnUsd24h),
        turns24h: nonNegInt(target.turns24h),
        tokens24h: nonNegInt(target.tokens24h),
      });
    }
  }

  let totalBurnUsd24h = 0;
  let totalTurns24h = 0;
  let totalTokens24h = 0;
  if (usageRows.length > 0) {
    for (const row of usageRows) {
      const norm = normalizeUsageRowTo24h(row);
      totalBurnUsd24h += norm.burnUsd;
      totalTurns24h += norm.turns;
      totalTokens24h += norm.tokens;
    }
  } else {
    for (const pool of pools) {
      totalBurnUsd24h += pool.burnUsd24h;
      totalTurns24h += pool.turns24h;
      totalTokens24h += pool.tokens24h ?? 0;
    }
    if (totalBurnUsd24h === 0 && telemetry && nonNegFinite(telemetry.totalEstimatedCostUsd) > 0) {
      totalBurnUsd24h = telemetry.totalEstimatedCostUsd;
    }
  }

  return sanitizeHistoryPoint(
    {
      schemaVersion: 1,
      timestamp,
      source: params.source,
      pools,
      totalBurnUsd24h: round4(totalBurnUsd24h),
      totalTurns24h: nonNegInt(totalTurns24h),
      totalTokens24h: nonNegInt(totalTokens24h),
      ledgerAvoidedPaygUsd: round4(nonNegFinite(params.savings?.estimatedAvoidedPaygUsd)),
      ledgerRescuedSpilloverUsd: round4(nonNegFinite(params.savings?.estimatedRescuedSpilloverUsd)),
      activeSessions: telemetry ? telemetry.activeSessions.length : 0,
      stalledSessions: telemetry ? telemetry.stalledSessions.length : 0,
    },
    homeDir,
  );
}

function readBoundedHistoryFileText(
  filePath: string,
  maxBytes: number,
): { text: string; fileSize: number } | null {
  assertNotSymlink(filePath);
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, openFlags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing to read non-regular telemetry history file: ${filePath}`);
    }
    if (stat.size === 0) {
      return { text: "", fileSize: 0 };
    }
    const bytesToRead = Math.min(stat.size, maxBytes);
    const startOffset = stat.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    let readTotal = 0;
    while (readTotal < bytesToRead) {
      const n = fs.readSync(fd, buf, readTotal, bytesToRead - readTotal, startOffset + readTotal);
      if (n <= 0) break;
      readTotal += n;
    }
    let text = buf.subarray(0, readTotal).toString("utf8");
    if (startOffset > 0) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
    }
    return { text, fileSize: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

function parseHistoryPointsFromText(text: string): TelemetryHistoryPoint[] {
  if (!text) return [];
  const lines = text.split("\n");
  const parsed: Array<{ point: TelemetryHistoryPoint; tsMs: number; idx: number }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) continue;
    try {
      const item = JSON.parse(trimmed) as unknown;
      if (isValidTelemetryHistoryPoint(item)) {
        const sanitized = sanitizeHistoryPoint(item);
        const tsMs = Date.parse(sanitized.timestamp);
        if (Number.isFinite(tsMs)) {
          parsed.push({ point: sanitized, tsMs, idx: i });
        }
      }
    } catch {
      // Skip malformed/truncated lines safely.
    }
  }
  parsed.sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.idx - b.idx));
  return parsed.map((entry) => entry.point);
}

function writeFileAtomicPrivate(filePath: string, content: string): void {
  assertNotSymlink(path.dirname(filePath));
  assertNotSymlink(filePath);
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    fs.writeSync(fd, content, 0, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    assertNotSymlink(filePath);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

/**
 * Appends a zero-PII telemetry history snapshot under cross-process `withVaultLock`,
 * enforcing `0600` + `O_NOFOLLOW` and atomically compacting the ring buffer whenever
 * line count exceeds `maxPoints + 128` or file size exceeds 4 MiB.
 */
export async function appendTelemetryHistoryPoint(
  store: HeadraceStore,
  point: TelemetryHistoryPoint,
  options?: { maxPoints?: number; maxFileBytes?: number; compactSlack?: number },
): Promise<{ appended: boolean; compacted: boolean; totalPoints: number }> {
  const maxPoints = Math.max(
    1,
    Math.min(Math.floor(options?.maxPoints ?? DEFAULT_HISTORY_MAX_POINTS), MAX_HISTORY_MAX_POINTS),
  );
  const compactSlack = Math.max(
    0,
    Math.floor(options?.compactSlack ?? TELEMETRY_HISTORY_COMPACT_SLACK),
  );
  const maxFileBytes = Math.max(
    4096,
    Math.min(
      Math.floor(options?.maxFileBytes ?? TELEMETRY_HISTORY_MAX_FILE_BYTES),
      TELEMETRY_HISTORY_MAX_FILE_BYTES,
    ),
  );

  const sanitized = sanitizeHistoryPoint(point, store.homeDir);
  store.initDirs();

  return withVaultLock(store.locksDir, "telemetry-history", async () => {
    const filePath = resolveTelemetryHistoryPath(store);
    assertNotSymlink(store.homeDir);
    assertNotSymlink(path.dirname(filePath));
    assertNotSymlink(filePath);
    try {
      const existingStat = fs.lstatSync(filePath);
      if (!existingStat.isFile()) {
        throw new Error(`Refusing to append to non-regular telemetry history file: ${filePath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const line = `${JSON.stringify(sanitized)}\n`;
    const appendFlags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW ?? 0);

    const fd = fs.openSync(filePath, appendFlags, 0o600);
    let fileSize = 0;
    try {
      const statBefore = fs.fstatSync(fd);
      if (!statBefore.isFile()) {
        throw new Error(`Refusing to append to non-regular telemetry history file: ${filePath}`);
      }
      try {
        fs.fchmodSync(fd, 0o600);
      } catch {
        // Ignore on filesystems without POSIX fchmod.
      }
      fs.writeSync(fd, line, undefined, "utf8");
      fileSize = fs.fstatSync(fd).size;
    } finally {
      fs.closeSync(fd);
    }

    const loaded = readBoundedHistoryFileText(filePath, TELEMETRY_HISTORY_MAX_READ_BYTES);
    const validPoints = loaded ? parseHistoryPointsFromText(loaded.text) : [sanitized];
    const rawLineCount = loaded
      ? loaded.text.split("\n").filter((l) => l.trim().length > 0).length
      : validPoints.length;

    const shouldCompact = rawLineCount > maxPoints + compactSlack || fileSize > maxFileBytes;
    if (!shouldCompact) {
      return { appended: true, compacted: false, totalPoints: validPoints.length };
    }

    const kept = validPoints.slice(-maxPoints);
    const serializedLines = kept.map((p) => JSON.stringify(p));
    let totalBytes = serializedLines.reduce((acc, l) => acc + Buffer.byteLength(l, "utf8") + 1, 0);
    while (totalBytes > maxFileBytes && serializedLines.length > 1) {
      const dropped = serializedLines.shift() ?? "";
      kept.shift();
      totalBytes -= Buffer.byteLength(dropped, "utf8") + 1;
    }

    const content = serializedLines.length > 0 ? `${serializedLines.join("\n")}\n` : "";
    writeFileAtomicPrivate(filePath, content);
    return { appended: true, compacted: true, totalPoints: kept.length };
  });
}

/**
 * Bounded `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` read (<= 6 MiB) of the telemetry history
 * ring buffer, skipping corrupt lines safely and returning chronologically sorted points.
 */
export function readTelemetryHistoryPoints(
  store: HeadraceStore,
  options?: {
    days?: number;
    sinceMs?: number;
    untilMs?: number;
    nowMs?: number;
    maxBytes?: number;
  },
): { points: TelemetryHistoryPoint[]; totalStoredPoints: number } {
  const filePath = resolveTelemetryHistoryPath(store);
  assertNotSymlink(store.homeDir);
  assertNotSymlink(path.dirname(filePath));

  const maxBytes = Math.max(
    1024,
    Math.min(
      Math.floor(options?.maxBytes ?? TELEMETRY_HISTORY_MAX_READ_BYTES),
      TELEMETRY_HISTORY_MAX_READ_BYTES,
    ),
  );

  const loaded = readBoundedHistoryFileText(filePath, maxBytes);
  if (!loaded || !loaded.text) {
    return { points: [], totalStoredPoints: 0 };
  }

  const allPoints = parseHistoryPointsFromText(loaded.text);
  const totalStoredPoints = allPoints.length;

  const nowMs = options?.nowMs ?? Date.now();
  const sinceMs =
    options?.sinceMs !== undefined && Number.isFinite(options.sinceMs)
      ? options.sinceMs
      : options?.days !== undefined && Number.isFinite(options.days) && options.days > 0
        ? nowMs - options.days * DAY_MS
        : undefined;
  const untilMs =
    options?.untilMs !== undefined && Number.isFinite(options.untilMs)
      ? options.untilMs
      : undefined;

  if (sinceMs === undefined && untilMs === undefined) {
    return { points: allPoints, totalStoredPoints };
  }

  const filtered = allPoints.filter((pt) => {
    const tsMs = Date.parse(pt.timestamp);
    if (!Number.isFinite(tsMs)) return false;
    if (sinceMs !== undefined && tsMs < sinceMs) return false;
    if (untilMs !== undefined && tsMs > untilMs) return false;
    return true;
  });

  return { points: filtered, totalStoredPoints };
}

function defineCleanCostProp(target: Record<string, number>, key: string, value: number): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sanitizeCostNumberMap(
  raw: unknown,
  validateKey: (key: string) => boolean,
  remainingBudget: { count: number },
): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  let count = 0;
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (remainingBudget.count <= 0) break;
    if (!key || key !== key.trim()) continue;
    if (UNSAFE_KEYS.has(key) || UNSAFE_KEYS.has(key.toLowerCase())) continue;
    if (!validateKey(key)) continue;
    const val = (raw as Record<string, unknown>)[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0 && val <= MAX_OVERRIDE_USD) {
      const rounded = round2(val);
      defineCleanCostProp(out, key, Object.is(rounded, -0) ? 0 : rounded);
      count += 1;
      remainingBudget.count -= 1;
    }
  }
  return count > 0 ? out : undefined;
}

function isSafeLoadedAccountKey(key: string): boolean {
  try {
    return assertSafeAccountId(key) === key && redactPotentialSecrets(key) === key;
  } catch {
    return false;
  }
}

function isSafeLoadedPlanGroupKey(key: string): boolean {
  return normalizePlanGroup(key) === key && redactPotentialSecrets(key) === key;
}

/**
 * Loads optional user subscription cost overrides from `$HEADRACE_HOME/subscription-costs.json`.
 * Safely ignores malformed entries, out-of-range values (> $10,000 or < $0), and prototype-pollution keys.
 */
export function loadSubscriptionCostOverrides(
  store: HeadraceStore,
): SubscriptionCostOverrideConfig {
  const costsPath = resolveSubscriptionCostsPath(store);
  let raw: unknown;
  try {
    assertNotSymlink(store.homeDir);
    raw = readJsonIfExists<unknown>(costsPath, null);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return {};
    }
    throw err;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const remainingBudget = { count: MAX_OVERRIDE_ENTRIES };
  const byAccountId = sanitizeCostNumberMap(
    obj.byAccountId,
    isSafeLoadedAccountKey,
    remainingBudget,
  );
  const byPlanGroup = sanitizeCostNumberMap(
    obj.byPlanGroup,
    isSafeLoadedPlanGroupKey,
    remainingBudget,
  );
  const byProvider = sanitizeCostNumberMap(
    obj.byProvider,
    (key) => VALID_PROVIDERS.has(key as ProviderKind),
    remainingBudget,
  ) as Partial<Record<ProviderKind, number>> | undefined;

  return {
    ...(obj.schemaVersion === 1 ? { schemaVersion: 1 as const } : {}),
    ...(byAccountId ? { byAccountId } : {}),
    ...(byPlanGroup ? { byPlanGroup } : {}),
    ...(byProvider ? { byProvider } : {}),
  };
}

function lookupOwnCost(
  map: Record<string, number> | undefined,
  key: string | undefined,
): number | undefined {
  if (!map || !key || UNSAFE_KEYS.has(key) || UNSAFE_KEYS.has(key.toLowerCase())) return undefined;
  if (Object.hasOwn(map, key)) {
    const v = map[key];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_OVERRIDE_USD) {
      const rounded = round2(v);
      return Object.is(rounded, -0) ? 0 : rounded;
    }
  }
  return undefined;
}

function lookupOwnPlanGroupCost(
  map: Record<string, number> | undefined,
  planGroup: string | undefined,
): number | undefined {
  if (!map || !planGroup) return undefined;
  const direct = lookupOwnCost(map, planGroup);
  if (direct !== undefined) return direct;
  const normalized = normalizePlanGroup(planGroup);
  if (!normalized) return undefined;
  if (normalized !== planGroup) {
    const normDirect = lookupOwnCost(map, normalized);
    if (normDirect !== undefined) return normDirect;
  }
  const lower = normalized.toLowerCase();
  for (const k of Object.keys(map)) {
    if (UNSAFE_KEYS.has(k) || UNSAFE_KEYS.has(k.toLowerCase())) continue;
    if (k.toLowerCase() === lower) {
      return lookupOwnCost(map, k);
    }
  }
  return undefined;
}

export type SubscriptionCostMatchedScope = "account" | "planGroup" | "provider" | "none";

function overrideScopeRank(scope: SubscriptionCostMatchedScope | undefined): number {
  switch (scope) {
    case "account":
      return 0;
    case "planGroup":
      return 1;
    case "provider":
      return 2;
    default:
      return 3;
  }
}

function resolveSubscriptionMonthlyCostWithScope(
  account: Pick<
    TelemetryHistoryPoolPoint,
    "accountId" | "provider" | "planName" | "planGroup" | "billingKind"
  >,
  overrides?: SubscriptionCostOverrideConfig,
): {
  monthlyUsd: number;
  costSource: "configured" | "inferred" | "local_free" | "api_payg";
  matchedScope: SubscriptionCostMatchedScope;
} {
  const byAccount = lookupOwnCost(overrides?.byAccountId, account.accountId);
  if (byAccount !== undefined) {
    return { monthlyUsd: byAccount, costSource: "configured", matchedScope: "account" };
  }

  const byPlanGroup = lookupOwnPlanGroupCost(overrides?.byPlanGroup, account.planGroup);
  if (byPlanGroup !== undefined) {
    return { monthlyUsd: byPlanGroup, costSource: "configured", matchedScope: "planGroup" };
  }

  if (account.billingKind === "local_free" || account.provider === "local") {
    return {
      monthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.local_free ?? 0,
      costSource: "local_free",
      matchedScope: "none",
    };
  }
  if (account.billingKind === "api_payg") {
    return { monthlyUsd: 0, costSource: "api_payg", matchedScope: "none" };
  }

  const byProvider = lookupOwnCost(
    overrides?.byProvider as Record<string, number> | undefined,
    account.provider,
  );
  if (byProvider !== undefined) {
    return { monthlyUsd: byProvider, costSource: "configured", matchedScope: "provider" };
  }

  const inferred = resolveInferredSubscriptionMonthlyCostUsd(account);
  return { ...inferred, matchedScope: "none" };
}

/**
 * Resolves the monthly fixed subscription cost for an account/pool from user overrides
 * (`byAccountId` -> `byPlanGroup` -> `byProvider`) or inferred plan defaults.
 */
export function resolveSubscriptionMonthlyCostUsd(
  account: Pick<
    TelemetryHistoryPoolPoint,
    "accountId" | "provider" | "planName" | "planGroup" | "billingKind"
  >,
  overrides?: SubscriptionCostOverrideConfig,
): { monthlyUsd: number; costSource: "configured" | "inferred" | "local_free" | "api_payg" } {
  const { monthlyUsd, costSource } = resolveSubscriptionMonthlyCostWithScope(account, overrides);
  return { monthlyUsd, costSource };
}

function resolveInferredSubscriptionMonthlyCostUsd(
  account: Pick<TelemetryHistoryPoolPoint, "provider" | "planName">,
): { monthlyUsd: number; costSource: "inferred" } {
  const plan = (account.planName ?? "").toLowerCase().trim();

  switch (account.provider) {
    case "anthropic": {
      if (/\b20x\b|max[-_\s]*20x|max[-_\s]*200|\$200/.test(plan)) {
        return {
          monthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.claude_max_20x ?? 200,
          costSource: "inferred",
        };
      }
      if (/\b5x\b|max[-_\s]*5x|max[-_\s]*100|\$100|\bmax\b/.test(plan)) {
        return {
          monthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.claude_max_5x ?? 100,
          costSource: "inferred",
        };
      }
      return {
        monthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.claude_pro ?? 20,
        costSource: "inferred",
      };
    }
    case "openai": {
      if (/(?:^|[\s_-])pro[\s_-]*max(?=$|[\s_-])/.test(plan)) {
        return {
          monthlyUsd:
            DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.chatgpt_promax ??
            DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.chatgpt_pro ??
            200,
          costSource: "inferred",
        };
      }
      if (/(?:^|[\s_-])pro(?=$|[\s_-])|\$200/.test(plan)) {
        return {
          monthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.chatgpt_pro ?? 200,
          costSource: "inferred",
        };
      }
      return {
        monthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.chatgpt_plus ?? 20,
        costSource: "inferred",
      };
    }
    case "google": {
      if (/\bultra\b|\$250/.test(plan)) {
        return {
          monthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.google_ai_ultra ?? 250,
          costSource: "inferred",
        };
      }
      return {
        monthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.google_ai_pro ?? 20,
        costSource: "inferred",
      };
    }
    case "antigravity": {
      if (/\bultra\b|\$250/.test(plan)) {
        return {
          monthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.google_ai_ultra ?? 250,
          costSource: "inferred",
        };
      }
      return {
        monthlyUsd: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.antigravity_default ?? 20,
        costSource: "inferred",
      };
    }
    default:
      return { monthlyUsd: 20, costSource: "inferred" };
  }
}

/**
 * Deterministically downsamples a time series to at most `maxPoints` entries while
 * always preserving the first point, last point, and per-bucket extrema (min & max).
 */
export function downsampleSeries<T>(
  items: readonly T[],
  maxPoints: number,
  getValue: (item: T) => number | null,
): T[] {
  const safeMax = Math.max(2, Math.floor(maxPoints));
  if (items.length <= safeMax) {
    return [...items];
  }
  const n = items.length;
  const first = items[0];
  const last = items[n - 1];
  if (!first || !last) return [];
  if (safeMax === 2) {
    return [first, last];
  }

  const chosen = new Set<number>([0, n - 1]);
  const interiorStart = 1;
  const interiorCount = n - 2;
  const innerBudget = safeMax - 2;
  const bucketCount = Math.max(1, Math.floor(innerBudget / 2));

  for (let b = 0; b < bucketCount; b += 1) {
    const start = interiorStart + Math.floor((b * interiorCount) / bucketCount);
    const end = interiorStart + Math.floor(((b + 1) * interiorCount) / bucketCount);
    if (start >= end) continue;

    let minIdx = -1;
    let maxIdx = -1;
    let minVal = Number.POSITIVE_INFINITY;
    let maxVal = Number.NEGATIVE_INFINITY;

    for (let idx = start; idx < end; idx += 1) {
      const item = items[idx];
      if (!item) continue;
      const val = getValue(item);
      if (val === null || !Number.isFinite(val)) continue;
      if (val < minVal) {
        minVal = val;
        minIdx = idx;
      }
      if (val > maxVal) {
        maxVal = val;
        maxIdx = idx;
      }
    }

    if (minIdx >= 0 && maxIdx >= 0) {
      if (minIdx <= maxIdx) {
        chosen.add(minIdx);
        chosen.add(maxIdx);
      } else {
        chosen.add(maxIdx);
        chosen.add(minIdx);
      }
    } else {
      chosen.add(Math.floor((start + end - 1) / 2));
    }
  }

  // Top up evenly if budget allows (e.g. odd innerBudget or single-value buckets).
  if (chosen.size < safeMax) {
    const step = interiorCount / (safeMax - chosen.size + 1);
    let cursor = interiorStart + step;
    while (chosen.size < safeMax && cursor < n - 1) {
      const idx = Math.min(n - 2, Math.max(1, Math.floor(cursor)));
      chosen.add(idx);
      cursor += step;
    }
  }

  const sortedIndices = [...chosen].sort((a, b) => a - b);
  return sortedIndices
    .slice(0, safeMax)
    .map((idx) => items[idx])
    .filter((item): item is T => item !== undefined);
}

interface PoolSampleEntry {
  ts: string;
  tsMs: number;
  utcDay: string;
  pool: TelemetryHistoryPoolPoint;
}

function sumPositiveIncrements(values: readonly number[]): number {
  if (values.length === 0) return 0;
  if (values.length === 1) return round4(nonNegFinite(values[0]));
  let total = 0;
  for (let i = 1; i < values.length; i += 1) {
    const prev = nonNegFinite(values[i - 1]);
    const curr = nonNegFinite(values[i]);
    if (curr > prev) {
      total += curr - prev;
    }
  }
  return round4(total);
}

function inferResetCycleFractionOfMonth(
  prevResetMs: number,
  currResetMs: number,
  sample: TelemetryHistoryPoolPoint,
): number {
  if (Number.isFinite(prevResetMs) && Number.isFinite(currResetMs) && currResetMs > prevResetMs) {
    const deltaMs = currResetMs - prevResetMs;
    const clampedMs = Math.max(HOUR_MS, Math.min(31 * DAY_MS, deltaMs));
    return clampedMs / MONTH_MS;
  }
  if (
    sample.weeklyRemainingPercent === undefined &&
    sample.burstRemainingPercent !== undefined &&
    sample.burstRemainingPercent !== null
  ) {
    return (5 * HOUR_MS) / MONTH_MS;
  }
  return (7 * DAY_MS) / MONTH_MS;
}

function inferUpcomingCycleFractionOfMonth(
  hoursToReset: number,
  sample: TelemetryHistoryPoolPoint,
): number {
  if (
    hoursToReset <= 6 &&
    sample.weeklyRemainingPercent === undefined &&
    sample.burstRemainingPercent !== undefined &&
    sample.burstRemainingPercent !== null
  ) {
    return (5 * HOUR_MS) / MONTH_MS;
  }
  if (hoursToReset > 7 * 24) {
    const cycleDays = Math.min(MONTH_DAYS, Math.ceil(hoursToReset / 24));
    return cycleDays / MONTH_DAYS;
  }
  return 7 / MONTH_DAYS;
}

/**
 * Computes honest subscription ROI, cost deduplication across dual pools & shared planGroups,
 * UTC-day deduplicated rolling-24h API value, reset-waste analytics, 24h UTC burn profile,
 * and downsampled sparkline series.
 */
export function computeSubscriptionRoiAnalytics(
  points: readonly TelemetryHistoryPoint[],
  options?: {
    days?: number;
    nowMs?: number;
    providerFilter?: ProviderKind;
    accountIdFilter?: string;
    costOverrides?: SubscriptionCostOverrideConfig;
    maxSeriesPoints?: number;
    includeSeries?: boolean;
    totalStoredPoints?: number;
    maxPoints?: number;
  },
): TelemetryHistoryReport {
  const days = Math.max(1, Math.min(90, Math.floor(options?.days ?? 7)));
  const maxPoints = Math.max(
    1,
    Math.min(MAX_HISTORY_MAX_POINTS, Math.floor(options?.maxPoints ?? DEFAULT_HISTORY_MAX_POINTS)),
  );
  const maxSeriesPoints = Math.max(12, Math.min(240, Math.floor(options?.maxSeriesPoints ?? 96)));
  const includeSeries = options?.includeSeries !== false;
  const providerFilter = options?.providerFilter;
  const accountIdFilter = options?.accountIdFilter;
  const hasFilter = Boolean(providerFilter || accountIdFilter);

  const sortedAll = points
    .map((pt, idx) => ({ pt, tsMs: Date.parse(pt.timestamp), idx }))
    .filter((entry) => Number.isFinite(entry.tsMs))
    .sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.idx - b.idx));

  const totalStoredPoints = options?.totalStoredPoints ?? sortedAll.length;
  const refNowMs =
    options?.nowMs ??
    (sortedAll.length > 0 ? (sortedAll[sortedAll.length - 1]?.tsMs ?? Date.now()) : Date.now());
  const capturedAt = new Date(options?.nowMs ?? Date.now()).toISOString();
  const sinceMs = refNowMs - days * DAY_MS;
  const untilMs =
    options?.nowMs !== undefined ? options.nowMs + 5 * MINUTE_MS : Number.POSITIVE_INFINITY;

  const windowed = sortedAll.filter((entry) => entry.tsMs >= sinceMs && entry.tsMs <= untilMs);

  const effectivePoints: Array<{
    pt: TelemetryHistoryPoint;
    tsMs: number;
    utcDay: string;
    pools: TelemetryHistoryPoolPoint[];
    burnUsd24h: number;
    turns24h: number;
  }> = [];

  for (const entry of windowed) {
    const matchingPools = hasFilter
      ? entry.pt.pools.filter(
          (p) =>
            (!providerFilter || p.provider === providerFilter) &&
            (!accountIdFilter || p.accountId === accountIdFilter),
        )
      : entry.pt.pools;

    if (hasFilter && matchingPools.length === 0) {
      continue;
    }

    const poolBurnSum = matchingPools.reduce((acc, p) => acc + nonNegFinite(p.burnUsd24h), 0);
    const poolTurnsSum = matchingPools.reduce((acc, p) => acc + nonNegInt(p.turns24h), 0);
    const burnUsd24h = hasFilter
      ? round4(poolBurnSum)
      : round4(Math.max(nonNegFinite(entry.pt.totalBurnUsd24h), poolBurnSum));
    const turns24h = hasFilter
      ? poolTurnsSum
      : Math.max(nonNegInt(entry.pt.totalTurns24h), poolTurnsSum);

    effectivePoints.push({
      pt: entry.pt,
      tsMs: entry.tsMs,
      utcDay: new Date(entry.tsMs).toISOString().slice(0, 10),
      pools: matchingPools,
      burnUsd24h,
      turns24h,
    });
  }

  const sampleCount = effectivePoints.length;
  const firstEntry = effectivePoints[0];
  const lastEntry = effectivePoints[sampleCount - 1];
  const oldestTimestamp = firstEntry ? firstEntry.pt.timestamp : null;
  const newestTimestamp = lastEntry ? lastEntry.pt.timestamp : null;
  const observedHours =
    firstEntry && lastEntry ? round2(Math.max(0, (lastEntry.tsMs - firstEntry.tsMs) / HOUR_MS)) : 0;

  // Group pool samples chronologically by canonical pool key.
  const poolSamplesByKey = new Map<string, PoolSampleEntry[]>();
  const overallUtcDays = new Set<string>();
  const overallDayPeakBurn = new Map<string, number>();

  for (const entry of effectivePoints) {
    overallUtcDays.add(entry.utcDay);
    overallDayPeakBurn.set(
      entry.utcDay,
      Math.max(overallDayPeakBurn.get(entry.utcDay) ?? 0, entry.burnUsd24h),
    );
    for (const pool of entry.pools) {
      const list = poolSamplesByKey.get(pool.key);
      const item: PoolSampleEntry = {
        ts: entry.pt.timestamp,
        tsMs: entry.tsMs,
        utcDay: entry.utcDay,
        pool,
      };
      if (list) {
        list.push(item);
      } else {
        poolSamplesByKey.set(pool.key, [item]);
      }
    }
  }

  // Deterministic ordering so cost deduplication across dual pools & shared planGroups is stable.
  const sortedPoolKeys = [...poolSamplesByKey.keys()].sort((a, b) => {
    const aList = poolSamplesByKey.get(a);
    const bList = poolSamplesByKey.get(b);
    const aLatest = aList?.[aList.length - 1]?.pool;
    const bLatest = bList?.[bList.length - 1]?.pool;
    const accCmp = (aLatest?.accountId ?? a).localeCompare(bLatest?.accountId ?? b);
    if (accCmp !== 0) return accCmp;
    const aHasPool = aLatest?.poolId ? 1 : 0;
    const bHasPool = bLatest?.poolId ? 1 : 0;
    if (aHasPool !== bHasPool) return aHasPool - bHasPool;
    return (aLatest?.poolId ?? "").localeCompare(bLatest?.poolId ?? "");
  });

  interface PreparedPoolMetrics {
    idx: number;
    key: string;
    samples: PoolSampleEntry[];
    latestSample: PoolSampleEntry;
    latest: TelemetryHistoryPoolPoint;
    resolvedCost: {
      monthlyUsd: number;
      costSource: "configured" | "inferred" | "local_free" | "api_payg";
      matchedScope?: SubscriptionCostMatchedScope;
    };
    planGroupScope?: string;
    peakBurnByUtcDay: Map<string, number>;
    estimatedApiValueRaw: number;
    totalTurnsObserved: number;
    poolObservedDays: number;
    monthlySubscriptionCostUsd: number;
    costSource: SubscriptionCostSource;
    proratedSubscriptionCostRaw: number;
    roiMultiple: number | null;
    netValueSavedUsd: number;
  }

  const preparedPools: PreparedPoolMetrics[] = [];
  for (const key of sortedPoolKeys) {
    const samples = poolSamplesByKey.get(key) ?? [];
    const latestSample = samples[samples.length - 1];
    if (!latestSample) continue;
    const latest = latestSample.pool;
    const resolvedCost = resolveSubscriptionMonthlyCostWithScope(latest, options?.costOverrides);
    const normalizedGroup = normalizePlanGroup(latest.planGroup)?.toLowerCase();
    const planGroupScope =
      normalizedGroup !== undefined ? `${latest.provider}:${normalizedGroup}` : undefined;

    // UTC-day de-duplicated rolling-24h burn & turns so 288 5-min samples in 1 day are never summed 288x.
    const peakBurnByUtcDay = new Map<string, number>();
    const peakTurnsByUtcDay = new Map<string, number>();
    for (const s of samples) {
      peakBurnByUtcDay.set(
        s.utcDay,
        Math.max(peakBurnByUtcDay.get(s.utcDay) ?? 0, nonNegFinite(s.pool.burnUsd24h)),
      );
      peakTurnsByUtcDay.set(
        s.utcDay,
        Math.max(peakTurnsByUtcDay.get(s.utcDay) ?? 0, nonNegInt(s.pool.turns24h)),
      );
    }

    let estimatedApiValueRaw = 0;
    for (const dayPeak of peakBurnByUtcDay.values()) {
      estimatedApiValueRaw += dayPeak;
    }
    let totalTurnsObserved = 0;
    for (const dayTurns of peakTurnsByUtcDay.values()) {
      totalTurnsObserved += dayTurns;
    }

    const poolObservedDays = Math.min(days, Math.max(1, peakBurnByUtcDay.size));
    const idx = preparedPools.length;
    preparedPools.push({
      idx,
      key,
      samples,
      latestSample,
      latest,
      resolvedCost,
      planGroupScope,
      peakBurnByUtcDay,
      estimatedApiValueRaw,
      totalTurnsObserved,
      poolObservedDays,
      monthlySubscriptionCostUsd: resolvedCost.monthlyUsd,
      costSource: resolvedCost.costSource,
      proratedSubscriptionCostRaw: resolvedCost.monthlyUsd * (poolObservedDays / MONTH_DAYS),
      roiMultiple: null,
      netValueSavedUsd: 0,
    });
  }

  // Group subscription pools that share a fixed monthly cost (either same `accountId`, e.g.
  // dual-pool Antigravity `gemini` + `3p`, or same `(provider, planGroup)`). Charge the fixed
  // subscription cost once to the highest-value pool (respecting explicit user overrides first)
  // and compute its `roiMultiple` across the combined subscription API value so shared-cost
  // sibling pools never distort subscription ROI.
  const parent = preparedPools.map((_, i) => i);
  const findRoot = (i: number): number => {
    let cur = i;
    while (parent[cur] !== cur) {
      const next = parent[cur] ?? cur;
      parent[cur] = parent[next] ?? next;
      cur = parent[cur] ?? cur;
    }
    return cur;
  };
  const unionRoots = (a: number, b: number): void => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const firstIdxByAccountId = new Map<string, number>();
  const firstIdxByPlanGroupScope = new Map<string, number>();
  for (const item of preparedPools) {
    if (
      item.resolvedCost.costSource === "local_free" ||
      item.resolvedCost.costSource === "api_payg"
    ) {
      continue;
    }
    const prevByAcc = firstIdxByAccountId.get(item.latest.accountId);
    if (prevByAcc !== undefined) {
      unionRoots(prevByAcc, item.idx);
    } else {
      firstIdxByAccountId.set(item.latest.accountId, item.idx);
    }
    if (item.planGroupScope !== undefined) {
      const prevByGroup = firstIdxByPlanGroupScope.get(item.planGroupScope);
      if (prevByGroup !== undefined) {
        unionRoots(prevByGroup, item.idx);
      } else {
        firstIdxByPlanGroupScope.set(item.planGroupScope, item.idx);
      }
    }
  }

  const subscriptionGroups = new Map<number, PreparedPoolMetrics[]>();
  for (const item of preparedPools) {
    if (
      item.resolvedCost.costSource === "local_free" ||
      item.resolvedCost.costSource === "api_payg"
    ) {
      item.monthlySubscriptionCostUsd = item.resolvedCost.monthlyUsd;
      item.costSource = item.resolvedCost.costSource;
      item.proratedSubscriptionCostRaw = 0;
      item.roiMultiple = null;
      item.netValueSavedUsd =
        item.costSource === "api_payg" ? 0 : round2(item.estimatedApiValueRaw);
      continue;
    }
    const root = findRoot(item.idx);
    const list = subscriptionGroups.get(root);
    if (list) list.push(item);
    else subscriptionGroups.set(root, [item]);
  }

  for (const members of subscriptionGroups.values()) {
    const sortedMembers = [...members].sort((a, b) => {
      const aCfg = a.resolvedCost.costSource === "configured" ? 0 : 1;
      const bCfg = b.resolvedCost.costSource === "configured" ? 0 : 1;
      if (aCfg !== bCfg) return aCfg - bCfg;
      const scopeDiff =
        overrideScopeRank(a.resolvedCost.matchedScope) -
        overrideScopeRank(b.resolvedCost.matchedScope);
      if (scopeDiff !== 0) return scopeDiff;
      if (b.estimatedApiValueRaw !== a.estimatedApiValueRaw) {
        return b.estimatedApiValueRaw - a.estimatedApiValueRaw;
      }
      const aPrimary = isPrimaryPoolIdentifier(a.latest) ? 0 : 1;
      const bPrimary = isPrimaryPoolIdentifier(b.latest) ? 0 : 1;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
      return a.idx - b.idx;
    });
    const winner = sortedMembers[0];
    if (!winner) continue;

    const groupUtcDays = new Set<string>();
    let groupCombinedApiValueRaw = 0;
    for (const member of members) {
      groupCombinedApiValueRaw += member.estimatedApiValueRaw;
      for (const utcDay of member.peakBurnByUtcDay.keys()) {
        groupUtcDays.add(utcDay);
      }
    }
    const groupObservedDays = Math.min(days, Math.max(1, groupUtcDays.size));
    const winnerMonthlyCost = winner.resolvedCost.monthlyUsd;
    const winnerProratedRaw = winnerMonthlyCost * (groupObservedDays / MONTH_DAYS);

    for (const member of members) {
      if (member.idx === winner.idx) {
        member.monthlySubscriptionCostUsd = winnerMonthlyCost;
        member.costSource = winner.resolvedCost.costSource;
        member.proratedSubscriptionCostRaw = winnerProratedRaw;
        member.roiMultiple =
          winnerProratedRaw > 0 ? round2(groupCombinedApiValueRaw / winnerProratedRaw) : null;
        member.netValueSavedUsd = round2(member.estimatedApiValueRaw - winnerProratedRaw);
      } else {
        member.monthlySubscriptionCostUsd = 0;
        member.costSource = "shared_plan_group";
        member.proratedSubscriptionCostRaw = 0;
        member.roiMultiple = null;
        member.netValueSavedUsd = round2(member.estimatedApiValueRaw);
      }
    }
  }

  const byAccount: AccountRoiAnalytics[] = [];
  const allPreResetRemainingPcts: number[] = [];
  const quotaByPoolSeries: TelemetryHistoryReport["series"]["quotaByPool"] = [];

  for (const item of preparedPools) {
    const {
      key,
      samples,
      latestSample,
      latest,
      estimatedApiValueRaw,
      totalTurnsObserved,
      poolObservedDays,
      monthlySubscriptionCostUsd,
      costSource,
      proratedSubscriptionCostRaw,
      roiMultiple,
      netValueSavedUsd,
    } = item;

    const estimatedApiValueUsd = round2(estimatedApiValueRaw);
    const projectedMonthlyApiValueUsd = round2(
      estimatedApiValueRaw * (MONTH_DAYS / poolObservedDays),
    );
    const proratedSubscriptionCostUsd = round2(proratedSubscriptionCostRaw);

    // Remaining & utilization metrics + quota reset detection.
    let minRemainingPercent: number | null = null;
    let minWeeklyPercent: number | null = null;
    let resetCount = 0;
    const poolPreResetPcts: number[] = [];
    let realizedResetWasteUsdRaw = 0;
    let lastResetIndex = -1;

    for (let i = 0; i < samples.length; i += 1) {
      const curr = samples[i];
      if (!curr) continue;
      const rem = curr.pool.remainingPercent;
      if (rem !== null && Number.isFinite(rem)) {
        minRemainingPercent =
          minRemainingPercent === null ? rem : Math.min(minRemainingPercent, rem);
      }
      const wk =
        curr.pool.weeklyRemainingPercent !== undefined && curr.pool.weeklyRemainingPercent !== null
          ? curr.pool.weeklyRemainingPercent
          : rem;
      if (wk !== null && Number.isFinite(wk)) {
        minWeeklyPercent = minWeeklyPercent === null ? wk : Math.min(minWeeklyPercent, wk);
      }

      if (i > 0) {
        const prev = samples[i - 1];
        if (!prev) continue;
        const prevResetMs = prev.pool.resetsAt ? Date.parse(prev.pool.resetsAt) : Number.NaN;
        const currResetMs = curr.pool.resetsAt ? Date.parse(curr.pool.resetsAt) : Number.NaN;
        const resetTimestampAdvanced =
          Number.isFinite(prevResetMs) &&
          Number.isFinite(currResetMs) &&
          currResetMs - prevResetMs > RESET_ADVANCE_THRESHOLD_MS;
        const remainingJumpedUp =
          prev.pool.remainingPercent !== null &&
          curr.pool.remainingPercent !== null &&
          curr.pool.remainingPercent - prev.pool.remainingPercent >= RESET_REMAINING_JUMP_POINTS;

        if (resetTimestampAdvanced || remainingJumpedUp) {
          resetCount += 1;
          lastResetIndex = i;
          if (prev.pool.remainingPercent !== null && Number.isFinite(prev.pool.remainingPercent)) {
            const prePct = clampPct(prev.pool.remainingPercent);
            poolPreResetPcts.push(prePct);
            allPreResetRemainingPcts.push(prePct);
            const cycleFrac = inferResetCycleFractionOfMonth(prevResetMs, currResetMs, prev.pool);
            realizedResetWasteUsdRaw += monthlySubscriptionCostUsd * cycleFrac * (prePct / 100);
          }
        }
      }
    }

    const latestRemainingPercent = latest.remainingPercent;
    const weeklyUtilizationPercent =
      minWeeklyPercent !== null ? round1(clampPct(100 - minWeeklyPercent)) : null;
    const realizedResetWastePercent =
      poolPreResetPcts.length > 0
        ? round1(poolPreResetPcts.reduce((a, b) => a + b, 0) / poolPreResetPcts.length)
        : null;
    const realizedResetWasteUsd = round2(realizedResetWasteUsdRaw);

    // Projected waste at next upcoming reset.
    let projectedResetWastePercent: number | null = null;
    let projectedResetWasteUsd = 0;
    const latestResetMs = latest.resetsAt ? Date.parse(latest.resetsAt) : Number.NaN;
    if (
      latestRemainingPercent !== null &&
      Number.isFinite(latestResetMs) &&
      latestResetMs > latestSample.tsMs
    ) {
      const hoursToReset = (latestResetMs - latestSample.tsMs) / HOUR_MS;
      const cycleStartIdx = lastResetIndex >= 0 ? lastResetIndex : 0;
      const cycleStartSample = samples[cycleStartIdx];
      let burnPctPerHour = 0;
      if (
        cycleStartSample &&
        cycleStartSample !== latestSample &&
        cycleStartSample.pool.remainingPercent !== null
      ) {
        const elapsedHours = (latestSample.tsMs - cycleStartSample.tsMs) / HOUR_MS;
        if (elapsedHours >= 0.05) {
          const drop = Math.max(0, cycleStartSample.pool.remainingPercent - latestRemainingPercent);
          burnPctPerHour = drop / elapsedHours;
        }
      }
      const projectedRem = clampPct(latestRemainingPercent - burnPctPerHour * hoursToReset);
      projectedResetWastePercent = round1(projectedRem);
      const upcomingCycleFrac = inferUpcomingCycleFractionOfMonth(hoursToReset, latest);
      projectedResetWasteUsd = round2(
        monthlySubscriptionCostUsd * upcomingCycleFrac * (projectedRem / 100),
      );
    }

    byAccount.push({
      key,
      accountId: latest.accountId,
      label: latest.label,
      provider: latest.provider,
      ...(latest.planName ? { planName: latest.planName } : {}),
      ...(latest.planGroup ? { planGroup: latest.planGroup } : {}),
      ...(latest.poolId ? { poolId: latest.poolId } : {}),
      billingKind: latest.billingKind,
      monthlySubscriptionCostUsd: round2(monthlySubscriptionCostUsd),
      proratedSubscriptionCostUsd,
      costSource,
      estimatedApiValueUsd,
      projectedMonthlyApiValueUsd,
      roiMultiple,
      netValueSavedUsd,
      latestRemainingPercent,
      minRemainingPercent: minRemainingPercent !== null ? round1(minRemainingPercent) : null,
      weeklyUtilizationPercent,
      resetCount,
      realizedResetWastePercent,
      realizedResetWasteUsd,
      projectedResetWastePercent,
      projectedResetWasteUsd,
      totalTurnsObserved,
      sampleCount: samples.length,
    });

    if (includeSeries) {
      const rawPoints = samples.map((s) => ({
        ts: s.ts,
        remainingPercent: s.pool.remainingPercent,
      }));
      quotaByPoolSeries.push({
        key,
        accountId: latest.accountId,
        label: latest.label,
        provider: latest.provider,
        ...(latest.poolId ? { poolId: latest.poolId } : {}),
        latestRemainingPercent,
        points: downsampleSeries(rawPoints, maxSeriesPoints, (p) => p.remainingPercent),
      });
    }
  }

  // Overall ROI aggregates.
  const ledgerAvoidedPaygUsdDelta = hasFilter
    ? 0
    : round2(sumPositiveIncrements(effectivePoints.map((e) => e.pt.ledgerAvoidedPaygUsd)));
  const ledgerRescuedSpilloverUsdDelta = hasFilter
    ? 0
    : round2(sumPositiveIncrements(effectivePoints.map((e) => e.pt.ledgerRescuedSpilloverUsd)));

  const subscriptionApiValueSum = byAccount
    .filter((a) => a.costSource !== "api_payg")
    .reduce((acc, a) => acc + a.estimatedApiValueUsd, 0);
  const paygApiValueSum = byAccount
    .filter((a) => a.costSource === "api_payg")
    .reduce((acc, a) => acc + a.estimatedApiValueUsd, 0);

  let overallDayDedupBurn = 0;
  for (const peak of overallDayPeakBurn.values()) {
    overallDayDedupBurn += peak;
  }
  const nonPaygOverallBurn = Math.max(0, overallDayDedupBurn - paygApiValueSum);

  const estimatedApiValueUsd =
    sampleCount === 0
      ? 0
      : round2(
          hasFilter
            ? subscriptionApiValueSum
            : Math.max(subscriptionApiValueSum, nonPaygOverallBurn, ledgerAvoidedPaygUsdDelta),
        );

  const overallObservedDays = Math.min(days, Math.max(1, overallUtcDays.size));
  const monthlySubscriptionCostUsd = round2(
    byAccount.reduce((acc, a) => acc + a.monthlySubscriptionCostUsd, 0),
  );
  const proratedSubscriptionCostRaw =
    sampleCount === 0 ? 0 : monthlySubscriptionCostUsd * (overallObservedDays / MONTH_DAYS);
  const proratedSubscriptionCostUsd = round2(proratedSubscriptionCostRaw);
  const projectedMonthlyApiValueUsd =
    sampleCount === 0 ? 0 : round2(estimatedApiValueUsd * (MONTH_DAYS / overallObservedDays));
  const roiMultiple =
    proratedSubscriptionCostRaw > 0
      ? round2(estimatedApiValueUsd / proratedSubscriptionCostRaw)
      : null;
  const netValueSavedUsd = round2(estimatedApiValueUsd - proratedSubscriptionCostRaw);

  const utilValues = byAccount
    .map((a) => a.weeklyUtilizationPercent)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const avgWeeklyUtilizationPercent =
    utilValues.length > 0
      ? round1(utilValues.reduce((a, b) => a + b, 0) / utilValues.length)
      : null;

  // Overall reset waste aggregates.
  const detectedResets = byAccount.reduce((acc, a) => acc + a.resetCount, 0);
  const realizedWasteUsd = round2(byAccount.reduce((acc, a) => acc + a.realizedResetWasteUsd, 0));
  const projectedWasteUsd = round2(byAccount.reduce((acc, a) => acc + a.projectedResetWasteUsd, 0));
  const totalEstimatedWasteUsd = round2(realizedWasteUsd + projectedWasteUsd);
  const avgPreResetRemainingPercent =
    allPreResetRemainingPcts.length > 0
      ? round1(
          allPreResetRemainingPcts.reduce((a, b) => a + b, 0) / allPreResetRemainingPcts.length,
        )
      : null;

  // 24-hour UTC burn profile & top-3 peak burn hours.
  const hourSampleCounts = new Array<number>(24).fill(0);
  const deltaBurnSums = new Array<number>(24).fill(0);
  const deltaTurnSums = new Array<number>(24).fill(0);
  const deltaCounts = new Array<number>(24).fill(0);
  const fallbackBurnSums = new Array<number>(24).fill(0);
  const fallbackTurnSums = new Array<number>(24).fill(0);
  let hasAnyPositiveDelta = false;

  for (let i = 0; i < effectivePoints.length; i += 1) {
    const curr = effectivePoints[i];
    if (!curr) continue;
    const hourUtc = new Date(curr.tsMs).getUTCHours();
    hourSampleCounts[hourUtc] = (hourSampleCounts[hourUtc] ?? 0) + 1;
    fallbackBurnSums[hourUtc] = (fallbackBurnSums[hourUtc] ?? 0) + curr.burnUsd24h / 24;
    fallbackTurnSums[hourUtc] = (fallbackTurnSums[hourUtc] ?? 0) + curr.turns24h / 24;

    if (i > 0) {
      const prev = effectivePoints[i - 1];
      if (!prev) continue;
      const dtHours = (curr.tsMs - prev.tsMs) / HOUR_MS;
      if (dtHours > 0 && dtHours <= MAX_DELTA_GAP_HOURS) {
        const dBurn = Math.max(0, curr.burnUsd24h - prev.burnUsd24h);
        const dTurns = Math.max(0, curr.turns24h - prev.turns24h);
        if (dBurn > 0 || dTurns > 0) {
          hasAnyPositiveDelta = true;
        }
        deltaBurnSums[hourUtc] = (deltaBurnSums[hourUtc] ?? 0) + dBurn / dtHours;
        deltaTurnSums[hourUtc] = (deltaTurnSums[hourUtc] ?? 0) + dTurns / dtHours;
        deltaCounts[hourUtc] = (deltaCounts[hourUtc] ?? 0) + 1;
      }
    }
  }

  const hourlyBurnProfile: HourlyBurnProfileEntry[] = [];
  for (let h = 0; h < 24; h += 1) {
    const count = hourSampleCounts[h] ?? 0;
    const dCount = deltaCounts[h] ?? 0;
    let avgBurn = 0;
    let avgTurns = 0;
    if (hasAnyPositiveDelta && dCount > 0) {
      avgBurn = round4((deltaBurnSums[h] ?? 0) / dCount);
      avgTurns = round2((deltaTurnSums[h] ?? 0) / dCount);
    } else if (!hasAnyPositiveDelta && count > 0) {
      avgBurn = round4((fallbackBurnSums[h] ?? 0) / count);
      avgTurns = round2((fallbackTurnSums[h] ?? 0) / count);
    }
    hourlyBurnProfile.push({
      hourUtc: h,
      avgBurnUsdPerHour: avgBurn,
      avgTurnsPerHour: avgTurns,
      sampleCount: count,
      isPeak: false,
    });
  }

  const rankedHours = [...hourlyBurnProfile]
    .filter((entry) => entry.avgBurnUsdPerHour > 0 || entry.avgTurnsPerHour > 0)
    .sort((a, b) => {
      if (b.avgBurnUsdPerHour !== a.avgBurnUsdPerHour) {
        return b.avgBurnUsdPerHour - a.avgBurnUsdPerHour;
      }
      if (b.avgTurnsPerHour !== a.avgTurnsPerHour) {
        return b.avgTurnsPerHour - a.avgTurnsPerHour;
      }
      return a.hourUtc - b.hourUtc;
    })
    .slice(0, 3);

  const peakHourSet = new Set(rankedHours.map((h) => h.hourUtc));
  for (const entry of hourlyBurnProfile) {
    if (peakHourSet.has(entry.hourUtc)) {
      entry.isPeak = true;
    }
  }

  const peakBurnHours = rankedHours.map((h) => ({
    hourUtc: h.hourUtc,
    labelUtc: `${String(h.hourUtc).padStart(2, "0")}:00Z`,
    avgBurnUsdPerHour: round2(h.avgBurnUsdPerHour),
    avgTurnsPerHour: round1(h.avgTurnsPerHour),
  }));

  const burnTimeline = includeSeries
    ? downsampleSeries(
        effectivePoints.map((e) => ({
          ts: e.pt.timestamp,
          totalBurnUsd24h: round2(e.burnUsd24h),
          totalTurns24h: e.turns24h,
          activeSessions: e.pt.activeSessions,
          stalledSessions: e.pt.stalledSessions,
        })),
        maxSeriesPoints,
        (entry) => entry.totalBurnUsd24h,
      )
    : [];

  return {
    capturedAt,
    days,
    maxPoints,
    sampleCount,
    totalStoredPoints,
    observedHours,
    oldestTimestamp,
    newestTimestamp,
    roi: {
      estimatedApiValueUsd,
      projectedMonthlyApiValueUsd,
      monthlySubscriptionCostUsd,
      proratedSubscriptionCostUsd,
      roiMultiple,
      netValueSavedUsd,
      ledgerAvoidedPaygUsdDelta,
      ledgerRescuedSpilloverUsdDelta,
      avgWeeklyUtilizationPercent,
    },
    resetWaste: {
      detectedResets,
      realizedWasteUsd,
      projectedWasteUsd,
      totalEstimatedWasteUsd,
      avgPreResetRemainingPercent,
    },
    peakBurnHours,
    hourlyBurnProfile,
    byAccount,
    series: {
      quotaByPool: includeSeries ? quotaByPoolSeries : [],
      burnTimeline,
    },
  };
}

/**
 * Renders a crisp Unicode block sparkline (`▁▂▃▄▅▆▇█`) for terminal output.
 */
export function renderUnicodeSparkline(
  values: readonly (number | null)[],
  options?: { min?: number; max?: number; width?: number },
): string {
  if (values.length === 0) return "-";
  const width = Math.max(1, Math.floor(options?.width ?? Math.min(values.length, 16)));

  const sampled: Array<number | null> = [];
  if (values.length <= width) {
    sampled.push(...values);
  } else {
    for (let i = 0; i < width; i += 1) {
      const idx = Math.min(
        values.length - 1,
        Math.round((i * (values.length - 1)) / Math.max(1, width - 1)),
      );
      sampled.push(values[idx] ?? null);
    }
  }

  const numeric = sampled.filter((v): v is number => v !== null && Number.isFinite(v));
  if (numeric.length === 0) return "·".repeat(sampled.length);

  const min = options?.min ?? Math.min(...numeric);
  const max = options?.max ?? Math.max(...numeric);
  const span = max - min;
  const maxBarIdx = SPARKLINE_BARS.length - 1;

  let out = "";
  for (const val of sampled) {
    if (val === null || !Number.isFinite(val)) {
      out += "·";
      continue;
    }
    const norm = span > 0 ? clamp01((val - min) / span) : val > 0 ? 0.5 : 0;
    const barIdx = Math.max(0, Math.min(maxBarIdx, Math.round(norm * maxBarIdx)));
    out += SPARKLINE_BARS[barIdx] ?? "▁";
  }
  return out;
}

function formatUsd(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return safe < 0 ? `-$${Math.abs(safe).toFixed(2)}` : `$${safe.toFixed(2)}`;
}

function formatSignedUsd(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  if (safe > 0) return `+$${safe.toFixed(2)}`;
  if (safe < 0) return `-$${Math.abs(safe).toFixed(2)}`;
  return "$0.00";
}

function formatCostCell(row: AccountRoiAnalytics): string {
  if (row.costSource === "shared_plan_group") return "$0 (shared)";
  if (row.costSource === "local_free") return "$0 (free)";
  if (row.costSource === "api_payg") return "PAYG";
  const tag = row.costSource === "configured" ? "cfg" : "est";
  return `$${row.monthlySubscriptionCostUsd.toFixed(0)}/mo (${tag})`;
}

function padCell(value: string, width: number, align: "left" | "right" = "left"): string {
  const str = value.length > width ? `${value.slice(0, Math.max(1, width - 1))}…` : value;
  return align === "right" ? str.padStart(width, " ") : str.padEnd(width, " ");
}

/**
 * Formats a `TelemetryHistoryReport` as a zero-dependency ASCII table with
 * Unicode sparkline bars (`▁▂▃▄▅▆▇█`), subscription ROI summary, reset-waste
 * breakdown, and peak UTC burn hours.
 */
export function formatHistoryReport(
  report: TelemetryHistoryReport,
  options?: { sparklineWidth?: number },
): string {
  const sparkWidth = Math.max(4, Math.min(24, Math.floor(options?.sparklineWidth ?? 12)));
  const lines: string[] = [];

  lines.push(
    `Headrace Telemetry History & Subscription ROI (${report.days}d window · ${report.sampleCount} samples · ${report.observedHours}h observed)`,
  );

  if (report.sampleCount === 0) {
    lines.push(
      "No telemetry history recorded yet. Run `headrace sync-local --apply` or start `headrace serve` to begin collecting snapshots.",
    );
    return lines.join("\n");
  }

  const roiStr = report.roi.roiMultiple !== null ? `${report.roi.roiMultiple.toFixed(2)}x` : "n/a";
  const utilStr =
    report.roi.avgWeeklyUtilizationPercent !== null
      ? `${report.roi.avgWeeklyUtilizationPercent.toFixed(1)}%`
      : "n/a";

  lines.push(
    `ROI: ${roiStr} | Est. API Value: ${formatUsd(report.roi.estimatedApiValueUsd)} (${formatUsd(report.roi.projectedMonthlyApiValueUsd)}/mo proj) | Sub Cost: ${formatUsd(report.roi.monthlySubscriptionCostUsd)}/mo (${formatUsd(report.roi.proratedSubscriptionCostUsd)} prorated) | Net Saved: ${formatSignedUsd(report.roi.netValueSavedUsd)}`,
  );

  lines.push(
    `Utilization: ${utilStr} avg | Reset Waste: ${formatUsd(report.resetWaste.totalEstimatedWasteUsd)} (realized ${formatUsd(report.resetWaste.realizedWasteUsd)} across ${report.resetWaste.detectedResets} resets, projected ${formatUsd(report.resetWaste.projectedWasteUsd)})`,
  );

  if (report.roi.ledgerAvoidedPaygUsdDelta > 0 || report.roi.ledgerRescuedSpilloverUsdDelta > 0) {
    lines.push(
      `Spillover Ledger Delta: avoided PAYG ${formatUsd(report.roi.ledgerAvoidedPaygUsdDelta)} | rescued expiring quota ${formatUsd(report.roi.ledgerRescuedSpilloverUsdDelta)}`,
    );
  }

  const sparkByKey = new Map<string, string>();
  for (const series of report.series.quotaByPool) {
    sparkByKey.set(
      series.key,
      renderUnicodeSparkline(
        series.points.map((p) => p.remainingPercent),
        { min: 0, max: 100, width: sparkWidth },
      ),
    );
  }

  if (report.byAccount.length > 0) {
    lines.push("");
    const headers = [
      { title: "Account / Pool", width: 26, align: "left" as const },
      { title: "Provider", width: 11, align: "left" as const },
      { title: "Sub Cost", width: 14, align: "right" as const },
      { title: "API Value", width: 10, align: "right" as const },
      { title: "ROI", width: 7, align: "right" as const },
      { title: "Util", width: 6, align: "right" as const },
      { title: "Left", width: 6, align: "right" as const },
      { title: "Waste", width: 8, align: "right" as const },
      { title: "Quota Trend", width: Math.max(11, sparkWidth), align: "left" as const },
    ];

    const headerLine = headers.map((h) => padCell(h.title, h.width, h.align)).join("  ");
    const sepLine = headers.map((h) => "-".repeat(h.width)).join("  ");
    lines.push(headerLine);
    lines.push(sepLine);

    for (const row of report.byAccount) {
      const cells = [
        padCell(row.label, headers[0]?.width ?? 26, "left"),
        padCell(row.provider, headers[1]?.width ?? 11, "left"),
        padCell(formatCostCell(row), headers[2]?.width ?? 14, "right"),
        padCell(formatUsd(row.estimatedApiValueUsd), headers[3]?.width ?? 10, "right"),
        padCell(
          row.roiMultiple !== null ? `${row.roiMultiple.toFixed(1)}x` : "-",
          headers[4]?.width ?? 7,
          "right",
        ),
        padCell(
          row.weeklyUtilizationPercent !== null
            ? `${Math.round(row.weeklyUtilizationPercent)}%`
            : "-",
          headers[5]?.width ?? 6,
          "right",
        ),
        padCell(
          row.latestRemainingPercent !== null ? `${Math.round(row.latestRemainingPercent)}%` : "-",
          headers[6]?.width ?? 6,
          "right",
        ),
        padCell(
          formatUsd(row.realizedResetWasteUsd + row.projectedResetWasteUsd),
          headers[7]?.width ?? 8,
          "right",
        ),
        padCell(sparkByKey.get(row.key) ?? "-", headers[8]?.width ?? sparkWidth, "left"),
      ];
      lines.push(cells.join("  "));
    }
  }

  lines.push("");
  if (report.peakBurnHours.length > 0) {
    const peaksStr = report.peakBurnHours
      .map(
        (p) =>
          `${p.labelUtc} (${formatUsd(p.avgBurnUsdPerHour)}/hr, ${p.avgTurnsPerHour} turns/hr)`,
      )
      .join(", ");
    lines.push(`Peak Burn Hours (UTC): ${peaksStr}`);
  } else {
    lines.push("Peak Burn Hours (UTC): none observed yet");
  }

  const hourlySpark = renderUnicodeSparkline(
    report.hourlyBurnProfile.map((h) => h.avgBurnUsdPerHour),
    { min: 0, width: 24 },
  );
  lines.push(`24h UTC Burn Profile:  00Z [${hourlySpark}] 23Z`);

  return lines.join("\n");
}
