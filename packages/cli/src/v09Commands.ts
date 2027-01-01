import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AdapterRegistry,
  type OllamaDiscoveryResult,
  assertSafeModelId,
  discoverOllama,
  resolveOllamaBaseUrl,
  validateUpstreamBaseUrl,
} from "@headrace/adapters";
import {
  type AccountRecord,
  type AccountRunwayForecast,
  type AuthBroker,
  type CollectHostInfraOptions,
  type CollectLocalTelemetryOptions,
  type HeadraceStore,
  type HostCapabilities,
  type HostInfraHealthSnapshot,
  type LocalProviderTelemetry,
  type LocalTelemetrySnapshot,
  type PoolRunwayReport,
  type ProviderKind,
  type QuotaWindow,
  type RoutingPreset,
  type SwarmEvent,
  type SwarmRunRecord,
  type SwarmTopology,
  type SwarmWorkerSpec,
  type SyncLocalTelemetryResult,
  type TrustTier,
  WORKFLOW_PACKS,
  type WorkflowPackId,
  appendTelemetryHistoryPoint,
  buildTelemetryHistoryPoint,
  collectHostInfraHealth,
  collectLocalTelemetry,
  computePoolRunwayReport,
  formatRepoUsageSection,
  mergeRepoUsageBreakdowns,
  parseSafeRepoFilter,
  probeHostCapabilities,
  projectSafePoolRunwayReport,
  redactPotentialSecrets,
  resolveHeadraceHome,
  scrubSensitiveTelemetryText,
  summarizeStoreLedger,
  syncLocalTelemetryToPool,
} from "@headrace/core";
import {
  type ExecuteSwarmOptions,
  type SwarmExecutionResult,
  type SwarmPipelineStageInput,
  type SwarmSpecInput,
  assertSafeSwarmId,
  executeSwarm,
} from "@headrace/sandboxes";
import {
  DEFAULT_DAEMON_AUTOSYNC_INTERVAL_SEC,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_PROBE_INTERVAL_SEC,
  type DaemonDeps,
  type DaemonStatusResult,
  getDaemonStatus,
  installDaemon,
  readDaemonLogs,
  readDaemonPlistConfig,
  restartDaemon,
  startDaemon,
  stopDaemon,
  uninstallDaemon,
} from "./daemon.js";
import {
  buildDebateWorkersWithModels,
  formatDebateSwarmFooter,
  formatDebateWorkerLine,
  parseDebateRoundsFlag,
} from "./debateSwarmCli.js";
import type { ProxySpawnFn } from "./proxyWrapCommand.js";

const VALID_SWARM_MODES = new Set<SwarmTopology>(["dag", "fanout", "pipeline", "debate"]);
const MAX_GATEWAY_JSON_BYTES = 8 * 1024 * 1024;
const MAX_GATEWAY_SSE_BYTES = 16 * 1024 * 1024;

export interface CliCommandIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdoutRaw?: (chunk: string) => void;
  stdin?: () => Promise<string>;
  signal?: AbortSignal;
}

export interface CliRuntimeDeps {
  collectLocalTelemetry?: (
    options?: CollectLocalTelemetryOptions,
  ) => Promise<LocalTelemetrySnapshot>;
  collectHostInfraHealth?: (options?: CollectHostInfraOptions) => Promise<HostInfraHealthSnapshot>;
  discoverOllama?: (baseUrl?: string) => Promise<OllamaDiscoveryResult>;
  probeHostCapabilities?: () => Promise<HostCapabilities>;
  executeSwarm?: (
    spec: SwarmSpecInput,
    options: ExecuteSwarmOptions,
  ) => Promise<SwarmExecutionResult>;
  adapters?: AdapterRegistry;
  daemon?: DaemonDeps;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  findGlobalBinary?: (name: string) => { found: boolean; path?: string };
  nowMs?: () => number;
  mcpInput?: NodeJS.ReadableStream;
  mcpOutput?: NodeJS.WritableStream;
  mcpError?: NodeJS.WritableStream;
  mcpEnv?: NodeJS.ProcessEnv;
  radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  antigravityBrainRoots?: string[];
  watchStdin?: NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
  };
  watchStdoutIsTty?: boolean;
  watchColumns?: number;
  watchEnv?: NodeJS.ProcessEnv;
  spawnWrap?: ProxySpawnFn;
  wrapEnv?: NodeJS.ProcessEnv;
  spawnOpen?: (command: string, args: readonly string[]) => void;
  openCommand?: string;
  platform?: NodeJS.Platform;
}

export interface CliCommandHelpers {
  validProviders: ReadonlySet<ProviderKind>;
  validPresets: ReadonlySet<RoutingPreset>;
  validTrustTiers: ReadonlySet<TrustTier>;
  parseStrictIntFlag: (
    raw: string | boolean | undefined,
    flagName: string,
    min: number,
    max: number,
  ) => { ok: true; value: number } | { ok: false; error: string };
  validateEnumFlag: <T extends string>(
    raw: string | boolean | undefined,
    valid: ReadonlySet<T>,
    flagName: string,
    fallback: T,
  ) => { ok: true; value: T } | { ok: false; error: string };
  readGatewayTokenFile: (filePath: string) => string;
  withSigintAbort: <T>(
    fn: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
  ) => Promise<T>;
  loadHydratedPoolContext: (
    store: HeadraceStore,
    nowMs: number,
  ) => {
    pool: AccountRecord[];
    authBroker: AuthBroker;
    trajectoryTracker: import("@headrace/core").QuotaTrajectoryTracker;
    customModels: ReturnType<HeadraceStore["loadCustomModels"]>;
  };
  resolveCliWorkspace: (flags: Record<string, string | boolean>) => string;
}

function renderAsciiBar(fraction: number, width = 10): string {
  const clamped = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
  const filled = Math.round(clamped * width);
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}]`;
}

function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const totalMins = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function formatBytesGiB(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "—";
  const gib = bytes / (1024 * 1024 * 1024);
  if (gib >= 1) return `${gib.toFixed(1)} GB`;
  const mib = bytes / (1024 * 1024);
  return `${Math.round(mib)} MB`;
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeValidatedOllamaNativeUrl(raw: string): string {
  const apiV1 = resolveOllamaBaseUrl(raw);
  const parsed = new URL(apiV1);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath === "/v1") return parsed.origin;
  if (cleanPath.endsWith("/v1")) {
    return `${parsed.origin}${cleanPath.slice(0, -3)}`;
  }
  return `${parsed.origin}${cleanPath}`;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response body exceeded ${maxBytes}-byte limit.`);
    }
    return text;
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
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response body exceeded ${maxBytes}-byte limit.`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function resolveGatewayConnection(
  rawGatewayUrl: string,
  flags: Record<string, string | boolean>,
  helpers: CliCommandHelpers,
):
  | {
      ok: true;
      baseUrl: string;
      bearerToken?: string;
      adminToken?: string;
      scrub: (text: string) => string;
    }
  | { ok: false; error: string } {
  let baseUrl: string;
  try {
    const parsedUrl = validateUpstreamBaseUrl(rawGatewayUrl.trim());
    baseUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid '--gateway' URL." };
  }

  let bearerToken: string | undefined;
  if (typeof flags["auth-token-file"] === "string") {
    try {
      bearerToken = helpers.readGatewayTokenFile(flags["auth-token-file"]);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  } else if (process.env.HEADRACE_GATEWAY_TOKEN?.trim()) {
    bearerToken = process.env.HEADRACE_GATEWAY_TOKEN.trim();
  }

  if (bearerToken && !/^[\x21-\x7e]+$/.test(bearerToken)) {
    return { ok: false, error: "Gateway auth token contains invalid header characters." };
  }

  let adminToken: string | undefined;
  if (typeof flags["admin-token-file"] === "string") {
    try {
      adminToken = helpers.readGatewayTokenFile(flags["admin-token-file"]);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  } else if (process.env.HEADRACE_ADMIN_TOKEN?.trim()) {
    adminToken = process.env.HEADRACE_ADMIN_TOKEN.trim();
  }

  if (adminToken && !/^[\x21-\x7e]+$/.test(adminToken)) {
    return { ok: false, error: "Gateway admin token contains invalid header characters." };
  }

  const scrub = (text: string): string => {
    let stripped = bearerToken ? text.split(bearerToken).join("[REDACTED]") : text;
    if (adminToken) {
      stripped = stripped.split(adminToken).join("[REDACTED]");
    }
    return scrubSensitiveTelemetryText(stripped);
  };

  return { ok: true, baseUrl, bearerToken, adminToken, scrub };
}

function formatWindowPairCompact(windows: readonly QuotaWindow[], nowMs: number): string {
  const burst = windows.find((w) => w.kind === "burst_5h");
  const weekly = windows.find(
    (w) => w.kind === "weekly" || w.kind === "monthly" || w.kind === "daily",
  );
  const parts: string[] = [];
  if (burst) {
    const pct = Math.round(Math.max(0, Math.min(1, burst.remainingFraction)) * 100);
    const resetMs = Date.parse(burst.resetsAt) - nowMs;
    parts.push(`5h ${pct}% (${formatDurationShort(resetMs)})`);
  }
  if (weekly) {
    const label = weekly.kind === "weekly" ? "wk" : weekly.kind === "monthly" ? "mo" : "day";
    const pct = Math.round(Math.max(0, Math.min(1, weekly.remainingFraction)) * 100);
    const resetMs = Date.parse(weekly.resetsAt) - nowMs;
    parts.push(`${label} ${pct}% (${formatDurationShort(resetMs)})`);
  }
  return parts.join(" / ") || "—";
}

function summarizeProviderQuotaInline(
  provider: LocalProviderTelemetry,
  snapshot: LocalTelemetrySnapshot,
  nowMs: number,
): string {
  if (provider.adapterKind === "ollama") {
    if (!provider.authenticated) return "offline";
    return `${snapshot.ollamaModels.length} installed, ${snapshot.ollamaLoadedModels.length} VRAM`;
  }
  if (provider.windows.length === 0) {
    return provider.authenticated ? "no quota telemetry" : "—";
  }
  const poolIds = [
    ...new Set(provider.windows.map((w) => w.poolId).filter((p): p is string => Boolean(p))),
  ];
  if (poolIds.length > 0) {
    const ordered = [
      ...["gemini", "3p"].filter((p) => poolIds.includes(p)),
      ...poolIds.filter((p) => p !== "gemini" && p !== "3p"),
    ];
    return ordered
      .map((poolId) => {
        const poolWins = provider.windows.filter((w) => w.poolId === poolId);
        return `${poolId}: ${formatWindowPairCompact(poolWins, nowMs)}`;
      })
      .join(" | ");
  }
  return formatWindowPairCompact(provider.windows, nowMs);
}

function isCustomApiRecord(account: AccountRecord): boolean {
  if (account.adapterKind === "ollama") return false;
  return (
    account.billingKind === "api_payg" ||
    account.billingKind === "prepaid_credits" ||
    Boolean(account.apiKeyEnvVar) ||
    Boolean(account.apiKeySecretRef) ||
    Boolean(account.baseUrl)
  );
}

function computeSyncDryRunPreview(
  existingPool: readonly AccountRecord[],
  snapshot: LocalTelemetrySnapshot,
): { wouldAdd: string[]; wouldUpdate: string[]; wouldSkip: string[]; quotaWindows: number } {
  const wouldAdd: string[] = [];
  const wouldUpdate: string[] = [];
  const wouldSkip: string[] = [];
  let quotaWindows = 0;

  for (const telemetry of snapshot.providers) {
    const existing = existingPool.find(
      (a) =>
        a.id === telemetry.accountId ||
        (!isCustomApiRecord(a) &&
          a.provider === telemetry.provider &&
          a.adapterKind === telemetry.adapterKind &&
          (telemetry.configDir
            ? a.configDir === telemetry.configDir
            : telemetry.useHostHome === true && a.useHostHome === true)),
    );
    if (existing) {
      if (isCustomApiRecord(existing)) {
        wouldSkip.push(existing.id);
      } else {
        wouldUpdate.push(existing.id);
        quotaWindows += telemetry.windows.length;
      }
      continue;
    }
    if (telemetry.authenticated && (telemetry.models.length > 0 || telemetry.windows.length > 0)) {
      wouldAdd.push(telemetry.accountId);
      quotaWindows += telemetry.windows.length;
    } else {
      wouldSkip.push(telemetry.accountId);
    }
  }

  return { wouldAdd, wouldUpdate, wouldSkip, quotaWindows };
}

function countRefreshedWindows(
  snapshot: LocalTelemetrySnapshot,
  syncResult: SyncLocalTelemetryResult,
): number {
  const syncedIds = new Set([...syncResult.addedAccountIds, ...syncResult.updatedAccountIds]);
  let count = 0;
  for (const p of snapshot.providers) {
    if (syncedIds.has(p.accountId)) {
      count += p.windows.length;
    }
  }
  return count;
}

// ============================================================================
// 1. `headrace discover` & `headrace sync-local`
// ============================================================================

export async function runDiscoverCommand(params: {
  commandName: "discover" | "sync-local";
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { commandName, flags, store, io, helpers, deps } = params;
  const asJson = flags.json === true;
  const dryRun = flags["dry-run"] === true;
  const applyRequested = flags.apply === true;
  const shouldApply = applyRequested && !dryRun;
  const nowFn = deps?.nowMs ?? (() => Date.now());
  const collectFn = deps?.collectLocalTelemetry ?? collectLocalTelemetry;
  const sleepFn = deps?.sleep ?? defaultAbortableSleep;

  let ollamaBaseUrl: string | undefined;
  if (flags["ollama-url"] !== undefined) {
    if (typeof flags["ollama-url"] !== "string" || !flags["ollama-url"].trim()) {
      io.stderr("Flag '--ollama-url' requires a valid loopback HTTP or HTTPS URL.");
      return 1;
    }
    try {
      ollamaBaseUrl = normalizeValidatedOllamaNativeUrl(flags["ollama-url"]);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--ollama-url'.");
      return 1;
    }
  }

  let watchSec: number | undefined;
  if (flags.watch !== undefined) {
    const watchRes = helpers.parseStrictIntFlag(flags.watch, "watch", 1, 86_400);
    if (!watchRes.ok) {
      io.stderr(watchRes.error);
      return 1;
    }
    watchSec = watchRes.value;
  }

  const runSingleCycle = async (
    tick: number,
  ): Promise<{
    snapshot: LocalTelemetrySnapshot;
    syncResult?: SyncLocalTelemetryResult;
    refreshedWindows: number;
    preview?: ReturnType<typeof computeSyncDryRunPreview>;
  }> => {
    const tickNow = nowFn();
    const existingPool = store.loadPool();
    const snapshot = await collectFn({
      nowMs: tickNow,
      pool: existingPool,
      ...(ollamaBaseUrl ? { ollamaBaseUrl } : {}),
    });

    let syncResult: SyncLocalTelemetryResult | undefined;
    let preview: ReturnType<typeof computeSyncDryRunPreview> | undefined;
    let refreshedWindows = 0;

    if (shouldApply) {
      syncResult = await syncLocalTelemetryToPool(store, snapshot, {
        nowMs: tickNow,
        ...(ollamaBaseUrl ? { ollamaBaseUrl } : {}),
      });
      refreshedWindows = countRefreshedWindows(snapshot, syncResult);
      try {
        const savings = summarizeStoreLedger(store, tickNow);
        const historyPoint = buildTelemetryHistoryPoint({
          accounts: syncResult.accounts,
          telemetry: snapshot,
          savings,
          source: "cli_sync",
          nowMs: tickNow,
          homeDir: store.homeDir,
        });
        await appendTelemetryHistoryPoint(store, historyPoint);
      } catch {
        // Best-effort history recording: never fail discover/sync-local --apply.
      }
    } else {
      preview = computeSyncDryRunPreview(existingPool, snapshot);
      refreshedWindows = preview.quotaWindows;
    }

    const scrubbedSnapshot: LocalTelemetrySnapshot = {
      ...snapshot,
      providers: snapshot.providers.map((p) => ({
        ...p,
        advisories: p.advisories.map((a) => scrubSensitiveTelemetryText(a)),
      })),
      advisories: snapshot.advisories.map((a) => scrubSensitiveTelemetryText(a)),
    };

    const payload = {
      command: commandName,
      ...(watchSec !== undefined ? { tick } : {}),
      applied: shouldApply,
      dryRun,
      snapshot: scrubbedSnapshot,
      ...(syncResult ? { syncResult, refreshedWindows } : {}),
      ...(preview ? { preview } : {}),
    };

    if (asJson) {
      io.stdout(
        watchSec !== undefined ? JSON.stringify(payload) : JSON.stringify(payload, null, 2),
      );
      return { snapshot, syncResult, refreshedWindows, preview };
    }

    const authCount = snapshot.providers.filter((p) => p.authenticated).length;
    const prefix =
      watchSec !== undefined
        ? `[${commandName} tick #${tick} @ ${snapshot.capturedAt.slice(11, 19)}Z] `
        : "";
    io.stdout(
      `${prefix}HEADRACE LOCAL DISCOVERY (${snapshot.providers.length} providers scanned, ${authCount} authenticated)`,
    );
    io.stdout("─".repeat(108));
    io.stdout(
      `${"ACCOUNT".padEnd(24)} ${"PROVIDER".padEnd(13)} ${"STATUS".padEnd(9)} ${"PLAN".padEnd(13)} ${"MODELS".padEnd(8)} QUOTA / STATE`,
    );

    for (const p of snapshot.providers) {
      const statusStr = p.authenticated ? "✓ auth" : p.installed ? "· unauth" : "✗ absent";
      const planStr = (p.planTier ?? p.subscriptionType ?? "—").slice(0, 12);
      const modelCount = String(p.models.length);
      const quotaSummary = summarizeProviderQuotaInline(p, snapshot, tickNow);
      io.stdout(
        `${p.accountId.slice(0, 23).padEnd(24)} ${p.provider.slice(0, 12).padEnd(13)} ${statusStr.padEnd(9)} ${planStr.padEnd(13)} ${modelCount.padEnd(8)} ${quotaSummary}`,
      );
    }

    if (snapshot.activeSessions.length > 0) {
      io.stdout("");
      io.stdout(`Active Local Sessions (${snapshot.activeSessions.length}):`);
      for (const s of snapshot.activeSessions.slice(0, 10)) {
        const pidPart = s.pid ? ` pid=${s.pid}` : "";
        const modelPart = s.model ? ` model=${s.model}` : "";
        io.stdout(
          `  • [${s.provider}] ${s.accountLabel} · ${s.sessionId.slice(0, 24)} (${s.status}${pidPart}${modelPart})`,
        );
      }
    }

    if (snapshot.advisories.length > 0) {
      io.stdout("");
      io.stdout("Advisories:");
      for (const adv of snapshot.advisories) {
        io.stdout(`  ! ${scrubSensitiveTelemetryText(adv)}`);
      }
    }

    io.stdout("");
    if (syncResult) {
      io.stdout(
        `Pool Sync Applied: +${syncResult.addedAccountIds.length} added, ~${syncResult.updatedAccountIds.length} updated, ${syncResult.skippedAccountIds.length} skipped · ${refreshedWindows} quota window(s) refreshed · ${syncResult.totalPoolAccounts} total pool account(s).`,
      );
      if (syncResult.addedAccountIds.length > 0) {
        io.stdout(`  Added:   ${syncResult.addedAccountIds.join(", ")}`);
      }
      if (syncResult.updatedAccountIds.length > 0) {
        io.stdout(`  Updated: ${syncResult.updatedAccountIds.join(", ")}`);
      }
    } else if (preview) {
      const tag = dryRun ? "[dry-run] " : "";
      io.stdout(
        `${tag}Preview (no changes written): would add ${preview.wouldAdd.length}, update ${preview.wouldUpdate.length}, skip ${preview.wouldSkip.length} (${preview.quotaWindows} quota window(s)).${!applyRequested ? " Pass --apply to sync into pool.json." : ""}`,
      );
    }

    return { snapshot, syncResult, refreshedWindows, preview };
  };

  if (watchSec === undefined) {
    try {
      await runSingleCycle(1);
      return 0;
    } catch (err) {
      io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  return helpers.withSigintAbort(async (signal) => {
    let tick = 0;
    while (!signal.aborted) {
      tick += 1;
      try {
        await runSingleCycle(tick);
      } catch (err) {
        io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
      }
      if (signal.aborted) break;
      await sleepFn(watchSec * 1000, signal);
    }
    if (!asJson) {
      io.stdout(`Stopped ${commandName} watch loop after ${tick} cycle(s).`);
    }
    return 0;
  }, io.signal);
}

// ============================================================================
// 2. `headrace usage`
// ============================================================================

function formatDualPoolDisplayName(
  accountLabel: string,
  poolId: string,
  poolLabel?: string,
): string {
  const shortPool = poolId === "gemini" ? "Gemini" : poolId === "3p" ? "3P" : (poolLabel ?? poolId);
  return `${accountLabel} · ${shortPool}`;
}

interface UsageQuotaPoolRow {
  accountId: string;
  label: string;
  provider: ProviderKind;
  adapterKind: string;
  poolId?: string;
  poolLabel?: string;
  authenticated: boolean;
  health?: string;
  cooldownRemainingMs?: number;
  cooldownReason?: string;
  windows: Array<{
    kind: QuotaWindow["kind"];
    remainingFraction: number;
    remainingPercent: number;
    resetsAt: string;
    timeToResetMs: number;
  }>;
  ollamaSummary?: {
    reachable: boolean;
    installedModels: number;
    loadedModels: number;
    modelNames: string[];
  };
}

function formatRunwayHoursShort(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return "";
  if (hours <= 0) return "0m";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function formatUsageRunwayBadge(entry: AccountRunwayForecast | undefined): string {
  if (!entry) return "";
  switch (entry.paceStatus) {
    case "surplus_expiring":
      return " [SURPLUS]";
    case "burning_fast": {
      const eta = formatRunwayHoursShort(entry.projectedHoursToExhaustion);
      return eta ? ` [BURN FAST ~${eta}]` : " [BURN FAST]";
    }
    case "exhausted":
      return " [EXHAUSTED]";
    default:
      return " [ON PACE]";
  }
}

function filterPoolRunwayReportByProvider(
  report: PoolRunwayReport,
  providerFilter: ProviderKind,
): PoolRunwayReport {
  const entries = report.entries.filter((e) => e.provider === providerFilter);
  let surplusExpiringCount = 0;
  let onPaceCount = 0;
  let burningFastCount = 0;
  let exhaustedCount = 0;
  let firstActionable: AccountRunwayForecast | undefined;

  for (const e of entries) {
    if (e.paceStatus === "surplus_expiring") {
      surplusExpiringCount += 1;
      if (!firstActionable) firstActionable = e;
    } else if (e.paceStatus === "burning_fast") {
      burningFastCount += 1;
      if (!firstActionable || firstActionable.paceStatus === "surplus_expiring") {
        firstActionable = e;
      }
    } else if (e.paceStatus === "exhausted") {
      exhaustedCount += 1;
      if (!firstActionable || firstActionable.paceStatus !== "exhausted") {
        firstActionable = e;
      }
    } else {
      onPaceCount += 1;
    }
  }

  const topAction = firstActionable
    ? `${firstActionable.poolLabel && firstActionable.poolLabel !== firstActionable.label ? `${firstActionable.label} (${firstActionable.poolLabel})` : firstActionable.poolId ? `${firstActionable.label} (${firstActionable.poolId})` : firstActionable.label}: ${firstActionable.recommendedAction}`
    : null;

  return {
    capturedAt: report.capturedAt,
    windowHours: report.windowHours,
    entries,
    summary: {
      surplusExpiringCount,
      onPaceCount,
      burningFastCount,
      exhaustedCount,
      topAction,
    },
  };
}

export async function runUsageCommand(params: {
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { flags, store, io, helpers, deps } = params;
  const asJson = flags.json === true;
  const byRepoFlag = flags["by-repo"] === true;
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
  const collectFn = deps?.collectLocalTelemetry ?? collectLocalTelemetry;

  let repoFilter: string | undefined;
  if (flags.repo !== undefined) {
    if (typeof flags.repo !== "string" || !flags.repo.trim()) {
      io.stderr("Flag '--repo' requires a safe repository basename.");
      return 1;
    }
    try {
      repoFilter = parseSafeRepoFilter(flags.repo);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--repo' filter.");
      return 1;
    }
  }

  let providerFilter: ProviderKind | undefined;
  if (flags.provider !== undefined) {
    const provRes = helpers.validateEnumFlag(
      flags.provider,
      helpers.validProviders,
      "provider",
      "openai",
    );
    if (!provRes.ok) {
      io.stderr(provRes.error);
      return 1;
    }
    providerFilter = provRes.value;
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

  let ollamaBaseUrl: string | undefined;
  if (flags["ollama-url"] !== undefined) {
    if (typeof flags["ollama-url"] !== "string" || !flags["ollama-url"].trim()) {
      io.stderr("Flag '--ollama-url' requires a valid loopback HTTP or HTTPS URL.");
      return 1;
    }
    try {
      ollamaBaseUrl = normalizeValidatedOllamaNativeUrl(flags["ollama-url"]);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--ollama-url'.");
      return 1;
    }
  }

  try {
    const { pool, trajectoryTracker } = helpers.loadHydratedPoolContext(store, nowMs);
    const persistedPool = store.loadPool();
    const hydratedById = new Map<string, AccountRecord>();
    if (persistedPool.length > 0) {
      for (const acc of pool) {
        hydratedById.set(acc.id, acc);
      }
    }

    const snapshot = await collectFn({
      nowMs,
      windowHours,
      pool: persistedPool.length > 0 ? pool : [],
      ...(ollamaBaseUrl ? { ollamaBaseUrl } : {}),
    });

    const rawRunway = computePoolRunwayReport({
      accounts: persistedPool.length > 0 ? pool : [],
      telemetry: snapshot,
      trajectories:
        persistedPool.length > 0 ? trajectoryTracker.forecastPool(pool, nowMs) : undefined,
      windowHours,
      nowMs,
    });
    const safeRunway = projectSafePoolRunwayReport(rawRunway);
    const runway = providerFilter
      ? filterPoolRunwayReportByProvider(safeRunway, providerFilter)
      : safeRunway;
    const runwayByKey = new Map<string, AccountRunwayForecast>();
    for (const entry of runway.entries) {
      runwayByKey.set(`${entry.accountId}::${entry.poolId ?? ""}`, entry);
    }

    const filteredProviders = providerFilter
      ? snapshot.providers.filter((p) => p.provider === providerFilter)
      : snapshot.providers;

    const quotaPools: UsageQuotaPoolRow[] = [];
    const seenAccountIds = new Set<string>();

    const mapWindow = (w: QuotaWindow) => {
      const clamped = Math.max(0, Math.min(1, w.remainingFraction));
      const resetMs = Date.parse(w.resetsAt);
      return {
        kind: w.kind,
        remainingFraction: clamped,
        remainingPercent: Math.round(clamped * 100),
        resetsAt: w.resetsAt,
        timeToResetMs: Number.isFinite(resetMs) ? Math.max(0, resetMs - nowMs) : 0,
      };
    };

    const resolveDualPoolCooldown = (
      rawPoolWins: readonly QuotaWindow[],
      accountCooldownRemainingMs: number | undefined,
      accountThrottledReason: string | undefined,
    ): { cooldownRemainingMs?: number; cooldownReason?: string } => {
      const poolZeroBurst = rawPoolWins.find(
        (w) => w.kind === "burst_5h" && w.remainingFraction <= 0.001,
      );
      if (poolZeroBurst) {
        const resetMs = Date.parse(poolZeroBurst.resetsAt);
        if (Number.isFinite(resetMs) && resetMs > nowMs) {
          return {
            cooldownRemainingMs: resetMs - nowMs,
            cooldownReason: "429_rate_limit",
          };
        }
      }
      if (accountCooldownRemainingMs !== undefined && accountThrottledReason !== undefined) {
        return {
          cooldownRemainingMs: accountCooldownRemainingMs,
          cooldownReason: accountThrottledReason,
        };
      }
      return {};
    };

    for (const p of filteredProviders) {
      seenAccountIds.add(p.accountId);
      const hydrated = hydratedById.get(p.accountId);
      const cooldownUntilMs = hydrated?.cooldownUntil ? Date.parse(hydrated.cooldownUntil) : 0;
      const accountCooldownRemainingMs =
        Number.isFinite(cooldownUntilMs) && cooldownUntilMs > nowMs
          ? cooldownUntilMs - nowMs
          : undefined;
      const accountThrottledReason: string | undefined =
        hydrated?.health === "throttled_burst" || hydrated?.health === "throttled_weekly"
          ? hydrated.health
          : undefined;

      if (p.adapterKind === "ollama") {
        quotaPools.push({
          accountId: p.accountId,
          label: p.label,
          provider: p.provider,
          adapterKind: p.adapterKind,
          authenticated: p.authenticated,
          health: hydrated?.health ?? (p.authenticated ? "healthy" : "offline"),
          windows: [],
          ollamaSummary: {
            reachable: p.authenticated,
            installedModels: snapshot.ollamaModels.length,
            loadedModels: snapshot.ollamaLoadedModels.length,
            modelNames: snapshot.ollamaModels.map((m) => m.name),
          },
        });
        continue;
      }

      const poolIds = [
        ...new Set(p.windows.map((w) => w.poolId).filter((id): id is string => Boolean(id))),
      ];

      if (poolIds.length > 0) {
        const ordered = [
          ...["gemini", "3p"].filter((id) => poolIds.includes(id)),
          ...poolIds.filter((id) => id !== "gemini" && id !== "3p"),
        ];
        for (const poolId of ordered) {
          const rawPoolWins = p.windows.filter((w) => w.poolId === poolId);
          const wins = rawPoolWins.map(mapWindow);
          const poolLabel = p.quotaPools?.[poolId]?.label ?? poolId;
          const poolCooldown = resolveDualPoolCooldown(
            rawPoolWins,
            accountCooldownRemainingMs,
            accountThrottledReason,
          );

          quotaPools.push({
            accountId: p.accountId,
            label: formatDualPoolDisplayName(p.label, poolId, poolLabel),
            provider: p.provider,
            adapterKind: p.adapterKind,
            poolId,
            poolLabel,
            authenticated: p.authenticated,
            health: hydrated?.health ?? (p.authenticated ? "healthy" : "auth_expired"),
            ...poolCooldown,
            windows: wins,
          });
        }
      } else {
        let cooldownRemainingMs = accountCooldownRemainingMs;
        let cooldownReason = accountThrottledReason;
        const zeroBurst = p.windows.find(
          (w) => w.kind === "burst_5h" && w.remainingFraction <= 0.001,
        );
        if (zeroBurst && cooldownRemainingMs === undefined) {
          const resetMs = Date.parse(zeroBurst.resetsAt);
          if (Number.isFinite(resetMs) && resetMs > nowMs) {
            cooldownRemainingMs = resetMs - nowMs;
            cooldownReason = "429_rate_limit";
          }
        }
        quotaPools.push({
          accountId: p.accountId,
          label: p.label,
          provider: p.provider,
          adapterKind: p.adapterKind,
          authenticated: p.authenticated,
          health: hydrated?.health ?? (p.authenticated ? "healthy" : "auth_expired"),
          ...(cooldownRemainingMs !== undefined ? { cooldownRemainingMs, cooldownReason } : {}),
          windows: p.windows.map(mapWindow),
        });
      }
    }

    // Include any extra persisted pool accounts matching providerFilter not discovered in live telemetry.
    for (const acc of hydratedById.values()) {
      if (seenAccountIds.has(acc.id)) continue;
      if (providerFilter && acc.provider !== providerFilter) continue;
      const cdMs = acc.cooldownUntil ? Date.parse(acc.cooldownUntil) : 0;
      const accountCooldownRemainingMs =
        Number.isFinite(cdMs) && cdMs > nowMs ? cdMs - nowMs : undefined;
      const accountThrottledReason: string | undefined =
        acc.health === "throttled_burst" || acc.health === "throttled_weekly"
          ? acc.health
          : undefined;
      const accPoolIds = [
        ...new Set(
          acc.quota.windows.map((w) => w.poolId).filter((id): id is string => Boolean(id)),
        ),
      ];
      if (accPoolIds.length > 0) {
        const ordered = [
          ...["gemini", "3p"].filter((id) => accPoolIds.includes(id)),
          ...accPoolIds.filter((id) => id !== "gemini" && id !== "3p"),
        ];
        for (const poolId of ordered) {
          const rawPoolWins = acc.quota.windows.filter((w) => w.poolId === poolId);
          const poolLabel = acc.quotaPools?.[poolId]?.label ?? poolId;
          const poolCooldown = resolveDualPoolCooldown(
            rawPoolWins,
            accountCooldownRemainingMs,
            accountThrottledReason,
          );
          quotaPools.push({
            accountId: acc.id,
            label: formatDualPoolDisplayName(acc.label, poolId, poolLabel),
            provider: acc.provider,
            adapterKind: acc.adapterKind ?? "openai_compat",
            poolId,
            poolLabel,
            authenticated: acc.health !== "auth_expired",
            health: acc.health,
            ...poolCooldown,
            windows: rawPoolWins.map(mapWindow),
          });
        }
      } else {
        let cooldownRemainingMs = accountCooldownRemainingMs;
        let cooldownReason: string | undefined =
          cooldownRemainingMs !== undefined ? acc.health : undefined;
        const zeroBurst = acc.quota.windows.find(
          (w) => w.kind === "burst_5h" && w.remainingFraction <= 0.001,
        );
        if (zeroBurst && cooldownRemainingMs === undefined) {
          const resetMs = Date.parse(zeroBurst.resetsAt);
          if (Number.isFinite(resetMs) && resetMs > nowMs) {
            cooldownRemainingMs = resetMs - nowMs;
            cooldownReason = "429_rate_limit";
          }
        }
        quotaPools.push({
          accountId: acc.id,
          label: acc.label,
          provider: acc.provider,
          adapterKind: acc.adapterKind ?? "openai_compat",
          authenticated: acc.health !== "auth_expired",
          health: acc.health,
          ...(cooldownRemainingMs !== undefined ? { cooldownRemainingMs, cooldownReason } : {}),
          windows: acc.quota.windows.map(mapWindow),
        });
      }
    }

    const usageByModel = providerFilter
      ? snapshot.usageByModel.filter((u) => u.provider === providerFilter)
      : snapshot.usageByModel;

    const byProviderMap = new Map<
      ProviderKind,
      {
        provider: ProviderKind;
        inputTokens: number;
        outputTokens: number;
        thinkingTokens: number;
        cacheReadTokens: number;
        turns: number;
        estimatedCostUsd: number;
      }
    >();

    for (const u of usageByModel) {
      let agg = byProviderMap.get(u.provider);
      if (!agg) {
        agg = {
          provider: u.provider,
          inputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          turns: 0,
          estimatedCostUsd: 0,
        };
        byProviderMap.set(u.provider, agg);
      }
      agg.inputTokens += u.inputTokens;
      agg.outputTokens += u.outputTokens;
      agg.thinkingTokens += u.thinkingTokens ?? 0;
      agg.cacheReadTokens += u.cacheReadTokens ?? 0;
      agg.turns += u.turns;
      agg.estimatedCostUsd =
        Math.round((agg.estimatedCostUsd + u.estimatedCostUsd) * 10_000) / 10_000;
    }

    const usageByProvider = [...byProviderMap.values()].sort(
      (a, b) => b.estimatedCostUsd - a.estimatedCostUsd,
    );
    const totalEstimatedCostUsd =
      Math.round(usageByModel.reduce((s, u) => s + u.estimatedCostUsd, 0) * 10_000) / 10_000;

    const activeSessions = providerFilter
      ? snapshot.activeSessions.filter((s) => s.provider === providerFilter)
      : snapshot.activeSessions;
    const stalledSessions = providerFilter
      ? snapshot.stalledSessions.filter((s) =>
          providerFilter === "anthropic"
            ? s.tool === "claude"
            : providerFilter === "openai"
              ? s.tool === "codex"
              : providerFilter === "antigravity"
                ? s.tool === "antigravity"
                : false,
        )
      : snapshot.stalledSessions;

    const ollamaLoadedModels =
      !providerFilter || providerFilter === "local" ? snapshot.ollamaLoadedModels : [];
    const ollamaModels = !providerFilter || providerFilter === "local" ? snapshot.ollamaModels : [];

    const spilloverLedger = summarizeStoreLedger(store, nowMs);

    const providerScopedRepoRows = providerFilter
      ? filteredProviders.flatMap((p) => p.usageByRepo ?? [])
      : [];
    const repoSourceRows =
      providerFilter && providerScopedRepoRows.length > 0
        ? providerScopedRepoRows
        : (snapshot.usageByRepo ?? []);

    const byRepo = mergeRepoUsageBreakdowns(repoSourceRows, {
      activeSessions,
      stalledSessions,
      ...(providerFilter ? { providerFilter } : {}),
      ...(repoFilter ? { repoFilter } : {}),
      windowHours,
      homeDir: os.homedir(),
    });

    const report = {
      capturedAt: snapshot.capturedAt,
      windowHours,
      ...(providerFilter ? { providerFilter } : {}),
      ...(repoFilter ? { repoFilter } : {}),
      quotaPools,
      runway,
      usageByProvider,
      usageByModel,
      byRepo,
      totalEstimatedCostUsd,
      spilloverLedger,
      activeSessions,
      stalledSessions,
      ollamaModels,
      ollamaLoadedModels,
      advisories: snapshot.advisories.map((a) => scrubSensitiveTelemetryText(a)),
    };

    if (asJson) {
      io.stdout(JSON.stringify(report, null, 2));
      return 0;
    }

    const scopeNote = providerFilter ? `provider=${providerFilter} · ` : "";
    io.stdout(`HEADRACE LIVE USAGE & QUOTA DASHBOARD (${scopeNote}window=${windowHours}h)`);
    io.stdout("═".repeat(104));

    // Section 1: Live Quota Bars
    io.stdout("1. LIVE QUOTA POOLS & RESET COUNTDOWNS");
    io.stdout("─".repeat(104));
    if (quotaPools.length === 0) {
      io.stdout("  No quota pools discovered for this filter.");
    } else {
      for (const row of quotaPools) {
        const nameCol = row.label.slice(0, 32).padEnd(33);
        if (row.ollamaSummary) {
          const status = row.ollamaSummary.reachable ? "ONLINE " : "OFFLINE";
          const topModels = row.ollamaSummary.modelNames.slice(0, 3).join(", ");
          io.stdout(
            `  ${nameCol} ${status} · ${row.ollamaSummary.installedModels} model(s), ${row.ollamaSummary.loadedModels} in VRAM${topModels ? ` [${topModels}]` : ""}`,
          );
          continue;
        }
        const burst = row.windows.find((w) => w.kind === "burst_5h");
        const weekly = row.windows.find(
          (w) => w.kind === "weekly" || w.kind === "monthly" || w.kind === "daily",
        );
        const bars: string[] = [];
        if (burst) {
          bars.push(
            `5h ${renderAsciiBar(burst.remainingFraction, 8)} ${String(burst.remainingPercent).padStart(3)}% (${formatDurationShort(burst.timeToResetMs)})`,
          );
        }
        if (weekly) {
          const wkTag = weekly.kind === "weekly" ? "wk" : weekly.kind === "monthly" ? "mo" : "dy";
          bars.push(
            `${wkTag} ${renderAsciiBar(weekly.remainingFraction, 8)} ${String(weekly.remainingPercent).padStart(3)}% (${formatDurationShort(weekly.timeToResetMs)})`,
          );
        }
        const cdBadge =
          row.cooldownRemainingMs !== undefined
            ? ` [COOLDOWN ${formatDurationShort(row.cooldownRemainingMs)}${row.cooldownReason ? ` · ${row.cooldownReason}` : ""}]`
            : !row.authenticated
              ? " [UNAUTHENTICATED]"
              : "";
        const runwayEntry = runwayByKey.get(`${row.accountId}::${row.poolId ?? ""}`);
        const paceBadge =
          row.windows.length > 0 || (runwayEntry && runwayEntry.paceStatus !== "on_pace")
            ? formatUsageRunwayBadge(runwayEntry)
            : "";
        const metricsStr = bars.length > 0 ? bars.join("  |  ") : (row.health ?? "ready");
        io.stdout(`  ${nameCol} ${metricsStr}${paceBadge}${cdBadge}`);
      }
    }

    const actionableRunway = runway.entries.filter((e) => e.paceStatus !== "on_pace");
    if (actionableRunway.length > 0 || runway.summary.topAction) {
      io.stdout("");
      io.stdout(
        `  Runway Forecast: ${runway.summary.surplusExpiringCount} surplus · ${runway.summary.burningFastCount} burning fast · ${runway.summary.exhaustedCount} exhausted · ${runway.summary.onPaceCount} on pace`,
      );
      for (const entry of actionableRunway.slice(0, 4)) {
        const displayName = entry.poolId ? `${entry.label} (${entry.poolId})` : entry.label;
        io.stdout(
          `    •${formatUsageRunwayBadge(entry)} ${displayName}: ${entry.recommendedAction}`,
        );
      }
    }

    // Section 2: Token & USD Burn + Spillover Ledger
    io.stdout("");
    io.stdout(`2. TOKEN & USD-EQUIVALENT BURN (last ${windowHours}h) & SPILLOVER SAVINGS`);
    io.stdout("─".repeat(104));
    if (usageByModel.length === 0) {
      io.stdout(`  No local model turns recorded in the last ${windowHours}h.`);
    } else {
      io.stdout(
        `  ${"PROVIDER".padEnd(13)} ${"MODEL".padEnd(34)} ${"TURNS".padStart(6)} ${"IN".padStart(8)} ${"OUT".padStart(8)} ${"CACHE/THK".padStart(10)} ${"EST. USD".padStart(10)}`,
      );
      for (const u of usageByModel.slice(0, 15)) {
        const extraTok = (u.cacheReadTokens ?? 0) + (u.thinkingTokens ?? 0);
        io.stdout(
          `  ${u.provider.slice(0, 12).padEnd(13)} ${u.model.slice(0, 33).padEnd(34)} ${String(u.turns).padStart(6)} ${formatCompactTokens(u.inputTokens).padStart(8)} ${formatCompactTokens(u.outputTokens).padStart(8)} ${formatCompactTokens(extraTok).padStart(10)} ${`$${u.estimatedCostUsd.toFixed(4)}`.padStart(10)}`,
        );
      }
      if (usageByProvider.length > 0) {
        const provSummary = usageByProvider
          .map((p) => `${p.provider}=$${p.estimatedCostUsd.toFixed(2)} (${p.turns}t)`)
          .join(" · ");
        io.stdout(
          `  Total (${windowHours}h): $${totalEstimatedCostUsd.toFixed(4)}  |  ${provSummary}`,
        );
      }
    }

    io.stdout(
      `  Headrace Spillover Ledger: ${spilloverLedger.entryCount} routed reqs · ${spilloverLedger.rescuedRequestCount} rescued (${formatCompactTokens(spilloverLedger.rescuedTokens)} tok) · rescued $${spilloverLedger.estimatedRescuedSpilloverUsd.toFixed(4)} · avoided PAYG $${spilloverLedger.estimatedAvoidedPaygUsd.toFixed(4)}`,
    );

    const repoLines = formatRepoUsageSection(byRepo, {
      detailed: byRepoFlag || Boolean(repoFilter),
      windowHours,
    });
    if (repoLines.length > 0) {
      io.stdout("");
      for (const line of repoLines) {
        io.stdout(line);
      }
    }

    // Section 3: Active Live Sessions Radar
    io.stdout("");
    io.stdout("3. ACTIVE LIVE SESSIONS RADAR");
    io.stdout("─".repeat(104));
    if (
      activeSessions.length === 0 &&
      ollamaLoadedModels.length === 0 &&
      stalledSessions.length === 0
    ) {
      io.stdout("  No active local sessions, VRAM models, or stalled sessions detected.");
    } else {
      for (const s of activeSessions.slice(0, 12)) {
        const pidStr = s.pid ? `PID ${s.pid}` : s.source;
        const modelStr = s.model ? ` · ${s.model}` : "";
        const cwdStr = s.cwd ? ` · ${scrubSensitiveTelemetryText(path.basename(s.cwd))}` : "";
        io.stdout(
          `  ● [${s.provider}] ${s.accountLabel} · ${s.sessionId.slice(0, 24)} (${pidStr}${modelStr}${cwdStr})`,
        );
      }
      for (const m of ollamaLoadedModels) {
        io.stdout(
          `  ◆ [ollama VRAM] ${m.name} · VRAM ${formatBytesGiB(m.sizeVramBytes ?? m.sizeBytes)}${m.expiresAt ? ` · expires ${m.expiresAt.slice(11, 19)}Z` : ""}`,
        );
      }
      for (const st of stalledSessions) {
        const handoff = st.recommendedAccountId
          ? ` -> handoff ${st.recommendedAccountId}/${st.recommendedModelId ?? ""}`
          : "";
        io.stdout(
          `  ! [stalled ${st.tool}] ${st.sessionId.slice(0, 24)} · ${st.stopReason}${handoff}`,
        );
      }
    }

    if (snapshot.advisories.length > 0) {
      io.stdout("");
      io.stdout("Advisories:");
      for (const adv of snapshot.advisories) {
        io.stdout(`  ! ${scrubSensitiveTelemetryText(adv)}`);
      }
    }

    return 0;
  } catch (err) {
    io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}

// ============================================================================
// 3. `headrace swarm <run|list|show|cancel>`
// ============================================================================

function formatSwarmEventLine(event: SwarmEvent): string | null {
  switch (event.kind) {
    case "swarm_started":
      return `▶ [swarm ${event.swarmId}] ${event.message}`;
    case "wave_started":
      return `▸ [wave] ${event.message}`;
    case "worker_routed":
      return `  ↳ [route] ${event.workerId ?? "worker"} -> ${event.accountId ?? "unassigned"}/${event.modelId ?? "none"}`;
    case "worker_started":
      return `  ● [start] ${event.workerId ?? "worker"} (${event.role ?? "worker"}) on ${event.accountId ?? "?"}/${event.modelId ?? "?"}`;
    case "worker_failover":
      return `  ↻ [failover] ${event.workerId ?? "worker"}: ${event.message}`;
    case "worker_completed": {
      const dur = typeof event.data?.durationMs === "number" ? ` (${event.data.durationMs}ms)` : "";
      return `  ✓ [done] ${event.workerId ?? "worker"} via ${event.accountId ?? "?"}/${event.modelId ?? "?"}${dur}`;
    }
    case "worker_failed":
      return `  ✗ [fail] ${event.workerId ?? "worker"}: ${event.message}`;
    case "synthesizer_started":
      return `  ◆ [judge] ${event.message}`;
    case "synthesizer_completed":
      return `  ✓ [judge] ${event.message}`;
    case "swarm_completed":
      return `✓ [swarm ${event.swarmId}] ${event.message}`;
    case "swarm_failed":
      return `✗ [swarm ${event.swarmId}] ${event.message}`;
    case "swarm_cancelled":
      return `⊘ [swarm ${event.swarmId}] ${event.message}`;
    case "worker_output":
      return null;
  }
}

function buildModelsFilteredPool(
  accounts: readonly AccountRecord[],
  requestedModels: readonly string[],
): AccountRecord[] {
  const allowSet = new Set(requestedModels);
  const filtered: AccountRecord[] = [];
  for (const acc of accounts) {
    const matched = acc.models.filter((m) => allowSet.has(m));
    if (matched.length > 0) {
      filtered.push({ ...acc, models: matched });
    }
  }
  return filtered.length > 0 ? filtered : [...accounts];
}

function buildPipelineStagesWithModels(
  goal: string,
  requestedModels: readonly string[],
): SwarmPipelineStageInput[] {
  const roles: Array<{
    id: string;
    role: SwarmPipelineStageInput["role"];
    title: string;
    prompt: string;
    crossFamilyReviewOf?: string;
    readOnly: boolean;
  }> = [
    {
      id: "architect",
      role: "architect",
      title: "Architecture & Contract Design",
      prompt: `Design the architecture, contracts, and implementation plan for:\n\n${goal}`,
      readOnly: true,
    },
    {
      id: "implementer",
      role: "implementer",
      title: "Implementation",
      prompt: `Implement the design cleanly with edge-case coverage for:\n\n${goal}`,
      readOnly: false,
    },
    {
      id: "reviewer",
      role: "reviewer",
      title: "Cross-Family Adversarial Review",
      prompt: `Review the implementation for bugs, security issues, and test gaps:\n\n${goal}`,
      crossFamilyReviewOf: "implementer",
      readOnly: true,
    },
    {
      id: "verifier",
      role: "verifier",
      title: "Final Verification",
      prompt: `Verify all requirements and review findings are resolved for:\n\n${goal}`,
      readOnly: true,
    },
  ];
  return roles.map((r, idx) => ({
    ...r,
    preferredModel: requestedModels[idx % requestedModels.length],
  }));
}

function buildFanoutWorkersWithModels(
  goal: string,
  requestedModels: readonly string[],
): SwarmWorkerSpec[] {
  return requestedModels.map((modelId, idx) => ({
    id: `model-${idx + 1}`,
    role: "researcher" as const,
    title: `Independent Analysis (${modelId})`,
    prompt: `Independently analyze and solve the following goal. Be concrete, identify trade-offs, edge cases, and recommendations:\n\n${goal}`,
    taskClass: "architecture_planning" as const,
    weight: "medium" as const,
    preferredModel: modelId,
    readOnly: true,
  }));
}

function printSwarmRecordSummary(record: SwarmRunRecord, io: CliCommandIo): void {
  io.stdout("");
  io.stdout(
    `SWARM ${record.swarmId} [${record.status.toUpperCase()}] · mode=${record.topology} · preset=${record.preset}`,
  );
  io.stdout(`Goal: ${record.goal}`);
  io.stdout("─".repeat(96));
  for (const r of record.results) {
    if (record.topology === "debate") {
      io.stdout(formatDebateWorkerLine(r));
      if (r.error) {
        io.stdout(`      Error: ${scrubSensitiveTelemetryText(r.error)}`);
      }
      continue;
    }
    const target = r.accountId ? `${r.accountId}/${r.modelId ?? "?"}` : (r.modelId ?? "unassigned");
    const fam = r.family ? ` [${r.family}]` : "";
    const dur = r.durationMs !== undefined ? ` ${r.durationMs}ms` : "";
    io.stdout(
      `  • ${r.workerId.padEnd(16)} ${r.role.padEnd(12)} ${r.status.padEnd(10)} ${target}${fam}${dur}`,
    );
    if (r.error) {
      io.stdout(`      Error: ${scrubSensitiveTelemetryText(r.error)}`);
    }
  }
  if (record.synthesis) {
    const s = record.synthesis;
    io.stdout(
      `  ◆ ${s.workerId.padEnd(16)} ${s.role.padEnd(12)} ${s.status.padEnd(10)} ${s.accountId ?? "?"}/${s.modelId ?? "?"}`,
    );
  }
  if (record.topology === "debate") {
    for (const line of formatDebateSwarmFooter(record)) {
      io.stdout(line);
    }
  }
  if (record.summary) {
    io.stdout("");
    io.stdout("Summary:");
    io.stdout(record.summary.slice(0, 1200));
  }
  if (record.error) {
    io.stdout(`Error: ${scrubSensitiveTelemetryText(record.error)}`);
  }
}

export async function runSwarmCommand(params: {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = params;
  const sub = positionals[1] ?? "";
  const asJson = flags.json === true;
  const fetchFn = deps?.fetch ?? fetch;
  const nowFn = deps?.nowMs ?? (() => Date.now());

  if (sub === "list") {
    let limit = 50;
    if (flags.limit !== undefined) {
      const limRes = helpers.parseStrictIntFlag(flags.limit, "limit", 1, 200);
      if (!limRes.ok) {
        io.stderr(limRes.error);
        return 1;
      }
      limit = limRes.value;
    }

    if (typeof flags.gateway === "string") {
      const gw = resolveGatewayConnection(flags.gateway, flags, helpers);
      if (!gw.ok) {
        io.stderr(gw.error);
        return 1;
      }
      try {
        const res = await fetchFn(`${gw.baseUrl}/api/swarms`, {
          method: "GET",
          headers: {
            accept: "application/json",
            ...(gw.bearerToken ? { authorization: `Bearer ${gw.bearerToken}` } : {}),
          },
          redirect: "error",
          signal: io.signal,
        });
        const text = await readBoundedText(res, MAX_GATEWAY_JSON_BYTES);
        if (!res.ok) {
          io.stderr(
            `Gateway swarm list failed (HTTP ${res.status}): ${gw.scrub(text.slice(0, 300))}`,
          );
          return 1;
        }
        type GatewaySwarmListItem = Partial<SwarmRunRecord> & {
          swarmId: string;
          topology: SwarmTopology;
          status: SwarmRunRecord["status"];
          goal: string;
          workerCount?: number;
          completedWorkers?: number;
        };
        const parsed = JSON.parse(text) as
          | { swarms?: GatewaySwarmListItem[] }
          | GatewaySwarmListItem[];
        const runs = Array.isArray(parsed) ? parsed : (parsed.swarms ?? []);
        if (asJson) {
          io.stdout(JSON.stringify({ viaGateway: gw.baseUrl, swarms: runs }, null, 2));
          return 0;
        }
        if (runs.length === 0) {
          io.stdout("No swarm runs found on gateway.");
          return 0;
        }
        for (const r of runs.slice(0, limit)) {
          const done =
            typeof r.completedWorkers === "number"
              ? r.completedWorkers
              : (r.results?.filter((w) => w.status === "completed").length ?? 0);
          const total =
            typeof r.workerCount === "number" ? r.workerCount : (r.results?.length ?? 0);
          io.stdout(
            `• ${r.swarmId.padEnd(28)} [${r.topology}/${r.status}] (${done}/${total}) — ${r.goal}`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(gw.scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    const runs = store.listSwarmRuns(limit);
    if (asJson) {
      io.stdout(JSON.stringify({ swarms: runs }, null, 2));
      return 0;
    }
    if (runs.length === 0) {
      io.stdout("No persisted swarm runs found. Launch one with 'headrace swarm run \"<goal>\"'.");
      return 0;
    }
    io.stdout(`HEADRACE SWARM RUNS (${runs.length})`);
    io.stdout("─".repeat(96));
    for (const r of runs) {
      const done = r.results.filter((w) => w.status === "completed").length;
      io.stdout(
        `  • ${r.swarmId.padEnd(28)} [${r.topology.padEnd(8)} / ${r.status.padEnd(9)}] (${done}/${r.results.length}) — ${r.goal.slice(0, 48)}`,
      );
    }
    return 0;
  }

  if (sub === "show") {
    const rawId = positionals[2] ?? "";
    if (!rawId) {
      io.stderr("Usage: headrace swarm show <id> [--gateway <url>] [--home <dir>] [--json]");
      return 1;
    }
    let swarmId: string;
    try {
      swarmId = assertSafeSwarmId(rawId);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }

    if (typeof flags.gateway === "string") {
      const gw = resolveGatewayConnection(flags.gateway, flags, helpers);
      if (!gw.ok) {
        io.stderr(gw.error);
        return 1;
      }
      try {
        const res = await fetchFn(`${gw.baseUrl}/api/swarms/${encodeURIComponent(swarmId)}`, {
          method: "GET",
          headers: {
            accept: "application/json",
            ...(gw.bearerToken ? { authorization: `Bearer ${gw.bearerToken}` } : {}),
          },
          redirect: "error",
          signal: io.signal,
        });
        const text = await readBoundedText(res, MAX_GATEWAY_JSON_BYTES);
        if (!res.ok) {
          io.stderr(
            `Gateway swarm show failed (HTTP ${res.status}): ${gw.scrub(text.slice(0, 300))}`,
          );
          return 1;
        }
        const run = JSON.parse(text) as SwarmRunRecord;
        if (asJson) {
          io.stdout(JSON.stringify(run, null, 2));
        } else {
          printSwarmRecordSummary(run, io);
        }
        return 0;
      } catch (err) {
        io.stderr(gw.scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    const run = store.loadSwarmRun(swarmId);
    if (!run) {
      io.stderr(`Swarm run '${swarmId}' not found.`);
      return 1;
    }
    if (asJson) {
      io.stdout(JSON.stringify(run, null, 2));
    } else {
      printSwarmRecordSummary(run, io);
    }
    return 0;
  }

  if (sub === "cancel") {
    const rawId = positionals[2] ?? "";
    if (!rawId) {
      io.stderr("Usage: headrace swarm cancel <id> [--gateway <url>] [--home <dir>] [--json]");
      return 1;
    }
    let swarmId: string;
    try {
      swarmId = assertSafeSwarmId(rawId);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }

    if (typeof flags.gateway === "string") {
      const gw = resolveGatewayConnection(flags.gateway, flags, helpers);
      if (!gw.ok) {
        io.stderr(gw.error);
        return 1;
      }
      try {
        const res = await fetchFn(
          `${gw.baseUrl}/api/swarms/${encodeURIComponent(swarmId)}/cancel`,
          {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/json",
              ...(gw.bearerToken ? { authorization: `Bearer ${gw.bearerToken}` } : {}),
              ...(gw.adminToken ? { "x-headrace-admin-token": gw.adminToken } : {}),
            },
            body: "{}",
            redirect: "error",
            signal: io.signal,
          },
        );
        const text = await readBoundedText(res, 256 * 1024);
        if (!res.ok) {
          io.stderr(
            `Gateway swarm cancel failed (HTTP ${res.status}): ${gw.scrub(text.slice(0, 300))}`,
          );
          return 1;
        }
        let body: Record<string, unknown> = { swarmId, cancelled: true };
        try {
          const parsed = JSON.parse(text) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        } catch {
          // Keep default summary object.
        }
        if (asJson) {
          io.stdout(JSON.stringify({ viaGateway: gw.baseUrl, ...body }, null, 2));
        } else {
          io.stdout(`Cancelled swarm '${swarmId}' via gateway ${gw.baseUrl}.`);
        }
        return 0;
      } catch (err) {
        io.stderr(gw.scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    const existing = store.loadSwarmRun(swarmId);
    if (!existing) {
      io.stderr(
        `Swarm run '${swarmId}' not found locally. If it is running in a gateway, pass '--gateway <url>'.`,
      );
      return 1;
    }
    if (existing.status === "cancelled") {
      if (asJson) {
        io.stdout(JSON.stringify({ swarmId, status: "cancelled", alreadyTerminal: true }, null, 2));
      } else {
        io.stdout(`Swarm '${swarmId}' is already cancelled.`);
      }
      return 0;
    }
    if (existing.status === "completed" || existing.status === "failed") {
      io.stderr(`Swarm '${swarmId}' already finished with status '${existing.status}'.`);
      return 1;
    }

    const nowIso = new Date(nowFn()).toISOString();
    const updated: SwarmRunRecord = {
      ...existing,
      status: "cancelled",
      updatedAt: nowIso,
      completedAt: nowIso,
      error: "Cancelled via CLI.",
      results: existing.results.map((r) =>
        r.status === "pending" || r.status === "running"
          ? {
              ...r,
              status: "cancelled",
              completedAt: nowIso,
              error: r.error ?? "Cancelled via CLI.",
            }
          : r,
      ),
      events: [
        ...existing.events,
        {
          timestamp: nowIso,
          swarmId,
          kind: "swarm_cancelled",
          message: "Cancelled via CLI.",
        },
      ],
    };
    store.saveSwarmRun(updated);
    if (asJson) {
      io.stdout(JSON.stringify({ swarmId, status: "cancelled", record: updated }, null, 2));
    } else {
      io.stdout(`Marked local swarm '${swarmId}' as cancelled.`);
    }
    return 0;
  }

  if (sub === "run") {
    const goal = positionals.slice(2).join(" ").trim();
    if (!goal) {
      io.stderr(
        'Usage: headrace swarm run "<goal>" [--mode dag|fanout|pipeline|debate] [--rounds <1..4>] [--pack <id>] [--preset <p>] [--parallel <1..8>] [--models <csv>] [--cross-family] [--dry-run] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]',
      );
      return 1;
    }

    const modeRes = helpers.validateEnumFlag(flags.mode, VALID_SWARM_MODES, "mode", "dag");
    if (!modeRes.ok) {
      io.stderr(modeRes.error);
      return 1;
    }
    const mode = modeRes.value;

    const roundsRes = parseDebateRoundsFlag(flags.rounds, mode);
    if (!roundsRes.ok) {
      io.stderr(roundsRes.error);
      return 1;
    }
    const debateRounds = roundsRes.rounds;

    let packId: WorkflowPackId | undefined;
    if (flags.pack !== undefined) {
      if (typeof flags.pack !== "string" || !Object.hasOwn(WORKFLOW_PACKS, flags.pack)) {
        io.stderr(
          `Unknown workflow pack '${String(flags.pack)}'. Run 'headrace workflows' to list packs.`,
        );
        return 1;
      }
      packId = flags.pack as WorkflowPackId;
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

    const trustRes = helpers.validateEnumFlag(
      flags.trust,
      helpers.validTrustTiers,
      "trust",
      "private",
    );
    if (!trustRes.ok) {
      io.stderr(trustRes.error);
      return 1;
    }
    const trustTier = trustRes.value;
    const requireZeroDataRetention = flags["zero-retention"] === true;

    let maxParallel: number | undefined;
    if (flags.parallel !== undefined) {
      const parRes = helpers.parseStrictIntFlag(flags.parallel, "parallel", 1, 8);
      if (!parRes.ok) {
        io.stderr(parRes.error);
        return 1;
      }
      maxParallel = parRes.value;
    }

    let requestedModels: string[] = [];
    if (flags.models !== undefined) {
      const raw = typeof flags.models === "string" ? flags.models : "";
      requestedModels = Array.from(
        new Set(
          raw
            .split(",")
            .map((m) => m.trim())
            .filter(Boolean),
        ),
      );
      if (requestedModels.length === 0) {
        io.stderr("Flag '--models' requires at least one model ID.");
        return 1;
      }
      for (const m of requestedModels) {
        try {
          assertSafeModelId(m);
        } catch (err) {
          io.stderr(err instanceof Error ? err.message : `Invalid model ID '${m}'.`);
          return 1;
        }
      }
    }

    const crossFamily = flags["cross-family"] !== false;
    const dryRun = flags["dry-run"] === true;
    const cwd = typeof flags.cwd === "string" ? flags.cwd : undefined;
    let workspaceId: string | undefined;
    if (typeof flags.workspace === "string" || typeof flags.cwd === "string") {
      try {
        workspaceId = helpers.resolveCliWorkspace(flags);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    // Gateway delegation mode (`--gateway <url>`)
    if (typeof flags.gateway === "string") {
      const gw = resolveGatewayConnection(flags.gateway, flags, helpers);
      if (!gw.ok) {
        io.stderr(gw.error);
        return 1;
      }

      return helpers.withSigintAbort(async (signal) => {
        try {
          const res = await fetchFn(`${gw.baseUrl}/api/swarms`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              ...(gw.bearerToken ? { authorization: `Bearer ${gw.bearerToken}` } : {}),
              ...(gw.adminToken ? { "x-headrace-admin-token": gw.adminToken } : {}),
            },
            body: JSON.stringify({
              goal,
              topology: mode,
              mode,
              ...(packId ? { packId } : {}),
              preset,
              trustTier,
              requireZeroDataRetention,
              ...(maxParallel !== undefined ? { maxParallel } : {}),
              ...((mode === "fanout" || mode === "debate") &&
              requestedModels.length === 0 &&
              maxParallel !== undefined
                ? { fanoutCount: maxParallel }
                : {}),
              ...(debateRounds !== undefined ? { rounds: debateRounds } : {}),
              ...(requestedModels.length > 0 ? { models: requestedModels } : {}),
              crossFamily,
              dryRun,
              // Never transmit raw host filesystem paths (`cwd`) over HTTP; send derived workspaceId only.
              ...(workspaceId ? { workspaceId } : {}),
            }),
            redirect: "error",
            signal,
          });
          const rawText = await readBoundedText(res, MAX_GATEWAY_JSON_BYTES);
          if (!res.ok) {
            io.stderr(
              `Gateway swarm launch failed (HTTP ${res.status}): ${gw.scrub(rawText.slice(0, 400))}`,
            );
            return 1;
          }

          const body = JSON.parse(rawText) as Record<string, unknown>;
          const maybeRecord =
            body.record && typeof body.record === "object"
              ? (body.record as SwarmRunRecord)
              : typeof body.swarmId === "string" && Array.isArray(body.results)
                ? (body as unknown as SwarmRunRecord)
                : undefined;

          // Sync completion or dry-run response
          if (
            dryRun ||
            (maybeRecord &&
              (maybeRecord.status === "completed" ||
                maybeRecord.status === "failed" ||
                maybeRecord.status === "cancelled"))
          ) {
            if (asJson) {
              io.stdout(JSON.stringify({ viaGateway: gw.baseUrl, ...body }, null, 2));
            } else if (maybeRecord) {
              for (const ev of maybeRecord.events ?? []) {
                const line = formatSwarmEventLine(ev);
                if (line) io.stdout(line);
              }
              printSwarmRecordSummary(maybeRecord, io);
            } else {
              io.stdout(JSON.stringify(body, null, 2));
            }
            return maybeRecord && maybeRecord.status !== "completed" ? 1 : 0;
          }

          const swarmId =
            typeof body.swarmId === "string"
              ? body.swarmId
              : typeof maybeRecord?.swarmId === "string"
                ? maybeRecord.swarmId
                : "";
          if (!swarmId) {
            if (asJson) {
              io.stdout(JSON.stringify({ viaGateway: gw.baseUrl, ...body }, null, 2));
            } else {
              io.stdout("Swarm accepted by gateway.");
            }
            return 0;
          }

          // Stream live SSE events from `/api/swarms/:id/events`
          let terminalStatus: SwarmRunRecord["status"] | undefined;
          let eventsRes: Response | null = null;
          try {
            eventsRes = await fetchFn(
              `${gw.baseUrl}/api/swarms/${encodeURIComponent(swarmId)}/events`,
              {
                method: "GET",
                headers: {
                  accept: "text/event-stream",
                  ...(gw.bearerToken ? { authorization: `Bearer ${gw.bearerToken}` } : {}),
                },
                redirect: "error",
                signal,
              },
            );
          } catch (err) {
            if (!signal.aborted) throw err;
          }

          if (eventsRes?.ok && eventsRes.body) {
            const reader = eventsRes.body.getReader();
            const decoder = new TextDecoder();
            let buf = "";
            let totalBytes = 0;
            const handleSseLine = (rawLine: string) => {
              const line = rawLine.trim();
              if (!line.startsWith("data:")) return;
              const payload = line.slice(5).trim();
              if (!payload || payload === "[DONE]") return;
              try {
                const ev = JSON.parse(payload) as SwarmEvent;
                if (ev.kind === "swarm_completed") terminalStatus = "completed";
                else if (ev.kind === "swarm_failed") terminalStatus = "failed";
                else if (ev.kind === "swarm_cancelled") terminalStatus = "cancelled";
                if (!asJson) {
                  const formatted = formatSwarmEventLine(ev);
                  if (formatted) io.stdout(formatted);
                }
              } catch {
                // Ignore malformed SSE comment/heartbeat frames.
              }
            };
            try {
              while (true) {
                if (signal.aborted) {
                  await reader.cancel().catch(() => {});
                  break;
                }
                const { value, done } = await reader.read();
                if (done) break;
                if (value) {
                  totalBytes += value.byteLength;
                  if (totalBytes > MAX_GATEWAY_SSE_BYTES) {
                    await reader.cancel().catch(() => {});
                    break;
                  }
                  buf += decoder.decode(value, { stream: true });
                  const lines = buf.split("\n");
                  buf = lines.pop() ?? "";
                  for (const line of lines) handleSseLine(line);
                }
                if (terminalStatus) {
                  await reader.cancel().catch(() => {});
                  break;
                }
              }
              buf += decoder.decode();
              if (buf.trim()) handleSseLine(buf);
            } catch (err) {
              if (!signal.aborted) throw err;
              await reader.cancel().catch(() => {});
            } finally {
              reader.releaseLock();
            }
          }

          if (signal.aborted) {
            await fetchFn(`${gw.baseUrl}/api/swarms/${encodeURIComponent(swarmId)}/cancel`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(gw.bearerToken ? { authorization: `Bearer ${gw.bearerToken}` } : {}),
                ...(gw.adminToken ? { "x-headrace-admin-token": gw.adminToken } : {}),
              },
              body: "{}",
              redirect: "error",
            }).catch(() => {});
            io.stderr(`Swarm '${swarmId}' cancelled.`);
            return 1;
          }

          // Fetch final persisted record from gateway
          let finalRecord: SwarmRunRecord | undefined = maybeRecord;
          const finalRes = await fetchFn(
            `${gw.baseUrl}/api/swarms/${encodeURIComponent(swarmId)}`,
            {
              method: "GET",
              headers: {
                accept: "application/json",
                ...(gw.bearerToken ? { authorization: `Bearer ${gw.bearerToken}` } : {}),
              },
              redirect: "error",
            },
          ).catch(() => null);
          if (finalRes?.ok) {
            try {
              const txt = await readBoundedText(finalRes, MAX_GATEWAY_JSON_BYTES);
              finalRecord = JSON.parse(txt) as SwarmRunRecord;
            } catch {
              // Fall back to initial response record.
            }
          }

          if (asJson) {
            io.stdout(
              JSON.stringify(
                { viaGateway: gw.baseUrl, swarmId, record: finalRecord ?? body },
                null,
                2,
              ),
            );
          } else if (finalRecord) {
            printSwarmRecordSummary(finalRecord, io);
          }
          const finalStatus = finalRecord?.status ?? terminalStatus ?? "completed";
          return finalStatus === "completed" ? 0 : 1;
        } catch (err) {
          if (signal.aborted) {
            io.stderr("Swarm cancelled by caller.");
            return 1;
          }
          io.stderr(gw.scrub(err instanceof Error ? err.message : String(err)));
          return 1;
        }
      }, io.signal);
    }

    // Local direct execution via `executeSwarm()`
    const startNow = nowFn();
    const { pool, authBroker, trajectoryTracker } = helpers.loadHydratedPoolContext(
      store,
      startNow,
    );
    const effectiveAccounts =
      mode === "dag" && requestedModels.length > 0
        ? buildModelsFilteredPool(pool, requestedModels)
        : pool;

    const specInput: SwarmSpecInput = {
      goal,
      topology: mode,
      preset,
      trustTier,
      requireZeroDataRetention,
      ...(maxParallel !== undefined ? { maxConcurrency: maxParallel } : {}),
      ...(debateRounds !== undefined ? { debateRounds } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(cwd ? { workspacePath: cwd } : {}),
      ...(mode === "fanout" && requestedModels.length > 0
        ? { workers: buildFanoutWorkersWithModels(goal, requestedModels) }
        : mode === "debate" && requestedModels.length > 0
          ? { workers: buildDebateWorkersWithModels(goal, requestedModels) }
          : {}),
    };

    const adapters =
      deps?.adapters ?? new AdapterRegistry(undefined, { headraceHome: homeOverride });
    const execSwarmFn = deps?.executeSwarm ?? executeSwarm;

    try {
      const result = await helpers.withSigintAbort(
        (signal) =>
          execSwarmFn(specInput, {
            accounts: effectiveAccounts,
            adapters,
            store,
            authBroker,
            trajectoryTracker,
            cwd,
            workspaceId,
            dryRun,
            ...(maxParallel !== undefined ? { maxParallel } : {}),
            ...(debateRounds !== undefined ? { debateRounds } : {}),
            ...((mode === "fanout" || mode === "debate") &&
            requestedModels.length === 0 &&
            maxParallel !== undefined
              ? { fanoutCount: maxParallel }
              : {}),
            ...(mode === "pipeline" && requestedModels.length > 0
              ? { stages: buildPipelineStagesWithModels(goal, requestedModels) }
              : {}),
            ...(packId ? { packId } : {}),
            crossFamily,
            nowMs: deps?.nowMs,
            signal,
            onEvent: (event) => {
              if (asJson) return;
              const line = formatSwarmEventLine(event);
              if (line) io.stdout(line);
            },
          }),
        io.signal,
      );

      if (!dryRun) {
        if (effectiveAccounts !== pool) {
          for (const eff of effectiveAccounts) {
            const orig = pool.find((a) => a.id === eff.id);
            if (orig) {
              orig.quota = eff.quota;
              orig.health = eff.health;
              orig.cooldownUntil = eff.cooldownUntil;
              orig.lastHealthMessage = eff.lastHealthMessage;
            }
          }
        }
        try {
          await authBroker.saveToStore(store, pool, trajectoryTracker, nowFn());
        } catch {
          // Best-effort auth-state persistence after swarm run.
        }
      }

      if (asJson) {
        io.stdout(JSON.stringify(result, null, 2));
      } else if (result.dryRun && result.dryRunPlan) {
        io.stdout("");
        io.stdout(
          `SWARM DRY-RUN PLAN (${result.dryRunPlan.topology}, preset=${result.dryRunPlan.preset}, families=[${result.dryRunPlan.modelFamilies.join(", ") || "none"}])`,
        );
        io.stdout("─".repeat(96));
        for (const w of result.dryRunPlan.workers) {
          const target = w.accountId ? `${w.accountId}/${w.modelId ?? "?"}` : "UNASSIGNED";
          const poolTag = w.poolId ? ` pool=${w.poolId}` : "";
          io.stdout(
            `  • ${w.workerId.padEnd(16)} ${w.role.padEnd(12)} ${target.padEnd(32)} ${w.family ?? "—"}${poolTag}`,
          );
        }
        if (result.dryRunPlan.synthesizer) {
          const s = result.dryRunPlan.synthesizer;
          io.stdout(
            `  ◆ ${s.workerId.padEnd(16)} ${s.role.padEnd(12)} ${s.accountId ?? "?"}/${s.modelId ?? "?"}`,
          );
        }
        io.stdout(
          `  Estimated cost: $${result.dryRunPlan.totalEstimatedCostUsd.toFixed(4)} · Avoided PAYG: $${result.dryRunPlan.totalEstimatedAvoidedPaygUsd.toFixed(4)}`,
        );
      } else {
        printSwarmRecordSummary(result.record, io);
      }

      return result.record.status === "completed" ? 0 : 1;
    } catch (err) {
      io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  io.stderr(
    "Usage: headrace swarm <run|list|show|cancel> [args]. Run 'headrace help' for details.",
  );
  return 1;
}

// ============================================================================
// 4. `headrace infra`
// ============================================================================

function statusBadge(status: "ok" | "warn" | "error" | "missing"): string {
  switch (status) {
    case "ok":
      return "[ OK ]";
    case "warn":
      return "[WARN]";
    case "error":
      return "[FAIL]";
    case "missing":
      return "[MISS]";
  }
}

export async function runInfraCommand(params: {
  flags: Record<string, string | boolean>;
  io: CliCommandIo;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { flags, io, deps } = params;
  const asJson = flags.json === true;
  const collectInfraFn = deps?.collectHostInfraHealth ?? collectHostInfraHealth;
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();

  try {
    const snapshot = await collectInfraFn({ nowMs });
    if (asJson) {
      const scrubbedSnapshot: HostInfraHealthSnapshot = {
        ...snapshot,
        checks: snapshot.checks.map((c) => ({
          ...c,
          summary: scrubSensitiveTelemetryText(c.summary),
        })),
      };
      io.stdout(JSON.stringify(scrubbedSnapshot, null, 2));
      return 0;
    }

    io.stdout(
      `HEADRACE HOST INFRASTRUCTURE MATRIX — OVERALL: ${snapshot.overallStatus.toUpperCase()}`,
    );
    io.stdout("═".repeat(96));

    const groups: Array<{ title: string; categories: string[] }> = [
      { title: "AI Provider CLIs", categories: ["cli"] },
      { title: "Workspace & Account Tooling", categories: ["account_switch", "worktrees", "sync"] },
      { title: "Headrace LaunchAgent Daemon", categories: ["daemon"] },
      { title: "Host RAM / Disk / Swap Headroom", categories: ["resources"] },
    ];

    const printed = new Set<string>();
    for (const grp of groups) {
      const checks = snapshot.checks.filter((c) => grp.categories.includes(c.category));
      if (checks.length === 0) continue;
      io.stdout(`${grp.title}:`);
      for (const c of checks) {
        printed.add(c.name);
        io.stdout(
          `  ${statusBadge(c.status)} ${c.name.padEnd(28)} ${scrubSensitiveTelemetryText(c.summary)}`,
        );
      }
      io.stdout("");
    }

    const extra = snapshot.checks.filter((c) => !printed.has(c.name));
    if (extra.length > 0) {
      io.stdout("Other Checks:");
      for (const c of extra) {
        io.stdout(
          `  ${statusBadge(c.status)} ${c.name.padEnd(28)} ${scrubSensitiveTelemetryText(c.summary)}`,
        );
      }
    }

    if (snapshot.hostHeadroom) {
      const h = snapshot.hostHeadroom;
      const diskPart =
        h.diskAvailableGb !== undefined && h.diskTotalGb !== undefined
          ? ` · Disk ${h.diskAvailableGb.toFixed(1)}/${h.diskTotalGb.toFixed(1)} GB free`
          : "";
      const swapPart =
        h.swapUsedMb !== undefined && h.swapTotalMb !== undefined
          ? ` · Swap ${h.swapUsedMb}/${h.swapTotalMb} MB`
          : "";
      io.stdout(
        `Host: ${h.platform}/${h.arch} · ${h.cpuCount} CPUs (1m load ${h.loadAvg1m}) · RAM ${h.freeMemoryMb}/${h.totalMemoryMb} MB free${diskPart}${swapPart}`,
      );
    }

    return 0;
  } catch (err) {
    io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}

// ============================================================================
// 5. `headrace daemon <install|uninstall|status|start|stop|restart|logs>`
// ============================================================================

export async function runDaemonCommand(params: {
  positionals: string[];
  flags: Record<string, string | boolean>;
  homeOverride?: string;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { positionals, flags, homeOverride, io, helpers, deps } = params;
  const sub = positionals[1] ?? "status";
  const asJson = flags.json === true;
  const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"] : undefined;

  let port = DEFAULT_DAEMON_PORT;
  const explicitPort = flags.port !== undefined;
  if (explicitPort) {
    const portRes = helpers.parseStrictIntFlag(flags.port, "port", 1, 65535);
    if (!portRes.ok) {
      io.stderr(portRes.error);
      return 1;
    }
    port = portRes.value;
  }

  const explicitHost = flags.host !== undefined;
  const host = typeof flags.host === "string" ? flags.host : DEFAULT_DAEMON_HOST;

  let probeIntervalSec = DEFAULT_DAEMON_PROBE_INTERVAL_SEC;
  if (flags["probe-interval"] !== undefined) {
    const piRes = helpers.parseStrictIntFlag(flags["probe-interval"], "probe-interval", 0, 86_400);
    if (!piRes.ok) {
      io.stderr(piRes.error);
      return 1;
    }
    probeIntervalSec = piRes.value;
  }

  let autoSyncIntervalSec = DEFAULT_DAEMON_AUTOSYNC_INTERVAL_SEC;
  if (flags["autosync-interval"] !== undefined) {
    const asRes = helpers.parseStrictIntFlag(
      flags["autosync-interval"],
      "autosync-interval",
      0,
      86_400,
    );
    if (!asRes.ok) {
      io.stderr(asRes.error);
      return 1;
    }
    autoSyncIntervalSec = asRes.value;
  }

  const requireAuth = flags["require-auth"] === true;
  const notifyMacOs = flags["notify-macos"] === true;
  const daemonOpts = {
    headraceHome: homeOverride,
    plistDir,
    port,
    host,
    requireAuth,
    probeIntervalSec,
    autoSyncIntervalMs: autoSyncIntervalSec * 1000,
    notifyMacOs,
    explicitPort,
    explicitHost,
  };

  try {
    if (sub === "install") {
      const res = await installDaemon(daemonOpts, deps?.daemon);
      if (asJson) {
        io.stdout(JSON.stringify(res, null, 2));
      } else {
        io.stdout(`Installed LaunchAgent ${res.label} -> ${res.plistPath}`);
        io.stdout(
          `  Endpoint:       http://${res.host}:${res.port} (probeInterval=${res.probeIntervalSec}s, autoSync=${res.autoSyncIntervalMs > 0 ? `${Math.round(res.autoSyncIntervalMs / 1000)}s` : "disabled"})`,
        );
        io.stdout(`  Logs:           ${res.logPath}`);
        io.stdout(
          `  plutil lint:    ${res.validatedWithPlutil ? "PASS" : "skipped"} · launchctl loaded: ${String(res.loaded)}`,
        );
        if (res.notifyMacOs) {
          io.stdout("  macOS Alerts:   enabled (HEADRACE_NOTIFY_MACOS=1)");
        }
        if (res.requireAuth && res.authTokenPath && res.adminTokenPath) {
          io.stdout(
            `  Auth Token:     ${res.authTokenPath} (0600, created=${String(res.authTokenCreated)})`,
          );
          io.stdout(
            `  Admin Token:    ${res.adminTokenPath} (0600, created=${String(res.adminTokenCreated)})`,
          );
        }
        if (res.note) {
          io.stdout(`  Note:           ${res.note}`);
        }
      }
      return 0;
    }

    if (sub === "uninstall") {
      const res = await uninstallDaemon(daemonOpts, deps?.daemon);
      if (asJson) {
        io.stdout(JSON.stringify(res, null, 2));
      } else {
        io.stdout(res.message);
      }
      return res.ok ? 0 : 1;
    }

    if (sub === "status") {
      const st = await getDaemonStatus(daemonOpts, deps?.daemon);
      if (asJson) {
        io.stdout(JSON.stringify(st, null, 2));
      } else {
        io.stdout(`HEADRACE LAUNCHAGENT STATUS (${st.label})`);
        io.stdout("─".repeat(88));
        io.stdout(
          `  Plist:    ${st.plistInstalled ? "✓ installed" : "· not installed"} (${st.plistPath})`,
        );
        io.stdout(
          `  Service:  ${st.running ? `✓ running${st.pid ? ` (PID ${st.pid})` : ""}` : st.loaded ? "· loaded (not running)" : "· not loaded"}${st.lastExitCode !== undefined ? ` · lastExit=${st.lastExitCode}` : ""}`,
        );
        io.stdout(
          `  Health:   ${st.healthReachable ? `✓ reachable (${st.healthUrl}, ${st.healthLatencyMs ?? 0}ms${st.gatewayVersion ? `, v${st.gatewayVersion}` : ""})` : `· unreachable (${st.healthUrl}${st.healthError ? `: ${st.healthError}` : ""})`}`,
        );
        io.stdout(`  Cockpit:  ${st.cockpitUrl}`);
        if (st.autoSync) {
          if (!st.autoSync.enabled) {
            io.stdout("  AutoSync: disabled");
          } else if (st.autoSync.lastError) {
            io.stdout(
              `  AutoSync: ! error (${scrubSensitiveTelemetryText(st.autoSync.lastError)})`,
            );
          } else {
            const sec = Math.max(1, Math.round(st.autoSync.intervalMs / 1000));
            io.stdout(
              `  AutoSync: ✓ enabled (every ${sec}s · ${st.autoSync.runsTotal} runs · last ok ${st.autoSync.lastSuccessAt ?? "pending"})`,
            );
          }
        }
        io.stdout(`  Auth:     ${st.requireAuth ? "enabled (token files)" : "open loopback"}`);
        if (st.authTokenPath) {
          io.stdout(`  Token:    ${st.authTokenPath} (Bearer / Cockpit unlock)`);
        }
        if (st.adminTokenPath) {
          io.stdout(`  Admin:    ${st.adminTokenPath} (X-Headrace-Admin-Token)`);
        }
        io.stdout(`  Logs:     ${st.logPath}`);
      }
      return 0;
    }

    if (sub === "start") {
      const res = await startDaemon(daemonOpts, deps?.daemon);
      if (asJson) {
        io.stdout(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        io.stdout(res.message);
      } else {
        io.stderr(res.message);
      }
      return res.ok ? 0 : 1;
    }

    if (sub === "stop") {
      const res = await stopDaemon(daemonOpts, deps?.daemon);
      if (asJson) {
        io.stdout(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        io.stdout(res.message);
      } else {
        io.stderr(res.message);
      }
      return res.ok ? 0 : 1;
    }

    if (sub === "restart") {
      const res = await restartDaemon(daemonOpts, deps?.daemon);
      if (asJson) {
        io.stdout(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        io.stdout(res.message);
      } else {
        io.stderr(res.message);
      }
      return res.ok ? 0 : 1;
    }

    if (sub === "logs") {
      let lines = 50;
      if (flags.lines !== undefined) {
        const linesRes = helpers.parseStrictIntFlag(flags.lines, "lines", 1, 5_000);
        if (!linesRes.ok) {
          io.stderr(linesRes.error);
          return 1;
        }
        lines = linesRes.value;
      }
      const res = readDaemonLogs(homeOverride, lines);
      if (asJson) {
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      if (!res.exists) {
        io.stdout(`No daemon log file found at ${res.logPath}.`);
        return 0;
      }
      if (res.lines.length === 0) {
        io.stdout(`Daemon log file at ${res.logPath} is empty.`);
        return 0;
      }
      for (const line of res.lines) {
        io.stdout(line);
      }
      return 0;
    }

    io.stderr(
      `Unknown daemon subcommand '${sub}'. Use install, uninstall, status, start, stop, restart, or logs.`,
    );
    return 1;
  } catch (err) {
    io.stderr(
      scrubSensitiveTelemetryText(
        redactPotentialSecrets(err instanceof Error ? err.message : String(err)),
      ),
    );
    return 1;
  }
}

// ============================================================================
// 6. Doctor Extras (agy, live Ollama, global `headrace` binary, LaunchAgent)
// ============================================================================

export function findExecutableOnPath(binaryName: string): { found: boolean; path?: string } {
  const pathEnv = process.env.PATH ?? "";
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = path.join(dir, binaryName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (st.isFile()) {
        return { found: true, path: candidate };
      }
    } catch {
      // Keep scanning PATH segments.
    }
  }
  return { found: false };
}

export interface DoctorExtras {
  caps: HostCapabilities;
  ollama: {
    reachable: boolean;
    baseUrl: string;
    installedModels: number;
    loadedModels: number;
    error?: string;
  };
  globalBinary: {
    found: boolean;
    path?: string;
  };
  launchAgent: DaemonStatusResult;
}

export async function collectDoctorExtras(params: {
  homeOverride?: string;
  plistDir?: string;
  ollamaUrl?: string;
  deps?: CliRuntimeDeps;
}): Promise<DoctorExtras> {
  const { homeOverride, plistDir, ollamaUrl, deps } = params;
  const probeCapsFn = deps?.probeHostCapabilities ?? probeHostCapabilities;
  const discoverOllamaFn = deps?.discoverOllama ?? ((url?: string) => discoverOllama(url));
  const findBinFn = deps?.findGlobalBinary ?? findExecutableOnPath;

  const [caps, ollamaRes, launchAgent] = await Promise.all([
    probeCapsFn(),
    discoverOllamaFn(ollamaUrl).catch(
      (err): OllamaDiscoveryResult => ({
        reachable: false,
        baseUrl: ollamaUrl ?? "http://127.0.0.1:11434",
        apiBaseUrl: ollamaUrl ?? "http://127.0.0.1:11434/v1",
        models: [],
        loadedModels: [],
        error: scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)),
      }),
    ),
    getDaemonStatus({ headraceHome: homeOverride, plistDir }, deps?.daemon),
  ]);

  const globalBinary = findBinFn("headrace");

  return {
    caps,
    ollama: {
      reachable: ollamaRes.reachable,
      baseUrl: ollamaRes.baseUrl,
      installedModels: ollamaRes.models.length,
      loadedModels: ollamaRes.loadedModels.length,
      ...(ollamaRes.error ? { error: ollamaRes.error } : {}),
    },
    globalBinary,
    launchAgent,
  };
}

// ============================================================================
// 7. `headrace open [--gateway <url>] [--print-only] [--home <dir>]`
// ============================================================================

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isCockpitLoopbackUrl(parsedUrl: URL): boolean {
  const host = parsedUrl.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

export async function runOpenCommand(params: {
  flags: Record<string, string | boolean>;
  homeOverride?: string;
  io: CliCommandIo;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { flags, homeOverride, io, deps } = params;
  const asJson = flags.json === true;
  const printOnly = flags["print-only"] === true;
  const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"] : undefined;
  const headraceHome = path.resolve(resolveHeadraceHome(homeOverride));
  const plist = readDaemonPlistConfig(plistDir);

  let rawUrl: string;
  let source: "explicit" | "plist" | "default";
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid loopback HTTP or HTTPS URL.");
      return 1;
    }
    rawUrl = flags.gateway.trim();
    source = "explicit";
  } else if (plist.exists) {
    const rawHost = (plist.host ?? DEFAULT_DAEMON_HOST).trim();
    const safeHost =
      rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]"
        ? "127.0.0.1"
        : rawHost.includes(":") && !rawHost.startsWith("[")
          ? `[${rawHost}]`
          : rawHost;
    const port = plist.port ?? DEFAULT_DAEMON_PORT;
    rawUrl = `http://${safeHost}:${port}/`;
    source = "plist";
  } else {
    rawUrl = `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}/`;
    source = "default";
  }

  let parsedUrl: URL;
  try {
    parsedUrl = validateUpstreamBaseUrl(rawUrl);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Invalid Cockpit URL.");
    return 1;
  }

  const cleanPath = parsedUrl.pathname.replace(/\/+$/, "");
  const cockpitUrl = `${parsedUrl.origin}${cleanPath}/`;
  const isLoopback = isCockpitLoopbackUrl(parsedUrl);

  const defaultAuthPath = path.join(headraceHome, "vault", "gateway-auth.token");
  const legacyAuthPath = path.join(headraceHome, "vault", "gateway.token");

  let authTokenPath: string | undefined;
  if (isLoopback) {
    if (plist.authTokenFile && isRegularNonSymlinkFile(plist.authTokenFile)) {
      authTokenPath = plist.authTokenFile;
    } else if (isRegularNonSymlinkFile(defaultAuthPath)) {
      authTokenPath = defaultAuthPath;
    } else if (isRegularNonSymlinkFile(legacyAuthPath)) {
      authTokenPath = legacyAuthPath;
    }
  }
  const authRequired = Boolean(plist.authTokenFile) || Boolean(authTokenPath) || !isLoopback;

  const platform = deps?.platform ?? process.platform;
  let opened = false;
  let note: string | undefined;

  if (!printOnly) {
    const openCmd =
      deps?.openCommand ??
      (platform === "darwin" ? "open" : platform === "linux" ? "xdg-open" : null);
    if (openCmd) {
      if (deps?.spawnOpen) {
        deps.spawnOpen(openCmd, [cockpitUrl]);
        opened = true;
      } else {
        try {
          const child = spawn(openCmd, [cockpitUrl], {
            shell: false,
            detached: true,
            stdio: "ignore",
          });
          // Keep a no-op error listener so late post-spawn errors never become unhandled exceptions.
          child.on("error", () => {});
          await new Promise<void>((resolve, reject) => {
            const onSpawn = () => {
              child.off("error", onError);
              resolve();
            };
            const onError = (err: Error) => {
              child.off("spawn", onSpawn);
              reject(err);
            };
            child.once("spawn", onSpawn);
            child.once("error", onError);
          });
          child.unref();
          opened = true;
        } catch (err) {
          note = `Could not launch '${openCmd}': ${scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err))}`;
        }
      }
    } else {
      note = `Automatic browser launch is not supported on platform '${platform}'; open the URL manually.`;
    }
  }

  if (asJson) {
    io.stdout(
      JSON.stringify(
        {
          url: cockpitUrl,
          source,
          opened,
          printOnly,
          authRequired,
          ...(authTokenPath ? { authTokenPath } : {}),
          ...(note ? { note } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  io.stdout(`Headrace Cockpit: ${cockpitUrl}`);
  if (authRequired) {
    io.stdout(
      authTokenPath
        ? `  Auth: token required (unlock Cockpit with token from ${authTokenPath})`
        : "  Auth: token required (configure your gateway auth token to unlock Cockpit)",
    );
  } else {
    io.stdout("  Auth: open loopback (no token required)");
  }
  if (opened) {
    io.stdout("  Browser: launched");
  } else if (printOnly) {
    io.stdout("  Browser: skipped (--print-only)");
  } else if (note) {
    io.stdout(`  Note: ${note}`);
  }
  return 0;
}
