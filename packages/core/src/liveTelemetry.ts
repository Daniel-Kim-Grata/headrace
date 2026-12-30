import { execFile as nodeExecFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AuthBroker, mergeQuotaSnapshot } from "./authBroker.js";
import { lookupModelSpec } from "./benchmarks.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { assertSafeAccountId, assertSafeConfigDir, normalizePlanGroup } from "./poolOps.js";
import {
  extractSafeRepoName,
  extractSafeRepoNameFromClaudeProjectDir,
  mergeRepoUsageBreakdowns,
  sanitizeSafeRepoName,
} from "./repoAttribution.js";
import { scanStalledSessionsAsync } from "./sessionRadar.js";
import type { HeadraceStore } from "./store.js";
import { QuotaTrajectoryTracker } from "./trajectory.js";
import type {
  AccountQuotaPoolConfig,
  AccountRecord,
  ActiveSessionRecord,
  ActiveSessionStatus,
  HostHeadroomSnapshot,
  HostInfraCheck,
  HostInfraHealthSnapshot,
  LocalProviderTelemetry,
  LocalTelemetrySnapshot,
  LocalUsageBreakdown,
  OllamaLoadedModelInfo,
  OllamaModelInfo,
  ProviderKind,
  QuotaSnapshot,
  QuotaWindow,
  QuotaWindowKind,
  RepoUsageBreakdown,
} from "./types.js";
import { withVaultLock } from "./vaultLock.js";

const nodeExecFileAsync = promisify(nodeExecFile);

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_WINDOW_HOURS = 24;
const ACTIVE_SESSION_RECENCY_MS = 10 * MINUTE_MS;
const AGY_TIMEOUT_MS = 15_000;
const CLAUDE_AUTH_TIMEOUT_MS = 12_000;
const CLI_VERSION_TIMEOUT_MS = 3_500;
const OLLAMA_TIMEOUT_MS = 1_500;

const MAX_CODEX_TAIL_BYTES = 256 * 1024; // 256 KiB bounded tail for 500MB+ rollouts
const MAX_CODEX_HEAD_BYTES = 16 * 1024;
const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const MAX_METADATA_JSON_BYTES = 16 * 1024;
const MAX_MODELS_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_SESSION_JSON_BYTES = 64 * 1024;
const MAX_GEMINI_CHAT_BYTES = 512 * 1024;
const MAX_OLLAMA_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB streaming cap matching OllamaAdapter

const MAX_BRAIN_FILES = 150;
const MAX_CLAUDE_FILES = 80;
const MAX_CLAUDE_DIRS = 300;
const MAX_CODEX_FILES = 60;
const MAX_GEMINI_DIRS = 50;
const MAX_GEMINI_FILES = 80;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const OPAQUE_ID_REGEX = /\b(?:org|acct|account|user)_[A-Za-z0-9_-]{6,}\b/gi;
const UUID_REGEX = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const SAFE_MODEL_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,120}$/;

const ANTIGRAVITY_DEFAULT_QUOTA_POOLS: Record<string, AccountQuotaPoolConfig> = {
  gemini: {
    label: "Gemini Models",
    modelPatterns: ["gemini-*"],
  },
  "3p": {
    label: "Claude and GPT models",
    modelPatterns: ["claude-*", "gpt-*"],
  },
};

export type ExecFileFn = (
  command: string,
  args: readonly string[],
  options?: { timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  body?: ReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export type FetchFn = (
  url: string,
  init?: {
    signal?: AbortSignal;
    headers?: Record<string, string>;
    redirect?: "error" | "follow" | "manual";
  },
) => Promise<FetchLikeResponse>;

export interface ClaudeProfileCandidate {
  id: string;
  label: string;
  dir: string;
  useHostHome?: boolean;
}

export interface CollectLocalTelemetryOptions {
  execFile?: ExecFileFn;
  fetch?: FetchFn;
  homeDir?: string;
  nowMs?: number;
  /** Time window in hours for recent local usage log scanning (default 24). */
  windowHours?: number;
  /** Ollama base URL (default "http://127.0.0.1:11434"; must be loopback HTTP or HTTPS). */
  ollamaBaseUrl?: string;
  /** Optional explicit Claude Code profile directories to probe. */
  claudeConfigDirs?: ClaudeProfileCandidate[];
  /** Optional PID liveness checker for deterministic testing (default uses process.kill(pid, 0)). */
  isPidAlive?: (pid: number) => boolean;
  /** Optional live pool used for stalled-session handoff recommendations. */
  pool?: AccountRecord[];
}

export interface SyncLocalTelemetryOptions {
  nowMs?: number;
  authBroker?: AuthBroker;
  trajectoryTracker?: QuotaTrajectoryTracker;
  /** Whether to auto-add newly discovered authenticated local accounts (default true). */
  discoverNewAccounts?: boolean;
  /** Whether to include unauthenticated/offline providers when creating new accounts (default false). */
  includeUnauthenticated?: boolean;
  /** Base URL recorded on newly discovered Ollama accounts (default "http://127.0.0.1:11434"). */
  ollamaBaseUrl?: string;
}

export interface SyncLocalTelemetryResult {
  syncedAt: string;
  addedAccountIds: string[];
  updatedAccountIds: string[];
  authenticatedAccountIds: string[];
  skippedAccountIds: string[];
  totalPoolAccounts: number;
  accounts: AccountRecord[];
}

export interface CollectHostInfraOptions {
  execFile?: ExecFileFn;
  nowMs?: number;
  /** Optional host platform override for deterministic tests (default `os.platform()`). */
  platform?: NodeJS.Platform;
  /** Optional override for host RAM/CPU/disk/swap headroom collection. */
  getHostHeadroom?: () => Promise<HostHeadroomSnapshot>;
}

const defaultExecFile: ExecFileFn = async (command, args, options) => {
  const res = await nodeExecFileAsync(command, [...args], {
    timeout: options?.timeout ?? 5_000,
    env: options?.env,
    maxBuffer: options?.maxBuffer ?? 2 * 1024 * 1024,
    encoding: "utf8",
  });
  return {
    stdout: typeof res.stdout === "string" ? res.stdout : String(res.stdout ?? ""),
    stderr: typeof res.stderr === "string" ? res.stderr : String(res.stderr ?? ""),
  };
};

async function readBoundedResponseText(
  res: Pick<FetchLikeResponse, "body" | "text">,
  maxBytes: number,
): Promise<string> {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new Error(`Response exceeded ${maxBytes} byte limit.`);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(
      chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
    ).toString("utf8");
  }
  if (typeof res.text === "function") {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response exceeded ${maxBytes} byte limit.`);
    }
    return text;
  }
  throw new Error("Response stream unavailable.");
}

const defaultFetch: FetchFn = async (url, init) => {
  const res = await globalThis.fetch(url, { ...init, redirect: "error" });
  return {
    ok: res.ok,
    status: res.status,
    body: res.body,
    json: async () => JSON.parse(await readBoundedResponseText(res, MAX_OLLAMA_RESPONSE_BYTES)),
    text: () => readBoundedResponseText(res, MAX_OLLAMA_RESPONSE_BYTES),
  };
};

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Scrubs emails, opaque org/account IDs, UUIDs, and potential tokens/keys from
 * free-form telemetry strings so raw credentials and PII are never emitted.
 */
export function scrubSensitiveTelemetryText(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  return redactPotentialSecrets(raw)
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
}

type ExecErrorLike = NodeJS.ErrnoException & {
  stdout?: string;
  stderr?: string;
  killed?: boolean;
  signal?: NodeJS.Signals | string | null;
};

function formatProbeErrorAdvisory(err: ExecErrorLike | undefined, maxBaseLen?: number): string {
  const scrubbed = scrubSensitiveTelemetryText(err?.message ?? "unknown error") || "unknown error";
  const base = maxBaseLen !== undefined ? scrubbed.slice(0, maxBaseLen).trim() : scrubbed;
  const timedOut = err?.killed === true || err?.signal === "SIGTERM";
  if (timedOut && !base.toLowerCase().includes("timed out")) {
    return `${base} (timed out)`;
  }
  return base;
}

function computeSubscriptionPlanGroup(provider: ProviderKind, rawGroupId: string): string {
  const digest = createHash("sha256")
    .update(`headrace-plan-group-v1:${rawGroupId}`)
    .digest("hex")
    .slice(0, 12);
  return `${provider}:sub-${digest}`;
}

function sanitizeShortLabel(raw: unknown, maxLen = 64): string | undefined {
  if (typeof raw !== "string") return undefined;
  const scrubbed = scrubSensitiveTelemetryText(raw);
  if (!scrubbed || /\[redacted/i.test(scrubbed)) return undefined;
  const cleaned = scrubbed.slice(0, maxLen).trim();
  return cleaned || undefined;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Distinguish Unix seconds (e.g. 1798628400) from epoch milliseconds (> 1e12).
    return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d{9,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n < 1_000_000_000_000 ? n * 1000 : n;
      }
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

function parseTimestampIso(raw: unknown): string | undefined {
  const ms = parseTimestampMs(raw);
  return ms !== undefined ? new Date(ms).toISOString() : undefined;
}

function isFilePotentiallyRecent(mtimeMs: number, nowMs: number, windowMs: number): boolean {
  // Accept if within window relative to injected nowMs OR real wall-clock (handles mocked clock unit tests).
  const ageVsNow = nowMs - mtimeMs;
  const ageVsWall = Date.now() - mtimeMs;
  return ageVsNow <= windowMs || ageVsWall <= windowMs;
}

function isTimestampWithinWindow(
  tsMs: number | undefined,
  nowMs: number,
  windowMs: number,
): boolean {
  if (tsMs === undefined) return true;
  return tsMs >= nowMs - windowMs && tsMs <= nowMs + 5 * MINUTE_MS;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redacts absolute local home-directory paths (replacing them with `~`) and scrubs
 * emails/IDs/UUIDs/secrets from free-form text safe for HTTP/MCP/JSON emission.
 */
export function redactLocalPathsInTelemetryText(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || !raw) return "";
  let text = raw;
  const resolvedHome = path.resolve(homeDir);
  if (resolvedHome && resolvedHome !== "/" && resolvedHome.length > 1) {
    text = text.replace(new RegExp(escapeRegex(resolvedHome), "g"), "~");
  }
  if (homeDir && homeDir !== resolvedHome && homeDir !== "/" && homeDir.length > 1) {
    text = text.replace(new RegExp(escapeRegex(homeDir), "g"), "~");
  }
  text = text
    .replace(/(?:\/Users|\/home)\/[^/\s"'`<>|;:,)]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`<>|;:,)]+/g, "~");
  return scrubSensitiveTelemetryText(text);
}

/**
 * Sanitizes a `HostInfraHealthSnapshot` before emitting over HTTP or MCP by scrubbing
 * check summaries and string detail values and replacing absolute home-directory paths with `~`.
 */
export function projectSafeInfraHealth(
  snapshot: HostInfraHealthSnapshot,
  homeDir = os.homedir(),
): HostInfraHealthSnapshot {
  const scrubDetails = (
    details: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined => {
    if (!details) return undefined;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(details)) {
      if (typeof v === "string") {
        out[k] = redactLocalPathsInTelemetryText(v, homeDir);
      } else {
        out[k] = v;
      }
    }
    return out;
  };
  return {
    capturedAt: snapshot.capturedAt,
    overallStatus: snapshot.overallStatus,
    checks: snapshot.checks.map((c) => ({
      ...c,
      summary: redactLocalPathsInTelemetryText(c.summary, homeDir),
      ...(c.details ? { details: scrubDetails(c.details) } : {}),
    })),
    ...(snapshot.hostHeadroom ? { hostHeadroom: { ...snapshot.hostHeadroom } } : {}),
  };
}

function isPathWithinRoot(targetReal: string, rootReal: string | null): boolean {
  if (!rootReal) return false;
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx] as T;
      results[idx] = await fn(item, idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function isNonSymlinkDirAsync(dirPath: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

async function safeRealpathAsync(targetPath: string): Promise<string | null> {
  try {
    return await fsp.realpath(targetPath);
  } catch {
    return null;
  }
}

async function statRegularFileNoFollowAsync(filePath: string): Promise<fs.Stats | null> {
  try {
    const st = await fsp.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return st;
  } catch {
    return null;
  }
}

async function openRegularFileNoFollowAsync(
  filePath: string,
): Promise<{ handle: fsp.FileHandle; size: number; mtimeMs: number } | null> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close();
      return null;
    }
    return { handle, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    await handle.close().catch(() => {});
    return null;
  }
}

async function readBoundedTailUtf8Async(
  filePath: string,
  maxBytes: number,
): Promise<{ text: string; size: number; mtimeMs: number } | null> {
  const opened = await openRegularFileNoFollowAsync(filePath);
  if (!opened) return null;
  try {
    if (opened.size === 0) return { text: "", size: 0, mtimeMs: opened.mtimeMs };
    const bytesToRead = Math.min(opened.size, maxBytes);
    const offset = opened.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const { bytesRead } = await opened.handle.read(buf, 0, bytesToRead, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return { text, size: opened.size, mtimeMs: opened.mtimeMs };
  } catch {
    return null;
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

async function readBoundedHeadUtf8Async(
  filePath: string,
  maxBytes: number,
): Promise<string | null> {
  const opened = await openRegularFileNoFollowAsync(filePath);
  if (!opened) return null;
  try {
    if (opened.size === 0) return "";
    const bytesToRead = Math.min(opened.size, maxBytes);
    const buf = Buffer.alloc(bytesToRead);
    const { bytesRead } = await opened.handle.read(buf, 0, bytesToRead, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

async function readBoundedJsonFileAsync<T = unknown>(
  filePath: string,
  maxBytes: number,
): Promise<{ data: T; mtimeMs: number } | null> {
  const opened = await openRegularFileNoFollowAsync(filePath);
  if (!opened) return null;
  try {
    if (opened.size === 0 || opened.size > maxBytes) return null;
    const buf = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < opened.size) {
      const { bytesRead } = await opened.handle.read(buf, offset, opened.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const parsed = JSON.parse(buf.subarray(0, offset).toString("utf8")) as T;
    return { data: parsed, mtimeMs: opened.mtimeMs };
  } catch {
    return null;
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

function isValidModelName(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("<") || trimmed === "synthetic" || trimmed === "unknown") {
    return false;
  }
  return SAFE_MODEL_SLUG_REGEX.test(trimmed);
}

function estimateModelCostUsd(
  modelId: string,
  tokens: {
    inputTokens: number;
    outputTokens: number;
    thinkingTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  },
): number {
  const spec = lookupModelSpec(modelId);
  const blended = spec.paygBlendedCostPer1M;
  if (!Number.isFinite(blended) || blended <= 0) return 0;
  // Approximate split: output/thinking weighted ~2.5x, uncached input ~0.75x,
  // cache creation ~1.0x, cache reads discounted to ~0.1x.
  const effectiveTokens =
    tokens.inputTokens * 0.75 +
    (tokens.outputTokens + (tokens.thinkingTokens ?? 0)) * 2.5 +
    (tokens.cacheCreationTokens ?? 0) * 1.0 +
    (tokens.cacheReadTokens ?? 0) * 0.1;
  return round4((effectiveTokens / 1_000_000) * blended);
}

interface UsageAccumulator {
  provider: ProviderKind;
  accountLabel: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCostUsd: number;
  turns: number;
}

function addUsageBucket(
  map: Map<string, UsageAccumulator>,
  provider: ProviderKind,
  accountLabel: string,
  model: string,
  delta: {
    inputTokens: number;
    outputTokens: number;
    thinkingTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    turns: number;
    authoritativeCostUsd?: number;
  },
): void {
  const key = `${provider}::${accountLabel}::${model}`;
  let acc = map.get(key);
  if (!acc) {
    acc = {
      provider,
      accountLabel,
      model,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      estimatedCostUsd: 0,
      turns: 0,
    };
    map.set(key, acc);
  }
  acc.inputTokens += nonNegInt(delta.inputTokens);
  acc.outputTokens += nonNegInt(delta.outputTokens);
  acc.thinkingTokens += nonNegInt(delta.thinkingTokens);
  acc.cacheReadTokens += nonNegInt(delta.cacheReadTokens);
  acc.cacheCreationTokens += nonNegInt(delta.cacheCreationTokens);
  acc.turns += nonNegInt(delta.turns);
  const deltaCost =
    typeof delta.authoritativeCostUsd === "number" &&
    Number.isFinite(delta.authoritativeCostUsd) &&
    delta.authoritativeCostUsd >= 0
      ? delta.authoritativeCostUsd
      : estimateModelCostUsd(model, delta);
  acc.estimatedCostUsd += deltaCost;
}

function finalizeUsageBuckets(
  map: Map<string, UsageAccumulator>,
  windowHours: number,
): LocalUsageBreakdown[] {
  return [...map.values()]
    .filter(
      (u) =>
        u.turns > 0 ||
        u.inputTokens > 0 ||
        u.outputTokens > 0 ||
        u.cacheReadTokens > 0 ||
        u.estimatedCostUsd > 0,
    )
    .map((u) => ({
      provider: u.provider,
      accountLabel: u.accountLabel,
      model: u.model,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      ...(u.thinkingTokens > 0 ? { thinkingTokens: u.thinkingTokens } : {}),
      ...(u.cacheReadTokens > 0 ? { cacheReadTokens: u.cacheReadTokens } : {}),
      ...(u.cacheCreationTokens > 0 ? { cacheCreationTokens: u.cacheCreationTokens } : {}),
      estimatedCostUsd: round4(u.estimatedCostUsd),
      turns: u.turns,
      windowHours,
    }))
    .sort(
      (a, b) =>
        b.estimatedCostUsd - a.estimatedCostUsd ||
        b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
        a.model.localeCompare(b.model),
    );
}

interface RepoUsageAccumulator {
  repo: string;
  provider: ProviderKind;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCostUsd: number;
  turns: number;
  sessionKeys: Set<string>;
  modelWeights: Map<string, number>;
}

function firstNonEmptyString(values: readonly unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function extractCwdFromObject(obj: Record<string, unknown>): string | undefined {
  const direct = firstNonEmptyString([
    obj.cwd,
    obj.workspacePath,
    obj.workspace_path,
    obj.workspaceRoot,
    obj.workspace_root,
    obj.workspace_uri,
    obj.workspaceUri,
    obj.projectRoot,
    obj.project_root,
  ]);
  if (direct) return direct;

  if (obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)) {
    const meta = obj.metadata as Record<string, unknown>;
    const fromMeta = firstNonEmptyString([
      meta.cwd,
      meta.workspacePath,
      meta.workspace_path,
      meta.workspaceRoot,
      meta.workspace_root,
      meta.workspace_uri,
      meta.workspaceUri,
      meta.projectRoot,
      meta.project_root,
    ]);
    if (fromMeta) return fromMeta;
  }

  if (obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)) {
    const payload = obj.payload as Record<string, unknown>;
    const fromPayload = firstNonEmptyString([
      payload.cwd,
      payload.workspacePath,
      payload.workspace_path,
      payload.workspaceRoot,
      payload.workspace_root,
      payload.workspace_uri,
      payload.workspaceUri,
      payload.projectRoot,
      payload.project_root,
    ]);
    if (fromPayload) return fromPayload;
  }

  return undefined;
}

function extractCwdFromJsonlLines(text: string): string | undefined {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (
      !line.includes("cwd") &&
      !line.includes("workspace") &&
      !line.includes("projectRoot") &&
      !line.includes("project_root")
    ) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const found = extractCwdFromObject(parsed as Record<string, unknown>);
      if (found) return found;
    } catch {
      // Ignore partial boundary line.
    }
  }
  return undefined;
}

function addRepoUsageBucket(
  map: Map<string, RepoUsageAccumulator>,
  provider: ProviderKind,
  repo: string,
  sessionKey: string,
  model: string,
  delta: {
    inputTokens: number;
    outputTokens: number;
    thinkingTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    turns: number;
    authoritativeCostUsd?: number;
  },
): void {
  const safeRepo = sanitizeSafeRepoName(repo);
  let acc = map.get(safeRepo);
  if (!acc) {
    acc = {
      repo: safeRepo,
      provider,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      estimatedCostUsd: 0,
      turns: 0,
      sessionKeys: new Set<string>(),
      modelWeights: new Map<string, number>(),
    };
    map.set(safeRepo, acc);
  }
  const inTok = nonNegInt(delta.inputTokens);
  const outTok = nonNegInt(delta.outputTokens);
  const thkTok = nonNegInt(delta.thinkingTokens);
  const cacheReadTok = nonNegInt(delta.cacheReadTokens);
  const cacheCreateTok = nonNegInt(delta.cacheCreationTokens);
  const turns = nonNegInt(delta.turns);
  const deltaCost =
    typeof delta.authoritativeCostUsd === "number" &&
    Number.isFinite(delta.authoritativeCostUsd) &&
    delta.authoritativeCostUsd >= 0
      ? delta.authoritativeCostUsd
      : estimateModelCostUsd(model, delta);

  acc.inputTokens += inTok;
  acc.outputTokens += outTok;
  acc.thinkingTokens += thkTok;
  acc.cacheReadTokens += cacheReadTok;
  acc.cacheCreationTokens += cacheCreateTok;
  acc.turns += turns;
  acc.estimatedCostUsd += deltaCost;
  if (sessionKey) {
    acc.sessionKeys.add(sessionKey);
  }
  if (isValidModelName(model)) {
    const weight =
      deltaCost > 0 ? deltaCost : (inTok + outTok + thkTok) / 1_000_000 + turns * 0.001;
    acc.modelWeights.set(model, (acc.modelWeights.get(model) ?? 0) + Math.max(weight, 0.0001));
  }
}

function finalizeRepoUsageBuckets(
  map: Map<string, RepoUsageAccumulator>,
  windowHours: number,
): RepoUsageBreakdown[] {
  const out: RepoUsageBreakdown[] = [];
  for (const acc of map.values()) {
    const totalTokens =
      acc.inputTokens +
      acc.outputTokens +
      acc.thinkingTokens +
      acc.cacheReadTokens +
      acc.cacheCreationTokens;
    if (acc.turns <= 0 && totalTokens <= 0 && acc.estimatedCostUsd <= 0) continue;
    const roundedCost = round4(acc.estimatedCostUsd);
    const topModels = [...acc.modelWeights.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([m]) => m);
    out.push({
      repo: acc.repo,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      ...(acc.thinkingTokens > 0 ? { thinkingTokens: acc.thinkingTokens } : {}),
      ...(acc.cacheReadTokens > 0 ? { cacheReadTokens: acc.cacheReadTokens } : {}),
      ...(acc.cacheCreationTokens > 0 ? { cacheCreationTokens: acc.cacheCreationTokens } : {}),
      totalTokens,
      estimatedCostUsd: roundedCost,
      turns: acc.turns,
      sessions: acc.sessionKeys.size,
      activeSessions: 0,
      stalledSessions: 0,
      providers: [acc.provider],
      topModels,
      byProvider: [
        {
          provider: acc.provider,
          turns: acc.turns,
          totalTokens,
          estimatedCostUsd: roundedCost,
          ...(topModels.length > 0 ? { topModels } : {}),
        },
      ],
      windowHours,
    });
  }
  return out.sort(
    (a, b) =>
      b.estimatedCostUsd - a.estimatedCostUsd ||
      b.totalTokens - a.totalTokens ||
      b.turns - a.turns ||
      a.repo.localeCompare(b.repo),
  );
}

function validateOllamaBaseUrl(
  rawUrl: string,
): { ok: true; baseUrl: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid Ollama base URL." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Ollama base URL must not contain embedded credentials." };
  }
  if (parsed.protocol === "https:") {
    return { ok: true, baseUrl: parsed.origin };
  }
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: true, baseUrl: parsed.origin };
  }
  return {
    ok: false,
    error: `Refusing non-loopback HTTP Ollama URL '${parsed.protocol}//${parsed.host}' (use loopback HTTP or HTTPS).`,
  };
}

// ============================================================================
// (a) Antigravity (`agy`) Telemetry Extractor
// ============================================================================

function inferAgyPoolId(groupName: string, bucketId: string): string {
  const bLower = bucketId.toLowerCase();
  if (bLower.startsWith("gemini-")) return "gemini";
  if (bLower.startsWith("3p-")) return "3p";
  const gLower = groupName.toLowerCase();
  if (gLower.includes("gemini")) return "gemini";
  if (gLower.includes("claude") || gLower.includes("gpt") || gLower.includes("3p")) return "3p";
  const slug = gLower.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug.slice(0, 32) || "default";
}

function inferAgyWindowKind(
  windowLabel: string,
  bucketId: string,
): { kind: QuotaWindowKind; durationMs: number } | null {
  const wLower = windowLabel.toLowerCase();
  const bLower = bucketId.toLowerCase();
  if (wLower === "weekly" || bLower.endsWith("-weekly")) {
    return { kind: "weekly", durationMs: 7 * DAY_MS };
  }
  if (
    wLower === "5h" ||
    wLower === "burst_5h" ||
    wLower === "five_hour" ||
    bLower.endsWith("-5h")
  ) {
    return { kind: "burst_5h", durationMs: 5 * HOUR_MS };
  }
  if (wLower === "daily" || bLower.endsWith("-daily")) {
    return { kind: "daily", durationMs: DAY_MS };
  }
  if (wLower === "monthly" || bLower.endsWith("-monthly")) {
    return { kind: "monthly", durationMs: 30 * DAY_MS };
  }
  return null;
}

function parseAgyUsageJson(
  rawStdout: string,
  nowMs: number,
): {
  ok: boolean;
  windows: QuotaWindow[];
  quotaPools: Record<string, AccountQuotaPoolConfig>;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch {
    return { ok: false, windows: [], quotaPools: { ...ANTIGRAVITY_DEFAULT_QUOTA_POOLS } };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, windows: [], quotaPools: { ...ANTIGRAVITY_DEFAULT_QUOTA_POOLS } };
  }
  const root = parsed as {
    status?: unknown;
    command?: { data?: { groups?: unknown } };
    groups?: unknown;
  };
  const groups = Array.isArray(root.command?.data?.groups)
    ? root.command.data.groups
    : Array.isArray(root.groups)
      ? root.groups
      : [];

  const capturedAt = new Date(nowMs).toISOString();
  const windows: QuotaWindow[] = [];
  const quotaPools: Record<string, AccountQuotaPoolConfig> = {
    gemini: { ...ANTIGRAVITY_DEFAULT_QUOTA_POOLS.gemini },
    "3p": { ...ANTIGRAVITY_DEFAULT_QUOTA_POOLS["3p"] },
  };

  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const grp = rawGroup as { name?: unknown; buckets?: unknown };
    const groupName = typeof grp.name === "string" ? grp.name : "";
    const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];
    for (const rawBucket of buckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const b = rawBucket as {
        id?: unknown;
        window?: unknown;
        remaining_fraction?: unknown;
        reset_time?: unknown;
      };
      const bucketId = typeof b.id === "string" ? b.id : "";
      const windowLabel = typeof b.window === "string" ? b.window : "";
      const kindInfo = inferAgyWindowKind(windowLabel, bucketId);
      if (!kindInfo) continue;
      const frac = typeof b.remaining_fraction === "number" ? b.remaining_fraction : Number.NaN;
      if (!Number.isFinite(frac)) continue;

      const poolId = inferAgyPoolId(groupName, bucketId);
      if (!quotaPools[poolId]) {
        quotaPools[poolId] = { label: sanitizeShortLabel(groupName) ?? poolId };
      }

      const parsedReset = parseTimestampIso(b.reset_time);
      // When a bucket is at 100%, `agy usage --json` omits `reset_time`: synthesize a clean future reset.
      const resetsAt = parsedReset ?? new Date(nowMs + kindInfo.durationMs).toISOString();

      windows.push({
        kind: kindInfo.kind,
        poolId,
        remainingFraction: round4(clamp01(frac)),
        windowDurationMs: kindInfo.durationMs,
        resetsAt,
        capturedAt,
      });
    }
  }

  return {
    ok: root.status === "SUCCESS" || windows.length > 0,
    windows,
    quotaPools,
  };
}

function parseAgyModelsOutput(rawStdout: string): string[] {
  const models: string[] = [];
  const seen = new Set<string>();
  for (const line of rawStdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.toLowerCase().startsWith("fetching ")) continue;
    const firstCol = trimmed.split(/\s+/)[0]?.trim() ?? "";
    if (!firstCol || !firstCol.includes("-") || !isValidModelName(firstCol)) continue;
    if (!seen.has(firstCol)) {
      seen.add(firstCol);
      models.push(firstCol);
    }
  }
  return models;
}

function parseAgyLoginStatus(rawText: string): boolean | null {
  const lower = rawText.toLowerCase();
  if (
    lower.includes("not signed in") ||
    lower.includes("not logged in") ||
    lower.includes("signed out") ||
    lower.includes("unauthenticated")
  ) {
    return false;
  }
  if (
    lower.includes("signed in") ||
    lower.includes("logged in") ||
    lower.includes("authenticated")
  ) {
    return true;
  }
  return null;
}

async function scanAntigravityBrains(
  homeDir: string,
  accountLabel: string,
  nowMs: number,
  windowHours: number,
): Promise<{
  usage: LocalUsageBreakdown[];
  usageByRepo: RepoUsageBreakdown[];
  activeSessions: ActiveSessionRecord[];
}> {
  const windowMs = windowHours * HOUR_MS;
  const realHome = await safeRealpathAsync(homeDir);
  if (!realHome) return { usage: [], usageByRepo: [], activeSessions: [] };

  const geminiDir = path.join(homeDir, ".gemini");
  if (!(await isNonSymlinkDirAsync(geminiDir))) {
    return { usage: [], usageByRepo: [], activeSessions: [] };
  }
  const realGemini = await safeRealpathAsync(geminiDir);
  if (!realGemini || !isPathWithinRoot(realGemini, realHome)) {
    return { usage: [], usageByRepo: [], activeSessions: [] };
  }

  const brainRootSpecs = [
    {
      parent: path.join(geminiDir, "antigravity"),
      brainRoot: path.join(geminiDir, "antigravity", "brain"),
    },
    {
      parent: path.join(geminiDir, "antigravity-cli"),
      brainRoot: path.join(geminiDir, "antigravity-cli", "brain"),
    },
  ];

  const seenConvIds = new Set<string>();
  const seenRealPaths = new Set<string>();
  const candidates: Array<{ convId: string; convDir: string; filePath: string; mtimeMs: number }> =
    [];

  for (const { parent, brainRoot } of brainRootSpecs) {
    if (!(await isNonSymlinkDirAsync(parent))) continue;
    if (!(await isNonSymlinkDirAsync(brainRoot))) continue;
    const realBrainRoot = await safeRealpathAsync(brainRoot);
    if (!realBrainRoot || !isPathWithinRoot(realBrainRoot, realHome)) continue;

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(brainRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    const dirEntries = entries.filter((e) => !e.isSymbolicLink() && e.isDirectory());
    const probed = await mapWithConcurrency(dirEntries, 32, async (entry) => {
      const convId = entry.name;
      const convDir = path.join(brainRoot, convId);
      const sysGenDir = path.join(convDir, ".system_generated");
      const logsDir = path.join(sysGenDir, "logs");

      // Verify intermediate segments `.system_generated` and `.system_generated/logs` are non-symlink dirs.
      const sysTranscriptPath = path.join(logsDir, "transcript.jsonl");
      let fstat: fs.Stats | null = null;
      let chosenPath: string | null = null;

      if ((await isNonSymlinkDirAsync(sysGenDir)) && (await isNonSymlinkDirAsync(logsDir))) {
        fstat = await statRegularFileNoFollowAsync(sysTranscriptPath);
        if (fstat) chosenPath = sysTranscriptPath;
      }

      if (!fstat) {
        const directPath = path.join(convDir, "transcript.jsonl");
        fstat = await statRegularFileNoFollowAsync(directPath);
        if (fstat) chosenPath = directPath;
      }

      if (!fstat || !chosenPath) return null;
      if (!isFilePotentiallyRecent(fstat.mtimeMs, nowMs, windowMs)) return null;
      const realPath = await safeRealpathAsync(chosenPath);
      if (!realPath || !isPathWithinRoot(realPath, realHome)) return null;
      return { convId, convDir, filePath: chosenPath, mtimeMs: fstat.mtimeMs, realPath };
    });

    for (const item of probed) {
      if (!item) continue;
      if (seenConvIds.has(item.convId)) continue;
      if (item.realPath && seenRealPaths.has(item.realPath)) continue;
      if (item.realPath) seenRealPaths.add(item.realPath);
      seenConvIds.add(item.convId);
      candidates.push({
        convId: item.convId,
        convDir: item.convDir,
        filePath: item.filePath,
        mtimeMs: item.mtimeMs,
      });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topCandidates = candidates.slice(0, MAX_BRAIN_FILES);
  const tails = await mapWithConcurrency(topCandidates, 12, (cand) =>
    readBoundedTailUtf8Async(cand.filePath, MAX_TRANSCRIPT_TAIL_BYTES),
  );

  const usageMap = new Map<string, UsageAccumulator>();
  const repoUsageMap = new Map<string, RepoUsageAccumulator>();
  const activeSessions: ActiveSessionRecord[] = [];

  for (let i = 0; i < topCandidates.length; i += 1) {
    const cand = topCandidates[i];
    const tail = tails[i];
    if (!cand || !tail) continue;
    if (i > 0 && i % 16 === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }

    let latestModel: string | undefined;
    let latestEventMs: number | undefined;
    let foundCwd: string | undefined;
    const convTurns: Array<{
      model: string;
      inputTokens: number;
      outputTokens: number;
      thinkingTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
    }> = [];

    for (const line of tail.text.split("\n")) {
      const hasWorkspaceHint =
        !foundCwd &&
        (line.includes("cwd") ||
          line.includes("workspace") ||
          line.includes("projectRoot") ||
          line.includes("project_root"));
      const isPlanner = line.includes("PLANNER_RESPONSE");
      if (!hasWorkspaceHint && !isPlanner) continue;
      let parsed: Record<string, unknown>;
      try {
        const obj = JSON.parse(line);
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
        parsed = obj as Record<string, unknown>;
      } catch {
        continue;
      }

      if (!foundCwd) {
        foundCwd = extractCwdFromObject(parsed);
      }

      if (parsed.type !== "PLANNER_RESPONSE") continue;

      const tsMs = parseTimestampMs(parsed.created_at ?? parsed.createdAt ?? parsed.timestamp);
      if (tsMs !== undefined && (latestEventMs === undefined || tsMs > latestEventMs)) {
        latestEventMs = tsMs;
      }
      const model = parsed.model;
      if (isValidModelName(model)) {
        latestModel = model;
      }
      if (!isTimestampWithinWindow(tsMs, nowMs, windowMs)) continue;
      if (!isValidModelName(model)) continue;

      const turnData = {
        model,
        inputTokens: nonNegInt(parsed.input_tokens ?? parsed.inputTokens),
        outputTokens: nonNegInt(parsed.output_tokens ?? parsed.outputTokens),
        thinkingTokens: nonNegInt(parsed.thinking_tokens ?? parsed.thinkingTokens),
        cacheReadTokens: nonNegInt(parsed.cache_read_tokens ?? parsed.cacheReadTokens),
        cacheCreationTokens: nonNegInt(parsed.cache_creation_tokens ?? parsed.cacheCreationTokens),
      };
      convTurns.push(turnData);
      addUsageBucket(usageMap, "antigravity", accountLabel, model, {
        inputTokens: turnData.inputTokens,
        outputTokens: turnData.outputTokens,
        thinkingTokens: turnData.thinkingTokens,
        cacheReadTokens: turnData.cacheReadTokens,
        cacheCreationTokens: turnData.cacheCreationTokens,
        turns: 1,
      });
    }

    if (!foundCwd && tail.size > MAX_TRANSCRIPT_TAIL_BYTES) {
      const headText = await readBoundedHeadUtf8Async(cand.filePath, MAX_CODEX_HEAD_BYTES);
      if (headText) {
        foundCwd = extractCwdFromJsonlLines(headText);
      }
    }

    if (!foundCwd) {
      for (const metaName of ["metadata.json", "session.json"] as const) {
        const metaPath = path.join(cand.convDir, metaName);
        const realMeta = await safeRealpathAsync(metaPath);
        if (!realMeta || !isPathWithinRoot(realMeta, realHome)) continue;
        const loadedMeta = await readBoundedJsonFileAsync<Record<string, unknown>>(
          metaPath,
          MAX_METADATA_JSON_BYTES,
        );
        if (
          loadedMeta?.data &&
          typeof loadedMeta.data === "object" &&
          !Array.isArray(loadedMeta.data)
        ) {
          foundCwd = extractCwdFromObject(loadedMeta.data);
          if (foundCwd) break;
        }
      }
    }

    const safeRepo = extractSafeRepoName(foundCwd, homeDir);
    for (const turn of convTurns) {
      addRepoUsageBucket(repoUsageMap, "antigravity", safeRepo, cand.convId, turn.model, {
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
        thinkingTokens: turn.thinkingTokens,
        cacheReadTokens: turn.cacheReadTokens,
        cacheCreationTokens: turn.cacheCreationTokens,
        turns: 1,
      });
    }

    const activityMs = latestEventMs ?? cand.mtimeMs;
    if (nowMs - activityMs <= ACTIVE_SESSION_RECENCY_MS && activityMs <= nowMs + MINUTE_MS) {
      activeSessions.push({
        provider: "antigravity",
        accountLabel,
        sessionId: cand.convId,
        ...(foundCwd ? { cwd: foundCwd } : {}),
        ...(latestModel ? { model: latestModel } : {}),
        status: "active",
        updatedAt: new Date(activityMs).toISOString(),
        source: "antigravity_brain",
      });
    }
  }

  return {
    usage: finalizeUsageBuckets(usageMap, windowHours),
    usageByRepo: finalizeRepoUsageBuckets(repoUsageMap, windowHours),
    activeSessions,
  };
}

async function collectAntigravityTelemetry(
  execFile: ExecFileFn,
  homeDir: string,
  nowMs: number,
  windowHours: number,
): Promise<LocalProviderTelemetry> {
  const accountId = "antigravity-host";
  const label = "Antigravity (Host)";
  const advisories: string[] = [];

  // Run `agy usage --json` + `agy models` first and ONLY spawn `agy login --status` when
  // `usageOk` is false (saving a full ~314 MB Go binary spawn on every healthy telemetry poll).
  const [usageRes, modelsRes] = await Promise.all([
    execFile("agy", ["usage", "--json"], { timeout: AGY_TIMEOUT_MS }).catch((err) => ({
      error: err as ExecErrorLike,
    })),
    execFile("agy", ["models"], { timeout: AGY_TIMEOUT_MS }).catch((err) => ({
      error: err as ExecErrorLike,
    })),
  ]);

  const bothEnoent =
    "error" in usageRes &&
    usageRes.error?.code === "ENOENT" &&
    "error" in modelsRes &&
    modelsRes.error?.code === "ENOENT";

  let windows: QuotaWindow[] = [];
  let quotaPools: Record<string, AccountQuotaPoolConfig> = {
    gemini: { ...ANTIGRAVITY_DEFAULT_QUOTA_POOLS.gemini },
    "3p": { ...ANTIGRAVITY_DEFAULT_QUOTA_POOLS["3p"] },
  };
  let usageOk = false;

  if (!("error" in usageRes)) {
    const parsed = parseAgyUsageJson(usageRes.stdout, nowMs);
    windows = parsed.windows;
    quotaPools = parsed.quotaPools;
    usageOk = parsed.ok;
  }

  let models: string[] = [];
  if (!("error" in modelsRes)) {
    models = parseAgyModelsOutput(modelsRes.stdout);
  }

  const installed = !bothEnoent;
  let authenticated = usageOk;

  if (!usageOk && !bothEnoent) {
    const loginRes = await execFile("agy", ["login", "--status"], {
      timeout: AGY_TIMEOUT_MS,
    }).catch((err) => ({
      error: err as ExecErrorLike,
    }));
    if (!("error" in loginRes)) {
      const status = parseAgyLoginStatus(`${loginRes.stdout}\n${loginRes.stderr}`);
      if (status !== null) {
        authenticated = status;
      }
    } else if (installed && !("error" in usageRes)) {
      const errOut = `${typeof loginRes.error?.stdout === "string" ? loginRes.error.stdout : ""}\n${typeof loginRes.error?.stderr === "string" ? loginRes.error.stderr : ""}`;
      const status = parseAgyLoginStatus(errOut);
      if (status !== null) {
        authenticated = status;
      } else {
        advisories.push(
          `agy login status probe failed: ${formatProbeErrorAdvisory(loginRes.error)}`,
        );
      }
    }
  }

  if ("error" in usageRes && installed) {
    advisories.push(`agy usage probe failed: ${formatProbeErrorAdvisory(usageRes.error)}`);
  }

  const brain = await scanAntigravityBrains(homeDir, label, nowMs, windowHours);
  for (const u of brain.usage) {
    if (!models.includes(u.model)) {
      models.push(u.model);
    }
  }

  return {
    provider: "antigravity",
    adapterKind: "agy_cli",
    accountId,
    label,
    installed,
    authenticated,
    models,
    quotaPools,
    windows,
    activeSessions: brain.activeSessions,
    usage: brain.usage,
    usageByRepo: brain.usageByRepo,
    useHostHome: true,
    advisories,
  };
}

// ============================================================================
// (b) Claude Code (Multi-Account) Telemetry Extractor
// ============================================================================

async function collectClaudeJsonlFiles(
  projectsDir: string,
  nowMs: number,
  windowMs: number,
): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: projectsDir, depth: 0 }];
  let visitedDirs = 0;

  while (stack.length > 0 && visitedDirs < MAX_CLAUDE_DIRS) {
    const next = stack.pop();
    if (!next || next.depth > 6) continue;
    visitedDirs += 1;

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(next.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    const filePaths: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(next.dir, entry.name);
      if (entry.isDirectory()) {
        if (next.depth + 1 <= 6) {
          stack.push({ dir: fullPath, depth: next.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        filePaths.push(fullPath);
      }
    }

    if (filePaths.length > 0) {
      const stats = await mapWithConcurrency(filePaths, 24, async (fp) => ({
        filePath: fp,
        fstat: await statRegularFileNoFollowAsync(fp),
      }));
      for (const { filePath, fstat } of stats) {
        if (fstat && isFilePotentiallyRecent(fstat.mtimeMs, nowMs, windowMs)) {
          results.push({ filePath, mtimeMs: fstat.mtimeMs });
        }
      }
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, MAX_CLAUDE_FILES);
}

function parseClaudeQuotaLimitsFromObj(
  quotaLimits: unknown,
  rowTsIso: string,
  nowMs: number,
): QuotaWindow[] {
  if (!quotaLimits || typeof quotaLimits !== "object" || Array.isArray(quotaLimits)) return [];
  const ql = quotaLimits as Record<string, unknown>;
  const out: QuotaWindow[] = [];

  const pushWindow = (
    rawType: string,
    rawResetsAt: unknown,
    rawStatus: unknown,
    rawUtil: unknown,
    rawRemFrac: unknown,
  ): void => {
    const lower = rawType.toLowerCase();
    let kind: QuotaWindowKind | null = null;
    let durationMs = 5 * HOUR_MS;
    if (lower === "five_hour" || lower === "5h" || lower === "burst_5h" || lower === "session") {
      kind = "burst_5h";
      durationMs = 5 * HOUR_MS;
    } else if (lower === "seven_day" || lower === "7d" || lower === "weekly") {
      kind = "weekly";
      durationMs = 7 * DAY_MS;
    } else if (lower === "daily") {
      kind = "daily";
      durationMs = DAY_MS;
    } else if (lower === "monthly") {
      kind = "monthly";
      durationMs = 30 * DAY_MS;
    }
    if (!kind) return;

    const resetMs = parseTimestampMs(rawResetsAt);
    if (resetMs === undefined || resetMs <= nowMs) return;

    let remainingFraction: number;
    if (typeof rawRemFrac === "number" && Number.isFinite(rawRemFrac)) {
      remainingFraction = clamp01(rawRemFrac);
    } else if (typeof rawUtil === "number" && Number.isFinite(rawUtil)) {
      remainingFraction = clamp01(rawUtil > 1 ? 1 - rawUtil / 100 : 1 - rawUtil);
    } else if (typeof rawStatus === "string" && rawStatus.toLowerCase() === "rejected") {
      remainingFraction = 0;
    } else {
      return;
    }

    out.push({
      kind,
      remainingFraction: round4(remainingFraction),
      windowDurationMs: durationMs,
      resetsAt: new Date(resetMs).toISOString(),
      capturedAt: rowTsIso,
    });
  };

  // Format 1: flat Claude 429 shape `{ status: "rejected", resetsAt: 1798628400, rateLimitType: "seven_day" }`
  if (typeof ql.rateLimitType === "string") {
    pushWindow(
      ql.rateLimitType,
      ql.resetsAt ?? ql.resets_at,
      ql.status,
      ql.utilization,
      ql.remainingFraction,
    );
  }

  // Format 2: keyed map `{ five_hour: { resetsAt, ... }, seven_day: { resetsAt, ... } }`
  for (const key of ["five_hour", "seven_day", "daily", "monthly"] as const) {
    const entry = ql[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    pushWindow(
      key,
      e.resetsAt ?? e.resets_at,
      e.status ?? (e.rejected === true ? "rejected" : "rejected"),
      e.utilization ?? e.used_percent,
      e.remainingFraction ?? e.remaining_fraction,
    );
  }

  return out;
}

async function scanClaudeProjects(
  projectsDir: string,
  accountLabel: string,
  nowMs: number,
  windowHours: number,
  homeDir: string,
): Promise<{
  usage: LocalUsageBreakdown[];
  usageByRepo: RepoUsageBreakdown[];
  windows: QuotaWindow[];
  observedModels: string[];
}> {
  const windowMs = windowHours * HOUR_MS;
  // Scan files active within at least 7 days so active 7-day 429 quotaLimits aren't missed
  // when windowHours is shorter (e.g. 24h), while still filtering token usage strictly to windowMs.
  const files = await collectClaudeJsonlFiles(projectsDir, nowMs, Math.max(windowMs, 7 * DAY_MS));
  const tails = await mapWithConcurrency(files, 12, (file) =>
    readBoundedTailUtf8Async(file.filePath, MAX_TRANSCRIPT_TAIL_BYTES),
  );
  const usageMap = new Map<string, UsageAccumulator>();
  const repoUsageMap = new Map<string, RepoUsageAccumulator>();
  const bestWindowByKind = new Map<QuotaWindowKind, { capturedMs: number; window: QuotaWindow }>();
  const observedModels = new Set<string>();

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const tail = tails[i];
    if (!file || !tail) continue;
    if (i > 0 && i % 12 === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }

    const relToProjects = path.relative(projectsDir, file.filePath);
    const relSegments = relToProjects.split(path.sep);
    const projectSubdirName = relSegments.length > 1 ? relSegments[0] : undefined;
    let sessionCwd: string | undefined;

    // Deduplicate streaming blocks by `${message.id}:${requestId}` keeping LAST row per key.
    const dedupedTurns = new Map<
      string,
      {
        model: string;
        inputTokens: number;
        outputTokens: number;
        thinkingTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
      }
    >();
    let latestCostState: {
      totalCostUSD?: number;
      modelUsage?: Record<
        string,
        {
          inputTokens: number;
          outputTokens: number;
          thinkingTokens: number;
          cacheReadTokens: number;
          cacheCreationTokens: number;
          costUSD: number;
        }
      >;
    } | null = null;
    let fallbackTurnCounter = 0;

    for (const line of tail.text.split("\n")) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        obj = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      if (!sessionCwd) {
        sessionCwd = extractCwdFromObject(obj);
      }

      const rowTsMs = parseTimestampMs(obj.timestamp ?? obj.startTime) ?? file.mtimeMs;
      const rowTsIso = new Date(rowTsMs).toISOString();

      // Extract 429 quotaLimits even across window boundaries if reset is still in the future.
      const qlSource =
        obj.quotaLimits ??
        (obj.data && typeof obj.data === "object"
          ? (obj.data as Record<string, unknown>).quotaLimits
          : undefined) ??
        (obj.error && typeof obj.error === "object"
          ? (obj.error as Record<string, unknown>).quotaLimits
          : undefined);
      if (qlSource) {
        const parsedWins = parseClaudeQuotaLimitsFromObj(qlSource, rowTsIso, nowMs);
        for (const w of parsedWins) {
          const prev = bestWindowByKind.get(w.kind);
          if (!prev || rowTsMs >= prev.capturedMs) {
            bestWindowByKind.set(w.kind, { capturedMs: rowTsMs, window: w });
          }
        }
      }

      if (!isTimestampWithinWindow(rowTsMs, nowMs, windowMs)) continue;

      if (obj.type === "cost-state") {
        const totalCostUSD =
          typeof obj.totalCostUSD === "number" &&
          Number.isFinite(obj.totalCostUSD) &&
          obj.totalCostUSD >= 0
            ? obj.totalCostUSD
            : typeof obj.total_cost_usd === "number" &&
                Number.isFinite(obj.total_cost_usd) &&
                obj.total_cost_usd >= 0
              ? obj.total_cost_usd
              : undefined;
        let modelUsage:
          | Record<
              string,
              {
                inputTokens: number;
                outputTokens: number;
                thinkingTokens: number;
                cacheReadTokens: number;
                cacheCreationTokens: number;
                costUSD: number;
              }
            >
          | undefined;
        if (obj.modelUsage && typeof obj.modelUsage === "object") {
          const cleanMap: NonNullable<typeof modelUsage> = Object.create(null);
          if (Array.isArray(obj.modelUsage)) {
            for (const item of obj.modelUsage) {
              if (!item || typeof item !== "object" || Array.isArray(item)) continue;
              const rec = item as Record<string, unknown>;
              const mKey = rec.model;
              if (!isValidModelName(mKey)) continue;
              cleanMap[mKey] = {
                inputTokens: nonNegInt(rec.inputTokens ?? rec.input_tokens),
                outputTokens: nonNegInt(rec.outputTokens ?? rec.output_tokens),
                thinkingTokens: nonNegInt(rec.thinkingTokens ?? rec.thinking_tokens),
                cacheReadTokens: nonNegInt(rec.cacheReadInputTokens ?? rec.cache_read_input_tokens),
                cacheCreationTokens: nonNegInt(
                  rec.cacheCreationInputTokens ?? rec.cache_creation_input_tokens,
                ),
                costUSD:
                  typeof rec.costUSD === "number" &&
                  Number.isFinite(rec.costUSD) &&
                  rec.costUSD >= 0
                    ? rec.costUSD
                    : 0,
              };
            }
          } else {
            const rawMap = obj.modelUsage as Record<string, unknown>;
            for (const mKey of Object.keys(rawMap)) {
              if (!isValidModelName(mKey)) continue;
              const mv = rawMap[mKey];
              if (!mv || typeof mv !== "object" || Array.isArray(mv)) continue;
              const rec = mv as Record<string, unknown>;
              cleanMap[mKey] = {
                inputTokens: nonNegInt(rec.inputTokens ?? rec.input_tokens),
                outputTokens: nonNegInt(rec.outputTokens ?? rec.output_tokens),
                thinkingTokens: nonNegInt(rec.thinkingTokens ?? rec.thinking_tokens),
                cacheReadTokens: nonNegInt(rec.cacheReadInputTokens ?? rec.cache_read_input_tokens),
                cacheCreationTokens: nonNegInt(
                  rec.cacheCreationInputTokens ?? rec.cache_creation_input_tokens,
                ),
                costUSD:
                  typeof rec.costUSD === "number" &&
                  Number.isFinite(rec.costUSD) &&
                  rec.costUSD >= 0
                    ? rec.costUSD
                    : 0,
              };
            }
          }
          if (Object.keys(cleanMap).length > 0) {
            modelUsage = cleanMap;
          }
        }
        latestCostState = { totalCostUSD, modelUsage };
        continue;
      }

      if (obj.type === "assistant" && obj.message && typeof obj.message === "object") {
        const msg = obj.message as Record<string, unknown>;
        const model = msg.model;
        if (!isValidModelName(model)) continue; // Ignores "<synthetic>" and malformed model names.
        const usage = msg.usage;
        if (!usage || typeof usage !== "object" || Array.isArray(usage)) continue;
        const u = usage as Record<string, unknown>;
        const msgId = typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : undefined;
        const reqId =
          typeof obj.requestId === "string" && obj.requestId.trim()
            ? obj.requestId.trim()
            : undefined;
        let dedupKey: string;
        if (msgId || reqId) {
          dedupKey = `${msgId ?? ""}:${reqId ?? ""}`;
        } else {
          fallbackTurnCounter += 1;
          dedupKey = `anon:${fallbackTurnCounter}`;
        }
        // Overwrite with LAST row for the same (message.id, requestId) streaming block.
        dedupedTurns.set(dedupKey, {
          model,
          inputTokens: nonNegInt(u.input_tokens),
          outputTokens: nonNegInt(u.output_tokens),
          thinkingTokens: nonNegInt(u.thinking_tokens),
          cacheReadTokens: nonNegInt(u.cache_read_input_tokens),
          cacheCreationTokens: nonNegInt(u.cache_creation_input_tokens),
        });
      }
    }

    if (!sessionCwd && tail.size > MAX_TRANSCRIPT_TAIL_BYTES) {
      const headText = await readBoundedHeadUtf8Async(file.filePath, MAX_CODEX_HEAD_BYTES);
      if (headText) {
        sessionCwd = extractCwdFromJsonlLines(headText);
      }
    }

    const safeRepo = sessionCwd
      ? extractSafeRepoName(sessionCwd, homeDir)
      : extractSafeRepoNameFromClaudeProjectDir(projectSubdirName, homeDir);

    // Aggregate deduplicated assistant turns per model for this session file.
    const sessionByModel = new Map<
      string,
      {
        inputTokens: number;
        outputTokens: number;
        thinkingTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
        turns: number;
      }
    >();
    for (const turn of dedupedTurns.values()) {
      observedModels.add(turn.model);
      const cur = sessionByModel.get(turn.model) ?? {
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        turns: 0,
      };
      cur.inputTokens += turn.inputTokens;
      cur.outputTokens += turn.outputTokens;
      cur.thinkingTokens += turn.thinkingTokens;
      cur.cacheReadTokens += turn.cacheReadTokens;
      cur.cacheCreationTokens += turn.cacheCreationTokens;
      cur.turns += 1;
      sessionByModel.set(turn.model, cur);
    }

    // Fold in authoritative cost-state USD totals without double-counting tokens.
    const costModelsHandled = new Set<string>();
    const totalSessionTokens = [...sessionByModel.values()].reduce(
      (sum, m) => sum + m.inputTokens + m.outputTokens + m.cacheReadTokens + m.cacheCreationTokens,
      0,
    );

    for (const [model, stats] of sessionByModel.entries()) {
      let authoritativeCostUsd: number | undefined;
      if (latestCostState?.modelUsage && Object.hasOwn(latestCostState.modelUsage, model)) {
        authoritativeCostUsd = latestCostState.modelUsage[model]?.costUSD;
        costModelsHandled.add(model);
      } else if (
        latestCostState &&
        !latestCostState.modelUsage &&
        typeof latestCostState.totalCostUSD === "number" &&
        latestCostState.totalCostUSD > 0
      ) {
        const modelToks =
          stats.inputTokens +
          stats.outputTokens +
          stats.cacheReadTokens +
          stats.cacheCreationTokens;
        authoritativeCostUsd =
          totalSessionTokens > 0
            ? (latestCostState.totalCostUSD * modelToks) / totalSessionTokens
            : latestCostState.totalCostUSD / sessionByModel.size;
      }
      addUsageBucket(usageMap, "anthropic", accountLabel, model, {
        ...stats,
        authoritativeCostUsd,
      });
      addRepoUsageBucket(repoUsageMap, "anthropic", safeRepo, file.filePath, model, {
        ...stats,
        authoritativeCostUsd,
      });
    }

    // If cost-state recorded models whose assistant rows rolled off before the 512 KiB tail, include them once.
    if (latestCostState?.modelUsage) {
      for (const [model, mu] of Object.entries(latestCostState.modelUsage)) {
        if (costModelsHandled.has(model)) continue;
        observedModels.add(model);
        addUsageBucket(usageMap, "anthropic", accountLabel, model, {
          inputTokens: mu.inputTokens,
          outputTokens: mu.outputTokens,
          thinkingTokens: mu.thinkingTokens,
          cacheReadTokens: mu.cacheReadTokens,
          cacheCreationTokens: mu.cacheCreationTokens,
          turns: 1,
          authoritativeCostUsd: mu.costUSD,
        });
        addRepoUsageBucket(repoUsageMap, "anthropic", safeRepo, file.filePath, model, {
          inputTokens: mu.inputTokens,
          outputTokens: mu.outputTokens,
          thinkingTokens: mu.thinkingTokens,
          cacheReadTokens: mu.cacheReadTokens,
          cacheCreationTokens: mu.cacheCreationTokens,
          turns: 1,
          authoritativeCostUsd: mu.costUSD,
        });
      }
    }
  }

  return {
    usage: finalizeUsageBuckets(usageMap, windowHours),
    usageByRepo: finalizeRepoUsageBuckets(repoUsageMap, windowHours),
    windows: [...bestWindowByKind.values()].map((v) => v.window),
    observedModels: [...observedModels],
  };
}

function mapActiveSessionStatus(raw: unknown): ActiveSessionStatus {
  if (typeof raw !== "string") return "active";
  const lower = raw.toLowerCase();
  if (lower === "idle") return "idle";
  if (lower === "running" || lower === "busy") return "running";
  if (lower === "waiting" || lower === "paused") return "waiting";
  if (lower === "stalled") return "stalled";
  return "active";
}

async function scanClaudeActiveSessions(
  sessionsDir: string,
  accountLabel: string,
  isPidAlive: (pid: number) => boolean,
): Promise<ActiveSessionRecord[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const matchingFiles: Array<{ filePid: number; fullPath: string }> = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    // STRICTLY match `<pid>.json` — NEVER read `.key` files containing peerToken!
    const m = /^(\d+)\.json$/.exec(entry.name);
    if (!m?.[1]) continue;
    matchingFiles.push({ filePid: Number(m[1]), fullPath: path.join(sessionsDir, entry.name) });
  }

  const loadedList = await mapWithConcurrency(matchingFiles, 16, async (item) => ({
    ...item,
    loaded: await readBoundedJsonFileAsync<Record<string, unknown>>(
      item.fullPath,
      MAX_SESSION_JSON_BYTES,
    ),
  }));

  const sessions: ActiveSessionRecord[] = [];
  for (const { filePid, loaded } of loadedList) {
    if (!loaded || !loaded.data || typeof loaded.data !== "object" || Array.isArray(loaded.data)) {
      continue;
    }
    const obj = loaded.data;
    const pid = typeof obj.pid === "number" && Number.isInteger(obj.pid) ? obj.pid : filePid;
    if (!isPidAlive(pid)) continue;

    const sessionId =
      typeof obj.sessionId === "string" && obj.sessionId.trim()
        ? obj.sessionId.trim()
        : `claude-pid-${pid}`;
    const cwd = typeof obj.cwd === "string" && obj.cwd.trim() ? obj.cwd.trim() : undefined;
    const model = isValidModelName(obj.model) ? obj.model : undefined;
    const startedAt = parseTimestampIso(obj.startedAt);
    const updatedAt = parseTimestampIso(obj.updatedAt) ?? new Date(loaded.mtimeMs).toISOString();

    sessions.push({
      provider: "anthropic",
      accountLabel,
      sessionId,
      pid,
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      status: mapActiveSessionStatus(obj.status),
      ...(startedAt ? { startedAt } : {}),
      updatedAt,
      source: "claude_sessions",
    });
  }

  return sessions;
}

function resolveSafeClaudeProfileLabel(cand: ClaudeProfileCandidate): string {
  const raw = typeof cand.label === "string" ? cand.label.trim() : "";
  // Reject raw labels containing local filesystem paths, emails, opaque IDs, UUIDs, or secrets.
  if (raw && !raw.includes("/") && !raw.includes("\\")) {
    const cleaned = sanitizeShortLabel(raw);
    if (cleaned) return cleaned;
  }
  if (cand.useHostHome || cand.id === "claude-code-primary") {
    return "Claude Code (Default)";
  }
  const acctMatch = /^claude-code-account(\d+)$/i.exec(cand.id.trim());
  if (acctMatch?.[1]) {
    return `Claude Code (Account ${acctMatch[1]})`;
  }
  const idTrimmed = typeof cand.id === "string" ? cand.id.trim() : "";
  if (idTrimmed && !idTrimmed.includes("/") && !idTrimmed.includes("\\")) {
    const cleanedId = sanitizeShortLabel(idTrimmed);
    if (cleanedId) return cleanedId;
  }
  return "Claude Code";
}

function isPrimaryClaudeProfileCandidate(cand: ClaudeProfileCandidate): boolean {
  return cand.useHostHome === true || cand.id === "claude-code-primary";
}

async function collectClaudeCodeTelemetry(
  execFile: ExecFileFn,
  homeDir: string,
  nowMs: number,
  windowHours: number,
  isPidAlive: (pid: number) => boolean,
  explicitCandidates?: ClaudeProfileCandidate[],
): Promise<LocalProviderTelemetry[]> {
  const candidates: ClaudeProfileCandidate[] = explicitCandidates ?? [
    {
      id: "claude-code-primary",
      label: "Claude Code (Default)",
      dir: path.join(homeDir, ".claude"),
      useHostHome: true,
    },
    {
      id: "claude-code-account2",
      label: "Claude Code (Account 2)",
      dir: path.join(homeDir, ".claude-account2"),
      useHostHome: false,
    },
    {
      id: "claude-code-account1",
      label: "Claude Code (Account 1)",
      dir: path.join(homeDir, ".claude-account1"),
      useHostHome: false,
    },
  ];

  const realHome = await safeRealpathAsync(homeDir);

  // Filter to existing non-symlink config directories.
  const existingCandidates: ClaudeProfileCandidate[] = [];
  for (const cand of candidates) {
    if (await isNonSymlinkDirAsync(cand.dir)) {
      existingCandidates.push(cand);
    }
  }

  // If no ~/.claude* dir exists at all, still check if `claude` binary is installed.
  if (existingCandidates.length === 0) {
    const authRes = await execFile("claude", ["auth", "status", "--json"], {
      timeout: CLAUDE_AUTH_TIMEOUT_MS,
    }).catch((err) => ({ error: err as NodeJS.ErrnoException }));
    if ("error" in authRes && authRes.error?.code === "ENOENT") {
      return [];
    }
    existingCandidates.push({
      id: "claude-code-primary",
      label: "Claude Code (Default)",
      dir: path.join(homeDir, ".claude"),
      useHostHome: true,
    });
  }

  // Ensure primary host profile (`~/.claude` / `claude-code-primary`) is always scanned BEFORE
  // secondary profiles so shared/symlinked `projects/` or `sessions/` directories are attributed
  // to the owning primary profile instead of whichever secondary profile happened to be listed first.
  const orderedCandidates = [...existingCandidates].sort((a, b) => {
    const aPrimary = isPrimaryClaudeProfileCandidate(a) ? 0 : 1;
    const bPrimary = isPrimaryClaudeProfileCandidate(b) ? 0 : 1;
    return aPrimary - bPrimary;
  });

  const seenProjectRealPaths = new Set<string>();
  const seenSessionRealPaths = new Set<string>();
  const results: LocalProviderTelemetry[] = [];

  // Probe auth status in parallel across discovered profiles.
  // CRITICAL: For the default host `~/.claude` profile (`useHostHome === true`), leave
  // `CLAUDE_CONFIG_DIR` UNSET so Claude Code reads its un-hashed default macOS Keychain item.
  // Only set `CLAUDE_CONFIG_DIR` for explicit secondary profiles like `~/.claude-account2`.
  const authResults = await Promise.all(
    orderedCandidates.map((cand) => {
      const { CLAUDE_CONFIG_DIR: _omitClaudeConfigDir, ...baseEnv } = process.env;
      const env: NodeJS.ProcessEnv = cand.useHostHome
        ? baseEnv
        : { ...baseEnv, CLAUDE_CONFIG_DIR: cand.dir };
      return execFile("claude", ["auth", "status", "--json"], {
        timeout: CLAUDE_AUTH_TIMEOUT_MS,
        env,
      }).catch((err) => ({ error: err as ExecErrorLike }));
    }),
  );

  for (let i = 0; i < orderedCandidates.length; i += 1) {
    const cand = orderedCandidates[i];
    const authRes = authResults[i];
    if (!cand || !authRes) continue;
    const safeProfileLabel = resolveSafeClaudeProfileLabel(cand);

    const advisories: string[] = [];
    let installed = true;
    let authenticated = false;
    let subscriptionType: string | undefined;
    let planTier: string | undefined;
    let planGroup: string | undefined;
    let loginExpiresAt: string | undefined;

    const parseAuthStdout = (rawStdout: string): boolean => {
      try {
        const parsed = JSON.parse(rawStdout) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          // STRICT WHITELIST ONLY — never store/emit raw email, orgId, orgName, accountUuid, tokens!
          authenticated = parsed.loggedIn === true;
          subscriptionType = sanitizeShortLabel(parsed.subscriptionType);
          planTier = sanitizeShortLabel(parsed.planTier);
          loginExpiresAt = parseTimestampIso(parsed.loginExpiresAt);
          if (authenticated) {
            const rawOrgCandidates = [
              parsed.orgId,
              parsed.orgUuid,
              parsed.organizationUuid,
              parsed.storedLoginOrganizationUuid,
              parsed.accountUuid,
            ];
            const rawOrgId = rawOrgCandidates
              .find((v): v is string => typeof v === "string" && v.trim().length > 0)
              ?.trim();
            if (rawOrgId) {
              planGroup = computeSubscriptionPlanGroup("anthropic", rawOrgId);
            }
          }
          return true;
        }
      } catch {
        // Not valid JSON.
      }
      return false;
    };

    if ("error" in authRes) {
      if (authRes.error?.code === "ENOENT") {
        installed = false;
      } else {
        // `claude auth status --json` exits with code 1 while emitting valid `{"loggedIn": false}` JSON on stdout.
        const errStdout =
          typeof authRes.error?.stdout === "string" ? authRes.error.stdout.trim() : "";
        if (!errStdout || !parseAuthStdout(errStdout)) {
          advisories.push(`claude auth status failed: ${formatProbeErrorAdvisory(authRes.error)}`);
        }
      }
    } else if (!parseAuthStdout(authRes.stdout)) {
      advisories.push("claude auth status returned non-JSON output.");
    }

    let usage: LocalUsageBreakdown[] = [];
    let usageByRepo: RepoUsageBreakdown[] = [];
    let windows: QuotaWindow[] = [];
    let observedModels: string[] = [];

    const realCandDir = await safeRealpathAsync(cand.dir);
    const isAllowedSubdirRealpath = (realPath: string | null): realPath is string => {
      if (!realPath) return false;
      if (isPathWithinRoot(realPath, realHome)) return true;
      return Boolean(explicitCandidates && isPathWithinRoot(realPath, realCandDir));
    };

    const projectsDir = path.join(cand.dir, "projects");
    const realProjects = await safeRealpathAsync(projectsDir);
    if (isAllowedSubdirRealpath(realProjects) && !seenProjectRealPaths.has(realProjects)) {
      seenProjectRealPaths.add(realProjects);
      const scanned = await scanClaudeProjects(
        realProjects,
        safeProfileLabel,
        nowMs,
        windowHours,
        homeDir,
      );
      usage = scanned.usage;
      usageByRepo = scanned.usageByRepo;
      windows = scanned.windows;
      observedModels = scanned.observedModels;
    }

    let activeSessions: ActiveSessionRecord[] = [];
    const sessionsDir = path.join(cand.dir, "sessions");
    const realSessions = await safeRealpathAsync(sessionsDir);
    if (isAllowedSubdirRealpath(realSessions) && !seenSessionRealPaths.has(realSessions)) {
      seenSessionRealPaths.add(realSessions);
      activeSessions = await scanClaudeActiveSessions(realSessions, safeProfileLabel, isPidAlive);
    }

    const defaultClaudeModels = ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"];
    const models = [...new Set([...observedModels, ...defaultClaudeModels])];

    results.push({
      provider: "anthropic",
      adapterKind: "claude_cli",
      accountId: cand.id,
      label: safeProfileLabel,
      installed,
      authenticated,
      ...(planTier ? { planTier } : {}),
      ...(subscriptionType ? { subscriptionType } : {}),
      ...(planGroup ? { planGroup } : {}),
      ...(loginExpiresAt ? { loginExpiresAt } : {}),
      models,
      windows,
      activeSessions,
      usage,
      usageByRepo,
      configDir: cand.dir,
      useHostHome: cand.useHostHome === true,
      advisories,
    });
  }

  return results;
}

// ============================================================================
// (c) OpenAI Codex (`~/.codex`) Telemetry Extractor
// ============================================================================

function mapCodexWindowKind(windowMinutes: number): QuotaWindowKind {
  if (windowMinutes <= 360) return "burst_5h";
  if (windowMinutes <= 1_500) return "daily";
  if (windowMinutes <= 10_080) return "weekly";
  return "monthly";
}

function parseCodexRateLimitBucketFields(rawBucket: unknown): {
  usedPercent: number;
  windowMinutes: number;
  resetMs: number;
} | null {
  if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) return null;
  const b = rawBucket as Record<string, unknown>;
  const usedPercent = typeof b.used_percent === "number" ? b.used_percent : Number.NaN;
  const windowMinutes = typeof b.window_minutes === "number" ? b.window_minutes : Number.NaN;
  const resetMs = parseTimestampMs(b.resets_at);
  if (
    !Number.isFinite(usedPercent) ||
    !Number.isFinite(windowMinutes) ||
    windowMinutes <= 0 ||
    resetMs === undefined
  ) {
    return null;
  }
  return { usedPercent, windowMinutes, resetMs };
}

function parseCodexRateLimitBucket(
  rawBucket: unknown,
  capturedAtIso: string,
  nowMs: number,
): QuotaWindow | null {
  const fields = parseCodexRateLimitBucketFields(rawBucket);
  if (!fields || fields.resetMs <= nowMs) {
    return null;
  }
  const kind = mapCodexWindowKind(fields.windowMinutes);
  return {
    kind,
    remainingFraction: round4(clamp01(1 - fields.usedPercent / 100)),
    windowDurationMs: Math.round(fields.windowMinutes * MINUTE_MS),
    resetsAt: new Date(fields.resetMs).toISOString(),
    capturedAt: capturedAtIso,
  };
}

async function collectCodexRolloutFiles(
  sessionsRoot: string,
  maxFiles: number,
): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  if (!(await isNonSymlinkDirAsync(sessionsRoot))) return results;

  // Traverse newest YYYY/MM/DD directories first so 1,500+ old rollouts don't stall startup.
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 5 || results.length >= maxFiles * 3) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    const rolloutPaths: string[] = [];
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(fullPath);
      } else if (
        entry.isFile() &&
        entry.name.startsWith("rollout-") &&
        entry.name.endsWith(".jsonl")
      ) {
        rolloutPaths.push(fullPath);
      }
    }

    if (rolloutPaths.length > 0 && results.length < maxFiles * 3) {
      const remaining = maxFiles * 3 - results.length;
      const slice = rolloutPaths.slice(0, remaining);
      const stats = await mapWithConcurrency(slice, 24, async (fp) => ({
        filePath: fp,
        fstat: await statRegularFileNoFollowAsync(fp),
      }));
      for (const { filePath, fstat } of stats) {
        if (fstat) {
          results.push({ filePath, mtimeMs: fstat.mtimeMs });
        }
      }
    }

    for (const sub of subdirs) {
      if (results.length >= maxFiles * 3) break;
      await walk(sub, depth + 1);
    }
  };

  await walk(sessionsRoot, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, maxFiles);
}

async function readCodexModelsCache(codexDir: string): Promise<string[]> {
  const cachePath = path.join(codexDir, "models_cache.json");
  const loaded = await readBoundedJsonFileAsync<Record<string, unknown>>(
    cachePath,
    MAX_MODELS_CACHE_BYTES,
  );
  if (!loaded || !loaded.data || typeof loaded.data !== "object") return [];
  const rawModels = loaded.data.models;
  if (!Array.isArray(rawModels)) return [];
  const slugs: string[] = [];
  const seen = new Set<string>();
  for (const item of rawModels) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const slug = rec.slug ?? rec.id;
    if (isValidModelName(slug) && !seen.has(slug)) {
      seen.add(slug);
      slugs.push(slug);
    }
  }
  return slugs;
}

interface CodexTurnSample {
  model: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

function hasAnyCodexTokenField(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.input_tokens === "number" ||
    typeof obj.output_tokens === "number" ||
    typeof obj.cached_input_tokens === "number" ||
    typeof obj.cache_read_tokens === "number" ||
    typeof obj.reasoning_output_tokens === "number" ||
    typeof obj.thinking_tokens === "number" ||
    typeof obj.cache_write_input_tokens === "number"
  );
}

async function collectCodexTelemetry(
  execFile: ExecFileFn,
  homeDir: string,
  nowMs: number,
  windowHours: number,
): Promise<LocalProviderTelemetry> {
  const codexDir = path.join(homeDir, ".codex");
  const accountId = "codex-host";
  const label = "Codex (Host)";
  const advisories: string[] = [];
  const windowMs = windowHours * HOUR_MS;

  const versionRes = await execFile("codex", ["--version"], {
    timeout: CLI_VERSION_TIMEOUT_MS,
  }).catch((err) => ({ error: err as NodeJS.ErrnoException }));
  const installed = !("error" in versionRes && versionRes.error?.code === "ENOENT");

  // Guard top-level ~/.codex directory against symlink traversal before reading beneath it.
  const codexDirSafe = await isNonSymlinkDirAsync(codexDir);
  const cachedModels = codexDirSafe ? await readCodexModelsCache(codexDir) : [];
  const sessionsRoot = path.join(codexDir, "sessions");
  const rolloutFiles = codexDirSafe
    ? await collectCodexRolloutFiles(sessionsRoot, MAX_CODEX_FILES)
    : [];

  let newestRateLimitMs = Number.NEGATIVE_INFINITY;
  let planTier: string | undefined;
  type CodexRank = { tsMs: number; order: number };
  const isRankNewerOrEqual = (a: CodexRank, b: CodexRank): boolean =>
    a.tsMs > b.tsMs || (a.tsMs === b.tsMs && a.order >= b.order);
  let newestSecondaryNullRank: CodexRank = {
    tsMs: Number.NEGATIVE_INFINITY,
    order: Number.NEGATIVE_INFINITY,
  };
  let newestSecondaryWinRank: CodexRank = {
    tsMs: Number.NEGATIVE_INFINITY,
    order: Number.NEGATIVE_INFINITY,
  };
  const bestWindowByKind = new Map<
    QuotaWindowKind,
    { tsMs: number; order: number; window: QuotaWindow; fromSecondary: boolean }
  >();
  const usageMap = new Map<string, UsageAccumulator>();
  const repoUsageMap = new Map<string, RepoUsageAccumulator>();
  const activeSessions: ActiveSessionRecord[] = [];
  const defaultCodexModel = cachedModels[0] ?? "gpt-5.3-codex";

  const rolloutData = await mapWithConcurrency(rolloutFiles, 12, async (file) => {
    const tail = await readBoundedTailUtf8Async(file.filePath, MAX_CODEX_TAIL_BYTES);
    if (!tail) return null;
    const headText =
      tail.size > MAX_CODEX_TAIL_BYTES
        ? await readBoundedHeadUtf8Async(file.filePath, MAX_CODEX_HEAD_BYTES)
        : null;
    return { file, tail, headText };
  });

  for (let idx = 0; idx < rolloutData.length; idx += 1) {
    const entry = rolloutData[idx];
    if (!entry) continue;
    if (idx > 0 && idx % 10 === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }
    const { file, tail, headText } = entry;

    let sessionId = path.basename(file.filePath, ".jsonl");
    let sessionCwd: string | undefined;
    let sessionModel: string | undefined;

    if (headText) {
      for (const hLine of headText.split("\n")) {
        if (!hLine.trim()) continue;
        try {
          const obj = JSON.parse(hLine) as Record<string, unknown>;
          const payload =
            obj.payload && typeof obj.payload === "object"
              ? (obj.payload as Record<string, unknown>)
              : undefined;
          if (obj.type === "session_meta" && payload) {
            if (typeof payload.id === "string" && payload.id.trim()) sessionId = payload.id.trim();
            if (typeof payload.cwd === "string" && payload.cwd.trim())
              sessionCwd = payload.cwd.trim();
            if (isValidModelName(payload.model)) sessionModel = payload.model;
          } else if (obj.type === "turn_context" && payload) {
            if (isValidModelName(payload.model)) sessionModel = payload.model;
            if (!sessionCwd && typeof payload.cwd === "string" && payload.cwd.trim()) {
              sessionCwd = payload.cwd.trim();
            }
          }
        } catch {
          // Ignore truncated head boundary line.
        }
      }
    }

    const lines = tail.text.split("\n");
    // Forward pass for metadata + per-turn token usage (deduplicating repeated token_count heartbeats
    // and avoiding double-counting when Codex emits paired token_usage_record + event_msg:token_count).
    let latestEventMs: number | undefined;
    let lastCumulativeTotal: number | undefined;
    const fileIsRecent = isFilePotentiallyRecent(file.mtimeMs, nowMs, windowMs);
    let sawTokenUsageRecord = false;
    const seenResponseIds = new Set<string>();
    const tokenUsageRecordTurns: CodexTurnSample[] = [];
    const tokenCountTurns: CodexTurnSample[] = [];

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx];
      if (!line || !line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        obj = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const payload =
        obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)
          ? (obj.payload as Record<string, unknown>)
          : undefined;
      const rowTsMs = parseTimestampMs(obj.timestamp ?? payload?.timestamp);
      if (rowTsMs !== undefined && (latestEventMs === undefined || rowTsMs > latestEventMs)) {
        latestEventMs = rowTsMs;
      }

      if (obj.type === "session_meta" && payload) {
        if (typeof payload.id === "string" && payload.id.trim()) sessionId = payload.id.trim();
        if (typeof payload.cwd === "string" && payload.cwd.trim()) sessionCwd = payload.cwd.trim();
        if (isValidModelName(payload.model)) sessionModel = payload.model;
      } else if (obj.type === "turn_context" && payload) {
        if (isValidModelName(payload.model)) sessionModel = payload.model;
        if (!sessionCwd && typeof payload.cwd === "string" && payload.cwd.trim()) {
          sessionCwd = payload.cwd.trim();
        }
      }

      if (obj.type === "event_msg" && payload?.type === "token_count") {
        const effectiveTsMs = rowTsMs ?? file.mtimeMs;
        const effectiveTsIso = new Date(effectiveTsMs).toISOString();
        const curRank: CodexRank = { tsMs: effectiveTsMs, order: -idx * 1_000_000 + lineIdx };

        const rateLimits =
          payload.rate_limits &&
          typeof payload.rate_limits === "object" &&
          !Array.isArray(payload.rate_limits)
            ? (payload.rate_limits as Record<string, unknown>)
            : undefined;
        if (rateLimits) {
          if (effectiveTsMs >= newestRateLimitMs) {
            newestRateLimitMs = effectiveTsMs;
            const pt = sanitizeShortLabel(rateLimits.plan_type);
            if (pt) planTier = pt;
          }
          const primaryWin = parseCodexRateLimitBucket(rateLimits.primary, effectiveTsIso, nowMs);
          const secondaryWin = parseCodexRateLimitBucket(
            rateLimits.secondary,
            effectiveTsIso,
            nowMs,
          );
          if (
            (primaryWin !== null || parseCodexRateLimitBucketFields(rateLimits.primary) !== null) &&
            rateLimits.secondary === null &&
            isRankNewerOrEqual(curRank, newestSecondaryNullRank)
          ) {
            newestSecondaryNullRank = curRank;
          }
          if (secondaryWin && isRankNewerOrEqual(curRank, newestSecondaryWinRank)) {
            newestSecondaryWinRank = curRank;
          }
          for (const [win, fromSecondary] of [
            [primaryWin, false],
            [secondaryWin, true],
          ] as const) {
            if (!win) continue;
            const prev = bestWindowByKind.get(win.kind);
            if (!prev || isRankNewerOrEqual(curRank, prev)) {
              bestWindowByKind.set(win.kind, {
                tsMs: effectiveTsMs,
                order: curRank.order,
                window: win,
                fromSecondary,
              });
            }
          }
        }

        if (fileIsRecent && isTimestampWithinWindow(rowTsMs, nowMs, windowMs)) {
          const info =
            payload.info && typeof payload.info === "object" && !Array.isArray(payload.info)
              ? (payload.info as Record<string, unknown>)
              : undefined;
          const totalUsage =
            info?.total_token_usage && typeof info.total_token_usage === "object"
              ? (info.total_token_usage as Record<string, unknown>)
              : undefined;
          const lastUsage =
            info?.last_token_usage && typeof info.last_token_usage === "object"
              ? (info.last_token_usage as Record<string, unknown>)
              : undefined;

          const cumTotal = totalUsage ? nonNegInt(totalUsage.total_tokens) : undefined;
          const isDuplicateHeartbeat =
            cumTotal !== undefined &&
            lastCumulativeTotal !== undefined &&
            cumTotal === lastCumulativeTotal;
          if (cumTotal !== undefined) lastCumulativeTotal = cumTotal;

          if (lastUsage && !isDuplicateHeartbeat && hasAnyCodexTokenField(lastUsage)) {
            const turnModel = isValidModelName(payload.model)
              ? payload.model
              : (sessionModel ?? defaultCodexModel);
            const rawInput = nonNegInt(lastUsage.input_tokens);
            const cachedInput = nonNegInt(
              lastUsage.cached_input_tokens ?? lastUsage.cache_read_tokens,
            );
            const uncachedInput = Math.max(0, rawInput - cachedInput);
            tokenCountTurns.push({
              model: turnModel,
              inputTokens: uncachedInput,
              outputTokens: nonNegInt(lastUsage.output_tokens),
              thinkingTokens: nonNegInt(lastUsage.reasoning_output_tokens),
              cacheReadTokens: cachedInput,
              cacheCreationTokens: nonNegInt(lastUsage.cache_write_input_tokens),
            });
          }
        }
      } else if (obj.type === "token_usage_record" || payload?.type === "token_usage_record") {
        // Real Codex rollouts store { type: "token_usage_record", payload: { model, response_id, usage: {...} } }.
        const rec = obj.type === "token_usage_record" ? (payload ?? obj) : (payload ?? obj);
        const nestedUsage =
          rec.usage && typeof rec.usage === "object" && !Array.isArray(rec.usage)
            ? (rec.usage as Record<string, unknown>)
            : undefined;
        const usageSource =
          nestedUsage && hasAnyCodexTokenField(nestedUsage)
            ? nestedUsage
            : hasAnyCodexTokenField(rec)
              ? rec
              : undefined;
        if (!usageSource) continue;

        sawTokenUsageRecord = true;
        if (!fileIsRecent || !isTimestampWithinWindow(rowTsMs, nowMs, windowMs)) continue;

        const responseId =
          typeof rec.response_id === "string" && rec.response_id.trim()
            ? rec.response_id.trim()
            : typeof obj.response_id === "string" && obj.response_id.trim()
              ? obj.response_id.trim()
              : undefined;
        if (responseId) {
          if (seenResponseIds.has(responseId)) continue;
          seenResponseIds.add(responseId);
        }

        const turnModel = isValidModelName(rec.model)
          ? rec.model
          : isValidModelName(obj.model)
            ? obj.model
            : (sessionModel ?? defaultCodexModel);
        const rawInput = nonNegInt(usageSource.input_tokens);
        const cachedInput = nonNegInt(
          usageSource.cached_input_tokens ?? usageSource.cache_read_tokens,
        );
        const uncachedInput = Math.max(0, rawInput - cachedInput);
        tokenUsageRecordTurns.push({
          model: turnModel,
          inputTokens: uncachedInput,
          outputTokens: nonNegInt(usageSource.output_tokens),
          thinkingTokens: nonNegInt(
            usageSource.reasoning_output_tokens ?? usageSource.thinking_tokens,
          ),
          cacheReadTokens: cachedInput,
          cacheCreationTokens: nonNegInt(usageSource.cache_write_input_tokens),
        });
      }
    }

    const safeRepo = extractSafeRepoName(sessionCwd, homeDir);
    const turnsToCount = sawTokenUsageRecord ? tokenUsageRecordTurns : tokenCountTurns;
    for (const turn of turnsToCount) {
      addUsageBucket(usageMap, "openai", label, turn.model, {
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
        thinkingTokens: turn.thinkingTokens,
        cacheReadTokens: turn.cacheReadTokens,
        cacheCreationTokens: turn.cacheCreationTokens,
        turns: 1,
      });
      addRepoUsageBucket(repoUsageMap, "openai", safeRepo, sessionId || file.filePath, turn.model, {
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
        thinkingTokens: turn.thinkingTokens,
        cacheReadTokens: turn.cacheReadTokens,
        cacheCreationTokens: turn.cacheCreationTokens,
        turns: 1,
      });
    }

    const activityMs = latestEventMs ?? file.mtimeMs;
    if (nowMs - activityMs <= ACTIVE_SESSION_RECENCY_MS && activityMs <= nowMs + MINUTE_MS) {
      activeSessions.push({
        provider: "openai",
        accountLabel: label,
        sessionId,
        ...(sessionCwd ? { cwd: sessionCwd } : {}),
        ...(sessionModel ? { model: sessionModel } : {}),
        status: "active",
        updatedAt: new Date(activityMs).toISOString(),
        source: "codex_rollout",
      });
    }
  }

  // Stat-only check for ~/.codex/auth.json — NEVER read its contents!
  const authFileExists = codexDirSafe
    ? (await statRegularFileNoFollowAsync(path.join(codexDir, "auth.json"))) !== null
    : false;
  // When the newest active snapshot explicitly reports `secondary === null` (e.g. Codex ProMax),
  // avoid resurrecting a legacy secondary window from strictly older rollouts.
  const suppressOlderSecondary =
    Number.isFinite(newestSecondaryNullRank.tsMs) &&
    isRankNewerOrEqual(newestSecondaryNullRank, newestSecondaryWinRank);
  const windows = [...bestWindowByKind.values()]
    .filter(
      (v) =>
        !suppressOlderSecondary ||
        (!v.fromSecondary && isRankNewerOrEqual(v, newestSecondaryNullRank)),
    )
    .map((v) => v.window);
  const authenticated = authFileExists || windows.length > 0 || cachedModels.length > 0;
  const models =
    cachedModels.length > 0
      ? cachedModels
      : ["gpt-6.3-astra", "gpt-5.3-codex", "gpt-5.4", "gpt-5-mini"];

  return {
    provider: "openai",
    adapterKind: "codex_cli",
    accountId,
    label,
    installed: installed || rolloutFiles.length > 0 || cachedModels.length > 0,
    authenticated,
    ...(planTier ? { planTier, subscriptionType: planTier } : {}),
    models,
    windows,
    activeSessions,
    usage: finalizeUsageBuckets(usageMap, windowHours),
    usageByRepo: finalizeRepoUsageBuckets(repoUsageMap, windowHours),
    configDir: codexDir,
    useHostHome: true,
    advisories,
  };
}

// ============================================================================
// (d) Gemini CLI (`~/.gemini`) Telemetry Extractor
// ============================================================================

async function collectGeminiCliTelemetry(
  execFile: ExecFileFn,
  homeDir: string,
  nowMs: number,
  windowHours: number,
): Promise<LocalProviderTelemetry> {
  const geminiDir = path.join(homeDir, ".gemini");
  const accountId = "gemini-cli-host";
  const label = "Gemini CLI (Host)";
  const advisories: string[] = [];
  const windowMs = windowHours * HOUR_MS;

  const versionRes = await execFile("gemini", ["--version"], {
    timeout: CLI_VERSION_TIMEOUT_MS,
  }).catch((err) => ({ error: err as NodeJS.ErrnoException }));
  const installed = !("error" in versionRes && versionRes.error?.code === "ENOENT");

  // Guard top-level ~/.gemini directory against symlink traversal before statting/scanning beneath it.
  const geminiDirSafe = await isNonSymlinkDirAsync(geminiDir);
  // STAT-ONLY check of ~/.gemini/oauth_creds.json — NEVER open or read its contents!
  const oauthStat = geminiDirSafe
    ? await statRegularFileNoFollowAsync(path.join(geminiDir, "oauth_creds.json"))
    : null;
  const authenticated = oauthStat !== null && oauthStat.size > 0;

  const tmpRoot = path.join(geminiDir, "tmp");
  const usageMap = new Map<string, UsageAccumulator>();
  const repoUsageMap = new Map<string, RepoUsageAccumulator>();
  const activeSessions: ActiveSessionRecord[] = [];
  const observedModels = new Set<string>();

  const chatFiles: Array<{ filePath: string; mtimeMs: number; subdirName: string }> = [];
  if (geminiDirSafe && (await isNonSymlinkDirAsync(tmpRoot))) {
    try {
      const subdirs = (await fsp.readdir(tmpRoot, { withFileTypes: true })).slice(
        0,
        MAX_GEMINI_DIRS,
      );
      const validSubdirs = subdirs.filter((sd) => !sd.isSymbolicLink() && sd.isDirectory());
      const perSubdir = await mapWithConcurrency(validSubdirs, 12, async (sd) => {
        const chatsDir = path.join(tmpRoot, sd.name, "chats");
        if (!(await isNonSymlinkDirAsync(chatsDir))) return [];
        let files: fs.Dirent[];
        try {
          files = await fsp.readdir(chatsDir, { withFileTypes: true });
        } catch {
          return [];
        }
        const matched = files
          .filter(
            (f) =>
              !f.isSymbolicLink() &&
              f.isFile() &&
              f.name.startsWith("session-") &&
              f.name.endsWith(".json"),
          )
          .map((f) => path.join(chatsDir, f.name));
        const statted = await mapWithConcurrency(matched, 16, async (fp) => ({
          filePath: fp,
          fstat: await statRegularFileNoFollowAsync(fp),
        }));
        const out: Array<{ filePath: string; mtimeMs: number; subdirName: string }> = [];
        for (const { filePath, fstat } of statted) {
          if (fstat && isFilePotentiallyRecent(fstat.mtimeMs, nowMs, windowMs)) {
            out.push({ filePath, mtimeMs: fstat.mtimeMs, subdirName: sd.name });
          }
        }
        return out;
      });
      for (const batch of perSubdir) {
        chatFiles.push(...batch);
      }
    } catch {
      // ~/.gemini/tmp absent or unreadable — fine.
    }
  }

  chatFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topChats = chatFiles.slice(0, MAX_GEMINI_FILES);
  const loadedChats = await mapWithConcurrency(topChats, 12, async (cf) => ({
    cf,
    loaded: await readBoundedJsonFileAsync<Record<string, unknown>>(
      cf.filePath,
      MAX_GEMINI_CHAT_BYTES,
    ),
  }));

  for (const { cf, loaded } of loadedChats) {
    if (!loaded || !loaded.data || typeof loaded.data !== "object" || Array.isArray(loaded.data)) {
      continue;
    }
    const obj = loaded.data;
    const sessionId =
      typeof obj.sessionId === "string" && obj.sessionId.trim()
        ? obj.sessionId.trim()
        : path.basename(cf.filePath, ".json");
    const sessionModel = isValidModelName(obj.model) ? obj.model : "gemini-2.5-pro";
    const lastUpdatedMs = parseTimestampMs(obj.lastUpdated) ?? loaded.mtimeMs;
    const rawCwd = extractCwdFromObject(obj);
    const homeBase = path.basename(path.resolve(homeDir));
    const safeRepo = rawCwd
      ? extractSafeRepoName(rawCwd, homeDir)
      : homeBase && homeBase !== "/" && cf.subdirName.toLowerCase() === homeBase.toLowerCase()
        ? "~home"
        : sanitizeSafeRepoName(cf.subdirName);

    let latestMsgModel: string | undefined;
    if (Array.isArray(obj.messages)) {
      for (const rawMsg of obj.messages) {
        if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) continue;
        const msg = rawMsg as Record<string, unknown>;
        const msgTsMs = parseTimestampMs(msg.timestamp) ?? lastUpdatedMs;
        if (!isTimestampWithinWindow(msgTsMs, nowMs, windowMs)) continue;
        const tokens =
          msg.tokens && typeof msg.tokens === "object" && !Array.isArray(msg.tokens)
            ? (msg.tokens as Record<string, unknown>)
            : undefined;
        if (!tokens) continue;
        const model = isValidModelName(msg.model) ? msg.model : sessionModel;
        latestMsgModel = model;
        observedModels.add(model);
        const turnDelta = {
          inputTokens: nonNegInt(tokens.input ?? tokens.prompt ?? tokens.inputTokens),
          outputTokens: nonNegInt(tokens.output ?? tokens.candidates ?? tokens.outputTokens),
          thinkingTokens: nonNegInt(tokens.thoughts ?? tokens.thinking ?? tokens.thinkingTokens),
          cacheReadTokens: nonNegInt(tokens.cached ?? tokens.cacheRead ?? tokens.cacheReadTokens),
          turns: 1,
        };
        addUsageBucket(usageMap, "google", label, model, turnDelta);
        addRepoUsageBucket(repoUsageMap, "google", safeRepo, sessionId, model, turnDelta);
      }
    }

    if (nowMs - lastUpdatedMs <= ACTIVE_SESSION_RECENCY_MS && lastUpdatedMs <= nowMs + MINUTE_MS) {
      activeSessions.push({
        provider: "google",
        accountLabel: label,
        sessionId,
        ...(rawCwd ? { cwd: rawCwd } : {}),
        ...(latestMsgModel ? { model: latestMsgModel } : {}),
        status: "active",
        startedAt: parseTimestampIso(obj.startTime),
        updatedAt: new Date(lastUpdatedMs).toISOString(),
        source: "gemini_cli",
      });
    }
  }

  const models = [...new Set([...observedModels, "gemini-2.5-pro", "gemini-2.5-flash"])];

  return {
    provider: "google",
    adapterKind: "gemini_cli",
    accountId,
    label,
    installed,
    authenticated,
    models,
    windows: [],
    activeSessions,
    usage: finalizeUsageBuckets(usageMap, windowHours),
    usageByRepo: finalizeRepoUsageBuckets(repoUsageMap, windowHours),
    configDir: geminiDir,
    useHostHome: true,
    advisories,
  };
}

// ============================================================================
// (e) Ollama (`127.0.0.1:11434`) Telemetry Extractor
// ============================================================================

async function fetchJsonWithTimeout(
  fetchFn: FetchFn,
  url: string,
  timeoutMs: number,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { signal: controller.signal, redirect: "error" });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const data =
      res.body || typeof res.text === "function"
        ? (JSON.parse(await readBoundedResponseText(res, MAX_OLLAMA_RESPONSE_BYTES)) as unknown)
        : await res.json();
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function collectOllamaTelemetry(
  execFile: ExecFileFn,
  fetchFn: FetchFn,
  rawBaseUrl: string,
): Promise<{
  provider: LocalProviderTelemetry;
  ollamaModels: OllamaModelInfo[];
  ollamaLoadedModels: OllamaLoadedModelInfo[];
}> {
  const accountId = "ollama-local";
  const label = "Ollama (Local)";
  const advisories: string[] = [];

  const validated = validateOllamaBaseUrl(rawBaseUrl);
  const versionPromise = execFile("ollama", ["--version"], {
    timeout: CLI_VERSION_TIMEOUT_MS,
  }).catch((err) => ({ error: err as NodeJS.ErrnoException }));

  if (!validated.ok) {
    const versionRes = await versionPromise;
    const cliInstalled = !("error" in versionRes && versionRes.error?.code === "ENOENT");
    advisories.push(validated.error);
    return {
      provider: {
        provider: "local",
        adapterKind: "ollama",
        accountId,
        label,
        installed: cliInstalled,
        authenticated: false,
        models: [],
        windows: [],
        activeSessions: [],
        usage: [],
        usageByRepo: [],
        advisories,
      },
      ollamaModels: [],
      ollamaLoadedModels: [],
    };
  }

  const [versionRes, tagsRes, psRes] = await Promise.all([
    versionPromise,
    fetchJsonWithTimeout(fetchFn, `${validated.baseUrl}/api/tags`, OLLAMA_TIMEOUT_MS),
    fetchJsonWithTimeout(fetchFn, `${validated.baseUrl}/api/ps`, OLLAMA_TIMEOUT_MS),
  ]);

  const cliInstalled = !("error" in versionRes && versionRes.error?.code === "ENOENT");
  const ollamaModels: OllamaModelInfo[] = [];
  const ollamaLoadedModels: OllamaLoadedModelInfo[] = [];

  if (tagsRes.ok && tagsRes.data && typeof tagsRes.data === "object") {
    const list = (tagsRes.data as { models?: unknown }).models;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const m = item as Record<string, unknown>;
        const name = typeof m.name === "string" ? m.name.trim() : "";
        if (!name) continue;
        const details =
          m.details && typeof m.details === "object"
            ? (m.details as Record<string, unknown>)
            : undefined;
        ollamaModels.push({
          name,
          ...(typeof m.model === "string" ? { model: m.model } : {}),
          ...(typeof m.size === "number" && Number.isFinite(m.size) ? { sizeBytes: m.size } : {}),
          ...(typeof details?.parameter_size === "string"
            ? { parameterSize: details.parameter_size }
            : {}),
          ...(typeof details?.quantization_level === "string"
            ? { quantizationLevel: details.quantization_level }
            : {}),
          ...(typeof details?.family === "string" ? { family: details.family } : {}),
          ...(typeof m.modified_at === "string" ? { modifiedAt: m.modified_at } : {}),
        });
      }
    }
  }

  if (psRes.ok && psRes.data && typeof psRes.data === "object") {
    const list = (psRes.data as { models?: unknown }).models;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const m = item as Record<string, unknown>;
        const name = typeof m.name === "string" ? m.name.trim() : "";
        if (!name) continue;
        ollamaLoadedModels.push({
          name,
          ...(typeof m.model === "string" ? { model: m.model } : {}),
          ...(typeof m.size === "number" && Number.isFinite(m.size) ? { sizeBytes: m.size } : {}),
          ...(typeof m.size_vram === "number" && Number.isFinite(m.size_vram)
            ? { sizeVramBytes: m.size_vram }
            : {}),
          ...(typeof m.expires_at === "string" ? { expiresAt: m.expires_at } : {}),
        });
      }
    }
  }

  const reachable = tagsRes.ok || psRes.ok;
  if (!reachable) {
    advisories.push(`Ollama daemon offline at ${validated.baseUrl}.`);
  }

  return {
    provider: {
      provider: "local",
      adapterKind: "ollama",
      accountId,
      label,
      installed: cliInstalled || reachable,
      authenticated: reachable,
      models: ollamaModels.map((m) => m.name),
      windows: [],
      activeSessions: [],
      usage: [],
      usageByRepo: [],
      advisories,
    },
    ollamaModels,
    ollamaLoadedModels,
  };
}

// ============================================================================
// Public Telemetry Collector, Pool Sync, and Host Infra Health
// ============================================================================

/**
 * Collects live read-only ground-truth local telemetry across Antigravity (`agy`),
 * multi-account Claude Code (`~/.claude*`), OpenAI Codex (`~/.codex`), Gemini CLI
 * (`~/.gemini`), and local Ollama (`127.0.0.1:11434`).
 *
 * Strictly zero-secret and zero-PII: never reads credential files or emits raw OAuth
 * tokens, refresh tokens, API keys, emails, orgIds, or accountUuids.
 */
export async function collectLocalTelemetry(
  options: CollectLocalTelemetryOptions = {},
): Promise<LocalTelemetrySnapshot> {
  const execFile = options.execFile ?? defaultExecFile;
  const fetchFn = options.fetch ?? defaultFetch;
  const homeDir = options.homeDir ?? os.homedir();
  const nowMs = options.nowMs ?? Date.now();
  const windowHours =
    typeof options.windowHours === "number" &&
    Number.isFinite(options.windowHours) &&
    options.windowHours > 0
      ? Math.min(24 * 30, options.windowHours)
      : DEFAULT_WINDOW_HOURS;
  const ollamaBaseUrl = options.ollamaBaseUrl ?? "http://127.0.0.1:11434";
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;

  const [antigravity, claudeProfiles, codex, geminiCli, ollama] = await Promise.all([
    collectAntigravityTelemetry(execFile, homeDir, nowMs, windowHours),
    collectClaudeCodeTelemetry(
      execFile,
      homeDir,
      nowMs,
      windowHours,
      isPidAlive,
      options.claudeConfigDirs,
    ),
    collectCodexTelemetry(execFile, homeDir, nowMs, windowHours),
    collectGeminiCliTelemetry(execFile, homeDir, nowMs, windowHours),
    collectOllamaTelemetry(execFile, fetchFn, ollamaBaseUrl),
  ]);

  const providers: LocalProviderTelemetry[] = [
    antigravity,
    ...claudeProfiles,
    codex,
    geminiCli,
    ollama.provider,
  ];

  // Collect stalled sessions across realpath-deduplicated Claude + Codex roots within homeDir.
  const realHome = await safeRealpathAsync(homeDir);
  const radarRoots: Array<{ tool: "claude" | "codex"; dir: string }> = [];
  const seenRadarReal = new Set<string>();
  for (const cp of claudeProfiles) {
    if (!cp.configDir) continue;
    const realCand = await safeRealpathAsync(cp.configDir);
    const realProj = await safeRealpathAsync(path.join(cp.configDir, "projects"));
    const allowed =
      realProj !== null &&
      (isPathWithinRoot(realProj, realHome) ||
        Boolean(options.claudeConfigDirs && isPathWithinRoot(realProj, realCand)));
    if (allowed && !seenRadarReal.has(realProj)) {
      seenRadarReal.add(realProj);
      radarRoots.push({ tool: "claude", dir: realProj });
    }
  }
  const codexRootDir = path.join(homeDir, ".codex");
  if (await isNonSymlinkDirAsync(codexRootDir)) {
    const codexSessReal = await safeRealpathAsync(path.join(codexRootDir, "sessions"));
    if (
      codexSessReal &&
      isPathWithinRoot(codexSessReal, realHome) &&
      !seenRadarReal.has(codexSessReal)
    ) {
      seenRadarReal.add(codexSessReal);
      radarRoots.push({ tool: "codex", dir: codexSessReal });
    }
  }
  const radar =
    radarRoots.length > 0
      ? await scanStalledSessionsAsync(options.pool ?? [], {
          scanRoots: radarRoots,
          maxAgeMs: windowHours * HOUR_MS,
          nowMs,
        })
      : { scannedAt: new Date(nowMs).toISOString(), scannedFiles: 0, stalledSessions: [] };

  const activeSessions: ActiveSessionRecord[] = [];
  const usageByModel: LocalUsageBreakdown[] = [];
  const rawRepoRows: RepoUsageBreakdown[] = [];
  const advisories: string[] = [];

  for (const p of providers) {
    activeSessions.push(...p.activeSessions);
    usageByModel.push(...p.usage);
    if (Array.isArray(p.usageByRepo) && p.usageByRepo.length > 0) {
      rawRepoRows.push(...p.usageByRepo);
    }
    for (const adv of p.advisories) {
      advisories.push(`[${p.label}] ${scrubSensitiveTelemetryText(adv)}`);
    }
  }

  activeSessions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  usageByModel.sort(
    (a, b) =>
      b.estimatedCostUsd - a.estimatedCostUsd ||
      b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
  );
  const usageByRepo = mergeRepoUsageBreakdowns(rawRepoRows, {
    activeSessions,
    stalledSessions: radar.stalledSessions,
    windowHours,
    homeDir,
  });
  const totalEstimatedCostUsd = round4(
    usageByModel.reduce((sum, item) => sum + item.estimatedCostUsd, 0),
  );

  return {
    capturedAt: new Date(nowMs).toISOString(),
    providers,
    activeSessions,
    stalledSessions: radar.stalledSessions,
    usageByModel,
    usageByRepo,
    totalEstimatedCostUsd,
    ollamaModels: ollama.ollamaModels,
    ollamaLoadedModels: ollama.ollamaLoadedModels,
    advisories,
  };
}

function isCustomApiAccount(account: AccountRecord): boolean {
  if (account.adapterKind === "ollama") return false;
  return (
    account.billingKind === "api_payg" ||
    account.billingKind === "prepaid_credits" ||
    Boolean(account.apiKeyEnvVar) ||
    Boolean(account.apiKeySecretRef) ||
    Boolean(account.baseUrl)
  );
}

/**
 * Synchronizes a live `LocalTelemetrySnapshot` into `HeadraceStore` under cross-process
 * `pool-state` and `auth-state` VaultLocks.
 *
 * - Discovers and upserts authenticated local accounts (Antigravity, Claude Code profiles,
 *   Codex, Gemini CLI, Ollama).
 * - Strictly preserves operator `disabled` flags and never clobbers custom API accounts.
 * - Merges live quota windows via `mergeQuotaSnapshot` and records trajectory samples.
 */
export async function syncLocalTelemetryToPool(
  store: HeadraceStore,
  snapshot: LocalTelemetrySnapshot,
  options: SyncLocalTelemetryOptions = {},
): Promise<SyncLocalTelemetryResult> {
  const parsedCapMs = Date.parse(snapshot.capturedAt);
  const nowMs = options.nowMs ?? (Number.isFinite(parsedCapMs) ? parsedCapMs : Date.now());
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const capturedIso = Number.isFinite(parsedCapMs)
    ? new Date(parsedCapMs).toISOString()
    : new Date(safeNowMs).toISOString();
  const discoverNew = options.discoverNewAccounts !== false;
  const includeUnauthenticated = options.includeUnauthenticated === true;
  const ollamaValidated = validateOllamaBaseUrl(options.ollamaBaseUrl ?? "http://127.0.0.1:11434");
  const ollamaUrl = ollamaValidated.ok ? ollamaValidated.baseUrl : "http://127.0.0.1:11434";

  store.initDirs();

  const addedAccountIds: string[] = [];
  const updatedAccountIds: string[] = [];
  const skippedAccountIds: string[] = [];
  let cleanDiskPool: AccountRecord[] = [];
  const syncedTelemetryByAccountId = new Map<
    string,
    { authenticated: boolean; quota?: QuotaSnapshot }
  >();

  // Phase 1: Merge ONLY durable account configuration + quota snapshots onto `pool.json` under
  // `pool-state` lock. NEVER hydrate transient runtime lockouts (`throttled_burst`, `circuit_open`,
  // `cooldownUntil`, `unsupportedModels`) from `auth-state.json` before `store.savePool()`.
  await withVaultLock(
    store.locksDir,
    "pool-state",
    async () => {
      const pool = store.loadPool();

      for (const telemetry of snapshot.providers) {
        let safeId: string;
        try {
          safeId = assertSafeAccountId(telemetry.accountId);
        } catch {
          skippedAccountIds.push(telemetry.accountId);
          continue;
        }

        const safeConfigDir = telemetry.configDir
          ? (() => {
              try {
                return assertSafeConfigDir(telemetry.configDir);
              } catch {
                return undefined;
              }
            })()
          : undefined;

        const safePlanGroup = normalizePlanGroup(telemetry.planGroup);

        const existing = pool.find(
          (a) =>
            a.id === safeId ||
            (!isCustomApiAccount(a) &&
              a.provider === telemetry.provider &&
              a.adapterKind === telemetry.adapterKind &&
              (safeConfigDir
                ? a.configDir === safeConfigDir
                : telemetry.useHostHome === true && a.useHostHome === true)),
        );

        const incomingSnapshot: QuotaSnapshot = {
          capturedAt: capturedIso,
          source: "local_telemetry",
          windows: telemetry.windows.map((w) => ({ ...w })),
        };

        if (existing) {
          // Never clobber custom API / PAYG accounts even if IDs collided.
          if (isCustomApiAccount(existing)) {
            skippedAccountIds.push(existing.id);
            continue;
          }

          if (telemetry.models.length > 0) {
            existing.models = [...new Set([...telemetry.models, ...existing.models])];
          }
          if (telemetry.quotaPools && Object.keys(telemetry.quotaPools).length > 0) {
            existing.quotaPools = {
              ...telemetry.quotaPools,
              ...(existing.quotaPools ?? {}),
            };
          }
          if (safeConfigDir && !existing.configDir) {
            existing.configDir = safeConfigDir;
          }
          if (telemetry.useHostHome !== undefined && existing.useHostHome === undefined) {
            existing.useHostHome = telemetry.useHostHome;
          }
          if (
            telemetry.planTier &&
            (!existing.planName || existing.planName === "local-subscription")
          ) {
            existing.planName = telemetry.planTier;
          }
          if (safePlanGroup) {
            existing.planGroup = safePlanGroup;
          }
          if (telemetry.loginExpiresAt) {
            const newExp = Date.parse(telemetry.loginExpiresAt);
            const curExp = existing.tokenExpiresAt ? Date.parse(existing.tokenExpiresAt) : 0;
            if (Number.isFinite(newExp) && newExp > curExp) {
              existing.tokenExpiresAt = telemetry.loginExpiresAt;
            }
          }
          if (telemetry.windows.length > 0) {
            existing.quota = mergeQuotaSnapshot(existing.quota, incomingSnapshot);
          }
          existing.lastProbedAt = snapshot.capturedAt;

          // Recover previously unauthenticated disk entries without baking runtime lockouts.
          if (existing.health === "auth_expired" && telemetry.authenticated) {
            existing.health = "healthy";
            existing.lastHealthMessage = "Recovered via live local telemetry probe.";
          }

          syncedTelemetryByAccountId.set(existing.id, {
            authenticated: telemetry.authenticated,
            ...(telemetry.windows.length > 0 ? { quota: incomingSnapshot } : {}),
          });
          updatedAccountIds.push(existing.id);
          continue;
        }

        if (!discoverNew) {
          skippedAccountIds.push(safeId);
          continue;
        }
        const readyToDiscover =
          (telemetry.authenticated || includeUnauthenticated) &&
          (telemetry.models.length > 0 || telemetry.windows.length > 0);
        if (!readyToDiscover) {
          skippedAccountIds.push(safeId);
          continue;
        }

        const isLocalOllama = telemetry.provider === "local";
        const newAccount: AccountRecord = {
          id: safeId,
          label: telemetry.label,
          provider: telemetry.provider,
          planName:
            telemetry.planTier ??
            telemetry.subscriptionType ??
            (isLocalOllama ? "ollama-local" : "local-subscription"),
          ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
          billingKind: isLocalOllama ? "local_free" : "subscription",
          adapterKind: telemetry.adapterKind,
          ...(isLocalOllama ? { baseUrl: ollamaUrl } : {}),
          ...(safeConfigDir ? { configDir: safeConfigDir } : {}),
          ...(telemetry.useHostHome ? { useHostHome: true } : {}),
          ...(telemetry.quotaPools ? { quotaPools: telemetry.quotaPools } : {}),
          models: [...telemetry.models],
          maxConcurrency: isLocalOllama ? 4 : 2,
          activeTasks: 0,
          zeroDataRetention: isLocalOllama,
          allowedTrustTiers: isLocalOllama
            ? ["public", "private", "regulated"]
            : ["public", "private"],
          health: telemetry.authenticated ? "healthy" : "auth_expired",
          reliabilityScore: 0.98,
          ...(telemetry.loginExpiresAt ? { tokenExpiresAt: telemetry.loginExpiresAt } : {}),
          lastProbedAt: snapshot.capturedAt,
          quota: incomingSnapshot,
        };

        pool.push(newAccount);
        syncedTelemetryByAccountId.set(newAccount.id, {
          authenticated: telemetry.authenticated,
          ...(newAccount.quota.windows.length > 0 ? { quota: incomingSnapshot } : {}),
        });
        addedAccountIds.push(newAccount.id);
      }

      store.savePool(pool);
      cleanDiskPool = structuredClone(pool);
    },
    { timeoutMs: 5_000 },
  );

  // Phase 2: After releasing `pool-state`, merge telemetry quota snapshots and auth recovery
  // into `auth-state.json` using an isolated scratch broker & trajectory tracker so live
  // in-memory AuthBroker counters, dirty sets, and trajectory rings are never overwritten.
  const effectiveSnapshotMs = Number.isFinite(parsedCapMs) ? parsedCapMs : safeNowMs;
  const scratchBroker = new AuthBroker({ lockDir: store.locksDir });
  const scratchTracker = new QuotaTrajectoryTracker();
  const hydratedPool = structuredClone(cleanDiskPool);
  scratchBroker.loadFromStore(store, hydratedPool, scratchTracker, safeNowMs);

  const authenticatedAccountIds: string[] = [];
  for (const acc of hydratedPool) {
    const syncInfo = syncedTelemetryByAccountId.get(acc.id);
    if (!syncInfo) continue;
    if (syncInfo.authenticated) {
      authenticatedAccountIds.push(acc.id);
    }
    if (syncInfo.quota && syncInfo.quota.windows.length > 0) {
      acc.quota = mergeQuotaSnapshot(acc.quota, syncInfo.quota);
      scratchTracker.recordSnapshot(acc.id, acc.quota, safeNowMs);
      // Additively record onto caller's live trajectoryTracker without wiping existing samples.
      options.trajectoryTracker?.recordSnapshot(acc.id, acc.quota, safeNowMs);
    }
    // Preserve operator `disabled` unconditionally; only recover persisted `auth_expired`
    // when no strictly newer auth failure was recorded after the telemetry snapshot was captured.
    if (
      acc.health === "auth_expired" &&
      syncInfo.authenticated &&
      scratchBroker.getAccountStateUpdatedAtMs(acc.id) <= effectiveSnapshotMs
    ) {
      acc.health = "healthy";
      acc.cooldownUntil = undefined;
      acc.lastHealthMessage = "Recovered via live local telemetry probe.";
      scratchBroker.markAccountMutated(acc.id, effectiveSnapshotMs);
    }
  }

  await scratchBroker.saveToStore(store, hydratedPool, scratchTracker, safeNowMs);

  return {
    syncedAt: new Date(safeNowMs).toISOString(),
    addedAccountIds,
    updatedAccountIds,
    authenticatedAccountIds,
    skippedAccountIds,
    totalPoolAccounts: hydratedPool.length,
    accounts: hydratedPool,
  };
}

// ============================================================================
// Host Infrastructure Health Collector
// ============================================================================

async function detectDarwinAvailableMemoryMb(
  execFile: ExecFileFn,
  totalMemoryMb: number,
): Promise<number | null> {
  const res = await execFile("vm_stat", [], { timeout: 3_000 }).catch(() => null);
  if (!res?.stdout) return null;
  const pageSizeMatch = /page size of (\d+) bytes/i.exec(res.stdout);
  const pageSize = pageSizeMatch?.[1] ? Number(pageSizeMatch[1]) : 4096;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  const parsePages = (label: string): number => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.?`, "mi").exec(res.stdout);
    const val = m?.[1] ? Number(m[1]) : 0;
    return Number.isFinite(val) && val > 0 ? val : 0;
  };

  const freePages = parsePages("Pages free");
  const inactivePages = parsePages("Pages inactive");
  const speculativePages = parsePages("Pages speculative");
  const purgeablePages = parsePages("Pages purgeable");
  const availablePages = freePages + inactivePages + speculativePages + purgeablePages;
  if (availablePages <= 0) return null;

  const availableMb = Math.round((availablePages * pageSize) / (1024 * 1024));
  return Math.max(0, Math.min(totalMemoryMb, availableMb));
}

async function collectDefaultHostHeadroom(
  execFile: ExecFileFn,
  platform: NodeJS.Platform,
): Promise<HostHeadroomSnapshot> {
  const totalMemoryMb = Math.round(os.totalmem() / (1024 * 1024));
  let freeMemoryMb = Math.round(os.freemem() / (1024 * 1024));
  if (platform === "darwin") {
    const darwinAvailMb = await detectDarwinAvailableMemoryMb(execFile, totalMemoryMb);
    if (darwinAvailMb !== null) {
      freeMemoryMb = darwinAvailMb;
    }
  }
  const usedMemoryPercent =
    totalMemoryMb > 0 ? round4(((totalMemoryMb - freeMemoryMb) / totalMemoryMb) * 100) : 0;
  const cpuCount = os.cpus().length || 1;
  const loadAvg1m = round4(os.loadavg()[0] ?? 0);

  let diskTotalGb: number | undefined;
  let diskAvailableGb: number | undefined;
  let diskUsedPercent: number | undefined;

  // On macOS APFS, `df -Pk /` measures the read-only system snapshot (~14%) while real
  // user storage lives on `/System/Volumes/Data`. Prefer Data volume and compute used %
  // directly from (total - available) / total to reflect true available capacity.
  let dfRes: { stdout: string; stderr: string } | null = null;
  if (platform === "darwin") {
    dfRes = await execFile("df", ["-Pk", "/System/Volumes/Data"], { timeout: 3_000 }).catch(
      () => null,
    );
  }
  if (!dfRes?.stdout) {
    dfRes = await execFile("df", ["-Pk", "/"], { timeout: 3_000 }).catch(() => null);
  }
  if (dfRes?.stdout) {
    const lines = dfRes.stdout.trim().split("\n");
    const dataLine = lines[lines.length - 1]?.trim();
    if (dataLine) {
      const cols = dataLine.split(/\s+/);
      const totalKb = Number(cols[1]);
      const availKb = Number(cols[3]);
      const pctStr = cols[4]?.replace("%", "");
      const pct = pctStr !== undefined ? Number(pctStr) : Number.NaN;
      if (Number.isFinite(totalKb) && totalKb > 0) {
        diskTotalGb = round4(totalKb / (1024 * 1024));
      }
      if (Number.isFinite(availKb) && availKb >= 0) {
        diskAvailableGb = round4(availKb / (1024 * 1024));
      }
      if (Number.isFinite(totalKb) && totalKb > 0 && Number.isFinite(availKb) && availKb >= 0) {
        diskUsedPercent = round4(Math.max(0, Math.min(100, ((totalKb - availKb) / totalKb) * 100)));
      } else if (Number.isFinite(pct) && pct >= 0) {
        diskUsedPercent = pct;
      }
    }
  }

  let swapTotalMb: number | undefined;
  let swapUsedMb: number | undefined;
  if (platform === "darwin") {
    const swapRes = await execFile("sysctl", ["-n", "vm.swapusage"], { timeout: 3_000 }).catch(
      () => null,
    );
    if (swapRes?.stdout) {
      const totalM = /total\s*=\s*([\d.]+)([MG])/i.exec(swapRes.stdout);
      const usedM = /used\s*=\s*([\d.]+)([MG])/i.exec(swapRes.stdout);
      if (totalM?.[1] && totalM[2]) {
        const val = Number(totalM[1]);
        if (Number.isFinite(val)) {
          swapTotalMb = Math.round(totalM[2].toUpperCase() === "G" ? val * 1024 : val);
        }
      }
      if (usedM?.[1] && usedM[2]) {
        const val = Number(usedM[1]);
        if (Number.isFinite(val)) {
          swapUsedMb = Math.round(usedM[2].toUpperCase() === "G" ? val * 1024 : val);
        }
      }
    }
  }

  return {
    platform,
    arch: os.arch(),
    cpuCount,
    loadAvg1m,
    totalMemoryMb,
    freeMemoryMb,
    usedMemoryPercent,
    ...(diskTotalGb !== undefined ? { diskTotalGb } : {}),
    ...(diskAvailableGb !== undefined ? { diskAvailableGb } : {}),
    ...(diskUsedPercent !== undefined ? { diskUsedPercent } : {}),
    ...(swapUsedMb !== undefined ? { swapUsedMb } : {}),
    ...(swapTotalMb !== undefined ? { swapTotalMb } : {}),
  };
}

/**
 * Probes local host infrastructure health: installed AI CLIs (`agy`, `claude`, `codex`,
 * `gemini`, `ollama`), `agswitch current`, `work-radar`, `agent-sync doctor`,
 * LaunchAgent `com.headrace.gateway`, and host RAM/disk/swap headroom.
 */
export async function collectHostInfraHealth(
  options: CollectHostInfraOptions = {},
): Promise<HostInfraHealthSnapshot> {
  const execFile = options.execFile ?? defaultExecFile;
  const nowMs = options.nowMs ?? Date.now();
  const platform = options.platform ?? os.platform();

  const cliNames = ["agy", "claude", "codex", "gemini", "ollama"] as const;

  const [cliChecks, agswitchCheck, workRadarCheck, agentSyncCheck, launchAgentCheck, hostHeadroom] =
    await Promise.all([
      Promise.all(
        cliNames.map(async (cli): Promise<HostInfraCheck> => {
          try {
            const res = await execFile(cli, ["--version"], { timeout: CLI_VERSION_TIMEOUT_MS });
            const firstLine = scrubSensitiveTelemetryText(
              (res.stdout || res.stderr).split("\n").find((l) => l.trim().length > 0) ??
                "installed",
            ).slice(0, 80);
            return {
              name: `cli:${cli}`,
              category: "cli",
              status: "ok",
              summary: `${cli} available (${firstLine || "installed"})`,
            };
          } catch (err) {
            const e = err as ExecErrorLike;
            if (e?.code === "ENOENT") {
              return {
                name: `cli:${cli}`,
                category: "cli",
                status: "missing",
                summary: `${cli} CLI not installed on PATH.`,
              };
            }
            return {
              name: `cli:${cli}`,
              category: "cli",
              status: "warn",
              summary: `${cli} check failed: ${formatProbeErrorAdvisory(e, 80)}`,
            };
          }
        }),
      ),
      // agswitch current (email scrubbed!)
      (async (): Promise<HostInfraCheck> => {
        try {
          const res = await execFile("agswitch", ["current"], { timeout: 3_500 });
          const cleaned = scrubSensitiveTelemetryText(res.stdout);
          const profileToken = cleaned.split(/\s+/)[0] || "active";
          return {
            name: "agswitch",
            category: "account_switch",
            status: "ok",
            summary: `Active agswitch profile: ${profileToken}`,
            details: { profile: profileToken },
          };
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          if (e?.code === "ENOENT") {
            return {
              name: "agswitch",
              category: "account_switch",
              status: "missing",
              summary: "agswitch CLI not installed.",
            };
          }
          return {
            name: "agswitch",
            category: "account_switch",
            status: "warn",
            summary: `agswitch status unavailable: ${scrubSensitiveTelemetryText(e?.message ?? "error").slice(0, 80)}`,
          };
        }
      })(),
      // work-radar status --needs-attention --json
      (async (): Promise<HostInfraCheck> => {
        try {
          const res = await execFile("work-radar", ["status", "--needs-attention", "--json"], {
            timeout: 20_000,
          });
          try {
            const parsed = JSON.parse(res.stdout) as unknown;
            let needsAttentionCount = 0;
            const details: Record<string, unknown> = {};
            const breakdownParts: string[] = [];

            if (Array.isArray(parsed)) {
              needsAttentionCount = parsed.length;
            } else if (parsed && typeof parsed === "object") {
              const obj = parsed as Record<string, unknown>;
              const counts =
                obj.counts && typeof obj.counts === "object" && !Array.isArray(obj.counts)
                  ? (obj.counts as Record<string, unknown>)
                  : undefined;

              if (
                counts &&
                typeof counts.worktrees === "number" &&
                Number.isFinite(counts.worktrees)
              ) {
                needsAttentionCount = Math.max(0, Math.floor(counts.worktrees));
              } else if (Array.isArray(obj.repos)) {
                let sum = 0;
                for (const repo of obj.repos) {
                  if (
                    repo &&
                    typeof repo === "object" &&
                    Array.isArray((repo as { worktrees?: unknown }).worktrees)
                  ) {
                    sum += (repo as { worktrees: unknown[] }).worktrees.length;
                  }
                }
                needsAttentionCount = sum;
              } else if (Array.isArray(obj.worktrees)) {
                needsAttentionCount = obj.worktrees.length;
              } else if (Array.isArray(obj.items)) {
                needsAttentionCount = obj.items.length;
              }

              if (counts) {
                if (typeof counts.repos === "number" && Number.isFinite(counts.repos)) {
                  details.repos = Math.max(0, Math.floor(counts.repos));
                }
                const needsMerge = nonNegInt(counts.NEEDS_MERGE);
                const dirty = nonNegInt(counts.DIRTY_UNCOMMITTED);
                const broken = nonNegInt(counts.BROKEN_GITDIR);
                if (needsMerge > 0) {
                  details.needsMerge = needsMerge;
                  breakdownParts.push(`${needsMerge} unmerged`);
                }
                if (dirty > 0) {
                  details.dirtyUncommitted = dirty;
                  breakdownParts.push(`${dirty} dirty`);
                }
                if (broken > 0) {
                  details.brokenGitdir = broken;
                  breakdownParts.push(`${broken} broken`);
                }
              }
            }

            details.needsAttentionCount = needsAttentionCount;
            const breakdownSuffix =
              breakdownParts.length > 0
                ? ` (${breakdownParts.join(", ")})`
                : " (dirty/unmerged/broken)";
            return {
              name: "work-radar",
              category: "worktrees",
              status: needsAttentionCount > 0 ? "warn" : "ok",
              summary:
                needsAttentionCount > 0
                  ? `${needsAttentionCount} worktree(s) need attention${breakdownSuffix}.`
                  : "All tracked git worktrees are clean.",
              details,
            };
          } catch {
            const cleaned = redactLocalPathsInTelemetryText(res.stdout).slice(0, 120);
            return {
              name: "work-radar",
              category: "worktrees",
              status: "ok",
              summary: cleaned || "work-radar responded cleanly.",
            };
          }
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          if (e?.code === "ENOENT") {
            return {
              name: "work-radar",
              category: "worktrees",
              status: "missing",
              summary: "work-radar CLI not installed.",
            };
          }
          return {
            name: "work-radar",
            category: "worktrees",
            status: "warn",
            summary: `work-radar check failed: ${redactLocalPathsInTelemetryText(e?.message ?? "error").slice(0, 80)}`,
          };
        }
      })(),
      // agent-sync doctor
      (async (): Promise<HostInfraCheck> => {
        try {
          const res = await execFile("agent-sync", ["doctor"], { timeout: 5_000 });
          const text = `${res.stdout}\n${res.stderr}`;
          const okCount = (text.match(/\[OK\]/gi) ?? []).length;
          const warnCount = (text.match(/\[WARN(?:ING)?\]/gi) ?? []).length;
          const failCount = (text.match(/\[(?:FAIL|ERROR)\]/gi) ?? []).length;
          const status = failCount > 0 ? "error" : warnCount > 0 ? "warn" : "ok";
          return {
            name: "agent-sync",
            category: "sync",
            status,
            summary: `agent-sync doctor: ${okCount} OK, ${warnCount} warn, ${failCount} fail.`,
            details: { okCount, warnCount, failCount },
          };
        } catch (err) {
          const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
          if (e?.code === "ENOENT") {
            return {
              name: "agent-sync",
              category: "sync",
              status: "missing",
              summary: "agent-sync CLI not installed.",
            };
          }
          return {
            name: "agent-sync",
            category: "sync",
            status: "error",
            summary: `agent-sync doctor reported issues: ${redactLocalPathsInTelemetryText(e?.message ?? "failed").slice(0, 100)}`,
          };
        }
      })(),
      // LaunchAgent com.headrace.gateway
      (async (): Promise<HostInfraCheck> => {
        if (platform !== "darwin") {
          return {
            name: "launchd:com.headrace.gateway",
            category: "daemon",
            status: "missing",
            summary: `macOS LaunchAgent check skipped on ${platform}.`,
          };
        }
        try {
          const res = await execFile("launchctl", ["list", "com.headrace.gateway"], {
            timeout: 3_000,
          });
          const pidMatch = /"PID"\s*=\s*(\d+)/.exec(res.stdout);
          const exitMatch = /"LastExitStatus"\s*=\s*(-?\d+)/.exec(res.stdout);
          const pid = pidMatch?.[1] ? Number(pidMatch[1]) : undefined;
          const lastExitStatus = exitMatch?.[1] ? Number(exitMatch[1]) : undefined;
          if (pid && pid > 0) {
            return {
              name: "launchd:com.headrace.gateway",
              category: "daemon",
              status: "ok",
              summary: `LaunchAgent com.headrace.gateway running (PID ${pid}).`,
              details: { pid, ...(lastExitStatus !== undefined ? { lastExitStatus } : {}) },
            };
          }
          return {
            name: "launchd:com.headrace.gateway",
            category: "daemon",
            status: "warn",
            summary: "LaunchAgent com.headrace.gateway loaded but not running.",
            details: { ...(lastExitStatus !== undefined ? { lastExitStatus } : {}) },
          };
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          return {
            name: "launchd:com.headrace.gateway",
            category: "daemon",
            status: "missing",
            summary:
              e?.code === "ENOENT"
                ? "launchctl not available."
                : "LaunchAgent com.headrace.gateway not installed/loaded.",
          };
        }
      })(),
      options.getHostHeadroom
        ? options.getHostHeadroom()
        : collectDefaultHostHeadroom(execFile, platform),
    ]);

  const swapUsedPct =
    hostHeadroom.swapTotalMb !== undefined &&
    hostHeadroom.swapTotalMb > 0 &&
    hostHeadroom.swapUsedMb !== undefined
      ? round4(
          Math.max(0, Math.min(100, (hostHeadroom.swapUsedMb / hostHeadroom.swapTotalMb) * 100)),
        )
      : undefined;
  const diskFreePct =
    hostHeadroom.diskTotalGb !== undefined &&
    hostHeadroom.diskTotalGb > 0 &&
    hostHeadroom.diskAvailableGb !== undefined
      ? round4(
          Math.max(
            0,
            Math.min(100, (hostHeadroom.diskAvailableGb / hostHeadroom.diskTotalGb) * 100),
          ),
        )
      : hostHeadroom.diskUsedPercent !== undefined
        ? round4(Math.max(0, Math.min(100, 100 - hostHeadroom.diskUsedPercent)))
        : undefined;
  const memFreePct =
    hostHeadroom.totalMemoryMb > 0
      ? round4(
          Math.max(
            0,
            Math.min(100, (hostHeadroom.freeMemoryMb / hostHeadroom.totalMemoryMb) * 100),
          ),
        )
      : round4(Math.max(0, Math.min(100, 100 - hostHeadroom.usedMemoryPercent)));

  let resourceStatus: HostInfraCheck["status"] = "ok";
  if (
    (hostHeadroom.diskUsedPercent !== undefined && hostHeadroom.diskUsedPercent >= 95) ||
    (hostHeadroom.diskAvailableGb !== undefined && hostHeadroom.diskAvailableGb < 2)
  ) {
    resourceStatus = "error";
  } else if (
    (hostHeadroom.diskUsedPercent !== undefined && hostHeadroom.diskUsedPercent >= 85) ||
    (diskFreePct !== undefined && diskFreePct <= 10) ||
    memFreePct <= 15 ||
    hostHeadroom.usedMemoryPercent >= 85 ||
    (swapUsedPct !== undefined && swapUsedPct >= 85)
  ) {
    resourceStatus = "warn";
  }

  const diskNote =
    hostHeadroom.diskAvailableGb !== undefined && hostHeadroom.diskUsedPercent !== undefined
      ? `, disk ${hostHeadroom.diskAvailableGb.toFixed(1)} GB free (${hostHeadroom.diskUsedPercent.toFixed(1)}% used)`
      : "";
  const swapNote =
    hostHeadroom.swapUsedMb !== undefined && hostHeadroom.swapTotalMb !== undefined
      ? `, swap ${hostHeadroom.swapUsedMb}/${hostHeadroom.swapTotalMb} MB${swapUsedPct !== undefined ? ` (${swapUsedPct.toFixed(1)}% used)` : ""}`
      : "";
  const resourceCheck: HostInfraCheck = {
    name: "host-headroom",
    category: "resources",
    status: resourceStatus,
    summary: `RAM ${hostHeadroom.freeMemoryMb}/${hostHeadroom.totalMemoryMb} MB free (${hostHeadroom.usedMemoryPercent.toFixed(1)}% used)${diskNote}${swapNote}`,
    details: { ...hostHeadroom },
  };

  const checks: HostInfraCheck[] = [
    ...cliChecks,
    agswitchCheck,
    workRadarCheck,
    agentSyncCheck,
    launchAgentCheck,
    resourceCheck,
  ];

  const anyError = checks.some((c) => c.status === "error");
  const installedCliCount = cliChecks.filter((c) => c.status === "ok").length;
  const anyWarn = checks.some((c) => c.status === "warn") || installedCliCount === 0;
  const overallStatus: HostInfraHealthSnapshot["overallStatus"] = anyError
    ? "error"
    : anyWarn
      ? "warn"
      : "ok";

  return {
    capturedAt: new Date(nowMs).toISOString(),
    overallStatus,
    checks,
    hostHeadroom,
  };
}
