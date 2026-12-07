import type { EmpiricalObservation, ModelSpec, TaskClass } from "./types.js";

/**
 * Default model specification catalog.
 * Users can override or extend this catalog via $HEADRACE_HOME/models.json.
 */
export const DEFAULT_MODEL_CATALOG: Record<string, ModelSpec> = {
  "gpt-5.3-codex": {
    id: "gpt-5.3-codex",
    displayName: "GPT-5.3 Codex",
    provider: "openai",
    family: "openai",
    contextWindow: 400_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 7.5,
    latencyTier: 3,
  },
  "gpt-5.4": {
    id: "gpt-5.4",
    displayName: "GPT-5.4",
    provider: "openai",
    family: "openai",
    contextWindow: 400_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 9.0,
    latencyTier: 3,
  },
  "gpt-5-mini": {
    id: "gpt-5-mini",
    displayName: "GPT-5 Mini",
    provider: "openai",
    family: "openai",
    contextWindow: 200_000,
    capabilities: ["tool_use", "vision", "structured_output"],
    paygBlendedCostPer1M: 1.2,
    latencyTier: 1,
  },
  "claude-opus-4-6": {
    id: "claude-opus-4-6",
    displayName: "Claude Opus 4.6",
    provider: "anthropic",
    family: "anthropic",
    contextWindow: 200_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking"],
    paygBlendedCostPer1M: 25.0,
    latencyTier: 4,
  },
  "claude-sonnet-4-6": {
    id: "claude-sonnet-4-6",
    displayName: "Claude Sonnet 4.6",
    provider: "anthropic",
    family: "anthropic",
    contextWindow: 200_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking"],
    paygBlendedCostPer1M: 6.0,
    latencyTier: 2,
  },
  "claude-haiku-4-5": {
    id: "claude-haiku-4-5",
    displayName: "Claude Haiku 4.5",
    provider: "anthropic",
    family: "anthropic",
    contextWindow: 200_000,
    capabilities: ["tool_use", "vision", "structured_output"],
    paygBlendedCostPer1M: 1.5,
    latencyTier: 1,
  },
  "gemini-2.5-pro": {
    id: "gemini-2.5-pro",
    displayName: "Gemini 2.5 Pro",
    provider: "google",
    family: "google",
    contextWindow: 1_000_000,
    capabilities: [
      "tool_use",
      "vision",
      "audio",
      "video",
      "structured_output",
      "extended_thinking",
      "long_context",
    ],
    paygBlendedCostPer1M: 4.5,
    latencyTier: 2,
  },
  "gemini-2.5-flash": {
    id: "gemini-2.5-flash",
    displayName: "Gemini 2.5 Flash",
    provider: "google",
    family: "google",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "audio", "video", "structured_output", "long_context"],
    paygBlendedCostPer1M: 0.6,
    latencyTier: 1,
  },
  "deepseek-r1": {
    id: "deepseek-r1",
    displayName: "DeepSeek R1",
    provider: "openrouter",
    family: "open_weights",
    contextWindow: 128_000,
    capabilities: ["tool_use", "structured_output", "extended_thinking"],
    paygBlendedCostPer1M: 1.4,
    latencyTier: 3,
  },
  "qwen3-coder-local": {
    id: "qwen3-coder-local",
    displayName: "Qwen3 Coder (Local)",
    provider: "local",
    family: "open_weights",
    contextWindow: 128_000,
    capabilities: ["tool_use", "structured_output"],
    paygBlendedCostPer1M: 0,
    latencyTier: 1,
  },
};

/**
 * Transparent benchmark priors per model and task class in [0, 1].
 * Anchored on SWE-bench Verified, Terminal-Bench, WebDev Arena, OSWorld,
 * MMMU/Video-MME, and AIME-style evaluations, and dynamically recalibrated
 * by local verified pass/fail receipts.
 */
export const DEFAULT_BENCHMARK_PRIORS: Record<string, Partial<Record<TaskClass, number>>> = {
  "gpt-5.3-codex": {
    architecture_planning: 0.89,
    backend_implementation: 0.95,
    frontend_ui_design: 0.84,
    bug_triage_debugging: 0.94,
    adversarial_code_review: 0.93,
    browser_e2e_qa: 0.86,
    mobile_qa: 0.85,
    multimodal_creative_review: 0.72,
    copy_and_scriptwriting: 0.8,
    quant_math_modeling: 0.94,
    fast_indexing_grep: 0.78,
  },
  "gpt-5.4": {
    architecture_planning: 0.93,
    backend_implementation: 0.92,
    frontend_ui_design: 0.87,
    bug_triage_debugging: 0.92,
    adversarial_code_review: 0.93,
    browser_e2e_qa: 0.88,
    mobile_qa: 0.86,
    multimodal_creative_review: 0.8,
    copy_and_scriptwriting: 0.88,
    quant_math_modeling: 0.95,
    fast_indexing_grep: 0.76,
  },
  "gpt-5-mini": {
    architecture_planning: 0.68,
    backend_implementation: 0.75,
    frontend_ui_design: 0.72,
    bug_triage_debugging: 0.76,
    adversarial_code_review: 0.7,
    browser_e2e_qa: 0.75,
    mobile_qa: 0.73,
    multimodal_creative_review: 0.66,
    copy_and_scriptwriting: 0.72,
    quant_math_modeling: 0.75,
    fast_indexing_grep: 0.92,
  },
  "claude-opus-4-6": {
    architecture_planning: 0.96,
    backend_implementation: 0.94,
    frontend_ui_design: 0.95,
    bug_triage_debugging: 0.94,
    adversarial_code_review: 0.96,
    browser_e2e_qa: 0.9,
    mobile_qa: 0.88,
    multimodal_creative_review: 0.82,
    copy_and_scriptwriting: 0.96,
    quant_math_modeling: 0.9,
    fast_indexing_grep: 0.72,
  },
  "claude-sonnet-4-6": {
    architecture_planning: 0.9,
    backend_implementation: 0.92,
    frontend_ui_design: 0.94,
    bug_triage_debugging: 0.91,
    adversarial_code_review: 0.91,
    browser_e2e_qa: 0.91,
    mobile_qa: 0.89,
    multimodal_creative_review: 0.8,
    copy_and_scriptwriting: 0.92,
    quant_math_modeling: 0.85,
    fast_indexing_grep: 0.86,
  },
  "claude-haiku-4-5": {
    architecture_planning: 0.66,
    backend_implementation: 0.73,
    frontend_ui_design: 0.75,
    bug_triage_debugging: 0.74,
    adversarial_code_review: 0.68,
    browser_e2e_qa: 0.76,
    mobile_qa: 0.74,
    multimodal_creative_review: 0.68,
    copy_and_scriptwriting: 0.76,
    quant_math_modeling: 0.66,
    fast_indexing_grep: 0.93,
  },
  "gemini-2.5-pro": {
    architecture_planning: 0.9,
    backend_implementation: 0.88,
    frontend_ui_design: 0.91,
    bug_triage_debugging: 0.88,
    adversarial_code_review: 0.9,
    browser_e2e_qa: 0.92,
    mobile_qa: 0.91,
    multimodal_creative_review: 0.97,
    copy_and_scriptwriting: 0.87,
    quant_math_modeling: 0.92,
    fast_indexing_grep: 0.89,
  },
  "gemini-2.5-flash": {
    architecture_planning: 0.72,
    backend_implementation: 0.76,
    frontend_ui_design: 0.8,
    bug_triage_debugging: 0.77,
    adversarial_code_review: 0.73,
    browser_e2e_qa: 0.83,
    mobile_qa: 0.82,
    multimodal_creative_review: 0.9,
    copy_and_scriptwriting: 0.78,
    quant_math_modeling: 0.78,
    fast_indexing_grep: 0.96,
  },
  "deepseek-r1": {
    architecture_planning: 0.84,
    backend_implementation: 0.84,
    frontend_ui_design: 0.72,
    bug_triage_debugging: 0.85,
    adversarial_code_review: 0.84,
    browser_e2e_qa: 0.65,
    mobile_qa: 0.64,
    multimodal_creative_review: 0.4,
    copy_and_scriptwriting: 0.74,
    quant_math_modeling: 0.91,
    fast_indexing_grep: 0.74,
  },
  "qwen3-coder-local": {
    architecture_planning: 0.64,
    backend_implementation: 0.74,
    frontend_ui_design: 0.68,
    bug_triage_debugging: 0.73,
    adversarial_code_review: 0.66,
    browser_e2e_qa: 0.6,
    mobile_qa: 0.58,
    multimodal_creative_review: 0.35,
    copy_and_scriptwriting: 0.64,
    quant_math_modeling: 0.7,
    fast_indexing_grep: 0.9,
  },
};

const DEFAULT_PRIOR_STRENGTH = 8;

function normalizeModelKey(modelId: string): string {
  const slashIdx = modelId.lastIndexOf("/");
  return slashIdx >= 0 ? modelId.slice(slashIdx + 1) : modelId;
}

export function lookupModelSpec(
  modelId: string,
  customCatalog?: Record<string, ModelSpec>,
): ModelSpec {
  const bareId = normalizeModelKey(modelId);
  const exact =
    (customCatalog && Object.hasOwn(customCatalog, modelId) ? customCatalog[modelId] : undefined) ??
    (customCatalog && Object.hasOwn(customCatalog, bareId) ? customCatalog[bareId] : undefined) ??
    (Object.hasOwn(DEFAULT_MODEL_CATALOG, modelId) ? DEFAULT_MODEL_CATALOG[modelId] : undefined) ??
    (Object.hasOwn(DEFAULT_MODEL_CATALOG, bareId) ? DEFAULT_MODEL_CATALOG[bareId] : undefined);
  if (exact) return exact;

  const lower = bareId.toLowerCase();
  if (lower.includes("claude")) {
    return {
      id: modelId,
      displayName: modelId,
      provider: "anthropic",
      family: "anthropic",
      contextWindow: 200_000,
      capabilities: ["tool_use", "vision", "structured_output"],
      paygBlendedCostPer1M: 8,
      latencyTier: 2,
    };
  }
  if (lower.includes("gemini")) {
    return {
      id: modelId,
      displayName: modelId,
      provider: "google",
      family: "google",
      contextWindow: 1_000_000,
      capabilities: ["tool_use", "vision", "audio", "video", "structured_output", "long_context"],
      paygBlendedCostPer1M: 3,
      latencyTier: 2,
    };
  }
  if (lower.includes("gpt") || lower.includes("codex") || /\bo[134](?:-|$)/.test(lower)) {
    return {
      id: modelId,
      displayName: modelId,
      provider: "openai",
      family: "openai",
      contextWindow: 200_000,
      capabilities: ["tool_use", "vision", "structured_output"],
      paygBlendedCostPer1M: 6,
      latencyTier: 2,
    };
  }
  return {
    id: modelId,
    displayName: modelId,
    provider: "custom",
    family: "open_weights",
    contextWindow: 128_000,
    capabilities: ["tool_use", "structured_output"],
    paygBlendedCostPer1M: 1,
    latencyTier: 2,
  };
}

/**
 * Beta-posterior empirical recalibration combining benchmark prior with
 * observed local verification pass/fail outcomes.
 */
export function computeEvalScore(
  modelId: string,
  taskClass: TaskClass,
  observations: EmpiricalObservation[] = [],
  priorStrength = DEFAULT_PRIOR_STRENGTH,
): number {
  const bareId = normalizeModelKey(modelId);
  const exactPriors = Object.hasOwn(DEFAULT_BENCHMARK_PRIORS, modelId)
    ? DEFAULT_BENCHMARK_PRIORS[modelId]
    : undefined;
  const barePriors = Object.hasOwn(DEFAULT_BENCHMARK_PRIORS, bareId)
    ? DEFAULT_BENCHMARK_PRIORS[bareId]
    : undefined;
  const exactScore =
    exactPriors && Object.hasOwn(exactPriors, taskClass) ? exactPriors[taskClass] : undefined;
  const bareScore =
    barePriors && Object.hasOwn(barePriors, taskClass) ? barePriors[taskClass] : undefined;
  const prior =
    typeof exactScore === "number" ? exactScore : typeof bareScore === "number" ? bareScore : 0.65;
  const obs = observations.find((o) => o.modelId === modelId && o.taskClass === taskClass);
  if (!obs || obs.trials <= 0) {
    return prior;
  }
  const boundedSuccesses = Math.max(0, Math.min(obs.successes, obs.trials));
  return clamp01((priorStrength * prior + boundedSuccesses) / (priorStrength + obs.trials));
}

export function recordEmpiricalOutcome(
  observations: EmpiricalObservation[],
  modelId: string,
  taskClass: TaskClass,
  passed: boolean,
  nowIso = new Date().toISOString(),
): EmpiricalObservation[] {
  const next = observations.map((o) => ({ ...o }));
  const existing = next.find((o) => o.modelId === modelId && o.taskClass === taskClass);
  if (existing) {
    existing.trials += 1;
    if (passed) existing.successes += 1;
    existing.updatedAt = nowIso;
    return next;
  }
  next.push({
    modelId,
    taskClass,
    trials: 1,
    successes: passed ? 1 : 0,
    updatedAt: nowIso,
  });
  return next;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
