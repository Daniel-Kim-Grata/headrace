import os from "node:os";
import path from "node:path";
import {
  type AuditEntry,
  DEFAULT_EFFICIENCY_HOURS,
  type EfficiencyReport,
  EfficiencyValidationError,
  type LocalTelemetrySnapshot,
  MAX_EFFICIENCY_HOURS,
  type ModelSpec,
  type SpilloverLedgerEntry,
  type StickyRoutingWindowStats,
  computeEfficiencyReport,
  formatEfficiencyReport,
  parseEfficiencyHours,
  projectSafeEfficiencyReport,
  scrubEfficiencyText,
} from "@headrace/core";
import { describe, expect, it } from "vitest";

const NOW = Date.parse("2026-12-29T20:00:00.000Z");
const HOUR_MS = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

function makeEmptyTelemetry(
  overrides: Partial<LocalTelemetrySnapshot> = {},
): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(NOW),
    providers: [],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [],
    usageByRepo: [],
    totalEstimatedCostUsd: 0,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
    ...overrides,
  };
}

describe("v1.7.0 Pillar 3 Core: Prompt-Cache Stickiness & Token Efficiency", () => {
  it("validates parseEfficiencyHours strictly within integer 1..720", () => {
    expect(parseEfficiencyHours(undefined)).toBe(DEFAULT_EFFICIENCY_HOURS);
    expect(parseEfficiencyHours(1)).toBe(1);
    expect(parseEfficiencyHours(24)).toBe(24);
    expect(parseEfficiencyHours(168)).toBe(168);
    expect(parseEfficiencyHours(MAX_EFFICIENCY_HOURS)).toBe(720);
    expect(parseEfficiencyHours("1")).toBe(1);
    expect(parseEfficiencyHours("720")).toBe(720);

    const invalidInputs: unknown[] = [
      0,
      -1,
      721,
      24.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "",
      " ",
      "0",
      "-5",
      "721",
      "24.5",
      "24h",
      "+24",
      "1e2",
      "0x10",
      null,
      true,
      false,
      {},
      [],
    ];
    for (const bad of invalidInputs) {
      expect(() => parseEfficiencyHours(bad), `expected throw for ${String(bad)}`).toThrow(
        EfficiencyValidationError,
      );
    }
    expect(() => computeEfficiencyReport({ hours: 0, nowMs: NOW })).toThrow(
      EfficiencyValidationError,
    );
  });

  it("computes exact cache savings (0.65x), creation overhead (0.25x), net savings, and uncached waste vs 75% target", () => {
    // claude-opus-4-6 blended = 25.0 USD / 1M
    // Hot cache row: 100k input, 900k cacheRead, 50k cacheCreation -> totalPrompt = 1,050,000
    //   gross = 0.9 * 0.65 * 25 = 14.625
    //   overhead = 0.05 * 0.25 * 25 = 0.3125
    //   net = 14.3125
    //   uncached = 0.1 * 0.75 * 25 = 1.875
    //   cacheHitRatio = 900000 / 1050000 = 0.8571 (>= 0.5 -> waste = 0)
    //
    // gpt-5.3-codex blended = 7.5 USD / 1M
    // Cold cache row: 800k input, 100k cacheRead, 100k cacheCreation -> totalPrompt = 1,000,000
    //   cacheHitRatio = 0.1 (< 0.5)
    //   gross = 0.1 * 0.65 * 7.5 = 0.4875
    //   overhead = 0.1 * 0.25 * 7.5 = 0.1875
    //   net = 0.3
    //   uncached = 0.8 * 0.75 * 7.5 = 4.5
    //   gapTokens = 0.75 * 1_000_000 - 100_000 = 650_000
    //   waste = min(4.5, 0.65 * 0.65 * 7.5) = min(4.5, 3.1688) = 3.1688
    //
    // claude-sonnet-4-6 blended = 6.0 USD / 1M
    // Creation-heavy cold row (tests Math.min waste cap): 10k input, 0 cacheRead, 990k cacheCreation
    //   uncached = 0.01 * 0.75 * 6 = 0.045
    //   gapTokens = 750_000 -> potential = 0.75 * 0.65 * 6 = 2.925 -> capped at 0.045!
    const telemetry = makeEmptyTelemetry({
      usageByModel: [
        {
          provider: "anthropic",
          accountLabel: "Claude Max #1",
          model: "claude-opus-4-6",
          inputTokens: 60_000,
          outputTokens: 12_000,
          cacheReadTokens: 500_000,
          cacheCreationTokens: 20_000,
          estimatedCostUsd: 2.0,
          turns: 6,
        },
        {
          provider: "anthropic",
          accountLabel: "Claude Max #2",
          model: "claude-opus-4-6",
          inputTokens: 40_000,
          outputTokens: 8_000,
          cacheReadTokens: 400_000,
          cacheCreationTokens: 30_000,
          estimatedCostUsd: 1.5,
          turns: 4,
        },
        {
          provider: "openai",
          accountLabel: "Codex Pro",
          model: "gpt-5.3-codex",
          inputTokens: 800_000,
          outputTokens: 50_000,
          cacheReadTokens: 100_000,
          cacheCreationTokens: 100_000,
          estimatedCostUsd: 5.0,
          turns: 12,
        },
        {
          provider: "anthropic",
          accountLabel: "Claude Max #1",
          model: "claude-sonnet-4-6",
          inputTokens: 10_000,
          outputTokens: 2_000,
          cacheReadTokens: 0,
          cacheCreationTokens: 990_000,
          estimatedCostUsd: 6.0,
          turns: 2,
        },
        {
          provider: "google",
          accountLabel: "Gemini CLI",
          model: "gemini-2.5-pro",
          inputTokens: 20_000,
          outputTokens: 5_000,
          cacheReadTokens: 80_000,
          cacheCreationTokens: 0,
          estimatedCostUsd: 0.2,
          turns: 3,
        },
        {
          provider: "antigravity",
          accountLabel: "Antigravity",
          model: "gemini-4-neon-high",
          inputTokens: 10_000,
          outputTokens: 2_000,
          cacheReadTokens: 90_000,
          cacheCreationTokens: 0,
          estimatedCostUsd: 0.3,
          turns: 2,
        },
        {
          provider: "local",
          accountLabel: "Ollama",
          model: "qwen3-coder-local",
          inputTokens: 50_000,
          outputTokens: 5_000,
          cacheReadTokens: 50_000,
          cacheCreationTokens: 0,
          estimatedCostUsd: 0,
          turns: 4,
        },
        {
          provider: "openrouter",
          accountLabel: "OpenRouter",
          model: "deepseek-r1",
          inputTokens: 30_000,
          outputTokens: 4_000,
          cacheReadTokens: 20_000,
          cacheCreationTokens: 0,
          estimatedCostUsd: 0.1,
          turns: 2,
        },
      ],
    });

    const report = computeEfficiencyReport({ hours: 24, telemetry, nowMs: NOW });

    expect(report.schemaVersion).toBe(1);
    expect(report.hours).toBe(24);
    expect(report.capturedAt).toBe(iso(NOW));

    // Models sorted by totalPromptInputTokens desc
    expect(report.byModel[0]?.key).toBe("claude-opus-4-6");
    expect(report.byModel[0]?.turns).toBe(10);
    expect(report.byModel[0]?.totalPromptInputTokens).toBe(1_050_000);
    expect(report.byModel[0]?.cacheHitRatio).toBe(0.8571);
    expect(report.byModel[0]?.cacheHitPct).toBe(85.71);
    expect(report.byModel[0]?.grossCacheSavingsUsd).toBe(14.625);
    expect(report.byModel[0]?.cacheCreationOverheadUsd).toBe(0.3125);
    expect(report.byModel[0]?.netCacheSavingsUsd).toBe(14.3125);
    expect(report.byModel[0]?.uncachedInputCostUsd).toBe(1.875);
    expect(report.byModel[0]?.estimatedUncachedWasteUsd).toBe(0);

    const codexModel = report.byModel.find((m) => m.key === "gpt-5.3-codex");
    expect(codexModel?.cacheHitRatio).toBe(0.1);
    expect(codexModel?.cacheHitPct).toBe(10);
    expect(codexModel?.grossCacheSavingsUsd).toBe(0.4875);
    expect(codexModel?.cacheCreationOverheadUsd).toBe(0.1875);
    expect(codexModel?.netCacheSavingsUsd).toBe(0.3);
    expect(codexModel?.uncachedInputCostUsd).toBe(4.5);
    expect(codexModel?.estimatedUncachedWasteUsd).toBe(3.1688);

    const sonnetModel = report.byModel.find((m) => m.key === "claude-sonnet-4-6");
    expect(sonnetModel?.uncachedInputCostUsd).toBe(0.045);
    expect(sonnetModel?.estimatedUncachedWasteUsd).toBe(0.045);
    expect(sonnetModel?.cacheCreationOverheadUsd).toBe(1.485);
    expect(sonnetModel?.netCacheSavingsUsd).toBe(-1.485);

    // Per-tool mapping verification
    const toolKeys = report.byTool.map((t) => t.key);
    expect(toolKeys).toContain("claude");
    expect(toolKeys).toContain("codex");
    expect(toolKeys).toContain("antigravity");
    expect(toolKeys).toContain("gemini");
    expect(toolKeys).toContain("local");
    expect(toolKeys).toContain("other");

    const claudeTool = report.byTool.find((t) => t.key === "claude");
    expect(claudeTool?.provider).toBe("anthropic");
    expect(claudeTool?.turns).toBe(12);
    expect(claudeTool?.grossCacheSavingsUsd).toBe(14.625);
    expect(claudeTool?.cacheCreationOverheadUsd).toBe(1.7975);
    expect(claudeTool?.netCacheSavingsUsd).toBe(12.8275);

    const localTool = report.byTool.find((t) => t.key === "local");
    expect(localTool?.grossCacheSavingsUsd).toBe(0);
    expect(localTool?.estimatedUncachedWasteUsd).toBe(0);

    // Low cache hit advisory triggered for codex (10%) and claude (43.9%)
    expect(
      report.advisories.some((a) => a.code === "low_tool_cache_hit" && a.message.includes("codex")),
    ).toBe(true);
    expect(report.advisories.some((a) => a.code === "cache_savings_healthy")).toBe(true);
    expect(report.advisories.some((a) => a.code === "uncached_waste_opportunity")).toBe(true);
  });

  it("supports customModels pricing overrides and negative net cache savings advisory", () => {
    const customModels: Record<string, ModelSpec> = {
      "custom-heavy-1": {
        id: "custom-heavy-1",
        displayName: "Custom Heavy",
        provider: "anthropic",
        family: "anthropic",
        contextWindow: 200_000,
        capabilities: ["tool_use"],
        paygBlendedCostPer1M: 40.0,
        latencyTier: 4,
      },
    };
    const telemetry = makeEmptyTelemetry({
      usageByModel: [
        {
          provider: "anthropic",
          accountLabel: "Custom",
          model: "custom-heavy-1",
          inputTokens: 100_000,
          outputTokens: 10_000,
          cacheReadTokens: 10_000,
          cacheCreationTokens: 500_000,
          estimatedCostUsd: 10,
          turns: 4,
        },
      ],
    });
    const report = computeEfficiencyReport({ hours: 24, telemetry, customModels, nowMs: NOW });
    // gross = 0.01 * 0.65 * 40 = 0.26; overhead = 0.5 * 0.25 * 40 = 5.0; net = -4.74
    expect(report.totals.grossCacheSavingsUsd).toBe(0.26);
    expect(report.totals.cacheCreationOverheadUsd).toBe(5);
    expect(report.totals.netCacheSavingsUsd).toBe(-4.74);
    expect(report.advisories.some((a) => a.code === "cache_overhead_exceeds_savings")).toBe(true);
  });

  it("streams ledger entries inside [nowMs - hours * 3600000, nowMs] and prefers live sticky snapshot over audit tail", () => {
    const ledgerEntries: SpilloverLedgerEntry[] = [
      {
        timestamp: iso(NOW - 25 * HOUR_MS), // outside 24h window
        accountId: "claude-1",
        accountLabel: "Claude",
        provider: "anthropic",
        billingKind: "subscription",
        modelId: "claude-opus-4-6",
        taskClass: "backend_implementation",
        promptTokens: 50_000,
        completionTokens: 10_000,
        totalTokens: 60_000,
        spilloverUrgency: 0.5,
        paceRatio: 1.1,
        rescuedSpillover: false,
        estimatedAvoidedPaygUsd: 1.5,
      },
      {
        timestamp: iso(NOW - 24 * HOUR_MS), // exact start boundary (included)
        accountId: "claude-1",
        accountLabel: "Claude",
        provider: "anthropic",
        billingKind: "subscription",
        modelId: "claude-opus-4-6",
        taskClass: "backend_implementation",
        promptTokens: 80_000,
        completionTokens: 20_000,
        totalTokens: 100_000,
        spilloverUrgency: 0.7,
        paceRatio: 1.3,
        rescuedSpillover: true,
        estimatedAvoidedPaygUsd: 2.25,
      },
      {
        timestamp: iso(NOW), // exact end boundary (included)
        accountId: "codex-1",
        accountLabel: "Codex",
        provider: "openai",
        billingKind: "subscription",
        modelId: "gpt-5.3-codex",
        taskClass: "backend_implementation",
        promptTokens: 40_000,
        completionTokens: 10_000,
        totalTokens: 50_000,
        spilloverUrgency: 0.6,
        paceRatio: 1.2,
        rescuedSpillover: true,
        estimatedAvoidedPaygUsd: 0.75,
      },
      {
        timestamp: iso(NOW + HOUR_MS), // future (excluded)
        accountId: "codex-1",
        accountLabel: "Codex",
        provider: "openai",
        billingKind: "subscription",
        modelId: "gpt-5.3-codex",
        taskClass: "backend_implementation",
        promptTokens: 10_000,
        completionTokens: 5_000,
        totalTokens: 15_000,
        spilloverUrgency: 0.2,
        paceRatio: 0.9,
        rescuedSpillover: false,
        estimatedAvoidedPaygUsd: 0.2,
      },
    ];

    const stickySnapshot: StickyRoutingWindowStats = {
      trackedSessions: 4,
      evaluatedRequests: 11,
      stickyHits: 5,
      stickySwitches: 3,
      newSessions: 3,
      hitRate: 0.625,
      switchHotspots: [
        {
          key: "anthropic:claude-opus-4-6",
          switches: 3,
          hits: 5,
          lastReason: "failover_or_floor",
        },
        {
          key: "openai:gpt-5.3-codex",
          switches: 0,
          hits: 2,
          lastReason: "reassigned",
        },
      ],
    };

    const report = computeEfficiencyReport({
      hours: 24,
      ledgerEntries,
      stickySnapshot,
      nowMs: NOW,
    });

    expect(report.totals.ledgerRoutedTokens).toBe(150_000);
    expect(report.totals.ledgerAvoidedPaygUsd).toBe(3);
    expect(report.stickyRouting).toEqual({
      trackedSessions: 4,
      evaluatedRequests: 11,
      stickyHits: 5,
      stickySwitches: 3,
      newSessions: 3,
      hitRate: 0.625,
      hitRatePct: 62.5,
      source: "gateway_live",
    });
    expect(report.hotspots).toHaveLength(1);
    expect(report.hotspots[0]?.kind).toBe("sticky_switch");
    expect(report.hotspots[0]?.label).toBe("anthropic:claude-opus-4-6");
    expect(report.hotspots[0]?.switches).toBe(3);
    expect(report.hotspots[0]?.turns).toBe(8);
    expect(
      report.advisories.some(
        (a) =>
          a.code === "sticky_routing_switches" &&
          a.message.includes("62.5%") &&
          a.message.includes("3 switches"),
      ),
    ).toBe(true);
  });

  it("falls back to auditEntries for sticky routing when live snapshot has zero evaluated requests", () => {
    const auditEntries: AuditEntry[] = [
      {
        timestamp: iso(NOW - 30 * HOUR_MS), // outside 24h
        kind: "route",
        summary: "old",
        payload: { modelId: "claude-opus-4-6", stickyHit: true, stickySwitched: false },
      },
      {
        timestamp: iso(NOW - 2 * HOUR_MS),
        kind: "route",
        summary: "non-session request",
        payload: { modelId: "claude-opus-4-6" }, // no sticky flags -> ignored
      },
      {
        timestamp: iso(NOW - 2 * HOUR_MS),
        kind: "failover",
        summary: "not route",
        payload: { modelId: "claude-opus-4-6", stickyHit: false, stickySwitched: true },
      },
      {
        timestamp: iso(NOW - HOUR_MS),
        kind: "route",
        summary: "new session",
        payload: { modelId: "claude-opus-4-6", stickyHit: false, stickySwitched: false },
      },
      {
        timestamp: iso(NOW - 30 * 60_000),
        kind: "route",
        summary: "sticky hit",
        payload: { modelId: "claude-opus-4-6", stickyHit: true, stickySwitched: false },
      },
      {
        timestamp: iso(NOW - 10 * 60_000),
        kind: "route",
        summary: "sticky switch",
        payload: { modelId: "claude-opus-4-6", stickyHit: false, stickySwitched: true },
      },
    ];

    const report = computeEfficiencyReport({
      hours: 24,
      auditEntries,
      nowMs: NOW,
    });

    expect(report.stickyRouting).toEqual({
      trackedSessions: 0,
      evaluatedRequests: 3,
      stickyHits: 1,
      stickySwitches: 1,
      newSessions: 1,
      hitRate: 0.5,
      hitRatePct: 50,
      source: "audit_tail",
    });
    expect(report.hotspots).toHaveLength(1);
    expect(report.hotspots[0]?.kind).toBe("sticky_switch");
    expect(report.hotspots[0]?.label).toBe("anthropic:claude-opus-4-6");
    expect(report.hotspots[0]?.switches).toBe(1);
  });

  it("emits zero-PII multi_provider_repo and cold_cache_repo hotspots capped at 12", () => {
    const telemetry = makeEmptyTelemetry({
      usageByRepo: [
        {
          repo: "/Users/zelda_dev/projects/payments",
          inputTokens: 90_000,
          outputTokens: 10_000,
          cacheReadTokens: 10_000,
          cacheCreationTokens: 0,
          totalTokens: 110_000,
          estimatedCostUsd: 2.4,
          turns: 15,
          sessions: 3,
          activeSessions: 1,
          stalledSessions: 2,
          providers: ["anthropic", "openai", "google"],
          topModels: ["claude-opus-4-6", "gpt-5.3-codex"],
          byProvider: [],
        },
        {
          repo: "headrace",
          inputTokens: 80_000,
          outputTokens: 5_000,
          cacheReadTokens: 20_000, // 20% < 40% with 100k >= 50k prompt tokens
          cacheCreationTokens: 0,
          totalTokens: 105_000,
          estimatedCostUsd: 1.5,
          turns: 8,
          sessions: 1,
          activeSessions: 1,
          stalledSessions: 0,
          providers: ["anthropic"],
          topModels: ["claude-opus-4-6"],
          byProvider: [],
        },
      ],
    });

    const report = computeEfficiencyReport({
      hours: 24,
      telemetry,
      homeDir: "/Users/zelda_dev",
      nowMs: NOW,
    });

    const multi = report.hotspots.find((h) => h.kind === "multi_provider_repo");
    const coldPayments = report.hotspots.find(
      (h) => h.kind === "cold_cache_repo" && h.label === "payments",
    );
    const coldHeadrace = report.hotspots.find(
      (h) => h.kind === "cold_cache_repo" && h.label === "headrace",
    );

    expect(multi?.label).toBe("payments");
    expect(multi?.switches).toBe(2);
    expect(multi?.providers).toEqual(["anthropic", "google", "openai"]);
    expect(coldPayments?.switches).toBe(2);
    expect(coldPayments?.cacheHitPct).toBe(10);
    expect(coldHeadrace?.cacheHitPct).toBe(20);
    expect(JSON.stringify(report)).not.toContain("/Users/zelda_dev");
    expect(JSON.stringify(report)).not.toContain("zelda_dev");

    // Verify 12-hotspot cap
    const manyReposTelemetry = makeEmptyTelemetry({
      usageByRepo: Array.from({ length: 15 }, (_, idx) => ({
        repo: `repo-${idx}`,
        inputTokens: 80_000,
        outputTokens: 5_000,
        cacheReadTokens: 10_000,
        cacheCreationTokens: 0,
        totalTokens: 95_000,
        estimatedCostUsd: 1.0,
        turns: idx + 1,
        sessions: 1,
        activeSessions: 0,
        stalledSessions: 1,
        providers: ["anthropic", "openai"],
        topModels: ["claude-opus-4-6"],
        byProvider: [],
      })),
    });
    const capped = computeEfficiencyReport({
      hours: 24,
      telemetry: manyReposTelemetry,
      nowMs: NOW,
    });
    expect(capped.hotspots).toHaveLength(12);
  });

  it("scrubs 7-bit & 8-bit C1 ANSI sequences, secrets, paths, emails, UUIDs, opaque IDs, and bare host OS username in projectSafeEfficiencyReport and formatEfficiencyReport", () => {
    const fakeUser = "zelda_operator";
    const fakeHome = `/Users/${fakeUser}`;
    const hostUser = (() => {
      try {
        return os.userInfo().username;
      } catch {
        return "";
      }
    })();

    // Dynamically constructed synthetic tokens (never raw literals that trip push protection)
    const synGlpat = ["glpat", "SyntheticTok12345678"].join("-");
    const synGhp = ["ghp", "SyntheticTok123456789012"].join("_");
    const synSkAnt = ["sk", "ant", "SyntheticKey1234567890"].join("-");
    const synHr = ["hrgw", "SyntheticGatewayToken99"].join("_");
    const synAiza = ["AIza", "SySyntheticGoogleKey1234567890"].join("");
    const synAws = ["AKIA", "SYNTHETIC1234567"].join("");
    const synJwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiIxMjM0NTYifQ",
      "SflKxwRJSMeKKF2QT4fwpMe",
    ].join(".");
    const synHex = "deadbeef".repeat(5);

    const poisoned: EfficiencyReport = {
      schemaVersion: 1,
      capturedAt: iso(NOW),
      hours: 24,
      totals: {
        turns: 2,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 4000,
        cacheCreationTokens: 0,
        totalPromptInputTokens: 5000,
        cacheHitRatio: 0.8,
        cacheHitPct: 80,
        grossCacheSavingsUsd: 0.5,
        cacheCreationOverheadUsd: 0.1,
        netCacheSavingsUsd: 0.4,
        uncachedInputCostUsd: 0.2,
        estimatedUncachedWasteUsd: 0,
        ledgerRoutedTokens: 0,
        ledgerAvoidedPaygUsd: 0,
      },
      byTool: [
        {
          key: "\u001b[31mclaude\u001b[0m",
          provider: "anthropic",
          turns: 2,
          inputTokens: 1000,
          outputTokens: 500,
          cacheReadTokens: 4000,
          cacheCreationTokens: 0,
          totalPromptInputTokens: 5000,
          cacheHitRatio: 0.8,
          cacheHitPct: 80,
          grossCacheSavingsUsd: 0.5,
          cacheCreationOverheadUsd: 0.1,
          netCacheSavingsUsd: 0.4,
          uncachedInputCostUsd: 0.2,
          estimatedUncachedWasteUsd: 0,
        },
      ],
      byModel: [
        {
          key: `${synSkAnt}-model`,
          provider: "anthropic",
          turns: 2,
          inputTokens: 1000,
          outputTokens: 500,
          cacheReadTokens: 4000,
          cacheCreationTokens: 0,
          totalPromptInputTokens: 5000,
          cacheHitRatio: 0.8,
          cacheHitPct: 80,
          grossCacheSavingsUsd: 0.5,
          cacheCreationOverheadUsd: 0.1,
          netCacheSavingsUsd: 0.4,
          uncachedInputCostUsd: 0.2,
          estimatedUncachedWasteUsd: 0,
        },
      ],
      stickyRouting: {
        trackedSessions: 1,
        evaluatedRequests: 2,
        stickyHits: 1,
        stickySwitches: 0,
        newSessions: 1,
        hitRate: 1,
        hitRatePct: 100,
        source: "gateway_live",
      },
      hotspots: [
        {
          label: `${fakeHome}/secret-repo`,
          kind: "multi_provider_repo",
          switches: 1,
          turns: 2,
          cacheHitPct: 80,
          providers: ["anthropic", "openai"],
          detail: [
            "\u001b]0;title\u0007\u009b31m\u009d0;osc8\u009c\u0090dcs\u009c",
            `user ${fakeUser} ${hostUser.length >= 3 ? hostUser : ""}`,
            "alice@example.com acct_999999 org_888888 123e4567-e89b-12d3-a456-426614174000",
            `file://${fakeHome}/proj ${os.tmpdir()}/leak C:\\Users\\Bob\\repo`,
            `Bearer topsecret999 ${synGlpat} ${synGhp} ${synSkAnt} ${synHr} ${synAiza} ${synAws} ${synJwt} ${synHex}`,
          ].join(" "),
        },
      ],
      advisories: [
        {
          code: "\u009b33mwarn_code\u001b[0m",
          severity: "warn",
          message: `Token ${synHr} leaked by ${fakeUser} in ${fakeHome}/vault`,
        },
      ],
    };

    const safe = projectSafeEfficiencyReport(poisoned, fakeHome);
    const formatted = formatEfficiencyReport(poisoned, fakeHome);
    const combined = `${JSON.stringify(safe)}\n${formatted}`;

    expect(safe.byTool[0]?.key).toBe("claude");
    expect(safe.byModel[0]?.key).toBe("unknown-model");
    expect(safe.hotspots[0]?.label).toBe("secret-repo");
    expect(combined).not.toContain("\u001b");
    expect(combined).not.toContain("\u009b");
    expect(combined).not.toContain("\u009d");
    expect(combined).not.toContain("\u0090");
    expect(combined).not.toContain("\u009c");
    expect(combined).not.toContain(fakeHome);
    expect(combined).not.toContain(fakeUser);
    if (
      hostUser.length >= 3 &&
      !["root", "user", "admin", "local", "home"].includes(hostUser.toLowerCase())
    ) {
      expect(combined).not.toContain(hostUser);
    }
    expect(combined).not.toContain("alice@example.com");
    expect(combined).not.toContain("acct_999999");
    expect(combined).not.toContain("org_888888");
    expect(combined).not.toContain("123e4567-e89b-12d3-a456-426614174000");
    expect(combined).not.toContain("topsecret999");
    expect(combined).not.toContain(synGlpat);
    expect(combined).not.toContain(synGhp);
    expect(combined).not.toContain(synSkAnt);
    expect(combined).not.toContain(synHr);
    expect(combined).not.toContain(synAiza);
    expect(combined).not.toContain(synAws);
    expect(combined).not.toContain(synJwt);
    expect(combined).not.toContain(synHex);
    expect(combined).not.toContain("C:\\Users\\Bob");
    expect(combined).not.toContain("file://");
    expect(formatted).toContain("Headrace Prompt-Cache & Token Efficiency (last 24h)");
    expect(formatted).toContain("Cache Hit Rate:");
    expect(formatted).toContain("Net Cache Savings:");
    expect(formatted).toContain("Sticky Routing:");
  });

  it("scrubs full temp/home subpaths (zero subpath leakage) and case-insensitive provider tokens", () => {
    const customHome = "/srv/custom-alice/";
    const osTmpSubpath = path.join(os.tmpdir(), "client-secret", "token.json");
    const macVarFolders = "/var/folders/ab/cd/T/secret/token.json";
    const privVarFolders = "/private/var/folders/ab/cd/T/client-secret/token.json";
    const posixTmp = "/tmp/client-secret/token.json";
    const aliceHome = "/Users/alice/private/creds.json";
    const aliceUpperHome = "/USERS/ALICE/private/creds.json";
    const winHome = "C:\\Users\\alice\\secret\\creds.json";
    const customSubpath = "/srv/custom-alice/private/creds.json";

    const pathCases: Array<{ input: string; homeDir: string; forbidden: string[] }> = [
      {
        input: `Failed reading ${macVarFolders}`,
        homeDir: "/Users/alice",
        forbidden: ["/var/folders", "secret", "token.json"],
      },
      {
        input: `Failed reading ${privVarFolders}`,
        homeDir: "/Users/alice",
        forbidden: ["/private", "/var/folders", "client-secret", "token.json"],
      },
      {
        input: `Failed reading ${osTmpSubpath}`,
        homeDir: "/Users/alice",
        forbidden: ["client-secret", "token.json"],
      },
      {
        input: `Failed reading ${posixTmp}`,
        homeDir: "/Users/alice",
        forbidden: ["/tmp", "client-secret", "token.json"],
      },
      {
        input: `Failed reading ${aliceHome}`,
        homeDir: "/Users/alice",
        forbidden: ["/Users", "alice", "private", "creds.json"],
      },
      {
        input: `Failed reading ${aliceHome}`,
        homeDir: "/Users/other_user",
        forbidden: ["/Users", "alice", "private", "creds.json"],
      },
      {
        input: `Failed reading ${aliceUpperHome}`,
        homeDir: "/Users/alice",
        forbidden: ["USERS", "ALICE", "private", "creds.json"],
      },
      {
        input: `Failed reading ${winHome}`,
        homeDir: "/Users/alice",
        forbidden: ["C:\\Users", "alice", "secret", "creds.json"],
      },
      {
        input: `Failed reading ${customSubpath}`,
        homeDir: customHome,
        forbidden: ["/srv/custom-alice", "private", "creds.json"],
      },
    ];

    for (const tc of pathCases) {
      const scrubbed = scrubEfficiencyText(tc.input, tc.homeDir);
      expect(scrubbed).toBe("Failed reading <redacted-path>");
      for (const bad of tc.forbidden) {
        expect(scrubbed, `expected '${bad}' to be fully scrubbed from '${tc.input}'`).not.toContain(
          bad,
        );
      }
    }

    // Aligned case-insensitive token patterns matching authHealth.ts
    const syntheticTokens = [
      ["SK", "ANT", "SyntheticUpper123456"].join("-"),
      ["sk", "live", "SyntheticStripe99"].join("_"),
      ["rk", "test", "SyntheticRestr99"].join("_"),
      ["pk", "live", "SyntheticPubKey99"].join("_"),
      ["xoxb", "1234567890", "SyntheticSlack"].join("-"),
      ["xai", "SyntheticXaiKey123456"].join("-"),
      ["gsk", "SyntheticGroqKey123456"].join("_"),
      ["hf", "SyntheticHfToken123456"].join("_"),
      ["ya29", "a0AfH6SMBSyntheticGoogle"].join("."),
    ];
    const scrubbedTokens = scrubEfficiencyText(syntheticTokens.join(" "), "/Users/alice");
    for (const tok of syntheticTokens) {
      expect(scrubbedTokens).not.toContain(tok);
    }
    expect(scrubbedTokens).toContain("[REDACTED]");
  });

  it("screens advisories[].code against host OS username, hr_*, sk-*, glpat-*, acct_*, org_*, UUID, and 32-hex", () => {
    const fakeUser = "zelda_operator";
    const fakeHome = `/Users/${fakeUser}`;
    const hostUser = (() => {
      try {
        return os.userInfo().username;
      } catch {
        return "";
      }
    })();

    const synHr = ["hr", "secret123456"].join("_");
    const synSk = ["sk", "live", "12345678"].join("-");
    const synGlpat = ["glpat", "syn123456"].join("-");
    const synUuid = "123e4567-e89b-12d3-a456-426614174000";
    const synHex32 = "deadbeef".repeat(4);

    const baseReport = computeEfficiencyReport({ hours: 24, nowMs: NOW, homeDir: fakeHome });

    const poisonedBatch1: EfficiencyReport = {
      ...baseReport,
      advisories: [
        { code: fakeUser, severity: "warn", message: "Alert 1" },
        { code: `warn_${fakeUser}`, severity: "warn", message: "Alert 2" },
        { code: synHr, severity: "warn", message: "Alert 3" },
        { code: synSk, severity: "warn", message: "Alert 4" },
        { code: synGlpat, severity: "warn", message: "Alert 5" },
        { code: "acct_999999", severity: "warn", message: "Alert 6" },
        { code: synUuid, severity: "warn", message: "Alert 7" },
        { code: synHex32, severity: "warn", message: "Alert 8" },
      ],
    };

    const safe1 = projectSafeEfficiencyReport(poisonedBatch1, fakeHome);
    expect(safe1.advisories).toHaveLength(8);
    expect(safe1.advisories.every((a) => a.code === "advisory")).toBe(true);
    const json1 = JSON.stringify(safe1);
    for (const leaked of [fakeUser, synHr, synSk, synGlpat, "acct_999999", synUuid, synHex32]) {
      expect(json1).not.toContain(leaked);
    }

    const poisonedBatch2: EfficiencyReport = {
      ...baseReport,
      advisories: [
        { code: "org_888888", severity: "warn", message: "Alert org" },
        { code: "cache_savings_healthy", severity: "info", message: "Healthy cache" },
        ...(hostUser.length >= 3 &&
        !["root", "user", "admin", "local", "home"].includes(hostUser.toLowerCase())
          ? [{ code: hostUser, severity: "warn" as const, message: "Host user alert" }]
          : []),
      ],
    };
    const safe2 = projectSafeEfficiencyReport(poisonedBatch2, fakeHome);
    expect(safe2.advisories[0]?.code).toBe("advisory");
    expect(safe2.advisories[1]?.code).toBe("cache_savings_healthy");
    if (safe2.advisories[2]) {
      expect(safe2.advisories[2].code).toBe("advisory");
      expect(JSON.stringify(safe2)).not.toContain(hostUser);
    }
    expect(JSON.stringify(safe2)).not.toContain("org_888888");
  });

  it("emits no_cache_telemetry on empty telemetry, falls back to providers[].usage, and sanitizes poisoned stickySnapshot.switchHotspots[].key", () => {
    // 1. Empty telemetry -> no_cache_telemetry advisory
    const emptyReport = computeEfficiencyReport({ hours: 24, nowMs: NOW });
    expect(emptyReport.totals.turns).toBe(0);
    expect(emptyReport.totals.totalPromptInputTokens).toBe(0);
    expect(emptyReport.totals.cacheHitRatio).toBeNull();
    expect(emptyReport.totals.cacheHitPct).toBeNull();
    expect(emptyReport.stickyRouting.source).toBe("none");
    expect(emptyReport.stickyRouting.hitRate).toBeNull();
    expect(emptyReport.byTool).toEqual([]);
    expect(emptyReport.byModel).toEqual([]);
    expect(emptyReport.hotspots).toEqual([]);
    expect(emptyReport.advisories).toEqual([
      {
        code: "no_cache_telemetry",
        severity: "info",
        message: "No prompt-cache or sticky-routing telemetry recorded in the last 24h.",
      },
    ]);

    // 2. providers[].usage & providers[].usageByRepo fallback when top-level arrays are empty
    const providerFallbackTelemetry = makeEmptyTelemetry({
      usageByModel: [],
      usageByRepo: [],
      providers: [
        {
          provider: "anthropic",
          adapterKind: "claude_cli",
          accountId: "claude-max-1",
          label: "Claude Max #1",
          installed: true,
          authenticated: true,
          models: ["claude-opus-4-6"],
          windows: [],
          activeSessions: [],
          usage: [
            {
              provider: "anthropic",
              accountLabel: "Claude Max #1",
              model: "claude-opus-4-6",
              inputTokens: 100_000,
              outputTokens: 10_000,
              cacheReadTokens: 400_000,
              cacheCreationTokens: 0,
              estimatedCostUsd: 2.5,
              turns: 5,
            },
          ],
          usageByRepo: [
            {
              repo: "fallback-repo",
              inputTokens: 80_000,
              outputTokens: 5_000,
              cacheReadTokens: 10_000,
              cacheCreationTokens: 0,
              totalTokens: 95_000,
              estimatedCostUsd: 1.2,
              turns: 5,
              sessions: 1,
              activeSessions: 1,
              stalledSessions: 0,
              providers: ["anthropic"],
              topModels: ["claude-opus-4-6"],
              byProvider: [],
            },
          ],
          advisories: [],
        },
      ],
    });
    const fallbackReport = computeEfficiencyReport({
      hours: 24,
      telemetry: providerFallbackTelemetry,
      nowMs: NOW,
    });
    expect(fallbackReport.totals.turns).toBe(5);
    expect(fallbackReport.totals.cacheHitPct).toBe(80);
    expect(fallbackReport.byTool.map((t) => t.key)).toEqual(["claude"]);
    expect(fallbackReport.byModel.map((m) => m.key)).toEqual(["claude-opus-4-6"]);
    expect(
      fallbackReport.hotspots.some(
        (h) => h.kind === "cold_cache_repo" && h.label === "fallback-repo",
      ),
    ).toBe(true);

    // 3. Poisoned stickySnapshot.switchHotspots[].key sanitization
    const fakeUser = "zelda_operator";
    const fakeHome = `/Users/${fakeUser}`;
    const synSkAnt = ["sk", "ant", "SyntheticStickyKey999"].join("-");
    const synUuid = "123e4567-e89b-12d3-a456-426614174000";
    const synHex32 = "cafebabe".repeat(4);

    const poisonedStickyReport = computeEfficiencyReport({
      hours: 24,
      homeDir: fakeHome,
      nowMs: NOW,
      stickySnapshot: {
        trackedSessions: 5,
        evaluatedRequests: 12,
        stickyHits: 6,
        stickySwitches: 6,
        newSessions: 0,
        hitRate: 0.5,
        switchHotspots: [
          {
            key: `anthropic:${fakeHome}/secret-model`,
            switches: 3,
            hits: 2,
            lastReason: "failover_or_floor",
          },
          {
            key: `openai:${synSkAnt}`,
            switches: 2,
            hits: 1,
            lastReason: "reassigned",
          },
          {
            key: `google:${synUuid}`,
            switches: 2,
            hits: 1,
            lastReason: "account_removed",
          },
          {
            key: `anthropic:${synHex32}`,
            switches: 1,
            hits: 1,
            lastReason: "reassigned",
          },
          {
            key: `anthropic:${fakeUser}`,
            switches: 1,
            hits: 1,
            lastReason: "reassigned",
          },
          {
            key: "\u001b[31mbadprov:claude-opus-4-6\u001b[0m",
            switches: 1,
            hits: 0,
            lastReason: "reassigned",
          },
        ],
      },
    });

    const labels = poisonedStickyReport.hotspots.map((h) => h.label);
    expect(labels).toContain("anthropic:unknown-model");
    expect(labels).toContain("openai:unknown-model");
    expect(labels).toContain("google:unknown-model");
    expect(labels).toContain("other:claude-opus-4-6");
    const serialized = JSON.stringify(poisonedStickyReport);
    expect(serialized).not.toContain(fakeHome);
    expect(serialized).not.toContain(fakeUser);
    expect(serialized).not.toContain(synSkAnt);
    expect(serialized).not.toContain(synUuid);
    expect(serialized).not.toContain(synHex32);
    expect(serialized).not.toContain("\u001b");
    expect(serialized).not.toContain("badprov");
  });
});
