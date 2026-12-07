import type { ProviderKind, QuotaSnapshot, QuotaWindow } from "@headrace/core";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MAX_RESET_HORIZON_MS = 365 * DAY_MS;

function parseFiniteHeaderNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseDurationStringMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return undefined;
    // Plain large integers are Unix timestamps, not relative seconds.
    if (num >= 1e9) return undefined;
    return Math.round(num * 1000);
  }

  let totalMs = 0;
  let matched = false;
  const regex = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi;
  let match = regex.exec(trimmed);
  while (match !== null) {
    matched = true;
    const value = Number(match[1]);
    const unit = (match[2] ?? "").toLowerCase();
    if (unit === "ms") totalMs += value;
    else if (unit === "s") totalMs += value * 1000;
    else if (unit === "m") totalMs += value * MINUTE_MS;
    else if (unit === "h") totalMs += value * HOUR_MS;
    else if (unit === "d") totalMs += value * DAY_MS;
    match = regex.exec(trimmed);
  }
  return matched && Number.isFinite(totalMs) ? Math.round(totalMs) : undefined;
}

function getHeaderCaseInsensitive(
  headers: Headers | Record<string, string | undefined>,
  name: string,
): string | undefined {
  let raw: string | undefined;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    raw = headers.get(name) ?? undefined;
  } else {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) {
        raw = v;
        break;
      }
    }
  }
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampResetMs(targetMs: number, nowMs: number): number {
  if (!Number.isFinite(targetMs)) return nowMs + MINUTE_MS;
  return Math.max(nowMs, Math.min(targetMs, nowMs + MAX_RESET_HORIZON_MS));
}

function parseResetTimestampMs(
  raw: string | undefined,
  nowMs: number,
  fallbackDurationMs: number,
): number {
  if (!raw) return nowMs + fallbackDurationMs;
  const trimmed = raw.trim();

  // Plain integer: distinguish relative seconds vs Unix epoch seconds vs Unix epoch ms.
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num >= 0) {
      if (num >= 1e14) {
        // Reject microsecond/nanosecond garbage safely instead of throwing RangeError.
        return nowMs + fallbackDurationMs;
      }
      if (num >= 1e12) {
        return clampResetMs(num, nowMs);
      }
      if (num >= 1e9) {
        return clampResetMs(num * 1000, nowMs);
      }
      return clampResetMs(nowMs + num * 1000, nowMs);
    }
  }

  // Relative duration string like "2m30s" or "1h15m".
  const durMs = parseDurationStringMs(trimmed);
  if (durMs !== undefined) {
    return clampResetMs(nowMs + durMs, nowMs);
  }

  // ISO-8601 or RFC-7231 HTTP date (e.g., "Sun, 06 Dec 2026 20:05:00 GMT").
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return clampResetMs(dateMs, nowMs);
  }

  return nowMs + fallbackDurationMs;
}

/**
 * Zero-burn HTTP rate-limit header parser supporting OpenAI, Anthropic, and
 * OpenAI-compatible gateway headers (relative durations, Unix epochs, and HTTP-dates).
 */
export function parseHttpRateLimitHeaders(
  headers: Headers | Record<string, string | undefined>,
  nowMs = Date.now(),
): { snapshot?: QuotaSnapshot; retryAfterMs?: number; resetsAt?: string } {
  const retryAfterRaw = getHeaderCaseInsensitive(headers, "retry-after");
  let retryAfterMs: number | undefined;
  if (retryAfterRaw) {
    const secs = parseFiniteHeaderNumber(retryAfterRaw);
    if (secs !== undefined && secs >= 0 && secs < 1e9) {
      retryAfterMs = Math.min(Math.round(secs * 1000), MAX_RESET_HORIZON_MS);
    } else {
      const dateMs = Date.parse(retryAfterRaw);
      if (Number.isFinite(dateMs)) {
        retryAfterMs = Math.max(0, Math.min(dateMs - nowMs, MAX_RESET_HORIZON_MS));
      }
    }
  }

  const tokenLimit = parseFiniteHeaderNumber(
    getHeaderCaseInsensitive(headers, "x-ratelimit-limit-tokens") ??
      getHeaderCaseInsensitive(headers, "anthropic-ratelimit-tokens-limit"),
  );
  const tokenRemaining = parseFiniteHeaderNumber(
    getHeaderCaseInsensitive(headers, "x-ratelimit-remaining-tokens") ??
      getHeaderCaseInsensitive(headers, "anthropic-ratelimit-tokens-remaining"),
  );
  const tokenResetRaw =
    getHeaderCaseInsensitive(headers, "x-ratelimit-reset-tokens") ??
    getHeaderCaseInsensitive(headers, "anthropic-ratelimit-tokens-reset");

  const reqLimit = parseFiniteHeaderNumber(
    getHeaderCaseInsensitive(headers, "x-ratelimit-limit-requests") ??
      getHeaderCaseInsensitive(headers, "anthropic-ratelimit-requests-limit"),
  );
  const reqRemaining = parseFiniteHeaderNumber(
    getHeaderCaseInsensitive(headers, "x-ratelimit-remaining-requests") ??
      getHeaderCaseInsensitive(headers, "anthropic-ratelimit-requests-remaining"),
  );
  const reqResetRaw =
    getHeaderCaseInsensitive(headers, "x-ratelimit-reset-requests") ??
    getHeaderCaseInsensitive(headers, "anthropic-ratelimit-requests-reset");

  const candidates: Array<{
    remainingFraction: number;
    resetMs: number;
    remainingUnits: number;
    totalUnits: number;
  }> = [];

  if (tokenLimit !== undefined && tokenLimit > 0 && tokenRemaining !== undefined) {
    candidates.push({
      remainingFraction: Math.max(0, Math.min(1, tokenRemaining / tokenLimit)),
      resetMs: parseResetTimestampMs(tokenResetRaw, nowMs, MINUTE_MS),
      remainingUnits: tokenRemaining,
      totalUnits: tokenLimit,
    });
  }
  if (reqLimit !== undefined && reqLimit > 0 && reqRemaining !== undefined) {
    candidates.push({
      remainingFraction: Math.max(0, Math.min(1, reqRemaining / reqLimit)),
      resetMs: parseResetTimestampMs(reqResetRaw, nowMs, MINUTE_MS),
      remainingUnits: reqRemaining,
      totalUnits: reqLimit,
    });
  }

  const windows: QuotaWindow[] = [];
  let tightestResetMs: number | undefined;
  if (candidates.length > 0) {
    // Pick the tightest remaining fraction so an exhausted RPM limit isn't masked by full TPM.
    candidates.sort((a, b) => a.remainingFraction - b.remainingFraction);
    const tightest = candidates[0];
    if (tightest) {
      tightestResetMs = tightest.resetMs;
      const inferredDurationMs = Math.max(MINUTE_MS, tightest.resetMs - nowMs);
      windows.push({
        kind: "burst_5h",
        remainingFraction: Math.round(tightest.remainingFraction * 10_000) / 10_000,
        windowDurationMs: inferredDurationMs,
        resetsAt: new Date(tightest.resetMs).toISOString(),
        remainingUnits: tightest.remainingUnits,
        totalUnits: tightest.totalUnits,
      });
    }
  }

  const retryEndMs = retryAfterMs !== undefined ? nowMs + retryAfterMs : undefined;
  const effectiveResetMs =
    tightestResetMs !== undefined && retryEndMs !== undefined
      ? Math.max(tightestResetMs, retryEndMs)
      : (tightestResetMs ?? retryEndMs);

  return {
    snapshot:
      windows.length > 0
        ? {
            capturedAt: new Date(nowMs).toISOString(),
            source: "http_headers",
            windows,
          }
        : undefined,
    retryAfterMs,
    resetsAt:
      effectiveResetMs !== undefined
        ? new Date(clampResetMs(effectiveResetMs, nowMs)).toISOString()
        : undefined,
  };
}

interface RawWindowLike {
  usedPercent?: number;
  utilization?: number;
  windowDurationMins?: number;
  resetsAt?: number | string;
  resets_at?: number | string;
}

function toIsoTimestamp(
  raw: number | string | undefined,
  nowMs: number,
  fallbackMs: number,
): string {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw < 1e14) {
    const ms = raw >= 1e12 ? raw : raw * 1000;
    return new Date(clampResetMs(ms, nowMs)).toISOString();
  }
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return new Date(clampResetMs(parsed, nowMs)).toISOString();
    }
  }
  return new Date(fallbackMs).toISOString();
}

function normalizePercentUsed(w: RawWindowLike): number | undefined {
  if (typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent)) {
    return Math.max(0, Math.min(100, w.usedPercent));
  }
  if (typeof w.utilization === "number" && Number.isFinite(w.utilization)) {
    const scaled = w.utilization >= 0 && w.utilization <= 1 ? w.utilization * 100 : w.utilization;
    return Math.max(0, Math.min(100, scaled));
  }
  return undefined;
}

/**
 * Normalizes zero-burn CLI quota payloads from Codex (`primary` / `secondary` windows)
 * and Claude Code (`five_hour` / `seven_day` usage windows) into a unified QuotaSnapshot.
 */
export function parseCliQuotaPayload(
  _provider: ProviderKind,
  payload: Record<string, unknown>,
  nowMs = Date.now(),
): QuotaSnapshot {
  const windows: QuotaWindow[] = [];

  const maybeAddWindow = (
    raw: unknown,
    defaultKind: QuotaWindow["kind"],
    defaultDurationMs: number,
  ) => {
    if (!raw || typeof raw !== "object") return;
    const obj = raw as RawWindowLike;
    const used = normalizePercentUsed(obj);
    if (used === undefined) return;
    const durationMs =
      typeof obj.windowDurationMins === "number" &&
      Number.isFinite(obj.windowDurationMins) &&
      obj.windowDurationMins > 0
        ? obj.windowDurationMins * MINUTE_MS
        : defaultDurationMs;
    const kind: QuotaWindow["kind"] =
      durationMs <= 12 * HOUR_MS
        ? "burst_5h"
        : durationMs <= 2 * DAY_MS
          ? "daily"
          : durationMs <= 14 * DAY_MS
            ? "weekly"
            : defaultKind;

    windows.push({
      kind,
      remainingFraction: Math.round(((100 - used) / 100) * 10_000) / 10_000,
      windowDurationMs: durationMs,
      resetsAt: toIsoTimestamp(obj.resetsAt ?? obj.resets_at, nowMs, nowMs + durationMs),
    });
  };

  const rateLimits =
    payload.rateLimits && typeof payload.rateLimits === "object"
      ? (payload.rateLimits as Record<string, unknown>)
      : payload;
  maybeAddWindow(rateLimits.primary, "burst_5h", 5 * HOUR_MS);
  maybeAddWindow(rateLimits.secondary, "weekly", 7 * DAY_MS);

  maybeAddWindow(payload.five_hour, "burst_5h", 5 * HOUR_MS);
  maybeAddWindow(payload.seven_day, "weekly", 7 * DAY_MS);
  maybeAddWindow(payload.monthly, "monthly", 30 * DAY_MS);

  return {
    capturedAt: new Date(nowMs).toISOString(),
    source: "cli_rpc",
    windows,
    limitReached:
      typeof rateLimits.rateLimitReachedType === "string"
        ? rateLimits.rateLimitReachedType
        : undefined,
  };
}
