import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  type AutoSyncStatus,
  HeadraceStore,
  HiveMemoryStore,
  type LocalTelemetrySnapshot,
  QuotaTrajectoryTracker,
  type UsageReportPayload,
  createDemoPool,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleMcpJsonRpcRequest, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const tempDirs: string[] = [];

function makeTempHome(prefix = "headrace-v10-gw-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockTelemetrySnapshot(
  nowMs = NOW,
  override?: Partial<LocalTelemetrySnapshot>,
): LocalTelemetrySnapshot {
  const capturedAt = new Date(nowMs).toISOString();
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  return {
    capturedAt,
    providers: [
      {
        provider: "antigravity",
        adapterKind: "agy_cli",
        accountId: "antigravity-host",
        label: "Antigravity (Host) alice@example.com",
        installed: true,
        authenticated: true,
        planTier: "antigravity-pro",
        planGroup: "antigravity:sub-a1b2c3d4e5f6",
        models: ["gemini-4-neon-high", "claude-4-6-sonnet"],
        quotaPools: {
          gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
          "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
        },
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.9,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: iso(24 * HOUR_MS),
            capturedAt,
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.01,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(2 * HOUR_MS),
            capturedAt,
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.35,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: iso(96 * HOUR_MS),
            capturedAt,
          },
        ],
        activeSessions: [
          {
            provider: "antigravity",
            accountLabel: "Antigravity (Host) alice@example.com",
            sessionId: "agy-sess-1",
            cwd: "/Users/alice/workspace/headrace",
            model: "gemini-4-neon-high",
            status: "active",
            updatedAt: capturedAt,
            source: "antigravity_brain",
          },
        ],
        usage: [
          {
            provider: "antigravity",
            accountLabel: "Antigravity (Host) alice@example.com",
            model: "gemini-4-neon-high",
            inputTokens: 100_000,
            outputTokens: 20_000,
            thinkingTokens: 5_000,
            estimatedCostUsd: 1.5,
            turns: 12,
            windowHours: 24,
          },
        ],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-work",
        label: "Claude Max (Work)",
        installed: true,
        authenticated: true,
        planTier: "max_20x",
        planGroup: "anthropic:sub-112233445566",
        models: ["claude-sonnet-4-6", "claude-opus-4-6"],
        configDir: "/Users/alice/.claude-work",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.82,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: iso(36 * HOUR_MS),
            capturedAt,
          },
        ],
        activeSessions: [],
        usage: [
          {
            provider: "anthropic",
            accountLabel: "Claude Max (Work)",
            model: "claude-sonnet-4-6",
            inputTokens: 50_000,
            outputTokens: 10_000,
            cacheReadTokens: 25_000,
            estimatedCostUsd: 0.85,
            turns: 7,
            windowHours: 24,
          },
        ],
        advisories: [],
      },
    ],
    activeSessions: [
      {
        provider: "antigravity",
        accountLabel: "Antigravity (Host) alice@example.com",
        sessionId: "agy-sess-1",
        cwd: "/Users/alice/workspace/headrace",
        model: "gemini-4-neon-high",
        status: "active",
        updatedAt: capturedAt,
        source: "antigravity_brain",
      },
    ],
    stalledSessions: [],
    usageByModel: [
      {
        provider: "antigravity",
        accountLabel: "Antigravity (Host) alice@example.com",
        model: "gemini-4-neon-high",
        inputTokens: 100_000,
        outputTokens: 20_000,
        thinkingTokens: 5_000,
        estimatedCostUsd: 1.5,
        turns: 12,
        windowHours: 24,
      },
      {
        provider: "anthropic",
        accountLabel: "Claude Max (Work)",
        model: "claude-sonnet-4-6",
        inputTokens: 50_000,
        outputTokens: 10_000,
        cacheReadTokens: 25_000,
        estimatedCostUsd: 0.85,
        turns: 7,
        windowHours: 24,
      },
    ],
    totalEstimatedCostUsd: 2.35,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
    ...override,
  };
}

function makeTestAccounts(nowMs = NOW): AccountRecord[] {
  const capturedAt = new Date(nowMs).toISOString();
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  return [
    {
      id: "antigravity-host",
      label: "Antigravity (Host) alice@example.com",
      provider: "antigravity",
      planName: "antigravity-pro",
      planGroup: "antigravity:sub-a1b2c3d4e5f6",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      useHostHome: true,
      quotaPools: {
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
      },
      models: ["gemini-4-neon-high", "claude-4-6-sonnet"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.9,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: iso(24 * HOUR_MS),
            capturedAt,
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.01,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(2 * HOUR_MS),
            capturedAt,
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.35,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: iso(96 * HOUR_MS),
            capturedAt,
          },
        ],
      },
    },
    {
      id: "claude-max-work",
      label: "Claude Max (Work)",
      provider: "anthropic",
      planName: "max_20x",
      planGroup: "anthropic:sub-112233445566",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: "/Users/alice/.claude-work",
      models: ["claude-sonnet-4-6", "claude-opus-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.82,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: iso(36 * HOUR_MS),
            capturedAt,
          },
        ],
      },
    },
  ];
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.0.0 Background Auto-Sync, Usage Runway Forecast & 24-Tool MCP", () => {
  it("coalesces concurrent autoSyncNow() calls (single-flight) and updates pool, counts, and status endpoints", async () => {
    const home = makeTempHome("headrace-v10-singleflight-");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool([]);

    let collectCalls = 0;
    let releaseCollect!: () => void;
    const collectGate = new Promise<void>((resolve) => {
      releaseCollect = resolve;
    });
    let collectStarted!: () => void;
    const collectStartedPromise = new Promise<void>((resolve) => {
      collectStarted = resolve;
    });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      autoSyncIntervalMs: 0,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => {
        collectCalls += 1;
        collectStarted();
        if (collectCalls === 1) {
          await collectGate;
        }
        return makeMockTelemetrySnapshot(NOW);
      },
    });

    try {
      expect(gw.getAutoSyncStatus()).toMatchObject({
        enabled: false,
        intervalMs: 0,
        running: false,
        lastRunAt: null,
        lastSuccessAt: null,
        lastError: null,
        runsTotal: 0,
      });

      // Launch two concurrent autoSyncNow() calls — must coalesce into one run
      const p1 = gw.autoSyncNow();
      await collectStartedPromise;
      expect(gw.getAutoSyncStatus().running).toBe(true);
      const p2 = gw.autoSyncNow();

      releaseCollect();
      const [s1, s2] = await Promise.all([p1, p2]);

      expect(collectCalls).toBe(1);
      expect(s1.runsTotal).toBe(1);
      expect(s2.runsTotal).toBe(1);
      expect(s1.running).toBe(false);
      expect(s1.lastError).toBeNull();
      expect(s1.lastRunAt).toBe(new Date(NOW).toISOString());
      expect(s1.lastSuccessAt).toBeTruthy();
      expect(s1.lastAddedCount).toBe(2);
      expect(s1.lastUpdatedCount).toBe(0);
      expect(gw.accounts.map((a) => a.id)).toEqual(
        expect.arrayContaining(["antigravity-host", "claude-max-work"]),
      );

      // Mutating returned status copy must not affect internal gateway state
      s1.runsTotal = 999;
      expect(gw.getAutoSyncStatus().runsTotal).toBe(1);

      // Subsequent call after first finishes runs a second time (updating existing accounts)
      const s3 = await gw.autoSyncNow();
      expect(collectCalls).toBe(2);
      expect(s3.runsTotal).toBe(2);
      expect(s3.lastAddedCount).toBe(0);
      expect(s3.lastUpdatedCount).toBe(2);

      // /health, /api/telemetry/local, and POST /api/telemetry/sync all surface autoSync
      const healthJson = (await (await fetch(`${gw.url}/health`)).json()) as {
        status: string;
        autoSync: AutoSyncStatus;
      };
      expect(healthJson.status).toBe("ok");
      expect(healthJson.autoSync).toMatchObject({
        enabled: false,
        intervalMs: 0,
        running: false,
        runsTotal: 2,
        lastError: null,
        lastAddedCount: 0,
        lastUpdatedCount: 2,
      });

      const localTelJson = (await (await fetch(`${gw.url}/api/telemetry/local`)).json()) as {
        providers: unknown[];
        autoSync: AutoSyncStatus;
      };
      expect(localTelJson.providers).toHaveLength(2);
      expect(localTelJson.autoSync.runsTotal).toBe(2);

      const manualSyncJson = (await (
        await fetch(`${gw.url}/api/telemetry/sync`, { method: "POST" })
      ).json()) as {
        totalPoolAccounts: number;
        autoSync: AutoSyncStatus;
      };
      expect(manualSyncJson.totalPoolAccounts).toBe(2);
      expect(manualSyncJson.autoSync.runsTotal).toBe(2);
    } finally {
      await gw.close();
    }
  });

  it("respects default disabled in VITEST/demo mode, env/option interval resolution, periodic ticks, and clean close() drain", async () => {
    const home = makeTempHome("headrace-v10-timer-");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool([]);

    // 1. Default in VITEST is disabled (0ms)
    let defaultCalls = 0;
    const gwDefault = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => {
        defaultCalls += 1;
        return makeMockTelemetrySnapshot(NOW);
      },
    });
    try {
      expect(gwDefault.getAutoSyncStatus()).toMatchObject({
        enabled: false,
        intervalMs: 0,
        runsTotal: 0,
      });
    } finally {
      await gwDefault.close();
    }
    expect(defaultCalls).toBe(0);

    // 2. Demo pool default is disabled even when VITEST is unset
    vi.stubEnv("VITEST", "");
    vi.stubEnv("HEADRACE_AUTOSYNC_INTERVAL_MS", "");
    const gwDemo = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      demoPool: true,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(NOW),
    });
    try {
      expect(gwDemo.getAutoSyncStatus()).toMatchObject({
        enabled: false,
        intervalMs: 0,
      });
    } finally {
      await gwDemo.close();
    }

    // 3. Non-isolated production default (VITEST unset, no accounts, demoPool false) resolves to 300_000ms
    const gwProdDefault = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(NOW),
    });
    try {
      expect(gwProdDefault.getAutoSyncStatus()).toMatchObject({
        enabled: true,
        intervalMs: 300_000,
      });
    } finally {
      await gwProdDefault.close();
    }

    // 4. HEADRACE_AUTOSYNC_INTERVAL_MS strict integer parsing & clamping + explicit option override
    vi.stubEnv("VITEST", "true");
    vi.stubEnv("HEADRACE_AUTOSYNC_INTERVAL_MS", "25");
    const gwEnvClamp = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(NOW),
    });
    try {
      expect(gwEnvClamp.getAutoSyncStatus()).toMatchObject({
        enabled: true,
        intervalMs: 100,
      });
    } finally {
      await gwEnvClamp.close();
    }

    // Explicit autoSyncIntervalMs: 0 disables even when env var is set
    const gwExplicitOff = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      autoSyncIntervalMs: 0,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(NOW),
    });
    try {
      expect(gwExplicitOff.getAutoSyncStatus()).toMatchObject({
        enabled: false,
        intervalMs: 0,
      });
    } finally {
      await gwExplicitOff.close();
    }

    // Negative / NaN option and malformed env var are ignored cleanly
    vi.stubEnv("HEADRACE_AUTOSYNC_INTERVAL_MS", "-500");
    const gwBadVals = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      autoSyncIntervalMs: Number.NaN,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(NOW),
    });
    try {
      expect(gwBadVals.getAutoSyncStatus()).toMatchObject({
        enabled: false,
        intervalMs: 0,
      });
    } finally {
      await gwBadVals.close();
    }
    vi.stubEnv("HEADRACE_AUTOSYNC_INTERVAL_MS", "");

    // 5. Periodic tick fires repeatedly and gw.close() drains an in-flight sync cleanly with zero errors
    let tickCalls = 0;
    let releaseClosingSync!: () => void;
    const closingSyncGate = new Promise<void>((resolve) => {
      releaseClosingSync = resolve;
    });
    let thirdTickStarted!: () => void;
    const thirdTickStartedPromise = new Promise<void>((resolve) => {
      thirdTickStarted = resolve;
    });

    const gwPeriodic = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      autoSyncIntervalMs: 40, // clamped to 100ms
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => {
        tickCalls += 1;
        if (tickCalls === 3) {
          thirdTickStarted();
          await closingSyncGate;
        }
        return makeMockTelemetrySnapshot(NOW);
      },
    });

    expect(gwPeriodic.getAutoSyncStatus()).toMatchObject({
      enabled: true,
      intervalMs: 100,
    });

    // Wait until the 3rd periodic tick is actively in flight
    await thirdTickStartedPromise;
    expect(gwPeriodic.getAutoSyncStatus().runsTotal).toBe(3);
    expect(gwPeriodic.getAutoSyncStatus().running).toBe(true);

    // Initiate close() while 3rd sync is mid-collection -> must await drain cleanly
    let closed = false;
    const closePromise = gwPeriodic.close().then(() => {
      closed = true;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(closed).toBe(false);

    releaseClosingSync();
    await closePromise;
    expect(closed).toBe(true);
    expect(gwPeriodic.getAutoSyncStatus().running).toBe(false);
    expect(gwPeriodic.getAutoSyncStatus().lastError).toBeNull();

    // No further background ticks fire after close, and post-close autoSyncNow() is a safe no-op
    const callsAtClose = tickCalls;
    await new Promise((r) => setTimeout(r, 150));
    expect(tickCalls).toBe(callsAtClose);
    const afterCloseStatus = await gwPeriodic.autoSyncNow();
    expect(afterCloseStatus.runsTotal).toBe(3);
    expect(tickCalls).toBe(callsAtClose);
  });

  it("scrubs secrets, emails, and host paths in autoSync.lastError (<=240 chars), never throws uncaught, and recovers on next success", async () => {
    const home = makeTempHome("headrace-v10-scrub-");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool([]);

    const realHome = os.homedir();
    let shouldFail = true;

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      autoSyncIntervalMs: 0,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => {
        if (shouldFail) {
          throw new Error(
            `Auth failed reading ${realHome}/private/vault.json and /Users/alice/secret/token.txt for alice@example.com with bearer sk-ant-api03-verysecretvalue123456789012345678901234567890 ${"x".repeat(300)}`,
          );
        }
        return makeMockTelemetrySnapshot(NOW);
      },
    });

    try {
      const failStatus = await gw.autoSyncNow();
      expect(failStatus.running).toBe(false);
      expect(failStatus.runsTotal).toBe(1);
      expect(failStatus.lastSuccessAt).toBeNull();
      expect(failStatus.lastError).toBeTruthy();
      expect((failStatus.lastError ?? "").length).toBeLessThanOrEqual(240);
      expect(failStatus.lastError).not.toContain(realHome);
      expect(failStatus.lastError).not.toContain("/Users/alice");
      expect(failStatus.lastError).not.toContain("alice@example.com");
      expect(failStatus.lastError).not.toContain("sk-ant-api03-verysecretvalue");
      expect(failStatus.lastError).toContain("~/private/vault.json");

      // /health exposes scrubbed lastError too
      const healthJson = (await (await fetch(`${gw.url}/health`)).json()) as {
        autoSync: AutoSyncStatus;
      };
      expect(healthJson.autoSync.lastError).toBe(failStatus.lastError);

      // Next successful sync clears lastError and populates lastSuccessAt
      shouldFail = false;
      const okStatus = await gw.autoSyncNow();
      expect(okStatus.running).toBe(false);
      expect(okStatus.runsTotal).toBe(2);
      expect(okStatus.lastError).toBeNull();
      expect(okStatus.lastSuccessAt).toBeTruthy();
      expect(okStatus.lastAddedCount).toBe(2);
    } finally {
      await gw.close();
    }
  });

  it("includes scrubbed quota runway (entries + summary) on GET /api/usage and supports ?provider= filtering while preserving legacy fields", async () => {
    const home = makeTempHome("headrace-v10-usage-");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.appendLedgerEntry({
      timestamp: new Date(NOW - HOUR_MS).toISOString(),
      accountId: "antigravity-host",
      accountLabel: "Antigravity (Host)",
      provider: "antigravity",
      billingKind: "subscription",
      modelId: "gemini-4-neon-high",
      taskClass: "backend_implementation",
      promptTokens: 4_000,
      completionTokens: 1_000,
      totalTokens: 5_000,
      spilloverUrgency: 0.85,
      paceRatio: 2.0,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 0.05,
    });

    const accounts = makeTestAccounts(NOW);
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(NOW),
    });

    try {
      const res = await fetch(`${gw.url}/api/usage`);
      expect(res.status).toBe(200);
      const usage = (await res.json()) as UsageReportPayload;

      // Backward-compatible legacy fields preserved
      expect(usage.windowHours).toBe(24);
      expect(usage.totals.inputTokens).toBe(150_000);
      expect(usage.totals.outputTokens).toBe(30_000);
      expect(usage.totals.localEstimatedCostUsd).toBeCloseTo(2.35, 4);
      expect(usage.totals.ledgerTotalTokens).toBe(5_000);
      expect(usage.byProvider).toHaveLength(2);
      expect(usage.byModel).toHaveLength(2);
      expect(usage.liveQuotas).toHaveLength(2);
      expect(usage.activeSessions).toHaveLength(1);

      // Runway report attached with expanded dual-pool entries and summary
      expect(usage.runway).toBeDefined();
      expect(usage.runway.windowHours).toBe(24);
      expect(usage.runway.entries.length).toBe(3); // antigravity gemini + 3p, claude-max-work
      const threeP = usage.runway.entries.find(
        (e) => e.accountId === "antigravity-host" && e.poolId === "3p",
      );
      const gemini = usage.runway.entries.find(
        (e) => e.accountId === "antigravity-host" && e.poolId === "gemini",
      );
      expect(threeP?.paceStatus).toBe("exhausted");
      expect(threeP?.shiftTargets?.length).toBeGreaterThan(0);
      expect(gemini?.paceStatus).toBe("surplus_expiring");
      expect(usage.runway.summary.exhaustedCount).toBe(1);
      expect(usage.runway.summary.surplusExpiringCount).toBeGreaterThanOrEqual(1);
      expect(usage.runway.summary.topAction).toBeTruthy();

      // PII and host paths scrubbed from runway & usage payload
      const serialized = JSON.stringify(usage);
      expect(serialized).not.toContain("alice@example.com");
      expect(serialized).not.toContain("/Users/alice/");

      // Provider filter narrows usage + runway cleanly; invalid provider -> 400
      const filteredRes = await fetch(`${gw.url}/api/usage?provider=anthropic&windowHours=48`);
      expect(filteredRes.status).toBe(200);
      const filtered = (await filteredRes.json()) as UsageReportPayload;
      expect(filtered.windowHours).toBe(48);
      expect(filtered.byProvider.every((b) => b.provider === "anthropic")).toBe(true);
      expect(filtered.runway.entries).toHaveLength(1);
      expect(filtered.runway.entries[0]?.provider).toBe("anthropic");

      expect((await fetch(`${gw.url}/api/usage?provider=invalid_provider`)).status).toBe(400);
    } finally {
      await gw.close();
    }
  });

  it("exposes 24 MCP tools including headrace_usage and works both via HTTP /mcp and directly via handleMcpJsonRpcRequest without gateway", async () => {
    const home = makeTempHome("headrace-v10-mcp-");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.appendLedgerEntry({
      timestamp: new Date(NOW - HOUR_MS).toISOString(),
      accountId: "claude-max-work",
      accountLabel: "Claude Max (Work)",
      provider: "anthropic",
      billingKind: "subscription",
      modelId: "claude-sonnet-4-6",
      taskClass: "backend_implementation",
      promptTokens: 2_000,
      completionTokens: 1_000,
      totalTokens: 3_000,
      spilloverUrgency: 0.7,
      paceRatio: 1.5,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 0.03,
    });

    const accounts = makeTestAccounts(NOW);
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(NOW),
    });

    const callHttpMcp = async (id: number, method: string, params?: Record<string, unknown>) =>
      (await (
        await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
        })
      ).json()) as {
        result?: {
          tools?: Array<{ name: string; inputSchema: Record<string, unknown> }>;
          structuredContent?: Record<string, unknown>;
        };
        error?: { code: number; message: string };
      };

    try {
      // 1. tools/list returns 24 tools including headrace_usage
      const listed = await callHttpMcp(1, "tools/list");
      expect(listed.result?.tools).toHaveLength(24);
      const usageTool = listed.result?.tools?.find((t) => t.name === "headrace_usage");
      expect(usageTool).toBeDefined();
      const props = (usageTool?.inputSchema.properties ?? {}) as Record<string, unknown>;
      expect(Object.keys(props)).toEqual(
        expect.arrayContaining(["refresh", "windowHours", "provider"]),
      );

      // 2. tools/call headrace_usage via HTTP /mcp
      const httpUsageRes = await callHttpMcp(2, "tools/call", {
        name: "headrace_usage",
        arguments: { refresh: true, windowHours: 24 },
      });
      const httpUsage = httpUsageRes.result?.structuredContent as unknown as UsageReportPayload;
      expect(httpUsage.windowHours).toBe(24);
      expect(httpUsage.totals.ledgerTotalTokens).toBe(3_000);
      expect(httpUsage.runway.entries).toHaveLength(3);
      expect(httpUsage.runway.summary.exhaustedCount).toBe(1);
      expect(JSON.stringify(httpUsage)).not.toContain("alice@example.com");

      // Provider filter via HTTP /mcp
      const httpFilteredRes = await callHttpMcp(3, "tools/call", {
        name: "headrace_usage",
        arguments: { provider: "antigravity" },
      });
      const httpFiltered = httpFilteredRes.result
        ?.structuredContent as unknown as UsageReportPayload;
      expect(httpFiltered.runway.entries.every((e) => e.provider === "antigravity")).toBe(true);
      expect(httpFiltered.runway.entries).toHaveLength(2);

      // Invalid params return JSON-RPC -32602
      expect(
        (
          await callHttpMcp(4, "tools/call", {
            name: "headrace_usage",
            arguments: { provider: "not-a-provider" },
          })
        ).error?.code,
      ).toBe(-32602);
      expect(
        (
          await callHttpMcp(5, "tools/call", {
            name: "headrace_usage",
            arguments: { windowHours: 0 },
          })
        ).error?.code,
      ).toBe(-32602);
      expect(
        (
          await callHttpMcp(6, "tools/call", {
            name: "headrace_usage",
            arguments: { refresh: "yes" },
          })
        ).error?.code,
      ).toBe(-32602);

      // 3. headrace_local_telemetry via HTTP /mcp includes autoSync
      const httpLocalTel = await callHttpMcp(7, "tools/call", {
        name: "headrace_local_telemetry",
        arguments: {},
      });
      const localTelContent = httpLocalTel.result?.structuredContent as {
        autoSync?: AutoSyncStatus;
      };
      expect(localTelContent.autoSync).toMatchObject({
        enabled: false,
        intervalMs: 0,
        running: false,
        runsTotal: 0,
      });
    } finally {
      await gw.close();
    }

    // 4. Direct handleMcpJsonRpcRequest WITHOUT gateway (getUsageReport & getAutoSyncStatus absent)
    const directHome = makeTempHome("headrace-v10-mcp-direct-");
    const directStore = new HeadraceStore(directHome);
    directStore.initDirs();
    directStore.appendLedgerEntry({
      timestamp: new Date(NOW - HOUR_MS).toISOString(),
      accountId: "claude-max-work",
      accountLabel: "Claude Max (Work)",
      provider: "anthropic",
      billingKind: "subscription",
      modelId: "claude-sonnet-4-6",
      taskClass: "backend_implementation",
      promptTokens: 1_500,
      completionTokens: 500,
      totalTokens: 2_000,
      spilloverUrgency: 0.65,
      paceRatio: 1.4,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 0.02,
    });
    const directAccounts = createDemoPool(NOW);
    const directTracker = new QuotaTrajectoryTracker();
    directTracker.recordPool(directAccounts, NOW);

    const directCtx = {
      accounts: directAccounts,
      authBroker: new AuthBroker({ lockDir: directStore.locksDir }),
      store: directStore,
      hiveStore: new HiveMemoryStore(directStore),
      trajectoryTracker: directTracker,
      nowMs: NOW,
      getCachedRadar: () => ({
        scannedAt: new Date(NOW).toISOString(),
        scannedFiles: 0,
        stalledSessions: [],
      }),
      getLocalTelemetry: async () => makeMockTelemetrySnapshot(NOW),
      projectSafeAccount: (account: AccountRecord) => ({
        id: account.id,
        label: account.label,
        provider: account.provider,
      }),
    };

    const directUsageRpc = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: {
          name: "headrace_usage",
          arguments: { windowHours: 12, provider: "anthropic" },
        },
      },
      directCtx,
    );
    expect(directUsageRpc.statusCode).toBe(200);
    const directUsage = (
      directUsageRpc.response?.result as { structuredContent: UsageReportPayload }
    ).structuredContent;
    expect(directUsage.windowHours).toBe(12);
    expect(directUsage.totals.ledgerTotalTokens).toBe(2_000);
    expect(directUsage.totals.estimatedRescuedSpilloverUsd).toBeCloseTo(0.02, 4);
    expect(directUsage.runway.entries.length).toBeGreaterThan(0);
    expect(directUsage.runway.entries.every((e) => e.provider === "anthropic")).toBe(true);
    expect(directUsage.runway.summary).toBeDefined();
    expect(JSON.stringify(directUsage)).not.toContain("alice@example.com");
    expect(JSON.stringify(directUsage)).not.toContain("/Users/alice/");

    // Direct headrace_local_telemetry without getAutoSyncStatus omits autoSync cleanly
    const directLocalRpc = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: {
          name: "headrace_local_telemetry",
          arguments: {},
        },
      },
      directCtx,
    );
    expect(directLocalRpc.statusCode).toBe(200);
    const directLocal = (
      directLocalRpc.response?.result as { structuredContent: Record<string, unknown> }
    ).structuredContent;
    expect(directLocal.autoSync).toBeUndefined();
    expect(directLocal.spilloverSavings).toBeDefined();
  });
});
