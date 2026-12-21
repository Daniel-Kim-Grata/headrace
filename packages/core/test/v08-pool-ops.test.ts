import { describe, expect, it } from "vitest";
import {
  type AccountRecord,
  AuthBroker,
  HEADRACE_VIRTUAL_MODELS,
  assertSafeAccountId,
  buildClientConnectSnippets,
  computeAccountSpilloverUrgency,
  createDemoPool,
  parseDurationToMs,
  parseVirtualModelAlias,
  removeAccountQuotaWindow,
  routeTask,
  upsertAccountQuotaWindow,
} from "../src/index.js";

const NOW = Date.parse("2026-12-21T18:00:00.000Z");

describe("v0.8.0 core pool lifecycle ops, virtual model aliases, and client snippets", () => {
  it("validates safe account IDs and rejects traversal or invalid characters", () => {
    expect(assertSafeAccountId("codex-pro_2.work")).toBe("codex-pro_2.work");
    for (const bad of [
      "",
      "   ",
      ".",
      "..",
      "../etc",
      "a/b",
      "-leading",
      "has space",
      "a".repeat(81),
    ]) {
      expect(() => assertSafeAccountId(bad)).toThrow();
    }
  });

  it("parses virtual routing model aliases and fails closed on unknown headrace/* strings", () => {
    expect(HEADRACE_VIRTUAL_MODELS).toEqual([
      "auto",
      "headrace/balanced",
      "headrace/drain_first",
      "headrace/quality_first",
      "headrace/conserve_cost",
    ]);
    expect(parseVirtualModelAlias(undefined)).toEqual({ isVirtual: true });
    expect(parseVirtualModelAlias("auto")).toEqual({ isVirtual: true });
    expect(parseVirtualModelAlias("headrace/auto")).toEqual({ isVirtual: true });
    expect(parseVirtualModelAlias("headrace/drain_first")).toEqual({
      isVirtual: true,
      preset: "drain_first",
    });
    expect(parseVirtualModelAlias("headrace/adversarial_code_review")).toEqual({
      isVirtual: true,
      taskClass: "adversarial_code_review",
    });
    expect(parseVirtualModelAlias("headrace/quality_first/browser_e2e_qa")).toEqual({
      isVirtual: true,
      preset: "quality_first",
      taskClass: "browser_e2e_qa",
    });
    expect(parseVirtualModelAlias("gpt-5.3-codex")).toEqual({
      isVirtual: false,
      concreteModel: "gpt-5.3-codex",
    });
    expect(parseVirtualModelAlias("openrouter/deepseek-r1")).toEqual({
      isVirtual: false,
      concreteModel: "openrouter/deepseek-r1",
    });

    expect(() => parseVirtualModelAlias("headrace/nonexistent")).toThrow(
      /Unknown Headrace virtual/,
    );
    expect(() => parseVirtualModelAlias("headrace/drain_first/bogus")).toThrow(
      /Invalid Headrace virtual/,
    );
    expect(() =>
      parseVirtualModelAlias("headrace/balanced/backend_implementation/extra"),
    ).toThrow();
  });

  it("parses compact durations and rejects duplicate, zero, negative, or out-of-range values", () => {
    expect(parseDurationToMs("30m")).toBe(30 * 60_000);
    expect(parseDurationToMs("4h30m")).toBe(4.5 * 3_600_000);
    expect(parseDurationToMs("2d 18h")).toBe((2 * 24 + 18) * 3_600_000);
    expect(parseDurationToMs("1w")).toBe(7 * 24 * 3_600_000);

    for (const bad of ["", "0m", "-3h", "30s", "400d", "2h3h", "3dxyz", "invalid"]) {
      expect(() => parseDurationToMs(bad)).toThrow();
    }
  });

  it("upserts and removes quota windows and immediately updates spillover routing decisions", () => {
    const pool = createDemoPool(NOW);
    const seed0 = pool[0];
    if (!seed0) throw new Error("expected demo pool seed");
    const acc: AccountRecord = {
      ...seed0,
      id: "fresh-sub",
      label: "Fresh Sub",
      models: ["gpt-5.3-codex"],
      quota: { capturedAt: new Date(NOW).toISOString(), source: "manual", windows: [] },
    };

    const nextQuota = upsertAccountQuotaWindow(
      acc,
      { kind: "weekly", remainingPercent: 100, resetsIn: "1d12h" },
      NOW,
    );
    acc.quota = nextQuota;
    expect(acc.quota.windows).toHaveLength(1);
    expect(acc.quota.windows[0]?.remainingFraction).toBe(1);
    expect(acc.quota.windows[0]?.resetsAt).toBe(new Date(NOW + 36 * 3_600_000).toISOString());

    const urgency = computeAccountSpilloverUrgency(acc, NOW);
    expect(urgency.score).toBeGreaterThan(0.8);

    // Updating burst_5h preserves weekly window and drives drain_first selection
    acc.quota = upsertAccountQuotaWindow(
      acc,
      { kind: "burst_5h", remainingFraction: 0.95, resetsIn: "4h" },
      NOW,
    );
    expect(acc.quota.windows).toHaveLength(2);

    const freshCompetitor = {
      ...acc,
      id: "slow-sub",
      label: "Slow Sub",
      quota: upsertAccountQuotaWindow(
        {
          ...acc,
          quota: { capturedAt: new Date(NOW).toISOString(), source: "manual", windows: [] },
        },
        { kind: "weekly", remainingPercent: 40, resetsIn: "6d" },
        NOW,
      ),
    };
    const decision = routeTask(
      [freshCompetitor, acc],
      {
        promptSummary: "Implement API endpoint",
        taskClass: "backend_implementation",
        preset: "drain_first",
      },
      { nowMs: NOW },
    );
    expect(decision.selected?.accountId).toBe("fresh-sub");

    // Validation errors fail closed
    expect(() =>
      upsertAccountQuotaWindow(acc, { kind: "weekly", remainingPercent: 101 }, NOW),
    ).toThrow();
    expect(() =>
      upsertAccountQuotaWindow(
        acc,
        { kind: "weekly", remainingPercent: 50, remainingFraction: 0.5 },
        NOW,
      ),
    ).toThrow();
    expect(() =>
      upsertAccountQuotaWindow(
        acc,
        { kind: "weekly", remainingPercent: 50, resetsAt: new Date(NOW - 60_000).toISOString() },
        NOW,
      ),
    ).toThrow();

    const removed = removeAccountQuotaWindow(acc, "weekly", NOW);
    expect(removed.removed).toBe(true);
    expect(removed.snapshot.windows.map((w) => w.kind)).toEqual(["burst_5h"]);
  });

  it("resets tripped account health while optionally preserving disabled state", () => {
    const broker = new AuthBroker();
    const pool = createDemoPool(NOW);
    const seed0 = pool[0];
    if (!seed0) throw new Error("expected demo pool seed");
    const acc = { ...seed0 };

    broker.recordError(
      acc,
      { accountId: acc.id, provider: acc.provider, httpStatus: 401, message: "token expired" },
      NOW,
    );
    expect(acc.health).toBe("auth_expired");

    broker.resetAccountHealth(acc, NOW + 1_000, false);
    expect(acc.health).toBe("healthy");
    expect(acc.cooldownUntil).toBeUndefined();
    expect(acc.lastHealthMessage).toBeUndefined();

    acc.health = "disabled";
    broker.resetAccountHealth(acc, NOW + 2_000, true);
    expect(acc.health).toBe("disabled");
    broker.resetAccountHealth(acc, NOW + 3_000, false);
    expect(acc.health).toBe("healthy");
  });

  it("builds safe secret-free client integration snippets for all targets", () => {
    const openSnippets = buildClientConnectSnippets({
      gatewayUrl: "http://127.0.0.1:7842/",
      target: "all",
      requireAuth: false,
    });
    expect(openSnippets).toHaveLength(7);
    const envOpen = openSnippets.find((s) => s.target === "env");
    expect(envOpen?.snippet).toContain("OPENAI_BASE_URL='http://127.0.0.1:7842/v1'");
    expect(envOpen?.snippet).toContain('OPENAI_API_KEY="headrace-local"');

    const authSnippets = buildClientConnectSnippets({
      gatewayUrl: "http://127.0.0.1:7842",
      target: "all",
      requireAuth: true,
    });
    const envAuth = authSnippets.find((s) => s.target === "env");
    // $HOME must NOT be inside single quotes so shells expand it
    expect(envAuth?.snippet).toContain('$(cat "$HOME/.headrace/vault/gateway.token")');

    const explicitPathAuth = buildClientConnectSnippets({
      gatewayUrl: "http://127.0.0.1:7842",
      target: "claude-code",
      requireAuth: true,
      tokenFilePath: "/tmp/my headrace's/vault/gateway.token",
    });
    expect(explicitPathAuth).toHaveLength(1);
    expect(explicitPathAuth[0]?.snippet).toContain("my headrace'\\''s/vault/gateway.token");

    const mcp = buildClientConnectSnippets({
      gatewayUrl: "http://127.0.0.1:7842",
      target: "mcp",
      requireAuth: true,
    });
    const mcpSnippet = mcp[0]?.snippet;
    if (!mcpSnippet) throw new Error("expected mcp snippet");
    const parsedMcp = JSON.parse(mcpSnippet) as {
      mcpServers: { headrace: { url: string; headers?: { Authorization: string } } };
    };
    expect(parsedMcp.mcpServers.headrace.url).toBe("http://127.0.0.1:7842/mcp");
    expect(parsedMcp.mcpServers.headrace.headers?.Authorization).toContain(
      "HEADRACE_GATEWAY_TOKEN",
    );
  });
});
