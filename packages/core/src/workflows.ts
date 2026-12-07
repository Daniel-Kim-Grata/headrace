import type { WorkflowPack, WorkflowPackId } from "./types.js";

export const WORKFLOW_PACKS: Record<WorkflowPackId, WorkflowPack> = {
  "backend-cicd": {
    id: "backend-cicd",
    name: "Backend Delivery & Crash-Recovery CI/CD",
    tagline: "Hermetic MicroVM stacks, held-out tests, fault injection, and cross-family audit",
    description:
      "End-to-end backend software delivery with isolated Postgres/Redis MicroVMs, locked acceptance checks, witnessed crash recovery, and independent cross-family adversarial review.",
    keywords: [
      "backend",
      "api",
      "database",
      "postgres",
      "migration",
      "webhook",
      "stripe",
      "worker",
      "ci",
      "cicd",
      "refactor",
      "endpoint",
      "service",
      "queue",
    ],
    defaultPreset: "balanced",
    stages: [
      {
        id: "plan-spec",
        title: "Lock scope & acceptance contract",
        description: "Define immutable interfaces, migration invariants, and edge cases.",
        taskClass: "architecture_planning",
        weight: "light",
        sandboxTier: "tier0_worktree",
        dependsOn: [],
      },
      {
        id: "locked-tests",
        title: "Author locked & held-out verification suite",
        description:
          "Write independent contract and regression assertions that the implementer cannot edit.",
        taskClass: "backend_implementation",
        weight: "medium",
        sandboxTier: "tier1_container",
        dependsOn: ["plan-spec"],
      },
      {
        id: "implement",
        title: "Implement changes in isolated MicroVM",
        description:
          "Build feature or fix in a worktree backed by ephemeral Postgres/Redis services with zero port collisions.",
        taskClass: "backend_implementation",
        weight: "heavy",
        sandboxTier: "tier2_microvm",
        dependsOn: ["plan-spec"],
        services: ["postgres", "redis"],
      },
      {
        id: "chaos-verify",
        title: "Run held-out tests & crash-recovery fault injection",
        description:
          "Execute full suite, held-out assertions, duplicate webhook replays, and SIGKILL recovery checks.",
        taskClass: "bug_triage_debugging",
        weight: "medium",
        sandboxTier: "tier2_microvm",
        dependsOn: ["locked-tests", "implement"],
        services: ["postgres", "redis", "chaos-faults"],
      },
      {
        id: "adversarial-review",
        title: "Cross-family adversarial security & concurrency review",
        description:
          "Fresh read-only audit on the exact candidate diff using a different model family than the implementer.",
        taskClass: "adversarial_code_review",
        weight: "medium",
        sandboxTier: "tier0_worktree",
        dependsOn: ["chaos-verify"],
        crossFamilyReviewOf: "implement",
      },
    ],
  },

  "web-human-qa": {
    id: "web-human-qa",
    name: "Full-Stack Web & Human-Grade QA",
    tagline: "Multi-persona browser VMs, QA Evidence Packs, WCAG a11y, and visual regression",
    description:
      "Builds and verifies web applications like a senior QA engineer: parallel authenticated personas, RBAC/RLS verification, HAR network/console auditing, visual diffs, and adversarial review.",
    keywords: [
      "web",
      "frontend",
      "ui",
      "browser",
      "playwright",
      "checkout",
      "portal",
      "dashboard",
      "qa",
      "e2e",
      "a11y",
      "accessibility",
      "next",
      "react",
    ],
    defaultPreset: "balanced",
    stages: [
      {
        id: "ux-spec",
        title: "Design UI flows & multi-persona QA matrix",
        description: "Define user journeys, auth boundaries, and visual/accessibility criteria.",
        taskClass: "architecture_planning",
        weight: "light",
        sandboxTier: "tier0_worktree",
        dependsOn: [],
      },
      {
        id: "build-ui",
        title: "Implement web UI & state flows",
        description: "Implement components, responsive layouts, and API wiring.",
        taskClass: "frontend_ui_design",
        weight: "heavy",
        sandboxTier: "tier3_browser_vm",
        dependsOn: ["ux-spec"],
        requiredCapabilities: ["vision", "tool_use"],
      },
      {
        id: "multi-persona-qa",
        title: "Run multi-persona Browser VM E2E & HAR audit",
        description:
          "Test simultaneous admin, member, and unauthenticated sessions; capture video, HAR, console, and RLS checks.",
        taskClass: "browser_e2e_qa",
        weight: "medium",
        sandboxTier: "tier3_browser_vm",
        dependsOn: ["build-ui"],
        requiredCapabilities: ["vision", "tool_use"],
        multiPersonaContexts: ["admin", "member", "unauthenticated"],
      },
      {
        id: "adversarial-review",
        title: "Cross-family security, auth & UX audit",
        description: "Audit candidate diff and QA Evidence Pack from a distinct model family.",
        taskClass: "adversarial_code_review",
        weight: "medium",
        sandboxTier: "tier0_worktree",
        dependsOn: ["multi-persona-qa"],
        crossFamilyReviewOf: "build-ui",
      },
    ],
  },

  "mobile-app-qa": {
    id: "mobile-app-qa",
    name: "Native iOS & Android Engineering + Store Release Gate",
    tagline:
      "Warm iOS Simulators, KVM Android AVDs, Dynamic Type, IAP sandboxes, and store preflight",
    description:
      "Builds and tests native iOS/Android or cross-platform mobile apps across warm simulator/emulator pools with accessibility font-scaling sweeps, StoreKit/Play Billing sandboxes, and human-gated store release checks.",
    keywords: [
      "mobile",
      "ios",
      "android",
      "xcode",
      "simulator",
      "emulator",
      "swift",
      "kotlin",
      "expo",
      "react native",
      "flutter",
      "storekit",
      "app store",
      "play store",
      "testflight",
      "paywall",
    ],
    defaultPreset: "balanced",
    stages: [
      {
        id: "mobile-spec",
        title: "Define mobile journeys & release gates",
        description:
          "Specify screens, Dynamic Type breakpoints, IAP/restore states, and offline behavior.",
        taskClass: "architecture_planning",
        weight: "light",
        sandboxTier: "tier0_worktree",
        dependsOn: [],
      },
      {
        id: "implement-mobile",
        title: "Implement iOS & Android feature changes",
        description: "Apply source changes and update unit/UI tests in isolated worktree.",
        taskClass: "backend_implementation",
        weight: "heavy",
        sandboxTier: "tier1_container",
        dependsOn: ["mobile-spec"],
      },
      {
        id: "ios-sim-qa",
        title: "Execute warm iOS Simulator matrix (Dynamic Type + StoreKit)",
        description:
          "Run XCTest/Maestro flows across standard and AX3 large type, dark mode, and StoreKit sandbox restore.",
        taskClass: "mobile_qa",
        weight: "medium",
        sandboxTier: "tier4_mobile_pool",
        dependsOn: ["implement-mobile"],
        requiredCapabilities: ["vision", "tool_use"],
        services: ["ios-simctl-pool", "storekit-sandbox"],
        multiPersonaContexts: ["standard-font", "large-type-ax3"],
      },
      {
        id: "android-avd-qa",
        title: "Execute Android AVD matrix (ADB + Play Billing)",
        description:
          "Run Android emulator flows, process-death restore, deep links, and visual diff capture.",
        taskClass: "mobile_qa",
        weight: "medium",
        sandboxTier: "tier4_mobile_pool",
        dependsOn: ["implement-mobile"],
        requiredCapabilities: ["vision", "tool_use"],
        services: ["android-avd-kvm", "play-billing-sandbox"],
      },
      {
        id: "store-release-review",
        title: "Cross-family release audit & store preflight",
        description:
          "Verify privacy manifests, store links, visual screenshots, and diff safety before human store approval.",
        taskClass: "adversarial_code_review",
        weight: "medium",
        sandboxTier: "tier0_worktree",
        dependsOn: ["ios-sim-qa", "android-avd-qa"],
        crossFamilyReviewOf: "implement-mobile",
        requiresHumanApproval: true,
      },
    ],
  },

  "creative-content-pipeline": {
    id: "creative-content-pipeline",
    name: "End-to-End Automated Content & Multimodal Studio",
    tagline: "Script, budgeted TTS, GPU render queue, fail-closed sensory QA, and readback publish",
    description:
      "Automates repeatable video/audio/game content series with strict narration credit budgets, dedicated GPU render workers, fail-closed multimodal vision+audio QA against look-frames, and duplicate-checked publishing.",
    keywords: [
      "video",
      "content",
      "shorts",
      "youtube",
      "tiktok",
      "ugc",
      "narration",
      "tts",
      "elevenlabs",
      "blender",
      "manim",
      "ffmpeg",
      "render",
      "episode",
      "animation",
      "creative",
      "podcast",
      "audio",
    ],
    defaultPreset: "balanced",
    stages: [
      {
        id: "script-and-cues",
        title: "Write verified script, beat sheet & cue timings",
        description: "Draft exact-word narration script, factual sources, and visual beat cues.",
        taskClass: "copy_and_scriptwriting",
        weight: "medium",
        sandboxTier: "tier0_worktree",
        dependsOn: [],
      },
      {
        id: "narration-and-render",
        title: "Generate budgeted narration & render master video",
        description:
          "Run brokered TTS with character-credit tracking, loudness normalization, and programmatic GPU scene rendering.",
        taskClass: "backend_implementation",
        weight: "heavy",
        sandboxTier: "tier5_creative_gpu",
        dependsOn: ["script-and-cues"],
        services: ["ffmpeg", "blender", "tts-budget-proxy"],
      },
      {
        id: "multimodal-sensory-qa",
        title: "Fail-closed multimodal vision + audio sensory review",
        description:
          "Inspect continuous rendered video & audio against reference look-frames, caption legibility, lip-sync/cues, and rights checks.",
        taskClass: "multimodal_creative_review",
        weight: "medium",
        sandboxTier: "tier5_creative_gpu",
        dependsOn: ["narration-and-render"],
        requiredCapabilities: ["vision", "audio", "video"],
        crossFamilyReviewOf: "narration-and-render",
      },
      {
        id: "publish-preflight",
        title: "Duplicate-checked publish preflight & live URL readback",
        description:
          "Verify destination channel has no duplicate upload, confirm authorization, publish, and verify live readback.",
        taskClass: "adversarial_code_review",
        weight: "light",
        sandboxTier: "tier0_worktree",
        dependsOn: ["multimodal-sensory-qa"],
        requiresHumanApproval: true,
      },
    ],
  },

  "research-quant-lab": {
    id: "research-quant-lab",
    name: "Autonomous Research & Quantitative Experiment Lab",
    tagline:
      "Competing hypotheses, preregistered holdouts, reproducible backtests, and skeptical eval",
    description:
      "Runs disciplined quantitative, algorithmic, or scientific discovery campaigns with competing hypotheses, locked holdout evaluation, zero lookahead leakage, and cross-family adversarial critique.",
    keywords: [
      "research",
      "quant",
      "trading",
      "backtest",
      "strategy",
      "experiment",
      "hypothesis",
      "prediction market",
      "forecast",
      "model",
      "analytics",
      "paywall experiment",
      "benchmark",
    ],
    defaultPreset: "quality_first",
    stages: [
      {
        id: "competing-hypotheses",
        title: "Generate competing hypotheses & preregistered protocol",
        description: "Lock train/holdout splits, evaluation metrics, and falsification criteria.",
        taskClass: "quant_math_modeling",
        weight: "medium",
        sandboxTier: "tier0_worktree",
        dependsOn: [],
      },
      {
        id: "sandbox-backtest",
        title: "Run reproducible sandboxed experiment & ablations",
        description:
          "Execute pinned-seed simulations and parameter sweeps in isolated compute container.",
        taskClass: "quant_math_modeling",
        weight: "heavy",
        sandboxTier: "tier2_microvm",
        dependsOn: ["competing-hypotheses"],
        services: ["python-compute"],
      },
      {
        id: "independent-holdout-eval",
        title: "Cross-family holdout verification & leakage audit",
        description:
          "Score candidate against locked out-of-sample holdout and audit for lookahead bias or overfitting.",
        taskClass: "adversarial_code_review",
        weight: "medium",
        sandboxTier: "tier1_container",
        dependsOn: ["sandbox-backtest"],
        crossFamilyReviewOf: "sandbox-backtest",
      },
    ],
  },

  "ops-preflight-verify": {
    id: "ops-preflight-verify",
    name: "Operations Preflight & External Readback Verification",
    tagline: "Dry-run diffing, digest-bound approval, idempotent apply, and live truth readback",
    description:
      "Safe execution workflow for high-consequence external integrations (DNS, redirects, Vercel/GCP configs, billing reconciliations, vendor feeds) with mandatory dry-run diff and external readback.",
    keywords: [
      "deploy",
      "vercel",
      "gcp",
      "dns",
      "redirect",
      "shopify",
      "catalog",
      "ops",
      "incident",
      "reconcile",
      "env",
      "production",
      "rollout",
    ],
    defaultPreset: "quality_first",
    stages: [
      {
        id: "dry-run-diff",
        title: "Compute exact mutation diff & blast radius",
        description: "Inspect live provider truth read-only and emit a hashed execution plan.",
        taskClass: "fast_indexing_grep",
        weight: "light",
        sandboxTier: "tier0_worktree",
        dependsOn: [],
      },
      {
        id: "plan-audit",
        title: "Cross-family rollback & idempotency review",
        description:
          "Verify idempotency keys, rollback path, and blast-radius bounds prior to approval.",
        taskClass: "adversarial_code_review",
        weight: "medium",
        sandboxTier: "tier0_worktree",
        dependsOn: ["dry-run-diff"],
        crossFamilyReviewOf: "dry-run-diff",
        requiresHumanApproval: true,
      },
      {
        id: "external-readback",
        title: "Verify live provider convergence via readback",
        description: "Independently query external system state to verify actual convergence.",
        taskClass: "bug_triage_debugging",
        weight: "light",
        sandboxTier: "tier1_container",
        dependsOn: ["plan-audit"],
      },
    ],
  },
};

export function listWorkflowPacks(): WorkflowPack[] {
  return Object.values(WORKFLOW_PACKS);
}

export function getWorkflowPack(id: WorkflowPackId): WorkflowPack {
  if (!Object.hasOwn(WORKFLOW_PACKS, id)) {
    throw new Error(`Unknown workflow pack '${String(id)}'.`);
  }
  return WORKFLOW_PACKS[id];
}

/**
 * Automatically selects the best-matching Workflow Pack for a natural-language goal.
 */
export function autoSelectWorkflowPack(goal: string): WorkflowPack {
  const lower = goal.toLowerCase();
  let bestPack: WorkflowPack = WORKFLOW_PACKS["backend-cicd"];
  let bestScore = -1;

  for (const pack of Object.values(WORKFLOW_PACKS)) {
    let score = 0;
    for (const kw of pack.keywords) {
      if (lower.includes(kw)) {
        score += kw.includes(" ") ? 3 : 2;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestPack = pack;
    }
  }

  return bestPack;
}
