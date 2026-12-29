import type { AccountRecord } from "./types.js";

export type AnthropicModelTier = "opus" | "sonnet" | "haiku";

export interface AnthropicModelResolution {
  /** Trimmed raw model identifier received from the client. */
  original: string;
  /** Canonical Headrace pool model identifier. */
  canonical: string;
  /** Recognized Claude model tier when `isAnthropic` is true. */
  tier?: AnthropicModelTier;
  /** Requested context window in tokens when a suffix such as `[1m]` or `[200k]` was supplied. */
  requestedContextTokens?: number;
  /** True when normalization stripped a prefix, date snapshot, context suffix, or mapped an alias. */
  aliased: boolean;
  /** True when the identifier belongs to the Anthropic / Claude model family. */
  isAnthropic: boolean;
}

/**
 * Canonical normalization map for Claude Code short aliases, dated snapshots,
 * legacy Claude 3.5 / 3.7 / 4.x IDs, and swapped version-order IDs.
 */
export const ANTHROPIC_MODEL_ALIASES: Readonly<Record<string, string>> = {
  // Short Claude Code aliases
  opus: "claude-opus-4-6",
  sonnet: "claude-sonnet-4-6",
  haiku: "claude-haiku-4-5",
  "claude-opus": "claude-opus-4-6",
  "claude-sonnet": "claude-sonnet-4-6",
  "claude-haiku": "claude-haiku-4-5",
  "claude-opus-latest": "claude-opus-4-6",
  "claude-sonnet-latest": "claude-sonnet-4-6",
  "claude-haiku-latest": "claude-haiku-4-5",

  // Claude 5.5 family (Claude Code newer accounts + Antigravity 3p base IDs)
  "claude-opus-5-5": "claude-opus-5-5",
  "claude-5-5-opus": "claude-opus-5-5",
  "claude-sonnet-5-5": "claude-sonnet-5-5",
  "claude-5-5-sonnet": "claude-sonnet-5-5",

  // Claude 4.6 family (canonical & known dated snapshots)
  "claude-opus-4-6": "claude-opus-4-6",
  "claude-opus-4-6-20260205": "claude-opus-4-6",
  "claude-4-6-opus": "claude-opus-4-6",
  "claude-sonnet-4-6": "claude-sonnet-4-6",
  "claude-sonnet-4-6-20260205": "claude-sonnet-4-6",
  "claude-4-6-sonnet": "claude-sonnet-4-6",

  // Claude 4.5 / 4.1 / 4.0 family
  "claude-opus-4-5": "claude-opus-4-6",
  "claude-opus-4-5-20251101": "claude-opus-4-6",
  "claude-opus-4-1": "claude-opus-4-6",
  "claude-opus-4-1-20250805": "claude-opus-4-6",
  "claude-opus-4-0": "claude-opus-4-6",
  "claude-opus-4-20250514": "claude-opus-4-6",
  "claude-sonnet-4-5": "claude-sonnet-4-6",
  "claude-sonnet-4-5-20250929": "claude-sonnet-4-6",
  "claude-sonnet-4-0": "claude-sonnet-4-6",
  "claude-sonnet-4-20250514": "claude-sonnet-4-6",
  "claude-haiku-4-5": "claude-haiku-4-5",
  "claude-haiku-4-5-20251001": "claude-haiku-4-5",
  "claude-4-5-haiku": "claude-haiku-4-5",

  // Claude 3.7 / 3.5 / 3 family
  "claude-3-7-sonnet": "claude-sonnet-4-6",
  "claude-3-7-sonnet-latest": "claude-sonnet-4-6",
  "claude-3-7-sonnet-20250219": "claude-sonnet-4-6",
  "claude-3-5-sonnet": "claude-sonnet-4-6",
  "claude-3-5-sonnet-latest": "claude-sonnet-4-6",
  "claude-3-5-sonnet-20241022": "claude-sonnet-4-6",
  "claude-3-5-sonnet-20240620": "claude-sonnet-4-6",
  "claude-3-5-haiku": "claude-haiku-4-5",
  "claude-3-5-haiku-latest": "claude-haiku-4-5",
  "claude-3-5-haiku-20241022": "claude-haiku-4-5",
  "claude-3-opus": "claude-opus-4-6",
  "claude-3-opus-latest": "claude-opus-4-6",
  "claude-3-opus-20240229": "claude-opus-4-6",
  "claude-3-haiku": "claude-haiku-4-5",
  "claude-3-haiku-20240307": "claude-haiku-4-5",
};

/**
 * Tier-matched cross-subscription and Antigravity 3p failover equivalents
 * ordered from closest native match to 3p effort-tiered equivalents.
 */
export const ANTHROPIC_3P_EQUIVALENTS: Readonly<Record<string, readonly string[]>> = {
  "claude-opus-5-5": [
    "claude-opus-5-5",
    "claude-opus-5-5-high",
    "claude-opus-5-5-medium",
    "claude-opus-4-6",
    "claude-4-6-opus",
    "claude-opus-5-5-low",
  ],
  "claude-opus-5-5-high": [
    "claude-opus-5-5-high",
    "claude-opus-5-5",
    "claude-opus-4-6",
    "claude-4-6-opus",
    "claude-opus-5-5-medium",
    "claude-opus-5-5-low",
  ],
  "claude-opus-5-5-medium": [
    "claude-opus-5-5-medium",
    "claude-opus-5-5",
    "claude-opus-4-6",
    "claude-opus-5-5-high",
    "claude-4-6-opus",
    "claude-opus-5-5-low",
  ],
  "claude-opus-5-5-low": [
    "claude-opus-5-5-low",
    "claude-opus-5-5",
    "claude-opus-4-6",
    "claude-opus-5-5-medium",
  ],
  "claude-opus-4-6": [
    "claude-opus-4-6",
    "claude-opus-5-5",
    "claude-opus-5-5-high",
    "claude-4-6-opus",
    "claude-opus-5-5-medium",
    "claude-opus-5-5-low",
  ],
  "claude-sonnet-5-5": [
    "claude-sonnet-5-5",
    "claude-sonnet-5-5-high",
    "claude-sonnet-5-5-medium",
    "claude-sonnet-4-6",
    "claude-4-6-sonnet",
    "claude-sonnet-5-5-low",
  ],
  "claude-sonnet-5-5-high": [
    "claude-sonnet-5-5-high",
    "claude-sonnet-5-5",
    "claude-sonnet-4-6",
    "claude-4-6-sonnet",
    "claude-sonnet-5-5-medium",
    "claude-sonnet-5-5-low",
  ],
  "claude-sonnet-5-5-medium": [
    "claude-sonnet-5-5-medium",
    "claude-sonnet-5-5",
    "claude-sonnet-4-6",
    "claude-sonnet-5-5-high",
    "claude-4-6-sonnet",
    "claude-sonnet-5-5-low",
  ],
  "claude-sonnet-5-5-low": [
    "claude-sonnet-5-5-low",
    "claude-sonnet-5-5",
    "claude-sonnet-4-6",
    "claude-sonnet-5-5-medium",
  ],
  "claude-sonnet-4-6": [
    "claude-sonnet-4-6",
    "claude-sonnet-5-5",
    "claude-sonnet-5-5-high",
    "claude-4-6-sonnet",
    "claude-sonnet-5-5-medium",
    "claude-sonnet-5-5-low",
  ],
  "claude-haiku-4-5": [
    "claude-haiku-4-5",
    "claude-sonnet-5-5-low",
    "claude-sonnet-4-6",
    "claude-sonnet-5-5-medium",
  ],
};

const TIER_DEFAULT_EQUIVALENTS: Readonly<Record<AnthropicModelTier, readonly string[]>> = {
  opus: ANTHROPIC_3P_EQUIVALENTS["claude-opus-4-6"] ?? ["claude-opus-4-6", "claude-opus-5-5-high"],
  sonnet: ANTHROPIC_3P_EQUIVALENTS["claude-sonnet-4-6"] ?? [
    "claude-sonnet-4-6",
    "claude-sonnet-5-5-high",
  ],
  haiku: ANTHROPIC_3P_EQUIVALENTS["claude-haiku-4-5"] ?? [
    "claude-haiku-4-5",
    "claude-sonnet-5-5-low",
  ],
};

const CONTEXT_SUFFIX_REGEX = /\[(\d+(?:\.\d+)?)([km])\]$/i;
const DATE_SUFFIX_REGEX = /(?:[-@])(20\d{6})$/;
const LATEST_SUFFIX_REGEX = /-latest$/i;
const PROVIDER_PREFIX_REGEX = /^anthropic\//i;

function inferAnthropicTier(slug: string): AnthropicModelTier | undefined {
  const lower = slug.toLowerCase();
  if (lower === "opus" || /(?:^|[-_.])opus(?:$|[-_.])/.test(lower)) return "opus";
  if (lower === "sonnet" || /(?:^|[-_.])sonnet(?:$|[-_.])/.test(lower)) return "sonnet";
  if (lower === "haiku" || /(?:^|[-_.])haiku(?:$|[-_.])/.test(lower)) return "haiku";
  return undefined;
}

function parseContextTokens(rawAmount: string, unit: string): number | undefined {
  const amount = Number(rawAmount);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const mult = unit.toLowerCase() === "m" ? 1_000_000 : 1_000;
  return Math.round(amount * mult);
}

/**
 * Normalizes Claude Code model identifiers (short aliases like `opus`/`sonnet`,
 * dated snapshots like `claude-opus-4-6-20260205`, context suffixes like
 * `claude-opus-4-6[1m]`, and legacy `claude-3-7-sonnet-*` / `claude-sonnet-4-5-*`)
 * into canonical Headrace pool model IDs while leaving non-Anthropic model IDs untouched.
 */
export function resolveAnthropicModelAlias(rawModel: string): AnthropicModelResolution {
  const original = rawModel.trim();
  if (!original) {
    return { original: "", canonical: "", aliased: false, isAnthropic: false };
  }

  let working = original;
  let aliased = false;
  let requestedContextTokens: number | undefined;

  if (PROVIDER_PREFIX_REGEX.test(working)) {
    working = working.replace(PROVIDER_PREFIX_REGEX, "");
    aliased = true;
  }

  const ctxMatch = CONTEXT_SUFFIX_REGEX.exec(working);
  if (ctxMatch?.[1] && ctxMatch[2]) {
    requestedContextTokens = parseContextTokens(ctxMatch[1], ctxMatch[2]);
    working = working.slice(0, ctxMatch.index);
    aliased = true;
  }

  const lower = working.toLowerCase();
  const isAnthropicCandidate =
    lower === "opus" ||
    lower === "sonnet" ||
    lower === "haiku" ||
    lower.startsWith("claude-") ||
    lower === "claude";

  if (!isAnthropicCandidate) {
    return {
      original,
      canonical: original,
      ...(requestedContextTokens !== undefined ? { requestedContextTokens } : {}),
      aliased: false,
      isAnthropic: false,
    };
  }

  // Exact match in alias table before date stripping (preserves known mappings cleanly).
  if (Object.hasOwn(ANTHROPIC_MODEL_ALIASES, lower)) {
    const mapped = ANTHROPIC_MODEL_ALIASES[lower] as string;
    const tier = inferAnthropicTier(mapped) ?? inferAnthropicTier(lower);
    return {
      original,
      canonical: mapped,
      ...(tier ? { tier } : {}),
      ...(requestedContextTokens !== undefined ? { requestedContextTokens } : {}),
      aliased: aliased || mapped !== original,
      isAnthropic: true,
    };
  }

  // Strip `-YYYYMMDD` / `@YYYYMMDD` or `-latest` snapshot suffix and re-check alias table.
  let stripped = lower;
  if (DATE_SUFFIX_REGEX.test(stripped)) {
    stripped = stripped.replace(DATE_SUFFIX_REGEX, "");
    aliased = true;
  } else if (LATEST_SUFFIX_REGEX.test(stripped)) {
    stripped = stripped.replace(LATEST_SUFFIX_REGEX, "");
    aliased = true;
  }

  if (Object.hasOwn(ANTHROPIC_MODEL_ALIASES, stripped)) {
    const mapped = ANTHROPIC_MODEL_ALIASES[stripped] as string;
    const tier = inferAnthropicTier(mapped) ?? inferAnthropicTier(stripped);
    return {
      original,
      canonical: mapped,
      ...(tier ? { tier } : {}),
      ...(requestedContextTokens !== undefined ? { requestedContextTokens } : {}),
      aliased: aliased || mapped !== original,
      isAnthropic: true,
    };
  }

  // Normalize dot versions such as `claude-4.6-opus` or `claude-opus-4.6` -> hyphen form.
  const hyphenated = stripped.replace(/\./g, "-");
  if (hyphenated !== stripped && Object.hasOwn(ANTHROPIC_MODEL_ALIASES, hyphenated)) {
    const mapped = ANTHROPIC_MODEL_ALIASES[hyphenated] as string;
    const tier = inferAnthropicTier(mapped) ?? inferAnthropicTier(hyphenated);
    return {
      original,
      canonical: mapped,
      ...(tier ? { tier } : {}),
      ...(requestedContextTokens !== undefined ? { requestedContextTokens } : {}),
      aliased: true,
      isAnthropic: true,
    };
  }

  const tier = inferAnthropicTier(stripped);
  const canonical = aliased ? stripped : working;
  return {
    original,
    canonical,
    ...(tier ? { tier } : {}),
    ...(requestedContextTokens !== undefined ? { requestedContextTokens } : {}),
    aliased: aliased || canonical !== original,
    isAnthropic: true,
  };
}

/**
 * Returns an ordered, deduplicated list of tier-matched failover equivalent model IDs
 * across native Anthropic accounts, secondary Claude Max subscriptions, and Antigravity
 * 3p pools. When `pool` is provided, filters to models actually available on non-disabled
 * accounts in the pool while preserving tier priority.
 */
export function getAnthropicFailoverEquivalents(
  modelId: string,
  pool?: readonly AccountRecord[],
): string[] {
  const resolved = resolveAnthropicModelAlias(modelId);
  if (!resolved.original) return [];

  const availablePoolModels = new Set<string>();
  if (pool) {
    for (const acc of pool) {
      if (acc.health === "disabled") continue;
      const unsupported = new Set(acc.unsupportedModels ?? []);
      for (const m of acc.models) {
        if (!unsupported.has(m)) {
          availablePoolModels.add(m);
        }
      }
    }
  }

  if (!resolved.isAnthropic) {
    if (!pool) return [resolved.canonical];
    return availablePoolModels.has(resolved.canonical) ? [resolved.canonical] : [];
  }

  const ordered: string[] = [];
  const pushUnique = (id: string) => {
    if (id && !ordered.includes(id)) {
      ordered.push(id);
    }
  };

  // Prefer an exact raw match first when the pool literally exposes the dated/raw model ID.
  if (
    pool &&
    resolved.original !== resolved.canonical &&
    availablePoolModels.has(resolved.original)
  ) {
    pushUnique(resolved.original);
  }

  pushUnique(resolved.canonical);

  const mappedEquivalents = Object.hasOwn(ANTHROPIC_3P_EQUIVALENTS, resolved.canonical)
    ? ANTHROPIC_3P_EQUIVALENTS[resolved.canonical]
    : undefined;
  if (mappedEquivalents) {
    for (const eq of mappedEquivalents) pushUnique(eq);
  } else if (resolved.tier) {
    for (const eq of TIER_DEFAULT_EQUIVALENTS[resolved.tier]) pushUnique(eq);
  }

  if (!pool) {
    return ordered;
  }

  // Also discover any custom dated/3p Claude models in the pool that resolve to the same
  // canonical model or same tier (e.g. an anthropic_compat account pinned to a snapshot ID).
  if (resolved.tier) {
    for (const poolModel of availablePoolModels) {
      if (ordered.includes(poolModel)) continue;
      const poolRes = resolveAnthropicModelAlias(poolModel);
      if (
        poolRes.isAnthropic &&
        (poolRes.canonical === resolved.canonical || poolRes.tier === resolved.tier)
      ) {
        pushUnique(poolModel);
      }
    }
  }

  return ordered.filter((id) => availablePoolModels.has(id));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function estimateStringTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function estimateJsonTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return estimateStringTokens(value);
  try {
    return estimateStringTokens(JSON.stringify(value));
  } catch {
    return 4;
  }
}

function estimateBlockTokens(block: unknown, depth = 0): number {
  if (depth > 4) return 0;
  if (typeof block === "string") return estimateStringTokens(block);
  if (!isPlainObject(block)) return 0;

  const type = typeof block.type === "string" ? block.type : "";
  switch (type) {
    case "text":
      return typeof block.text === "string" ? estimateStringTokens(block.text) : 0;
    case "image": {
      const source = isPlainObject(block.source) ? block.source : undefined;
      if (source?.type === "base64" && typeof source.data === "string") {
        // Approximate Anthropic vision tile cost bounded to [85, 1600] tokens.
        return Math.min(1_600, Math.max(85, Math.ceil(source.data.length / 60)));
      }
      return 1_024;
    }
    case "document": {
      const source = isPlainObject(block.source) ? block.source : undefined;
      let total = typeof block.title === "string" ? estimateStringTokens(block.title) + 4 : 4;
      if (typeof block.context === "string") {
        total += estimateStringTokens(block.context);
      }
      if (source?.type === "text" && typeof source.data === "string") {
        total += estimateStringTokens(source.data);
      } else if (source?.type === "base64" && typeof source.data === "string") {
        total += Math.min(16_000, Math.max(256, Math.ceil(source.data.length / 80)));
      } else if (source?.type === "content" && Array.isArray(source.content)) {
        for (const inner of source.content) {
          total += estimateBlockTokens(inner, depth + 1);
        }
      }
      return total;
    }
    case "tool_use": {
      const nameToks = typeof block.name === "string" ? estimateStringTokens(block.name) : 0;
      const inputToks = estimateJsonTokens(block.input);
      return 12 + nameToks + inputToks;
    }
    case "tool_result": {
      const idToks =
        typeof block.tool_use_id === "string" ? estimateStringTokens(block.tool_use_id) : 0;
      let innerToks = 0;
      if (typeof block.content === "string") {
        innerToks = estimateStringTokens(block.content);
      } else if (Array.isArray(block.content)) {
        for (const inner of block.content) {
          innerToks += estimateBlockTokens(inner, depth + 1);
        }
      }
      return 8 + idToks + innerToks;
    }
    case "thinking":
      return typeof block.thinking === "string" ? estimateStringTokens(block.thinking) + 4 : 4;
    case "redacted_thinking":
      return typeof block.data === "string"
        ? Math.min(2_048, Math.max(16, Math.ceil(block.data.length / 16)))
        : 16;
    default:
      return typeof block.text === "string" ? estimateStringTokens(block.text) : 4;
  }
}

/**
 * Deterministic zero-burn input token estimator for Anthropic `/v1/messages/count_tokens`.
 * Accounts for `system`, `messages` (`text`, `image`, `document`, `tool_use`, `tool_result`,
 * `thinking`), `tools` schemas, `tool_choice`, and `thinking` configuration.
 */
export function estimateAnthropicInputTokens(body: Record<string, unknown>): number {
  let total = 7; // Base Anthropic message envelope overhead.

  if (typeof body.system === "string") {
    total += estimateStringTokens(body.system) + 4;
  } else if (Array.isArray(body.system)) {
    total += 4;
    for (const block of body.system) {
      total += estimateBlockTokens(block);
    }
  }

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!isPlainObject(msg)) continue;
      total += 4; // Per-turn role & framing overhead.
      if (typeof msg.content === "string") {
        total += estimateStringTokens(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          total += estimateBlockTokens(block);
        }
      }
    }
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    total += 128; // Base Anthropic tool-calling system instruction overhead.
    for (const tool of body.tools) {
      if (!isPlainObject(tool)) continue;
      total += 16;
      if (typeof tool.name === "string") total += estimateStringTokens(tool.name);
      if (typeof tool.description === "string") total += estimateStringTokens(tool.description);
      if (tool.input_schema !== undefined) total += estimateJsonTokens(tool.input_schema);
    }
  }

  if (isPlainObject(body.tool_choice)) {
    total += estimateJsonTokens(body.tool_choice);
  }

  if (isPlainObject(body.thinking)) {
    const tType = body.thinking.type;
    if (tType === "enabled" || tType === "adaptive") {
      total += 16;
    }
  }

  return Math.max(1, Math.round(total));
}
