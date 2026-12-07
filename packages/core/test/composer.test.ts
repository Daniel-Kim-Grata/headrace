import { describe, expect, it } from "vitest";
import {
  autoSelectWorkflowPack,
  composeGoal,
  computeTopologicalDepths,
  createDemoPool,
  replanRemainingNodes,
} from "../src/index.js";

const NOW = Date.parse("2026-12-06T20:00:00.000Z");

describe("Auto-Composer & Workflow Packs", () => {
  it("auto-selects appropriate workflow packs across domains", () => {
    expect(autoSelectWorkflowPack("Build Stripe webhook migration and Postgres worker").id).toBe(
      "backend-cicd",
    );
    expect(autoSelectWorkflowPack("Verify iOS Simulator StoreKit paywall and Android AVD").id).toBe(
      "mobile-app-qa",
    );
    expect(
      autoSelectWorkflowPack(
        "Produce YouTube Shorts video episode with ElevenLabs narration and Blender render",
      ).id,
    ).toBe("creative-content-pipeline");
    expect(autoSelectWorkflowPack("Run quant backtest strategy experiment with holdout").id).toBe(
      "research-quant-lab",
    );
  });

  it("enforces cross-family adversarial review and zero-credential sandboxes on every DAG node", () => {
    const pool = createDemoPool(NOW);
    const plan = composeGoal("Ship backend billing migration with crash-recovery CI", pool, {
      nowMs: NOW,
      packId: "backend-cicd",
    });

    expect(plan.inventory.hasCrossFamilyDiversity).toBe(true);
    const impl = plan.nodes.find((n) => n.id === "implement");
    const review = plan.nodes.find((n) => n.id === "adversarial-review");

    expect(impl?.routing.selected).not.toBeNull();
    expect(review?.routing.selected).not.toBeNull();
    expect(review?.routing.selected?.family).not.toBe(impl?.routing.selected?.family);

    for (const node of plan.nodes) {
      expect(node.sandbox.mountVaultCredentials).toBe(false);
      expect(node.sandbox.scrubHostEnv).toBe(true);
    }
  });

  it("routes creative multimodal sensory QA to video+audio capable Gemini and gates publish on human approval", () => {
    const pool = createDemoPool(NOW);
    const plan = composeGoal(
      "Produce episode 22 explainer video with TTS narration and sensory QA",
      pool,
      { nowMs: NOW, packId: "creative-content-pipeline" },
    );

    const sensory = plan.nodes.find((n) => n.id === "multimodal-sensory-qa");
    const publish = plan.nodes.find((n) => n.id === "publish-preflight");

    expect(sensory?.routing.selected?.accountId).toBe("gemini-pro-1");
    expect(sensory?.sandbox.tier).toBe("tier5_creative_gpu");
    expect(publish?.requiresHumanApproval).toBe(true);
  });

  it("dynamically replans remaining nodes when a primary account hits a mid-DAG 429", () => {
    const pool = createDemoPool(NOW);
    const initial = composeGoal("Ship checkout flow", pool, {
      nowMs: NOW,
      packId: "backend-cicd",
    });

    // Simulate codex-pro-2 hitting burst limit after plan-spec completed
    const updatedPool = createDemoPool(NOW);
    const codex2 = updatedPool.find((a) => a.id === "codex-pro-2");
    if (!codex2) throw new Error("Missing codex-pro-2");
    codex2.health = "throttled_burst";
    codex2.cooldownUntil = new Date(NOW + 3_600_000).toISOString();

    const replanned = replanRemainingNodes(initial, ["plan-spec"], updatedPool, { nowMs: NOW });
    const impl = replanned.nodes.find((n) => n.id === "implement");
    expect(impl?.routing.selected).not.toBeNull();
    expect(impl?.routing.selected?.accountId).not.toBe("codex-pro-2");
  });

  it("preserves regulated trustTier, ZDR, and requiredCapabilities across replanRemainingNodes", () => {
    const pool = createDemoPool(NOW);
    const regulatedPlan = composeGoal("Audit PHI billing", pool, {
      nowMs: NOW,
      packId: "backend-cicd",
      trustTier: "regulated",
      requireZeroDataRetention: true,
    });
    expect(regulatedPlan.trustTier).toBe("regulated");
    expect(regulatedPlan.requireZeroDataRetention).toBe(true);

    const updatedPool = createDemoPool(NOW);
    const codex2 = updatedPool.find((a) => a.id === "codex-pro-2");
    if (!codex2) throw new Error("missing codex-pro-2");
    codex2.health = "throttled_burst";
    codex2.cooldownUntil = new Date(NOW + 3_600_000).toISOString();

    const replanned = replanRemainingNodes(regulatedPlan, ["plan-spec"], updatedPool, {
      nowMs: NOW,
    });
    for (const node of replanned.nodes) {
      expect(node.routing.selected?.accountId).not.toBe("gemini-pro-1");
    }
  });

  it("computes topological wave depths regardless of stage order and rejects DAG cycles", () => {
    const depths = computeTopologicalDepths([
      { id: "review", dependsOn: ["impl"] },
      { id: "impl", dependsOn: ["spec"] },
      { id: "spec", dependsOn: [] },
    ]);
    expect(depths.get("spec")).toBe(0);
    expect(depths.get("impl")).toBe(1);
    expect(depths.get("review")).toBe(2);

    expect(() =>
      computeTopologicalDepths([
        { id: "a", dependsOn: ["b"] },
        { id: "b", dependsOn: ["a"] },
      ]),
    ).toThrow(/cycle/i);
  });
});
