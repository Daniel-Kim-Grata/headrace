import { randomUUID } from "node:crypto";
import {
  type AccountRecord,
  type AnthropicModelResolution,
  type ModelCapability,
  type ModelFamily,
  type ProviderKind,
  type RouterOptions,
  type RoutingDecision,
  type RoutingPreset,
  type TaskClass,
  type TaskWeight,
  type TrafficClass,
  type TrustTier,
  estimateAnthropicInputTokens,
  getAnthropicFailoverEquivalents,
  resolveAnthropicModelAlias,
  resolveModelQuotaPool,
  routeTask,
} from "@headrace/core";
import { parseAnthropicMessagesBody } from "./completionProtocols.js";

const HTTP_HEADER_NAME_REGEX = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function sanitizeHeaderValue(raw: string): string {
  return raw
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export interface BuildAnthropicResponseHeadersOptions {
  requestId?: string;
  accountId?: string;
  modelId?: string;
  resolvedFromModel?: string;
  preset?: string;
  taskClass?: string;
  attempts?: number;
  score?: number;
  spilloverUrgency?: number;
  reason?: string;
  extraHeaders?: Record<string, string>;
}

/**
 * Builds Anthropic-compatible and Headrace diagnostic response headers, always
 * emitting a sanitized `request-id` (`req_headrace_<id>`) for Claude Code tracing.
 */
export function buildAnthropicResponseHeaders(
  options: BuildAnthropicResponseHeadersOptions = {},
): Record<string, string> {
  const rawReqId = options.requestId?.trim();
  const cleanedReqId = rawReqId ? sanitizeHeaderValue(rawReqId) : "";
  const safeReqId = cleanedReqId
    ? cleanedReqId.startsWith("req_")
      ? cleanedReqId
      : sanitizeHeaderValue(`req_headrace_${cleanedReqId}`)
    : `req_headrace_${randomUUID().replaceAll("-", "").slice(0, 16)}`;

  const headers: Record<string, string> = {
    "request-id": safeReqId,
  };

  if (options.accountId) {
    headers["x-headrace-account"] = sanitizeHeaderValue(options.accountId);
  }
  if (options.modelId) {
    headers["x-headrace-model"] = sanitizeHeaderValue(options.modelId);
  }
  if (options.resolvedFromModel && options.resolvedFromModel !== options.modelId) {
    headers["x-headrace-requested-model"] = sanitizeHeaderValue(options.resolvedFromModel);
  }
  if (options.preset) {
    headers["x-headrace-preset"] = sanitizeHeaderValue(options.preset);
  }
  if (options.taskClass) {
    headers["x-headrace-task-class"] = sanitizeHeaderValue(options.taskClass);
  }
  if (options.attempts !== undefined && Number.isFinite(options.attempts)) {
    headers["x-headrace-attempts"] = String(Math.max(1, Math.floor(options.attempts)));
  }
  if (options.score !== undefined && Number.isFinite(options.score)) {
    headers["x-headrace-score"] = options.score.toFixed(3);
  }
  if (options.spilloverUrgency !== undefined && Number.isFinite(options.spilloverUrgency)) {
    headers["x-headrace-spillover-urgency"] = options.spilloverUrgency.toFixed(2);
  }
  if (options.reason) {
    headers["x-headrace-reason"] = sanitizeHeaderValue(options.reason);
  }
  if (options.extraHeaders) {
    for (const [key, value] of Object.entries(options.extraHeaders)) {
      const cleanKey = key.trim().toLowerCase();
      if (!cleanKey || cleanKey === "request-id" || !HTTP_HEADER_NAME_REGEX.test(cleanKey)) {
        continue;
      }
      headers[cleanKey] = sanitizeHeaderValue(value);
    }
  }
  return headers;
}

export interface AnthropicCountTokensResponse {
  statusCode: 200;
  body: { input_tokens: number };
  headers: Record<string, string>;
  resolvedModel?: string;
}

/**
 * Zero-burn local handler for `POST /v1/messages/count_tokens`.
 * Validates the Anthropic Messages payload (messages, system, tools, thinking,
 * image/tool_result blocks, and the same text/content-only document subset
 * enforced by `/v1/messages`) and returns a deterministic `{ input_tokens }`.
 */
export function handleAnthropicCountTokensRequest(
  rawBody: Record<string, unknown>,
  options: { requestId?: string } = {},
): AnthropicCountTokensResponse {
  const parsed = parseAnthropicMessagesBody(rawBody);
  const inputTokens = estimateAnthropicInputTokens(rawBody);
  const headers = buildAnthropicResponseHeaders({
    requestId: options.requestId,
    ...(parsed.requestedModel ? { modelId: parsed.requestedModel } : {}),
    ...(parsed.rawRequestedModel ? { resolvedFromModel: parsed.rawRequestedModel } : {}),
  });
  return {
    statusCode: 200,
    body: { input_tokens: inputTokens },
    headers,
    ...(parsed.requestedModel ? { resolvedModel: parsed.requestedModel } : {}),
  };
}

export interface ResolveAnthropicRouteCandidatesOptions {
  pool: readonly AccountRecord[];
  promptSummary?: string;
  requestedModel?: string;
  rawRequestedModel?: string;
  requireModel?: boolean;
  taskClass: TaskClass;
  preset?: RoutingPreset;
  weight?: TaskWeight;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  sessionId?: string;
  stickyAccountId?: string;
  excludeAccountIds?: readonly string[];
  excludeAccountPools?: ReadonlySet<string>;
  blindModels?: ReadonlyMap<string, readonly string[]>;
  requireClientTools?: boolean;
  requiredCapabilities?: ModelCapability[];
  minContextWindow?: number;
  excludeFamilies?: ModelFamily[];
  preferredProviders?: ProviderKind[];
  excludedProviders?: ProviderKind[];
  trafficClass?: TrafficClass;
  routerOptions?: RouterOptions;
}

export interface AnthropicRouteCandidateResult {
  resolution: AnthropicModelResolution | null;
  /** Ordered model IDs eligible for this routing attempt. */
  candidateModels: string[];
  /** Highest-priority routing decision from the tier-matched candidate search. */
  decision: RoutingDecision;
  /** True when routing failed over from the canonical model to a tier-matched equivalent (e.g. Antigravity 3p). */
  usedEquivalentModel: boolean;
  canonicalModel?: string;
}

function buildEffectivePool(
  pool: readonly AccountRecord[],
  excludeAccountPools?: ReadonlySet<string>,
  blindModels?: ReadonlyMap<string, readonly string[]>,
): AccountRecord[] {
  return pool.map((account) => {
    const blind = blindModels?.get(account.id);
    const blockedPoolModels =
      excludeAccountPools && excludeAccountPools.size > 0
        ? account.models.filter((modelId) => {
            const pid = resolveModelQuotaPool(account, modelId);
            return Boolean(pid && excludeAccountPools.has(`${account.id}:${pid}`));
          })
        : [];
    const extraUnsupported =
      (blind && blind.length > 0) || blockedPoolModels.length > 0
        ? [...(blind ?? []), ...blockedPoolModels]
        : undefined;
    return extraUnsupported
      ? {
          ...account,
          unsupportedModels: [...(account.unsupportedModels ?? []), ...extraUnsupported],
        }
      : account;
  });
}

function poolOffersExactModel(pool: readonly AccountRecord[], modelId: string): boolean {
  for (const acc of pool) {
    if (acc.health === "disabled") continue;
    if (acc.models.includes(modelId) && !(acc.unsupportedModels ?? []).includes(modelId)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves tier-matched Anthropic routing candidates across Claude Max subscriptions,
 * native `anthropic_compat` accounts, and Antigravity 3p equivalents (`claude-opus-5-5-high`,
 * `claude-sonnet-5-5-high`, etc.), while strictly honoring `requireModel: true` when an exact
 * model match is demanded.
 */
export function resolveAnthropicRouteCandidates(
  options: ResolveAnthropicRouteCandidatesOptions,
): AnthropicRouteCandidateResult {
  const effectivePool = buildEffectivePool(
    options.pool,
    options.excludeAccountPools,
    options.blindModels,
  );

  const baseRequest = {
    promptSummary: options.promptSummary ?? "",
    taskClass: options.taskClass,
    preset: options.preset,
    weight: options.weight,
    trustTier: options.trustTier,
    requireZeroDataRetention: options.requireZeroDataRetention,
    sessionId: options.sessionId,
    stickyAccountId: options.stickyAccountId,
    excludeAccountIds: options.excludeAccountIds ? [...options.excludeAccountIds] : undefined,
    requireClientTools: options.requireClientTools,
    requiredCapabilities: options.requiredCapabilities,
    minContextWindow: options.minContextWindow,
    excludeFamilies: options.excludeFamilies ? [...options.excludeFamilies] : undefined,
    preferredProviders: options.preferredProviders ? [...options.preferredProviders] : undefined,
    excludedProviders: options.excludedProviders ? [...options.excludedProviders] : undefined,
    trafficClass: options.trafficClass,
  };

  const modelInput = options.rawRequestedModel ?? options.requestedModel;
  if (!modelInput) {
    const decision = routeTask(effectivePool, baseRequest, options.routerOptions);
    return {
      resolution: null,
      candidateModels: [],
      decision,
      usedEquivalentModel: false,
    };
  }

  const resolution = resolveAnthropicModelAlias(modelInput);
  const canonicalModel = resolution.canonical;

  // Strict exact-model mode: allow only the raw model (if literally offered in pool) or its
  // direct alias-normalized canonical model — NEVER fail over to cross-provider 3p equivalents.
  if (options.requireModel === true) {
    const exactTarget =
      resolution.original !== canonicalModel &&
      poolOffersExactModel(effectivePool, resolution.original)
        ? resolution.original
        : canonicalModel;
    const decision = routeTask(
      effectivePool,
      {
        ...baseRequest,
        preferredModel: exactTarget,
        requireModel: true,
      },
      options.routerOptions,
    );
    return {
      resolution,
      candidateModels: [exactTarget],
      decision,
      usedEquivalentModel: false,
      canonicalModel,
    };
  }

  const equivalents = resolution.isAnthropic
    ? getAnthropicFailoverEquivalents(modelInput, effectivePool)
    : [];

  if (resolution.isAnthropic && equivalents.length > 0) {
    let lastDecision: RoutingDecision | null = null;
    for (const candidateModel of equivalents) {
      const attemptDecision = routeTask(
        effectivePool,
        {
          ...baseRequest,
          preferredModel: candidateModel,
          requireModel: true,
        },
        options.routerOptions,
      );
      lastDecision = attemptDecision;
      if (attemptDecision.selected) {
        const usedEquivalentModel =
          attemptDecision.selected.modelId !== canonicalModel &&
          attemptDecision.selected.modelId !== resolution.original;
        return {
          resolution,
          candidateModels: equivalents,
          decision: attemptDecision,
          usedEquivalentModel,
          canonicalModel,
        };
      }
    }

    // All Anthropic equivalents are unavailable/throttled; fall back to normal cross-family routing.
    const fallbackDecision = routeTask(
      effectivePool,
      {
        ...baseRequest,
        preferredModel: canonicalModel,
        requireModel: false,
      },
      options.routerOptions,
    );
    return {
      resolution,
      candidateModels: equivalents,
      decision: fallbackDecision.selected ? fallbackDecision : (lastDecision ?? fallbackDecision),
      usedEquivalentModel: Boolean(fallbackDecision.selected),
      canonicalModel,
    };
  }

  const decision = routeTask(
    effectivePool,
    {
      ...baseRequest,
      preferredModel: canonicalModel,
      requireModel: false,
    },
    options.routerOptions,
  );
  return {
    resolution,
    candidateModels: [canonicalModel],
    decision,
    usedEquivalentModel: Boolean(
      decision.selected &&
        decision.selected.modelId !== canonicalModel &&
        decision.selected.modelId !== resolution.original,
    ),
    canonicalModel,
  };
}
