import {
  type ProviderKind,
  type QuotaSnapshot,
  type QuotaWindow,
  type QuotaWindowKind,
  normalizePoolId,
  quotaWindowKey,
} from "@headrace/core";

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
  used_percent?: number;
  utilization?: number;
  remainingFraction?: number;
  remaining_fraction?: number;
  windowDurationMins?: number;
  window_minutes?: number;
  resetsAt?: number | string;
  resets_at?: number | string;
  reset_time?: number | string;
  status?: string;
}

function parseRawTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw < 1e14) {
    return raw >= 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d{9,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n >= 0) {
        return n >= 1e12 ? n : n * 1000;
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function toIsoTimestamp(
  raw: number | string | undefined,
  nowMs: number,
  fallbackMs: number,
): string {
  const ms = parseRawTimestampMs(raw);
  if (ms !== undefined) {
    return new Date(clampResetMs(ms, nowMs)).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function normalizePercentUsed(w: RawWindowLike): number | undefined {
  const rawUsed = typeof w.usedPercent === "number" ? w.usedPercent : w.used_percent;
  if (typeof rawUsed === "number" && Number.isFinite(rawUsed)) {
    return Math.max(0, Math.min(100, rawUsed));
  }
  if (typeof w.utilization === "number" && Number.isFinite(w.utilization)) {
    const scaled = w.utilization >= 0 && w.utilization <= 1 ? w.utilization * 100 : w.utilization;
    return Math.max(0, Math.min(100, scaled));
  }
  const rawRem =
    typeof w.remainingFraction === "number" ? w.remainingFraction : w.remaining_fraction;
  if (typeof rawRem === "number" && Number.isFinite(rawRem)) {
    const frac = rawRem > 1 && rawRem <= 100 ? rawRem / 100 : rawRem;
    return Math.max(0, Math.min(100, (1 - clamp01(frac)) * 100));
  }
  return undefined;
}

function mapClaudeRateLimitKind(
  rawType: string,
): { kind: QuotaWindowKind; durationMs: number } | null {
  const lower = rawType.trim().toLowerCase();
  if (lower === "five_hour" || lower === "5h" || lower === "burst_5h" || lower === "session") {
    return { kind: "burst_5h", durationMs: 5 * HOUR_MS };
  }
  if (lower === "seven_day" || lower === "7d" || lower === "weekly") {
    return { kind: "weekly", durationMs: 7 * DAY_MS };
  }
  if (lower === "daily" || lower === "one_day" || lower === "1d") {
    return { kind: "daily", durationMs: DAY_MS };
  }
  if (lower === "monthly" || lower === "thirty_day" || lower === "30d") {
    return { kind: "monthly", durationMs: 30 * DAY_MS };
  }
  return null;
}

function inferAgyPoolId(groupName: string, bucketId: string): string {
  const bLower = bucketId.trim().toLowerCase();
  if (bLower.startsWith("gemini-")) return "gemini";
  if (bLower.startsWith("3p-")) return "3p";
  const gLower = groupName.trim().toLowerCase();
  if (gLower.includes("gemini")) return "gemini";
  if (gLower.includes("claude") || gLower.includes("gpt") || gLower.includes("3p")) return "3p";
  const slug = gLower.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalizePoolId(slug.slice(0, 32)) ?? "default";
}

function inferAgyWindowKind(
  windowLabel: string,
  bucketId: string,
): { kind: QuotaWindowKind; durationMs: number } | null {
  const wLower = windowLabel.trim().toLowerCase();
  const bLower = bucketId.trim().toLowerCase();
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

/**
 * Parses `agy usage --json` output (`command.data.groups[]` or `{ groups[] }`) into
 * pool-scoped `QuotaWindow[]` inside a unified `QuotaSnapshot`:
 * - `gemini-weekly` -> `weekly` / `poolId: "gemini"`
 * - `gemini-5h` -> `burst_5h` / `poolId: "gemini"`
 * - `3p-weekly` -> `weekly` / `poolId: "3p"`
 * - `3p-5h` -> `burst_5h` / `poolId: "3p"`
 * Synthesizes `resetsAt = nowMs + durationMs` whenever `reset_time` is omitted (e.g. at 100%).
 */
export function parseAgyUsagePayload(raw: unknown, nowMs = Date.now()): QuotaSnapshot {
  const capturedAt = new Date(nowMs).toISOString();
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { capturedAt, source: "cli_rpc", windows: [] };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { capturedAt, source: "cli_rpc", windows: [] };
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { capturedAt, source: "cli_rpc", windows: [] };
  }

  const root = parsed as {
    command?: { data?: { groups?: unknown } };
    data?: { groups?: unknown };
    groups?: unknown;
  };
  const groups = Array.isArray(root.command?.data?.groups)
    ? root.command.data.groups
    : Array.isArray(root.data?.groups)
      ? root.data.groups
      : Array.isArray(root.groups)
        ? root.groups
        : [];

  const deduped = new Map<string, QuotaWindow>();

  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) continue;
    const grp = rawGroup as { name?: unknown; buckets?: unknown };
    const groupName = typeof grp.name === "string" ? grp.name : "";
    const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];

    for (const rawBucket of buckets) {
      if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) continue;
      const b = rawBucket as {
        id?: unknown;
        window?: unknown;
        remaining_fraction?: unknown;
        remainingFraction?: unknown;
        reset_time?: unknown;
        resetTime?: unknown;
        resetsAt?: unknown;
        resets_at?: unknown;
      };
      const bucketId = typeof b.id === "string" ? b.id : "";
      const windowLabel = typeof b.window === "string" ? b.window : "";
      const kindInfo = inferAgyWindowKind(windowLabel, bucketId);
      if (!kindInfo) continue;

      const rawFrac =
        typeof b.remaining_fraction === "number" ? b.remaining_fraction : b.remainingFraction;
      if (typeof rawFrac !== "number" || !Number.isFinite(rawFrac)) continue;

      const poolId = inferAgyPoolId(groupName, bucketId);
      const rawReset = b.reset_time ?? b.resetTime ?? b.resetsAt ?? b.resets_at;
      const parsedResetMs = parseRawTimestampMs(rawReset);
      const resetsAt =
        parsedResetMs !== undefined
          ? new Date(clampResetMs(parsedResetMs, nowMs)).toISOString()
          : new Date(nowMs + kindInfo.durationMs).toISOString();

      const win: QuotaWindow = {
        kind: kindInfo.kind,
        poolId,
        remainingFraction: round4(clamp01(rawFrac)),
        windowDurationMs: kindInfo.durationMs,
        resetsAt,
        capturedAt,
      };
      deduped.set(quotaWindowKey(win.kind, win.poolId), win);
    }
  }

  return {
    capturedAt,
    source: "cli_rpc",
    windows: [...deduped.values()],
  };
}

function asObject(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

/**
 * Normalizes zero-burn CLI quota payloads from Codex (`primary` / `secondary` camelCase
 * or snake_case rollout windows, plus `rateLimitsByLimitId.codex`), Claude Code
 * (`five_hour` / `seven_day` usage windows and 429 `quotaLimits`), and Antigravity
 * (`command.data.groups[]`) into a unified QuotaSnapshot.
 */
export function parseCliQuotaPayload(
  provider: ProviderKind,
  payload: Record<string, unknown>,
  nowMs = Date.now(),
): QuotaSnapshot {
  if (
    provider === "antigravity" ||
    Array.isArray(asObject(asObject(payload.command)?.data)?.groups) ||
    Array.isArray(payload.groups)
  ) {
    const agySnap = parseAgyUsagePayload(payload, nowMs);
    if (agySnap.windows.length > 0 || provider === "antigravity") {
      return agySnap;
    }
  }

  const windows: QuotaWindow[] = [];
  const seenKeys = new Set<string>();
  let limitReached: string | undefined;

  const pushUniqueWindow = (win: QuotaWindow) => {
    const key = quotaWindowKey(win.kind, win.poolId);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    windows.push(win);
  };

  const maybeAddWindow = (
    raw: unknown,
    defaultKind: QuotaWindow["kind"],
    defaultDurationMs: number,
  ) => {
    const obj = asObject(raw) as RawWindowLike | undefined;
    if (!obj) return;
    const used = normalizePercentUsed(obj);
    if (used === undefined) return;
    const rawDurationMins =
      typeof obj.windowDurationMins === "number" ? obj.windowDurationMins : obj.window_minutes;
    const durationMs =
      typeof rawDurationMins === "number" && Number.isFinite(rawDurationMins) && rawDurationMins > 0
        ? Math.round(rawDurationMins * MINUTE_MS)
        : defaultDurationMs;
    const kind: QuotaWindow["kind"] =
      durationMs <= 12 * HOUR_MS
        ? "burst_5h"
        : durationMs <= 2 * DAY_MS
          ? "daily"
          : durationMs <= 14 * DAY_MS
            ? "weekly"
            : defaultKind === "credits"
              ? "credits"
              : "monthly";

    pushUniqueWindow({
      kind,
      remainingFraction: round4((100 - used) / 100),
      windowDurationMs: durationMs,
      resetsAt: toIsoTimestamp(
        obj.resetsAt ?? obj.resets_at ?? obj.reset_time,
        nowMs,
        nowMs + durationMs,
      ),
    });
  };

  const extractCodexBucketGroup = (group: Record<string, unknown> | undefined) => {
    if (!group) return;
    maybeAddWindow(group.primary, "burst_5h", 5 * HOUR_MS);
    maybeAddWindow(group.secondary, "weekly", 7 * DAY_MS);
    if (!limitReached) {
      const rawReached = group.rateLimitReachedType ?? group.rate_limit_reached_type;
      if (typeof rawReached === "string" && rawReached.trim()) {
        limitReached = rawReached.trim();
      }
    }
  };

  // Codex: support camelCase `rateLimits`, snake_case `rate_limits`, `rateLimitsByLimitId.codex`,
  // `rate_limits_by_limit_id.codex`, and direct top-level `{ primary, secondary }`.
  const camelRateLimits = asObject(payload.rateLimits);
  const snakeRateLimits = asObject(payload.rate_limits);
  const byLimitId =
    asObject(payload.rateLimitsByLimitId) ?? asObject(payload.rate_limits_by_limit_id);
  const codexById = byLimitId ? asObject(byLimitId.codex) : undefined;

  extractCodexBucketGroup(camelRateLimits);
  extractCodexBucketGroup(snakeRateLimits);
  extractCodexBucketGroup(codexById);
  if (!camelRateLimits && !snakeRateLimits && !codexById) {
    extractCodexBucketGroup(payload);
  }

  // Claude Code standard usage windows (`five_hour` / `seven_day` / `monthly`)
  maybeAddWindow(payload.five_hour, "burst_5h", 5 * HOUR_MS);
  maybeAddWindow(payload.seven_day, "weekly", 7 * DAY_MS);
  maybeAddWindow(payload.monthly, "monthly", 30 * DAY_MS);

  // Claude Code 429 `quotaLimits` (flat `{ status: "rejected", rateLimitType, resetsAt }`
  // or keyed `{ five_hour: { status: "rejected", resetsAt }, seven_day: { ... } }`)
  const parseClaudeQuotaLimits = (rawQl: unknown) => {
    const ql = asObject(rawQl);
    if (!ql) return;

    const addClaudeLimitEntry = (rawType: string, entry: Record<string, unknown>) => {
      const mapped = mapClaudeRateLimitKind(rawType);
      if (!mapped) return;
      const rawReset = entry.resetsAt ?? entry.resets_at ?? entry.reset_time;
      const resetMs = parseRawTimestampMs(rawReset);
      const status = typeof entry.status === "string" ? entry.status.trim().toLowerCase() : "";
      const isRejected = status === "rejected" || entry.rejected === true;
      const usedFromMetrics = normalizePercentUsed(entry as RawWindowLike);

      // Skip already-expired 429 rejection entries when an explicit past resetsAt was recorded.
      if (
        isRejected &&
        usedFromMetrics === undefined &&
        resetMs !== undefined &&
        resetMs <= nowMs
      ) {
        return;
      }
      const used = usedFromMetrics ?? (isRejected ? 100 : undefined);
      if (used === undefined) return;

      const resetsAt =
        resetMs !== undefined
          ? new Date(clampResetMs(resetMs, nowMs)).toISOString()
          : new Date(nowMs + mapped.durationMs).toISOString();

      pushUniqueWindow({
        kind: mapped.kind,
        remainingFraction: round4((100 - used) / 100),
        windowDurationMs: mapped.durationMs,
        resetsAt,
      });
      if (isRejected && !limitReached) {
        limitReached = rawType.trim();
      }
    };

    const flatType = ql.rateLimitType ?? ql.rate_limit_type;
    if (typeof flatType === "string" && flatType.trim()) {
      addClaudeLimitEntry(flatType, ql);
    }

    for (const key of ["five_hour", "seven_day", "daily", "monthly"] as const) {
      const nested = asObject(ql[key]);
      if (nested) {
        addClaudeLimitEntry(key, nested);
      }
    }
  };

  if (payload.quotaLimits !== undefined) {
    parseClaudeQuotaLimits(payload.quotaLimits);
  }
  if (payload.rateLimitType !== undefined || payload.rate_limit_type !== undefined) {
    parseClaudeQuotaLimits(payload);
  }

  return {
    capturedAt: new Date(nowMs).toISOString(),
    source: "cli_rpc",
    windows,
    limitReached,
  };
}
