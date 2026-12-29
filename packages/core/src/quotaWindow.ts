import type { AccountRecord, QuotaTrajectoryKey, QuotaWindow, QuotaWindowKind } from "./types.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_DURATION_BY_KIND: Record<QuotaWindowKind, number> = {
  burst_5h: 5 * HOUR_MS,
  daily: DAY_MS,
  weekly: 7 * DAY_MS,
  monthly: 30 * DAY_MS,
  credits: 30 * DAY_MS,
};

const VALID_WINDOW_KINDS: ReadonlySet<QuotaWindowKind> = new Set([
  "burst_5h",
  "daily",
  "weekly",
  "monthly",
  "credits",
]);

const SAFE_POOL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function getQuotaWindowDurationMs(window: QuotaWindow): number {
  if (Number.isFinite(window.windowDurationMs) && window.windowDurationMs > 0) {
    return window.windowDurationMs;
  }
  return Object.hasOwn(DEFAULT_DURATION_BY_KIND, window.kind)
    ? DEFAULT_DURATION_BY_KIND[window.kind]
    : 5 * HOUR_MS;
}

/**
 * Validates and normalizes an optional quota pool identifier (e.g. `"gemini"`, `"3p"`).
 * Returns `undefined` when omitted or blank; returns `undefined` if unsafe/malformed.
 */
export function normalizePoolId(poolId?: string): string | undefined {
  if (typeof poolId !== "string") return undefined;
  const trimmed = poolId.trim();
  if (!trimmed || UNSAFE_KEYS.has(trimmed) || !SAFE_POOL_ID_REGEX.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Strict validator for user/API-supplied `poolId` inputs. Throws on malformed or prototype keys.
 */
export function assertSafePoolId(poolId: string): string {
  const normalized = normalizePoolId(poolId);
  if (!normalized) {
    throw new Error(
      `Invalid quota poolId '${String(poolId)}': must be 1-48 chars matching ^[a-zA-Z0-9][a-zA-Z0-9._-]*$.`,
    );
  }
  return normalized;
}

/**
 * Builds the canonical map key for a quota window (`poolId ? "${poolId}:${kind}" : kind`),
 * preserving 100% backwards compatibility with legacy un-scoped `QuotaWindowKind` keys.
 */
export function quotaWindowKey(kind: QuotaWindowKind, poolId?: string): QuotaTrajectoryKey {
  const safePool = normalizePoolId(poolId);
  return safePool ? `${safePool}:${kind}` : kind;
}

/**
 * Parses a legacy (`"weekly"`) or pool-scoped (`"gemini:weekly"`) quota window key.
 * Returns `null` for invalid kinds or unsafe keys.
 */
export function parseQuotaWindowKey(
  rawKey: string,
): { poolId?: string; kind: QuotaWindowKind } | null {
  if (typeof rawKey !== "string" || !rawKey || UNSAFE_KEYS.has(rawKey)) return null;
  const colonIdx = rawKey.lastIndexOf(":");
  if (colonIdx < 0) {
    return VALID_WINDOW_KINDS.has(rawKey as QuotaWindowKind)
      ? { kind: rawKey as QuotaWindowKind }
      : null;
  }
  const poolPart = rawKey.slice(0, colonIdx);
  const kindPart = rawKey.slice(colonIdx + 1);
  if (!VALID_WINDOW_KINDS.has(kindPart as QuotaWindowKind)) return null;
  const safePool = normalizePoolId(poolPart);
  if (!safePool) return null;
  return { poolId: safePool, kind: kindPart as QuotaWindowKind };
}

function bareModelSlug(modelId: string): string {
  const slashIdx = modelId.lastIndexOf("/");
  return slashIdx >= 0 ? modelId.slice(slashIdx + 1) : modelId;
}

/**
 * Linear-time glob/prefix model matcher (ReDoS-proof: splits on `*` with no RegExp).
 * Supports exact matches (`gemini-4-neon-high`) and wildcard patterns (`gemini-*`, `claude-*`, `*-pro`).
 */
export function matchesModelPattern(modelId: string, pattern: string): boolean {
  if (typeof modelId !== "string" || typeof pattern !== "string") return false;
  const pat = pattern.trim().toLowerCase();
  if (!pat) return false;
  const candidates = [modelId.trim().toLowerCase(), bareModelSlug(modelId).trim().toLowerCase()];

  for (const target of candidates) {
    if (!target) continue;
    if (!pat.includes("*")) {
      if (target === pat) return true;
      continue;
    }
    const parts = pat.split("*");
    let pos = 0;
    let matched = true;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? "";
      if (i === 0) {
        if (part && !target.startsWith(part)) {
          matched = false;
          break;
        }
        pos = part.length;
      } else if (i === parts.length - 1) {
        if (part && (!target.endsWith(part) || target.length - part.length < pos)) {
          matched = false;
          break;
        }
      } else if (part) {
        const idx = target.indexOf(part, pos);
        if (idx < 0) {
          matched = false;
          break;
        }
        pos = idx + part.length;
      }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Resolves the quota pool identifier for a given `(account, modelId)` pair.
 * Matches exact `quotaPools[poolId].models` first, then `quotaPools[poolId].modelPatterns`
 * (e.g. `gemini-*` -> `"gemini"`, `claude-*`/`gpt-*` -> `"3p"`). When `quotaPools` is omitted
 * on a dual-pool account carrying `"gemini"` / `"3p"` pool-scoped windows, applies those
 * canonical Antigravity heuristics automatically. Returns `undefined` for single-pool accounts.
 */
export function resolveModelQuotaPool(account: AccountRecord, modelId: string): string | undefined {
  if (!modelId) return undefined;
  const normalizedTarget = modelId.trim().toLowerCase();
  const normalizedBare = bareModelSlug(modelId).trim().toLowerCase();

  if (account.quotaPools && typeof account.quotaPools === "object") {
    const poolEntries = Object.keys(account.quotaPools)
      .filter((k) => normalizePoolId(k) !== undefined)
      .map((k) => [k, account.quotaPools?.[k]] as const);

    // 1. Exact model match takes precedence over glob patterns.
    for (const [poolId, cfg] of poolEntries) {
      if (!cfg?.models || !Array.isArray(cfg.models)) continue;
      for (const exact of cfg.models) {
        if (typeof exact !== "string") continue;
        const lower = exact.trim().toLowerCase();
        if (lower === normalizedTarget || lower === normalizedBare) {
          return poolId;
        }
      }
    }

    // 2. Pattern / prefix match (e.g. "gemini-*", "claude-*", "gpt-*").
    for (const [poolId, cfg] of poolEntries) {
      if (!cfg?.modelPatterns || !Array.isArray(cfg.modelPatterns)) continue;
      for (const pattern of cfg.modelPatterns) {
        if (matchesModelPattern(modelId, pattern)) {
          return poolId;
        }
      }
    }
    return undefined;
  }

  // Implicit dual-pool fallback when `quotaPools` is omitted on Antigravity accounts or
  // whenever any canonical pool ("gemini" or "3p") is present in existing quota windows.
  const windowPools = new Set<string>();
  for (const w of account.quota.windows) {
    const safePool = normalizePoolId(w.poolId);
    if (safePool) windowPools.add(safePool);
  }
  const hasCanonicalPoolContext =
    account.provider === "antigravity" || windowPools.has("gemini") || windowPools.has("3p");
  if (!hasCanonicalPoolContext) return undefined;

  if (matchesModelPattern(modelId, "gemini-*")) {
    return "gemini";
  }
  if (matchesModelPattern(modelId, "claude-*") || matchesModelPattern(modelId, "gpt-*")) {
    return "3p";
  }
  return undefined;
}

/**
 * Selects the quota windows governing `poolId`:
 * - When `poolId` is set: returns windows matching `w.poolId === poolId`, falling back to
 *   un-scoped windows (`!w.poolId`) if no pool-specific windows exist.
 * - When `poolId` is undefined: returns un-scoped windows if any exist. When `strictUnscoped`
 *   is true (used for unmatched models on dual-pool accounts), returns `[]` instead of falling
 *   back to unrelated pool-scoped windows; otherwise returns all windows.
 */
export function filterWindowsForPool(
  windows: readonly QuotaWindow[],
  poolId?: string,
  strictUnscoped = false,
): QuotaWindow[] {
  const safePool = normalizePoolId(poolId);
  if (safePool) {
    const scoped = windows.filter((w) => normalizePoolId(w.poolId) === safePool);
    if (scoped.length > 0) return scoped;
    return windows.filter((w) => !normalizePoolId(w.poolId));
  }
  const unscoped = windows.filter((w) => !normalizePoolId(w.poolId));
  if (strictUnscoped) return unscoped;
  return unscoped.length > 0 ? unscoped : [...windows];
}

/**
 * Returns true when an account defines or implicitly uses multiple quota pools
 * (via `quotaPools`, pool-scoped windows, Antigravity's canonical dual-pool mapping,
 * or any model that resolves a non-undefined pool via `resolveModelQuotaPool`).
 */
export function hasPoolScopedQuota(account: AccountRecord): boolean {
  if (account.quotaPools && Object.keys(account.quotaPools).some((k) => normalizePoolId(k))) {
    return true;
  }
  if (account.quota.windows.some((w) => normalizePoolId(w.poolId) !== undefined)) {
    return true;
  }
  if (account.provider === "antigravity") {
    return true;
  }
  return account.models.some((m) => resolveModelQuotaPool(account, m) !== undefined);
}
