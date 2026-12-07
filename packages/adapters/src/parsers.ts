import type { ProviderKind, QuotaSnapshot, QuotaWindow } from "@headrace/core";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function parseDurationStringMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const plainNumber = Number(trimmed);
  if (Number.isFinite(plainNumber) && plainNumber >= 0) {
    return plainNumber * 1000;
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
  return matched ? Math.round(totalMs) : undefined;
}

function getHeaderCaseInsensitive(
  headers: Headers | Record<string, string | undefined>,
  name: string,
): string | undefined {
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * Zero-burn HTTP rate-limit header parser supporting OpenAI, Anthropic, and
 * OpenAI-compatible gateway headers.
 */
export function parseHttpRateLimitHeaders(
  headers: Headers | Record<string, string | undefined>,
  nowMs = Date.now(),
): { snapshot?: QuotaSnapshot; retryAfterMs?: number; resetsAt?: string } {
  const retryAfterRaw = getHeaderCaseInsensitive(headers, "retry-after");
  let retryAfterMs: number | undefined;
  if (retryAfterRaw) {
    const secs = Number(retryAfterRaw);
    if (Number.isFinite(secs)) {
      retryAfterMs = Math.max(0, secs * 1000);
    } else {
      const dateMs = Date.parse(retryAfterRaw);
      if (Number.isFinite(dateMs)) retryAfterMs = Math.max(0, dateMs - nowMs);
    }
  }

  const tokenLimit = Number(
    getHeaderCaseInsensitive(headers, "x-ratelimit-limit-tokens") ??
      getHeaderCaseInsensitive(headers, "anthropic-ratelimit-tokens-limit"),
  );
  const tokenRemaining = Number(
    getHeaderCaseInsensitive(headers, "x-ratelimit-remaining-tokens") ??
      getHeaderCaseInsensitive(headers, "anthropic-ratelimit-tokens-remaining"),
  );
  const tokenResetRaw =
    getHeaderCaseInsensitive(headers, "x-ratelimit-reset-tokens") ??
    getHeaderCaseInsensitive(headers, "anthropic-ratelimit-tokens-reset");

  const reqLimit = Number(
    getHeaderCaseInsensitive(headers, "x-ratelimit-limit-requests") ??
      getHeaderCaseInsensitive(headers, "anthropic-ratelimit-requests-limit"),
  );
  const reqRemaining = Number(
    getHeaderCaseInsensitive(headers, "x-ratelimit-remaining-requests") ??
      getHeaderCaseInsensitive(headers, "anthropic-ratelimit-requests-remaining"),
  );
  const reqResetRaw =
    getHeaderCaseInsensitive(headers, "x-ratelimit-reset-requests") ??
    getHeaderCaseInsensitive(headers, "anthropic-ratelimit-requests-reset");

  const parseResetIso = (raw: string | undefined, fallbackMs: number): string => {
    if (raw) {
      const asDate = Date.parse(raw);
      if (Number.isFinite(asDate) && raw.includes("-")) {
        return new Date(asDate).toISOString();
      }
      const dur = parseDurationStringMs(raw);
      if (dur !== undefined) return new Date(nowMs + dur).toISOString();
    }
    return new Date(nowMs + fallbackMs).toISOString();
  };

  const windows: QuotaWindow[] = [];
  if (Number.isFinite(tokenLimit) && tokenLimit > 0 && Number.isFinite(tokenRemaining)) {
    windows.push({
      kind: "burst_5h",
      remainingFraction: Math.max(0, Math.min(1, tokenRemaining / tokenLimit)),
      windowDurationMs: HOUR_MS,
      resetsAt: parseResetIso(tokenResetRaw, MINUTE_MS),
      remainingUnits: tokenRemaining,
      totalUnits: tokenLimit,
    });
  } else if (Number.isFinite(reqLimit) && reqLimit > 0 && Number.isFinite(reqRemaining)) {
    windows.push({
      kind: "burst_5h",
      remainingFraction: Math.max(0, Math.min(1, reqRemaining / reqLimit)),
      windowDurationMs: HOUR_MS,
      resetsAt: parseResetIso(reqResetRaw, MINUTE_MS),
      remainingUnits: reqRemaining,
      totalUnits: reqLimit,
    });
  }

  const resetsAt =
    windows[0]?.resetsAt ??
    (retryAfterMs !== undefined ? new Date(nowMs + retryAfterMs).toISOString() : undefined);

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
    resetsAt,
  };
}

interface RawWindowLike {
  usedPercent?: number;
  utilization?: number;
  windowDurationMins?: number;
  resetsAt?: number | string;
  resets_at?: number | string;
}

function toIsoTimestamp(raw: number | string | undefined, fallbackMs: number): string {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 10_000_000_000 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function normalizePercentUsed(w: RawWindowLike): number | undefined {
  if (typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent)) {
    return Math.max(0, Math.min(100, w.usedPercent));
  }
  if (typeof w.utilization === "number" && Number.isFinite(w.utilization)) {
    const scaled = w.utilization <= 1 ? w.utilization * 100 : w.utilization;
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
      typeof obj.windowDurationMins === "number" && obj.windowDurationMins > 0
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
      resetsAt: toIsoTimestamp(obj.resetsAt ?? obj.resets_at, nowMs + durationMs),
    });
  };

  // Codex-shaped rateLimits payload
  const rateLimits =
    payload.rateLimits && typeof payload.rateLimits === "object"
      ? (payload.rateLimits as Record<string, unknown>)
      : payload;
  maybeAddWindow(rateLimits.primary, "burst_5h", 5 * HOUR_MS);
  maybeAddWindow(rateLimits.secondary, "weekly", 7 * DAY_MS);

  // Claude-shaped usage payload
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
