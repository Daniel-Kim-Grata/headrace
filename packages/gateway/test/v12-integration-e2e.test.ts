import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HEADRACE_VERSION,
  HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  type LocalTelemetrySnapshot,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  type TelemetryHistoryReport,
  buildProxyChildLaunchPlan,
  buildProxyEnvSpec,
  resolveTelemetryHistoryPath,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type RunningGateway,
  handleMcpJsonRpcRequest,
  renderDashboardHtml,
  startGateway,
  validateAlertWebhookUrl,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();

const tempDirs: string[] = [];
const openGateways: RunningGateway[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openGateways.length > 0) {
    const gw = openGateways.pop();
    if (gw) await gw.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeV12Pool(claude1ConfigDir: string, nowMs = NOW): AccountRecord[] {
  return [
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max1",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: claude1ConfigDir,
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(nowMs),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.72,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(nowMs + 2 * DAY_MS),
          },
          {
            kind: "burst_5h",
            remainingFraction: 0.85,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(nowMs + 3 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-1-sib",
      label: "Claude Max #1 Sibling",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max1",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(nowMs),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.98,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(nowMs + 10 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-2",
      label: "Claude Max #2",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max2",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(nowMs),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.96,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(nowMs + 4 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            remainingFraction: 0.95,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(nowMs + 3 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "antigravity-host",
      label: "Antigravity Ultra",
      provider: "antigravity",
      planName: "google-ai-ultra",
      planGroup: "antigravity:sub-agy1",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      models: ["gemini-4-neon-high", "claude-opus-4-6"],
      quotaPools: {
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
      },
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(nowMs),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.68,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(nowMs + 5 * DAY_MS),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(nowMs + 5 * DAY_MS),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.72,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(nowMs + 4 * HOUR_MS),
          },
        ],
      },
    },
  ];
}

function seedStalledSessions(rootDir: string, nowMs = NOW) {
  const claudeDir = path.join(rootDir, ".claude");
  const claudeProjects = path.join(claudeDir, "projects");
  const claudeFile = path.join(claudeProjects, "billing-api", "sess-e2e-claude.jsonl");
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  fs.writeFileSync(
    claudeFile,
    `${[
      JSON.stringify({
        type: "user",
        cwd: path.join(rootDir, "repos", "billing-api"),
        message: {
          role: "user",
          content:
            "Finish idempotent checkout migration in src/billing.ts for alice@example.com using sk-ant-api03-99998888777766665555444433332222",
        },
      }),
      JSON.stringify({
        type: "error",
        status: 429,
        error: { type: "rate_limit_error", message: "Hit 5-hour burst limit" },
        resets_at: iso(nowMs + 2 * HOUR_MS),
      }),
    ].join("\n")}\n`,
    "utf8",
  );
  const dt1 = new Date(nowMs - 60_000);
  fs.utimesSync(claudeFile, dt1, dt1);

  const agyBrain = path.join(rootDir, ".gemini", "antigravity", "brain");
  const agyStalled = path.join(
    agyBrain,
    "conv-e2e-stalled",
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(agyStalled), { recursive: true });
  fs.writeFileSync(
    agyStalled,
    `${[
      JSON.stringify({
        type: "USER_INPUT",
        cwd: path.join(rootDir, "repos", "billing-api"),
        content: "Audit webhook replay guards in src/replay.ts",
        created_at: iso(nowMs - 20 * 60_000),
      }),
      JSON.stringify({
        type: "ERROR",
        status: 429,
        code: "RESOURCE_EXHAUSTED",
        message: "Quota exhausted on upstream model",
        created_at: iso(nowMs - 10 * 60_000),
      }),
    ].join("\n")}\n`,
    "utf8",
  );
  const dt2 = new Date(nowMs - 10 * 60_000);
  fs.utimesSync(agyStalled, dt2, dt2);

  // Recovered Antigravity session (subsequent normal PLANNER_RESPONSE clears prior 429)
  const agyRecovered = path.join(
    agyBrain,
    "conv-e2e-recovered",
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(agyRecovered), { recursive: true });
  fs.writeFileSync(
    agyRecovered,
    `${[
      JSON.stringify({ type: "ERROR", status: 429, code: "RESOURCE_EXHAUSTED" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Recovered cleanly!" }),
    ].join("\n")}\n`,
    "utf8",
  );
  fs.utimesSync(agyRecovered, dt2, dt2);

  return { claudeDir, claudeProjects, agyBrain };
}

describe("Headrace v1.2.0 Full Integration E2E Suite", () => {
  it("wires Pillar 1 (/api/sessions/handoff + planGroup failover + live execution + ledger) and 26-tool MCP (live HTTP + offline direct)", async () => {
    const tmpRoot = makeTempDir("headrace-v12-e2e-handoff-");
    const home = path.join(tmpRoot, "headrace-home");
    const { claudeDir, claudeProjects, agyBrain } = seedStalledSessions(tmpRoot, NOW);
    const authToken = "a".repeat(64);
    const adminToken = "b".repeat(64);

    const attemptedAccounts: string[] = [];
    const failoverAdapter: ProviderAdapter = {
      name: "v12-e2e-handoff-adapter",
      supports: () => true,
      async complete(account, request) {
        attemptedAccounts.push(account.id);
        if (account.id === "claude-max-2") {
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: request.model,
              httpStatus: 429,
              code: "rate_limit_error",
              message: "5h burst exhausted on Claude Max #2",
            },
          };
        }
        return {
          ok: true,
          response: {
            id: "v12-handoff-resp-1",
            model: request.model,
            content: "Resumed checkout migration in src/billing.ts cleanly.",
            finishReason: "stop",
            usage: { promptTokens: 320, completionTokens: 160, totalTokens: 480 },
          },
        };
      },
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makeV12Pool(claudeDir, NOW),
      adapters: new AdapterRegistry([failoverAdapter]),
      radarScanRoots: [{ tool: "claude", dir: claudeProjects }],
      antigravityBrainRoots: [agyBrain],
      authToken,
      adminToken,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => ({
        capturedAt: iso(NOW),
        providers: [],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [],
        totalEstimatedCostUsd: 0,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      }),
    });
    openGateways.push(gw);

    const authHeaders = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
    };

    // 1. GET /api/sessions/handoff returns both stalled Claude & Antigravity sessions (not recovered one), fully redacted
    const listRes = await fetch(`${gw.url}/api/sessions/handoff`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      stalledSessions: Array<{ sessionId: string; tool: string; cwd?: string }>;
    };
    expect(listJson.stalledSessions.map((s) => s.sessionId)).toEqual([
      "sess-e2e-claude",
      "conv-e2e-stalled",
    ]);
    expect(listJson.stalledSessions.every((s) => !("cwd" in s))).toBe(true);
    expect(JSON.stringify(listJson)).not.toContain(tmpRoot);

    // 1b. GET /api/sessions/handoff?tool= filters cleanly and rejects invalid tool with HTTP 400
    const claudeOnlyRes = await fetch(`${gw.url}/api/sessions/handoff?tool=claude`, {
      headers: authHeaders,
    });
    expect(claudeOnlyRes.status).toBe(200);
    const claudeOnlyJson = (await claudeOnlyRes.json()) as {
      stalledSessions: Array<{ sessionId: string; tool: string }>;
    };
    expect(claudeOnlyJson.stalledSessions.map((s) => s.sessionId)).toEqual(["sess-e2e-claude"]);

    const bogusToolRes = await fetch(`${gw.url}/api/sessions/handoff?tool=bogus`, {
      headers: authHeaders,
    });
    expect(bogusToolRes.status).toBe(400);

    // 2. Host path fields rejected with HTTP 400
    const badPathRes = await fetch(`${gw.url}/api/sessions/handoff`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sessionId: "sess-e2e-claude", cwd: "/etc" }),
    });
    expect(badPathRes.status).toBe(400);

    // 3. Plan excludes Claude Max #1 AND sibling sharing planGroup while routing to Claude Max #2
    const planRes = await fetch(`${gw.url}/api/sessions/handoff`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sessionId: "sess-e2e-claude" }),
    });
    expect(planRes.status).toBe(200);
    const planBody = (await planRes.json()) as {
      routing: {
        excludedAccountIds: string[];
        excludedPlanGroup?: string;
        selectedAccountId: string;
      };
      capsule: { fromTool: string };
    };
    expect(planBody.routing.excludedPlanGroup).toBe("anthropic:sub-max1");
    expect(planBody.routing.excludedAccountIds).toEqual(["claude-max-1", "claude-max-1-sib"]);
    expect(planBody.routing.selectedAccountId).toBe("claude-max-2");
    const planSerialized = JSON.stringify(planBody);
    expect(planSerialized).not.toContain("alice@example.com");
    expect(planSerialized).not.toContain("sk-ant-api03");
    expect(planSerialized).not.toContain(tmpRoot);

    // 4. execute: true requires admin token (403 without, 200 with + failover + ledger write)
    const deniedExec = await fetch(`${gw.url}/api/sessions/handoff`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sessionId: "sess-e2e-claude", execute: true }),
    });
    expect(deniedExec.status).toBe(403);
    expect(attemptedAccounts).toHaveLength(0);

    const liveExec = await fetch(`${gw.url}/api/sessions/handoff`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        sessionId: "sess-e2e-claude",
        preferredAccountId: "claude-max-2",
        execute: true,
      }),
    });
    expect(liveExec.status).toBe(200);
    const execBody = (await liveExec.json()) as {
      execution: {
        ok: boolean;
        accountId: string;
        attempts: number;
        usage: { totalTokens: number; avoidedPaygUsd: number };
      };
    };
    expect(execBody.execution.ok).toBe(true);
    expect(attemptedAccounts).toEqual(["claude-max-2", "antigravity-host"]);
    expect(execBody.execution.accountId).toBe("antigravity-host");
    expect(execBody.execution.attempts).toBe(2);
    expect(execBody.execution.usage.totalTokens).toBe(480);
    expect(execBody.execution.usage.avoidedPaygUsd).toBeGreaterThan(0);

    // 5. MCP tools/list exposes all 26 tools including headrace_session_handoff & headrace_history
    const mcpList = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(mcpList.result.tools).toHaveLength(26);
    const names = new Set(mcpList.result.tools.map((t) => t.name));
    expect(names.has("headrace_session_handoff")).toBe(true);
    expect(names.has("headrace_history")).toBe(true);

    // MCP headrace_session_handoff live list/plan work with Bearer auth; execute requires admin header
    const mcpPlan = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "headrace_session_handoff",
            arguments: { action: "plan", sessionId: "conv-e2e-stalled" },
          },
        }),
      })
    ).json()) as { result?: { structuredContent?: { capsule: { fromTool: string } } } };
    expect(mcpPlan.result?.structuredContent?.capsule.fromTool).toBe("antigravity");

    const mcpExecDenied = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "headrace_session_handoff",
            arguments: { action: "execute", sessionId: "conv-e2e-stalled" },
          },
        }),
      })
    ).json()) as { error?: { code: number } };
    expect(mcpExecDenied.error?.code).toBe(-32000);

    // 6. Offline direct handleMcpJsonRpcRequest supports list & plan, rejects execute with -32602
    const store = new HeadraceStore(home);
    const offlineCtx = {
      accounts: makeV12Pool(claudeDir, NOW),
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      store,
      hiveStore: new HiveMemoryStore(store),
      coordStore: new HiveCoordinationStore(store),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      quotaReservations: new QuotaReservationBook(),
      radarScanRoots: [{ tool: "claude" as const, dir: claudeProjects }],
      antigravityBrainRoots: [agyBrain],
      nowMs: NOW,
      getCachedRadar: () => ({
        scannedAt: iso(NOW),
        scannedFiles: 0,
        stalledSessions: [],
      }),
      projectSafeAccount: (a: AccountRecord) => ({ id: a.id, provider: a.provider }),
    };

    const offlineList = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "headrace_session_handoff", arguments: { action: "list" } },
      },
      offlineCtx,
    );
    expect(
      (
        offlineList.response?.result as {
          structuredContent?: { stalledSessions?: unknown[] };
        }
      )?.structuredContent?.stalledSessions,
    ).toHaveLength(2);

    const offlineExec = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "headrace_session_handoff",
          arguments: { action: "execute", sessionId: "sess-e2e-claude" },
        },
      },
      offlineCtx,
    );
    expect((offlineExec.response?.error as { code?: number })?.code).toBe(-32602);
  });

  it("wires Pillar 2 (autoSyncNow + POST /api/telemetry/sync -> atomic history ring buffer, GET /api/history ROI analytics & MCP headrace_history)", async () => {
    const home = makeTempDir("headrace-v12-e2e-history-");
    const authToken = "c".repeat(64);
    const adminToken = "d".repeat(64);

    let clockMs = NOW - DAY_MS;
    let dayClaudeBurn = 25;
    let dayAgyBurn = 15;
    let claudeRem = 0.78;

    const buildTelemetry = (): LocalTelemetrySnapshot => ({
      capturedAt: iso(clockMs),
      providers: [
        {
          accountId: "claude-max-1",
          label: "Claude Max #1 (secret@example.com)",
          provider: "anthropic",
          adapterKind: "claude_cli",
          installed: true,
          authenticated: true,
          planTier: "claude-max-20x",
          planGroup: "anthropic:sub-max1",
          models: ["claude-opus-4-6"],
          windows: [
            {
              kind: "weekly",
              remainingFraction: claudeRem,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(clockMs + 3 * DAY_MS),
            },
          ],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
        {
          accountId: "antigravity-host",
          label: "Antigravity Ultra",
          provider: "antigravity",
          adapterKind: "agy_cli",
          installed: true,
          authenticated: true,
          planTier: "google-ai-ultra",
          planGroup: "antigravity:sub-agy1",
          quotaPools: {
            gemini: { label: "Gemini", modelPatterns: ["gemini-*"] },
            "3p": { label: "3P", modelPatterns: ["claude-*", "gpt-*"] },
          },
          models: ["gemini-4-neon-high", "claude-opus-4-6"],
          windows: [
            {
              kind: "weekly",
              poolId: "gemini",
              remainingFraction: 0.9,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(clockMs + 4 * DAY_MS),
            },
            {
              kind: "weekly",
              poolId: "3p",
              remainingFraction: 0.65,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(clockMs + 4 * DAY_MS),
            },
          ],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
      ],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [
        {
          provider: "anthropic",
          accountLabel: "Claude Max #1",
          model: "claude-opus-4-6",
          inputTokens: 100_000,
          outputTokens: 20_000,
          estimatedCostUsd: dayClaudeBurn,
          turns: 10,
        },
        {
          provider: "antigravity",
          accountLabel: "Antigravity Ultra",
          model: "claude-opus-4-6",
          inputTokens: 80_000,
          outputTokens: 15_000,
          estimatedCostUsd: dayAgyBurn,
          turns: 8,
        },
      ],
      totalEstimatedCostUsd: dayClaudeBurn + dayAgyBurn,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: [],
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      collectLocalTelemetryFn: async () => buildTelemetry(),
      nowMs: () => clockMs,
    });
    openGateways.push(gw);

    const authHeaders = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
    };

    // 1. autoSyncNow() on Day 1 appends an "auto_sync" point automatically
    await gw.autoSyncNow();

    // 2. POST /api/telemetry/sync on Day 2 appends a "manual_sync" point automatically
    clockMs = NOW;
    dayClaudeBurn = 40;
    dayAgyBurn = 20;
    claudeRem = 0.45;
    const syncRes = await fetch(`${gw.url}/api/telemetry/sync`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ discoverNewAccounts: true }),
    });
    expect(syncRes.status).toBe(200);

    // Verify ring-buffer file on disk is 0600, zero-PII, and contains both sync sources
    const store = new HeadraceStore(home);
    const historyPath = resolveTelemetryHistoryPath(store);
    expect(fs.existsSync(historyPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(historyPath).mode & 0o777).toBe(0o600);
    }
    const rawHistory = fs.readFileSync(historyPath, "utf8");
    expect(rawHistory).toContain('"source":"auto_sync"');
    expect(rawHistory).toContain('"source":"manual_sync"');
    expect(rawHistory).not.toContain("secret@example.com");

    // 3. GET /api/history?days=7 computes deduplicated subscription ROI across dual pools
    const histRes = await fetch(`${gw.url}/api/history?days=7`, { headers: authHeaders });
    expect(histRes.status).toBe(200);
    const report = (await histRes.json()) as TelemetryHistoryReport;
    expect(report.sampleCount).toBe(2);
    expect(report.byAccount).toHaveLength(3); // claude-max-1 + agy:gemini + agy:3p
    expect(report.roi.monthlySubscriptionCostUsd).toBe(450); // $200 + $250 deduped dual pool
    expect(report.roi.estimatedApiValueUsd).toBe(100); // Day 1 ($25+$15) + Day 2 ($40+$20)
    expect(report.series.quotaByPool).toHaveLength(3);
    expect(report.series.burnTimeline).toHaveLength(2);

    // 4. MCP headrace_history live HTTP + offline direct mode
    const mcpHistRes = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: { name: "headrace_history", arguments: { days: 7, provider: "anthropic" } },
        }),
      })
    ).json()) as { result?: { structuredContent?: TelemetryHistoryReport } };
    expect(mcpHistRes.result?.structuredContent?.byAccount).toHaveLength(1);
    expect(mcpHistRes.result?.structuredContent?.roi.monthlySubscriptionCostUsd).toBe(200);

    const offlineHist = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "headrace_history", arguments: { days: 7 } },
      },
      {
        accounts: [],
        authBroker: new AuthBroker({ lockDir: store.locksDir }),
        store,
        hiveStore: new HiveMemoryStore(store),
        nowMs: NOW,
        getCachedRadar: () => ({
          scannedAt: iso(NOW),
          scannedFiles: 0,
          stalledSessions: [],
        }),
        projectSafeAccount: (a) => ({ id: a.id }),
      },
    );
    expect(
      (offlineHist.response?.result as { structuredContent?: TelemetryHistoryReport })
        ?.structuredContent?.sampleCount,
    ).toBe(2);
  });

  it("wires Pillar 3 proxy launch zero-token invariants against live authenticated gateway and enforces fail-closed ANTHROPIC_API_KEY hygiene", async () => {
    const home = makeTempDir("headrace-v12-e2e-proxy-");
    const vaultDir = path.join(home, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const vaultToken = "e".repeat(64);
    const adminToken = "f".repeat(64);
    const vaultTokenPath = path.join(vaultDir, "gateway-auth.token");
    fs.writeFileSync(vaultTokenPath, `${vaultToken}\n`, { mode: 0o600 });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: [],
      authToken: vaultToken,
      adminToken,
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    // 1. Shell export specs NEVER contain raw token bytes and always unset ANTHROPIC_API_KEY
    for (const shell of ["zsh", "fish", "powershell"] as const) {
      const envSpec = buildProxyEnvSpec({
        gatewayUrl: gw.url,
        isLoopback: true,
        target: "all",
        shell,
        requireAuth: true,
        authTokenPath: vaultTokenPath,
        authTokenSource: "vault",
      });
      expect(envSpec.script).not.toContain(vaultToken);
      expect(JSON.stringify(envSpec.exportsRedacted)).not.toContain(vaultToken);
      expect(envSpec.unsetVars).toContain("ANTHROPIC_API_KEY");
    }

    // Non-loopback refuses local vault token path
    expect(() =>
      buildProxyEnvSpec({
        gatewayUrl: "https://remote.example.com",
        isLoopback: false,
        target: "claude",
        shell: "zsh",
        requireAuth: true,
        authTokenPath: vaultTokenPath,
        authTokenSource: "vault",
      }),
    ).toThrow(/non-loopback/i);

    // 2. Child launch plan deletes ambient ANTHROPIC_API_KEY and authenticates cleanly against live gateway!
    const launchPlan = buildProxyChildLaunchPlan({
      tool: "claude",
      childArgs: ["--resume", "sess-1"],
      gatewayUrl: gw.url,
      isLoopback: true,
      authToken: vaultToken,
      authTokenPath: vaultTokenPath,
      authTokenSource: "vault",
      baseEnv: {
        PATH: "/usr/bin:/bin",
        ANTHROPIC_API_KEY: "sk-ant-stale-ambient-key",
      },
    });
    expect("ANTHROPIC_API_KEY" in launchPlan.env).toBe(false);
    expect(launchPlan.env.ANTHROPIC_BASE_URL).toBe(gw.url);
    expect(launchPlan.env.ANTHROPIC_AUTH_TOKEN).toBe(vaultToken);
    expect(JSON.stringify(launchPlan.redactedEnvPreview)).not.toContain(vaultToken);

    // Prove why deleting ANTHROPIC_API_KEY matters: sending both conflicting headers fails closed (401),
    // while sending only Authorization: Bearer from launchPlan.env succeeds (200) on /health and /v1/messages/count_tokens!
    const conflictRes = await fetch(`${launchPlan.env.ANTHROPIC_BASE_URL}/health`, {
      headers: {
        authorization: `Bearer ${launchPlan.env.ANTHROPIC_AUTH_TOKEN}`,
        "x-api-key": "sk-ant-stale-ambient-key",
      },
    });
    expect(conflictRes.status).toBe(401);

    const healthRes = await fetch(`${launchPlan.env.ANTHROPIC_BASE_URL}/health`, {
      headers: {
        authorization: `Bearer ${launchPlan.env.ANTHROPIC_AUTH_TOKEN}`,
      },
    });
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { version: string };
    expect(healthJson.version).toBe(HEADRACE_VERSION);

    const countRes = await fetch(`${launchPlan.env.ANTHROPIC_BASE_URL}/v1/messages/count_tokens`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${launchPlan.env.ANTHROPIC_AUTH_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-opus-4-6",
        messages: [{ role: "user", content: "Hello via headrace wrap!" }],
      }),
    });
    expect(countRes.status).toBe(200);
  });

  it("wires Cockpit v1.2.0 (History SVG + Handoff modal + shortcut 8 + 26-Tool MCP + Browser QA + v1.1.0 P3 fixes) with zero unsafe DOM APIs", async () => {
    // v1.1.0 P3: widened IPv4-compatible IPv6 regex blocks compressed forms while keeping ::1 loopback
    expect(() => validateAlertWebhookUrl("https://[::2]/hook")).toThrow();
    expect(() => validateAlertWebhookUrl("https://[::a9fe]/hook")).toThrow();
    expect(() => validateAlertWebhookUrl("https://[::7f00:1]/hook")).toThrow();
    expect(validateAlertWebhookUrl("http://[::1]:8787/hook").hostname).toBe("[::1]");

    const html = renderDashboardHtml();

    // Strict zero-XSS / zero-storage / minimal node:vm compatibility
    for (const forbidden of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "new Function",
      "localStorage",
      "sessionStorage",
      "document.cookie",
    ]) {
      expect(html).not.toContain(forbidden);
    }
    expect(html).not.toMatch(/\beval\s*\(/);

    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();
    expect(inlineScript).not.toContain("querySelector");
    expect(inlineScript).not.toContain("classList");
    expect(() => new vm.Script(inlineScript, { filename: "v12-cockpit.js" })).not.toThrow();

    // v1.2.0 Dashboard & Browser QA markers
    expect(html).toContain("26-Tool MCP");
    expect(html).toContain("MCP Config (26 Tools)");
    expect(html).toContain("MCP Stdio (Zero-Token, 26 Tools)");
    expect(html).toContain('id="history-card"');
    expect(html).toContain('id="jump-history-btn"');
    expect(html).toContain('id="handoff-modal"');
    expect(html).toContain(".hive-search-controls { flex-wrap: wrap; }");
    expect(html).toContain("#hive-query { flex: 1 1 320px; min-width: 240px; }");
    expect(html).toMatch(
      /@media \(max-width: 720px\)[\s\S]*#hive-query\s*\{\s*flex:\s*1 1 100%;\s*min-width:\s*0;\s*width:\s*100%;\s*\}/,
    );
    expect(html).toContain('placeholder="Optional CSV: model1,model2"');
    expect(html).toContain('placeholder="Optional CSV: account1,account2:pool"');

    // Run full Cockpit inside minimal node:vm harness to verify:
    // - shortcut 8 -> history-card
    // - History SVG sparklines + Lock Session cleanup
    // - Stalled session Handoff button -> modal + Lock Session cleanup
    // - Alerts v1.1.0 P3s (filtered severity preservation + alertsSessionSeq + locked message)
    interface MockEl {
      id: string;
      tag: string;
      tagName: string;
      ns?: string;
      className: string;
      title: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      style: Record<string, string>;
      attrs: Record<string, string>;
      options: MockEl[];
      children: MockEl[];
      listeners: Record<string, Array<(ev?: unknown) => void>>;
      setAttribute: (k: string, v: string) => void;
      append: (...nodes: MockEl[]) => void;
      replaceChildren: (...nodes: MockEl[]) => void;
      addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
      scrollIntoView: () => void;
      focus: () => void;
    }

    const scrolled: string[] = [];
    const elements = new Map<string, MockEl>();
    const docListeners: Record<string, Array<(ev: unknown) => void>> = {};
    const makeEl = (tag = "div", id = "", ns?: string): MockEl => {
      const node: MockEl = {
        id,
        tag,
        tagName: tag.toUpperCase(),
        ns,
        className: "",
        title: "",
        value: id === "history-days-select" ? "7" : "",
        checked: false,
        disabled: false,
        textContent: "",
        style: {},
        attrs: {},
        options: [],
        children: [],
        listeners: {},
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
          if (k === "class") this.className = v;
        },
        append(...nodes: MockEl[]) {
          for (const n of nodes) {
            this.children.push(n);
            this.options.push(n);
            if (n.id) elements.set(n.id, n);
          }
        },
        replaceChildren(...nodes: MockEl[]) {
          this.children.length = 0;
          this.options.length = 0;
          this.append(...nodes);
        },
        addEventListener(ev: string, fn: (e?: unknown) => void) {
          this.listeners[ev] ??= [];
          this.listeners[ev].push(fn);
        },
        scrollIntoView() {
          if (this.id) scrolled.push(this.id);
        },
        focus() {},
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);
    getEl("connect-target").value = "mcp";
    getEl("alerts-status-filter").value = "open";
    getEl("alerts-severity-filter").value = "";

    const sampleHistoryReport: TelemetryHistoryReport = {
      capturedAt: iso(NOW),
      days: 7,
      maxPoints: 2016,
      sampleCount: 2,
      totalStoredPoints: 2,
      observedHours: 24,
      oldestTimestamp: iso(NOW - DAY_MS),
      newestTimestamp: iso(NOW),
      roi: {
        estimatedApiValueUsd: 90,
        projectedMonthlyApiValueUsd: 1350,
        monthlySubscriptionCostUsd: 200,
        proratedSubscriptionCostUsd: 13.33,
        roiMultiple: 6.75,
        netValueSavedUsd: 76.67,
        ledgerAvoidedPaygUsdDelta: 15,
        ledgerRescuedSpilloverUsdDelta: 8,
        avgWeeklyUtilizationPercent: 42,
      },
      resetWaste: {
        detectedResets: 0,
        realizedWasteUsd: 0,
        projectedWasteUsd: 10,
        totalEstimatedWasteUsd: 10,
        avgPreResetRemainingPercent: null,
      },
      peakBurnHours: [
        { hourUtc: 14, labelUtc: "14:00Z", avgBurnUsdPerHour: 12, avgTurnsPerHour: 8 },
      ],
      hourlyBurnProfile: Array.from({ length: 24 }, (_, h) => ({
        hourUtc: h,
        avgBurnUsdPerHour: h === 14 ? 12 : 0,
        avgTurnsPerHour: h === 14 ? 8 : 0,
        sampleCount: h === 14 ? 2 : 0,
        isPeak: h === 14,
      })),
      byAccount: [
        {
          key: "claude-max-1",
          accountId: "claude-max-1",
          label: "Claude Max #1",
          provider: "anthropic",
          billingKind: "subscription",
          monthlySubscriptionCostUsd: 200,
          proratedSubscriptionCostUsd: 13.33,
          costSource: "inferred",
          estimatedApiValueUsd: 90,
          projectedMonthlyApiValueUsd: 1350,
          roiMultiple: 6.75,
          netValueSavedUsd: 76.67,
          latestRemainingPercent: 58,
          minRemainingPercent: 58,
          weeklyUtilizationPercent: 42,
          resetCount: 0,
          realizedResetWastePercent: null,
          realizedResetWasteUsd: 0,
          projectedResetWastePercent: 15,
          projectedResetWasteUsd: 10,
          totalTurnsObserved: 24,
          sampleCount: 2,
        },
      ],
      series: {
        quotaByPool: [
          {
            key: "claude-max-1",
            accountId: "claude-max-1",
            label: "Claude Max #1",
            provider: "anthropic",
            latestRemainingPercent: 58,
            points: [
              { ts: iso(NOW - DAY_MS), remainingPercent: 80 },
              { ts: iso(NOW), remainingPercent: 58 },
            ],
          },
        ],
        burnTimeline: [
          {
            ts: iso(NOW - DAY_MS),
            totalBurnUsd24h: 35,
            totalTurns24h: 10,
            activeSessions: 1,
            stalledSessions: 0,
          },
          {
            ts: iso(NOW),
            totalBurnUsd24h: 55,
            totalTurns24h: 14,
            activeSessions: 1,
            stalledSessions: 1,
          },
        ],
      },
    };

    const heldAcks: Array<{ resolve: () => void; signal?: AbortSignal }> = [];
    const heldHandoffs: Array<{ resolve: () => void; signal?: AbortSignal }> = [];
    const heldHistories: Array<{ resolve: () => void; signal?: AbortSignal }> = [];
    let holdAck = false;
    let holdHandoff = false;
    let holdHistory = false;
    let alertsCalls = 0;

    const mockFetch = (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/alerts/events")) {
        return Promise.resolve({ ok: false, status: 503, headers: new Headers() });
      }
      if (url === "/api/pool/status") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            summary: {
              totalAccounts: 1,
              healthyAccounts: 1,
              throttledAccounts: 0,
              authExpiredAccounts: 0,
              urgentDrainAccounts: [],
            },
            authDiagnostics: [],
            accounts: [],
            hive: { activeBlackboardCount: 0, activeMemoryCount: 0, workspaces: [] },
            poolAdminMode: "open_loopback",
          }),
        });
      }
      if (url.startsWith("/api/usage")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            windowHours: 24,
            totals: {
              totalLocalTokens: 12000,
              localEstimatedCostUsd: 1.25,
              estimatedRescuedSpilloverUsd: 0.4,
              estimatedAvoidedPaygUsd: 0.9,
            },
            byModel: [],
            activeSessions: [],
            stalledSessions: [
              {
                sessionId: "sess-vm-stalled-1",
                tool: "claude",
                stopReason: "rate_limit_burst",
                detail: "Hit 5h burst cap",
                recommendedAccountId: "claude-max-2",
              },
            ],
            runway: { entries: [], summary: {} },
          }),
        });
      }
      if (url.startsWith("/api/sessions/handoff")) {
        if (holdHandoff) {
          return new Promise((resolve) => {
            heldHandoffs.push({
              signal: init?.signal ?? undefined,
              resolve: () =>
                resolve({
                  ok: true,
                  status: 200,
                  headers: new Headers(),
                  json: async () => ({
                    session: {
                      sessionId: "stale-handoff",
                      tool: "claude",
                      stopReason: "rate_limit_burst",
                    },
                    routing: { selectedAccountId: "claude-max-2" },
                    continuation: { prompt: "STALE SENSITIVE HANDOFF" },
                  }),
                }),
            });
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            session: {
              sessionId: "sess-vm-stalled-1",
              tool: "claude",
              stopReason: "rate_limit_burst",
              workspaceId: "billing-api",
            },
            routing: {
              selectedAccountId: "claude-max-2",
              selectedModelId: "claude-opus-4-6",
              excludedPlanGroup: "anthropic:sub-max1",
              explanation: "Excluded Max #1 planGroup and routed to Max #2",
            },
            continuation: {
              prompt: "Redacted resume prompt for billing-api",
              cliRunCommand: "headrace handoff 'sess-vm-stalled-1' --run",
            },
          }),
        });
      }
      if (url.startsWith("/api/history")) {
        if (holdHistory) {
          return new Promise((resolve) => {
            heldHistories.push({
              signal: init?.signal ?? undefined,
              resolve: () =>
                resolve({
                  ok: true,
                  status: 200,
                  headers: new Headers(),
                  json: async () => sampleHistoryReport,
                }),
            });
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => sampleHistoryReport,
        });
      }
      if (url.includes("/api/alerts/") && url.endsWith("/ack")) {
        if (holdAck) {
          return new Promise((resolve) => {
            heldAcks.push({
              signal: init?.signal ?? undefined,
              resolve: () =>
                resolve({
                  ok: true,
                  status: 200,
                  headers: new Headers(),
                  json: async () => ({ acknowledged: true }),
                }),
            });
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ acknowledged: true }),
        });
      }
      if (url.startsWith("/api/alerts?")) {
        alertsCalls += 1;
        const isInfoFiltered = url.includes("severity=info");
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            capturedAt: iso(NOW),
            thresholds: {
              warnRemainingPercent: 20,
              criticalRemainingPercent: 5,
              surplusHoursThreshold: 18,
            },
            alerts: isInfoFiltered
              ? [
                  {
                    id: "alrt_info_1",
                    kind: "surplus_expiring",
                    severity: "info",
                    status: "active",
                    title: "Expiring surplus",
                    message: "Drain soon.",
                  },
                ]
              : [
                  {
                    id: "alrt_crit_1",
                    kind: "low_quota_critical",
                    severity: "critical",
                    status: "active",
                    title: "Critical quota: Claude Max #1",
                    message: "Only 3% left.",
                  },
                  {
                    id: "alrt_info_1",
                    kind: "surplus_expiring",
                    severity: "info",
                    status: "active",
                    title: "Expiring surplus",
                    message: "Drain soon.",
                  },
                ],
            summary: {
              totalActive: 2,
              unacknowledged: 2,
              critical: 1,
              warning: 0,
              info: 1,
              acknowledged: 0,
              resolvedHistory: 0,
            },
          }),
        });
      }
      if (url === "/api/route/explain") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ explanation: "ok", rankedCandidates: [], disqualified: [] }),
        });
      }
      if (url === "/api/compose") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            packName: "Backend",
            packId: "backend-cicd",
            inventory: { hasCrossFamilyDiversity: true },
            nodes: [],
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          checks: [],
          providers: [],
          runs: [],
          records: [],
          entries: [],
          usageByModel: [],
          activeSessions: [],
          stalledSessions: [],
        }),
      });
    };

    const ctx = vm.createContext({
      document: {
        getElementById: getEl,
        createElement: (tag: string) => makeEl(tag),
        createElementNS: (ns: string, tag: string) => makeEl(tag, "", ns),
        body: makeEl("body", "body"),
        addEventListener(ev: string, fn: (e: unknown) => void) {
          docListeners[ev] ??= [];
          docListeners[ev].push(fn);
        },
      },
      window: { location: { origin: "http://127.0.0.1:7842" } },
      navigator: {},
      fetch: mockFetch,
      AbortController,
      TextDecoder,
      URL,
      URLSearchParams,
      Headers,
      Map,
      Set,
      setTimeout,
      clearTimeout,
      console,
    });

    vm.runInContext(inlineScript, ctx);
    await new Promise((r) => setTimeout(r, 50));

    // 1. History sparklines & KPIs populated cleanly on boot
    expect(getEl("history-kpi-roi").textContent).toBe("6.75x");
    const sparkCard = getEl("history-sparklines").children[0];
    expect(
      sparkCard?.children.some((c) => c.tag === "svg" && c.ns === "http://www.w3.org/2000/svg"),
    ).toBe(true);

    // 2. Shortcut `8` scrolls to history-card
    for (const fn of docListeners.keydown ?? []) {
      fn({ key: "8", target: { tagName: "BODY" }, preventDefault() {} });
    }
    expect(scrolled).toContain("history-card");

    // 3. Stalled session row renders a "Handoff" button that opens #handoff-modal
    const stalledRow = getEl("active-sessions-list").children[0];
    const findBtnByText = (node: MockEl | undefined, label: string): MockEl | null => {
      if (!node) return null;
      if (node.tag === "button" && node.textContent === label) return node;
      for (const ch of node.children) {
        const hit = findBtnByText(ch, label);
        if (hit) return hit;
      }
      return null;
    };
    const handoffBtn = findBtnByText(stalledRow, "Handoff");
    expect(handoffBtn).not.toBeNull();
    handoffBtn?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 25));
    expect(getEl("handoff-modal").style.display).toBe("flex");
    expect(getEl("handoff-status-pill").textContent).toBe("target: claude-max-2");

    // 4. v1.1.0 P3 #1: filtering alerts to severity=info while an unacked critical alert exists
    //    must preserve critical banner class (`alerts-banner critical`), NOT downgrade to `info`!
    expect(getEl("alerts-banner").className).toBe("alerts-banner critical");
    getEl("alerts-severity-filter").value = "info";
    getEl("alerts-severity-filter").listeners.change?.[0]?.({});
    await new Promise((r) => setTimeout(r, 25));
    expect(getEl("alerts-banner").className).toBe("alerts-banner critical");
    expect(getEl("alerts-banner-msg").textContent).toContain("Critical quota: Claude Max #1");

    // 5. v1.1.0 P3 #2: concurrent loadAlerts() refresh while ackAlertById() is in flight MUST NOT
    //    cancel the ack completion (thanks to dedicated alertsSessionSeq)!
    getEl("alerts-severity-filter").value = "";
    getEl("alerts-severity-filter").listeners.change?.[0]?.({});
    await new Promise((r) => setTimeout(r, 25));
    const ackBtn = findBtnByText(getEl("alerts-list"), "Ack");
    expect(ackBtn).not.toBeNull();
    holdAck = true;
    const callsBeforeAck = alertsCalls;
    ackBtn?.listeners.click?.[0]?.({});
    // Trigger concurrent refresh while Ack POST is still in flight
    getEl("alerts-refresh-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    expect(heldAcks).toHaveLength(1);
    heldAcks[0]?.resolve();
    await new Promise((r) => setTimeout(r, 25));
    expect(getEl("alerts-action-out").textContent).toContain("Acknowledged alert alrt_crit_1.");
    expect(alertsCalls).toBeGreaterThan(callsBeforeAck + 1);

    // 6. Lock Session clears & aborts in-flight History, Handoff, and Alerts views cleanly,
    //    and renders explicit locked note inside #alerts-list!
    holdHistory = true;
    holdHandoff = true;
    getEl("history-refresh-btn").listeners.click?.[0]?.({});
    handoffBtn?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 15));
    expect(heldHistories).toHaveLength(1);
    expect(heldHandoffs).toHaveLength(1);

    getEl("lock-gateway-btn").listeners.click?.[0]?.({});
    expect(heldHistories[0]?.signal?.aborted).toBe(true);
    expect(heldHandoffs[0]?.signal?.aborted).toBe(true);
    expect(getEl("history-sample-badge").textContent).toBe("locked");
    expect(getEl("history-kpi-roi").textContent).toBe("—");
    expect(getEl("history-sparklines").children).toHaveLength(0);
    expect(getEl("handoff-modal").style.display).toBe("none");
    expect(getEl("handoff-modal-title").textContent).toBe("Stalled Session Handoff");
    expect(getEl("handoff-body").children).toHaveLength(0);
    expect(getEl("alerts-list").children).toHaveLength(1);
    expect(getEl("alerts-list").children[0]?.textContent).toBe(
      "Locked — unlock with Bearer token above to load live data.",
    );

    // Resolve stale promises after lock -> none may paint onto locked UI
    heldHistories[0]?.resolve();
    heldHandoffs[0]?.resolve();
    await new Promise((r) => setTimeout(r, 25));
    expect(getEl("history-sample-badge").textContent).toBe("locked");
    expect(getEl("handoff-modal").style.display).toBe("none");
    expect(getEl("alerts-list").children[0]?.textContent).toBe(
      "Locked — unlock with Bearer token above to load live data.",
    );
  });
});
