import { randomUUID } from "node:crypto";
import type {
  AccountHealthState,
  AccountRecord,
  AuthErrorSignal,
  ErrorClass,
  FailoverAction,
  HandoffCheckpoint,
  ProviderKind,
} from "./types.js";
import {
  type VaultLockHandle,
  type VaultLockOptions,
  VaultLockTimeoutError,
  acquireVaultLock,
} from "./vaultLock.js";

const MIN_COOLDOWN_MS = 1_000;
const MAX_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_BURST_COOLDOWN_MS = 15 * 60 * 1000;
const DEFAULT_WEEKLY_COOLDOWN_MS = 60 * 60 * 1000;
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
    text.includes("insufficient_quota") ||
    text.includes("credit balance")
  );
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
    return "auth_expired";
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
    text.includes("invalid_api_key")
  ) {
    return "auth_expired";
  }

  if (
    text.includes("rate_limit") ||
    text.includes("rate limit") ||
    text.includes("usage limit") ||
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

  if (
    text.includes("context_length_exceeded") ||
    text.includes("invalid_request") ||
    text.includes("maximum context length")
  ) {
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
}

interface ProviderOutageEvent {
  accountId: string;
  atMs: number;
}

export interface RefreshResult {
  refreshed: boolean;
  tokenExpiresAt?: string;
  errorMessage?: string;
  /** True when refresh did not run because another process held the account lock. */
  retryable?: boolean;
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

  constructor(options: AuthBrokerOptions = {}) {
    this.lockDir = options.lockDir;
    this.lockOptions = options.lockOptions;
  }

  private getCounters(accountId: string): AccountRuntimeCounters {
    let entry = this.counters.get(accountId);
    if (!entry) {
      entry = { consecutiveFailures: 0, consecutiveSuccesses: 0 };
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
  ): Promise<RefreshResult> {
    const existing = this.inFlightRefreshes.get(account.id);
    if (existing) {
      return existing;
    }

    const previousState = account.health;
    account.health = "auth_refreshing";

    const promise = Promise.resolve()
      .then(() =>
        this.lockDir ? this.runUnderRefreshLock(this.lockDir, account.id, refreshFn) : refreshFn(),
      )
      .then((result): RefreshResult => {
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
          }
          account.tokenExpiresAt = result.tokenExpiresAt ?? account.tokenExpiresAt;
          account.lastHealthMessage = "OAuth session refreshed cleanly.";
        } else {
          account.health =
            currentState === "disabled" || previousState === "disabled"
              ? "disabled"
              : "auth_expired";
          account.lastHealthMessage =
            result.errorMessage ?? "Token refresh rejected; manual re-authentication required.";
        }
        return result;
      })
      .catch((err): RefreshResult => {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof VaultLockTimeoutError || err instanceof RefreshLockUnavailableError) {
          // Another process is still refreshing this account. That is contention, not an
          // auth failure: keep the account's prior state instead of locking it out.
          if (account.health === "auth_refreshing") {
            account.health = previousState;
          }
          account.lastHealthMessage = `Token refresh deferred: ${message}`;
          return { refreshed: false, errorMessage: message, retryable: true };
        }
        account.health =
          account.health === "disabled" || previousState === "disabled"
            ? "disabled"
            : "auth_expired";
        account.lastHealthMessage = `Token refresh threw: ${message}`;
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
    tokenIssuedAtIso: string | undefined,
    nowMs = Date.now(),
  ): boolean {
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
        account.lastHealthMessage = `Cooldown elapsed; recovered from ${prev}.`;
        transitions.push(`${account.id}: ${prev} -> healthy`);
      } else if (account.health === "circuit_open") {
        account.health = "degraded";
        account.cooldownUntil = undefined;
        account.lastHealthMessage = "Circuit breaker half-open; eligible for cautious probe.";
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
      account.lastHealthMessage = "Recovered to healthy after successful completion.";
    } else if (account.health === "circuit_open" && !activeLockout) {
      account.health = "degraded";
      account.cooldownUntil = undefined;
      account.lastHealthMessage = "Half-open probe succeeded; monitoring in degraded state.";
    } else if (account.health === "degraded" && c.consecutiveSuccesses >= 2) {
      account.health = "healthy";
      account.lastHealthMessage = "Recovered to healthy after consecutive successes.";
    }
  }

  recordError(account: AccountRecord, signal: AuthErrorSignal, nowMs = Date.now()): FailoverAction {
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
        signal.retryAfterMs,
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
      return {
        errorClass,
        nextAccountState: account.health,
        action: "refresh_then_failover",
        consumesTaskAttempt: false,
        operatorAlert: `Re-authenticate ${account.label} (${account.id}) via 'headrace auth login ${account.id}'.`,
        summary: `${account.label} returned auth error; run single-flight refresh or fail over and alert operator.`,
      };
    }

    // provider_outage or network_transient
    c.consecutiveFailures += 1;
    c.consecutiveSuccesses = 0;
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

    if (c.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      const cooldownIso = new Date(nowMs + CIRCUIT_OPEN_COOLDOWN_MS).toISOString();
      if (!lockedOut) {
        account.health = "circuit_open";
        const prevCooldown = existingCooldownMs(account);
        if (prevCooldown < nowMs + CIRCUIT_OPEN_COOLDOWN_MS) {
          account.cooldownUntil = cooldownIso;
        }
      }
      account.lastHealthMessage = `Circuit opened after ${c.consecutiveFailures} consecutive failures.`;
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
