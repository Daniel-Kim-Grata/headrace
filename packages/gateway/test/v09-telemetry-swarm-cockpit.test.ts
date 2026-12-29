import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  MockProviderAdapter,
  type ProviderAdapter,
} from "@headrace/adapters";
import {
  type AccountRecord,
  HeadraceStore,
  type HostInfraHealthSnapshot,
  type LocalTelemetrySnapshot,
  createDemoPool,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { projectSafeLocalTelemetry, renderDashboardHtml, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const tempDirs: string[] = [];

function makeTempHome(prefix = "headrace-v09-gw-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
        models: ["gemini-4-neon-high", "claude-4-6-sonnet"],
        quotaPools: {
          gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
          "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
        },
        windows: [
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.92,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(4 * 3_600_000),
            capturedAt,
          },
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.88,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: iso(48 * 3_600_000),
            capturedAt,
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.45,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(2 * 3_600_000),
            capturedAt,
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.62,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: iso(36 * 3_600_000),
            capturedAt,
          },
        ],
        activeSessions: [
          {
            provider: "antigravity",
            accountLabel: "Antigravity (Host)",
            sessionId: "brain-conv-1",
            cwd: "/Users/alice/secret-workspace/headrace",
            model: "gemini-4-neon-high",
            status: "active",
            updatedAt: capturedAt,
            source: "antigravity_brain",
          },
        ],
        usage: [
          {
            provider: "antigravity",
            accountLabel: "Antigravity (Host)",
            model: "gemini-4-neon-high",
            inputTokens: 120_000,
            outputTokens: 18_000,
            thinkingTokens: 5_000,
            estimatedCostUsd: 1.42,
            turns: 14,
            windowHours: 24,
          },
        ],
        useHostHome: true,
        advisories: ["Account org_secret123456 healthy for alice@example.com"],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-work",
        label: "Claude Max (Work)",
        installed: true,
        authenticated: true,
        planTier: "max_20x",
        models: ["claude-sonnet-4-6", "claude-opus-4-6"],
        configDir: "/Users/alice/.claude-account2",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.7,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(3 * 3_600_000),
            capturedAt,
          },
        ],
        activeSessions: [
          {
            provider: "anthropic",
            accountLabel: "Claude Max (Work)",
            sessionId: "claude-sess-1",
            pid: 4242,
            cwd: "/Users/alice/projects/api",
            model: "claude-sonnet-4-6",
            status: "active",
            updatedAt: capturedAt,
            source: "claude_sessions",
          },
        ],
        usage: [
          {
            provider: "anthropic",
            accountLabel: "Claude Max (Work)",
            model: "claude-sonnet-4-6",
            inputTokens: 80_000,
            outputTokens: 12_000,
            cacheReadTokens: 40_000,
            estimatedCostUsd: 0.95,
            turns: 9,
            windowHours: 24,
          },
        ],
        advisories: [],
      },
      {
        provider: "local",
        adapterKind: "ollama",
        accountId: "ollama-local",
        label: "Ollama (Local)",
        installed: true,
        authenticated: true,
        models: ["qwen2.5-coder:32b"],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
    ],
    activeSessions: [
      {
        provider: "antigravity",
        accountLabel: "Antigravity (Host)",
        sessionId: "brain-conv-1",
        cwd: "/Users/alice/secret-workspace/headrace",
        model: "gemini-4-neon-high",
        status: "active",
        updatedAt: capturedAt,
        source: "antigravity_brain",
      },
      {
        provider: "anthropic",
        accountLabel: "Claude Max (Work)",
        sessionId: "claude-sess-1",
        pid: 4242,
        cwd: "/Users/alice/projects/api",
        model: "claude-sonnet-4-6",
        status: "active",
        updatedAt: capturedAt,
        source: "claude_sessions",
      },
    ],
    stalledSessions: [
      {
        sessionId: "codex-stalled-1",
        tool: "codex",
        cwd: "/Users/alice/projects/payments",
        lastActivityAt: capturedAt,
        stopReason: "rate_limit_burst",
        detail: "HTTP 429 burst for alice@example.com",
      },
    ],
    usageByModel: [
      {
        provider: "antigravity",
        accountLabel: "Antigravity (Host)",
        model: "gemini-4-neon-high",
        inputTokens: 120_000,
        outputTokens: 18_000,
        thinkingTokens: 5_000,
        estimatedCostUsd: 1.42,
        turns: 14,
        windowHours: 24,
      },
      {
        provider: "anthropic",
        accountLabel: "Claude Max (Work)",
        model: "claude-sonnet-4-6",
        inputTokens: 80_000,
        outputTokens: 12_000,
        cacheReadTokens: 40_000,
        estimatedCostUsd: 0.95,
        turns: 9,
        windowHours: 24,
      },
    ],
    totalEstimatedCostUsd: 2.37,
    ollamaModels: [{ name: "qwen2.5-coder:32b", sizeBytes: 19_000_000_000 }],
    ollamaLoadedModels: [
      {
        name: "qwen2.5-coder:32b",
        sizeBytes: 19_000_000_000,
        sizeVramBytes: 18_500_000_000,
      },
    ],
    advisories: ["[Antigravity] Token sk-ant-api03-secretvalue123456789012345678901234567890"],
    ...override,
  };
}

function makeMockInfraSnapshot(nowMs = NOW): HostInfraHealthSnapshot {
  return {
    capturedAt: new Date(nowMs).toISOString(),
    overallStatus: "ok",
    checks: [
      { name: "cli:agy", category: "cli", status: "ok", summary: "agy available (0.9.0)" },
      { name: "cli:claude", category: "cli", status: "ok", summary: "claude available (2.1.0)" },
      { name: "cli:codex", category: "cli", status: "ok", summary: "codex available (0.20.0)" },
      { name: "cli:gemini", category: "cli", status: "ok", summary: "gemini available (0.5.0)" },
      { name: "cli:ollama", category: "cli", status: "ok", summary: "ollama available (0.6.0)" },
      { name: "agswitch", category: "account_switch", status: "ok", summary: "Active: work" },
      {
        name: "work-radar",
        category: "worktrees",
        status: "ok",
        summary: "All tracked git worktrees are clean.",
      },
      {
        name: "agent-sync",
        category: "sync",
        status: "ok",
        summary: "agent-sync doctor: 6 OK, 0 warn, 0 fail.",
      },
      {
        name: "launchd:com.headrace.gateway",
        category: "daemon",
        status: "ok",
        summary: "LaunchAgent com.headrace.gateway running (PID 9001).",
      },
      {
        name: "host-headroom",
        category: "resources",
        status: "ok",
        summary: "RAM 18000/32768 MB free (45.0% used), disk 120.5 GB free (52% used)",
      },
    ],
    hostHeadroom: {
      platform: "darwin",
      arch: "arm64",
      cpuCount: 12,
      loadAvg1m: 2.1,
      totalMemoryMb: 32768,
      freeMemoryMb: 18000,
      usedMemoryPercent: 45,
      diskTotalGb: 500,
      diskAvailableGb: 120.5,
      diskUsedPercent: 52,
      swapUsedMb: 256,
      swapTotalMb: 2048,
    },
  };
}

function makeMockPoolForSwarms(nowMs = NOW): AccountRecord[] {
  const demo = createDemoPool(nowMs);
  return demo.map((a) => ({
    ...a,
    adapterKind: "mock",
    health: "healthy",
    cooldownUntil: undefined,
    minPacingMs: 0,
  }));
}

describe("v0.9.0 Gateway Telemetry, Dual-Pool CRUD, Usage, Infra, Multi-Model Swarms SSE, 24-Tool MCP & Cockpit", () => {
  it("supports antigravity/agy_cli/ollama + quotaPools/effortCap/useHostHome Pool CRUD while blocking configDir & privileged fields", async () => {
    const home = makeTempHome("headrace-v09-crud-");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool([]);

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });

    try {
      // Forbidden privileged fields including configDir must return 403
      for (const badBody of [
        {
          id: "bad-configdir",
          provider: "anthropic",
          adapterKind: "claude_cli",
          configDir: "/Users/victim/.claude",
          models: ["claude-sonnet-4-6"],
        },
        {
          id: "bad-vaultdir",
          provider: "anthropic",
          adapterKind: "claude_cli",
          vaultDir: "../escape",
          models: ["claude-sonnet-4-6"],
        },
        {
          id: "bad-ollama-url",
          provider: "local",
          adapterKind: "ollama",
          baseUrl: "http://169.254.169.254/latest/meta-data",
          models: ["llama3.3"],
        },
        {
          id: "bad-usehost-true",
          provider: "anthropic",
          adapterKind: "claude_cli",
          useHostHome: true,
          models: ["claude-sonnet-4-6"],
        },
        {
          id: "bad-usehost-agy",
          provider: "antigravity",
          adapterKind: "agy_cli",
          useHostHome: true,
          models: ["gemini-4-neon-high"],
        },
      ]) {
        const res = await fetch(`${gw.url}/api/pool/accounts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(badBody),
        });
        expect(res.status).toBe(403);
      }

      // Invalid quotaPools / effortCap return 400
      for (const invalidBody of [
        {
          id: "bad-effort",
          provider: "antigravity",
          adapterKind: "agy_cli",
          effortCap: "ultra_mega",
          models: ["gemini-4-neon-high"],
        },
        {
          id: "bad-pool-key",
          provider: "antigravity",
          adapterKind: "agy_cli",
          quotaPools: { "../bad": { label: "Nope" } },
          models: ["gemini-4-neon-high"],
        },
        {
          id: "bad-pool-pattern",
          provider: "antigravity",
          adapterKind: "agy_cli",
          quotaPools: { gemini: { modelPatterns: ["gemini-* && rm -rf /"] } },
          models: ["gemini-4-neon-high"],
        },
      ]) {
        const res = await fetch(`${gw.url}/api/pool/accounts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(invalidBody),
        });
        expect(res.status).toBe(400);
      }

      // Raw JSON __proto__ key inside quotaPools is rejected with 400 (prototype pollution guard)
      const protoRes = await fetch(`${gw.url}/api/pool/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"id":"bad-proto","provider":"antigravity","adapterKind":"agy_cli","models":["gemini-4-neon-high"],"quotaPools":{"__proto__":{"label":"evil"}}}',
      });
      expect(protoRes.status).toBe(400);

      // Create dual-pool Antigravity account cleanly
      const agyRes = await fetch(`${gw.url}/api/pool/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "agy-main",
          label: "Antigravity Main",
          provider: "antigravity",
          adapterKind: "agy_cli",
          effortCap: "high",
          quotaPools: {
            gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
            "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
          },
          models: ["gemini-4-neon-high", "claude-4-6-sonnet"],
        }),
      });
      expect(agyRes.status).toBe(201);
      const agyJson = (await agyRes.json()) as {
        account: {
          id: string;
          provider: string;
          adapterKind: string;
          useHostHome: boolean;
          effortCap: string;
          quotaPools: Record<string, { label?: string }>;
          configDir?: string;
          vaultDir?: string;
        };
      };
      expect(agyJson.account.provider).toBe("antigravity");
      expect(agyJson.account.adapterKind).toBe("agy_cli");
      // HTTP-created agy_cli accounts default to isolated vault mode (never host-home!)
      expect(agyJson.account.useHostHome).toBe(false);
      expect(agyJson.account.effortCap).toBe("high");
      expect(agyJson.account.quotaPools.gemini?.label).toBe("Gemini Models");
      expect(agyJson.account.configDir).toBeUndefined();
      expect(agyJson.account.vaultDir).toBeUndefined();

      // PATCH attempting to flip useHostHome: true MUST return HTTP 403!
      const patchHostRes = await fetch(`${gw.url}/api/pool/accounts/agy-main`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ useHostHome: true }),
      });
      expect(patchHostRes.status).toBe(403);

      // Create local Ollama account cleanly (defaults to local_free and maxConcurrency 4)
      const ollamaRes = await fetch(`${gw.url}/api/pool/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "local-ollama",
          provider: "local",
          adapterKind: "ollama",
          models: ["qwen2.5-coder:32b"],
        }),
      });
      expect(ollamaRes.status).toBe(201);
      const ollamaJson = (await ollamaRes.json()) as {
        account: { billingKind: string; maxConcurrency: number; adapterKind: string };
      };
      expect(ollamaJson.account.adapterKind).toBe("ollama");
      expect(ollamaJson.account.billingKind).toBe("local_free");
      expect(ollamaJson.account.maxConcurrency).toBe(4);

      // PATCH pool-scoped windows independently ("gemini" vs "3p") and update effortCap
      expect(
        (
          await fetch(`${gw.url}/api/pool/accounts/agy-main`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              effortCap: "medium",
              quotaUpdate: {
                kind: "weekly",
                poolId: "gemini",
                remainingPercent: 85,
                resetsIn: "3d",
              },
            }),
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await fetch(`${gw.url}/api/pool/accounts/agy-main`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              quotaUpdate: {
                kind: "weekly",
                poolId: "3p",
                remainingPercent: 40,
                resetsIn: "2d",
              },
            }),
          })
        ).status,
      ).toBe(200);

      // Clearing only "gemini" weekly leaves "3p" weekly intact
      const clearGeminiRes = await fetch(`${gw.url}/api/pool/accounts/agy-main`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clearWindow: "weekly",
          clearWindowPoolId: "gemini",
          effortCap: null,
        }),
      });
      expect(clearGeminiRes.status).toBe(200);
      const clearJson = (await clearGeminiRes.json()) as {
        account: {
          effortCap?: string;
          quota: { windows: Array<{ kind: string; poolId?: string }> };
        };
      };
      expect(clearJson.account.effortCap).toBeUndefined();
      expect(clearJson.account.quota.windows).toHaveLength(1);
      expect(clearJson.account.quota.windows[0]?.poolId).toBe("3p");

      // PATCH configDir is strictly blocked with 403
      expect(
        (
          await fetch(`${gw.url}/api/pool/accounts/agy-main`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ enabled: true, configDir: "/tmp/evil" }),
          })
        ).status,
      ).toBe(403);
    } finally {
      await gw.close();
    }
  });

  it("serves /api/telemetry/local (10s cache + refresh + PII/path scrub), /api/telemetry/sync (admin gate + live reload), /api/usage, and /api/infra (15s cache)", async () => {
    const home = makeTempHome("headrace-v09-tel-");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool([]);
    store.appendLedgerEntry({
      timestamp: new Date(NOW - 3_600_000).toISOString(),
      accountId: "antigravity-host",
      accountLabel: "Antigravity (Host)",
      provider: "antigravity",
      billingKind: "subscription",
      modelId: "gemini-4-neon-high",
      taskClass: "backend_implementation",
      promptTokens: 5_000,
      completionTokens: 2_000,
      totalTokens: 7_000,
      spilloverUrgency: 0.82,
      paceRatio: 1.9,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 0.042,
    });

    let clockMs = NOW;
    let telCalls = 0;
    let infraCalls = 0;

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      nowMs: () => clockMs,
      collectLocalTelemetryFn: async () => {
        telCalls += 1;
        return makeMockTelemetrySnapshot(clockMs);
      },
      collectHostInfraHealthFn: async () => {
        infraCalls += 1;
        return makeMockInfraSnapshot(clockMs);
      },
    });

    try {
      // 1. GET /api/telemetry/local — 10s TTL cache, PII scrubbed, configDir & full cwd stripped
      const t1 = await fetch(`${gw.url}/api/telemetry/local`);
      expect(t1.status).toBe(200);
      const t1Json = (await t1.json()) as LocalTelemetrySnapshot;
      expect(telCalls).toBe(1);
      const rawText = JSON.stringify(t1Json);
      expect(rawText).not.toContain("alice@example.com");
      expect(rawText).not.toContain("org_secret123456");
      expect(rawText).not.toContain("sk-ant-api03-secretvalue");
      expect(rawText).not.toContain("/Users/alice/");
      expect(t1Json.providers.every((p) => p.configDir === undefined)).toBe(true);
      expect(t1Json.activeSessions[0]?.cwd).toBe("headrace");
      expect(t1Json.stalledSessions[0]?.cwd).toBe("payments");

      // Cached within 10s
      clockMs += 5_000;
      const t2 = await fetch(`${gw.url}/api/telemetry/local`);
      expect(t2.status).toBe(200);
      expect(telCalls).toBe(1);

      // ?refresh=1 bypasses cache
      const t3 = await fetch(`${gw.url}/api/telemetry/local?refresh=1`);
      expect(t3.status).toBe(200);
      expect(telCalls).toBe(2);

      // Expires after 10s
      clockMs += 11_000;
      expect((await fetch(`${gw.url}/api/telemetry/local`)).status).toBe(200);
      expect(telCalls).toBe(3);

      // Bad query params -> 400
      expect((await fetch(`${gw.url}/api/telemetry/local?refresh=maybe`)).status).toBe(400);
      expect((await fetch(`${gw.url}/api/telemetry/local?windowHours=9999`)).status).toBe(400);

      // 2. POST /api/telemetry/sync — syncs to pool.json, reloads live gw.accounts, updates lastPoolStamp
      const syncRes = await fetch(`${gw.url}/api/telemetry/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ discoverNewAccounts: true }),
      });
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as {
        addedAccountIds: string[];
        totalPoolAccounts: number;
        accounts: Array<{ id: string; configDir?: string }>;
      };
      expect(syncJson.addedAccountIds).toEqual(
        expect.arrayContaining(["antigravity-host", "claude-max-work", "ollama-local"]),
      );
      expect(syncJson.totalPoolAccounts).toBe(3);
      expect(syncJson.accounts.every((a) => a.configDir === undefined)).toBe(true);
      expect(gw.accounts.map((a) => a.id)).toEqual(
        expect.arrayContaining(["antigravity-host", "claude-max-work", "ollama-local"]),
      );
      expect(store.loadPool()).toHaveLength(3);

      // Preserves existing object reference & operator disabled health across re-sync
      const claudeLive = gw.accounts.find((a) => a.id === "claude-max-work");
      if (!claudeLive) throw new Error("expected claude-max-work");
      expect(
        (
          await fetch(`${gw.url}/api/pool/accounts/claude-max-work`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ enabled: false }),
          })
        ).status,
      ).toBe(200);
      expect(claudeLive.health).toBe("disabled");

      const sync2Res = await fetch(`${gw.url}/api/telemetry/sync`, { method: "POST" });
      expect(sync2Res.status).toBe(200);
      expect(gw.accounts.find((a) => a.id === "claude-max-work")).toBe(claudeLive);
      expect(claudeLive.health).toBe("disabled");

      // 3. GET /api/usage — combines local telemetry + spillover ledger
      const usageRes = await fetch(`${gw.url}/api/usage`);
      expect(usageRes.status).toBe(200);
      const usageJson = (await usageRes.json()) as {
        windowHours: number;
        totals: {
          inputTokens: number;
          outputTokens: number;
          localEstimatedCostUsd: number;
          ledgerTotalTokens: number;
          estimatedRescuedSpilloverUsd: number;
        };
        byProvider: Array<{ provider: string; ledgerTokens: number; estimatedCostUsd: number }>;
        byModel: Array<{ model: string }>;
        liveQuotas: Array<{ accountId: string }>;
        activeSessions: Array<{ sessionId: string }>;
      };
      expect(usageJson.windowHours).toBe(24);
      expect(usageJson.totals.inputTokens).toBe(200_000);
      expect(usageJson.totals.outputTokens).toBe(30_000);
      expect(usageJson.totals.localEstimatedCostUsd).toBeCloseTo(2.37, 4);
      expect(usageJson.totals.ledgerTotalTokens).toBe(7_000);
      expect(usageJson.totals.estimatedRescuedSpilloverUsd).toBeCloseTo(0.042, 4);
      expect(usageJson.byProvider.some((p) => p.provider === "antigravity")).toBe(true);
      expect(usageJson.byModel).toHaveLength(2);
      expect(usageJson.liveQuotas).toHaveLength(3);
      expect(usageJson.activeSessions).toHaveLength(2);

      // 4. GET /api/infra — 15s cache + ?refresh=1 bypass
      const inf1 = await fetch(`${gw.url}/api/infra`);
      expect(inf1.status).toBe(200);
      const inf1Json = (await inf1.json()) as HostInfraHealthSnapshot;
      expect(inf1Json.overallStatus).toBe("ok");
      expect(inf1Json.checks.some((c) => c.name === "cli:agy")).toBe(true);
      expect(inf1Json.checks.some((c) => c.name === "agswitch")).toBe(true);
      expect(inf1Json.checks.some((c) => c.name === "work-radar")).toBe(true);
      expect(inf1Json.checks.some((c) => c.name === "agent-sync")).toBe(true);
      expect(infraCalls).toBe(1);

      clockMs += 10_000;
      expect((await fetch(`${gw.url}/api/infra`)).status).toBe(200);
      expect(infraCalls).toBe(1);

      expect((await fetch(`${gw.url}/api/infra?refresh=1`)).status).toBe(200);
      expect(infraCalls).toBe(2);

      clockMs += 16_000;
      expect((await fetch(`${gw.url}/api/infra`)).status).toBe(200);
      expect(infraCalls).toBe(3);
    } finally {
      await gw.close();
    }

    // 5. Auth + Admin Token privilege separation on /api/telemetry/*, /api/usage, /api/infra
    const authToken = "d".repeat(64);
    const adminToken = "e".repeat(64);

    // 5a. authToken only (cli_only): reads need authToken, POST /api/telemetry/sync returns 403
    const gwAuthOnly = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      authToken,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(NOW),
      collectHostInfraHealthFn: async () => makeMockInfraSnapshot(NOW),
    });
    try {
      for (const route of ["/api/telemetry/local", "/api/usage", "/api/infra"]) {
        expect((await fetch(`${gwAuthOnly.url}${route}`)).status).toBe(401);
        expect(
          (
            await fetch(`${gwAuthOnly.url}${route}`, {
              headers: { authorization: `Bearer ${authToken}` },
            })
          ).status,
        ).toBe(200);
      }
      expect((await fetch(`${gwAuthOnly.url}/api/telemetry/sync`, { method: "POST" })).status).toBe(
        401,
      );
      expect(
        (
          await fetch(`${gwAuthOnly.url}/api/telemetry/sync`, {
            method: "POST",
            headers: { authorization: `Bearer ${authToken}` },
          })
        ).status,
      ).toBe(403);
    } finally {
      await gwAuthOnly.close();
    }

    // 5b. authToken + distinct adminToken -> sync requires X-Headrace-Admin-Token
    const gwAdmin = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      authToken,
      adminToken,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(NOW),
      collectHostInfraHealthFn: async () => makeMockInfraSnapshot(NOW),
    });
    try {
      expect(
        (
          await fetch(`${gwAdmin.url}/api/telemetry/sync`, {
            method: "POST",
            headers: { authorization: `Bearer ${authToken}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${gwAdmin.url}/api/telemetry/sync`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${authToken}`,
              "x-headrace-admin-token": "wrong-admin-token",
            },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${gwAdmin.url}/api/telemetry/sync`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${authToken}`,
              "x-headrace-admin-token": adminToken,
            },
          })
        ).status,
      ).toBe(200);
    } finally {
      await gwAdmin.close();
    }
  });

  it("orchestrates /api/swarms dryRun, live fanout+SSE replay/close, cancellation, MAX_ACTIVE_SWARMS=4 cap, gw.close() abort, and admin gates", async () => {
    const home = makeTempHome("headrace-v09-swarm-");
    const pool = makeMockPoolForSwarms(NOW);
    const mock = new MockProviderAdapter();
    const origStream = mock.completeStream.bind(mock);

    let blockSwarms = false;
    let abortedSignals = 0;
    const heldResolvers: Array<() => void> = [];

    mock.completeStream = async (account, request, callbacks, signal) => {
      if (blockSwarms) {
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            abortedSignals += 1;
            resolve();
          };
          if (signal?.aborted) {
            abortedSignals += 1;
            resolve();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
          heldResolvers.push(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        if (signal?.aborted) {
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: request.model,
              aborted: true,
              message: "Aborted by caller.",
            },
          };
        }
      }
      return origStream(account, request, callbacks, signal);
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: pool,
      adapters: new AdapterRegistry([mock]),
      nowMs: () => NOW,
    });

    try {
      // 1. Input validation & host path rejection
      for (const badBody of [
        { goal: "" },
        { goal: "test", topology: "mesh" },
        { goal: "test", maxParallel: 99 },
        { goal: "test", swarmId: "../escape" },
        { goal: "test", swarmId: "__proto__" },
        { goal: "test", cwd: "/Users/alice/repo" },
        { goal: "test", workspacePath: "/Users/alice/repo" },
      ]) {
        const res = await fetch(`${gw.url}/api/swarms`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(badBody),
        });
        expect(res.status).toBe(400);
      }

      expect((await fetch(`${gw.url}/api/swarms/nonexistent-swarm`)).status).toBe(404);
      expect((await fetch(`${gw.url}/api/swarms/__proto__`)).status).toBe(400);
      expect((await fetch(`${gw.url}/api/swarms/nonexistent-swarm/events`)).status).toBe(404);
      expect(
        (await fetch(`${gw.url}/api/swarms/nonexistent-swarm/cancel`, { method: "POST" })).status,
      ).toBe(404);

      // 2. Dry-run fanout swarm -> 200 with plan, zero adapter executions
      const dryRes = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          goal: "Compare locking strategies for auth refresh",
          topology: "fanout",
          fanoutCount: 3,
          crossFamily: true,
          dryRun: true,
        }),
      });
      expect(dryRes.status).toBe(200);
      const dryJson = (await dryRes.json()) as {
        swarmId: string;
        dryRun: boolean;
        plan: { workers: unknown[]; modelFamilies: string[]; synthesizer?: { workerId: string } };
      };
      expect(dryJson.dryRun).toBe(true);
      expect(dryJson.plan.workers).toHaveLength(3);
      expect(dryJson.plan.modelFamilies.length).toBeGreaterThanOrEqual(2);
      expect(dryJson.plan.synthesizer).toBeDefined();

      // 3. Live fanout swarm + SSE stream + replay + GET /api/swarms + GET /api/swarms/:id
      const liveRes = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          swarmId: "live-fanout-1",
          goal: "Design zero-downtime token rotation",
          topology: "fanout",
          fanoutCount: 2,
          maxParallel: 2,
          crossFamily: true,
          runSynthesizer: true,
        }),
      });
      expect(liveRes.status).toBe(202);
      const liveJson = (await liveRes.json()) as { swarmId: string; eventsUrl: string };
      expect(liveJson.swarmId).toBe("live-fanout-1");
      expect(liveJson.eventsUrl).toBe("/api/swarms/live-fanout-1/events");

      // Stream SSE events until clean server close
      const sseRes = await fetch(`${gw.url}${liveJson.eventsUrl}`);
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await sseRes.text();
      expect(sseText).toContain("event: swarm_started");
      expect(sseText).toContain("event: worker_completed");
      expect(sseText).toContain("event: synthesizer_completed");
      expect(sseText).toContain("event: swarm_completed");
      expect(sseText).toContain("event: swarm_snapshot");

      // Duplicate swarmId returns 409
      const dupRes = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          swarmId: "live-fanout-1",
          goal: "Duplicate",
          topology: "fanout",
        }),
      });
      expect(dupRes.status).toBe(409);

      // Reconnecting with Last-Event-ID skips earlier events and cleanly closes with snapshot
      const replayRes = await fetch(`${gw.url}${liveJson.eventsUrl}`, {
        headers: { "last-event-id": "999" },
      });
      expect(replayRes.status).toBe(200);
      const replayText = await replayRes.text();
      expect(replayText).not.toContain("event: swarm_started");
      expect(replayText).toContain("event: swarm_snapshot");

      // GET /api/swarms lists the completed swarm
      const listRes = await fetch(`${gw.url}/api/swarms`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        activeCount: number;
        maxActiveSwarms: number;
        swarms: Array<{ swarmId: string; status: string; hasSynthesis: boolean }>;
      };
      expect(listJson.maxActiveSwarms).toBe(4);
      expect(
        listJson.swarms.some((s) => s.swarmId === "live-fanout-1" && s.status === "completed"),
      ).toBe(true);

      // GET /api/swarms/:id returns full SwarmRunRecord
      const detailRes = await fetch(`${gw.url}/api/swarms/live-fanout-1`);
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        swarmId: string;
        status: string;
        results: Array<{ status: string }>;
        synthesis?: { output?: string };
      };
      expect(detailJson.status).toBe("completed");
      expect(detailJson.results).toHaveLength(2);
      expect(detailJson.synthesis?.output).toBeTruthy();

      // 3b. Live DAG topology swarm streams SSE events and completes cleanly
      const dagLiveRes = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          swarmId: "live-dag-1",
          goal: "Ship auth token rotation backend service",
          topology: "dag",
          packId: "backend-cicd",
          maxParallel: 2,
        }),
      });
      expect(dagLiveRes.status).toBe(202);
      const dagSseText = await fetch(`${gw.url}/api/swarms/live-dag-1/events`).then((r) =>
        r.text(),
      );
      expect(dagSseText).toContain("event: swarm_started");
      expect(dagSseText).toContain("event: wave_started");
      expect(dagSseText).toContain("event: worker_completed");
      expect(dagSseText).toContain("event: swarm_completed");
      expect(dagSseText).toContain("event: swarm_snapshot");

      // 4. MAX_ACTIVE_SWARMS (4) cap, live cancel, and gw.close() clean abort!
      blockSwarms = true;
      const activeIds: string[] = [];
      for (let i = 1; i <= 4; i += 1) {
        const r = await fetch(`${gw.url}/api/swarms`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            swarmId: `blocked-swarm-${i}`,
            goal: `Long task ${i}`,
            topology: "fanout",
            fanoutCount: 1,
            runSynthesizer: false,
          }),
        });
        expect(r.status).toBe(202);
        activeIds.push(`blocked-swarm-${i}`);
      }

      // 5th concurrent live swarm returns 429
      const fifth = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          swarmId: "blocked-swarm-5",
          goal: "Should hit cap",
          topology: "fanout",
          fanoutCount: 1,
        }),
      });
      expect(fifth.status).toBe(429);

      // Cancel blocked-swarm-1 cleanly and verify SSE receives swarm_cancelled
      const cancelSsePromise = fetch(`${gw.url}/api/swarms/blocked-swarm-1/events`).then((r) =>
        r.text(),
      );
      await new Promise((r) => setTimeout(r, 25));
      const cancelRes = await fetch(`${gw.url}/api/swarms/blocked-swarm-1/cancel`, {
        method: "POST",
      });
      expect(cancelRes.status).toBe(200);
      const cancelJson = (await cancelRes.json()) as { cancelled: boolean };
      expect(cancelJson.cancelled).toBe(true);

      const cancelSseText = await cancelSsePromise;
      expect(cancelSseText).toContain("event: swarm_cancelled");
      expect(cancelSseText).toContain("event: swarm_snapshot");

      // Remaining 3 active swarms are aborted cleanly on gw.close()!
      await gw.close();
      expect(abortedSignals).toBeGreaterThanOrEqual(4);
    } finally {
      blockSwarms = false;
      for (const fn of heldResolvers) fn();
      await gw.close();
    }

    // 5. Auth & Admin gating on /api/swarms (dryRun allowed with authToken; live & cancel require adminToken)
    const authToken = "f".repeat(64);
    const adminToken = "9".repeat(64);
    const gwAuthOnly = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makeMockPoolForSwarms(NOW),
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      authToken,
      nowMs: () => NOW,
    });
    try {
      expect((await fetch(`${gwAuthOnly.url}/api/swarms`)).status).toBe(401);
      expect(
        (
          await fetch(`${gwAuthOnly.url}/api/swarms`, {
            headers: { authorization: `Bearer ${authToken}` },
          })
        ).status,
      ).toBe(200);

      // dryRun allowed with authToken alone
      expect(
        (
          await fetch(`${gwAuthOnly.url}/api/swarms`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({
              goal: "Dry run with authToken",
              topology: "pipeline",
              dryRun: true,
            }),
          })
        ).status,
      ).toBe(200);

      // Live run & cancel blocked (403) in cli_only mode (authToken without adminToken)
      expect(
        (
          await fetch(`${gwAuthOnly.url}/api/swarms`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({ goal: "Live blocked without admin", topology: "fanout" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${gwAuthOnly.url}/api/swarms/live-fanout-1/cancel`, {
            method: "POST",
            headers: { authorization: `Bearer ${authToken}` },
          })
        ).status,
      ).toBe(403);
    } finally {
      await gwAuthOnly.close();
    }

    const gwAdmin = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makeMockPoolForSwarms(NOW),
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      authToken,
      adminToken,
      nowMs: () => NOW,
    });
    try {
      // Missing admin token -> 403
      expect(
        (
          await fetch(`${gwAdmin.url}/api/swarms`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({ goal: "Needs admin", topology: "fanout", fanoutCount: 1 }),
          })
        ).status,
      ).toBe(403);

      // With valid admin token -> 202
      const okLive = await fetch(`${gwAdmin.url}/api/swarms`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
        },
        body: JSON.stringify({
          swarmId: "admin-live-1",
          goal: "Authorized live pipeline",
          topology: "pipeline",
          stages: [{ role: "architect", title: "Design" }],
        }),
      });
      expect(okLive.status).toBe(202);
      // Wait for SSE completion so cleanup finishes cleanly
      await fetch(`${gwAdmin.url}/api/swarms/admin-live-1/events`, {
        headers: { authorization: `Bearer ${authToken}` },
      }).then((r) => r.text());
    } finally {
      await gwAdmin.close();
    }
  });

  it("exposes 24 MCP tools including headrace_local_telemetry, headrace_infra_health, headrace_swarm_start, and headrace_swarm_status", async () => {
    const home = makeTempHome("headrace-v09-mcp-");
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makeMockPoolForSwarms(NOW),
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(NOW),
      collectHostInfraHealthFn: async () => makeMockInfraSnapshot(NOW),
    });

    const callMcp = async (id: number, method: string, params?: Record<string, unknown>) =>
      (await (
        await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
        })
      ).json()) as {
        result?: { tools?: Array<{ name: string }>; structuredContent?: Record<string, unknown> };
        error?: { code: number; message: string };
      };

    try {
      const listed = await callMcp(1, "tools/list");
      expect(listed.result?.tools).toHaveLength(24);
      const names = new Set((listed.result?.tools ?? []).map((t) => t.name));
      expect(names.has("headrace_local_telemetry")).toBe(true);
      expect(names.has("headrace_infra_health")).toBe(true);
      expect(names.has("headrace_swarm_start")).toBe(true);
      expect(names.has("headrace_swarm_status")).toBe(true);

      // 1. headrace_local_telemetry (scrubbed + spilloverSavings)
      const telRes = await callMcp(2, "tools/call", {
        name: "headrace_local_telemetry",
        arguments: { refresh: true },
      });
      const telContent = telRes.result?.structuredContent as {
        providers: Array<{ configDir?: string }>;
        spilloverSavings: { entryCount: number };
      };
      expect(telContent.providers).toHaveLength(3);
      expect(telContent.providers.every((p) => p.configDir === undefined)).toBe(true);
      expect(JSON.stringify(telContent)).not.toContain("alice@example.com");
      expect(typeof telContent.spilloverSavings.entryCount).toBe("number");

      // 2. headrace_infra_health
      const infraRes = await callMcp(3, "tools/call", {
        name: "headrace_infra_health",
        arguments: { refresh: true },
      });
      const infraContent = infraRes.result?.structuredContent as HostInfraHealthSnapshot;
      expect(infraContent.overallStatus).toBe("ok");
      expect(infraContent.checks.some((c) => c.name === "cli:agy")).toBe(true);

      // 3. headrace_swarm_start (dryRun + live + host-path rejection)
      const badPathSwarm = await callMcp(4, "tools/call", {
        name: "headrace_swarm_start",
        arguments: { goal: "Bad path", cwd: "/Users/alice/repo" },
      });
      expect(badPathSwarm.error?.code).toBe(-32602);

      const drySwarm = await callMcp(5, "tools/call", {
        name: "headrace_swarm_start",
        arguments: {
          goal: "Dry run DAG swarm via MCP",
          topology: "dag",
          packId: "backend-cicd",
          dryRun: true,
        },
      });
      const dryContent = drySwarm.result?.structuredContent as {
        swarmId: string;
        dryRun: boolean;
        plan: { topology: string; workers: unknown[] };
      };
      expect(dryContent.dryRun).toBe(true);
      expect(dryContent.plan.topology).toBe("dag");
      expect(dryContent.plan.workers.length).toBeGreaterThan(0);

      const liveSwarm = await callMcp(6, "tools/call", {
        name: "headrace_swarm_start",
        arguments: {
          goal: "Live fanout swarm via MCP",
          topology: "fanout",
          fanoutCount: 2,
          crossFamily: true,
          runSynthesizer: false,
          dryRun: false,
        },
      });
      const liveContent = liveSwarm.result?.structuredContent as { swarmId: string };
      expect(liveContent.swarmId).toMatch(/^swarm-/);

      // Wait for completion via SSE
      await fetch(`${gw.url}/api/swarms/${encodeURIComponent(liveContent.swarmId)}/events`).then(
        (r) => r.text(),
      );

      // 4. headrace_swarm_status (by ID, list all, invalid ID, unknown ID)
      const statusById = await callMcp(7, "tools/call", {
        name: "headrace_swarm_status",
        arguments: { swarmId: liveContent.swarmId },
      });
      const statusContent = statusById.result?.structuredContent as {
        swarmId: string;
        status: string;
        results: unknown[];
      };
      expect(statusContent.swarmId).toBe(liveContent.swarmId);
      expect(statusContent.status).toBe("completed");
      expect(statusContent.results).toHaveLength(2);

      const statusList = await callMcp(8, "tools/call", {
        name: "headrace_swarm_status",
        arguments: { limit: 10 },
      });
      const listContent = statusList.result?.structuredContent as {
        swarms: Array<{ swarmId: string }>;
      };
      expect(listContent.swarms.some((s) => s.swarmId === liveContent.swarmId)).toBe(true);

      const badId = await callMcp(9, "tools/call", {
        name: "headrace_swarm_status",
        arguments: { swarmId: "../bad" },
      });
      expect(badId.error?.code).toBe(-32602);

      const missingId = await callMcp(10, "tools/call", {
        name: "headrace_swarm_status",
        arguments: { swarmId: "does-not-exist" },
      });
      expect(missingId.error?.code).toBe(-32602);
    } finally {
      await gw.close();
    }

    // 5. Authenticated MCP without adminToken allows dryRun swarm start but gates live swarm start
    const authToken = "7".repeat(64);
    const authGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makeMockPoolForSwarms(NOW),
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      authToken,
      nowMs: () => NOW,
    });
    try {
      const mcpDry = (await (
        await fetch(`${authGw.url}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: {
              name: "headrace_swarm_start",
              arguments: { goal: "Dry run under authToken", topology: "fanout", dryRun: true },
            },
          }),
        })
      ).json()) as { result?: { structuredContent?: { dryRun: boolean } } };
      expect(mcpDry.result?.structuredContent?.dryRun).toBe(true);

      const mcpLiveBlocked = (await (
        await fetch(`${authGw.url}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 12,
            method: "tools/call",
            params: {
              name: "headrace_swarm_start",
              arguments: {
                goal: "Live blocked without adminToken",
                topology: "fanout",
                dryRun: false,
              },
            },
          }),
        })
      ).json()) as { error?: { code: number; message: string } };
      expect(mcpLiveBlocked.error?.code).toBe(-32000);
      expect(mcpLiveBlocked.error?.message).toMatch(/adminToken/i);
    } finally {
      await authGw.close();
    }
  });

  it("renders a zero-innerHTML Unified Cockpit Dashboard and enforces node:vm DOM rendering, SSE streaming, and Lock race guards", async () => {
    const html = renderDashboardHtml();

    // Strict security invariants
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("outerHTML");
    expect(html).not.toContain("insertAdjacentHTML");
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("sessionStorage");
    expect(html).not.toContain("document.cookie");

    // Required Cockpit sections & options present
    expect(html).toContain('id="infra-health-strip"');
    expect(html).toContain('id="telemetry-grid"');
    expect(html).toContain('id="sync-telemetry-btn"');
    expect(html).toContain('id="usage-kpis"');
    expect(html).toContain('id="usage-table-wrap"');
    expect(html).toContain('id="active-sessions-list"');
    expect(html).toContain('id="swarm-goal"');
    expect(html).toContain('id="swarm-topology"');
    expect(html).toContain('id="swarm-launch-btn"');
    expect(html).toContain('id="swarm-cancel-btn"');
    expect(html).toContain('id="swarm-workers-grid"');
    expect(html).toContain('id="swarm-synthesis-out"');
    expect(html).toContain('<option value="antigravity">antigravity</option>');
    expect(html).toContain('<option value="agy_cli">agy_cli</option>');
    expect(html).toContain('<option value="ollama">ollama</option>');
    expect(html).toContain("MCP Config (24 Tools)");

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(
      () => new vm.Script(scriptMatch?.[1] ?? "", { filename: "cockpit-dashboard.js" }),
    ).not.toThrow();

    // Behavioral node:vm DOM + SSE + Lock-Race Harness
    interface MockEl {
      id: string;
      tag: string;
      className: string;
      title: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      style: Record<string, string>;
      options: MockEl[];
      children: MockEl[];
      childElementCount: number;
      listeners: Record<string, Array<(ev: unknown) => void>>;
      append: (...nodes: MockEl[]) => void;
      replaceChildren: () => void;
      addEventListener: (ev: string, fn: (e: unknown) => void) => void;
      remove: () => void;
    }

    const elements = new Map<string, MockEl>();
    const makeEl = (tag = "div", id = ""): MockEl => {
      const node: MockEl = {
        id,
        tag,
        className: "",
        title: "",
        value: "",
        checked: false,
        disabled: false,
        textContent: "",
        style: {},
        options: [],
        children: [],
        get childElementCount() {
          return this.children.length;
        },
        listeners: {},
        append(...nodes: MockEl[]) {
          this.children.push(...nodes);
          this.options.push(...nodes);
        },
        replaceChildren() {
          this.children.length = 0;
          this.options.length = 0;
        },
        addEventListener(ev: string, fn: (e: unknown) => void) {
          this.listeners[ev] ??= [];
          this.listeners[ev].push(fn);
        },
        remove() {},
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);
    const collectText = (node: MockEl): string =>
      [node.textContent, ...node.children.map(collectText)].filter(Boolean).join(" | ");

    // Pre-seed interactive control defaults matching HTML
    getEl("chat-model").value = "auto";
    getEl("connect-target").value = "mcp";
    getEl("route-class").value = "backend_implementation";
    getEl("route-preset").value = "balanced";
    getEl("route-weight").value = "medium";
    getEl("compose-goal").value = "Ship feature";
    getEl("hive-workspace").value = "default-workspace";
    getEl("hive-scope").value = "all";
    getEl("hive-trust").value = "private";
    getEl("swarm-goal").value = "Audit dual-pool failover across models";
    getEl("swarm-topology").value = "fanout";
    getEl("swarm-preset").value = "balanced";
    getEl("swarm-parallel").value = "2";
    getEl("swarm-cross-family").checked = true;
    getEl("swarm-dry-run").checked = false;

    const telSnap = makeMockTelemetrySnapshot(NOW);
    const infraSnap = makeMockInfraSnapshot(NOW);
    const syncResolvers: Array<() => void> = [];
    let capturedSwarmStreamSignal: AbortSignal | undefined;
    let holdSwarmSse = false;

    const encoder = new TextEncoder();
    const makeSseBody = (chunks: string[], signal?: AbortSignal) => {
      let idx = 0;
      return {
        getReader() {
          return {
            async read() {
              if (holdSwarmSse && idx === 1) {
                await new Promise<void>((resolve, reject) => {
                  signal?.addEventListener(
                    "abort",
                    () => {
                      const err = new Error("Aborted");
                      err.name = "AbortError";
                      reject(err);
                    },
                    { once: true },
                  );
                });
              }
              if (idx >= chunks.length) return { done: true, value: undefined };
              const chunk = chunks[idx];
              idx += 1;
              return { done: false, value: encoder.encode(chunk) };
            },
            async cancel() {},
          };
        },
      };
    };

    const mockFetch = async (url: string, init?: { method?: string; signal?: AbortSignal }) => {
      const okJson = (data: unknown) => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => data,
      });
      if (url === "/api/pool/status") {
        return okJson({
          poolAdminMode: "open_loopback",
          summary: {
            totalAccounts: 1,
            healthyAccounts: 1,
            throttledAccounts: 0,
            authExpiredAccounts: 0,
            urgentDrainAccounts: [],
          },
          authDiagnostics: [],
          accounts: [
            {
              account: {
                id: "antigravity-host",
                label: "Antigravity (Host)",
                provider: "antigravity",
                planName: "antigravity-pro",
                billingKind: "subscription",
                effortCap: "high",
                quotaPools: {
                  gemini: { label: "Gemini Models" },
                  "3p": { label: "Claude and GPT" },
                },
                models: ["gemini-4-neon-high", "claude-4-6-sonnet"],
                health: "healthy",
                quota: { windows: [] },
              },
              spilloverUrgency: 0.4,
              windowUrgencies: [
                {
                  kind: "weekly",
                  poolId: "gemini",
                  remainingFraction: 0.9,
                  timeToResetMs: 48 * 3_600_000,
                  paceRatio: 1.5,
                  riskLevel: "normal",
                },
                {
                  kind: "burst_5h",
                  poolId: "3p",
                  remainingFraction: 0.45,
                  timeToResetMs: 2 * 3_600_000,
                  paceRatio: 1.1,
                  riskLevel: "normal",
                },
              ],
            },
          ],
          hive: { activeBlackboardCount: 0, activeMemoryCount: 0, workspaces: [] },
        });
      }
      if (url === "/api/savings") {
        return okJson({ estimatedRescuedSpilloverUsd: 1.25 });
      }
      if (url === "/api/routing/reservations") {
        return okJson({ activeCount: 0, reservations: {} });
      }
      if (url === "/api/savings/audit") {
        return okJson({ valid: true, checkedCount: 1, anomalyCount: 0 });
      }
      if (url === "/api/host/headroom") {
        return okJson({
          snapshot: {
            memoryFreePercent: 55,
            freeMemMb: 18000,
            totalMemMb: 32768,
            cpuCount: 12,
            loadAvg1m: 1.5,
          },
          evaluation: { admitted: true, reasons: [] },
        });
      }
      if (url.startsWith("/api/savings/series")) {
        return okJson({ buckets: [] });
      }
      if (url === "/v1/models") {
        return okJson({ data: [{ id: "auto", owned_by: "headrace" }] });
      }
      if (url === "/api/runs") {
        return okJson({ runs: [] });
      }
      if (url.startsWith("/api/infra")) {
        return okJson(infraSnap);
      }
      if (url.startsWith("/api/telemetry/local")) {
        return okJson(telSnap);
      }
      if (url === "/api/telemetry/sync" && init?.method === "POST") {
        return new Promise((resolve) => {
          syncResolvers.push(() =>
            resolve(
              okJson({
                syncedAt: new Date(NOW).toISOString(),
                addedAccountIds: ["antigravity-host"],
                updatedAccountIds: [],
                skippedAccountIds: [],
                totalPoolAccounts: 1,
                accounts: [],
              }),
            ),
          );
        });
      }
      if (url.startsWith("/api/usage")) {
        return okJson({
          capturedAt: new Date(NOW).toISOString(),
          windowHours: 24,
          totals: {
            totalLocalTokens: 275_000,
            localEstimatedCostUsd: 2.37,
            estimatedRescuedSpilloverUsd: 0.42,
            estimatedAvoidedPaygUsd: 1.2,
          },
          byModel: telSnap.usageByModel,
          activeSessions: telSnap.activeSessions,
          stalledSessions: telSnap.stalledSessions,
        });
      }
      if (url.startsWith("/api/swarms?limit")) {
        return okJson({ activeCount: 0, maxActiveSwarms: 4, swarms: [] });
      }
      if (url === "/api/swarms" && init?.method === "POST") {
        return {
          ok: true,
          status: 202,
          headers: new Headers(),
          json: async () => ({
            swarmId: "vm-swarm-1",
            dryRun: false,
            status: "pending",
            record: {
              swarmId: "vm-swarm-1",
              status: "running",
              results: [
                {
                  workerId: "worker-1",
                  role: "researcher",
                  title: "Analysis #1",
                  status: "pending",
                },
              ],
            },
          }),
        };
      }
      if (url === "/api/swarms/vm-swarm-1/events") {
        capturedSwarmStreamSignal = init?.signal;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "text/event-stream" }),
          body: makeSseBody(
            [
              `event: worker_routed\ndata: ${JSON.stringify({ kind: "worker_routed", workerId: "worker-1", role: "researcher", accountId: "antigravity-host", modelId: "gemini-4-neon-high", message: "Routed", data: { family: "google", poolId: "gemini" } })}\n\n`,
              `event: worker_failover\ndata: ${JSON.stringify({ kind: "worker_failover", workerId: "worker-1", message: "Spilled over from 3p -> gemini" })}\n\n`,
              `event: worker_output\ndata: ${JSON.stringify({ kind: "worker_output", workerId: "worker-1", message: "Hello", data: { delta: "Streamed finding" } })}\n\n`,
              `event: swarm_completed\ndata: ${JSON.stringify({ kind: "swarm_completed", message: "Done" })}\n\n`,
              `event: swarm_snapshot\ndata: ${JSON.stringify({ swarmId: "vm-swarm-1", status: "completed", results: [{ workerId: "worker-1", role: "researcher", title: "Analysis #1", status: "completed", accountId: "antigravity-host", modelId: "gemini-4-neon-high", family: "google", attempts: 2, output: "Streamed finding" }], synthesis: { workerId: "synthesizer", role: "synthesizer", title: "Judge", status: "completed", modelId: "claude-sonnet-4-6", family: "anthropic", attempts: 1, output: "Unified Final Synthesis" } })}\n\n`,
            ],
            init?.signal,
          ),
        };
      }
      if (url === "/api/route/explain") {
        return okJson({ explanation: "ok", rankedCandidates: [], disqualified: [] });
      }
      if (url === "/api/compose") {
        return okJson({
          packName: "Backend",
          packId: "backend-cicd",
          inventory: { hasCrossFamilyDiversity: true },
          nodes: [],
        });
      }
      if (url === "/v1/hive/memory/query") {
        return okJson({
          summary: {
            workspaceId: "default-workspace",
            activeBlackboardCount: 0,
            activeMemoryCount: 0,
            verifiedCount: 0,
            quarantinedCount: 0,
            potentiallyStaleCount: 0,
          },
          hits: [],
        });
      }
      if (url.startsWith("/v1/hive/signals")) {
        return okJson({ activePeerLeases: [], latestSeq: 0, signals: [], cursor: 0 });
      }
      return okJson({});
    };

    const ctx = vm.createContext({
      document: {
        getElementById: getEl,
        createElement: (tag: string) => makeEl(tag),
        body: makeEl("body", "body"),
      },
      window: { location: { origin: "http://127.0.0.1:7842" } },
      navigator: {},
      fetch: mockFetch,
      AbortController,
      TextDecoder,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      console,
    });

    vm.runInContext(scriptMatch?.[1] ?? "", ctx);
    await new Promise((r) => setTimeout(r, 40));

    // Verify all Cockpit panels rendered via safe DOM APIs
    expect(collectText(getEl("infra-health-strip"))).toContain("INFRA OK");
    expect(collectText(getEl("infra-health-strip"))).toContain("agy: ok");
    expect(collectText(getEl("infra-health-strip"))).toContain("work-radar: ok");
    expect(collectText(getEl("telemetry-grid"))).toContain("gemini · Gemini Models");
    expect(collectText(getEl("telemetry-grid"))).toContain("3p · Claude and GPT models");
    expect(collectText(getEl("telemetry-grid"))).toContain("VRAM");
    expect(collectText(getEl("usage-kpis"))).toContain("$2.37");
    expect(collectText(getEl("usage-table-wrap"))).toContain("gemini-4-neon-high");
    expect(collectText(getEl("active-sessions-list"))).toContain("STALLED (codex)");
    expect(collectText(getEl("pool-list"))).toContain("Pool: gemini (Gemini Models)");
    expect(collectText(getEl("pool-list"))).toContain("Pool: 3p (Claude and GPT)");

    // Launch live swarm & verify SSE updates worker cards + failover badge + synthesis output
    getEl("swarm-launch-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 40));
    expect(collectText(getEl("swarm-workers-grid"))).toContain("gemini-4-neon-high");
    expect(collectText(getEl("swarm-workers-grid"))).toContain("failover x1");
    expect(getEl("swarm-synthesis-out").textContent).toContain("Unified Final Synthesis");
    expect(getEl("swarm-launch-btn").disabled).toBe(false);
    expect(getEl("swarm-cancel-btn").disabled).toBe(true);

    // Lock-race test: hold live SSE stream & pending syncLocalSubscriptions, then Lock!
    holdSwarmSse = true;
    getEl("swarm-goal").value = "Sensitive prompt in flight";
    getEl("swarm-launch-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 25));
    expect(capturedSwarmStreamSignal?.aborted).toBe(false);

    // Trigger Session 1 syncLocalSubscriptions
    getEl("sync-telemetry-btn").listeners.click?.[0]?.({});
    expect(getEl("sync-telemetry-btn").disabled).toBe(true);
    expect(getEl("sync-telemetry-btn").textContent).toBe("Syncing...");

    // Click Lock Session mid-stream + mid-sync
    getEl("lock-gateway-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 25));

    // Stream aborted, all views & drafts wiped, buttons reset cleanly
    expect(capturedSwarmStreamSignal?.aborted).toBe(true);
    expect(getEl("swarm-goal").value).toBe("");
    expect(getEl("telemetry-grid").children).toHaveLength(0);
    expect(getEl("infra-health-strip").children).toHaveLength(0);
    expect(getEl("usage-kpis").children).toHaveLength(0);
    expect(getEl("swarm-workers-grid").children).toHaveLength(0);
    expect(getEl("swarm-synthesis-out").textContent).toBe("");
    expect(getEl("sync-telemetry-btn").disabled).toBe(false);
    expect(getEl("swarm-launch-btn").disabled).toBe(false);
    expect(getEl("swarm-cancel-btn").disabled).toBe(true);

    // Start Session 2 sync, then resolve stale Session 1 sync: Session 2 button MUST STAY disabled!
    getEl("sync-telemetry-btn").listeners.click?.[0]?.({});
    expect(getEl("sync-telemetry-btn").disabled).toBe(true);
    expect(syncResolvers).toHaveLength(2);
    syncResolvers[0]?.();
    await new Promise((r) => setTimeout(r, 25));
    expect(getEl("sync-telemetry-btn").disabled).toBe(true);
    expect(getEl("sync-telemetry-btn").textContent).toBe("Syncing...");
    // Now resolve Session 2 sync -> button recovers cleanly
    syncResolvers[1]?.();
    await new Promise((r) => setTimeout(r, 25));
    expect(getEl("sync-telemetry-btn").disabled).toBe(false);
    expect(getEl("sync-telemetry-btn").textContent).toBe("Sync Local Subscriptions");
  });

  it("redacts proxySocketPath on dag dryRun, scrubs /api/infra paths, handles dual-pool /v1 failover, honors swarm body.models, preserves SSE terminal events, and preserves live failovers during /api/telemetry/sync", async () => {
    const home = makeTempHome("headrace-v09-hardening-");
    const store = new HeadraceStore(home);
    store.initDirs();

    const hourMs = 3_600_000;
    const agyAcc: AccountRecord = {
      id: "agy-dual-gw",
      label: "Antigravity Dual",
      provider: "antigravity",
      planName: "ultra",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      useHostHome: false,
      vaultDir: "agy-dual-gw",
      quotaPools: {
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
      },
      models: ["claude-opus-5-5-high", "gemini-4-neon-xhigh"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(NOW).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.85,
            windowDurationMs: 5 * hourMs,
            resetsAt: new Date(NOW + 3 * hourMs).toISOString(),
            capturedAt: new Date(NOW).toISOString(),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.85,
            windowDurationMs: 5 * hourMs,
            resetsAt: new Date(NOW + 3 * hourMs).toISOString(),
            capturedAt: new Date(NOW).toISOString(),
          },
        ],
      },
    };
    const siblingAgy: AccountRecord = {
      ...structuredClone(agyAcc),
      id: "agy-dual-sibling",
      label: "Antigravity Sibling",
      vaultDir: "agy-dual-sibling",
    };
    store.savePool([agyAcc, siblingAgy]);

    const realHome = os.homedir();
    let burstDeltaMode = false;
    const executeDual = async (
      acc: AccountRecord,
      req: CompletionRequest,
      callbacks?: CompletionStreamCallbacks,
    ): Promise<AdapterExecutionResult> => {
      if (burstDeltaMode) {
        // Emit 64 chunks per worker across 8 workers (> 500 buffer) to verify terminal event preservation
        for (let i = 0; i < 64; i += 1) {
          callbacks?.onDelta(`c${i} `);
        }
        return {
          ok: true,
          response: {
            id: `chatcmpl_burst_${req.model}`,
            model: req.model,
            content: "burst-complete",
            finishReason: "stop",
            usage: { promptTokens: 5, completionTokens: 64, totalTokens: 69 },
          },
        };
      }
      if (req.model === "claude-opus-5-5-high") {
        return {
          ok: false,
          error: {
            accountId: acc.id,
            provider: acc.provider,
            modelId: req.model,
            httpStatus: 429,
            windowKind: "burst_5h",
            poolId: "3p",
            message: "3p pool burst limit hit",
          },
        };
      }
      const text = `completed on ${acc.id}/${req.model}`;
      callbacks?.onDelta(text);
      return {
        ok: true,
        response: {
          id: `chatcmpl_ok_${req.model}`,
          model: req.model,
          content: text,
          finishReason: "stop",
          usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 },
        },
      };
    };
    const dualAdapter: ProviderAdapter = {
      name: "dual-test-adapter",
      supports: () => true,
      complete: (acc, req) => executeDual(acc, req),
      completeStream: (acc, req, cb) => executeDual(acc, req, cb),
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      adapters: new AdapterRegistry([dualAdapter]),
      collectLocalTelemetryFn: async () => makeMockTelemetrySnapshot(),
      collectHostInfraHealthFn: async () => ({
        capturedAt: new Date(NOW).toISOString(),
        overallStatus: "error",
        checks: [
          {
            name: "agent-sync",
            category: "sync",
            status: "error",
            summary: `failed reading ${realHome}/private/repo/file.json for leak@corp.com`,
          },
        ],
      }),
      nowMs: () => NOW,
    });

    try {
      // 1. POST /api/swarms (dag + dryRun) AND MCP headrace_swarm_start (dag + dryRun) redact proxySocketPath!
      const dagDryHttp = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          goal: "Dry run DAG socket redaction",
          topology: "dag",
          dryRun: true,
          models: ["gemini-4-neon-xhigh"],
        }),
      });
      expect(dagDryHttp.status).toBe(200);
      const dagDryJson = (await dagDryHttp.json()) as {
        plan: {
          workers: Array<{ modelId?: string }>;
          composedPlan?: { nodes: Array<{ sandbox: { proxySocketPath?: string } }> };
        };
      };
      expect(dagDryJson.plan.composedPlan?.nodes.length).toBeGreaterThan(0);
      for (const node of dagDryJson.plan.composedPlan?.nodes ?? []) {
        expect(node.sandbox.proxySocketPath).toBe("broker.sock");
        expect(node.sandbox.proxySocketPath).not.toContain(home);
      }
      // Verify body.models was honored on DAG dryRun!
      expect(dagDryJson.plan.workers.every((w) => w.modelId === "gemini-4-neon-xhigh")).toBe(true);

      const mcpDagDry = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 91,
          method: "tools/call",
          params: {
            name: "headrace_swarm_start",
            arguments: { goal: "MCP DAG dryRun", topology: "dag", dryRun: true },
          },
        }),
      });
      expect(mcpDagDry.status).toBe(200);
      const mcpDagText = await mcpDagDry.text();
      expect(mcpDagText).not.toContain(home);
      expect(mcpDagText).toContain("broker.sock");

      // 2. GET /api/infra and MCP headrace_infra_health redact absolute home paths & emails!
      const infraHttp = await fetch(`${gw.url}/api/infra`);
      const infraText = await infraHttp.text();
      expect(infraText).not.toContain(realHome);
      expect(infraText).not.toContain("leak@corp.com");
      expect(infraText).toContain("~/private/repo/file.json");

      const infraMcp = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 92,
          method: "tools/call",
          params: { name: "headrace_infra_health", arguments: {} },
        }),
      });
      const infraMcpText = await infraMcp.text();
      expect(infraMcpText).not.toContain(realHome);
      expect(infraMcpText).not.toContain("leak@corp.com");

      // 3. /v1/chat/completions 3p 429 fails over to gemini on SAME account without locking account/provider!
      const chatRes = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5-5-high",
          messages: [{ role: "user", content: "Route across dual pool" }],
        }),
      });
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as {
        choices: Array<{ message: { content: string } }>;
        headrace: { accountId: string; modelId: string };
      };
      expect(chatJson.headrace.modelId).toBe("gemini-4-neon-xhigh");
      // Account stays healthy for gemini and sibling Antigravity account is NOT locked out!
      const poolAfter = (await (await fetch(`${gw.url}/api/pool/status`)).json()) as {
        accounts: Array<{ account: { id: string; health: string } }>;
      };
      expect(poolAfter.accounts.find((a) => a.account.id === "agy-dual-gw")?.account.health).toBe(
        "healthy",
      );
      expect(
        poolAfter.accounts.find((a) => a.account.id === "agy-dual-sibling")?.account.health,
      ).toBe("healthy");

      // 4. POST /api/telemetry/sync does NOT clobber live failovers/quotas or bake lockouts into pool.json
      const syncRes = await fetch(`${gw.url}/api/telemetry/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ discoverNewAccounts: false }),
      });
      expect(syncRes.status).toBe(200);
      const rawDiskPool = store.loadPool();
      expect(rawDiskPool.every((a) => a.health === "healthy")).toBe(true);

      // 5. Swarm SSE replay buffer (>500 worker_output deltas) NEVER drops terminal swarm_completed!
      burstDeltaMode = true;
      const burstLaunch = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          swarmId: "swarm-sse-terminal",
          goal: "High-volume SSE replay check",
          topology: "fanout",
          fanoutCount: 8,
          maxParallel: 8,
          runSynthesizer: false,
          models: Array.from({ length: 8 }, () => "gemini-4-neon-xhigh"),
        }),
      });
      expect(burstLaunch.status).toBe(202);
      // Wait for completion, then connect as a LATE SSE subscriber to verify replay includes swarm_completed
      for (let i = 0; i < 40; i += 1) {
        const st = (await (await fetch(`${gw.url}/api/swarms/swarm-sse-terminal`)).json()) as {
          status: string;
        };
        if (st.status === "completed") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const sseReplay = await fetch(`${gw.url}/api/swarms/swarm-sse-terminal/events`);
      const sseText = await sseReplay.text();
      expect(sseText).toContain("event: swarm_completed");
    } finally {
      await gw.close();
    }
  });

  it("prevents stale POST /api/telemetry/sync from clobbering newer live 401s on disk or recovering unauthenticated matched accounts, and strips local paths in projectSafeLocalTelemetry", async () => {
    const home = makeTempHome("headrace-v09-sync-race-");
    const store = new HeadraceStore(home);
    const base = createDemoPool(NOW)[2];
    if (!base) throw new Error("missing demo account");

    const agyAcc: AccountRecord = {
      ...base,
      id: "antigravity-host",
      label: "Antigravity (Host)",
      provider: "antigravity",
      adapterKind: "agy_cli",
      useHostHome: true,
      models: ["gemini-4-neon-high"],
      health: "healthy",
    };
    const claudeCfgDir = path.join(home, "claude-prof");
    fs.mkdirSync(claudeCfgDir, { recursive: true });
    const claudeCustomAcc: AccountRecord = {
      ...base,
      id: "claude-custom-matched",
      label: "Claude Custom",
      provider: "anthropic",
      adapterKind: "claude_cli",
      configDir: claudeCfgDir,
      useHostHome: false,
      models: ["claude-sonnet-4-6"],
      health: "auth_expired",
    };
    store.savePool([agyAcc, claudeCustomAcc]);

    let clockMs = NOW;
    let releaseTelemetry!: () => void;
    const telemetryGate = new Promise<void>((r) => {
      releaseTelemetry = r;
    });
    let telemetryStarted!: () => void;
    const telemetryStartedPromise = new Promise<void>((r) => {
      telemetryStarted = r;
    });

    const failing401Adapter: ProviderAdapter = {
      name: "fail-401",
      supports: () => true,
      async complete(account, req) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: req.model,
            httpStatus: 401,
            code: "auth_expired",
            message: "OAuth token revoked",
          },
        };
      },
      async probeQuota() {
        return {
          ok: true,
          quota: { capturedAt: new Date(clockMs).toISOString(), source: "mock", windows: [] },
        };
      },
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      adapters: new AdapterRegistry([failing401Adapter]),
      nowMs: () => clockMs,
      collectLocalTelemetryFn: async () => {
        const capturedAt = new Date(clockMs).toISOString(); // T1
        telemetryStarted();
        await telemetryGate;
        return {
          capturedAt,
          providers: [
            {
              provider: "antigravity",
              adapterKind: "agy_cli",
              accountId: "antigravity-host",
              label: "Antigravity (Host)",
              installed: true,
              authenticated: true,
              models: ["gemini-4-neon-high"],
              windows: [],
              activeSessions: [],
              usage: [],
              useHostHome: true,
              advisories: [],
            },
            {
              // Matches `claude-custom-matched` by (provider, adapterKind, configDir) with authenticated: false
              provider: "anthropic",
              adapterKind: "claude_cli",
              accountId: "claude-host",
              label: "Claude Code",
              installed: true,
              authenticated: false,
              models: ["claude-sonnet-4-6"],
              windows: [],
              activeSessions: [],
              usage: [],
              configDir: claudeCfgDir,
              useHostHome: false,
              advisories: [],
            },
          ],
          activeSessions: [],
          stalledSessions: [],
          usageByModel: [],
          totalEstimatedCostUsd: 0,
          ollamaModels: [],
          ollamaLoadedModels: [],
          advisories: [],
        };
      },
    });

    try {
      // T1: Start POST /api/telemetry/sync (captures snapshot at T1, then waits before withPoolMutation)
      const syncPromise = fetch(`${gw.url}/api/telemetry/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ discoverNewAccounts: false }),
      });
      await telemetryStartedPromise;

      // T2 > T1: Live request hits 401 on antigravity-host -> marks auth_expired at T2
      clockMs = NOW + 5_000;
      const failChat = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-neon-high",
          messages: [{ role: "user", content: "trigger 401" }],
        }),
      });
      expect(failChat.status).toBeGreaterThanOrEqual(400);

      // T3 > T2: Telemetry sync resumes with stale T1 snapshot
      clockMs = NOW + 10_000;
      releaseTelemetry();
      const syncResp = await syncPromise;
      expect(syncResp.status).toBe(200);

      // BOTH live memory AND auth-state.json on disk must stay `auth_expired` (T2 > T1)!
      const statusJson = (await (await fetch(`${gw.url}/api/pool/status`)).json()) as {
        accounts: Array<{ account: { id: string; health: string } }>;
      };
      expect(
        statusJson.accounts.find((a) => a.account.id === "antigravity-host")?.account.health,
      ).toBe("auth_expired");
      expect(
        statusJson.accounts.find((a) => a.account.id === "claude-custom-matched")?.account.health,
      ).toBe("auth_expired");

      const persisted = store.loadAuthState();
      expect(persisted?.accounts["antigravity-host"]?.health).toBe("auth_expired");
      expect(persisted?.accounts["antigravity-host"]?.stateUpdatedAtMs).toBe(NOW + 5_000);
    } finally {
      await gw.close();
    }

    // projectSafeLocalTelemetry strips /Users/<user> and /home/<user> paths from advisories and stalledSessions[].detail
    const safeSnap = projectSafeLocalTelemetry({
      capturedAt: new Date(NOW).toISOString(),
      providers: [
        {
          provider: "antigravity",
          adapterKind: "agy_cli",
          accountId: "antigravity-host",
          label: "Antigravity",
          installed: true,
          authenticated: false,
          models: [],
          windows: [],
          activeSessions: [],
          usage: [],
          advisories: ["agy failed reading /Users/alice/secret/config.json"],
        },
      ],
      activeSessions: [],
      stalledSessions: [
        {
          tool: "claude",
          sessionId: "s-1",
          cwd: "/Users/alice/work/repo",
          lastActivityAt: new Date(NOW).toISOString(),
          stopReason: "rate_limit",
          detail: "Rate limited in /home/bob/private/app.ts for bob@corp.io",
        },
      ],
      usageByModel: [],
      totalEstimatedCostUsd: 0,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: ["CLI error under /Users/alice/project/vault"],
    });
    const safeText = JSON.stringify(safeSnap);
    expect(safeText).not.toContain("/Users/alice");
    expect(safeText).not.toContain("/home/bob");
    expect(safeText).not.toContain("bob@corp.io");
    expect(safeSnap.providers[0]?.advisories[0]).toContain("~/secret/config.json");
    expect(safeSnap.stalledSessions[0]?.detail).toContain("~/private/app.ts");
    expect(safeSnap.advisories[0]).toContain("~/project/vault");
  });

  it("blocks HTTP pool CRUD planGroup spoofing while propagating server-derived planGroup on /api/telemetry/sync", async () => {
    const tmpHome = makeTempHome("headrace-v091-plangroup-gw-");
    const store = new HeadraceStore(tmpHome);
    store.initDirs();
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: tmpHome,
      adapters: new AdapterRegistry([new MockProviderAdapter({ allowAll: true })]),
      collectLocalTelemetryFn: async () => ({
        capturedAt: new Date(NOW).toISOString(),
        providers: [
          {
            provider: "anthropic",
            adapterKind: "claude_cli",
            accountId: "claude-code-primary",
            label: "Claude Code (Default)",
            installed: true,
            authenticated: true,
            planTier: "max_20x",
            planGroup: "anthropic:sub-111111111111",
            models: ["claude-opus-4-6"],
            windows: [],
            activeSessions: [],
            usage: [],
            useHostHome: true,
            advisories: [],
          },
          {
            provider: "anthropic",
            adapterKind: "claude_cli",
            accountId: "claude-code-account2",
            label: "Claude Code (Account 2)",
            installed: true,
            authenticated: true,
            planTier: "max_20x",
            planGroup: "anthropic:sub-222222222222",
            models: ["claude-opus-4-6"],
            windows: [],
            activeSessions: [],
            usage: [],
            useHostHome: false,
            advisories: [],
          },
        ],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [],
        totalEstimatedCostUsd: 0,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      }),
    });

    try {
      // HTTP POST /api/pool/accounts MUST reject planGroup spoofing with 403
      const postSpoof = await fetch(`${gw.url}/api/pool/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "spoofed-claude",
          provider: "anthropic",
          adapterKind: "claude_cli",
          planGroup: "anthropic:sub-spoofed",
          models: ["claude-opus-4-6"],
        }),
      });
      expect(postSpoof.status).toBe(403);

      // Sync derives and propagates distinct opaque planGroups onto live accounts & /api/pool/status
      const syncRes = await fetch(`${gw.url}/api/telemetry/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(syncRes.status).toBe(200);
      const syncBody = (await syncRes.json()) as {
        accounts: Array<{ id: string; planGroup?: string }>;
      };
      expect(syncBody.accounts.find((a) => a.id === "claude-code-primary")?.planGroup).toBe(
        "anthropic:sub-111111111111",
      );
      expect(syncBody.accounts.find((a) => a.id === "claude-code-account2")?.planGroup).toBe(
        "anthropic:sub-222222222222",
      );

      // HTTP PATCH /api/pool/accounts/:id MUST also reject planGroup spoofing with 403
      const patchSpoof = await fetch(`${gw.url}/api/pool/accounts/claude-code-primary`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ planGroup: "anthropic:sub-bypass" }),
      });
      expect(patchSpoof.status).toBe(403);
    } finally {
      await gw.close();
    }
  });
});
