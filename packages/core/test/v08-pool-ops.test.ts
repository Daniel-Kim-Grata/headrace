import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AccountRecord,
  AuthBroker,
  HEADRACE_VIRTUAL_MODELS,
  HeadraceStore,
  QuotaTrajectoryTracker,
  assertSafeAccountId,
  assertSafeApiKeyEnvVarName,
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
const tempHomes: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v08-core-"));
  tempHomes.push(dir);
  return dir;
}

afterEach(() => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
      "__proto__",
      "constructor",
      "prototype",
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

    for (const bad of ["", "0m", "-3h", "30s", "400d", "2h3h", "3dxyz", "invalid", "2 3d"]) {
      expect(() => parseDurationToMs(bad)).toThrow();
    }
  });

  it("rejects sensitive host environment variables in assertSafeApiKeyEnvVarName", () => {
    expect(assertSafeApiKeyEnvVarName("OPENAI_API_KEY")).toBe("OPENAI_API_KEY");
    expect(assertSafeApiKeyEnvVarName("OPENROUTER_API_KEY")).toBe("OPENROUTER_API_KEY");
    for (const bad of [
      "",
      "123_INVALID",
      "sk-live-secret",
      "HEADRACE_VAULT_KEY",
      "HEADRACE_GATEWAY_TOKEN",
      "HEADRACE_ADMIN_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AWS_SECURITY_TOKEN",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN",
      "AWS_BEARER_TOKEN_BEDROCK",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "NPM_TOKEN",
      "DATABASE_URL",
      "STRIPE_SECRET_KEY",
      "SSH_AUTH_SOCK",
    ]) {
      expect(() => assertSafeApiKeyEnvVarName(bad)).toThrow();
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
    expect(() =>
      upsertAccountQuotaWindow(
        acc,
        { kind: "weekly", remainingPercent: 50, windowDurationMs: 0.2 },
        NOW,
      ),
    ).toThrow();
    expect(() =>
      upsertAccountQuotaWindow(
        acc,
        { kind: "weekly", remainingPercent: 50, windowDurationMs: -100 },
        NOW,
      ),
    ).toThrow();
    // Oversized windowDurationMs with omitted resetsIn/resetsAt must throw bounds validation error, not RangeError
    const emptyWinAcc: AccountRecord = {
      ...acc,
      quota: { capturedAt: new Date(NOW).toISOString(), source: "manual", windows: [] },
    };
    expect(() =>
      upsertAccountQuotaWindow(
        emptyWinAcc,
        { kind: "weekly", remainingPercent: 50, windowDurationMs: 1e16 },
        NOW,
      ),
    ).toThrow(/windowDurationMs.*between/);

    // Updating or clearing one window must preserve prevCapturedAt on untouched untimestamped sibling windows
    const T1 = NOW - 3_600_000;
    const T2 = NOW;
    const untimestampedAcc: AccountRecord = {
      ...acc,
      quota: {
        capturedAt: new Date(T1).toISOString(),
        source: "manual",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 1,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(T1 + 5 * 3_600_000).toISOString(),
          },
          {
            kind: "weekly",
            remainingFraction: 1,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: new Date(T1 + 7 * 24 * 3_600_000).toISOString(),
          },
        ],
      },
    };
    const afterUpsertWeekly = upsertAccountQuotaWindow(
      untimestampedAcc,
      { kind: "weekly", remainingPercent: 60, resetsIn: "3d" },
      T2,
    );
    const keptBurstAfterUpsert = afterUpsertWeekly.windows.find((w) => w.kind === "burst_5h");
    const updatedWeekly = afterUpsertWeekly.windows.find((w) => w.kind === "weekly");
    expect(keptBurstAfterUpsert?.capturedAt).toBe(new Date(T1).toISOString());
    expect(updatedWeekly?.capturedAt).toBe(new Date(T2).toISOString());

    const afterRemoveWeekly = removeAccountQuotaWindow(untimestampedAcc, "weekly", T2);
    expect(afterRemoveWeekly.removed).toBe(true);
    expect(afterRemoveWeekly.snapshot.windows[0]?.capturedAt).toBe(new Date(T1).toISOString());

    // Removing an absent window leaves original capturedAt and source unchanged
    const cliRpcAcc: AccountRecord = {
      ...untimestampedAcc,
      quota: {
        capturedAt: new Date(T1).toISOString(),
        source: "cli_rpc",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.7,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(T1 + 5 * 3_600_000).toISOString(),
          },
        ],
      },
    };
    const noopRemove = removeAccountQuotaWindow(cliRpcAcc, "monthly", T2);
    expect(noopRemove.removed).toBe(false);
    expect(noopRemove.snapshot.capturedAt).toBe(new Date(T1).toISOString());
    expect(noopRemove.snapshot.source).toBe("cli_rpc");

    // QuotaTrajectoryTracker.clearWindow clears only the target window, preserving sibling trajectories
    const tracker = new QuotaTrajectoryTracker();
    tracker.recordSnapshot("acc-t", afterUpsertWeekly, T2);
    tracker.clearWindow("acc-t", "weekly");
    const hist = tracker.exportHistory();
    expect(hist["acc-t"]?.weekly).toBeUndefined();
    expect(hist["acc-t"]?.burst_5h?.length).toBe(1);

    const removed = removeAccountQuotaWindow(acc, "weekly", NOW);
    expect(removed.removed).toBe(true);
    expect(removed.snapshot.windows.map((w) => w.kind)).toEqual(["burst_5h"]);
  });

  it("resets tripped account health, unsupportedModels, providerOutages, and failure counters, and cleans disabled/cleared windows in auth-state.json", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const broker = new AuthBroker({ lockDir: store.locksDir });
    const pool = createDemoPool(NOW);
    const seed0 = pool[0];
    if (!seed0) throw new Error("expected demo pool seed");
    const acc: AccountRecord = structuredClone(seed0);
    const peerSameProvider = pool.find((a) => a.provider === acc.provider && a.id !== acc.id);
    if (!peerSameProvider) throw new Error("expected peer account on same provider");
    const peerAcc: AccountRecord = structuredClone(peerSameProvider);

    // Record provider outage across two accounts + unsupported model + repeated errors
    broker.recordError(
      peerAcc,
      {
        accountId: peerAcc.id,
        provider: peerAcc.provider,
        httpStatus: 503,
        message: "service unavailable",
      },
      NOW,
    );
    broker.recordError(
      acc,
      {
        accountId: acc.id,
        provider: acc.provider,
        httpStatus: 503,
        message: "service unavailable",
      },
      NOW + 50,
    );
    expect(broker.getProviderHealthMultipliers(NOW + 60)[acc.provider]).toBeLessThan(1);
    broker.recordError(
      acc,
      {
        accountId: acc.id,
        provider: acc.provider,
        modelId: "gpt-5.3-codex",
        httpStatus: 404,
        message: "model not found",
      },
      NOW + 100,
    );
    broker.recordError(
      acc,
      { accountId: acc.id, provider: acc.provider, httpStatus: 401, message: "token expired" },
      NOW + 200,
    );
    expect(acc.health).toBe("auth_expired");
    expect(acc.unsupportedModels).toContain("gpt-5.3-codex");
    expect(broker.getDiagnostics([acc], NOW + 300)[0]?.consecutiveFailures).toBeGreaterThan(0);

    broker.resetAccountHealth(acc, NOW + 1_000, false);
    expect(acc.health).toBe("healthy");
    expect(acc.cooldownUntil).toBeUndefined();
    expect(acc.lastHealthMessage).toBeUndefined();
    expect(acc.unsupportedModels).toBeUndefined();
    expect(broker.getDiagnostics([acc], NOW + 1_000)[0]?.consecutiveFailures).toBe(0);
    // Removing acc's outage leaves only peerAcc (<2 distinct accounts -> no provider-wide dampening)
    expect(broker.getProviderHealthMultipliers(NOW + 1_000)[acc.provider] ?? 1).toBe(1);

    // Disabled state preserves clean operator reason and ignores stale throttle fields on reload
    broker.recordError(
      acc,
      { accountId: acc.id, provider: acc.provider, httpStatus: 429, message: "rate limited" },
      NOW + 2_000,
    );
    const traj = new QuotaTrajectoryTracker();
    traj.recordSnapshot(acc.id, acc.quota, NOW + 2_000);
    await broker.saveToStore(store, [acc], traj, NOW + 2_000);

    broker.markAccountDisabled(acc, NOW + 3_000);
    expect(acc.health).toBe("disabled");
    expect(acc.cooldownUntil).toBeUndefined();
    expect(acc.lastHealthMessage).toBe("Disabled by operator");
    await broker.saveToStore(store, [acc], traj, NOW + 3_000);

    const freshAcc = structuredClone(seed0);
    freshAcc.health = "disabled";
    freshAcc.cooldownUntil = undefined;
    freshAcc.lastHealthMessage = "Disabled by operator";
    const reloadedBroker = new AuthBroker({ lockDir: store.locksDir });
    const reloadedTraj = new QuotaTrajectoryTracker();
    reloadedBroker.loadFromStore(store, [freshAcc], reloadedTraj, NOW + 4_000);
    expect(freshAcc.health).toBe("disabled");
    expect(freshAcc.cooldownUntil).toBeUndefined();
    expect(freshAcc.lastHealthMessage).toBe("Disabled by operator");

    // clearQuotaWindowInStore permanently strips weekly window + trajectory, returns boolean,
    // and preserves prevCapturedAt on untimestamped sibling windows inside auth-state.json
    const untimestampedT1 = new Date(NOW + 2_500).toISOString();
    const rawBeforeClear = store.loadAuthState();
    if (!rawBeforeClear?.accounts[acc.id]) throw new Error("expected persisted auth-state account");
    rawBeforeClear.accounts[acc.id] = {
      ...rawBeforeClear.accounts[acc.id],
      quota: {
        capturedAt: untimestampedT1,
        source: "cli_rpc",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.55,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
          },
          {
            kind: "weekly",
            remainingFraction: 0.9,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: new Date(NOW + 2 * 24 * 3_600_000).toISOString(),
          },
        ],
      },
    };
    store.saveAuthState(rawBeforeClear);

    const clearedFirst = await reloadedBroker.clearQuotaWindowInStore(
      store,
      acc.id,
      "weekly",
      NOW + 5_000,
    );
    expect(clearedFirst).toBe(true);
    const clearedSecond = await reloadedBroker.clearQuotaWindowInStore(
      store,
      acc.id,
      "weekly",
      NOW + 5_100,
    );
    expect(clearedSecond).toBe(false);
    const afterClear = store.loadAuthState();
    const savedWins = afterClear?.accounts[acc.id]?.quota?.windows ?? [];
    expect(savedWins.some((w) => w.kind === "weekly")).toBe(false);
    const keptBurst = savedWins.find((w) => w.kind === "burst_5h");
    expect(keptBurst).toBeDefined();
    expect(keptBurst?.capturedAt).toBe(untimestampedT1);
    expect(afterClear?.trajectories?.[acc.id]?.weekly).toBeUndefined();

    // Trajectory-only clearQuotaWindowInStore removes residual trajectory without forward-dating untouched quota.capturedAt
    const rawTrajOnly = store.loadAuthState();
    if (!rawTrajOnly?.accounts[acc.id]) throw new Error("expected persisted auth-state account");
    const untouchedCapturedAt = rawTrajOnly.accounts[acc.id]?.quota?.capturedAt;
    if (!untouchedCapturedAt) throw new Error("expected untouched capturedAt");
    rawTrajOnly.trajectories = {
      ...(rawTrajOnly.trajectories ?? {}),
      [acc.id]: {
        ...(rawTrajOnly.trajectories?.[acc.id] ?? {}),
        monthly: [{ timestampMs: NOW + 1_000, remainingFraction: 0.8 }],
      },
    };
    store.saveAuthState(rawTrajOnly);

    const clearedTrajOnly = await reloadedBroker.clearQuotaWindowInStore(
      store,
      acc.id,
      "monthly",
      NOW + 5_500,
    );
    expect(clearedTrajOnly).toBe(true);
    const afterTrajOnly = store.loadAuthState();
    expect(afterTrajOnly?.trajectories?.[acc.id]?.monthly).toBeUndefined();
    expect(afterTrajOnly?.accounts[acc.id]?.quota?.capturedAt).toBe(untouchedCapturedAt);

    // resetAccountHealth preserves disabled when requested
    reloadedBroker.resetAccountHealth(freshAcc, NOW + 6_000, true);
    expect(freshAcc.health).toBe("disabled");
    reloadedBroker.resetAccountHealth(freshAcc, NOW + 7_000, false);
    expect(freshAcc.health).toBe("healthy");
  });

  it("builds safe secret-free client integration snippets for all targets", () => {
    const openSnippets = buildClientConnectSnippets({
      gatewayUrl: "http://127.0.0.1:7842/",
      target: "all",
      requireAuth: false,
    });
    expect(openSnippets).toHaveLength(8);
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
    expect(mcp[0]?.title).toContain("26 Tools");
    expect(mcp[0]?.notes).toContain("26 Headrace MCP tools");
    const parsedMcp = JSON.parse(mcpSnippet) as {
      mcpServers: { headrace: { url: string; headers?: { Authorization: string } } };
    };
    expect(parsedMcp.mcpServers.headrace.url).toBe("http://127.0.0.1:7842/mcp");
    expect(parsedMcp.mcpServers.headrace.headers?.Authorization).toContain(
      "HEADRACE_GATEWAY_TOKEN",
    );

    const mcpStdio = buildClientConnectSnippets({
      gatewayUrl: "http://127.0.0.1:7842",
      target: "mcp-stdio",
      requireAuth: true,
    });
    expect(mcpStdio).toHaveLength(1);
    expect(mcpStdio[0]?.target).toBe("mcp-stdio");
    expect(mcpStdio[0]?.requireAuth).toBe(false);
    expect(mcpStdio[0]?.notes).toContain("--allow-live-swarms");
    expect(mcpStdio[0]?.snippet).toContain('"command": "headrace"');
    expect(mcpStdio[0]?.snippet).toContain('"args": [\n        "mcp"\n      ]');
    expect(JSON.stringify(mcpStdio)).not.toMatch(/bearer/i);
    expect(JSON.stringify(mcpStdio)).not.toContain("HEADRACE_GATEWAY_TOKEN");
    const parsedStdio = JSON.parse(mcpStdio[0]?.snippet ?? "{}") as {
      mcpServers: { headrace: { command: string; args: string[]; headers?: unknown } };
    };
    expect(parsedStdio.mcpServers.headrace).toEqual({
      command: "headrace",
      args: ["mcp"],
    });

    // Auto-detects $HEADRACE_HOME/vault/gateway-auth.token when present (without reading its value!)
    const authHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-connect-auth-"));
    try {
      const tokenPath = path.join(authHome, "vault", "gateway-auth.token");
      fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
      const rawSecret = "secret_token_must_never_appear_in_connect_snippet_123456";
      fs.writeFileSync(tokenPath, `${rawSecret}\n`, { mode: 0o600 });

      const autoMcp = buildClientConnectSnippets({
        gatewayUrl: "http://127.0.0.1:7842",
        target: "mcp",
        headraceHome: authHome,
      });
      expect(autoMcp).toHaveLength(1);
      expect(autoMcp[0]?.requireAuth).toBe(true);
      const autoParsed = JSON.parse(autoMcp[0]?.snippet ?? "{}") as {
        mcpServers: { headrace: { url: string; headers?: { Authorization: string } } };
      };
      expect(autoParsed.mcpServers.headrace.headers?.Authorization).toBe(
        "Bearer ${HEADRACE_GATEWAY_TOKEN}",
      );
      expect(autoMcp[0]?.notes).toContain(tokenPath);
      expect(JSON.stringify(autoMcp)).not.toContain(rawSecret);

      // mcp-stdio never requires auth or embeds tokens even when gateway-auth.token exists
      const autoStdio = buildClientConnectSnippets({
        gatewayUrl: "http://127.0.0.1:7842",
        target: "mcp-stdio",
        headraceHome: authHome,
      });
      expect(autoStdio[0]?.requireAuth).toBe(false);
      expect(JSON.stringify(autoStdio)).not.toContain(rawSecret);
      expect(JSON.stringify(autoStdio)).not.toMatch(/bearer/i);

      // Explicit requireAuth: false overrides auto-detection cleanly
      const explicitOpen = buildClientConnectSnippets({
        gatewayUrl: "http://127.0.0.1:7842",
        target: "mcp",
        headraceHome: authHome,
        requireAuth: false,
      });
      expect(explicitOpen[0]?.requireAuth).toBe(false);
      expect(JSON.parse(explicitOpen[0]?.snippet ?? "{}").mcpServers.headrace.headers).toBe(
        undefined,
      );
    } finally {
      fs.rmSync(authHome, { recursive: true, force: true });
    }
  });
});
