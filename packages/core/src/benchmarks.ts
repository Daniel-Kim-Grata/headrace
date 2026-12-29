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
  // Antigravity Gemini 4 models (Gemini pool, family: "google")
  "gemini-4-neon-xhigh": {
    id: "gemini-4-neon-xhigh",
    displayName: "Gemini Neon (XHigh)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 14.0,
    latencyTier: 4,
  },
  "gemini-4-neon-high": {
    id: "gemini-4-neon-high",
    displayName: "Gemini Neon (High)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 10.0,
    latencyTier: 3,
  },
  "gemini-4-neon-medium": {
    id: "gemini-4-neon-medium",
    displayName: "Gemini Neon (Medium)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 6.5,
    latencyTier: 2,
  },
  "gemini-4-neon-low": {
    id: "gemini-4-neon-low",
    displayName: "Gemini Neon (Low)",
    provider: "antigravity",
    family: "google",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "audio", "video", "structured_output", "long_context"],
    paygBlendedCostPer1M: 4.0,
    latencyTier: 1,
  },
  "gemini-4-carbon-high": {
    id: "gemini-4-carbon-high",
    displayName: "Gemini Carbon (High)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 4.0,
    latencyTier: 3,
  },
  "gemini-4-carbon-medium": {
    id: "gemini-4-carbon-medium",
    displayName: "Gemini Carbon (Medium)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 2.5,
    latencyTier: 2,
  },
  "gemini-4-carbon-low": {
    id: "gemini-4-carbon-low",
    displayName: "Gemini Carbon (Low)",
    provider: "antigravity",
    family: "google",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "audio", "video", "structured_output", "long_context"],
    paygBlendedCostPer1M: 1.5,
    latencyTier: 1,
  },
  "gemini-helium-xhigh": {
    id: "gemini-helium-xhigh",
    displayName: "Gemini Helium (XHigh)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 8.0,
    latencyTier: 4,
  },
  "gemini-helium-high": {
    id: "gemini-helium-high",
    displayName: "Gemini Helium (High)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 5.5,
    latencyTier: 3,
  },
  "gemini-helium-medium": {
    id: "gemini-helium-medium",
    displayName: "Gemini Helium (Medium)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 3.5,
    latencyTier: 2,
  },
  "gemini-helium-low": {
    id: "gemini-helium-low",
    displayName: "Gemini Helium (Low)",
    provider: "antigravity",
    family: "google",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "audio", "video", "structured_output", "long_context"],
    paygBlendedCostPer1M: 2.0,
    latencyTier: 1,
  },
  "gemini-4-hydrogen-xhigh": {
    id: "gemini-4-hydrogen-xhigh",
    displayName: "Gemini Hydrogen (XHigh)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 3.0,
    latencyTier: 3,
  },
  "gemini-4-hydrogen-high": {
    id: "gemini-4-hydrogen-high",
    displayName: "Gemini Hydrogen (High)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 2.0,
    latencyTier: 2,
  },
  "gemini-4-hydrogen-medium": {
    id: "gemini-4-hydrogen-medium",
    displayName: "Gemini Hydrogen (Medium)",
    provider: "antigravity",
    family: "google",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "audio", "video", "structured_output", "long_context"],
    paygBlendedCostPer1M: 1.2,
    latencyTier: 1,
  },
  "gemini-4-hydrogen-low": {
    id: "gemini-4-hydrogen-low",
    displayName: "Gemini Hydrogen (Low)",
    provider: "antigravity",
    family: "google",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "audio", "video", "structured_output", "long_context"],
    paygBlendedCostPer1M: 0.8,
    latencyTier: 1,
  },
  "gemini-pro-orchestrator-neon": {
    id: "gemini-pro-orchestrator-neon",
    displayName: "Orchestrator (Neon)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 12.0,
    latencyTier: 4,
  },
  "gemini-pro-orchestrator": {
    id: "gemini-pro-orchestrator",
    displayName: "Orchestrator (Carbon)",
    provider: "antigravity",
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
    paygBlendedCostPer1M: 6.0,
    latencyTier: 3,
  },
  // Antigravity 3P Claude 5.5 models (3P pool, family: "anthropic" for cross-family review vs Gemini)
  "claude-opus-5-5-high": {
    id: "claude-opus-5-5-high",
    displayName: "Claude Opus 5.5 (High)",
    provider: "antigravity",
    family: "anthropic",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 28.0,
    latencyTier: 4,
  },
  "claude-opus-5-5-medium": {
    id: "claude-opus-5-5-medium",
    displayName: "Claude Opus 5.5 (Medium)",
    provider: "antigravity",
    family: "anthropic",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 22.0,
    latencyTier: 3,
  },
  "claude-opus-5-5-low": {
    id: "claude-opus-5-5-low",
    displayName: "Claude Opus 5.5 (Low)",
    provider: "antigravity",
    family: "anthropic",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "structured_output", "long_context"],
    paygBlendedCostPer1M: 18.0,
    latencyTier: 2,
  },
  "claude-sonnet-5-5-high": {
    id: "claude-sonnet-5-5-high",
    displayName: "Claude Sonnet 5.5 (High)",
    provider: "antigravity",
    family: "anthropic",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 8.5,
    latencyTier: 3,
  },
  "claude-sonnet-5-5-medium": {
    id: "claude-sonnet-5-5-medium",
    displayName: "Claude Sonnet 5.5 (Medium)",
    provider: "antigravity",
    family: "anthropic",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 6.5,
    latencyTier: 2,
  },
  "claude-sonnet-5-5-low": {
    id: "claude-sonnet-5-5-low",
    displayName: "Claude Sonnet 5.5 (Low)",
    provider: "antigravity",
    family: "anthropic",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "structured_output", "long_context"],
    paygBlendedCostPer1M: 5.0,
    latencyTier: 1,
  },
  "claude-opus-5-5": {
    id: "claude-opus-5-5",
    displayName: "Claude Opus 5.5",
    provider: "anthropic",
    family: "anthropic",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 25.0,
    latencyTier: 4,
  },
  "claude-sonnet-5-5": {
    id: "claude-sonnet-5-5",
    displayName: "Claude Sonnet 5.5",
    provider: "anthropic",
    family: "anthropic",
    contextWindow: 1_000_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 6.5,
    latencyTier: 2,
  },
  // OpenAI / Codex 6.x models
  "gpt-6.3-astra": {
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3 Astra",
    provider: "openai",
    family: "openai",
    contextWindow: 400_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 11.0,
    latencyTier: 3,
  },
  "gpt-6.2-astra": {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    provider: "openai",
    family: "openai",
    contextWindow: 400_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 9.5,
    latencyTier: 3,
  },
  "gpt-6.2-sol": {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2 Sol",
    provider: "openai",
    family: "openai",
    contextWindow: 400_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 4.5,
    latencyTier: 2,
  },
  "gpt-6.1-terra": {
    id: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    provider: "openai",
    family: "openai",
    contextWindow: 400_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 8.0,
    latencyTier: 3,
  },
  "gpt-6.1-sol": {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    provider: "openai",
    family: "openai",
    contextWindow: 400_000,
    capabilities: ["tool_use", "vision", "structured_output", "long_context"],
    paygBlendedCostPer1M: 3.5,
    latencyTier: 2,
  },
  "gpt-6-astra": {
    id: "gpt-6-astra",
    displayName: "GPT-6 Astra",
    provider: "openai",
    family: "openai",
    contextWindow: 400_000,
    capabilities: ["tool_use", "vision", "structured_output", "extended_thinking", "long_context"],
    paygBlendedCostPer1M: 8.5,
    latencyTier: 3,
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
  // Antigravity Gemini 4 priors
  "gemini-4-neon-xhigh": {
    architecture_planning: 0.97,
    backend_implementation: 0.96,
    frontend_ui_design: 0.95,
    bug_triage_debugging: 0.96,
    adversarial_code_review: 0.97,
    browser_e2e_qa: 0.95,
    mobile_qa: 0.94,
    multimodal_creative_review: 0.99,
    copy_and_scriptwriting: 0.93,
    quant_math_modeling: 0.98,
    fast_indexing_grep: 0.76,
  },
  "gemini-4-neon-high": {
    architecture_planning: 0.96,
    backend_implementation: 0.95,
    frontend_ui_design: 0.95,
    bug_triage_debugging: 0.95,
    adversarial_code_review: 0.96,
    browser_e2e_qa: 0.95,
    mobile_qa: 0.94,
    multimodal_creative_review: 0.98,
    copy_and_scriptwriting: 0.92,
    quant_math_modeling: 0.97,
    fast_indexing_grep: 0.82,
  },
  "gemini-4-neon-medium": {
    architecture_planning: 0.93,
    backend_implementation: 0.93,
    frontend_ui_design: 0.93,
    bug_triage_debugging: 0.93,
    adversarial_code_review: 0.93,
    browser_e2e_qa: 0.93,
    mobile_qa: 0.92,
    multimodal_creative_review: 0.97,
    copy_and_scriptwriting: 0.9,
    quant_math_modeling: 0.94,
    fast_indexing_grep: 0.88,
  },
  "gemini-4-neon-low": {
    architecture_planning: 0.88,
    backend_implementation: 0.89,
    frontend_ui_design: 0.9,
    bug_triage_debugging: 0.9,
    adversarial_code_review: 0.88,
    browser_e2e_qa: 0.91,
    mobile_qa: 0.9,
    multimodal_creative_review: 0.95,
    copy_and_scriptwriting: 0.87,
    quant_math_modeling: 0.89,
    fast_indexing_grep: 0.94,
  },
  "gemini-4-carbon-high": {
    architecture_planning: 0.91,
    backend_implementation: 0.92,
    frontend_ui_design: 0.92,
    bug_triage_debugging: 0.91,
    adversarial_code_review: 0.91,
    browser_e2e_qa: 0.92,
    mobile_qa: 0.91,
    multimodal_creative_review: 0.95,
    copy_and_scriptwriting: 0.89,
    quant_math_modeling: 0.92,
    fast_indexing_grep: 0.89,
  },
  "gemini-4-carbon-medium": {
    architecture_planning: 0.88,
    backend_implementation: 0.89,
    frontend_ui_design: 0.9,
    bug_triage_debugging: 0.89,
    adversarial_code_review: 0.88,
    browser_e2e_qa: 0.9,
    mobile_qa: 0.89,
    multimodal_creative_review: 0.93,
    copy_and_scriptwriting: 0.86,
    quant_math_modeling: 0.89,
    fast_indexing_grep: 0.93,
  },
  "gemini-4-carbon-low": {
    architecture_planning: 0.82,
    backend_implementation: 0.84,
    frontend_ui_design: 0.85,
    bug_triage_debugging: 0.85,
    adversarial_code_review: 0.82,
    browser_e2e_qa: 0.87,
    mobile_qa: 0.86,
    multimodal_creative_review: 0.91,
    copy_and_scriptwriting: 0.82,
    quant_math_modeling: 0.83,
    fast_indexing_grep: 0.96,
  },
  "gemini-helium-xhigh": {
    architecture_planning: 0.94,
    backend_implementation: 0.94,
    frontend_ui_design: 0.93,
    bug_triage_debugging: 0.94,
    adversarial_code_review: 0.94,
    browser_e2e_qa: 0.93,
    mobile_qa: 0.92,
    multimodal_creative_review: 0.97,
    copy_and_scriptwriting: 0.91,
    quant_math_modeling: 0.95,
    fast_indexing_grep: 0.8,
  },
  "gemini-helium-high": {
    architecture_planning: 0.92,
    backend_implementation: 0.92,
    frontend_ui_design: 0.92,
    bug_triage_debugging: 0.92,
    adversarial_code_review: 0.92,
    browser_e2e_qa: 0.92,
    mobile_qa: 0.91,
    multimodal_creative_review: 0.96,
    copy_and_scriptwriting: 0.89,
    quant_math_modeling: 0.93,
    fast_indexing_grep: 0.85,
  },
  "gemini-helium-medium": {
    architecture_planning: 0.89,
    backend_implementation: 0.9,
    frontend_ui_design: 0.9,
    bug_triage_debugging: 0.9,
    adversarial_code_review: 0.89,
    browser_e2e_qa: 0.91,
    mobile_qa: 0.9,
    multimodal_creative_review: 0.94,
    copy_and_scriptwriting: 0.87,
    quant_math_modeling: 0.9,
    fast_indexing_grep: 0.91,
  },
  "gemini-helium-low": {
    architecture_planning: 0.84,
    backend_implementation: 0.86,
    frontend_ui_design: 0.86,
    bug_triage_debugging: 0.86,
    adversarial_code_review: 0.84,
    browser_e2e_qa: 0.88,
    mobile_qa: 0.87,
    multimodal_creative_review: 0.92,
    copy_and_scriptwriting: 0.83,
    quant_math_modeling: 0.85,
    fast_indexing_grep: 0.95,
  },
  "gemini-4-hydrogen-xhigh": {
    architecture_planning: 0.88,
    backend_implementation: 0.89,
    frontend_ui_design: 0.88,
    bug_triage_debugging: 0.9,
    adversarial_code_review: 0.88,
    browser_e2e_qa: 0.9,
    mobile_qa: 0.89,
    multimodal_creative_review: 0.94,
    copy_and_scriptwriting: 0.85,
    quant_math_modeling: 0.9,
    fast_indexing_grep: 0.91,
  },
  "gemini-4-hydrogen-high": {
    architecture_planning: 0.85,
    backend_implementation: 0.87,
    frontend_ui_design: 0.87,
    bug_triage_debugging: 0.88,
    adversarial_code_review: 0.85,
    browser_e2e_qa: 0.89,
    mobile_qa: 0.88,
    multimodal_creative_review: 0.93,
    copy_and_scriptwriting: 0.83,
    quant_math_modeling: 0.87,
    fast_indexing_grep: 0.94,
  },
  "gemini-4-hydrogen-medium": {
    architecture_planning: 0.8,
    backend_implementation: 0.83,
    frontend_ui_design: 0.84,
    bug_triage_debugging: 0.84,
    adversarial_code_review: 0.8,
    browser_e2e_qa: 0.86,
    mobile_qa: 0.85,
    multimodal_creative_review: 0.91,
    copy_and_scriptwriting: 0.8,
    quant_math_modeling: 0.82,
    fast_indexing_grep: 0.96,
  },
  "gemini-4-hydrogen-low": {
    architecture_planning: 0.75,
    backend_implementation: 0.79,
    frontend_ui_design: 0.81,
    bug_triage_debugging: 0.8,
    adversarial_code_review: 0.75,
    browser_e2e_qa: 0.84,
    mobile_qa: 0.83,
    multimodal_creative_review: 0.89,
    copy_and_scriptwriting: 0.78,
    quant_math_modeling: 0.78,
    fast_indexing_grep: 0.97,
  },
  "gemini-pro-orchestrator-neon": {
    architecture_planning: 0.97,
    backend_implementation: 0.95,
    frontend_ui_design: 0.93,
    bug_triage_debugging: 0.95,
    adversarial_code_review: 0.96,
    browser_e2e_qa: 0.94,
    mobile_qa: 0.93,
    multimodal_creative_review: 0.97,
    copy_and_scriptwriting: 0.91,
    quant_math_modeling: 0.96,
    fast_indexing_grep: 0.8,
  },
  "gemini-pro-orchestrator": {
    architecture_planning: 0.93,
    backend_implementation: 0.91,
    frontend_ui_design: 0.9,
    bug_triage_debugging: 0.91,
    adversarial_code_review: 0.92,
    browser_e2e_qa: 0.91,
    mobile_qa: 0.9,
    multimodal_creative_review: 0.94,
    copy_and_scriptwriting: 0.88,
    quant_math_modeling: 0.92,
    fast_indexing_grep: 0.86,
  },
  // Antigravity 3P Claude 5.5 priors
  "claude-opus-5-5-high": {
    architecture_planning: 0.98,
    backend_implementation: 0.97,
    frontend_ui_design: 0.97,
    bug_triage_debugging: 0.96,
    adversarial_code_review: 0.98,
    browser_e2e_qa: 0.93,
    mobile_qa: 0.91,
    multimodal_creative_review: 0.86,
    copy_and_scriptwriting: 0.98,
    quant_math_modeling: 0.94,
    fast_indexing_grep: 0.74,
  },
  "claude-opus-5-5-medium": {
    architecture_planning: 0.96,
    backend_implementation: 0.95,
    frontend_ui_design: 0.96,
    bug_triage_debugging: 0.95,
    adversarial_code_review: 0.96,
    browser_e2e_qa: 0.92,
    mobile_qa: 0.9,
    multimodal_creative_review: 0.84,
    copy_and_scriptwriting: 0.96,
    quant_math_modeling: 0.92,
    fast_indexing_grep: 0.8,
  },
  "claude-opus-5-5-low": {
    architecture_planning: 0.93,
    backend_implementation: 0.93,
    frontend_ui_design: 0.94,
    bug_triage_debugging: 0.92,
    adversarial_code_review: 0.93,
    browser_e2e_qa: 0.9,
    mobile_qa: 0.88,
    multimodal_creative_review: 0.82,
    copy_and_scriptwriting: 0.94,
    quant_math_modeling: 0.89,
    fast_indexing_grep: 0.86,
  },
  "claude-sonnet-5-5-high": {
    architecture_planning: 0.94,
    backend_implementation: 0.95,
    frontend_ui_design: 0.96,
    bug_triage_debugging: 0.94,
    adversarial_code_review: 0.94,
    browser_e2e_qa: 0.93,
    mobile_qa: 0.91,
    multimodal_creative_review: 0.84,
    copy_and_scriptwriting: 0.95,
    quant_math_modeling: 0.9,
    fast_indexing_grep: 0.87,
  },
  "claude-sonnet-5-5-medium": {
    architecture_planning: 0.91,
    backend_implementation: 0.93,
    frontend_ui_design: 0.94,
    bug_triage_debugging: 0.92,
    adversarial_code_review: 0.92,
    browser_e2e_qa: 0.92,
    mobile_qa: 0.9,
    multimodal_creative_review: 0.82,
    copy_and_scriptwriting: 0.93,
    quant_math_modeling: 0.87,
    fast_indexing_grep: 0.9,
  },
  "claude-sonnet-5-5-low": {
    architecture_planning: 0.87,
    backend_implementation: 0.9,
    frontend_ui_design: 0.91,
    bug_triage_debugging: 0.89,
    adversarial_code_review: 0.88,
    browser_e2e_qa: 0.9,
    mobile_qa: 0.88,
    multimodal_creative_review: 0.79,
    copy_and_scriptwriting: 0.9,
    quant_math_modeling: 0.83,
    fast_indexing_grep: 0.93,
  },
  "claude-opus-5-5": {
    architecture_planning: 0.97,
    backend_implementation: 0.96,
    frontend_ui_design: 0.97,
    bug_triage_debugging: 0.95,
    adversarial_code_review: 0.97,
    browser_e2e_qa: 0.92,
    mobile_qa: 0.9,
    multimodal_creative_review: 0.85,
    copy_and_scriptwriting: 0.97,
    quant_math_modeling: 0.93,
    fast_indexing_grep: 0.76,
  },
  "claude-sonnet-5-5": {
    architecture_planning: 0.92,
    backend_implementation: 0.94,
    frontend_ui_design: 0.95,
    bug_triage_debugging: 0.93,
    adversarial_code_review: 0.93,
    browser_e2e_qa: 0.92,
    mobile_qa: 0.9,
    multimodal_creative_review: 0.83,
    copy_and_scriptwriting: 0.94,
    quant_math_modeling: 0.88,
    fast_indexing_grep: 0.89,
  },
  // OpenAI / Codex 6.x priors
  "gpt-6.3-astra": {
    architecture_planning: 0.96,
    backend_implementation: 0.97,
    frontend_ui_design: 0.92,
    bug_triage_debugging: 0.97,
    adversarial_code_review: 0.96,
    browser_e2e_qa: 0.92,
    mobile_qa: 0.9,
    multimodal_creative_review: 0.84,
    copy_and_scriptwriting: 0.91,
    quant_math_modeling: 0.98,
    fast_indexing_grep: 0.81,
  },
  "gpt-6.2-astra": {
    architecture_planning: 0.94,
    backend_implementation: 0.96,
    frontend_ui_design: 0.9,
    bug_triage_debugging: 0.95,
    adversarial_code_review: 0.95,
    browser_e2e_qa: 0.9,
    mobile_qa: 0.89,
    multimodal_creative_review: 0.82,
    copy_and_scriptwriting: 0.89,
    quant_math_modeling: 0.96,
    fast_indexing_grep: 0.82,
  },
  "gpt-6.2-sol": {
    architecture_planning: 0.87,
    backend_implementation: 0.91,
    frontend_ui_design: 0.88,
    bug_triage_debugging: 0.91,
    adversarial_code_review: 0.88,
    browser_e2e_qa: 0.89,
    mobile_qa: 0.87,
    multimodal_creative_review: 0.78,
    copy_and_scriptwriting: 0.85,
    quant_math_modeling: 0.89,
    fast_indexing_grep: 0.94,
  },
  "gpt-6.1-terra": {
    architecture_planning: 0.93,
    backend_implementation: 0.94,
    frontend_ui_design: 0.89,
    bug_triage_debugging: 0.94,
    adversarial_code_review: 0.94,
    browser_e2e_qa: 0.89,
    mobile_qa: 0.88,
    multimodal_creative_review: 0.81,
    copy_and_scriptwriting: 0.88,
    quant_math_modeling: 0.95,
    fast_indexing_grep: 0.82,
  },
  "gpt-6.1-sol": {
    architecture_planning: 0.84,
    backend_implementation: 0.88,
    frontend_ui_design: 0.86,
    bug_triage_debugging: 0.89,
    adversarial_code_review: 0.85,
    browser_e2e_qa: 0.87,
    mobile_qa: 0.85,
    multimodal_creative_review: 0.75,
    copy_and_scriptwriting: 0.83,
    quant_math_modeling: 0.86,
    fast_indexing_grep: 0.95,
  },
  "gpt-6-astra": {
    architecture_planning: 0.93,
    backend_implementation: 0.95,
    frontend_ui_design: 0.89,
    bug_triage_debugging: 0.94,
    adversarial_code_review: 0.94,
    browser_e2e_qa: 0.89,
    mobile_qa: 0.88,
    multimodal_creative_review: 0.81,
    copy_and_scriptwriting: 0.88,
    quant_math_modeling: 0.95,
    fast_indexing_grep: 0.81,
  },
};

const DEFAULT_PRIOR_STRENGTH = 8;
const EMPIRICAL_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000; // 30-day recency decay
const WORKSPACE_OBSERVATION_WEIGHT = 1.6;
const LATENCY_SENSITIVE_CLASSES: ReadonlySet<TaskClass> = new Set([
  "fast_indexing_grep",
  "browser_e2e_qa",
  "bug_triage_debugging",
]);

export interface EvalScoreOptions {
  priorStrength?: number;
  customBenchmarkPriors?: Record<string, Partial<Record<TaskClass, number>>>;
  workspaceId?: string;
  nowMs?: number;
}

function normalizeModelKey(modelId: string): string {
  const slashIdx = modelId.lastIndexOf("/");
  return slashIdx >= 0 ? modelId.slice(slashIdx + 1) : modelId;
}

/** Open models that read images and say so in their name, such as qwen2.5vl:7b or llava. */
const VISION_MODEL_NAME =
  /vision|llava|pixtral|moondream|minicpm-v|internvl|gemma-?3(?!n|[:-](?:1b|270m))|llama-?4(?!\d)|(?:\d|\b|_)vl(?:\b|_)/;
const TEXT_ONLY_OPENAI_NAME =
  /gpt-oss|gpt-3\.5|gpt-4(?:$|-32k|-\d{4}(?!.*vision))|\bo[13]-mini|\bo1-preview/;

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
      capabilities: TEXT_ONLY_OPENAI_NAME.test(lower)
        ? ["tool_use", "structured_output"]
        : ["tool_use", "vision", "structured_output"],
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
    capabilities: VISION_MODEL_NAME.test(lower)
      ? ["tool_use", "vision", "structured_output"]
      : ["tool_use", "structured_output"],
    paygBlendedCostPer1M: 1,
    latencyTier: 2,
  };
}

function lookupBenchmarkPrior(
  modelId: string,
  taskClass: TaskClass,
  customPriors?: Record<string, Partial<Record<TaskClass, number>>>,
): number {
  const bareId = normalizeModelKey(modelId);
  const sources = [
    customPriors && Object.hasOwn(customPriors, modelId) ? customPriors[modelId] : undefined,
    customPriors && Object.hasOwn(customPriors, bareId) ? customPriors[bareId] : undefined,
    Object.hasOwn(DEFAULT_BENCHMARK_PRIORS, modelId)
      ? DEFAULT_BENCHMARK_PRIORS[modelId]
      : undefined,
    Object.hasOwn(DEFAULT_BENCHMARK_PRIORS, bareId) ? DEFAULT_BENCHMARK_PRIORS[bareId] : undefined,
  ];
  for (const map of sources) {
    if (map && Object.hasOwn(map, taskClass)) {
      const score = map[taskClass];
      if (typeof score === "number" && Number.isFinite(score)) {
        return clamp01(score);
      }
    }
  }
  return 0.65;
}

/**
 * Recency-decayed Beta-posterior empirical recalibration combining benchmark priors
 * (including user `$HEADRACE_HOME/models.json` overrides) with workspace-weighted
 * observed pass/fail outcomes and latency telemetry.
 */
export function computeEvalScore(
  modelId: string,
  taskClass: TaskClass,
  observations: EmpiricalObservation[] = [],
  priorStrengthOrOptions: number | EvalScoreOptions = DEFAULT_PRIOR_STRENGTH,
): number {
  const opts: EvalScoreOptions =
    typeof priorStrengthOrOptions === "number"
      ? { priorStrength: priorStrengthOrOptions }
      : priorStrengthOrOptions;
  const priorStrength = opts.priorStrength ?? DEFAULT_PRIOR_STRENGTH;
  const prior = lookupBenchmarkPrior(modelId, taskClass, opts.customBenchmarkPriors);

  const matching = observations.filter(
    (o) => o.modelId === modelId && o.taskClass === taskClass && o.trials > 0,
  );
  if (matching.length === 0) {
    return prior;
  }

  const nowMs = opts.nowMs;
  let weightedSuccesses = 0;
  let weightedTrials = 0;
  let latencyWeightedSum = 0;
  let latencyWeightSum = 0;

  for (const obs of matching) {
    if (!Number.isFinite(obs.trials) || obs.trials <= 0 || !Number.isFinite(obs.successes)) {
      continue;
    }
    const boundedSuccesses = Math.max(0, Math.min(obs.successes, obs.trials));
    let decay = 1;
    if (nowMs !== undefined && Number.isFinite(nowMs)) {
      const updatedMs = Date.parse(obs.updatedAt);
      if (Number.isFinite(updatedMs) && nowMs > updatedMs) {
        const ageMs = nowMs - updatedMs;
        // Smooth exponential decay down to 0.15 floor so very old trials never freeze adaptation.
        decay = 0.15 + 0.85 * Math.exp((-Math.LN2 * ageMs) / EMPIRICAL_HALF_LIFE_MS);
      }
    }
    // Global callers (workspaceId unset) learn from all observations at 1.0x;
    // workspace-scoped callers boost matching workspace observations (1.6x) while still
    // transferring global/other-workspace calibration at 0.6x.
    const scopeWeight = opts.workspaceId
      ? obs.workspaceId === opts.workspaceId
        ? WORKSPACE_OBSERVATION_WEIGHT
        : 0.6
      : 1.0;
    const weight = decay * scopeWeight;
    weightedSuccesses += boundedSuccesses * weight;
    weightedTrials += obs.trials * weight;

    if (
      typeof obs.avgLatencyMs === "number" &&
      Number.isFinite(obs.avgLatencyMs) &&
      obs.avgLatencyMs > 0
    ) {
      latencyWeightedSum += obs.avgLatencyMs * obs.trials * weight;
      latencyWeightSum += obs.trials * weight;
    }
  }

  let posterior = (priorStrength * prior + weightedSuccesses) / (priorStrength + weightedTrials);

  // Subtle latency calibration for latency-sensitive workflows when real latency telemetry exists.
  if (LATENCY_SENSITIVE_CLASSES.has(taskClass) && latencyWeightSum > 0) {
    const avgLatencyMs = latencyWeightedSum / latencyWeightSum;
    // <= 1.5s gets up to +0.025, >= 12s gets down to -0.025 (bounded so accuracy still dominates).
    const latencyDelta = Math.max(-0.025, Math.min(0.025, (4_000 - avgLatencyMs) / 160_000));
    posterior += latencyDelta;
  }

  return clamp01(posterior);
}

export interface RecordEmpiricalOutcomeExtra {
  workspaceId?: string;
  latencyMs?: number;
  tokensUsed?: number;
}

export function recordEmpiricalOutcome(
  observations: EmpiricalObservation[],
  modelId: string,
  taskClass: TaskClass,
  passed: boolean,
  nowIso = new Date().toISOString(),
  extra: RecordEmpiricalOutcomeExtra = {},
): EmpiricalObservation[] {
  const next = observations.map((o) => ({ ...o }));
  const workspaceId = extra.workspaceId?.trim() || undefined;
  const latencyMs =
    typeof extra.latencyMs === "number" && Number.isFinite(extra.latencyMs) && extra.latencyMs > 0
      ? Math.round(extra.latencyMs)
      : undefined;
  const tokensUsed =
    typeof extra.tokensUsed === "number" &&
    Number.isFinite(extra.tokensUsed) &&
    extra.tokensUsed >= 0
      ? Math.round(extra.tokensUsed)
      : undefined;

  const existing = next.find(
    (o) =>
      o.modelId === modelId &&
      o.taskClass === taskClass &&
      (o.workspaceId ?? undefined) === workspaceId,
  );
  if (existing) {
    // Decay prior counts over the elapsed interval before folding in the new outcome
    // so recording a new success can never resurrect ancient failures and drop evalScore.
    const prevMs = Date.parse(existing.updatedAt);
    const nextMs = Date.parse(nowIso);
    if (Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs > prevMs) {
      const elapsedMs = nextMs - prevMs;
      if (elapsedMs > 60_000) {
        const decay = 0.15 + 0.85 * Math.exp((-Math.LN2 * elapsedMs) / EMPIRICAL_HALF_LIFE_MS);
        existing.trials = Number((existing.trials * decay).toFixed(4));
        existing.successes = Number((existing.successes * decay).toFixed(4));
      }
    }
    existing.trials = Number((existing.trials + 1).toFixed(4));
    if (passed) existing.successes = Number((existing.successes + 1).toFixed(4));
    existing.updatedAt = nowIso;
    if (latencyMs !== undefined) {
      existing.avgLatencyMs =
        existing.avgLatencyMs !== undefined
          ? Math.round(existing.avgLatencyMs * 0.75 + latencyMs * 0.25)
          : latencyMs;
    }
    if (tokensUsed !== undefined) {
      existing.avgTokensPerTask =
        existing.avgTokensPerTask !== undefined
          ? Math.round(existing.avgTokensPerTask * 0.75 + tokensUsed * 0.25)
          : tokensUsed;
    }
    return next;
  }
  next.push({
    modelId,
    taskClass,
    trials: 1,
    successes: passed ? 1 : 0,
    updatedAt: nowIso,
    ...(workspaceId ? { workspaceId } : {}),
    ...(latencyMs !== undefined ? { avgLatencyMs: latencyMs } : {}),
    ...(tokensUsed !== undefined ? { avgTokensPerTask: tokensUsed } : {}),
  });
  return next;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}
