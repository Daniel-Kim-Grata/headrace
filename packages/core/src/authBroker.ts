import { randomUUID } from "node:crypto";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { normalizePoolId, parseQuotaWindowKey, quotaWindowKey } from "./quotaWindow.js";
import type { HeadraceStore } from "./store.js";
import { type QuotaTrajectoryTracker, mergeTrajectoryHistories } from "./trajectory.js";
import type {
  AccountAuthDiagnostics,
  AccountHealthState,
  AccountRecord,
  AuthErrorSignal,
  ErrorClass,
  FailoverAction,
  HandoffCheckpoint,
  PersistedAccountAuthState,
  PersistedAuthState,
  PersistedProviderOutageEvent,
  ProviderKind,
  QuotaSnapshot,
  QuotaTrajectoryKey,
  QuotaWindow,
  QuotaWindowKind,
} from "./types.js";
import {
  type VaultLockHandle,
  type VaultLockOptions,
  VaultLockTimeoutError,
  acquireVaultLock,
  withVaultLock,
} from "./vaultLock.js";

const MIN_COOLDOWN_MS = 1_000;
const MAX_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_BURST_COOLDOWN_MS = 15 * 60 * 1000;
const DEFAULT_WEEKLY_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_SESSION_WAIT_MS = 6 * 60 * 60 * 1000;
const MAX_DATED_WAIT_MS = 40 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const JUST_PASSED_MS = 5 * 60 * 1000;
const CIRCUIT_OPEN_COOLDOWN_MS = 5 * 60 * 1000;
const CIRCUIT_FAILURE_THRESHOLD = 4;
const PROVIDER_OUTAGE_WINDOW_MS = 60_000;
const PROACTIVE_REFRESH_FRACTION = 0.7;

function looksLikeModelUnsupported(text: string): boolean {
  return (
    text.includes("model_not_found") ||
    text.includes("unsupported model") ||
    text.includes("does not have access to model") ||
    text.includes("model is not supported")
  );
}

function looksLikeWeeklyOrBillingLimit(
  text: string,
  windowKind: AuthErrorSignal["windowKind"],
): boolean {
  return (
    windowKind === "weekly" ||
    windowKind === "monthly" ||
    windowKind === "credits" ||
    text.includes("weekly") ||
    text.includes("monthly") ||
    text.includes("spend limit") ||
    text.includes("shared budget") ||
    text.includes("insufficient_quota") ||
    text.includes("credit balance") ||
    /\bout of (?:usage credits|extra usage)\b/.test(text)
  );
}

/** The prompt itself is too large: no other account will accept it either. */
export function looksLikeContextOverflow(text: string): boolean {
  return (
    text.includes("context_length_exceeded") ||
    text.includes("maximum context length") ||
    text.includes("prompt is too long") ||
    text.includes("input is too long") ||
    text.includes("exceeds the available context size") ||
    text.includes("exceeds the maximum number of tokens") ||
    text.includes("context limit reached") ||
    text.includes("ran out of room in the model's context window")
  );
}

/** The provider refused this prompt's content, which says nothing about the account's login. */
function looksLikeContentRefusal(text: string): boolean {
  // "Your account has been flagged" is about the account after all.
  if (/\b(?:account|organi[sz]ation|api key)\b/.test(text)) return false;
  return /\b(?:moderation|guardrails?|flagged|content[ _]policy|content[ _]filter)\b/.test(text);
}

/**
 * Reads the wait out of CLI limit messages, which carry no HTTP headers: a trailing
 * `|<unix seconds>`, "try again in 3 days 4 hours", or "resets Jan 3, 9am (Europe/Paris)".
 */
export function parseLimitRetryAfterMs(message: string, nowMs: number): number | undefined {
  const epoch = /\|(\d{10})\b/.exec(message);
  if (epoch?.[1]) {
    const delta = Number(epoch[1]) * 1000 - nowMs;
    return delta > 0 ? delta : undefined;
  }
  const relative =
    /\btry again in ((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?)[\s,]*(?:and\s+)?)+)/i.exec(
      message,
    );
  if (!relative?.[1]) return parseResetClockMs(message, nowMs);
  let total = 0;
  for (const [, amount, unit] of relative[1].matchAll(/(\d+)\s*(d|h|m)/gi)) {
    const unitMs = { d: 86_400_000, h: 3_600_000, m: 60_000 }[(unit ?? "m").toLowerCase()] ?? 0;
    total += Number(amount) * unitMs;
  }
  return total > 0 ? total : undefined;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Epoch ms of a wall-clock time in a time zone. Out-of-range days and hours roll over. */
function zonedTimeMs(
  zone: string,
  [year, month, day, hour, minute]: [number, number, number, number, number],
): number {
  const wallAsUtc = Date.UTC(year, month, day, hour, minute);
  let ms = wallAsUtc;
  // The second pass corrects a first guess that fell on the other side of a clock change.
  for (let i = 0; i < 2; i += 1) ms = wallAsUtc - (wallClockAsUtcMs(zone, ms) - ms);
  return ms;
}

function wallClockAsUtcMs(zone: string, ms: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(ms);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
}

/**
 * Reads "resets 3:45pm", "resets Jan 3, 9am" or "try again at Jan 3rd, 2027 9:00 AM". Without a
 * zone in brackets the time is this machine's, where the CLI runs. Undefined when the result is
 * not plausible.
 */
function parseResetClockMs(message: string, nowMs: number): number | undefined {
  // "Try again later. Your limit resets Jan 3" names its time in the second part.
  const text = message.replace(/\btry again later\b/gi, "");
  const match =
    /\b(resets|try again) (?:at |on )?(?:([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?\b(?:,? (\d{4})\b)?(?:,? at|,)? ?)?(?:(\d{1,2})(?::(\d{2}))? ?([ap])m\b)?(?: ?\(([\w/+-]+)\))?/i.exec(
      text,
    );
  if (!match) return undefined;
  const [, verb, monthName, dayText, yearText, hourText, minuteText, half, zoneText] = match;
  if (!monthName && !hourText) return undefined;
  try {
    const zone = zoneText ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
    const now = new Date(wallClockAsUtcMs(zone, nowMs));
    const thisYear = now.getUTCFullYear();
    const hour = hourText ? (Number(hourText) % 12) + (half?.toLowerCase() === "p" ? 12 : 0) : 24;
    const waitUntil = (year: number, month: number, day: number) =>
      zonedTimeMs(zone, [year, month, day, hour, Number(minuteText ?? 0)]) - nowMs;

    if (monthName) {
      const month = MONTHS.indexOf(monthName.toLowerCase());
      if (month < 0) return undefined;
      const year = yearText ? Number(yearText) : thisYear;
      let wait = waitUntil(year, month, Number(dayText));
      if (wait <= 0 && !yearText) wait = waitUntil(year + 1, month, Number(dayText));
      // A date far ahead is one that has just passed.
      return wait > 0 && wait <= MAX_DATED_WAIT_MS ? wait : undefined;
    }

    const today = waitUntil(thisYear, now.getUTCMonth(), now.getUTCDate());
    // Codex prints a bare time only for today.
    if (verb?.toLowerCase() === "try again") return today > 0 ? today : undefined;
    const wait = today > 0 ? today : waitUntil(thisYear, now.getUTCMonth(), now.getUTCDate() + 1);
    // The clock shows whole minutes, so a reset that is due now can look a day away.
    const longest = isLongLimit(message) ? DAY_MS - JUST_PASSED_MS : MAX_SESSION_WAIT_MS;
    return wait <= longest ? wait : undefined;
  } catch {
    return undefined; // Not a time zone.
  }
}

/** A session limit lasts five hours. A longer wait for one means a wrong zone or a stale time. */
function isLongLimit(message: string): boolean {
  return /\b(?:day|daily|week|weekly|month|monthly)\b/i.test(message);
}

/**
 * Classifies upstream provider errors using HTTP status precedence first so
 * echoed user prompt substrings inside 400 error bodies cannot corrupt account state.
 */
export function classifyProviderError(signal: AuthErrorSignal): ErrorClass {
  const status = signal.httpStatus;
  const text = `${signal.code ?? ""} ${signal.message}`.toLowerCase();

  // 0. Local conditions come only from the adapter-set `localCode`, never from the
  //    upstream-controlled `code`, so a provider cannot dodge penalties by echoing them.
  if (signal.localCode === "account_misconfigured") {
    return "account_misconfigured";
  }
  if (signal.localCode === "empty_response") {
    return "empty_response";
  }

  // 1. Explicit HTTP status classes take strict precedence.
  if (status === 401) {
    return "auth_expired";
  }

  if (status === 429) {
    return looksLikeWeeklyOrBillingLimit(text, signal.windowKind)
      ? "rate_limit_weekly"
      : "rate_limit_burst";
  }

  if (status === 400 || status === 422) {
    return looksLikeModelUnsupported(text) ? "model_unsupported" : "invalid_request";
  }

  if (status === 403) {
    if (looksLikeModelUnsupported(text)) return "model_unsupported";
    if (looksLikeWeeklyOrBillingLimit(text, signal.windowKind)) return "rate_limit_weekly";
    // One blocked prompt must not sign an API account out until someone resets it by hand.
    if (looksLikeContentRefusal(text)) return "invalid_request";
    return "auth_expired";
  }

  // llama.cpp answers 500 and OpenRouter 404 when a model cannot read an image. Its text answers
  // are fine, so the account and the model stay in rotation.
  if ((status === 404 || status === 500) && text.includes("image input")) {
    return "invalid_request";
  }

  if (status === 404 && (looksLikeModelUnsupported(text) || text.includes("model"))) {
    return "model_unsupported";
  }

  if (status === 529 || status === 503 || status === 502 || status === 500 || status === 504) {
    return "provider_outage";
  }

  // 2. Fallback classification for CLI RPC / transport errors without HTTP status.
  if (
    text.includes("invalid_grant") ||
    text.includes("token expired") ||
    text.includes("unauthorized") ||
    text.includes("re-authenticate") ||
    text.includes("session expired") ||
    text.includes("sign in") ||
    text.includes("invalid_api_key") ||
    text.includes("not logged in") ||
    text.includes("not authenticated") ||
    text.includes("authentication required") ||
    text.includes("login required") ||
    text.includes("signed out") ||
    text.includes("please run /login") ||
    text.includes("login expired") ||
    text.includes("invalid api key") ||
    text.includes("invalid authentication credentials") ||
    text.includes("oauth token revoked") ||
    text.includes("run `codex login`") ||
    text.includes("please set an auth method")
  ) {
    return "auth_expired";
  }

  // Checked before limits: "context limit reached" is about the prompt, not the plan.
  if (looksLikeContextOverflow(text)) {
    return "invalid_request";
  }

  // Claude Code says this when the service is busy. It is not about the account's plan.
  if (text.includes("not your usage limit")) {
    return "provider_outage";
  }

  if (
    text.includes("rate_limit") ||
    text.includes("rate limit") ||
    text.includes("usage limit") ||
    text.includes("spend limit") ||
    /\bhit your (?:[\w'-]+ ){0,4}(?:limit|budget)\b/.test(text) ||
    /\b(?:\d+-hour|session|daily|weekly|monthly|opus|sonnet) limit reached\b/.test(text) ||
    /\bout of (?:usage credits|extra usage)\b/.test(text) ||
    text.includes("credit balance") ||
    text.includes("quota exceeded") ||
    text.includes("insufficient_quota") ||
    text.includes("too many requests")
  ) {
    return looksLikeWeeklyOrBillingLimit(text, signal.windowKind)
      ? "rate_limit_weekly"
      : "rate_limit_burst";
  }

  if (looksLikeModelUnsupported(text)) {
    return "model_unsupported";
  }

  if (text.includes("invalid_request")) {
    return "invalid_request";
  }

  if (
    text.includes("econnreset") ||
    text.includes("etimedout") ||
    text.includes("socket hang up") ||
    text.includes("fetch failed") ||
    text.includes("network")
  ) {
    return "network_transient";
  }

  if (
    text.includes("overloaded") ||
    text.includes("service unavailable") ||
    text.includes("bad gateway")
  ) {
    return "provider_outage";
  }

  return "network_transient";
}

function computeSafeCooldownIso(
  nowMs: number,
  fallbackMs: number,
  resetsAt?: string,
  retryAfterMs?: number,
): string {
  if (resetsAt) {
    const parsed = Date.parse(resetsAt);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      const clamped = Math.min(parsed, nowMs + MAX_COOLDOWN_MS);
      return new Date(clamped).toISOString();
    }
  }
  const delta =
    retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.max(MIN_COOLDOWN_MS, Math.min(retryAfterMs, MAX_COOLDOWN_MS))
      : fallbackMs;
  return new Date(nowMs + delta).toISOString();
}

function existingCooldownMs(account: AccountRecord): number {
  if (!account.cooldownUntil) return 0;
  const parsed = Date.parse(account.cooldownUntil);
  return Number.isFinite(parsed) ? parsed : 0;
}

interface AccountRuntimeCounters {
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  circuitHalfOpen: boolean;
  lastErrorAt?: number;
}

interface ProviderOutageEvent {
  accountId: string;
  atMs: number;
}

export interface RefreshResult {
  refreshed: boolean;
  tokenIssuedAt?: string;
  tokenExpiresAt?: string;
  errorMessage?: string;
  /** True when refresh did not run because another process held the account lock. */
  retryable?: boolean;
}

const VALID_HEALTH_STATES: ReadonlySet<AccountHealthState> = new Set([
  "healthy",
  "degraded",
  "throttled_burst",
  "throttled_weekly",
  "auth_refreshing",
  "auth_expired",
  "circuit_open",
  "disabled",
]);

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_WINDOW_KINDS = new Set(["burst_5h", "daily", "weekly", "monthly", "credits"]);

function validIso(v: unknown): string | undefined {
  return typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : undefined;
}

function newerIso(a?: string, b?: string): string | undefined {
  const va = validIso(a);
  const vb = validIso(b);
  if (!va) return vb;
  if (!vb) return va;
  return Date.parse(va) >= Date.parse(vb) ? va : vb;
}

function isFresherQuota(candidate: QuotaSnapshot, current: QuotaSnapshot): boolean {
  const candMs = Date.parse(candidate.capturedAt);
  const currMs = Date.parse(current.capturedAt);
  if (!Number.isFinite(candMs)) return false;
  if (!Number.isFinite(currMs)) return true;
  return candMs >= currMs;
}

function normalizeQuotaWindow(w: unknown, fallbackCapturedAt?: string): QuotaWindow | null {
  if (!w || typeof w !== "object") return null;
  const cand = w as Partial<QuotaWindow>;
  if (
    typeof cand.kind !== "string" ||
    !VALID_WINDOW_KINDS.has(cand.kind) ||
    typeof cand.remainingFraction !== "number" ||
    !Number.isFinite(cand.remainingFraction) ||
    cand.remainingFraction < 0 ||
    cand.remainingFraction > 1 ||
    typeof cand.windowDurationMs !== "number" ||
    !Number.isFinite(cand.windowDurationMs) ||
    cand.windowDurationMs <= 0 ||
    typeof cand.resetsAt !== "string"
  ) {
    return null;
  }
  const winCap = validIso(cand.capturedAt) ?? validIso(fallbackCapturedAt);
  if (!winCap) return null;
  const { capturedAt: _rawCap, poolId: rawPoolId, ...rest } = cand as QuotaWindow;
  const safePoolId = normalizePoolId(rawPoolId);
  return {
    ...rest,
    ...(safePoolId ? { poolId: safePoolId } : {}),
    capturedAt: winCap,
  };
}

function isUsableQuotaSnapshot(q: unknown): q is QuotaSnapshot {
  if (!q || typeof q !== "object") return false;
  const cand = q as Partial<QuotaSnapshot>;
  return typeof cand.capturedAt === "string" && Array.isArray(cand.windows);
}

/**
 * Merges a partial or full incoming `QuotaSnapshot` into an existing account snapshot
 * per `QuotaWindow.kind` using each window's real observation timestamp (`w.capturedAt ??
 * snapshot.capturedAt`). Preserves untouched horizons, allows an older top-level probe
 * carrying a fresher long-horizon window (e.g. `weekly`) to upgrade that window without
 * regressing fresher `burst_5h` observations, and drops malformed/untimestamped windows.
 */
export function mergeQuotaSnapshot(
  existing: QuotaSnapshot,
  incoming: QuotaSnapshot,
): QuotaSnapshot {
  const existingCap = validIso(existing?.capturedAt);
  const incomingCap = validIso(incoming?.capturedAt);
  const existingMs = existingCap ? Date.parse(existingCap) : Number.NaN;
  const incomingMs = incomingCap ? Date.parse(incomingCap) : Number.NaN;

  const existingWins: QuotaWindow[] = [];
  if (Array.isArray(existing?.windows)) {
    for (const raw of existing.windows) {
      const norm = normalizeQuotaWindow(raw, existingCap);
      if (norm) existingWins.push(norm);
    }
  }
  const incomingWins: QuotaWindow[] = [];
  if (Array.isArray(incoming?.windows)) {
    for (const raw of incoming.windows) {
      const norm = normalizeQuotaWindow(raw, incomingCap);
      if (norm) incomingWins.push(norm);
    }
  }

  if (!incomingCap && incomingWins.length === 0) {
    return existing;
  }
  if (!existingCap && existingWins.length === 0) {
    const deduped = new Map<QuotaTrajectoryKey, QuotaWindow>();
    for (const w of incomingWins) {
      const key = quotaWindowKey(w.kind, w.poolId);
      const prev = deduped.get(key);
      const prevMs = prev?.capturedAt ? Date.parse(prev.capturedAt) : Number.NEGATIVE_INFINITY;
      const nextMs = w.capturedAt ? Date.parse(w.capturedAt) : Number.NEGATIVE_INFINITY;
      if (!prev || nextMs >= prevMs) {
        deduped.set(key, w);
      }
    }
    let bestMs = Number.NEGATIVE_INFINITY;
    let bestIso = incomingCap ?? incoming.capturedAt;
    for (const candIso of [incomingCap, ...[...deduped.values()].map((w) => w.capturedAt)]) {
      if (!candIso) continue;
      const ms = Date.parse(candIso);
      if (Number.isFinite(ms) && ms > bestMs) {
        bestMs = ms;
        bestIso = candIso;
      }
    }
    return {
      capturedAt: bestIso,
      source: incoming.source,
      ...(incoming.limitReached !== undefined ? { limitReached: incoming.limitReached } : {}),
      windows: [...deduped.values()],
    };
  }

  const byKey = new Map<QuotaTrajectoryKey, QuotaWindow>();
  for (const w of existingWins) {
    const key = quotaWindowKey(w.kind, w.poolId);
    const prev = byKey.get(key);
    const prevMs = prev?.capturedAt ? Date.parse(prev.capturedAt) : Number.NEGATIVE_INFINITY;
    const nextMs = w.capturedAt ? Date.parse(w.capturedAt) : Number.NEGATIVE_INFINITY;
    if (!prev || nextMs >= prevMs) {
      byKey.set(key, w);
    }
  }

  let anyWindowUpdated = false;
  for (const w of incomingWins) {
    const key = quotaWindowKey(w.kind, w.poolId);
    const prev = byKey.get(key);
    const prevMs = prev?.capturedAt ? Date.parse(prev.capturedAt) : Number.NEGATIVE_INFINITY;
    const nextMs = w.capturedAt ? Date.parse(w.capturedAt) : Number.NEGATIVE_INFINITY;
    if (!prev || nextMs >= prevMs) {
      byKey.set(key, w);
      anyWindowUpdated = true;
    }
  }

  const incomingIsNewer =
    Number.isFinite(incomingMs) && (!Number.isFinite(existingMs) || incomingMs >= existingMs);

  // Preserve reference equality when incoming is completely stale and updates zero windows.
  if (!incomingIsNewer && !anyWindowUpdated && existingCap) {
    return existing;
  }

  let maxCapturedMs = Number.NEGATIVE_INFINITY;
  let maxCapturedIso = incomingIsNewer
    ? (incomingCap ?? existingCap ?? incoming.capturedAt)
    : (existingCap ?? incomingCap ?? existing.capturedAt);
  for (const candIso of [
    existingCap,
    incomingCap,
    ...[...byKey.values()].map((w) => w.capturedAt),
  ]) {
    if (!candIso) continue;
    const ms = Date.parse(candIso);
    if (Number.isFinite(ms) && ms > maxCapturedMs) {
      maxCapturedMs = ms;
      maxCapturedIso = candIso;
    }
  }

  const limitReached = incomingIsNewer
    ? (incoming.limitReached ?? existing.limitReached)
    : (existing.limitReached ?? incoming.limitReached);

  return {
    capturedAt: maxCapturedIso,
    source: incomingIsNewer ? incoming.source : existing.source,
    ...(limitReached !== undefined ? { limitReached } : {}),
    windows: [...byKey.values()],
  };
}

const PRESERVE_ON_REFRESH_STATES: ReadonlySet<AccountHealthState> = new Set([
  "disabled",
  "throttled_burst",
  "throttled_weekly",
  "circuit_open",
  "degraded",
]);

export interface AuthBrokerOptions {
  /** Optional cross-process lock directory (e.g. ~/.headrace/vault/locks). */
  lockDir?: string;
  /** Options for the cross-process refresh lock (timeout, polling, stale window). */
  lockOptions?: VaultLockOptions;
}

/**
 * Single-writer host-side Auth Broker and 7-state Account Health FSM.
 */
/** The cross-process refresh lock could not be acquired for a reason other than timeout. */
export class RefreshLockUnavailableError extends Error {
  constructor(accountId: string, cause: unknown) {
    super(
      `Could not acquire the refresh lock for account '${accountId}': ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "RefreshLockUnavailableError";
  }
}

export class AuthBroker {
  private readonly lockDir?: string;
  private readonly lockOptions?: VaultLockOptions;
  private readonly inFlightRefreshes = new Map<string, Promise<RefreshResult>>();
  private readonly counters = new Map<string, AccountRuntimeCounters>();
  private readonly providerOutages = new Map<ProviderKind, ProviderOutageEvent[]>();
  private readonly accountStateUpdatedAtMs = new Map<string, number>();
  private readonly accountStateOriginAtMs = new Map<string, number>();
  private readonly hydratedAtMs = new Map<string, number>();
  private readonly observedResetAtMs = new Map<string, number>();
  private readonly dirtyAccounts = new Set<string>();

  constructor(options: AuthBrokerOptions = {}) {
    this.lockDir = options.lockDir;
    this.lockOptions = options.lockOptions;
  }

  /**
   * Returns the last in-memory state mutation timestamp (epoch ms) for `accountId`, or `0`.
   */
  getAccountStateUpdatedAtMs(accountId: string): number {
    return this.accountStateUpdatedAtMs.get(accountId) ?? 0;
  }

  /**
   * Marks an account's auth/health state as modified at `nowMs` so cross-process
   * persistence knows which accounts this process actually mutated versus untouched siblings.
   */
  markAccountMutated(accountId: string, nowMs = Date.now()): void {
    const prev = this.accountStateUpdatedAtMs.get(accountId) ?? 0;
    this.accountStateUpdatedAtMs.set(accountId, Math.max(prev, nowMs));
    if (!this.accountStateOriginAtMs.has(accountId)) {
      this.accountStateOriginAtMs.set(accountId, nowMs);
    }
    this.dirtyAccounts.add(accountId);
  }

  /**
   * Marks an internal FSM transition derived from pre-existing in-memory state
   * (`reconcileClock` cooldown expiry or `refreshAccount`). When no lineage origin has
   * been recorded yet, stamps origin `0` so a stale sibling that has not observed a newer
   * `resetAtMs` watermark can never bypass reset protection via background timer ticks.
   */
  private markDerivedStateTransition(accountId: string, nowMs: number): void {
    const prev = this.accountStateUpdatedAtMs.get(accountId) ?? 0;
    this.accountStateUpdatedAtMs.set(accountId, Math.max(prev, nowMs));
    if (!this.accountStateOriginAtMs.has(accountId)) {
      this.accountStateOriginAtMs.set(accountId, 0);
    }
    this.dirtyAccounts.add(accountId);
  }

  private getCounters(accountId: string): AccountRuntimeCounters {
    let entry = this.counters.get(accountId);
    if (!entry) {
      entry = { consecutiveFailures: 0, consecutiveSuccesses: 0, circuitHalfOpen: false };
      this.counters.set(accountId, entry);
    }
    return entry;
  }

  /**
   * Serializes OAuth token refresh per account using a microtask-deferred
   * single-flight promise lock. Prevents both concurrent refresh storms and
   * permanent lock leaks when `refreshFn` throws synchronously.
   */
  async refreshAccount(
    account: AccountRecord,
    refreshFn: () => Promise<RefreshResult>,
    nowMs?: number | (() => number),
  ): Promise<RefreshResult> {
    const existing = this.inFlightRefreshes.get(account.id);
    if (existing) {
      return existing;
    }

    const resolveNowMs = (): number =>
      typeof nowMs === "function" ? nowMs() : (nowMs ?? Date.now());

    const previousState = account.health;
    account.health = "auth_refreshing";

    const promise = Promise.resolve()
      .then(() =>
        this.lockDir ? this.runUnderRefreshLock(this.lockDir, account.id, refreshFn) : refreshFn(),
      )
      .then((result): RefreshResult => {
        const resolvedNowMs = resolveNowMs();
        const currentState = account.health;
        if (result.refreshed) {
          if (currentState === "disabled" || previousState === "disabled") {
            account.health = "disabled";
          } else if (
            currentState !== "auth_refreshing" &&
            PRESERVE_ON_REFRESH_STATES.has(currentState)
          ) {
            // Preserve newer lockouts/degradations recorded while refresh was in flight.
            account.health = currentState;
          } else if (PRESERVE_ON_REFRESH_STATES.has(previousState)) {
            account.health = previousState;
          } else {
            account.health = "healthy";
            account.cooldownUntil = undefined;
            const c = this.getCounters(account.id);
            c.consecutiveFailures = 0;
            c.circuitHalfOpen = false;
          }
          const refreshedIso = new Date(resolvedNowMs).toISOString();
          account.lastRefreshedAt = refreshedIso;
          account.tokenIssuedAt = result.tokenIssuedAt ?? refreshedIso;
          account.tokenExpiresAt = result.tokenExpiresAt ?? account.tokenExpiresAt;
          account.lastHealthMessage = "OAuth session refreshed cleanly.";
          this.markDerivedStateTransition(account.id, resolvedNowMs);
        } else if (result.retryable) {
          // Transient/retryable deferral (e.g. lock contention or transient refresh outage):
          // restore prior state instead of locking out the account as auth_expired.
          if (previousState === "disabled") {
            account.health = "disabled";
          } else if (account.health === "auth_refreshing") {
            account.health = previousState;
            account.lastHealthMessage =
              result.errorMessage ?? "Token refresh deferred; retryable error.";
          }
        } else {
          account.health =
            currentState === "disabled" || previousState === "disabled"
              ? "disabled"
              : "auth_expired";
          account.lastHealthMessage =
            result.errorMessage ?? "Token refresh rejected; manual re-authentication required.";
          this.markDerivedStateTransition(account.id, resolvedNowMs);
        }
        return result;
      })
      .catch((err): RefreshResult => {
        const resolvedNowMs = resolveNowMs();
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof VaultLockTimeoutError || err instanceof RefreshLockUnavailableError) {
          // Another process is still refreshing this account. That is contention, not an
          // auth failure: keep the account's prior state instead of locking it out.
          if (previousState === "disabled") {
            account.health = "disabled";
          } else if (account.health === "auth_refreshing") {
            account.health = previousState;
            account.lastHealthMessage = `Token refresh deferred: ${message}`;
          }
          return { refreshed: false, errorMessage: message, retryable: true };
        }
        account.health =
          account.health === "disabled" || previousState === "disabled"
            ? "disabled"
            : "auth_expired";
        account.lastHealthMessage = `Token refresh threw: ${message}`;
        this.markDerivedStateTransition(account.id, resolvedNowMs);
        return { refreshed: false, errorMessage: message };
      })
      .finally(() => {
        if (this.inFlightRefreshes.get(account.id) === promise) {
          this.inFlightRefreshes.delete(account.id);
        }
      });

    this.inFlightRefreshes.set(account.id, promise);
    return promise;
  }

  /**
   * Acquires the cross-process refresh lock, then runs `refreshFn`. Failures to acquire the
   * lock (contention, unreadable lock dir, symlinked path) are local conditions, so they are
   * surfaced as retryable errors and never mistaken for an auth failure.
   */
  private async runUnderRefreshLock(
    lockDir: string,
    accountId: string,
    refreshFn: () => Promise<RefreshResult>,
  ): Promise<RefreshResult> {
    let handle: VaultLockHandle;
    try {
      handle = await acquireVaultLock(lockDir, accountId, this.lockOptions);
    } catch (err) {
      if (err instanceof VaultLockTimeoutError) throw err;
      throw new RefreshLockUnavailableError(accountId, err);
    }
    try {
      return await refreshFn();
    } finally {
      try {
        handle.release();
      } catch {
        // A release failure must not mask the refresh result; stale reclamation cleans up.
      }
    }
  }

  needsProactiveRefresh(
    account: AccountRecord,
    tokenIssuedAtIso: string | undefined = account.tokenIssuedAt,
    nowMs = Date.now(),
  ): boolean {
    if (
      account.health === "disabled" ||
      account.health === "auth_refreshing" ||
      account.health === "auth_expired"
    ) {
      return false;
    }
    if (!account.tokenExpiresAt) return false;
    const expMs = Date.parse(account.tokenExpiresAt);
    if (!Number.isFinite(expMs)) return false;
    if (nowMs >= expMs) return true;

    const issuedMs = tokenIssuedAtIso ? Date.parse(tokenIssuedAtIso) : Number.NaN;
    if (!Number.isFinite(issuedMs) || expMs <= issuedMs) {
      return expMs - nowMs <= 10 * 60_000;
    }

    const totalTtl = expMs - issuedMs;
    const elapsed = nowMs - issuedMs;
    return elapsed / totalTtl >= PROACTIVE_REFRESH_FRACTION;
  }

  reconcileClock(accounts: AccountRecord[], nowMs = Date.now()): string[] {
    const transitions: string[] = [];
    for (const account of accounts) {
      if (!account.cooldownUntil) continue;
      const untilMs = Date.parse(account.cooldownUntil);
      if (!Number.isFinite(untilMs) || untilMs > nowMs) continue;

      if (account.health === "throttled_burst" || account.health === "throttled_weekly") {
        const prev = account.health;
        account.health = "healthy";
        account.cooldownUntil = undefined;
        const c = this.getCounters(account.id);
        c.circuitHalfOpen = false;
        account.lastHealthMessage = `Cooldown elapsed; recovered from ${prev}.`;
        this.markDerivedStateTransition(account.id, nowMs);
        transitions.push(`${account.id}: ${prev} -> healthy`);
      } else if (account.health === "circuit_open") {
        account.health = "degraded";
        account.cooldownUntil = undefined;
        const c = this.getCounters(account.id);
        c.circuitHalfOpen = true;
        c.consecutiveSuccesses = 0;
        account.lastHealthMessage = "Circuit breaker half-open; eligible for cautious probe.";
        this.markDerivedStateTransition(account.id, nowMs);
        transitions.push(`${account.id}: circuit_open -> degraded`);
      }
    }
    return transitions;
  }

  recordSuccess(account: AccountRecord, nowMs = Date.now()): void {
    const c = this.getCounters(account.id);
    c.consecutiveFailures = 0;
    c.consecutiveSuccesses += 1;
    account.reliabilityScore = Math.min(
      1,
      Math.round((account.reliabilityScore * 0.85 + 0.15) * 1000) / 1000,
    );

    const activeLockout = existingCooldownMs(account) > nowMs;
    if (
      (account.health === "throttled_burst" || account.health === "throttled_weekly") &&
      !activeLockout
    ) {
      account.health = "healthy";
      account.cooldownUntil = undefined;
      c.circuitHalfOpen = false;
      account.lastHealthMessage = "Recovered to healthy after successful completion.";
    } else if (account.health === "circuit_open" && !activeLockout) {
      account.health = "degraded";
      account.cooldownUntil = undefined;
      c.circuitHalfOpen = true;
      account.lastHealthMessage = "Half-open probe succeeded; monitoring in degraded state.";
    } else if (account.health === "degraded" && c.consecutiveSuccesses >= 2) {
      account.health = "healthy";
      c.circuitHalfOpen = false;
      account.lastHealthMessage = "Recovered to healthy after consecutive successes.";
    }
    this.markAccountMutated(account.id, nowMs);
  }

  recordError(
    account: AccountRecord,
    rawSignal: AuthErrorSignal,
    nowMs = Date.now(),
  ): FailoverAction {
    // The message is saved to disk and shown in the dashboard, and a CLI can print anything.
    const signal = { ...rawSignal, message: redactPotentialSecrets(rawSignal.message ?? "") };
    if (signal.aborted) {
      return {
        errorClass: "network_transient",
        nextAccountState: account.health,
        action: "compact_or_fail_fast",
        consumesTaskAttempt: false,
        summary: `Caller aborted request on ${account.label}; no account penalty applied.`,
      };
    }

    const errorClass = classifyProviderError(signal);
    const c = this.getCounters(account.id);

    if (errorClass === "invalid_request") {
      return {
        errorClass,
        nextAccountState: account.health,
        action: "compact_or_fail_fast",
        consumesTaskAttempt: true,
        summary: `Invalid request on ${account.label}; do not penalize account or fan out retries.`,
      };
    }

    if (errorClass === "account_misconfigured") {
      // Take the account out of rotation for a cooldown (auto-recovering via half-open) so
      // every request does not retry it first, without reliability or provider-outage penalties.
      const cooldownIso = new Date(nowMs + CIRCUIT_OPEN_COOLDOWN_MS).toISOString();
      const lockedOut =
        account.health === "disabled" ||
        account.health === "auth_expired" ||
        account.health === "throttled_weekly";
      if (!lockedOut) {
        account.health = "circuit_open";
        if (existingCooldownMs(account) < nowMs + CIRCUIT_OPEN_COOLDOWN_MS) {
          account.cooldownUntil = cooldownIso;
        }
      }
      account.lastHealthMessage = `Account misconfigured: ${signal.message}`;
      this.markAccountMutated(account.id, nowMs);
      return {
        errorClass,
        nextAccountState: account.health,
        action: "failover_immediately",
        consumesTaskAttempt: false,
        cooldownUntil: account.cooldownUntil ?? cooldownIso,
        operatorAlert: `Fix local configuration for ${account.label} (${account.id}): ${signal.message}`,
        summary: `${account.label} cannot run because of local configuration; rerouting without penalizing the provider.`,
      };
    }

    if (errorClass === "empty_response") {
      // Repeated empty answers (e.g. a CLI whose output format changed) must still push the
      // account out of rotation, but they say nothing about the provider as a whole, so no
      // provider-outage dampening or reliability cut is applied.
      c.consecutiveFailures += 1;
      c.consecutiveSuccesses = 0;
      const lockedOut =
        account.health === "disabled" ||
        account.health === "auth_expired" ||
        account.health === "throttled_weekly";
      if (c.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD && !lockedOut) {
        account.health = "circuit_open";
        if (existingCooldownMs(account) < nowMs + CIRCUIT_OPEN_COOLDOWN_MS) {
          account.cooldownUntil = new Date(nowMs + CIRCUIT_OPEN_COOLDOWN_MS).toISOString();
        }
        account.lastHealthMessage = `Cooling down after ${c.consecutiveFailures} empty answers in a row.`;
      } else if (c.consecutiveFailures >= 2 && account.health === "healthy") {
        account.health = "degraded";
        account.lastHealthMessage = `Degraded after ${c.consecutiveFailures} empty answers in a row.`;
      }
      this.markAccountMutated(account.id, nowMs);
      return {
        errorClass,
        nextAccountState: account.health,
        action: "failover_immediately",
        consumesTaskAttempt: true,
        summary: `${account.label} returned no assistant text; rerouting without a provider-outage penalty.`,
      };
    }

    if (errorClass === "model_unsupported") {
      if (signal.modelId) {
        const existing = new Set(account.unsupportedModels ?? []);
        existing.add(signal.modelId);
        account.unsupportedModels = [...existing];
        this.markAccountMutated(account.id, nowMs);
      }
      return {
        errorClass,
        nextAccountState: account.health,
        action: "reroute_capable_model",
        consumesTaskAttempt: false,
        summary: `Model '${signal.modelId ?? "unknown"}' unsupported on ${account.label}; reroute to capable model.`,
      };
    }

    if (errorClass === "rate_limit_burst" || errorClass === "rate_limit_weekly") {
      const nextState = errorClass === "rate_limit_weekly" ? "throttled_weekly" : "throttled_burst";
      const fallbackMs =
        errorClass === "rate_limit_weekly" ? DEFAULT_WEEKLY_COOLDOWN_MS : DEFAULT_BURST_COOLDOWN_MS;
      const computedCooldownIso = computeSafeCooldownIso(
        nowMs,
        fallbackMs,
        signal.resetsAt,
        signal.retryAfterMs ?? parseLimitRetryAfterMs(signal.message, nowMs),
      );
      const computedMs = Date.parse(computedCooldownIso);
      const prevCooldown = existingCooldownMs(account);

      // Never downgrade disabled, auth_expired, or a longer existing weekly lockout.
      if (account.health !== "disabled" && account.health !== "auth_expired") {
        if (
          !(
            account.health === "throttled_weekly" &&
            nextState === "throttled_burst" &&
            prevCooldown > computedMs
          )
        ) {
          account.health = nextState;
          account.cooldownUntil =
            prevCooldown > computedMs ? account.cooldownUntil : computedCooldownIso;
        }
      }
      account.lastHealthMessage = `${account.health} until ${account.cooldownUntil ?? computedCooldownIso}: ${signal.message}`;
      this.markAccountMutated(account.id, nowMs);

      return {
        errorClass,
        nextAccountState: account.health,
        action: "failover_immediately",
        consumesTaskAttempt: false,
        cooldownUntil: account.cooldownUntil ?? computedCooldownIso,
        summary: `${account.label} hit ${nextState} (resets ${account.cooldownUntil ?? computedCooldownIso}); failing over without spending an attempt.`,
      };
    }

    if (errorClass === "auth_expired") {
      if (account.health !== "disabled") {
        account.health = "auth_expired";
      }
      account.lastHealthMessage = `Auth expired: ${signal.message}`;
      this.markAccountMutated(account.id, nowMs);
      return {
        errorClass,
        nextAccountState: account.health,
        action: "refresh_then_failover",
        consumesTaskAttempt: false,
        operatorAlert: account.baseUrl
          ? `Replace the API key for ${account.label} (${account.id}), then run 'headrace auth reset ${account.id}'.`
          : `Re-authenticate ${account.label} (${account.id}) via 'headrace auth login ${account.id}'.`,
        summary: `${account.label} returned auth error; run single-flight refresh or fail over and alert operator.`,
      };
    }

    // provider_outage or network_transient
    c.consecutiveFailures += 1;
    c.consecutiveSuccesses = 0;
    c.lastErrorAt = nowMs;
    account.reliabilityScore = Math.max(
      0.1,
      Math.round(account.reliabilityScore * 0.75 * 1000) / 1000,
    );

    if (errorClass === "provider_outage") {
      this.recordProviderOutage(account.provider, account.id, nowMs);
    }

    const lockedOut =
      account.health === "disabled" ||
      account.health === "auth_expired" ||
      account.health === "throttled_weekly";

    if (c.circuitHalfOpen || c.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      const backoffSteps = Math.max(0, c.consecutiveFailures - CIRCUIT_FAILURE_THRESHOLD);
      const openDurationMs = Math.min(
        30 * 60 * 1000,
        CIRCUIT_OPEN_COOLDOWN_MS * 2 ** Math.min(backoffSteps, 3),
      );
      const cooldownIso = new Date(nowMs + openDurationMs).toISOString();
      c.circuitHalfOpen = false;
      if (!lockedOut) {
        account.health = "circuit_open";
        const prevCooldown = existingCooldownMs(account);
        if (prevCooldown < nowMs + openDurationMs) {
          account.cooldownUntil = cooldownIso;
        }
      }
      account.lastHealthMessage = `Circuit opened after ${c.consecutiveFailures} consecutive failures.`;
      this.markAccountMutated(account.id, nowMs);
      return {
        errorClass,
        nextAccountState: account.health,
        action: "reroute_other_provider",
        consumesTaskAttempt: false,
        cooldownUntil: account.cooldownUntil ?? cooldownIso,
        summary: `Opened circuit breaker for ${account.label} until ${account.cooldownUntil ?? cooldownIso}; routing to alternate provider.`,
      };
    }

    if (c.consecutiveFailures >= 2 && account.health === "healthy") {
      account.health = "degraded";
      account.lastHealthMessage = `Degraded after ${c.consecutiveFailures} transient failures.`;
    }
    this.markAccountMutated(account.id, nowMs);

    return {
      errorClass,
      nextAccountState: account.health,
      action: errorClass === "provider_outage" ? "reroute_other_provider" : "failover_immediately",
      consumesTaskAttempt: false,
      summary: `${errorClass} on ${account.label}; shifting traffic to healthier candidate.`,
    };
  }

  private recordProviderOutage(provider: ProviderKind, accountId: string, nowMs: number): void {
    const existing = this.providerOutages.get(provider) ?? [];
    const recent = existing.filter((e) => nowMs - e.atMs <= PROVIDER_OUTAGE_WINDOW_MS);
    recent.push({ accountId, atMs: nowMs });
    this.providerOutages.set(provider, recent);
  }

  getProviderHealthMultipliers(nowMs = Date.now()): Partial<Record<ProviderKind, number>> {
    const multipliers: Partial<Record<ProviderKind, number>> = {};
    for (const [provider, events] of this.providerOutages.entries()) {
      const recent = events.filter((e) => nowMs - e.atMs <= PROVIDER_OUTAGE_WINDOW_MS);
      this.providerOutages.set(provider, recent);
      if (recent.length === 0) continue;

      const distinctAccounts = new Set(recent.map((e) => e.accountId)).size;
      if (distinctAccounts >= 2 || recent.length >= 4) {
        multipliers[provider] = 0.25;
      } else if (recent.length >= 2) {
        multipliers[provider] = 0.6;
      }
    }
    return multipliers;
  }

  /**
   * Exports all runtime FSM state, cooldowns, circuit counters, active provider
   * outage events, and optional quota trajectory history for crash-safe persistence.
   */
  exportState(
    accounts: readonly AccountRecord[],
    trajectoryTracker?: QuotaTrajectoryTracker,
    nowMs = Date.now(),
  ): PersistedAuthState {
    const persistedAccounts: Record<string, PersistedAccountAuthState> = Object.create(null);
    for (const account of accounts) {
      const c = this.counters.get(account.id);
      const stateUpdatedAtMs = this.accountStateUpdatedAtMs.get(account.id);
      // Never persist transient `auth_refreshing` across restarts; fall back to degraded
      // so a crashed process never permanently pins an account in `auth_refreshing`.
      const persistedHealth: AccountHealthState =
        account.health === "auth_refreshing" ? "degraded" : account.health;
      persistedAccounts[account.id] = {
        health: persistedHealth,
        reliabilityScore: account.reliabilityScore,
        ...(account.cooldownUntil ? { cooldownUntil: account.cooldownUntil } : {}),
        ...(account.lastHealthMessage ? { lastHealthMessage: account.lastHealthMessage } : {}),
        ...(account.unsupportedModels && account.unsupportedModels.length > 0
          ? { unsupportedModels: [...account.unsupportedModels] }
          : {}),
        ...(account.tokenIssuedAt ? { tokenIssuedAt: account.tokenIssuedAt } : {}),
        ...(account.tokenExpiresAt ? { tokenExpiresAt: account.tokenExpiresAt } : {}),
        ...(account.lastProbedAt ? { lastProbedAt: account.lastProbedAt } : {}),
        ...(account.lastRefreshedAt ? { lastRefreshedAt: account.lastRefreshedAt } : {}),
        quota: {
          ...account.quota,
          windows: account.quota.windows.map((w) => ({ ...w })),
        },
        consecutiveFailures: c?.consecutiveFailures ?? 0,
        consecutiveSuccesses: c?.consecutiveSuccesses ?? 0,
        circuitHalfOpen: c?.circuitHalfOpen ?? false,
        ...(c?.lastErrorAt !== undefined ? { lastErrorAt: c.lastErrorAt } : {}),
        ...(stateUpdatedAtMs !== undefined ? { stateUpdatedAtMs } : {}),
      };
    }

    const outages: Partial<Record<ProviderKind, PersistedProviderOutageEvent[]>> =
      Object.create(null);
    for (const [provider, events] of this.providerOutages.entries()) {
      const recent = events
        .filter((e) => nowMs - e.atMs <= PROVIDER_OUTAGE_WINDOW_MS)
        .slice(-32)
        .map((e) => ({ accountId: e.accountId, atMs: e.atMs }));
      if (recent.length > 0) {
        outages[provider] = recent;
      }
    }

    const trajectories = trajectoryTracker?.exportHistory();

    return {
      schemaVersion: 1,
      updatedAt: new Date(nowMs).toISOString(),
      accounts: persistedAccounts,
      providerOutages: outages,
      ...(trajectories && Object.keys(trajectories).length > 0 ? { trajectories } : {}),
    };
  }

  private hasPriorAccountState(id: string): boolean {
    return (
      (this.observedResetAtMs.get(id) ?? 0) > 0 ||
      this.hydratedAtMs.has(id) ||
      this.counters.has(id) ||
      this.dirtyAccounts.has(id) ||
      this.accountStateUpdatedAtMs.has(id) ||
      this.accountStateOriginAtMs.has(id)
    );
  }

  /**
   * Hydrates persisted runtime auth state onto loaded `pool.json` accounts while
   * preserving operator `disabled` flags and preferring whichever quota snapshot
   * has the fresher `capturedAt` timestamp.
   */
  hydrateState(
    accounts: AccountRecord[],
    state: PersistedAuthState | null | undefined,
    trajectoryTracker?: QuotaTrajectoryTracker,
    nowMs = Date.now(),
  ): string[] {
    const priorStateIds = new Set<string>();
    for (const account of accounts) {
      if (this.hasPriorAccountState(account.id)) {
        priorStateIds.add(account.id);
      }
      this.hydratedAtMs.set(account.id, nowMs);
    }
    return this.hydrateStateWithPrior(accounts, state, trajectoryTracker, nowMs, priorStateIds);
  }

  private hydrateStateWithPrior(
    accounts: AccountRecord[],
    state: PersistedAuthState | null | undefined,
    trajectoryTracker: QuotaTrajectoryTracker | undefined,
    nowMs: number,
    priorStateIds: ReadonlySet<string>,
  ): string[] {
    if (!state || state.schemaVersion !== 1 || !state.accounts) {
      return this.reconcileClock(accounts, nowMs);
    }

    const accountIds = new Set(accounts.map((a) => a.id));
    const diskResetTs = new Map<string, number>();
    const advancedResetTs = new Map<string, number>();
    if (state.resetAtMs && typeof state.resetAtMs === "object") {
      for (const key of Object.keys(state.resetAtMs)) {
        const ts = state.resetAtMs[key];
        if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
          diskResetTs.set(key, ts);
          if (!accountIds.has(key)) continue;
          const prev = this.observedResetAtMs.get(key) ?? 0;
          if (ts > prev) {
            advancedResetTs.set(key, ts);
            this.observedResetAtMs.set(key, ts);
          }
        }
      }
    }

    if (diskResetTs.size > 0) {
      for (const [provider, events] of this.providerOutages.entries()) {
        const kept = events.filter((ev) => {
          const rTs = diskResetTs.get(ev.accountId);
          return rTs === undefined || ev.atMs > rTs;
        });
        if (kept.length > 0) this.providerOutages.set(provider, kept);
        else this.providerOutages.delete(provider);
      }
    }

    const fallbackStateTs = Date.parse(state.updatedAt);

    for (const account of accounts) {
      if (advancedResetTs.has(account.id)) {
        this.counters.delete(account.id);
        this.dirtyAccounts.delete(account.id);
        this.accountStateUpdatedAtMs.delete(account.id);
        this.accountStateOriginAtMs.delete(account.id);
        trajectoryTracker?.clearAccount(account.id);
        if (priorStateIds.has(account.id)) {
          if (account.health !== "disabled") {
            account.health = "healthy";
          }
          account.reliabilityScore = 1;
          account.cooldownUntil = undefined;
          account.lastHealthMessage = undefined;
          account.unsupportedModels = undefined;
        }
      }

      if (!Object.hasOwn(state.accounts, account.id)) {
        continue;
      }
      const saved = state.accounts[account.id];
      if (!saved || typeof saved !== "object") continue;

      if (
        account.health !== "disabled" &&
        typeof saved.health === "string" &&
        VALID_HEALTH_STATES.has(saved.health) &&
        saved.health !== "disabled" &&
        saved.health !== "auth_refreshing"
      ) {
        account.health = saved.health;
      }
      if (
        typeof saved.reliabilityScore === "number" &&
        Number.isFinite(saved.reliabilityScore) &&
        saved.reliabilityScore >= 0 &&
        saved.reliabilityScore <= 1
      ) {
        account.reliabilityScore = saved.reliabilityScore;
      }
      if (account.health !== "disabled") {
        if (
          typeof saved.cooldownUntil === "string" &&
          Number.isFinite(Date.parse(saved.cooldownUntil))
        ) {
          account.cooldownUntil = saved.cooldownUntil;
        } else if (account.health === "healthy") {
          // Clear any stale pool.json cooldown once persisted runtime state recovered to healthy.
          account.cooldownUntil = undefined;
        }
        if (typeof saved.lastHealthMessage === "string") {
          account.lastHealthMessage = saved.lastHealthMessage;
        }
      }
      if (Array.isArray(saved.unsupportedModels)) {
        const merged = new Set([
          ...(account.unsupportedModels ?? []),
          ...saved.unsupportedModels.filter((m): m is string => typeof m === "string"),
        ]);
        if (merged.size > 0) {
          account.unsupportedModels = [...merged];
        }
      }
      const bestTokenIssuedAt = newerIso(saved.tokenIssuedAt, account.tokenIssuedAt);
      if (bestTokenIssuedAt) {
        account.tokenIssuedAt = bestTokenIssuedAt;
      }
      const bestTokenExpiresAt = newerIso(saved.tokenExpiresAt, account.tokenExpiresAt);
      if (bestTokenExpiresAt) {
        account.tokenExpiresAt = bestTokenExpiresAt;
      }
      const bestLastProbedAt = newerIso(saved.lastProbedAt, account.lastProbedAt);
      if (bestLastProbedAt) {
        account.lastProbedAt = bestLastProbedAt;
      }
      const bestLastRefreshedAt = newerIso(saved.lastRefreshedAt, account.lastRefreshedAt);
      if (bestLastRefreshedAt) {
        account.lastRefreshedAt = bestLastRefreshedAt;
      }
      if (isUsableQuotaSnapshot(saved.quota) && validIso(saved.quota.capturedAt)) {
        const validWindows = saved.quota.windows
          .map((w) => normalizeQuotaWindow(w, saved.quota?.capturedAt))
          .filter((w): w is QuotaWindow => w !== null);
        if (validWindows.length > 0) {
          account.quota = mergeQuotaSnapshot(account.quota, {
            ...saved.quota,
            windows: validWindows,
          });
        } else if (
          saved.quota.windows.length === 0 &&
          account.quota.windows.length === 0 &&
          isFresherQuota(saved.quota, account.quota)
        ) {
          account.quota = { ...saved.quota, windows: [] };
        }
      }

      const savedStateTs =
        typeof saved.stateUpdatedAtMs === "number" && Number.isFinite(saved.stateUpdatedAtMs)
          ? saved.stateUpdatedAtMs
          : Number.isFinite(fallbackStateTs)
            ? fallbackStateTs
            : 0;
      if (savedStateTs > 0) {
        this.accountStateUpdatedAtMs.set(account.id, savedStateTs);
        const prevOrigin = this.accountStateOriginAtMs.get(account.id);
        this.accountStateOriginAtMs.set(
          account.id,
          prevOrigin !== undefined ? Math.min(prevOrigin, savedStateTs) : savedStateTs,
        );
      }

      this.counters.set(account.id, {
        consecutiveFailures:
          typeof saved.consecutiveFailures === "number" &&
          Number.isFinite(saved.consecutiveFailures) &&
          saved.consecutiveFailures >= 0
            ? Math.floor(saved.consecutiveFailures)
            : 0,
        consecutiveSuccesses:
          typeof saved.consecutiveSuccesses === "number" &&
          Number.isFinite(saved.consecutiveSuccesses) &&
          saved.consecutiveSuccesses >= 0
            ? Math.floor(saved.consecutiveSuccesses)
            : 0,
        circuitHalfOpen: saved.circuitHalfOpen === true,
        ...(typeof saved.lastErrorAt === "number" && Number.isFinite(saved.lastErrorAt)
          ? { lastErrorAt: saved.lastErrorAt }
          : {}),
      });
    }

    if (state.providerOutages && typeof state.providerOutages === "object") {
      for (const providerKey of Object.keys(state.providerOutages)) {
        if (!VALID_PROVIDERS.has(providerKey as ProviderKind)) continue;
        const provider = providerKey as ProviderKind;
        const events = state.providerOutages[provider];
        if (!Array.isArray(events)) continue;
        const validEvents = events.filter((e): e is ProviderOutageEvent => {
          if (
            !e ||
            typeof e !== "object" ||
            typeof e.accountId !== "string" ||
            typeof e.atMs !== "number" ||
            !Number.isFinite(e.atMs) ||
            nowMs - e.atMs > PROVIDER_OUTAGE_WINDOW_MS
          ) {
            return false;
          }
          const diskTs = diskResetTs.get(e.accountId);
          const obsTs = this.observedResetAtMs.get(e.accountId);
          const rTs =
            diskTs !== undefined && obsTs !== undefined
              ? Math.max(diskTs, obsTs)
              : (diskTs ?? obsTs);
          return rTs === undefined || e.atMs > rTs;
        });
        if (validEvents.length > 0) {
          this.providerOutages.set(provider, validEvents.slice(-32));
        }
      }
    }

    if (trajectoryTracker && state.trajectories) {
      trajectoryTracker.hydrateHistory(state.trajectories);
    }

    return this.reconcileClock(accounts, nowMs);
  }

  /**
   * Loads persisted auth & trajectory state from `HeadraceStore` and hydrates
   * the provided pool accounts in place.
   */
  loadFromStore(
    store: HeadraceStore,
    accounts: AccountRecord[],
    trajectoryTracker?: QuotaTrajectoryTracker,
    nowMs = Date.now(),
  ): string[] {
    const priorStateIds = new Set<string>();
    for (const account of accounts) {
      if (this.hasPriorAccountState(account.id)) {
        priorStateIds.add(account.id);
      }
      this.hydratedAtMs.set(account.id, nowMs);
    }
    const saved = store.loadAuthState();
    return this.hydrateStateWithPrior(accounts, saved, trajectoryTracker, nowMs, priorStateIds);
  }

  /**
   * Picks up `auth login`, `auth reset` and `pool add` done by another process, so a running
   * gateway puts a repaired account back into rotation without a restart. Only accounts whose
   * reset watermark moved on disk are touched. Returns their ids.
   */
  adoptExternalResets(
    store: HeadraceStore,
    accounts: AccountRecord[],
    trajectoryTracker?: QuotaTrajectoryTracker,
    nowMs = Date.now(),
  ): string[] {
    const saved = store.loadAuthState();
    const resets = saved?.resetAtMs;
    if (!saved || !resets) return [];
    const changed = accounts.filter((a) => {
      const resetAt = Object.hasOwn(resets, a.id) ? (resets[a.id] ?? 0) : 0;
      if (resetAt <= (this.observedResetAtMs.get(a.id) ?? 0) || a.health === "disabled") {
        return false;
      }
      // A limit or failure seen after the reset still stands.
      if ((this.accountStateUpdatedAtMs.get(a.id) ?? 0) <= resetAt) return true;
      this.observedResetAtMs.set(a.id, resetAt);
      return false;
    });
    if (changed.length === 0) return [];
    const ids = new Set(changed.map((a) => a.id));
    for (const id of ids) this.hydratedAtMs.set(id, nowMs);
    this.hydrateStateWithPrior(
      changed,
      { ...saved, providerOutages: {}, trajectories: undefined },
      trajectoryTracker,
      nowMs,
      ids,
    );
    return [...ids];
  }

  /**
   * Persists current runtime auth state and trajectories atomically under a
   * cross-process VaultLock, merging per-account state by modification recency
   * (never letting an untouched sibling overwrite another process's fresher lockout
   * or outage), unioning recent provider outages, and merging trajectory rings.
   */
  async saveToStore(
    store: HeadraceStore,
    accounts: readonly AccountRecord[],
    trajectoryTracker?: QuotaTrajectoryTracker,
    nowMs = Date.now(),
  ): Promise<void> {
    store.initDirs();
    await withVaultLock(
      store.locksDir,
      "auth-state",
      async () => {
        const existing = store.loadAuthState();
        const fresh = this.exportState(accounts, trajectoryTracker, nowMs);

        const mergedResetAtMs: Record<string, number> = Object.create(null);
        if (existing?.resetAtMs && typeof existing.resetAtMs === "object") {
          for (const key of Object.keys(existing.resetAtMs)) {
            const ts = existing.resetAtMs[key];
            if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
              mergedResetAtMs[key] = ts;
            }
          }
        }

        const mergedAccounts: Record<string, PersistedAccountAuthState> = Object.create(null);
        if (existing?.accounts && typeof existing.accounts === "object") {
          for (const key of Object.keys(existing.accounts)) {
            const val = existing.accounts[key];
            if (val && typeof val === "object") {
              mergedAccounts[key] = val;
            }
          }
        }

        const existingFallbackTs = existing?.updatedAt ? Date.parse(existing.updatedAt) : 0;

        for (const id of Object.keys(fresh.accounts)) {
          const freshEntry = fresh.accounts[id];
          if (!freshEntry) continue;
          const isDirty = this.dirtyAccounts.has(id);
          const freshTs = freshEntry.stateUpdatedAtMs ?? 0;
          const resetTs = Object.hasOwn(mergedResetAtMs, id) ? mergedResetAtMs[id] : undefined;
          const observedReset = this.observedResetAtMs.get(id) ?? 0;
          const hasObservedReset = resetTs === undefined || observedReset >= resetTs;
          const originTs = this.accountStateOriginAtMs.get(id);
          const hydratedTs = this.hydratedAtMs.get(id);
          const hasPreResetLineage =
            resetTs !== undefined &&
            !hasObservedReset &&
            ((originTs !== undefined && originTs <= resetTs) ||
              (hydratedTs !== undefined && hydratedTs <= resetTs));

          const existEntry = Object.hasOwn(mergedAccounts, id) ? mergedAccounts[id] : undefined;
          const safeExistQuota =
            existEntry &&
            isUsableQuotaSnapshot(existEntry.quota) &&
            validIso(existEntry.quota.capturedAt)
              ? existEntry.quota
              : undefined;
          const safeFreshQuota =
            isUsableQuotaSnapshot(freshEntry.quota) && validIso(freshEntry.quota.capturedAt)
              ? freshEntry.quota
              : undefined;

          // Respect cross-process reset watermarks (auth login / pool add / pool demo) so a
          // long-running sibling process never resurrects stale pre-reset lockouts, counters,
          // degraded reliability, or cooldowns — including via background `reconcileClock()` or
          // `refreshAccount()` timer ticks. Still persist genuinely post-reset quota probes
          // (`w.capturedAt > resetTs`) and `lastProbedAt > resetTs` as quota-only overlays.
          if (resetTs !== undefined && (!isDirty || freshTs <= resetTs || hasPreResetLineage)) {
            const postResetWindows = safeFreshQuota
              ? safeFreshQuota.windows
                  .map((w) => normalizeQuotaWindow(w, safeFreshQuota.capturedAt))
                  .filter((w): w is QuotaWindow => {
                    if (!w?.capturedAt) return false;
                    const wMs = Date.parse(w.capturedAt);
                    return Number.isFinite(wMs) && wMs > resetTs;
                  })
              : [];
            const postResetQuota: QuotaSnapshot | undefined =
              safeFreshQuota && postResetWindows.length > 0
                ? {
                    capturedAt: safeFreshQuota.capturedAt,
                    source: safeFreshQuota.source,
                    windows: postResetWindows,
                  }
                : undefined;
            const freshProbedMs = freshEntry.lastProbedAt
              ? Date.parse(freshEntry.lastProbedAt)
              : Number.NaN;
            const hasPostResetProbe = Number.isFinite(freshProbedMs) && freshProbedMs > resetTs;

            if (!postResetQuota && !hasPostResetProbe) {
              continue;
            }

            if (existEntry) {
              const bestQuota =
                postResetQuota && safeExistQuota
                  ? mergeQuotaSnapshot(safeExistQuota, postResetQuota)
                  : (postResetQuota ?? safeExistQuota);
              const bestProbedAt = hasPostResetProbe
                ? newerIso(freshEntry.lastProbedAt, existEntry.lastProbedAt)
                : existEntry.lastProbedAt;
              mergedAccounts[id] = {
                ...existEntry,
                ...(bestQuota ? { quota: bestQuota } : { quota: undefined }),
                ...(bestProbedAt ? { lastProbedAt: bestProbedAt } : {}),
              };
            } else {
              mergedAccounts[id] = {
                consecutiveFailures: 0,
                consecutiveSuccesses: 0,
                circuitHalfOpen: false,
                stateUpdatedAtMs: 0,
                ...(postResetQuota ? { quota: postResetQuota } : {}),
                ...(hasPostResetProbe && freshEntry.lastProbedAt
                  ? { lastProbedAt: freshEntry.lastProbedAt }
                  : {}),
              };
            }
            continue;
          }

          if (!existEntry) {
            if (!isDirty) {
              // Untouched sibling writing when no persisted entry exists yet: emit only a
              // quota/probe overlay with `stateUpdatedAtMs: 0` so file-level `updatedAt` never
              // beats a concurrent dirty sibling's earlier real health/lockout mutation.
              const validProbedAt = validIso(freshEntry.lastProbedAt);
              if (!safeFreshQuota && !validProbedAt) {
                continue;
              }
              mergedAccounts[id] = {
                consecutiveFailures: 0,
                consecutiveSuccesses: 0,
                circuitHalfOpen: false,
                stateUpdatedAtMs: 0,
                ...(safeFreshQuota ? { quota: safeFreshQuota } : {}),
                ...(validProbedAt ? { lastProbedAt: validProbedAt } : {}),
              };
              continue;
            }
            mergedAccounts[id] = safeFreshQuota ? freshEntry : { ...freshEntry, quota: undefined };
            continue;
          }

          const existTs =
            typeof existEntry.stateUpdatedAtMs === "number" &&
            Number.isFinite(existEntry.stateUpdatedAtMs)
              ? existEntry.stateUpdatedAtMs
              : Number.isFinite(existingFallbackTs)
                ? existingFallbackTs
                : 0;

          const preferFreshState = isDirty && freshTs >= existTs;
          const primary = preferFreshState ? freshEntry : existEntry;
          const secondary = preferFreshState ? existEntry : freshEntry;

          const safePrimaryUnsupported = Array.isArray(primary.unsupportedModels)
            ? primary.unsupportedModels.filter((m): m is string => typeof m === "string")
            : [];
          const safeSecondaryUnsupported = Array.isArray(secondary.unsupportedModels)
            ? secondary.unsupportedModels.filter((m): m is string => typeof m === "string")
            : [];
          const mergedUnsupported = [
            ...new Set([...safePrimaryUnsupported, ...safeSecondaryUnsupported]),
          ];
          const bestQuota =
            safeFreshQuota && safeExistQuota
              ? mergeQuotaSnapshot(safeExistQuota, safeFreshQuota)
              : (safeFreshQuota ?? safeExistQuota);

          mergedAccounts[id] = {
            ...primary,
            ...(bestQuota ? { quota: bestQuota } : { quota: undefined }),
            ...(mergedUnsupported.length > 0 ? { unsupportedModels: mergedUnsupported } : {}),
            ...(newerIso(freshEntry.lastProbedAt, existEntry.lastProbedAt)
              ? { lastProbedAt: newerIso(freshEntry.lastProbedAt, existEntry.lastProbedAt) }
              : {}),
            ...(newerIso(freshEntry.lastRefreshedAt, existEntry.lastRefreshedAt)
              ? {
                  lastRefreshedAt: newerIso(freshEntry.lastRefreshedAt, existEntry.lastRefreshedAt),
                }
              : {}),
            ...(newerIso(freshEntry.tokenIssuedAt, existEntry.tokenIssuedAt)
              ? { tokenIssuedAt: newerIso(freshEntry.tokenIssuedAt, existEntry.tokenIssuedAt) }
              : {}),
            ...(newerIso(freshEntry.tokenExpiresAt, existEntry.tokenExpiresAt)
              ? { tokenExpiresAt: newerIso(freshEntry.tokenExpiresAt, existEntry.tokenExpiresAt) }
              : {}),
          };
        }

        const mergedOutages: Partial<Record<ProviderKind, PersistedProviderOutageEvent[]>> =
          Object.create(null);
        for (const provider of VALID_PROVIDERS) {
          const existOutages = Array.isArray(existing?.providerOutages?.[provider])
            ? existing.providerOutages[provider]
            : [];
          const freshOutages = Array.isArray(fresh.providerOutages[provider])
            ? fresh.providerOutages[provider]
            : [];
          const combined = [...existOutages, ...freshOutages];
          const seen = new Set<string>();
          const deduped: PersistedProviderOutageEvent[] = [];
          for (const ev of combined) {
            if (
              !ev ||
              typeof ev !== "object" ||
              typeof ev.accountId !== "string" ||
              typeof ev.atMs !== "number" ||
              !Number.isFinite(ev.atMs) ||
              nowMs - ev.atMs > PROVIDER_OUTAGE_WINDOW_MS
            ) {
              continue;
            }
            const evResetTs = Object.hasOwn(mergedResetAtMs, ev.accountId)
              ? mergedResetAtMs[ev.accountId]
              : undefined;
            if (evResetTs !== undefined && ev.atMs <= evResetTs) {
              continue;
            }
            const key = `${ev.accountId}:${ev.atMs}`;
            if (seen.has(key)) continue;
            seen.add(key);
            deduped.push({ accountId: ev.accountId, atMs: ev.atMs });
          }
          deduped.sort((a, b) => a.atMs - b.atMs);
          if (deduped.length > 0) {
            mergedOutages[provider] = deduped.slice(-32);
          }
        }

        // Strip any pre-reset trajectory samples from `fresh.trajectories` before merging.
        let filteredFreshTrajectories = fresh.trajectories;
        if (fresh.trajectories && Object.keys(mergedResetAtMs).length > 0) {
          const nextFresh: NonNullable<PersistedAuthState["trajectories"]> = Object.create(null);
          for (const accId of Object.keys(fresh.trajectories)) {
            const byWin = fresh.trajectories[accId];
            if (!byWin) continue;
            const accResetTs = Object.hasOwn(mergedResetAtMs, accId)
              ? mergedResetAtMs[accId]
              : undefined;
            if (accResetTs === undefined) {
              nextFresh[accId] = byWin;
              continue;
            }
            const keptByWin: Partial<
              Record<keyof typeof byWin, (typeof byWin)[keyof typeof byWin]>
            > = Object.create(null);
            let anyKept = false;
            for (const wk of Object.keys(byWin) as Array<keyof typeof byWin>) {
              const samples = byWin[wk];
              if (!Array.isArray(samples)) continue;
              const postReset = samples.filter((s) => s.timestampMs > accResetTs);
              if (postReset.length > 0) {
                keptByWin[wk] = postReset;
                anyKept = true;
              }
            }
            if (anyKept) {
              nextFresh[accId] = keptByWin;
            }
          }
          filteredFreshTrajectories = nextFresh;
        }

        const mergedTrajectories = mergeTrajectoryHistories(
          existing?.trajectories,
          filteredFreshTrajectories,
        );

        store.saveAuthState({
          schemaVersion: 1,
          updatedAt: fresh.updatedAt,
          accounts: mergedAccounts,
          providerOutages: mergedOutages,
          ...(Object.keys(mergedTrajectories).length > 0
            ? { trajectories: mergedTrajectories }
            : {}),
          ...(Object.keys(mergedResetAtMs).length > 0 ? { resetAtMs: mergedResetAtMs } : {}),
        });

        for (const id of Object.keys(fresh.accounts)) {
          this.dirtyAccounts.delete(id);
        }
      },
      { timeoutMs: 5_000 },
    );
  }

  /**
   * Clears in-memory failure counters, dirty tracking, and provider outage events
   * for a removed account.
   */
  clearAccountInMemory(accountId: string): void {
    this.counters.delete(accountId);
    this.dirtyAccounts.delete(accountId);
    this.accountStateUpdatedAtMs.delete(accountId);
    this.accountStateOriginAtMs.delete(accountId);
    this.hydratedAtMs.delete(accountId);
    for (const [provider, events] of this.providerOutages.entries()) {
      const kept = events.filter((e) => e.accountId !== accountId);
      if (kept.length > 0) this.providerOutages.set(provider, kept);
      else this.providerOutages.delete(provider);
    }
  }

  /**
   * Marks an account disabled by operator, clearing stale cooldowns and recording
   * mutation recency for cross-process persistence.
   */
  markAccountDisabled(account: AccountRecord, nowMs = Date.now()): void {
    this.counters.delete(account.id);
    account.health = "disabled";
    account.cooldownUntil = undefined;
    account.lastHealthMessage = "Disabled by operator";
    const obsReset = this.observedResetAtMs.get(account.id) ?? 0;
    this.markAccountMutated(account.id, Math.max(nowMs, obsReset + 1));
  }

  /**
   * Resets in-memory health, cooldowns, circuit breaker counters, and unsupported
   * model markers for a single account (e.g. operator recovery or enable toggle).
   * Callers persisting to `$HEADRACE_HOME/state/auth-state.json` should pair this
   * with `resetAccountsInStore()` so persisted `unsupportedModels` and
   * `providerOutages` do not resurrect on disk merge.
   */
  resetAccountHealth(account: AccountRecord, nowMs = Date.now(), preserveDisabled = false): void {
    this.counters.delete(account.id);
    if (!preserveDisabled || account.health !== "disabled") {
      account.health = "healthy";
    }
    account.cooldownUntil = undefined;
    account.lastHealthMessage = undefined;
    account.unsupportedModels = undefined;
    account.reliabilityScore = Math.max(
      Number.isFinite(account.reliabilityScore) ? account.reliabilityScore : 0.98,
      0.95,
    );
    for (const [provider, events] of this.providerOutages.entries()) {
      const kept = events.filter((e) => e.accountId !== account.id);
      if (kept.length > 0) this.providerOutages.set(provider, kept);
      else this.providerOutages.delete(provider);
    }
    const obsReset = this.observedResetAtMs.get(account.id) ?? 0;
    this.markAccountMutated(account.id, Math.max(nowMs, obsReset + 1));
  }

  /**
   * Atomically removes a specific quota window kind (and its trajectory ring) for
   * an account from `$HEADRACE_HOME/state/auth-state.json` under cross-process lock
   * so cleared windows cannot be resurrected by additive quota snapshot merges.
   */
  async clearQuotaWindowInStore(
    store: HeadraceStore,
    accountId: string,
    kind: QuotaWindowKind,
    nowMs = Date.now(),
    poolId?: string,
  ): Promise<boolean> {
    if (!accountId) return false;
    const safePool = normalizePoolId(poolId);
    store.initDirs();
    let changed = false;
    await withVaultLock(
      store.locksDir,
      "auth-state",
      async () => {
        const existing = store.loadAuthState();
        if (!existing) return;

        const nextAccounts: Record<string, PersistedAccountAuthState> = Object.create(null);
        for (const key of Object.keys(existing.accounts ?? {})) {
          const entry = existing.accounts[key];
          if (!entry) continue;
          if (key === accountId && entry.quota && Array.isArray(entry.quota.windows)) {
            const prevCapturedAt =
              typeof entry.quota.capturedAt === "string" &&
              Number.isFinite(Date.parse(entry.quota.capturedAt))
                ? entry.quota.capturedAt
                : undefined;
            const keptWindows = entry.quota.windows
              .filter((w) => {
                if (!w) return false;
                if (safePool !== undefined) {
                  return !(w.kind === kind && normalizePoolId(w.poolId) === safePool);
                }
                return w.kind !== kind;
              })
              .map((w) => ({
                ...w,
                ...(!w.capturedAt && prevCapturedAt ? { capturedAt: prevCapturedAt } : {}),
              }));
            if (keptWindows.length !== entry.quota.windows.length) {
              changed = true;
              nextAccounts[key] = {
                ...entry,
                quota: {
                  ...entry.quota,
                  capturedAt: new Date(nowMs).toISOString(),
                  windows: keptWindows,
                },
              };
            } else {
              nextAccounts[key] = entry;
            }
          } else {
            nextAccounts[key] = entry;
          }
        }

        const nextTrajectories: NonNullable<PersistedAuthState["trajectories"]> =
          Object.create(null);
        if (existing.trajectories && typeof existing.trajectories === "object") {
          for (const key of Object.keys(existing.trajectories)) {
            const accTraj = existing.trajectories[key];
            if (!accTraj || typeof accTraj !== "object") continue;
            if (key === accountId) {
              const filtered: Partial<
                Record<QuotaTrajectoryKey, (typeof accTraj)[QuotaTrajectoryKey]>
              > = Object.create(null);
              const targetKey = safePool !== undefined ? quotaWindowKey(kind, safePool) : undefined;
              for (const wk of Object.keys(accTraj) as QuotaTrajectoryKey[]) {
                const matches =
                  targetKey !== undefined
                    ? wk === targetKey
                    : parseQuotaWindowKey(wk)?.kind === kind;
                if (matches) {
                  changed = true;
                  continue;
                }
                if (accTraj[wk]) filtered[wk] = accTraj[wk];
              }
              if (Object.keys(filtered).length > 0) {
                nextTrajectories[key] = filtered;
              }
            } else {
              nextTrajectories[key] = accTraj;
            }
          }
        }

        if (!changed) return;

        const { trajectories: _droppedTraj, ...restExisting } = existing;
        store.saveAuthState({
          ...restExisting,
          schemaVersion: 1,
          updatedAt: new Date(nowMs).toISOString(),
          accounts: nextAccounts,
          ...(Object.keys(nextTrajectories).length > 0 ? { trajectories: nextTrajectories } : {}),
        });
      },
      { timeoutMs: 5_000 },
    );
    return changed;
  }

  /**
   * Clears persisted runtime auth lockouts, failure counters, provider outage events,
   * and quota trajectories for specific account IDs (e.g. after `headrace auth login`,
   * `pool add`, or `pool demo`) and records a reset watermark so concurrent sibling
   * processes cannot resurrect pre-reset lockouts.
   */
  async resetAccountsInStore(
    store: HeadraceStore,
    accountIds: readonly string[],
    nowMs = Date.now(),
  ): Promise<void> {
    const idSet = new Set(accountIds.filter((id) => typeof id === "string" && id.length > 0));
    if (idSet.size === 0) return;
    for (const id of idSet) {
      this.counters.delete(id);
      this.dirtyAccounts.delete(id);
      this.accountStateUpdatedAtMs.delete(id);
      this.accountStateOriginAtMs.delete(id);
      this.hydratedAtMs.delete(id);
      const prevObs = this.observedResetAtMs.get(id) ?? 0;
      this.observedResetAtMs.set(id, Math.max(prevObs, nowMs));
    }
    for (const [provider, events] of this.providerOutages.entries()) {
      const kept = events.filter((e) => !idSet.has(e.accountId));
      if (kept.length > 0) this.providerOutages.set(provider, kept);
      else this.providerOutages.delete(provider);
    }
    store.initDirs();
    await withVaultLock(
      store.locksDir,
      "auth-state",
      async () => {
        const existing = store.loadAuthState();

        const nextResetAtMs: Record<string, number> = Object.create(null);
        if (existing?.resetAtMs && typeof existing.resetAtMs === "object") {
          for (const key of Object.keys(existing.resetAtMs)) {
            const ts = existing.resetAtMs[key];
            if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
              nextResetAtMs[key] = ts;
            }
          }
        }
        for (const id of idSet) {
          const prev = Object.hasOwn(nextResetAtMs, id) ? (nextResetAtMs[id] ?? 0) : 0;
          const nextTs = Math.max(prev, nowMs);
          nextResetAtMs[id] = nextTs;
          this.observedResetAtMs.set(id, Math.max(this.observedResetAtMs.get(id) ?? 0, nextTs));
        }

        const nextAccounts: Record<string, PersistedAccountAuthState> = Object.create(null);
        for (const key of Object.keys(existing?.accounts ?? {})) {
          if (idSet.has(key)) continue;
          const val = existing?.accounts[key];
          if (val) nextAccounts[key] = val;
        }

        const nextOutages: Partial<Record<ProviderKind, PersistedProviderOutageEvent[]>> =
          Object.create(null);
        for (const provider of VALID_PROVIDERS) {
          const list = Array.isArray(existing?.providerOutages?.[provider])
            ? existing.providerOutages[provider]
            : [];
          const filtered = list.filter((e) => e && !idSet.has(e.accountId));
          if (filtered.length > 0) {
            nextOutages[provider] = filtered;
          }
        }

        const nextTrajectories: NonNullable<PersistedAuthState["trajectories"]> =
          Object.create(null);
        if (existing?.trajectories && typeof existing.trajectories === "object") {
          for (const key of Object.keys(existing.trajectories)) {
            if (idSet.has(key)) continue;
            const val = existing.trajectories[key];
            if (val) nextTrajectories[key] = val;
          }
        }

        store.saveAuthState({
          schemaVersion: 1,
          updatedAt: new Date(nowMs).toISOString(),
          accounts: nextAccounts,
          providerOutages: nextOutages,
          ...(Object.keys(nextTrajectories).length > 0 ? { trajectories: nextTrajectories } : {}),
          resetAtMs: nextResetAtMs,
        });
      },
      { timeoutMs: 5_000 },
    );
  }

  /**
   * Returns rich per-account auth & resilience diagnostics (effective FSM state,
   * cooldown remaining, proactive token refresh readiness, circuit breaker state,
   * and provider-wide outage dampening).
   */
  getDiagnostics(accounts: readonly AccountRecord[], nowMs = Date.now()): AccountAuthDiagnostics[] {
    const providerMults = this.getProviderHealthMultipliers(nowMs);
    return accounts.map((account) => {
      const c = this.counters.get(account.id);
      const cooldownMs = existingCooldownMs(account);
      const cooldownRemainingMs = cooldownMs > nowMs ? cooldownMs - nowMs : 0;

      let effectiveHealth: AccountHealthState = account.health;
      if (
        (account.health === "throttled_burst" || account.health === "throttled_weekly") &&
        cooldownMs > 0 &&
        cooldownMs <= nowMs
      ) {
        effectiveHealth = "healthy";
      } else if (account.health === "circuit_open" && cooldownMs > 0 && cooldownMs <= nowMs) {
        effectiveHealth = "degraded";
      }

      let tokenTtlFractionRemaining: number | null = null;
      if (account.tokenExpiresAt) {
        const expMs = Date.parse(account.tokenExpiresAt);
        if (Number.isFinite(expMs)) {
          if (nowMs >= expMs) {
            tokenTtlFractionRemaining = 0;
          } else {
            const issuedMs = account.tokenIssuedAt ? Date.parse(account.tokenIssuedAt) : Number.NaN;
            if (Number.isFinite(issuedMs) && expMs > issuedMs) {
              tokenTtlFractionRemaining = Number(
                Math.max(0, Math.min(1, (expMs - nowMs) / (expMs - issuedMs))).toFixed(4),
              );
            } else {
              tokenTtlFractionRemaining = Number(
                Math.max(0, Math.min(1, (expMs - nowMs) / (60 * 60_000))).toFixed(4),
              );
            }
          }
        }
      }

      return {
        accountId: account.id,
        label: account.label,
        provider: account.provider,
        configuredHealth: account.health,
        effectiveHealth,
        reliabilityScore: account.reliabilityScore,
        consecutiveFailures: c?.consecutiveFailures ?? 0,
        consecutiveSuccesses: c?.consecutiveSuccesses ?? 0,
        circuitHalfOpen: c?.circuitHalfOpen ?? false,
        cooldownRemainingMs,
        needsProactiveRefresh: this.needsProactiveRefresh(account, account.tokenIssuedAt, nowMs),
        tokenTtlFractionRemaining,
        providerHealthMultiplier: providerMults[account.provider] ?? 1.0,
        lastProbedAt: account.lastProbedAt,
        lastRefreshedAt: account.lastRefreshedAt,
        lastHealthMessage: account.lastHealthMessage,
      };
    });
  }
}

export function buildHandoffCheckpoint(input: {
  taskId: string;
  fromAccountId: string;
  fromModelId: string;
  reason: ErrorClass;
  worktreePath?: string;
  headSha?: string;
  modifiedFiles: string[];
  verifiedAssertions: string[];
  failingAssertions: string[];
  remainingSteps: string[];
  nowIso?: string;
}): HandoffCheckpoint {
  const createdAt = input.nowIso ?? new Date().toISOString();
  const lines = [
    `# Headrace Mid-Task Handoff (${input.taskId})`,
    `- Trigger: ${input.reason} on ${input.fromAccountId} (${input.fromModelId})`,
    input.worktreePath ? `- Worktree: ${input.worktreePath}` : null,
    input.headSha ? `- Candidate SHA: ${input.headSha}` : null,
    `- Modified files (${input.modifiedFiles.length}): ${input.modifiedFiles.join(", ") || "none"}`,
    `- Verified assertions (${input.verifiedAssertions.length}): ${input.verifiedAssertions.join("; ") || "none yet"}`,
    `- Failing assertions (${input.failingAssertions.length}): ${input.failingAssertions.join("; ") || "none"}`,
    `- Remaining steps: ${input.remainingSteps.join(" -> ") || "complete verification and summarize"}`,
    "Continue directly in the preserved workspace without redoing verified work.",
  ].filter((line): line is string => Boolean(line));

  return {
    checkpointId: `chk_${randomUUID().slice(0, 12)}`,
    createdAt,
    taskId: input.taskId,
    fromAccountId: input.fromAccountId,
    fromModelId: input.fromModelId,
    reason: input.reason,
    worktreePath: input.worktreePath,
    headSha: input.headSha,
    modifiedFiles: [...input.modifiedFiles],
    verifiedAssertions: [...input.verifiedAssertions],
    failingAssertions: [...input.failingAssertions],
    remainingSteps: [...input.remainingSteps],
    resumeBrief: lines.join("\n"),
  };
}
