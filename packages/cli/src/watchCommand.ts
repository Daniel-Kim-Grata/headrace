import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AccountBillingKind,
  type AccountRecord,
  type AccountRunwayForecast,
  type AuditEntry,
  type AutoSyncStatus,
  HEADRACE_VERSION,
  type HeadraceStore,
  type HostInfraCheck,
  type HostInfraHealthSnapshot,
  type LocalProviderTelemetry,
  type LocalTelemetrySnapshot,
  type PoolRunwayReport,
  type ProviderKind,
  type QuotaWindow,
  type QuotaWindowKind,
  type RoutingPreset,
  type RunwayPaceStatus,
  type SwarmRunRecord,
  type TaskClass,
  collectHostInfraHealth,
  collectLocalTelemetry,
  computePoolRunwayReport,
  normalizePlanGroup,
  projectSafePoolRunwayReport,
  redactPotentialSecrets,
  routeTask,
  scrubSensitiveTelemetryText,
  summarizeStoreLedger,
} from "@headrace/core";
import { LAUNCH_AGENT_LABEL, getDaemonStatus, parseAutoSyncStatus } from "./daemon.js";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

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

const MAX_WATCH_FETCH_BYTES = 4 * 1024 * 1024;
const WATCH_FETCH_TIMEOUT_MS = 4_000;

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
}

export interface RenderWatchFrameOptions {
  color?: boolean;
  width?: number;
  tick?: number;
  intervalSec?: number;
}

export interface CollectWatchSnapshotOptions {
  store: HeadraceStore;
  helpers: CliCommandHelpers;
  homeOverride?: string;
  plistDir?: string;
  gatewayUrl?: string;
  authTokenFile?: string;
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

function formatGiB(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  const gib = bytes / (1024 * 1024 * 1024);
  if (gib >= 1) return `${gib.toFixed(1)}G`;
  return `${Math.round(bytes / (1024 * 1024))}M`;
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

const ANSI_ESC = String.fromCharCode(0x1b);

function stripAnsiCodes(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === ANSI_ESC && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length) {
        const ch = text[j];
        if (ch === undefined || !((ch >= "0" && ch <= "9") || ch === ";")) break;
        j += 1;
      }
      if (j < text.length && text[j] === "m") {
        i = j + 1;
        continue;
      }
    }
    out += text[i] ?? "";
    i += 1;
  }
  return out;
}

function truncateAnsiText(text: string, maxVisibleLen: number): string {
  if (maxVisibleLen <= 0) return "";
  if (stripAnsiCodes(text).length <= maxVisibleLen) return text;

  const targetVisible = maxVisibleLen <= 1 ? maxVisibleLen : maxVisibleLen - 1;
  let out = "";
  let visible = 0;
  let hasOpenStyle = false;
  let i = 0;

  while (i < text.length && visible < targetVisible) {
    if (text[i] === ANSI_ESC && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length) {
        const ch = text[j];
        if (ch === undefined || !((ch >= "0" && ch <= "9") || ch === ";")) break;
        j += 1;
      }
      if (j < text.length && text[j] === "m") {
        const seq = text.slice(i, j + 1);
        out += seq;
        hasOpenStyle = seq !== `${ANSI_ESC}[0m` && seq !== `${ANSI_ESC}[m`;
        i = j + 1;
        continue;
      }
    }
    out += text[i] ?? "";
    visible += 1;
    i += 1;
  }

  if (hasOpenStyle) {
    out += `${ANSI_ESC}[0m`;
  }
  return maxVisibleLen <= 1 ? out : `${out}…`;
}

function formatAutoSyncCompact(autoSync: AutoSyncStatus | undefined, palette: AnsiPalette): string {
  if (!autoSync) return palette.dim("unknown");
  if (!autoSync.enabled) return palette.dim("disabled");
  const sec = Math.max(1, Math.round(autoSync.intervalMs / 1000));
  if (autoSync.lastError) {
    return palette.red(`! error (${truncateText(autoSync.lastError, 32)})`);
  }
  const lastOk = autoSync.lastSuccessAt ? `${autoSync.lastSuccessAt.slice(11, 19)}Z` : "pending";
  return palette.green(`✓ ${sec}s · ${autoSync.runsTotal} runs · ok ${lastOk}`);
}

// ============================================================================
// Snapshot Collection (Local Direct + Gateway Parallel Fetch)
// ============================================================================

async function fetchJsonBounded(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; latencyMs: number; json?: unknown; error?: string }> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WATCH_FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
      redirect: "error",
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - started);
    if (!res.body) {
      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > MAX_WATCH_FETCH_BYTES) {
        return { ok: false, status: res.status, latencyMs, error: "Response too large" };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, latencyMs, error: `HTTP ${res.status}` };
      }
      return { ok: true, status: res.status, latencyMs, json: JSON.parse(text) as unknown };
    }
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
    const text = Buffer.concat(chunks, total).toString("utf8");
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs, error: `HTTP ${res.status}` };
    }
    return { ok: true, status: res.status, latencyMs, json: JSON.parse(text) as unknown };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Math.max(0, Date.now() - started),
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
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
): WatchPoolRow[] {
  const safePlanGroup = normalizePlanGroup(account.planGroup);
  const shortPlanGroup = formatShortPlanGroup(safePlanGroup);
  const safeLabel = scrubSensitiveTelemetryText(account.label) || account.id;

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
      const poolLabel = account.quotaPools?.[poolId]?.label ?? poolId;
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
): AccountRecord {
  const safePlanGroup = normalizePlanGroup(p.planGroup);
  return {
    id: p.accountId,
    label: scrubSensitiveTelemetryText(p.label) || p.accountId,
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
        reason: truncateText(scrubSensitiveTelemetryText(decision.explanation), 60),
      };
    }
    return {
      taskClass,
      accountId: sel.accountId,
      accountLabel: scrubSensitiveTelemetryText(sel.accountLabel) || sel.accountId,
      modelId: sel.modelId,
      ...(sel.poolId ? { poolId: sel.poolId } : {}),
      provider: sel.provider,
      score: Math.round(sel.breakdown.totalScore * 100) / 100,
      reason: sel.reasons[0] ? scrubSensitiveTelemetryText(sel.reasons[0]) : undefined,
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
): WatchRecentEvent[] {
  const events: WatchRecentEvent[] = [];
  for (const entry of auditEntries) {
    events.push({
      timestamp: entry.timestamp,
      source: "audit",
      kind: entry.kind,
      summary: scrubSensitiveTelemetryText(redactPotentialSecrets(entry.summary)),
    });
  }
  for (const s of swarms) {
    events.push({
      timestamp: s.updatedAt ?? s.createdAt ?? "",
      source: "swarm",
      kind: `swarm:${s.status}`,
      summary: scrubSensitiveTelemetryText(
        redactPotentialSecrets(`${s.swarmId} [${s.topology}] ${s.goal}`),
      ),
    });
  }
  events.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  return events.slice(0, 8);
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
    const fetchFn = options.deps?.fetch ?? fetch;
    const target = resolveLocalGatewayBridgeTarget({
      gatewayUrl: options.gatewayUrl,
      authTokenFile: options.authTokenFile,
      headraceHome: options.homeOverride,
      plistDir: options.plistDir,
      env: options.deps?.watchEnv,
    });
    const scrubToken = (text: string): string => {
      const stripped = target.authToken ? text.split(target.authToken).join("[REDACTED]") : text;
      return scrubSensitiveTelemetryText(redactPotentialSecrets(stripped));
    };
    const headers: Record<string, string> = target.authToken
      ? { authorization: `Bearer ${target.authToken}` }
      : {};

    const [healthRes, poolRes, usageRes, infraRes, swarmsRes, auditRes] = await Promise.all([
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
      pools.push(...expandPoolRowsFromAccount(acc, nowMs, ollamaSummary));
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

    const bestModels = computeBestModelsMatrix(accounts, options.preset, nowMs);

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
                summary: scrubToken(c.summary),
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
    );

    const totalsObj =
      usageObj?.totals && typeof usageObj.totals === "object"
        ? (usageObj.totals as Record<string, unknown>)
        : {};
    const activeSessions = Array.isArray(usageObj?.activeSessions) ? usageObj.activeSessions : [];
    const stalledSessions = Array.isArray(usageObj?.stalledSessions)
      ? usageObj.stalledSessions
      : [];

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
    };
  }

  // Local direct collection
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
            `Telemetry error: ${scrubSensitiveTelemetryText(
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
            summary: scrubSensitiveTelemetryText(c.summary),
          })),
        }
      : (() => {
          warnings.push(
            `Infra probe error: ${scrubSensitiveTelemetryText(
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
          healthError: scrubSensitiveTelemetryText(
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
      combinedAccounts.push(buildVirtualAccountFromTelemetry(p, telemetry.capturedAt));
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

    pools.push(...expandPoolRowsFromAccount(enrichedAcc, nowMs, ollamaSummary));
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

  const bestModels = computeBestModelsMatrix(combinedAccounts, options.preset, nowMs, {
    observations: options.store.loadObservations(),
    customModelCatalog: customModels.models,
    customBenchmarkPriors: customModels.benchmarkPriors,
    trajectories,
    providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
  });

  const auditEntries = options.store.readRecentAudit(12);
  const swarmRuns: SwarmRunRecord[] = options.store.listSwarmRuns(8);
  const recentEvents = buildRecentEvents(auditEntries, swarmRuns);
  const ledgerSummary = summarizeStoreLedger(options.store, nowMs);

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
      ...(daemonStatus.healthError ? { error: daemonStatus.healthError } : {}),
    },
    pools,
    runway,
    bestModels,
    infra,
    recentEvents,
    usageSummary: {
      totalEstimatedCostUsd: telemetry.totalEstimatedCostUsd,
      activeSessionsCount: telemetry.activeSessions.length,
      stalledSessionsCount: telemetry.stalledSessions.length,
      rescuedSpilloverUsd: ledgerSummary.estimatedRescuedSpilloverUsd,
      avoidedPaygUsd: ledgerSummary.estimatedAvoidedPaygUsd,
    },
    warnings,
  };
}

// ============================================================================
// Pure 6-Panel ANSI Renderer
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

/**
 * Pure zero-dependency ANSI terminal renderer for `headrace watch` / `headrace top`.
 * Produces 6 structured panels and respects `NO_COLOR` / `TERM=dumb` / `color: false`.
 */
export function renderWatchFrame(
  snapshot: WatchSnapshot,
  options: RenderWatchFrameOptions = {},
): string {
  const color = resolveColorEnabled(options.color);
  const width = Math.max(72, Math.min(140, Math.floor(options.width ?? 104)));
  const tick = options.tick ?? 1;
  const intervalSec = options.intervalSec ?? 5;
  const p = createPalette(color);
  const rule = "─".repeat(width);
  const heavyRule = "═".repeat(width);
  const lines: string[] = [];

  // ------------------------------------------------------------------
  // Panel 1: Header + Daemon & AutoSync Status + Controls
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
  lines.push(
    `Daemon: ${daemonState}  |  AutoSync: ${formatAutoSyncCompact(snapshot.daemon.autoSync, p)}  |  Refresh: ${intervalSec}s  |  ${p.dim("[r] refresh  [q] quit")}`,
  );
  if (snapshot.warnings.length > 0) {
    lines.push(p.yellow(`Warnings: ${snapshot.warnings.slice(0, 2).join(" ; ")}`));
  }
  lines.push(heavyRule);

  // ------------------------------------------------------------------
  // Panel 2: Subscriptions, Dual-Pool Quotas & Ollama VRAM
  // ------------------------------------------------------------------
  lines.push(p.bold("1. SUBSCRIPTIONS, DUAL-POOL QUOTAS & OLLAMA VRAM"));
  lines.push(rule);
  const nameColWidth = Math.min(40, Math.max(32, width - 64));
  if (snapshot.pools.length === 0) {
    lines.push("  No accounts or local providers discovered.");
  } else {
    for (const row of snapshot.pools) {
      const grpSuffix = row.shortPlanGroup ? ` [${row.shortPlanGroup}]` : "";
      const maxLabelLen = Math.max(12, nameColWidth - grpSuffix.length);
      const formattedName = `${truncateText(row.label, maxLabelLen)}${grpSuffix}`;
      const nameCol = formattedName.padEnd(nameColWidth + 1);

      if (row.ollama) {
        const statusStr = row.ollama.reachable ? p.green("ONLINE ") : p.red("OFFLINE");
        const vramNames = row.ollama.vramModels
          .slice(0, 3)
          .map((m) => {
            const sz = formatGiB(m.sizeVramBytes ?? m.sizeBytes);
            return sz ? `${m.name} (${sz})` : m.name;
          })
          .join(", ");
        lines.push(
          `  ${nameCol} ${statusStr} · ${row.ollama.installedModels} installed, ${row.ollama.loadedModels} VRAM${vramNames ? ` [${truncateText(vramNames, 42)}]` : ""}`,
        );
        continue;
      }

      const burst = row.windows.find((w) => w.kind === "burst_5h");
      const longWin = row.windows.find(
        (w) => w.kind === "weekly" || w.kind === "monthly" || w.kind === "daily",
      );
      const segments: string[] = [];
      if (burst) {
        const pct = String(burst.remainingPercent).padStart(3);
        segments.push(
          `5h ${renderBar(burst.remainingFraction, 8)} ${pct}% (${formatDurationCompact(burst.timeToResetMs)})`,
        );
      }
      if (longWin) {
        const tag = longWin.kind === "weekly" ? "wk" : longWin.kind === "monthly" ? "mo" : "dy";
        const pct = String(longWin.remainingPercent).padStart(3);
        segments.push(
          `${tag} ${renderBar(longWin.remainingFraction, 8)} ${pct}% (${formatDurationCompact(longWin.timeToResetMs)})`,
        );
      }
      const healthTag = !row.authenticated
        ? p.red(" [UNAUTH]")
        : row.health !== "healthy"
          ? p.yellow(` [${row.health}]`)
          : "";
      const barStr = segments.length > 0 ? segments.join(" | ") : p.dim(row.health);
      lines.push(`  ${nameCol} ${barStr}${healthTag}`);
    }
  }

  // ------------------------------------------------------------------
  // Panel 3: Quota Runway & Action Advisories
  // ------------------------------------------------------------------
  lines.push("");
  const rs = snapshot.runway.summary;
  lines.push(
    p.bold("2. QUOTA RUNWAY & ACTION ADVISORIES") +
      p.dim(
        `  (surplus=${rs.surplusExpiringCount} · burn_fast=${rs.burningFastCount} · exhausted=${rs.exhaustedCount} · on_pace=${rs.onPaceCount})`,
      ),
  );
  lines.push(rule);
  if (snapshot.runway.entries.length === 0) {
    lines.push("  No active quota runway data.");
  } else {
    const showEntries: AccountRunwayForecast[] = snapshot.runway.entries.slice(0, 6);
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
      lines.push(
        `  ${badge}${" ".repeat(badgePad)}${truncateText(display, 24).padEnd(25)} ${timing.padEnd(20)} ${truncateText(entry.recommendedAction, actionBudget)}`,
      );
    }
  }

  // ------------------------------------------------------------------
  // Panel 4: Best Model by Task Class (compact 2-column matrix)
  // ------------------------------------------------------------------
  lines.push("");
  lines.push(p.bold(`3. BEST MODEL BY TASK CLASS (preset=${snapshot.preset})`));
  lines.push(rule);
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
  for (let i = 0; i < snapshot.bestModels.length; i += 2) {
    const left = formatCell(snapshot.bestModels[i]);
    const right = formatCell(snapshot.bestModels[i + 1]);
    const leftPlain = stripAnsiCodes(left);
    const pad = Math.max(2, colWidth - leftPlain.length);
    lines.push(`  ${left}${" ".repeat(pad)}${right}`);
  }

  // ------------------------------------------------------------------
  // Panel 5: Daemon & Host Infra Health
  // ------------------------------------------------------------------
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

  // ------------------------------------------------------------------
  // Panel 6: Recent Routing & Swarm Events
  // ------------------------------------------------------------------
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
  lines.push(
    `  Burn (${snapshot.windowHours}h): $${snapshot.usageSummary.totalEstimatedCostUsd.toFixed(4)}  ·  Rescued: $${snapshot.usageSummary.rescuedSpilloverUsd.toFixed(4)} (avoided PAYG $${snapshot.usageSummary.avoidedPaygUsd.toFixed(4)})  ·  Sessions: ${snapshot.usageSummary.activeSessionsCount} active, ${snapshot.usageSummary.stalledSessionsCount} stalled`,
  );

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
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid loopback HTTP or HTTPS URL.");
      return 1;
    }
    try {
      validateUpstreamBaseUrl(flags.gateway.trim());
      gatewayUrl = flags.gateway.trim();
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--gateway' URL.");
      return 1;
    }
  }

  const authTokenFile =
    typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"] : undefined;
  const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"] : undefined;
  const ollamaBaseUrl = typeof flags["ollama-url"] === "string" ? flags["ollama-url"] : undefined;

  const env = deps?.watchEnv ?? process.env;
  const stdoutIsTty =
    deps?.watchStdoutIsTty !== undefined ? deps.watchStdoutIsTty : Boolean(process.stdout.isTTY);
  const stdinStream = deps?.watchStdin ?? process.stdin;
  const stdinIsTty = Boolean((stdinStream as NodeJS.ReadableStream & { isTTY?: boolean }).isTTY);
  const interactiveTty = !asJson && !once && stdoutIsTty;
  const explicitColor = flags["no-color"] === true ? false : undefined;
  const color = resolveColorEnabled(explicitColor, env);
  const width = deps?.watchColumns ?? (process.stdout.columns || 104);

  const collectOnce = (signal?: AbortSignal) =>
    collectWatchSnapshot({
      store,
      helpers,
      homeOverride,
      plistDir,
      gatewayUrl,
      authTokenFile,
      preset,
      windowHours,
      ollamaBaseUrl,
      deps,
      signal,
    });

  if (once) {
    try {
      const snapshot = await collectOnce(io.signal);
      if (asJson) {
        io.stdout(JSON.stringify(snapshot, null, 2));
      } else {
        io.stdout(renderWatchFrame(snapshot, { color, width, tick: 1, intervalSec }));
      }
      return 0;
    } catch (err) {
      io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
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

  let stopped = Boolean(io.signal?.aborted);
  let wakeSleep: (() => void) | undefined;
  let cursorHidden = false;
  let rawModeEnabled = false;
  let stdinResumed = false;

  const requestStop = (): void => {
    stopped = true;
    wakeSleep?.();
  };

  const requestRefresh = (): void => {
    wakeSleep?.();
  };

  const onKeyData = (chunk: Buffer | string): void => {
    const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
    if (str.includes("\u0003") || str.includes("q") || str.includes("Q")) {
      requestStop();
      return;
    }
    if (str.includes("r") || str.includes("R")) {
      requestRefresh();
    }
  };

  const onAbort = (): void => requestStop();
  const onSigint = (): void => requestStop();
  const onSigterm = (): void => requestStop();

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
        if (typeof stdinStream.resume === "function") {
          stdinStream.resume();
          stdinResumed = true;
        }
      }
    }

    let tick = 0;
    while (!stopped) {
      tick += 1;
      try {
        const snapshot = await collectOnce(io.signal);
        if (stopped) break;
        if (asJson) {
          io.stdout(JSON.stringify(snapshot));
        } else {
          const frame = renderWatchFrame(snapshot, { color, width, tick, intervalSec });
          if (interactiveTty) {
            writeRaw(`\x1b[2J\x1b[H${frame}\n`);
          } else {
            io.stdout(frame);
          }
        }
      } catch (err) {
        if (stopped) break;
        io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
      }
      if (stopped) break;
      await waitForNextTick(intervalSec * 1000);
    }

    return 0;
  } finally {
    if (stdinIsTty || deps?.watchStdin) {
      stdinStream.removeListener("data", onKeyData);
    }
    if (rawModeEnabled) {
      const rawCapable = stdinStream as NodeJS.ReadableStream & {
        setRawMode?: (mode: boolean) => void;
      };
      try {
        rawCapable.setRawMode?.(false);
      } catch {
        // Ignore terminal teardown failure.
      }
    }
    if (stdinResumed && typeof stdinStream.pause === "function") {
      stdinStream.pause();
    }
    if (cursorHidden) {
      writeRaw("\x1b[?25h");
    }
    io.signal?.removeEventListener("abort", onAbort);
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }
}
