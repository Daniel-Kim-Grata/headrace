import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AccountBillingKind,
  type AccountRecord,
  type AccountRunwayForecast,
  type ActiveSessionRecord,
  type AuditEntry,
  type AutoSyncStatus,
  HEADRACE_VERSION,
  type HeadraceStore,
  type HostInfraCheck,
  type HostInfraHealthSnapshot,
  type LocalProviderTelemetry,
  type LocalTelemetrySnapshot,
  type LocalUsageBreakdown,
  type PoolRunwayReport,
  type ProviderKind,
  QuotaAlertEngine,
  type QuotaAlertRecord,
  type QuotaWindow,
  type QuotaWindowKind,
  type RepoUsageBreakdown,
  type RoutingPreset,
  type RunwayPaceStatus,
  type SafeAlertsPayload,
  type SpilloverLedgerEntry,
  type StalledSessionRecord,
  type SwarmRunRecord,
  type TaskClass,
  type WatchOperationsSnapshot,
  buildAuthHealthReport,
  buildResetWindowRecommendations,
  collectHostInfraHealth,
  collectLocalTelemetry,
  computeEfficiencyReport,
  computePoolRunwayReport,
  extractSafeRepoName,
  formatWatchEfficiencyStrip,
  formatWatchOperationsLines,
  listSchedules,
  loadAlertStateFromStore,
  loadAutopilotDocument,
  mergeRepoUsageBreakdowns,
  normalizePlanGroup,
  projectSafeAlertsPayload,
  projectSafePoolRunwayReport,
  projectSafeWatchOperationsSnapshot,
  redactLocalPathsInTelemetryText,
  routeTask,
  sanitizeSafeRepoName,
  summarizeAuthHealthForWatch,
  summarizeAutopilotForWatch,
  summarizeEfficiencyForWatch,
  summarizeSchedulesForWatch,
  summarizeStoreLedger,
  syncLocalTelemetryToPool,
  withVaultLock,
} from "@headrace/core";
import { LAUNCH_AGENT_LABEL, getDaemonStatus, parseAutoSyncStatus } from "./daemon.js";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";
import {
  type WatchKeyAction,
  type WatchViewTab,
  createInitialWatchTuiState,
  createWatchKeyDecoder,
  parseWatchTabFlag,
  reduceWatchKeyEvent,
  renderWatchInlineKeybar,
  renderWatchTabBar,
  stripAnsiCodes,
  truncateAnsiText,
} from "./watchTui.js";

export const WATCH_CORE_TASK_CLASSES: readonly TaskClass[] = [
  "backend_implementation",
  "architecture_planning",
  "frontend_ui_design",
  "adversarial_code_review",
  "bug_triage_debugging",
  "fast_indexing_grep",
];

const TASK_CLASS_SHORT_LABELS: Record<string, string> = {
  backend_implementation: "Backend Impl",
  architecture_planning: "Architecture",
  frontend_ui_design: "Frontend UI",
  adversarial_code_review: "Code Review",
  bug_triage_debugging: "Bug Triage",
  fast_indexing_grep: "Fast Indexing",
};

const MAX_WATCH_FETCH_BYTES = 8 * 1024 * 1024;
const WATCH_FETCH_TIMEOUT_MS = 10_000;

export interface WatchPoolRow {
  accountId: string;
  label: string;
  provider: ProviderKind;
  adapterKind: string;
  planGroup?: string;
  shortPlanGroup?: string;
  poolId?: string;
  poolLabel?: string;
  billingKind: AccountBillingKind;
  health: string;
  authenticated: boolean;
  windows: Array<{
    kind: QuotaWindowKind;
    remainingFraction: number;
    remainingPercent: number;
    resetsAt: string;
    timeToResetMs: number;
  }>;
  ollama?: {
    reachable: boolean;
    installedModels: number;
    loadedModels: number;
    vramModels: Array<{ name: string; sizeVramBytes?: number; sizeBytes?: number }>;
  };
}

export interface WatchBestModelEntry {
  taskClass: TaskClass;
  accountId: string | null;
  accountLabel: string | null;
  modelId: string | null;
  poolId?: string;
  provider?: ProviderKind;
  score?: number;
  reason?: string;
}

export interface WatchRecentEvent {
  timestamp: string;
  source: "audit" | "swarm";
  kind: string;
  summary: string;
}

export interface WatchSnapshot {
  capturedAt: string;
  source: "local" | "gateway";
  gatewayUrl?: string;
  preset: RoutingPreset;
  windowHours: number;
  daemon: {
    label: string;
    installed: boolean;
    running: boolean;
    pid?: number;
    healthReachable: boolean;
    healthLatencyMs?: number;
    gatewayVersion?: string;
    cockpitUrl: string;
    autoSync?: AutoSyncStatus;
    error?: string;
  };
  pools: WatchPoolRow[];
  runway: PoolRunwayReport;
  bestModels: WatchBestModelEntry[];
  infra: HostInfraHealthSnapshot | null;
  recentEvents: WatchRecentEvent[];
  usageSummary: {
    totalEstimatedCostUsd: number;
    activeSessionsCount: number;
    stalledSessionsCount: number;
    rescuedSpilloverUsd: number;
    avoidedPaygUsd: number;
  };
  warnings: string[];
  alerts?: SafeAlertsPayload;
  byRepo?: RepoUsageBreakdown[];
  usageByModel?: LocalUsageBreakdown[];
  activeSessions?: ActiveSessionRecord[];
  stalledSessions?: StalledSessionRecord[];
  operations?: WatchOperationsSnapshot;
}

export interface RenderWatchFrameOptions {
  color?: boolean;
  width?: number;
  tick?: number;
  intervalSec?: number;
  tab?: WatchViewTab;
  showKeybar?: boolean;
  statusMessage?: string;
  statusKind?: "info" | "ok" | "warn" | "error";
  interactive?: boolean;
}

export interface CollectWatchSnapshotOptions {
  store: HeadraceStore;
  helpers: CliCommandHelpers;
  homeOverride?: string;
  plistDir?: string;
  gatewayUrl?: string;
  authTokenFile?: string;
  includeAlerts?: boolean;
  includeOperations?: boolean;
  preset: RoutingPreset;
  windowHours: number;
  ollamaBaseUrl?: string;
  deps?: CliRuntimeDeps;
  signal?: AbortSignal;
}

// ============================================================================
// Pure Formatting Helpers (zero dependencies)
// ============================================================================

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function formatShortPlanGroup(planGroup?: string): string | undefined {
  const safe = normalizePlanGroup(planGroup);
  if (!safe) return undefined;
  const parts = safe.split(":");
  const tail = parts[parts.length - 1] ?? safe;
  return tail.length > 14 ? tail.slice(0, 14) : tail;
}

function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const mins = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(mins / (60 * 24));
  const hours = Math.floor((mins % (60 * 24)) / 60);
  const remMins = mins % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${remMins}m`;
  return `${remMins}m`;
}

function formatHoursCompact(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return "—";
  if (hours <= 0) return "0m";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function formatGiB(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  const gib = bytes / (1024 * 1024 * 1024);
  if (gib >= 1) return `${gib.toFixed(1)}G`;
  return `${Math.round(bytes / (1024 * 1024))}M`;
}

function formatWindowShortTag(kind: QuotaWindowKind): string {
  switch (kind) {
    case "burst_5h":
      return "5h";
    case "weekly":
      return "wk";
    case "monthly":
      return "mo";
    case "daily":
      return "dy";
    case "credits":
      return "cr";
  }
}

function renderBar(fraction: number, width = 8): string {
  const c = clamp01(fraction);
  const filled = Math.round(c * width);
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}]`;
}

function truncateText(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 1)}…`;
}

function resolveColorEnabled(
  explicitColor: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (explicitColor !== undefined) return explicitColor;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if ((env.TERM ?? "").trim().toLowerCase() === "dumb") return false;
  return true;
}

interface AnsiPalette {
  bold: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  magenta: (s: string) => string;
}

function createPalette(color: boolean): AnsiPalette {
  if (!color) {
    const id = (s: string) => s;
    return { bold: id, dim: id, cyan: id, green: id, yellow: id, red: id, magenta: id };
  }
  return {
    bold: (s) => `\x1b[1m${s}\x1b[0m`,
    dim: (s) => `\x1b[2m${s}\x1b[0m`,
    cyan: (s) => `\x1b[36m${s}\x1b[0m`,
    green: (s) => `\x1b[32m${s}\x1b[0m`,
    yellow: (s) => `\x1b[33m${s}\x1b[0m`,
    red: (s) => `\x1b[31m${s}\x1b[0m`,
    magenta: (s) => `\x1b[35m${s}\x1b[0m`,
  };
}

function formatPaceBadge(
  paceStatus: RunwayPaceStatus,
  projectedHoursToExhaustion: number | null,
  palette: AnsiPalette,
): string {
  switch (paceStatus) {
    case "surplus_expiring":
      return palette.cyan("[SURPLUS]");
    case "burning_fast": {
      const eta =
        projectedHoursToExhaustion !== null
          ? ` ~${formatHoursCompact(projectedHoursToExhaustion)}`
          : "";
      return palette.yellow(`[BURN FAST${eta}]`);
    }
    case "exhausted":
      return palette.red("[EXHAUSTED]");
    default:
      return palette.green("[ON PACE]");
  }
}

function formatAlertSeverityBadge(
  severity: QuotaAlertRecord["severity"],
  palette: AnsiPalette,
): string {
  switch (severity) {
    case "critical":
      return palette.red("[CRIT]");
    case "warning":
      return palette.yellow("[WARN]");
    default:
      return palette.cyan("[INFO]");
  }
}

function formatAutoSyncCompact(autoSync: AutoSyncStatus | undefined, palette: AnsiPalette): string {
  if (!autoSync) return palette.dim("unknown");
  if (!autoSync.enabled) return palette.dim("disabled");
  const sec = Math.max(1, Math.round(autoSync.intervalMs / 1000));
  if (autoSync.lastError) {
    return palette.red(`! error (${truncateText(scrubWatchText(autoSync.lastError), 32)})`);
  }
  const lastOk = autoSync.lastSuccessAt ? `${autoSync.lastSuccessAt.slice(11, 19)}Z` : "pending";
  return palette.green(`✓ ${sec}s · ${autoSync.runsTotal} runs · ok ${lastOk}`);
}

function stripControlChars(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = raw[i + 1];
      if (next === "[") {
        let j = i + 2;
        while (j < raw.length) {
          const b = raw.charCodeAt(j);
          if (b >= 0x30 && b <= 0x3f) {
            j += 1;
          } else {
            break;
          }
        }
        while (j < raw.length) {
          const b = raw.charCodeAt(j);
          if (b >= 0x20 && b <= 0x2f) {
            j += 1;
          } else {
            break;
          }
        }
        if (j < raw.length && raw.charCodeAt(j) >= 0x40 && raw.charCodeAt(j) <= 0x7e) {
          i = j + 1;
          continue;
        }
      } else if (next === "]") {
        let j = i + 2;
        let closed = false;
        while (j < raw.length) {
          if (raw.charCodeAt(j) === 0x07) {
            i = j + 1;
            closed = true;
            break;
          }
          if (raw.charCodeAt(j) === 0x1b && raw[j + 1] === "\\") {
            i = j + 2;
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) continue;
      } else if (next === "O" && i + 2 < raw.length) {
        const b = raw.charCodeAt(i + 2);
        if (b >= 0x40 && b <= 0x7e) {
          i += 3;
          continue;
        }
      }
      // Unterminated or lone ESC: drop the ESC byte without eating following text.
      i += 1;
      continue;
    }
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    } else if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
      out += raw[i] ?? "";
    }
    i += 1;
  }
  return out;
}

function scrubWatchText(raw: string, homeDir?: string): string {
  if (typeof raw !== "string" || !raw) return "";
  return redactLocalPathsInTelemetryText(stripControlChars(raw), homeDir);
}

function scrubInfraDetails(
  details: Record<string, unknown> | undefined,
  scrubFn: (text: string) => string,
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    out[k] = typeof v === "string" ? scrubFn(v) : v;
  }
  return out;
}

function formatStatusToastLine(
  message: string,
  kind: "info" | "ok" | "warn" | "error" | undefined,
  palette: AnsiPalette,
  width: number,
): string {
  const clean = scrubWatchText(message).replace(/\s+/g, " ");
  const tag =
    kind === "ok"
      ? palette.green("[OK]")
      : kind === "warn"
        ? palette.yellow("[WARN]")
        : kind === "error"
          ? palette.red("[ERR]")
          : palette.cyan("[INFO]");
  return truncateAnsiText(`Status: ${tag} ${clean}`, width);
}

// ============================================================================
// Snapshot Collection (Local Direct + Gateway Parallel Fetch)
// ============================================================================

async function requestJsonBounded(
  fetchFn: typeof fetch,
  url: string,
  options: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal;
  },
): Promise<{ ok: boolean; status: number; latencyMs: number; json?: unknown; error?: string }> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WATCH_FETCH_TIMEOUT_MS);
  timer.unref?.();
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const reqHeaders: Record<string, string> = {
      accept: "application/json",
      ...options.headers,
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    };
    const res = await fetchFn(url, {
      method: options.method,
      headers: reqHeaders,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      redirect: "error",
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - started);
    let text: string;
    if (!res.body) {
      text = await res.text();
      if (Buffer.byteLength(text, "utf8") > MAX_WATCH_FETCH_BYTES) {
        return { ok: false, status: res.status, latencyMs, error: "Response too large" };
      }
    } else {
      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > MAX_WATCH_FETCH_BYTES) {
              await reader.cancel().catch(() => {});
              return { ok: false, status: res.status, latencyMs, error: "Response too large" };
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          }
        }
      } finally {
        reader.releaseLock();
      }
      text = Buffer.concat(chunks, total).toString("utf8");
    }

    let parsedJson: unknown;
    if (text.trim()) {
      try {
        parsedJson = JSON.parse(text) as unknown;
      } catch {
        if (!res.ok) {
          return { ok: false, status: res.status, latencyMs, error: `HTTP ${res.status}` };
        }
        return { ok: false, status: res.status, latencyMs, error: "Invalid JSON response" };
      }
    }

    if (!res.ok) {
      const errDetail =
        parsedJson &&
        typeof parsedJson === "object" &&
        !Array.isArray(parsedJson) &&
        typeof (parsedJson as Record<string, unknown>).error === "string"
          ? `HTTP ${res.status}: ${(parsedJson as Record<string, unknown>).error as string}`
          : text.trim()
            ? `HTTP ${res.status}: ${text.trim()}`
            : `HTTP ${res.status}`;
      return { ok: false, status: res.status, latencyMs, json: parsedJson, error: errDetail };
    }
    return { ok: true, status: res.status, latencyMs, json: parsedJson ?? {} };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Math.max(0, Date.now() - started),
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

async function fetchJsonBounded(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; latencyMs: number; json?: unknown; error?: string }> {
  return requestJsonBounded(fetchFn, url, { method: "GET", headers, signal });
}

function mapQuotaWindowForWatch(w: QuotaWindow, nowMs: number) {
  const remainingFraction = clamp01(w.remainingFraction);
  const resetMs = Date.parse(w.resetsAt);
  return {
    kind: w.kind,
    remainingFraction,
    remainingPercent: Math.round(remainingFraction * 100),
    resetsAt: w.resetsAt,
    timeToResetMs: Number.isFinite(resetMs) ? Math.max(0, resetMs - nowMs) : 0,
  };
}

function expandPoolRowsFromAccount(
  account: AccountRecord,
  nowMs: number,
  ollamaSummary?: WatchPoolRow["ollama"],
  homeDir?: string,
): WatchPoolRow[] {
  const safePlanGroup = normalizePlanGroup(account.planGroup);
  const shortPlanGroup = formatShortPlanGroup(safePlanGroup);
  const safeLabel =
    scrubWatchText(account.label, homeDir) || scrubWatchText(account.id, homeDir) || account.id;

  if (account.adapterKind === "ollama") {
    return [
      {
        accountId: account.id,
        label: safeLabel,
        provider: account.provider,
        adapterKind: account.adapterKind,
        ...(safePlanGroup ? { planGroup: safePlanGroup, shortPlanGroup } : {}),
        billingKind: account.billingKind,
        health: account.health,
        authenticated: account.health !== "auth_expired" && account.health !== "disabled",
        windows: [],
        ollama: ollamaSummary ?? {
          reachable: account.health === "healthy",
          installedModels: account.models.length,
          loadedModels: 0,
          vramModels: [],
        },
      },
    ];
  }

  const poolIds = [
    ...new Set([
      ...Object.keys(account.quotaPools ?? {}),
      ...account.quota.windows.map((w) => w.poolId).filter((id): id is string => Boolean(id)),
    ]),
  ];

  if (poolIds.length > 0) {
    const ordered = [
      ...["gemini", "3p"].filter((id) => poolIds.includes(id)),
      ...poolIds.filter((id) => id !== "gemini" && id !== "3p"),
    ];
    return ordered.map((poolId) => {
      const poolLabel =
        scrubWatchText(account.quotaPools?.[poolId]?.label ?? poolId, homeDir) || poolId;
      const shortPool = poolId === "gemini" ? "Gemini" : poolId === "3p" ? "3P" : poolLabel;
      const wins = account.quota.windows
        .filter((w) => w.poolId === poolId)
        .map((w) => mapQuotaWindowForWatch(w, nowMs));
      return {
        accountId: account.id,
        label: `${safeLabel} · ${shortPool}`,
        provider: account.provider,
        adapterKind: account.adapterKind ?? "openai_compat",
        ...(safePlanGroup ? { planGroup: safePlanGroup, shortPlanGroup } : {}),
        poolId,
        poolLabel,
        billingKind: account.billingKind,
        health: account.health,
        authenticated: account.health !== "auth_expired",
        windows: wins,
      };
    });
  }

  return [
    {
      accountId: account.id,
      label: safeLabel,
      provider: account.provider,
      adapterKind: account.adapterKind ?? "openai_compat",
      ...(safePlanGroup ? { planGroup: safePlanGroup, shortPlanGroup } : {}),
      billingKind: account.billingKind,
      health: account.health,
      authenticated: account.health !== "auth_expired",
      windows: account.quota.windows.map((w) => mapQuotaWindowForWatch(w, nowMs)),
    },
  ];
}

function buildVirtualAccountFromTelemetry(
  p: LocalProviderTelemetry,
  capturedAt: string,
  homeDir?: string,
): AccountRecord {
  const safePlanGroup = normalizePlanGroup(p.planGroup);
  return {
    id: p.accountId,
    label: scrubWatchText(p.label, homeDir) || p.accountId,
    provider: p.provider,
    planName: p.planTier ?? p.subscriptionType ?? "discovered",
    ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
    billingKind: p.provider === "local" ? "local_free" : "subscription",
    adapterKind: p.adapterKind,
    ...(p.quotaPools ? { quotaPools: p.quotaPools } : {}),
    models: [...p.models],
    maxConcurrency: 2,
    activeTasks: 0,
    zeroDataRetention: p.provider === "local",
    allowedTrustTiers: ["public", "private"],
    health: p.authenticated ? "healthy" : "auth_expired",
    reliabilityScore: 0.95,
    quota: {
      capturedAt,
      source: "local_telemetry",
      windows: p.windows.map((w) => ({ ...w })),
    },
  };
}

function computeBestModelsMatrix(
  accounts: readonly AccountRecord[],
  preset: RoutingPreset,
  nowMs: number,
  routerOptions?: Parameters<typeof routeTask>[2],
  homeDir?: string,
): WatchBestModelEntry[] {
  const mutableAccounts = [...accounts];
  return WATCH_CORE_TASK_CLASSES.map((taskClass) => {
    const decision = routeTask(
      mutableAccounts,
      {
        promptSummary: `watch:${taskClass}`,
        taskClass,
        preset,
      },
      { ...routerOptions, nowMs },
    );
    const sel = decision.selected;
    if (!sel) {
      return {
        taskClass,
        accountId: null,
        accountLabel: null,
        modelId: null,
        reason: truncateText(scrubWatchText(decision.explanation, homeDir), 60),
      };
    }
    return {
      taskClass,
      accountId: sel.accountId,
      accountLabel: scrubWatchText(sel.accountLabel, homeDir) || sel.accountId,
      modelId: sel.modelId,
      ...(sel.poolId ? { poolId: sel.poolId } : {}),
      provider: sel.provider,
      score: Math.round(sel.breakdown.totalScore * 100) / 100,
      reason: sel.reasons[0] ? scrubWatchText(sel.reasons[0], homeDir) : undefined,
    };
  });
}

function buildRecentEvents(
  auditEntries: readonly AuditEntry[],
  swarms: ReadonlyArray<{
    swarmId: string;
    goal: string;
    topology: string;
    status: string;
    updatedAt?: string;
    createdAt?: string;
  }>,
  homeDir?: string,
  scrubFn?: (text: string) => string,
): WatchRecentEvent[] {
  const scrub = scrubFn ?? ((text: string) => scrubWatchText(text, homeDir));
  const events: WatchRecentEvent[] = [];
  for (const entry of auditEntries) {
    events.push({
      timestamp: entry.timestamp,
      source: "audit",
      kind: scrub(entry.kind) || entry.kind,
      summary: scrub(entry.summary),
    });
  }
  for (const s of swarms) {
    events.push({
      timestamp: s.updatedAt ?? s.createdAt ?? "",
      source: "swarm",
      kind: `swarm:${scrub(s.status) || s.status}`,
      summary: scrub(`${s.swarmId} [${s.topology}] ${s.goal}`),
    });
  }
  events.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  return events.slice(0, 8);
}

function scrubUsageByModelForWatch(
  rows: readonly LocalUsageBreakdown[],
  scrubFn: (text: string) => string,
): LocalUsageBreakdown[] {
  return rows
    .filter((r): r is LocalUsageBreakdown => Boolean(r && typeof r === "object" && r.model))
    .map((r) => ({
      ...r,
      accountLabel: scrubFn(r.accountLabel || r.provider),
      model: scrubFn(r.model),
      inputTokens: Number.isFinite(r.inputTokens) ? Math.max(0, Math.floor(r.inputTokens)) : 0,
      outputTokens: Number.isFinite(r.outputTokens) ? Math.max(0, Math.floor(r.outputTokens)) : 0,
      estimatedCostUsd: Number.isFinite(r.estimatedCostUsd) ? Math.max(0, r.estimatedCostUsd) : 0,
      turns: Number.isFinite(r.turns) ? Math.max(0, Math.floor(r.turns)) : 0,
    }))
    .sort(
      (a, b) =>
        b.estimatedCostUsd - a.estimatedCostUsd ||
        b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
    )
    .slice(0, 12);
}

function scrubActiveSessionsForWatch(
  sessions: readonly ActiveSessionRecord[],
  homeDir: string | undefined,
  scrubFn: (text: string) => string,
): ActiveSessionRecord[] {
  return sessions
    .filter((s): s is ActiveSessionRecord => Boolean(s && typeof s === "object" && s.sessionId))
    .map((s) => {
      const safeRepo = s.cwd ? extractSafeRepoName(s.cwd, homeDir) : undefined;
      const safeModel = typeof s.model === "string" ? scrubFn(s.model) : undefined;
      return {
        provider: s.provider,
        accountLabel: scrubFn(s.accountLabel || s.provider),
        sessionId: scrubFn(s.sessionId),
        ...(typeof s.pid === "number" ? { pid: s.pid } : {}),
        ...(safeRepo ? { cwd: safeRepo } : {}),
        ...(safeModel ? { model: safeModel } : {}),
        status: s.status,
        ...(s.startedAt ? { startedAt: s.startedAt } : {}),
        updatedAt: s.updatedAt,
        source: scrubFn(s.source || ""),
      };
    });
}

function scrubStalledSessionsForWatch(
  sessions: readonly StalledSessionRecord[],
  homeDir: string | undefined,
  scrubFn: (text: string) => string,
): StalledSessionRecord[] {
  return sessions
    .filter((s): s is StalledSessionRecord => Boolean(s && typeof s === "object" && s.sessionId))
    .map((s) => {
      const safeRepo = s.cwd ? extractSafeRepoName(s.cwd, homeDir) : undefined;
      const safeRecAccountId =
        typeof s.recommendedAccountId === "string" ? scrubFn(s.recommendedAccountId) : undefined;
      const safeRecModelId =
        typeof s.recommendedModelId === "string" ? scrubFn(s.recommendedModelId) : undefined;
      const safeHandoffCommand =
        typeof s.handoffCommand === "string" ? scrubFn(s.handoffCommand) : undefined;
      return {
        sessionId: scrubFn(s.sessionId),
        tool: s.tool,
        ...(safeRepo ? { cwd: safeRepo } : {}),
        lastActivityAt: s.lastActivityAt,
        stopReason: s.stopReason,
        ...(s.resetsAt ? { resetsAt: s.resetsAt } : {}),
        detail: scrubFn(s.detail || ""),
        ...(safeRecAccountId ? { recommendedAccountId: safeRecAccountId } : {}),
        ...(safeRecModelId ? { recommendedModelId: safeRecModelId } : {}),
        ...(safeHandoffCommand ? { handoffCommand: safeHandoffCommand } : {}),
      };
    });
}

function coerceGatewayAlertsPayload(
  raw: unknown,
  scrubFn: (text: string) => string,
): SafeAlertsPayload | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.alerts) || !obj.summary || typeof obj.summary !== "object") {
    return undefined;
  }
  const alerts: QuotaAlertRecord[] = (obj.alerts as QuotaAlertRecord[])
    .filter((a): a is QuotaAlertRecord =>
      Boolean(a && typeof a === "object" && typeof a.id === "string"),
    )
    .map((a) => {
      const safeAccountId = scrubFn(a.accountId || "");
      const safeAccountLabel = scrubFn(a.accountLabel || safeAccountId) || safeAccountId;
      const safePoolId = typeof a.poolId === "string" ? scrubFn(a.poolId) : undefined;
      const safePoolLabel = typeof a.poolLabel === "string" ? scrubFn(a.poolLabel) : undefined;
      const safeShiftTargets = Array.isArray(a.shiftTargets)
        ? a.shiftTargets
            .filter((t): t is string => typeof t === "string")
            .map((t) => scrubFn(t))
            .filter((t) => t.length > 0)
        : undefined;
      const safeSupersededById =
        typeof a.supersededById === "string" ? scrubFn(a.supersededById) : undefined;
      return {
        id: scrubFn(a.id),
        episodeKey: scrubFn(a.episodeKey || ""),
        kind: a.kind,
        severity: a.severity,
        status: a.status,
        accountId: safeAccountId,
        accountLabel: safeAccountLabel,
        provider: a.provider,
        ...(safePoolId ? { poolId: safePoolId } : {}),
        ...(safePoolLabel ? { poolLabel: safePoolLabel } : {}),
        windowKind: a.windowKind,
        remainingPercent: a.remainingPercent,
        hoursUntilReset: a.hoursUntilReset,
        projectedHoursToExhaustion: a.projectedHoursToExhaustion,
        projectedRemainingAtResetPercent: a.projectedRemainingAtResetPercent,
        ...(a.resetsAt ? { resetsAt: a.resetsAt } : {}),
        paceStatus: a.paceStatus,
        title: scrubFn(a.title || ""),
        message: scrubFn(a.message || ""),
        recommendedAction: scrubFn(a.recommendedAction || ""),
        ...(safeShiftTargets && safeShiftTargets.length > 0
          ? { shiftTargets: safeShiftTargets }
          : {}),
        firstTriggeredAt: a.firstTriggeredAt,
        lastSeenAt: a.lastSeenAt,
        ...(a.lastNotifiedAt ? { lastNotifiedAt: a.lastNotifiedAt } : {}),
        ...(a.acknowledgedAt ? { acknowledgedAt: a.acknowledgedAt } : {}),
        ...(a.resolvedAt ? { resolvedAt: a.resolvedAt } : {}),
        ...(safeSupersededById ? { supersededById: safeSupersededById } : {}),
        occurrenceCount: a.occurrenceCount,
      };
    });
  const sum = obj.summary as SafeAlertsPayload["summary"];
  const thresholds = (obj.thresholds as SafeAlertsPayload["thresholds"]) ?? {
    warnRemainingPercent: 20,
    criticalRemainingPercent: 5,
    surplusHoursThreshold: 18,
    surplusMinRemainingPercent: 25,
    reemitCooldownMs: 3_600_000,
  };
  return {
    capturedAt: typeof obj.capturedAt === "string" ? obj.capturedAt : new Date().toISOString(),
    thresholds,
    alerts,
    summary: {
      totalActive: typeof sum.totalActive === "number" ? sum.totalActive : alerts.length,
      unacknowledged: typeof sum.unacknowledged === "number" ? sum.unacknowledged : 0,
      critical: typeof sum.critical === "number" ? sum.critical : 0,
      warning: typeof sum.warning === "number" ? sum.warning : 0,
      info: typeof sum.info === "number" ? sum.info : 0,
      acknowledged: typeof sum.acknowledged === "number" ? sum.acknowledged : 0,
      resolvedHistory: typeof sum.resolvedHistory === "number" ? sum.resolvedHistory : 0,
    },
  };
}

function coerceGatewayAccount(raw: unknown): AccountRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || typeof obj.provider !== "string") return null;
  const quotaObj =
    obj.quota && typeof obj.quota === "object" && !Array.isArray(obj.quota)
      ? (obj.quota as Record<string, unknown>)
      : {};
  const windows = Array.isArray(quotaObj.windows) ? (quotaObj.windows as QuotaWindow[]) : [];
  return {
    id: obj.id,
    label: typeof obj.label === "string" ? obj.label : obj.id,
    provider: obj.provider as ProviderKind,
    planName: typeof obj.planName === "string" ? obj.planName : "unknown",
    ...(typeof obj.planGroup === "string" ? { planGroup: obj.planGroup } : {}),
    billingKind:
      typeof obj.billingKind === "string"
        ? (obj.billingKind as AccountBillingKind)
        : "subscription",
    ...(typeof obj.adapterKind === "string"
      ? { adapterKind: obj.adapterKind as AccountRecord["adapterKind"] }
      : {}),
    ...(obj.quotaPools && typeof obj.quotaPools === "object"
      ? { quotaPools: obj.quotaPools as AccountRecord["quotaPools"] }
      : {}),
    models: Array.isArray(obj.models)
      ? obj.models.filter((m): m is string => typeof m === "string")
      : [],
    maxConcurrency: typeof obj.maxConcurrency === "number" ? obj.maxConcurrency : 2,
    activeTasks: typeof obj.activeTasks === "number" ? obj.activeTasks : 0,
    zeroDataRetention: obj.zeroDataRetention === true,
    allowedTrustTiers: Array.isArray(obj.allowedTrustTiers)
      ? (obj.allowedTrustTiers as AccountRecord["allowedTrustTiers"])
      : ["public", "private"],
    health: typeof obj.health === "string" ? (obj.health as AccountRecord["health"]) : "healthy",
    reliabilityScore: typeof obj.reliabilityScore === "number" ? obj.reliabilityScore : 0.95,
    ...(typeof obj.cooldownUntil === "string" ? { cooldownUntil: obj.cooldownUntil } : {}),
    quota: {
      capturedAt:
        typeof quotaObj.capturedAt === "string" ? quotaObj.capturedAt : new Date().toISOString(),
      source:
        typeof quotaObj.source === "string"
          ? (quotaObj.source as AccountRecord["quota"]["source"])
          : "local_telemetry",
      windows,
    },
  };
}

function gatewaySupportsOperationsEndpoints(version: unknown): boolean {
  if (typeof version !== "string") return true;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(version.trim());
  if (!match) return true;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return true;
  return major > 1 || (major === 1 && minor >= 7);
}

/**
 * Collects a complete monitoring snapshot either from a running Headrace gateway (`--gateway`)
 * via parallel API fetches or directly from local telemetry, host infra, daemon status, and store.
 */
export async function collectWatchSnapshot(
  options: CollectWatchSnapshotOptions,
): Promise<WatchSnapshot> {
  const nowMs = options.deps?.nowMs ? options.deps.nowMs() : Date.now();
  const capturedAt = new Date(nowMs).toISOString();
  const warnings: string[] = [];

  if (options.gatewayUrl) {
    const parsedGatewayUrl = validateUpstreamBaseUrl(options.gatewayUrl);
    if (!isLoopbackUrl(parsedGatewayUrl) && options.authTokenFile) {
      throw new Error("Refusing to send local Headrace vault auth token to a non-loopback URL.");
    }
    const fetchFn = options.deps?.fetch ?? fetch;
    const target = resolveLocalGatewayBridgeTarget({
      gatewayUrl: options.gatewayUrl,
      authTokenFile: options.authTokenFile,
      headraceHome: options.homeOverride ?? options.store.homeDir,
      plistDir: options.plistDir,
      env: options.deps?.watchEnv,
      readTokenFile: options.helpers.readGatewayTokenFile,
    });
    const scrubToken = (text: string): string => {
      const stripped = target.authToken ? text.split(target.authToken).join("[REDACTED]") : text;
      const scrubbed = scrubWatchText(stripped, options.store.homeDir);
      return scrubbed.length > 300 ? `${scrubbed.slice(0, 299)}…` : scrubbed;
    };
    const headers: Record<string, string> = target.authToken
      ? { authorization: `Bearer ${target.authToken}` }
      : {};

    // Preserve exact 6-endpoint set when `includeAlerts !== true` and `includeOperations !== true`
    // (e.g. `--once --gateway <url> --json` on default `all` tab).
    const alertsPromise =
      options.includeAlerts === true
        ? fetchJsonBounded(fetchFn, `${target.url}/api/alerts?status=open`, headers, options.signal)
        : Promise.resolve(undefined);

    const [healthRes, poolRes, usageRes, infraRes, swarmsRes, auditRes, alertsRes] =
      await Promise.all([
        fetchJsonBounded(fetchFn, `${target.url}/health`, headers, options.signal),
        fetchJsonBounded(fetchFn, `${target.url}/api/pool/status`, headers, options.signal),
        fetchJsonBounded(
          fetchFn,
          `${target.url}/api/usage?windowHours=${options.windowHours}`,
          headers,
          options.signal,
        ),
        fetchJsonBounded(fetchFn, `${target.url}/api/infra`, headers, options.signal),
        fetchJsonBounded(fetchFn, `${target.url}/api/swarms?limit=8`, headers, options.signal),
        fetchJsonBounded(fetchFn, `${target.url}/api/audit?limit=12`, headers, options.signal),
        alertsPromise,
      ]);

    if (!healthRes.ok) {
      warnings.push(`Gateway /health failed: ${scrubToken(healthRes.error ?? "unreachable")}`);
    }
    if (!poolRes.ok) {
      warnings.push(
        `Gateway /api/pool/status failed: ${scrubToken(poolRes.error ?? "unavailable")}`,
      );
    }
    if (!usageRes.ok) {
      warnings.push(`Gateway /api/usage failed: ${scrubToken(usageRes.error ?? "unavailable")}`);
    }

    const healthObj =
      healthRes.ok && healthRes.json && typeof healthRes.json === "object"
        ? (healthRes.json as Record<string, unknown>)
        : null;

    // Fetch v1.7+/v1.8+ operations endpoints in parallel only when opted in AND the gateway
    // is not explicitly advertising a pre-1.7 legacy version.
    const includeOps =
      options.includeOperations === true && gatewaySupportsOperationsEndpoints(healthObj?.version);
    const [authHealthRes, autopilotRes, schedulesRes, efficiencyRes] = includeOps
      ? await Promise.all([
          fetchJsonBounded(fetchFn, `${target.url}/api/auth/health`, headers, options.signal),
          fetchJsonBounded(fetchFn, `${target.url}/api/autopilot`, headers, options.signal),
          fetchJsonBounded(fetchFn, `${target.url}/api/schedules`, headers, options.signal),
          fetchJsonBounded(
            fetchFn,
            `${target.url}/api/efficiency?hours=${options.windowHours}`,
            headers,
            options.signal,
          ),
        ])
      : [undefined, undefined, undefined, undefined];
    const autoSync = parseAutoSyncStatus(healthObj?.autoSync, target.authToken);

    const poolObj =
      poolRes.ok && poolRes.json && typeof poolRes.json === "object"
        ? (poolRes.json as Record<string, unknown>)
        : null;
    const rawPoolAccounts = Array.isArray(poolObj?.accounts) ? poolObj.accounts : [];
    const accounts: AccountRecord[] = [];
    for (const item of rawPoolAccounts) {
      const accRaw =
        item && typeof item === "object" && "account" in item
          ? (item as Record<string, unknown>).account
          : item;
      const coerced = coerceGatewayAccount(accRaw);
      if (coerced) accounts.push(coerced);
    }

    const usageObj =
      usageRes.ok && usageRes.json && typeof usageRes.json === "object"
        ? (usageRes.json as Record<string, unknown>)
        : null;

    const ollamaLoadedModels = Array.isArray(usageObj?.ollamaLoadedModels)
      ? (usageObj.ollamaLoadedModels as Array<{
          name: string;
          sizeVramBytes?: number;
          sizeBytes?: number;
        }>)
      : [];

    const liveQuotas = Array.isArray(usageObj?.liveQuotas)
      ? (usageObj.liveQuotas as Array<Record<string, unknown>>)
      : [];
    const seenIds = new Set(accounts.map((a) => a.id));
    for (const lq of liveQuotas) {
      if (typeof lq.accountId === "string" && !seenIds.has(lq.accountId)) {
        const virtualAcc = coerceGatewayAccount({
          id: lq.accountId,
          label: lq.label,
          provider: lq.provider,
          planName: lq.planTier ?? lq.subscriptionType ?? "discovered",
          billingKind: lq.provider === "local" ? "local_free" : "subscription",
          adapterKind: lq.adapterKind,
          quotaPools: lq.quotaPools,
          models: lq.models,
          health: lq.authenticated === true ? "healthy" : "auth_expired",
          quota: { capturedAt, source: "local_telemetry", windows: lq.windows ?? [] },
        });
        if (virtualAcc) {
          accounts.push(virtualAcc);
          seenIds.add(virtualAcc.id);
        }
      }
    }

    const pools: WatchPoolRow[] = [];
    for (const acc of accounts) {
      const ollamaSummary =
        acc.adapterKind === "ollama"
          ? {
              reachable: acc.health === "healthy",
              installedModels: acc.models.length,
              loadedModels: ollamaLoadedModels.length,
              vramModels: ollamaLoadedModels.map((m) => ({
                name: m.name,
                sizeVramBytes: m.sizeVramBytes,
                sizeBytes: m.sizeBytes,
              })),
            }
          : undefined;
      pools.push(...expandPoolRowsFromAccount(acc, nowMs, ollamaSummary, options.store.homeDir));
    }

    const rawRunway =
      usageObj?.runway &&
      typeof usageObj.runway === "object" &&
      Array.isArray((usageObj.runway as PoolRunwayReport).entries)
        ? (usageObj.runway as PoolRunwayReport)
        : computePoolRunwayReport({
            accounts,
            windowHours: options.windowHours,
            nowMs,
          });
    const runway = projectSafePoolRunwayReport(rawRunway);

    const bestModels = computeBestModelsMatrix(
      accounts,
      options.preset,
      nowMs,
      undefined,
      options.store.homeDir,
    );

    const rawInfra =
      infraRes.ok && infraRes.json && typeof infraRes.json === "object"
        ? (infraRes.json as HostInfraHealthSnapshot)
        : null;
    const infra: HostInfraHealthSnapshot | null = rawInfra
      ? {
          ...rawInfra,
          checks: Array.isArray(rawInfra.checks)
            ? rawInfra.checks.map((c) => ({
                ...c,
                name: scrubToken(c.name) || c.name,
                summary: scrubToken(c.summary),
                ...(c.details ? { details: scrubInfraDetails(c.details, scrubToken) } : {}),
              }))
            : [],
        }
      : null;

    const auditObj =
      auditRes.ok && auditRes.json && typeof auditRes.json === "object"
        ? (auditRes.json as { entries?: AuditEntry[] })
        : null;
    const swarmsObj =
      swarmsRes.ok && swarmsRes.json && typeof swarmsRes.json === "object"
        ? (swarmsRes.json as {
            swarms?: Array<{
              swarmId: string;
              goal: string;
              topology: string;
              status: string;
              updatedAt?: string;
              createdAt?: string;
            }>;
          })
        : null;

    const recentEvents = buildRecentEvents(
      Array.isArray(auditObj?.entries) ? auditObj.entries : [],
      Array.isArray(swarmsObj?.swarms) ? swarmsObj.swarms : [],
      options.store.homeDir,
      scrubToken,
    );

    const totalsObj =
      usageObj?.totals && typeof usageObj.totals === "object"
        ? (usageObj.totals as Record<string, unknown>)
        : {};
    const rawActiveSessions = Array.isArray(usageObj?.activeSessions)
      ? (usageObj.activeSessions as ActiveSessionRecord[])
      : [];
    const rawStalledSessions = Array.isArray(usageObj?.stalledSessions)
      ? (usageObj.stalledSessions as StalledSessionRecord[])
      : [];
    const activeSessions = scrubActiveSessionsForWatch(
      rawActiveSessions,
      options.store.homeDir,
      scrubToken,
    );
    const stalledSessions = scrubStalledSessionsForWatch(
      rawStalledSessions,
      options.store.homeDir,
      scrubToken,
    );

    const rawByModel = Array.isArray(usageObj?.byModel)
      ? (usageObj.byModel as LocalUsageBreakdown[])
      : Array.isArray(usageObj?.usageByModel)
        ? (usageObj.usageByModel as LocalUsageBreakdown[])
        : [];
    const usageByModel = scrubUsageByModelForWatch(rawByModel, scrubToken);

    const finiteNonNeg = (value: unknown): number =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
    const rawByRepo = Array.isArray(usageObj?.byRepo) ? usageObj.byRepo : [];
    const byRepo: RepoUsageBreakdown[] = rawByRepo
      .filter((r): r is Record<string, unknown> =>
        Boolean(r && typeof r === "object" && !Array.isArray(r)),
      )
      .slice(0, 15)
      .map((r) => ({
        repo: sanitizeSafeRepoName(typeof r.repo === "string" ? r.repo : ""),
        inputTokens: finiteNonNeg(r.inputTokens),
        outputTokens: finiteNonNeg(r.outputTokens),
        ...(typeof r.thinkingTokens === "number" &&
        Number.isFinite(r.thinkingTokens) &&
        r.thinkingTokens >= 0
          ? { thinkingTokens: r.thinkingTokens }
          : {}),
        ...(typeof r.cacheReadTokens === "number" &&
        Number.isFinite(r.cacheReadTokens) &&
        r.cacheReadTokens >= 0
          ? { cacheReadTokens: r.cacheReadTokens }
          : {}),
        ...(typeof r.cacheCreationTokens === "number" &&
        Number.isFinite(r.cacheCreationTokens) &&
        r.cacheCreationTokens >= 0
          ? { cacheCreationTokens: r.cacheCreationTokens }
          : {}),
        totalTokens: finiteNonNeg(r.totalTokens),
        estimatedCostUsd: finiteNonNeg(r.estimatedCostUsd),
        turns: finiteNonNeg(r.turns),
        sessions: finiteNonNeg(r.sessions),
        activeSessions: finiteNonNeg(r.activeSessions),
        stalledSessions: finiteNonNeg(r.stalledSessions),
        providers: Array.isArray(r.providers)
          ? (r.providers
              .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
              .slice(0, 10)
              .map((p) => scrubToken(p.trim())) as ProviderKind[])
          : [],
        topModels: Array.isArray(r.topModels)
          ? r.topModels.slice(0, 8).map((m) => scrubToken(String(m)))
          : [],
        byProvider: Array.isArray(r.byProvider)
          ? r.byProvider
              .filter((bp): bp is Record<string, unknown> =>
                Boolean(bp && typeof bp === "object" && !Array.isArray(bp)),
              )
              .slice(0, 10)
              .map((bp) => ({
                provider: scrubToken(
                  typeof bp.provider === "string" ? bp.provider.trim() : "unknown",
                ) as ProviderKind,
                turns: finiteNonNeg(bp.turns),
                totalTokens: finiteNonNeg(bp.totalTokens),
                estimatedCostUsd: finiteNonNeg(bp.estimatedCostUsd),
                ...(Array.isArray(bp.topModels)
                  ? { topModels: bp.topModels.slice(0, 8).map((m) => scrubToken(String(m))) }
                  : {}),
              }))
          : [],
        ...(typeof r.windowHours === "number" && Number.isFinite(r.windowHours) && r.windowHours > 0
          ? { windowHours: r.windowHours }
          : {}),
      }));

    const alerts = alertsRes?.ok
      ? coerceGatewayAlertsPayload(alertsRes.json, scrubToken)
      : undefined;

    let operations: WatchOperationsSnapshot | undefined;
    if (includeOps) {
      const authHealth =
        authHealthRes?.ok && authHealthRes.json
          ? summarizeAuthHealthForWatch(
              authHealthRes.json as Record<string, unknown>,
              options.store.homeDir,
            )
          : undefined;
      const autopilot =
        autopilotRes?.ok && autopilotRes.json
          ? summarizeAutopilotForWatch(
              autopilotRes.json as Record<string, unknown>,
              options.store.homeDir,
            )
          : undefined;
      const schedules =
        schedulesRes?.ok &&
        schedulesRes.json &&
        typeof schedulesRes.json === "object" &&
        !Array.isArray(schedulesRes.json) &&
        Array.isArray((schedulesRes.json as Record<string, unknown>).schedules)
          ? summarizeSchedulesForWatch(
              schedulesRes.json as { schedules: readonly unknown[] },
              options.store.homeDir,
            )
          : undefined;
      const efficiency =
        efficiencyRes?.ok && efficiencyRes.json
          ? summarizeEfficiencyForWatch(efficiencyRes.json as Record<string, unknown>)
          : undefined;
      if (authHealth || autopilot || schedules !== undefined || efficiency) {
        operations = projectSafeWatchOperationsSnapshot(
          {
            ...(authHealth ? { authHealth } : {}),
            ...(autopilot ? { autopilot } : {}),
            ...(schedules !== undefined ? { schedules } : {}),
            ...(efficiency ? { efficiency } : {}),
          },
          options.store.homeDir,
        );
      }
    }

    return {
      capturedAt,
      source: "gateway",
      gatewayUrl: target.url,
      preset: options.preset,
      windowHours: options.windowHours,
      daemon: {
        label: LAUNCH_AGENT_LABEL,
        installed: true,
        running: healthRes.ok,
        healthReachable: healthRes.ok && healthObj?.status === "ok",
        healthLatencyMs: healthRes.latencyMs,
        gatewayVersion: typeof healthObj?.version === "string" ? healthObj.version : undefined,
        cockpitUrl: `${target.url}/`,
        ...(autoSync ? { autoSync } : {}),
        ...(healthRes.error ? { error: scrubToken(healthRes.error) } : {}),
      },
      pools,
      runway,
      bestModels,
      infra,
      recentEvents,
      usageSummary: {
        totalEstimatedCostUsd:
          typeof totalsObj.localEstimatedCostUsd === "number" ? totalsObj.localEstimatedCostUsd : 0,
        activeSessionsCount: activeSessions.length,
        stalledSessionsCount: stalledSessions.length,
        rescuedSpilloverUsd:
          typeof totalsObj.estimatedRescuedSpilloverUsd === "number"
            ? totalsObj.estimatedRescuedSpilloverUsd
            : 0,
        avoidedPaygUsd:
          typeof totalsObj.estimatedAvoidedPaygUsd === "number"
            ? totalsObj.estimatedAvoidedPaygUsd
            : 0,
      },
      warnings,
      ...(alerts ? { alerts } : {}),
      ...(byRepo.length > 0 ? { byRepo } : {}),
      ...(usageByModel.length > 0 ? { usageByModel } : {}),
      activeSessions,
      stalledSessions,
      ...(operations ? { operations } : {}),
    };
  }

  // Local direct collection
  const localScrub = (text: string): string => scrubWatchText(text, options.store.homeDir);
  const collectTelemetryFn = options.deps?.collectLocalTelemetry ?? collectLocalTelemetry;
  const collectInfraFn = options.deps?.collectHostInfraHealth ?? collectHostInfraHealth;
  const persistedPool = options.store.loadPool();
  const { pool, authBroker, trajectoryTracker, customModels } =
    options.helpers.loadHydratedPoolContext(options.store, nowMs);
  const effectivePool = persistedPool.length > 0 ? pool : [];

  const [telemetryRes, infraRes, daemonRes] = await Promise.allSettled([
    collectTelemetryFn({
      nowMs,
      windowHours: options.windowHours,
      pool: effectivePool,
      ...(options.ollamaBaseUrl ? { ollamaBaseUrl: options.ollamaBaseUrl } : {}),
    }),
    collectInfraFn({ nowMs }),
    getDaemonStatus(
      { headraceHome: options.homeOverride, plistDir: options.plistDir },
      options.deps?.daemon,
    ),
  ]);

  const telemetry: LocalTelemetrySnapshot =
    telemetryRes.status === "fulfilled"
      ? telemetryRes.value
      : (() => {
          warnings.push(
            `Telemetry error: ${localScrub(
              telemetryRes.reason instanceof Error
                ? telemetryRes.reason.message
                : String(telemetryRes.reason),
            )}`,
          );
          return {
            capturedAt,
            providers: [],
            activeSessions: [],
            stalledSessions: [],
            usageByModel: [],
            totalEstimatedCostUsd: 0,
            ollamaModels: [],
            ollamaLoadedModels: [],
            advisories: [],
          };
        })();

  const infra: HostInfraHealthSnapshot | null =
    infraRes.status === "fulfilled"
      ? {
          ...infraRes.value,
          checks: infraRes.value.checks.map((c) => ({
            ...c,
            name: localScrub(c.name) || c.name,
            summary: localScrub(c.summary),
            ...(c.details ? { details: scrubInfraDetails(c.details, localScrub) } : {}),
          })),
        }
      : (() => {
          warnings.push(
            `Infra probe error: ${localScrub(
              infraRes.reason instanceof Error ? infraRes.reason.message : String(infraRes.reason),
            )}`,
          );
          return null;
        })();

  const daemonStatus =
    daemonRes.status === "fulfilled"
      ? daemonRes.value
      : {
          label: LAUNCH_AGENT_LABEL,
          plistInstalled: false,
          running: false,
          healthReachable: false,
          cockpitUrl: "http://127.0.0.1:7842/",
          healthError: localScrub(
            daemonRes.reason instanceof Error ? daemonRes.reason.message : String(daemonRes.reason),
          ),
        };

  // Merge persisted accounts + discovered telemetry providers without duplicating
  const combinedAccounts: AccountRecord[] = [...effectivePool];
  const seenAccountIds = new Set(combinedAccounts.map((a) => a.id));
  const telemetryById = new Map<string, LocalProviderTelemetry>();
  for (const p of telemetry.providers) {
    telemetryById.set(p.accountId, p);
    if (!seenAccountIds.has(p.accountId)) {
      combinedAccounts.push(
        buildVirtualAccountFromTelemetry(p, telemetry.capturedAt, options.store.homeDir),
      );
      seenAccountIds.add(p.accountId);
    }
  }

  const pools: WatchPoolRow[] = [];
  for (const acc of combinedAccounts) {
    const matchedProv = telemetryById.get(acc.id);
    const enrichedAcc: AccountRecord =
      matchedProv && acc.quota.windows.length === 0 && matchedProv.windows.length > 0
        ? {
            ...acc,
            ...(matchedProv.quotaPools && !acc.quotaPools
              ? { quotaPools: matchedProv.quotaPools }
              : {}),
            ...(matchedProv.planGroup && !acc.planGroup
              ? { planGroup: matchedProv.planGroup }
              : {}),
            quota: {
              capturedAt: telemetry.capturedAt,
              source: "local_telemetry",
              windows: matchedProv.windows,
            },
          }
        : matchedProv?.planGroup && !acc.planGroup
          ? { ...acc, planGroup: matchedProv.planGroup }
          : acc;

    const ollamaSummary =
      enrichedAcc.adapterKind === "ollama"
        ? {
            reachable: matchedProv ? matchedProv.authenticated : enrichedAcc.health === "healthy",
            installedModels: telemetry.ollamaModels.length || enrichedAcc.models.length,
            loadedModels: telemetry.ollamaLoadedModels.length,
            vramModels: telemetry.ollamaLoadedModels.map((m) => ({
              name: m.name,
              sizeVramBytes: m.sizeVramBytes,
              sizeBytes: m.sizeBytes,
            })),
          }
        : undefined;

    pools.push(
      ...expandPoolRowsFromAccount(enrichedAcc, nowMs, ollamaSummary, options.store.homeDir),
    );
  }

  const trajectories =
    effectivePool.length > 0 ? trajectoryTracker.forecastPool(effectivePool, nowMs) : undefined;
  const runway = projectSafePoolRunwayReport(
    computePoolRunwayReport({
      accounts: effectivePool,
      telemetry,
      trajectories,
      windowHours: options.windowHours,
      nowMs,
    }),
  );

  const bestModels = computeBestModelsMatrix(
    combinedAccounts,
    options.preset,
    nowMs,
    {
      observations: options.store.loadObservations(),
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      trajectories,
      providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
    },
    options.store.homeDir,
  );

  const auditEntries = options.store.readRecentAudit(12);
  const swarmRuns: SwarmRunRecord[] = options.store.listSwarmRuns(8);
  const recentEvents = buildRecentEvents(auditEntries, swarmRuns, options.store.homeDir);
  const ledgerSummary = summarizeStoreLedger(options.store, nowMs);

  let alerts: SafeAlertsPayload | undefined;
  try {
    alerts = projectSafeAlertsPayload(loadAlertStateFromStore(options.store), {
      status: "open",
      homeDir: options.store.homeDir,
    });
  } catch {
    alerts = undefined;
  }

  const sourceRepoRows: RepoUsageBreakdown[] =
    telemetry.usageByRepo && telemetry.usageByRepo.length > 0
      ? telemetry.usageByRepo
      : telemetry.providers.flatMap((p) => p.usageByRepo ?? []);
  const byRepo = mergeRepoUsageBreakdowns(sourceRepoRows, {
    activeSessions: telemetry.activeSessions,
    stalledSessions: telemetry.stalledSessions,
    windowHours: options.windowHours,
    homeDir: options.store.homeDir,
  }).map((row) => ({
    ...row,
    repo: sanitizeSafeRepoName(row.repo),
  }));

  const usageByModel = scrubUsageByModelForWatch(telemetry.usageByModel, localScrub);
  const activeSessions = scrubActiveSessionsForWatch(
    telemetry.activeSessions,
    options.store.homeDir,
    localScrub,
  );
  const stalledSessions = scrubStalledSessionsForWatch(
    telemetry.stalledSessions,
    options.store.homeDir,
    localScrub,
  );

  // Compute lightweight zero-PII local operations readiness snapshot
  let localAuthHealth: WatchOperationsSnapshot["authHealth"];
  try {
    const authReport = buildAuthHealthReport({
      accounts: combinedAccounts,
      diagnostics: authBroker.getDiagnostics(combinedAccounts, nowMs),
      telemetry,
      nowMs,
      homeDir: options.store.homeDir,
    });
    localAuthHealth = summarizeAuthHealthForWatch(authReport, options.store.homeDir);
  } catch {
    localAuthHealth = undefined;
  }

  let localAutopilot: WatchOperationsSnapshot["autopilot"];
  try {
    const autopilotDoc = loadAutopilotDocument(options.store, options.store.homeDir);
    const freshTransitions =
      autopilotDoc.state.lastTickAt && autopilotDoc.state.recentResetTransitions.length > 0
        ? autopilotDoc.state.recentResetTransitions.filter(
            (t) => t.detectedAt === autopilotDoc.state.lastTickAt,
          )
        : [];
    const recommendations = buildResetWindowRecommendations(
      combinedAccounts,
      freshTransitions,
      nowMs,
      options.store.homeDir,
    );
    localAutopilot = summarizeAutopilotForWatch(
      {
        config: autopilotDoc.config,
        state: autopilotDoc.state,
        recommendations,
      },
      options.store.homeDir,
    );
  } catch {
    localAutopilot = undefined;
  }

  let localSchedules: WatchOperationsSnapshot["schedules"];
  try {
    localSchedules = summarizeSchedulesForWatch(
      listSchedules(options.store, options.store.homeDir),
      options.store.homeDir,
    );
  } catch {
    localSchedules = undefined;
  }

  let localEfficiency: WatchOperationsSnapshot["efficiency"];
  try {
    const ledgerEntries: SpilloverLedgerEntry[] = [];
    try {
      for (const entry of options.store.iterateLedgerEntries()) {
        ledgerEntries.push(entry);
      }
    } catch {
      // Ignore unreadable ledger in local mode.
    }
    const effReport = computeEfficiencyReport({
      hours: options.windowHours,
      telemetry,
      ledgerEntries,
      auditEntries,
      customModels: customModels.models,
      nowMs,
      homeDir: options.store.homeDir,
    });
    localEfficiency = summarizeEfficiencyForWatch(effReport);
  } catch {
    localEfficiency = undefined;
  }

  const operations =
    localAuthHealth || localAutopilot || localSchedules !== undefined || localEfficiency
      ? projectSafeWatchOperationsSnapshot(
          {
            ...(localAuthHealth ? { authHealth: localAuthHealth } : {}),
            ...(localAutopilot ? { autopilot: localAutopilot } : {}),
            ...(localSchedules !== undefined ? { schedules: localSchedules } : {}),
            ...(localEfficiency ? { efficiency: localEfficiency } : {}),
          },
          options.store.homeDir,
        )
      : undefined;

  return {
    capturedAt,
    source: "local",
    preset: options.preset,
    windowHours: options.windowHours,
    daemon: {
      label: daemonStatus.label,
      installed: daemonStatus.plistInstalled,
      running: daemonStatus.running,
      ...("pid" in daemonStatus && daemonStatus.pid !== undefined ? { pid: daemonStatus.pid } : {}),
      healthReachable: daemonStatus.healthReachable,
      ...("healthLatencyMs" in daemonStatus && daemonStatus.healthLatencyMs !== undefined
        ? { healthLatencyMs: daemonStatus.healthLatencyMs }
        : {}),
      ...("gatewayVersion" in daemonStatus && daemonStatus.gatewayVersion
        ? { gatewayVersion: daemonStatus.gatewayVersion }
        : {}),
      cockpitUrl: daemonStatus.cockpitUrl,
      ...("autoSync" in daemonStatus && daemonStatus.autoSync
        ? { autoSync: daemonStatus.autoSync }
        : {}),
      ...(daemonStatus.healthError ? { error: localScrub(daemonStatus.healthError) } : {}),
    },
    pools,
    runway,
    bestModels,
    infra,
    recentEvents,
    usageSummary: {
      totalEstimatedCostUsd: telemetry.totalEstimatedCostUsd,
      activeSessionsCount: activeSessions.length,
      stalledSessionsCount: stalledSessions.length,
      rescuedSpilloverUsd: ledgerSummary.estimatedRescuedSpilloverUsd,
      avoidedPaygUsd: ledgerSummary.estimatedAvoidedPaygUsd,
    },
    warnings,
    ...(alerts ? { alerts } : {}),
    byRepo,
    usageByModel,
    activeSessions,
    stalledSessions,
    ...(operations ? { operations } : {}),
  };
}

// ============================================================================
// Pure Multi-Tab ANSI Renderer
// ============================================================================

function renderCheckBadge(status: HostInfraCheck["status"], palette: AnsiPalette): string {
  switch (status) {
    case "ok":
      return palette.green("✓");
    case "warn":
      return palette.yellow("!");
    case "error":
      return palette.red("✗");
    case "missing":
      return palette.dim("·");
  }
}

function renderPoolRowsLines(
  pools: readonly WatchPoolRow[],
  options: { width: number; palette: AnsiPalette; showAllWindows: boolean },
): string[] {
  const { width, palette: p, showAllWindows } = options;
  const out: string[] = [];
  const nameColWidth = Math.min(40, Math.max(32, width - 64));

  if (pools.length === 0) {
    out.push("  No accounts or local providers discovered.");
    return out;
  }

  for (const row of pools) {
    const grpSuffix = row.shortPlanGroup ? ` [${row.shortPlanGroup}]` : "";
    const maxLabelLen = Math.max(12, nameColWidth - grpSuffix.length);
    const formattedName = `${truncateText(row.label, maxLabelLen)}${grpSuffix}`;
    const nameCol = formattedName.padEnd(nameColWidth + 1);

    if (row.ollama) {
      const statusStr = row.ollama.reachable ? p.green("ONLINE ") : p.red("OFFLINE");
      const maxVram = showAllWindows ? 8 : 3;
      const vramNames = row.ollama.vramModels
        .slice(0, maxVram)
        .map((m) => {
          const sz = formatGiB(m.sizeVramBytes ?? m.sizeBytes);
          return sz ? `${m.name} (${sz})` : m.name;
        })
        .join(", ");
      const vramBudget = showAllWindows ? Math.max(42, width - nameColWidth - 28) : 42;
      out.push(
        `  ${nameCol} ${statusStr} · ${row.ollama.installedModels} installed, ${row.ollama.loadedModels} VRAM${vramNames ? ` [${truncateText(vramNames, vramBudget)}]` : ""}`,
      );
      continue;
    }

    const segments: string[] = [];
    if (showAllWindows) {
      for (const w of row.windows) {
        const tag = formatWindowShortTag(w.kind);
        const pct = String(w.remainingPercent).padStart(3);
        segments.push(
          `${tag} ${renderBar(w.remainingFraction, 8)} ${pct}% (${formatDurationCompact(w.timeToResetMs)})`,
        );
      }
    } else {
      const burst = row.windows.find((w) => w.kind === "burst_5h");
      const longWin = row.windows.find(
        (w) => w.kind === "weekly" || w.kind === "monthly" || w.kind === "daily",
      );
      if (burst) {
        const pct = String(burst.remainingPercent).padStart(3);
        segments.push(
          `5h ${renderBar(burst.remainingFraction, 8)} ${pct}% (${formatDurationCompact(burst.timeToResetMs)})`,
        );
      }
      if (longWin) {
        const tag = formatWindowShortTag(longWin.kind);
        const pct = String(longWin.remainingPercent).padStart(3);
        segments.push(
          `${tag} ${renderBar(longWin.remainingFraction, 8)} ${pct}% (${formatDurationCompact(longWin.timeToResetMs)})`,
        );
      }
    }

    const healthTag = !row.authenticated
      ? p.red(" [UNAUTH]")
      : row.health !== "healthy"
        ? p.yellow(` [${row.health}]`)
        : "";
    const barStr = segments.length > 0 ? segments.join(" | ") : p.dim(row.health);
    out.push(`  ${nameCol} ${barStr}${healthTag}`);
  }

  return out;
}

function renderRunwayEntriesLines(
  entries: readonly AccountRunwayForecast[],
  options: { width: number; palette: AnsiPalette; maxEntries?: number },
): string[] {
  const { width, palette: p, maxEntries } = options;
  const out: string[] = [];
  if (entries.length === 0) {
    out.push("  No active quota runway data.");
    return out;
  }

  const showEntries = maxEntries !== undefined ? entries.slice(0, maxEntries) : entries;
  for (const entry of showEntries) {
    const display = entry.poolId ? `${entry.label} (${entry.poolId})` : entry.label;
    const badge = formatPaceBadge(entry.paceStatus, entry.projectedHoursToExhaustion, p);
    const badgePad = Math.max(1, 19 - stripAnsiCodes(badge).length);
    const timing =
      entry.paceStatus === "burning_fast" && entry.projectedHoursToExhaustion !== null
        ? `ETA ${formatHoursCompact(entry.projectedHoursToExhaustion)} vs reset ${formatHoursCompact(entry.hoursUntilReset)}`
        : entry.hoursUntilReset !== null
          ? `resets ${formatHoursCompact(entry.hoursUntilReset)}`
          : "no window";
    const actionBudget = Math.max(20, width - 67);
    out.push(
      `  ${badge}${" ".repeat(badgePad)}${truncateText(display, 24).padEnd(25)} ${timing.padEnd(20)} ${truncateText(entry.recommendedAction, actionBudget)}`,
    );
  }
  return out;
}

function renderBestModelsMatrixLines(
  bestModels: readonly WatchBestModelEntry[],
  options: { width: number; palette: AnsiPalette },
): string[] {
  const { width, palette: p } = options;
  const out: string[] = [];
  const colWidth = Math.max(34, Math.floor((width - 4) / 2));
  const formatCell = (entry: WatchBestModelEntry | undefined): string => {
    if (!entry) return "";
    const label = (TASK_CLASS_SHORT_LABELS[entry.taskClass] ?? entry.taskClass).padEnd(14);
    if (!entry.modelId || !entry.accountId) {
      return `${label} ${p.dim("unassigned")}`;
    }
    const poolSuffix = entry.poolId ? `:${entry.poolId}` : "";
    const targetText = `${entry.modelId} (${entry.accountId}${poolSuffix})`;
    return `${label} ${truncateText(targetText, Math.max(16, colWidth - 16))}`;
  };

  for (let i = 0; i < bestModels.length; i += 2) {
    const left = formatCell(bestModels[i]);
    const right = formatCell(bestModels[i + 1]);
    const leftPlain = stripAnsiCodes(left);
    const pad = Math.max(2, colWidth - leftPlain.length);
    out.push(`  ${left}${" ".repeat(pad)}${right}`);
  }
  return out;
}

function renderFooterSummaryLine(snapshot: WatchSnapshot): string {
  return `  Burn (${snapshot.windowHours}h): $${snapshot.usageSummary.totalEstimatedCostUsd.toFixed(4)}  ·  Rescued: $${snapshot.usageSummary.rescuedSpilloverUsd.toFixed(4)} (avoided PAYG $${snapshot.usageSummary.avoidedPaygUsd.toFixed(4)})  ·  Sessions: ${snapshot.usageSummary.activeSessionsCount} active, ${snapshot.usageSummary.stalledSessionsCount} stalled`;
}

function renderBurnTabLines(
  snapshot: WatchSnapshot,
  options: { width: number; rule: string; palette: AnsiPalette; color: boolean },
): string[] {
  const { width, rule, palette: p, color } = options;
  const lines: string[] = [];

  lines.push(p.bold(`TOKEN & USD BURN BY MODEL (${snapshot.windowHours}h)`));
  lines.push(rule);
  const models = snapshot.usageByModel ?? [];
  if (models.length === 0) {
    lines.push("  No model token burn recorded in this window.");
  } else {
    const header = `  ${"Model".padEnd(28)} ${"Account".padEnd(18)} ${"Turns".padStart(5)} ${"Tokens".padStart(9)} ${"Est. USD".padStart(10)}`;
    lines.push(p.dim(truncateText(header, width)));
    for (const row of models) {
      const totalTok =
        row.inputTokens +
        row.outputTokens +
        (row.thinkingTokens ?? 0) +
        (row.cacheReadTokens ?? 0) +
        (row.cacheCreationTokens ?? 0);
      const line = `  ${truncateText(row.model, 27).padEnd(28)} ${truncateText(row.accountLabel, 17).padEnd(18)} ${String(row.turns).padStart(5)} ${formatCompactTokens(totalTok).padStart(9)} ${`$${row.estimatedCostUsd.toFixed(4)}`.padStart(10)}`;
      lines.push(truncateText(line, width));
    }
  }

  lines.push("");
  lines.push(p.bold("PER-REPO SPEND ATTRIBUTION (ZERO-PII BASENAMES)"));
  lines.push(rule);
  const repos = snapshot.byRepo ?? [];
  if (repos.length === 0) {
    lines.push("  No repository-attributed spend recorded in this window.");
  } else {
    const header = `  ${"Repo".padEnd(22)} ${"Turns".padStart(5)} ${"Sess".padStart(5)} ${"Tokens".padStart(9)} ${"Est. USD".padStart(10)}  Top Models`;
    lines.push(p.dim(truncateText(header, width)));
    for (const row of repos) {
      const safeRepo = sanitizeSafeRepoName(row.repo);
      const sessCount = Math.max(row.sessions, row.activeSessions + row.stalledSessions);
      const topModelStr = row.topModels.slice(0, 2).join(", ") || row.providers.join(", ") || "—";
      const modelBudget = Math.max(12, width - 58);
      const line = `  ${truncateText(safeRepo, 21).padEnd(22)} ${String(row.turns).padStart(5)} ${String(sessCount).padStart(5)} ${formatCompactTokens(row.totalTokens).padStart(9)} ${`$${row.estimatedCostUsd.toFixed(4)}`.padStart(10)}  ${truncateText(topModelStr, modelBudget)}`;
      lines.push(truncateText(line, width));
    }
  }

  lines.push("");
  lines.push(p.bold("SPILLOVER SAVINGS & PAYG AVOIDANCE"));
  lines.push(rule);
  lines.push(
    truncateAnsiText(
      `  Local Burn (${snapshot.windowHours}h): ${p.cyan(`$${snapshot.usageSummary.totalEstimatedCostUsd.toFixed(4)}`)}  ·  Rescued Spillover: ${p.green(`$${snapshot.usageSummary.rescuedSpilloverUsd.toFixed(4)}`)}  ·  Avoided PAYG: ${p.green(`$${snapshot.usageSummary.avoidedPaygUsd.toFixed(4)}`)}`,
      width,
    ),
  );
  if (snapshot.operations?.efficiency) {
    lines.push(formatWatchEfficiencyStrip(snapshot.operations.efficiency, { width, color }));
  }
  lines.push(rule);
  lines.push(truncateText(renderFooterSummaryLine(snapshot), width));
  return lines;
}

function renderAlertsTabLines(
  snapshot: WatchSnapshot,
  options: { width: number; rule: string; palette: AnsiPalette },
): string[] {
  const { width, rule, palette: p } = options;
  const lines: string[] = [];

  lines.push(p.bold("PROACTIVE QUOTA ALERTS"));
  lines.push(rule);

  if (!snapshot.alerts) {
    lines.push("  Quota alerts payload unavailable.");
    lines.push(rule);
    lines.push(
      truncateAnsiText(
        `  ${p.dim("Actions: [a] ack all active alerts  ·  [r] refresh  ·  [s] sync local telemetry")}`,
        width,
      ),
    );
    return lines;
  }

  const s = snapshot.alerts.summary;
  const t = snapshot.alerts.thresholds;
  lines.push(
    truncateAnsiText(
      `  Summary: unacked=${s.unacknowledged > 0 ? p.yellow(String(s.unacknowledged)) : p.green("0")} (crit=${s.critical > 0 ? p.red(String(s.critical)) : "0"}, warn=${s.warning > 0 ? p.yellow(String(s.warning)) : "0"}, info=${s.info})  ·  acked=${s.acknowledged}  ·  history=${s.resolvedHistory}`,
      width,
    ),
  );
  lines.push(
    truncateAnsiText(
      `  ${p.dim(`Thresholds: warn<=${t.warnRemainingPercent}%  crit<=${t.criticalRemainingPercent}%  surplus<=${t.surplusHoursThreshold}h (>=${t.surplusMinRemainingPercent}%)`)}`,
      width,
    ),
  );
  lines.push(rule);

  if (snapshot.alerts.alerts.length === 0) {
    lines.push(`  ${p.green("✓")} No active or acknowledged quota alerts.`);
  } else {
    for (const alert of snapshot.alerts.alerts) {
      const sevBadge = formatAlertSeverityBadge(alert.severity, p);
      const statusBadge = alert.status === "acknowledged" ? p.dim("[ACKED]") : p.yellow("[ACTIVE]");
      const target = alert.poolId ? `${alert.accountLabel} (${alert.poolId})` : alert.accountLabel;
      const pct = alert.remainingPercent !== null ? `${Math.round(alert.remainingPercent)}%` : "—";
      const reset =
        alert.hoursUntilReset !== null
          ? `resets ${formatHoursCompact(alert.hoursUntilReset)}`
          : "no reset ETA";
      lines.push(
        truncateAnsiText(
          `  ${sevBadge} ${statusBadge} ${truncateText(target, 24)} [${alert.windowKind}] ${pct} · ${reset} — ${truncateText(alert.title, 36)}`,
          width,
        ),
      );
      if (alert.recommendedAction) {
        lines.push(
          truncateAnsiText(
            `      ${p.dim("→")} ${truncateText(alert.recommendedAction, Math.max(24, width - 10))}`,
            width,
          ),
        );
      }
    }
  }

  lines.push(rule);
  lines.push(
    truncateAnsiText(
      `  ${p.dim("Actions: [a] ack all active alerts  ·  [r] refresh  ·  [s] sync local telemetry")}`,
      width,
    ),
  );
  return lines;
}

function renderSessionsTabLines(
  snapshot: WatchSnapshot,
  options: { width: number; rule: string; palette: AnsiPalette; color: boolean },
): string[] {
  const { width, rule, palette: p, color } = options;
  const lines: string[] = [];

  const activeSessions = snapshot.activeSessions ?? [];
  const stalledSessions = snapshot.stalledSessions ?? [];

  lines.push(
    p.bold("ACTIVE & STALLED SESSIONS") +
      p.dim(`  (active=${activeSessions.length} · stalled=${stalledSessions.length})`),
  );
  lines.push(rule);
  if (activeSessions.length === 0) {
    lines.push("  Active Sessions: none detected.");
  } else {
    lines.push(p.dim("  Active Sessions:"));
    for (const sess of activeSessions.slice(0, 12)) {
      const repo = sess.cwd ? sanitizeSafeRepoName(extractSafeRepoName(sess.cwd)) : "unknown";
      const modelStr = sess.model ? ` · ${truncateText(sess.model, 24)}` : "";
      const ts = sess.updatedAt.length >= 19 ? `${sess.updatedAt.slice(11, 19)}Z` : sess.updatedAt;
      lines.push(
        truncateAnsiText(
          `    ${p.green("●")} ${truncateText(sess.accountLabel, 18).padEnd(19)} ${`[${sess.status}]`.padEnd(10)} repo=${truncateText(repo, 20)}${modelStr} ${p.dim(ts)}`,
          width,
        ),
      );
    }
  }

  lines.push("");
  if (stalledSessions.length === 0) {
    lines.push(`  Stalled Sessions: ${p.green("0")} stalled.`);
  } else {
    lines.push(p.yellow(`  Stalled Sessions (${stalledSessions.length}):`));
    for (const st of stalledSessions.slice(0, 12)) {
      const repo = st.cwd ? sanitizeSafeRepoName(extractSafeRepoName(st.cwd)) : "unknown";
      lines.push(
        truncateAnsiText(
          `    ${p.red("!")} ${st.tool.padEnd(10)} ${`[${st.stopReason}]`.padEnd(16)} repo=${truncateText(repo, 18)}  ${truncateText(st.detail, Math.max(20, width - 56))}`,
          width,
        ),
      );
      if (st.recommendedAccountId || st.recommendedModelId) {
        const target = `${st.recommendedAccountId ?? ""}${st.recommendedModelId ? `/${st.recommendedModelId}` : ""}`;
        lines.push(
          truncateAnsiText(
            `        ${p.dim("→")} handoff ${truncateText(target, Math.max(20, width - 20))}`,
            width,
          ),
        );
      }
    }
  }

  lines.push("");
  lines.push(p.bold("HOST INFRASTRUCTURE & DAEMON HEALTH"));
  lines.push(rule);
  lines.push(
    truncateAnsiText(
      `  Cockpit: ${snapshot.daemon.cockpitUrl}  ·  Daemon: ${snapshot.daemon.label}${snapshot.daemon.pid ? ` (PID ${snapshot.daemon.pid})` : ""}`,
      width,
    ),
  );
  if (!snapshot.infra) {
    lines.push("  Host infrastructure health unavailable.");
  } else {
    for (const check of snapshot.infra.checks) {
      lines.push(
        truncateAnsiText(
          `  ${renderCheckBadge(check.status, p)} ${truncateText(check.name, 26).padEnd(27)} ${truncateText(check.summary, Math.max(20, width - 34))}`,
          width,
        ),
      );
    }
    if (snapshot.infra.hostHeadroom) {
      const h = snapshot.infra.hostHeadroom;
      const disk =
        h.diskAvailableGb !== undefined && h.diskTotalGb !== undefined
          ? ` · Disk ${h.diskAvailableGb.toFixed(1)}/${h.diskTotalGb.toFixed(1)} GB free`
          : "";
      const swap =
        h.swapUsedMb !== undefined && h.swapTotalMb !== undefined
          ? ` · Swap ${h.swapUsedMb}/${h.swapTotalMb} MB`
          : "";
      const usedPctStr = Number.isFinite(h.usedMemoryPercent)
        ? h.usedMemoryPercent.toFixed(1)
        : "0.0";
      const loadStr = Number.isFinite(h.loadAvg1m) ? h.loadAvg1m.toFixed(2) : "0.00";
      lines.push(
        truncateText(
          `  Host:   RAM ${h.freeMemoryMb}/${h.totalMemoryMb} MB free (${usedPctStr}% used)${disk}${swap} · Load ${loadStr}/${h.cpuCount} CPUs`,
          width,
        ),
      );
    }
  }

  if (snapshot.operations) {
    lines.push("");
    lines.push(p.bold("OPERATIONS READINESS"));
    lines.push(rule);
    lines.push(...formatWatchOperationsLines(snapshot.operations, { width, color }));
  }

  lines.push("");
  lines.push(p.bold("RECENT ROUTING & SWARM EVENTS"));
  lines.push(rule);
  if (snapshot.recentEvents.length === 0) {
    lines.push("  No recent routing or swarm events recorded.");
  } else {
    for (const ev of snapshot.recentEvents) {
      const ts = ev.timestamp.length >= 19 ? `${ev.timestamp.slice(11, 19)}Z` : ev.timestamp;
      const tag = `[${ev.kind}]`.padEnd(18);
      lines.push(
        truncateAnsiText(
          `  ${p.dim(ts)}  ${tag} ${truncateText(ev.summary, Math.max(24, width - 32))}`,
          width,
        ),
      );
    }
  }
  lines.push(rule);
  lines.push(truncateText(renderFooterSummaryLine(snapshot), width));
  return lines;
}

/**
 * Pure zero-dependency ANSI terminal renderer for `headrace watch` / `headrace top`.
 * Supports 5 interactive views (`all`, `quotas`, `burn`, `alerts`, `sessions`),
 * preserves all 6 canonical v1.0 panels on `all`, and strictly respects `NO_COLOR` / `color: false`.
 */
export function renderWatchFrame(
  snapshot: WatchSnapshot,
  options: RenderWatchFrameOptions = {},
): string {
  const color = resolveColorEnabled(options.color);
  const width = Math.max(72, Math.min(140, Math.floor(options.width ?? 104)));
  const tick = options.tick ?? 1;
  const intervalSec = options.intervalSec ?? 5;
  const activeTab: WatchViewTab = options.tab ?? "all";
  const interactive = options.interactive === true;
  const p = createPalette(color);
  const rule = "─".repeat(width);
  const heavyRule = "═".repeat(width);
  const lines: string[] = [];

  // ------------------------------------------------------------------
  // Shared Header + Daemon & AutoSync Status + Controls
  // ------------------------------------------------------------------
  const sourceBadge =
    snapshot.source === "gateway" ? `gateway ${snapshot.gatewayUrl ?? ""}` : "local direct";
  const timeShort = `${snapshot.capturedAt.slice(11, 19)}Z`;
  lines.push(
    p.bold(
      `HEADRACE LIVE MONITOR · v${HEADRACE_VERSION} · ${sourceBadge} · preset=${snapshot.preset} · tick #${tick} (${timeShort})`,
    ),
  );
  const daemonState = snapshot.daemon.healthReachable
    ? p.green(
        `✓ healthy (${snapshot.daemon.healthLatencyMs ?? 0}ms${snapshot.daemon.pid ? `, PID ${snapshot.daemon.pid}` : ""})`,
      )
    : snapshot.daemon.running
      ? p.yellow("! running (health unreachable)")
      : p.dim("· offline");
  const controlHint = interactive
    ? "[1-5] tabs  [?] keys  [r] refresh  [q] quit"
    : "[r] refresh  [q] quit";
  lines.push(
    `Daemon: ${daemonState}  |  AutoSync: ${formatAutoSyncCompact(snapshot.daemon.autoSync, p)}  |  Refresh: ${intervalSec}s  |  ${p.dim(controlHint)}`,
  );

  if (interactive || activeTab !== "all") {
    lines.push(
      renderWatchTabBar(activeTab, {
        color,
        width,
        unackedAlerts: snapshot.alerts?.summary.unacknowledged,
      }),
    );
  }
  if (options.showKeybar === true) {
    lines.push(...renderWatchInlineKeybar({ color, width, expanded: true }));
  }
  if (options.statusMessage) {
    lines.push(formatStatusToastLine(options.statusMessage, options.statusKind, p, width));
  }
  if (snapshot.warnings.length > 0) {
    lines.push(
      truncateAnsiText(p.yellow(`Warnings: ${snapshot.warnings.slice(0, 2).join(" ; ")}`), width),
    );
  }
  lines.push(heavyRule);

  // ------------------------------------------------------------------
  // Focused View Dispatch (`quotas`, `burn`, `alerts`, `sessions`)
  // ------------------------------------------------------------------
  if (activeTab === "quotas") {
    lines.push(p.bold("QUOTAS, DUAL-POOL WINDOWS & OLLAMA VRAM (ALL WINDOWS)"));
    lines.push(rule);
    lines.push(...renderPoolRowsLines(snapshot.pools, { width, palette: p, showAllWindows: true }));
    lines.push("");
    const rs = snapshot.runway.summary;
    lines.push(
      p.bold("QUOTA RUNWAY & ACTION ADVISORIES (ALL)") +
        p.dim(
          `  (surplus=${rs.surplusExpiringCount} · burn_fast=${rs.burningFastCount} · exhausted=${rs.exhaustedCount} · on_pace=${rs.onPaceCount})`,
        ),
    );
    lines.push(rule);
    lines.push(...renderRunwayEntriesLines(snapshot.runway.entries, { width, palette: p }));
    lines.push("");
    lines.push(p.bold(`BEST MODEL BY TASK CLASS (preset=${snapshot.preset})`));
    lines.push(rule);
    lines.push(...renderBestModelsMatrixLines(snapshot.bestModels, { width, palette: p }));
    lines.push(rule);
    lines.push(truncateText(renderFooterSummaryLine(snapshot), width));
    return lines.join("\n");
  }

  if (activeTab === "burn") {
    lines.push(...renderBurnTabLines(snapshot, { width, rule, palette: p, color }));
    return lines.join("\n");
  }

  if (activeTab === "alerts") {
    lines.push(...renderAlertsTabLines(snapshot, { width, rule, palette: p }));
    return lines.join("\n");
  }

  if (activeTab === "sessions") {
    lines.push(...renderSessionsTabLines(snapshot, { width, rule, palette: p, color }));
    return lines.join("\n");
  }

  // ------------------------------------------------------------------
  // Default Tab (`all`): 6 Canonical Panels (v1.0 preserved verbatim)
  // ------------------------------------------------------------------
  lines.push(p.bold("1. SUBSCRIPTIONS, DUAL-POOL QUOTAS & OLLAMA VRAM"));
  lines.push(rule);
  lines.push(...renderPoolRowsLines(snapshot.pools, { width, palette: p, showAllWindows: false }));

  lines.push("");
  const rs = snapshot.runway.summary;
  lines.push(
    p.bold("2. QUOTA RUNWAY & ACTION ADVISORIES") +
      p.dim(
        `  (surplus=${rs.surplusExpiringCount} · burn_fast=${rs.burningFastCount} · exhausted=${rs.exhaustedCount} · on_pace=${rs.onPaceCount})`,
      ),
  );
  lines.push(rule);
  lines.push(
    ...renderRunwayEntriesLines(snapshot.runway.entries, { width, palette: p, maxEntries: 6 }),
  );

  lines.push("");
  lines.push(p.bold(`3. BEST MODEL BY TASK CLASS (preset=${snapshot.preset})`));
  lines.push(rule);
  lines.push(...renderBestModelsMatrixLines(snapshot.bestModels, { width, palette: p }));

  lines.push("");
  lines.push(p.bold("4. DAEMON & HOST INFRA HEALTH"));
  lines.push(rule);
  if (!snapshot.infra) {
    lines.push("  Host infrastructure health unavailable.");
  } else {
    const cliChecks = snapshot.infra.checks.filter((c) => c.category === "cli");
    if (cliChecks.length > 0) {
      const cliSummary = cliChecks
        .map((c) => `${renderCheckBadge(c.status, p)} ${c.name.replace(/^cli:/, "")}`)
        .join("  ");
      lines.push(`  CLIs:   ${cliSummary}`);
    }
    const toolChecks = snapshot.infra.checks.filter(
      (c) =>
        c.category === "account_switch" ||
        c.category === "worktrees" ||
        c.category === "sync" ||
        c.category === "daemon",
    );
    if (toolChecks.length > 0) {
      const toolSummary = toolChecks
        .map((c) => `${renderCheckBadge(c.status, p)} ${c.name}: ${truncateText(c.summary, 28)}`)
        .join("  |  ");
      lines.push(`  Tools:  ${truncateAnsiText(toolSummary, Math.max(40, width - 10))}`);
    }
    if (snapshot.infra.hostHeadroom) {
      const h = snapshot.infra.hostHeadroom;
      const disk =
        h.diskAvailableGb !== undefined && h.diskTotalGb !== undefined
          ? ` · Disk ${h.diskAvailableGb.toFixed(1)}/${h.diskTotalGb.toFixed(1)} GB free`
          : "";
      const swap =
        h.swapUsedMb !== undefined && h.swapTotalMb !== undefined
          ? ` · Swap ${h.swapUsedMb}/${h.swapTotalMb} MB`
          : "";
      const usedPctStr = Number.isFinite(h.usedMemoryPercent)
        ? h.usedMemoryPercent.toFixed(1)
        : "0.0";
      const loadStr = Number.isFinite(h.loadAvg1m) ? h.loadAvg1m.toFixed(2) : "0.00";
      lines.push(
        `  Host:   RAM ${h.freeMemoryMb}/${h.totalMemoryMb} MB free (${usedPctStr}% used)${disk}${swap} · Load ${loadStr}/${h.cpuCount} CPUs`,
      );
    }
  }

  lines.push("");
  lines.push(p.bold("5. RECENT ROUTING & SWARM EVENTS"));
  lines.push(rule);
  if (snapshot.recentEvents.length === 0) {
    lines.push("  No recent routing or swarm events recorded.");
  } else {
    for (const ev of snapshot.recentEvents.slice(0, 6)) {
      const ts = ev.timestamp.length >= 19 ? `${ev.timestamp.slice(11, 19)}Z` : ev.timestamp;
      const tag = `[${ev.kind}]`.padEnd(18);
      lines.push(`  ${p.dim(ts)}  ${tag} ${truncateText(ev.summary, Math.max(24, width - 32))}`);
    }
  }
  lines.push(rule);
  lines.push(renderFooterSummaryLine(snapshot));

  return lines.join("\n");
}

// ============================================================================
// Interactive CLI Runner (`headrace watch` / `headrace top`)
// ============================================================================

export async function runWatchCommand(params: {
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { flags, store, homeOverride, io, helpers, deps } = params;
  const asJson = flags.json === true;
  const once = flags.once === true;

  const tabRes = parseWatchTabFlag(flags.tab);
  if (!tabRes.ok) {
    io.stderr(tabRes.error);
    return 1;
  }
  const initialTab = tabRes.value;

  let intervalSec = 5;
  if (flags.interval !== undefined) {
    const intRes = helpers.parseStrictIntFlag(flags.interval, "interval", 1, 3_600);
    if (!intRes.ok) {
      io.stderr(intRes.error);
      return 1;
    }
    intervalSec = intRes.value;
  }

  let windowHours = 24;
  if (flags.hours !== undefined) {
    const hrsRes = helpers.parseStrictIntFlag(flags.hours, "hours", 1, 720);
    if (!hrsRes.ok) {
      io.stderr(hrsRes.error);
      return 1;
    }
    windowHours = hrsRes.value;
  }

  const presetRes = helpers.validateEnumFlag(
    flags.preset,
    helpers.validPresets,
    "preset",
    "balanced",
  );
  if (!presetRes.ok) {
    io.stderr(presetRes.error);
    return 1;
  }
  const preset = presetRes.value;

  let gatewayUrl: string | undefined;
  let parsedGatewayUrl: URL | undefined;
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid loopback HTTP or HTTPS URL.");
      return 1;
    }
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(flags.gateway.trim());
      gatewayUrl = flags.gateway.trim();
    } catch (err) {
      io.stderr(
        scrubWatchText(
          err instanceof Error ? err.message : "Invalid '--gateway' URL.",
          store.homeDir,
        ),
      );
      return 1;
    }
  }

  let authTokenFile: string | undefined;
  if (flags["auth-token-file"] !== undefined) {
    if (typeof flags["auth-token-file"] !== "string" || !flags["auth-token-file"].trim()) {
      io.stderr("Flag '--auth-token-file' requires a non-empty file path.");
      return 1;
    }
    authTokenFile = flags["auth-token-file"].trim();
  }

  let adminTokenFile: string | undefined;
  if (flags["admin-token-file"] !== undefined) {
    if (typeof flags["admin-token-file"] !== "string" || !flags["admin-token-file"].trim()) {
      io.stderr("Flag '--admin-token-file' requires a non-empty file path.");
      return 1;
    }
    adminTokenFile = flags["admin-token-file"].trim();
  }

  const plistDir =
    typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
      ? flags["plist-dir"].trim()
      : undefined;
  const ollamaBaseUrl =
    typeof flags["ollama-url"] === "string" && flags["ollama-url"].trim()
      ? flags["ollama-url"].trim()
      : undefined;

  const env = deps?.watchEnv ?? process.env;

  if (gatewayUrl && parsedGatewayUrl && !isLoopbackUrl(parsedGatewayUrl)) {
    if (authTokenFile) {
      io.stderr("Refusing to send local Headrace vault auth token to a non-loopback URL.");
      return 1;
    }
    if (adminTokenFile) {
      io.stderr("Refusing to send local Headrace vault admin token to a non-loopback URL.");
      return 1;
    }
  }

  if (gatewayUrl && (authTokenFile || adminTokenFile)) {
    try {
      resolveLocalGatewayBridgeTarget({
        gatewayUrl,
        authTokenFile,
        adminTokenFile,
        allowAdmin: Boolean(adminTokenFile),
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env,
        readTokenFile: helpers.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(scrubWatchText(err instanceof Error ? err.message : String(err), store.homeDir));
      return 1;
    }
  }
  const stdoutIsTty =
    deps?.watchStdoutIsTty !== undefined ? deps.watchStdoutIsTty : Boolean(process.stdout.isTTY);
  const stdinStream = deps?.watchStdin ?? process.stdin;
  const stdinIsTty = Boolean((stdinStream as NodeJS.ReadableStream & { isTTY?: boolean }).isTTY);
  const interactiveTty = !asJson && !once && stdoutIsTty;
  const explicitColor = flags["no-color"] === true ? false : undefined;
  const initialColor = resolveColorEnabled(explicitColor, env);
  const getWidth = (): number => deps?.watchColumns ?? (process.stdout.columns || 104);

  const collectOnce = (includeAlerts: boolean, includeOperations: boolean, signal?: AbortSignal) =>
    collectWatchSnapshot({
      store,
      helpers,
      homeOverride,
      plistDir,
      gatewayUrl,
      authTokenFile,
      includeAlerts,
      includeOperations,
      preset,
      windowHours,
      ollamaBaseUrl,
      deps,
      signal,
    });

  if (once) {
    try {
      const snapshot = await collectOnce(
        initialTab === "alerts",
        initialTab === "sessions" || initialTab === "burn",
        io.signal,
      );
      if (asJson) {
        io.stdout(JSON.stringify(snapshot, null, 2));
      } else {
        io.stdout(
          renderWatchFrame(snapshot, {
            color: initialColor,
            width: getWidth(),
            tick: 1,
            intervalSec,
            tab: initialTab,
            interactive: false,
          }),
        );
      }
      return 0;
    } catch (err) {
      io.stderr(scrubWatchText(err instanceof Error ? err.message : String(err), store.homeDir));
      return 1;
    }
  }

  const writeRaw = (chunk: string): void => {
    if (io.stdoutRaw) {
      io.stdoutRaw(chunk);
    } else {
      io.stdout(chunk);
    }
  };

  let tuiState = createInitialWatchTuiState({
    initialTab,
    color: initialColor,
    showKeybar: false,
  });
  let latestSnapshot: WatchSnapshot | null = null;
  let currentTick = 0;

  const loopAbort = new AbortController();
  let stopped = Boolean(io.signal?.aborted);
  if (stopped) {
    loopAbort.abort();
  }
  let wakeSleep: (() => void) | undefined;
  let refreshQueued = false;
  let cursorHidden = false;
  let rawModeEnabled = false;
  let stdinResumed = false;
  let stdinListenerAttached = false;
  let resizeListenerAttached = false;
  let processListenersAttached = false;

  const renderCurrentFrame = (): void => {
    if (stopped || !interactiveTty || !latestSnapshot) return;
    const frame = renderWatchFrame(latestSnapshot, {
      color: tuiState.color,
      width: getWidth(),
      tick: Math.max(1, currentTick),
      intervalSec,
      tab: tuiState.activeTab,
      showKeybar: tuiState.showKeybar,
      statusMessage: tuiState.statusMessage,
      statusKind: tuiState.statusKind,
      interactive: true,
    });
    writeRaw(`\x1b[2J\x1b[H${frame}\n`);
  };

  const requestStop = (): void => {
    stopped = true;
    loopAbort.abort();
    wakeSleep?.();
  };

  const requestRefresh = (): void => {
    if (wakeSleep) {
      wakeSleep();
    } else {
      refreshQueued = true;
    }
  };

  const resolveAdminGatewayContext = () => {
    const target = resolveLocalGatewayBridgeTarget({
      gatewayUrl,
      authTokenFile,
      adminTokenFile,
      allowAdmin: true,
      headraceHome: homeOverride ?? store.homeDir,
      plistDir,
      env,
      readTokenFile: helpers.readGatewayTokenFile,
    });
    const headers: Record<string, string> = {};
    if (target.authToken) headers.authorization = `Bearer ${target.authToken}`;
    if (target.adminToken) headers["x-headrace-admin-token"] = target.adminToken;
    const scrub = (text: string): string => {
      let out = text;
      if (target.authToken) out = out.split(target.authToken).join("[REDACTED]");
      if (target.adminToken) out = out.split(target.adminToken).join("[REDACTED]");
      return scrubWatchText(out, store.homeDir);
    };
    return { target, headers, scrub };
  };

  const runSyncAction = async (): Promise<void> => {
    try {
      if (gatewayUrl) {
        const fetchFn = deps?.fetch ?? fetch;
        const { target, headers, scrub } = resolveAdminGatewayContext();
        const res = await requestJsonBounded(fetchFn, `${target.url}/api/telemetry/sync`, {
          method: "POST",
          headers,
          body: { discoverNewAccounts: true },
          signal: loopAbort.signal,
        });
        if (stopped) return;
        if (!res.ok) {
          const isForbidden = res.status === 403;
          tuiState = {
            ...tuiState,
            syncInFlight: false,
            statusMessage: isForbidden
              ? "Sync denied (HTTP 403): admin token required"
              : `Sync failed: ${scrub(res.error ?? "request error")}`,
            statusKind: isForbidden ? "warn" : "error",
          };
          renderCurrentFrame();
          return;
        }
        const obj =
          res.json && typeof res.json === "object" && !Array.isArray(res.json)
            ? (res.json as Record<string, unknown>)
            : {};
        const added = Array.isArray(obj.addedAccountIds) ? obj.addedAccountIds.length : 0;
        const updated = Array.isArray(obj.updatedAccountIds) ? obj.updatedAccountIds.length : 0;
        tuiState = {
          ...tuiState,
          syncInFlight: false,
          statusMessage: `Sync complete: +${added} added, ~${updated} updated`,
          statusKind: "ok",
        };
        renderCurrentFrame();
        requestRefresh();
        return;
      }

      const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
      const collectFn = deps?.collectLocalTelemetry ?? collectLocalTelemetry;
      const existingPool = store.loadPool();
      const telemetry = await collectFn({
        nowMs,
        windowHours,
        pool: existingPool,
        ...(ollamaBaseUrl ? { ollamaBaseUrl } : {}),
      });
      if (stopped) return;
      const syncRes = await syncLocalTelemetryToPool(store, telemetry, {
        discoverNewAccounts: true,
        nowMs,
        ...(ollamaBaseUrl ? { ollamaBaseUrl } : {}),
      });
      if (stopped) return;
      tuiState = {
        ...tuiState,
        syncInFlight: false,
        statusMessage: `Sync complete: +${syncRes.addedAccountIds.length} added, ~${syncRes.updatedAccountIds.length} updated`,
        statusKind: "ok",
      };
      renderCurrentFrame();
      requestRefresh();
    } catch (err) {
      if (stopped) return;
      tuiState = {
        ...tuiState,
        syncInFlight: false,
        statusMessage: `Sync failed: ${scrubWatchText(
          err instanceof Error ? err.message : String(err),
          store.homeDir,
        )}`,
        statusKind: "error",
      };
      renderCurrentFrame();
    }
  };

  const runAckAlertsAction = async (): Promise<void> => {
    try {
      if (gatewayUrl) {
        const fetchFn = deps?.fetch ?? fetch;
        const { target, headers, scrub } = resolveAdminGatewayContext();
        const res = await requestJsonBounded(fetchFn, `${target.url}/api/alerts/ack-all`, {
          method: "POST",
          headers,
          body: {},
          signal: loopAbort.signal,
        });
        if (stopped) return;
        if (!res.ok) {
          const isForbidden = res.status === 403;
          tuiState = {
            ...tuiState,
            ackInFlight: false,
            statusMessage: isForbidden
              ? "Alert ack denied (HTTP 403): admin token required"
              : `Alert ack failed: ${scrub(res.error ?? "request error")}`,
            statusKind: isForbidden ? "warn" : "error",
          };
          renderCurrentFrame();
          return;
        }
        const obj =
          res.json && typeof res.json === "object" && !Array.isArray(res.json)
            ? (res.json as Record<string, unknown>)
            : {};
        const count =
          typeof obj.acknowledgedCount === "number" && Number.isFinite(obj.acknowledgedCount)
            ? Math.max(0, Math.floor(obj.acknowledgedCount))
            : 0;
        tuiState = {
          ...tuiState,
          ackInFlight: false,
          statusMessage:
            count > 0 ? `Acknowledged ${count} active alert(s)` : "No active alerts to acknowledge",
          statusKind: count > 0 ? "ok" : "info",
        };
        renderCurrentFrame();
        requestRefresh();
        return;
      }

      const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
      store.initDirs();
      const { ackRes, updatedPayload } = await withVaultLock(
        store.locksDir,
        "alerts-state",
        async () => {
          const engine = new QuotaAlertEngine({ store, homeDir: store.homeDir });
          const ack = engine.acknowledgeAll(nowMs, true);
          const payload = engine.list({ status: "open", homeDir: store.homeDir });
          return { ackRes: ack, updatedPayload: payload };
        },
        { timeoutMs: 5_000 },
      );
      if (stopped) return;
      if (latestSnapshot) {
        latestSnapshot = {
          ...latestSnapshot,
          alerts: updatedPayload,
        };
      }
      tuiState = {
        ...tuiState,
        ackInFlight: false,
        statusMessage:
          ackRes.acknowledgedCount > 0
            ? `Acknowledged ${ackRes.acknowledgedCount} active alert(s)`
            : "No active alerts to acknowledge",
        statusKind: ackRes.acknowledgedCount > 0 ? "ok" : "info",
      };
      renderCurrentFrame();
      requestRefresh();
    } catch (err) {
      if (stopped) return;
      tuiState = {
        ...tuiState,
        ackInFlight: false,
        statusMessage: `Alert ack failed: ${scrubWatchText(
          err instanceof Error ? err.message : String(err),
          store.homeDir,
        )}`,
        statusKind: "error",
      };
      renderCurrentFrame();
    }
  };

  const dispatchKeyActions = (actions: WatchKeyAction[]): void => {
    if (stopped) return;
    for (const action of actions) {
      const { nextState, effect } = reduceWatchKeyEvent(tuiState, action);
      tuiState = nextState;
      if (effect === "quit") {
        requestStop();
        return;
      }
      if (effect === "refresh") {
        requestRefresh();
        continue;
      }
      if (effect === "sync") {
        renderCurrentFrame();
        void runSyncAction();
        continue;
      }
      if (effect === "ack_alerts") {
        renderCurrentFrame();
        void runAckAlertsAction();
        continue;
      }
      if (effect === "rerender") {
        renderCurrentFrame();
      }
    }
  };

  const keyDecoder = createWatchKeyDecoder({
    onTimeoutActions: dispatchKeyActions,
  });

  const onKeyData = (chunk: Buffer | string): void => {
    if (stopped) return;
    dispatchKeyActions(keyDecoder.push(chunk));
  };

  const onResize = (): void => {
    renderCurrentFrame();
  };

  const restoreTerminal = (): void => {
    keyDecoder.dispose();
    if (stdinListenerAttached) {
      stdinListenerAttached = false;
      stdinStream.removeListener("data", onKeyData);
    }
    if (rawModeEnabled) {
      rawModeEnabled = false;
      const rawCapable = stdinStream as NodeJS.ReadableStream & {
        setRawMode?: (mode: boolean) => void;
      };
      try {
        rawCapable.setRawMode?.(false);
      } catch {
        // Ignore terminal teardown failure.
      }
    }
    if (stdinResumed) {
      stdinResumed = false;
      if (typeof stdinStream.pause === "function") {
        stdinStream.pause();
      }
    }
    if (cursorHidden) {
      cursorHidden = false;
      writeRaw("\x1b[?25h");
    }
    if (resizeListenerAttached) {
      resizeListenerAttached = false;
      process.stdout.removeListener("resize", onResize);
    }
    if (processListenersAttached) {
      processListenersAttached = false;
      io.signal?.removeEventListener("abort", onAbort);
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("exit", restoreTerminal);
    }
  };

  const onAbort = (): void => requestStop();
  const onSigint = (): void => {
    restoreTerminal();
    requestStop();
  };
  const onSigterm = (): void => {
    restoreTerminal();
    requestStop();
  };

  const waitForNextTick = async (ms: number): Promise<void> => {
    if (stopped) return;
    const tickAbort = new AbortController();
    const cancelTick = () => tickAbort.abort();
    wakeSleep = cancelTick;
    try {
      if (deps?.sleep) {
        await deps.sleep(ms, tickAbort.signal);
      } else {
        await new Promise<void>((resolve) => {
          if (stopped || tickAbort.signal.aborted) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            tickAbort.signal.removeEventListener("abort", done);
            resolve();
          }, ms);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          tickAbort.signal.addEventListener("abort", done, { once: true });
        });
      }
    } finally {
      if (wakeSleep === cancelTick) {
        wakeSleep = undefined;
      }
    }
  };

  io.signal?.addEventListener("abort", onAbort, { once: true });
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  process.once("exit", restoreTerminal);
  processListenersAttached = true;

  try {
    if (interactiveTty) {
      writeRaw("\x1b[?25l");
      cursorHidden = true;
      const rawCapable = stdinStream as NodeJS.ReadableStream & {
        setRawMode?: (mode: boolean) => void;
      };
      if (stdinIsTty && typeof rawCapable.setRawMode === "function") {
        try {
          rawCapable.setRawMode(true);
          rawModeEnabled = true;
        } catch {
          rawModeEnabled = false;
        }
      }
      if (stdinIsTty || deps?.watchStdin) {
        stdinStream.on("data", onKeyData);
        stdinListenerAttached = true;
        if (typeof stdinStream.resume === "function") {
          stdinStream.resume();
          stdinResumed = true;
        }
      }
      process.stdout.on("resize", onResize);
      resizeListenerAttached = true;
    }

    let tick = 0;
    while (!stopped) {
      tick += 1;
      currentTick = tick;
      refreshQueued = false;
      try {
        const snapshot = await collectOnce(
          interactiveTty || tuiState.activeTab === "alerts",
          interactiveTty || tuiState.activeTab === "sessions" || tuiState.activeTab === "burn",
          loopAbort.signal,
        );
        if (stopped) break;
        latestSnapshot = snapshot;
        if (asJson) {
          io.stdout(JSON.stringify(snapshot));
        } else {
          const frame = renderWatchFrame(snapshot, {
            color: tuiState.color,
            width: getWidth(),
            tick,
            intervalSec,
            tab: tuiState.activeTab,
            showKeybar: tuiState.showKeybar,
            statusMessage: tuiState.statusMessage,
            statusKind: tuiState.statusKind,
            interactive: interactiveTty,
          });
          if (interactiveTty) {
            writeRaw(`\x1b[2J\x1b[H${frame}\n`);
          } else {
            io.stdout(frame);
          }
        }
      } catch (err) {
        if (stopped) break;
        io.stderr(scrubWatchText(err instanceof Error ? err.message : String(err), store.homeDir));
      }
      if (stopped) break;
      if (refreshQueued) {
        refreshQueued = false;
        continue;
      }
      await waitForNextTick(intervalSec * 1000);
    }

    return 0;
  } finally {
    restoreTerminal();
  }
}
