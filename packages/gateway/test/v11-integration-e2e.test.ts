import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  AdapterRegistry,
  AgyCliAdapter,
  AnthropicCompatAdapter,
  ClaudeCliAdapter,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  type ProviderAdapter,
} from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  type LocalTelemetrySnapshot,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  createDemoPool,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  MACOS_OSASCRIPT_PATH,
  type RunningGateway,
  handleMcpJsonRpcRequest,
  renderDashboardHtml,
  startGateway,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const tempDirs: string[] = [];
const openGateways: RunningGateway[] = [];
const openServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, script: string): void {
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
}

afterEach(async () => {
  while (openGateways.length > 0) {
    const gw = openGateways.pop();
    if (gw) await gw.close();
  }
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeThreeFamilyPool(nowMs = NOW): AccountRecord[] {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  return [
    {
      id: "antigravity-host",
      label: "Antigravity Host",
      provider: "antigravity",
      planName: "antigravity-ultra",
      planGroup: "antigravity:sub-aaaa1111",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      models: ["gemini-4-neon-high", "claude-opus-5-5-high"],
      quotaPools: {
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
      },
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.88,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(14 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.72,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-111111",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.68,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(3 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "codex-pro",
      label: "Codex Pro",
      provider: "openai",
      planName: "chatgpt-pro",
      planGroup: "openai:sub-222222",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.76,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(2 * DAY_MS),
          },
        ],
      },
    },
  ];
}

function makeStreamingArenaAdapter(): ProviderAdapter {
  const buildJudgeJson = (userPrompt: string): string => {
    const labels = [...userPrompt.matchAll(/<candidate id="([A-D])">/g)].map((m) => m[1] ?? "A");
    const uniqueLabels = labels.length > 0 ? [...new Set(labels)] : ["A", "B"];
    const scores = uniqueLabels.map((label, idx) => ({
      label,
      accuracy: idx === 0 ? 9 : 8,
      completeness: idx === 0 ? 9 : 7,
      clarity: 9,
      conciseness: 8,
      overallScore: idx === 0 ? 9.1 : 8.0,
      rationale: `Candidate ${label} answered cleanly.`,
    }));
    return JSON.stringify({
      scores,
      winnerLabel: uniqueLabels[0],
      verdictSummary: `Candidate ${uniqueLabels[0]} wins on accuracy and completeness.`,
    });
  };

  return {
    name: "e2e-arena-streaming-adapter",
    supports: () => true,
    async complete(account: AccountRecord, request: CompletionRequest) {
      const isJudge = request.messages.some((m) => m.role === "system");
      const text = isJudge
        ? buildJudgeJson(request.messages[1]?.content ?? "")
        : `Answer from ${account.id}/${request.model}`;
      return {
        ok: true,
        response: {
          id: `resp_${account.id}`,
          model: request.model,
          content: text,
          finishReason: "stop",
          usage: { promptTokens: 40, completionTokens: 60, totalTokens: 100 },
        },
      };
    },
    async completeStream(
      account: AccountRecord,
      request: CompletionRequest,
      callbacks: CompletionStreamCallbacks,
    ) {
      const isJudge = request.messages.some((m) => m.role === "system");
      const text = isJudge
        ? buildJudgeJson(request.messages[1]?.content ?? "")
        : `Streamed answer from ${account.id}/${request.model}`;
      callbacks.onStart?.({ id: `stream_${account.id}`, model: request.model });
      await new Promise((r) => setTimeout(r, 8));
      const half = Math.ceil(text.length / 2);
      callbacks.onDelta(text.slice(0, half));
      await new Promise((r) => setTimeout(r, 6));
      callbacks.onDelta(text.slice(half));
      const response = {
        id: `stream_${account.id}`,
        model: request.model,
        content: text,
        finishReason: "stop" as const,
        usage: { promptTokens: 45, completionTokens: 75, totalTokens: 120 },
      };
      callbacks.onDone?.(response);
      return { ok: true, response };
    },
  };
}

describe("Headrace v1.1.0 Full Integration E2E Suite", () => {
  it("wires Arena HTTP routes, admin-token separation, persistence, and 24-tool MCP (HTTP + offline direct)", async () => {
    const home = makeTempDir("headrace-v11-e2e-arena-");
    const authToken = "a".repeat(64);
    const adminToken = "b".repeat(64);
    let clock = NOW;

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makeThreeFamilyPool(NOW),
      adapters: new AdapterRegistry([makeStreamingArenaAdapter()]),
      authToken,
      adminToken,
      nowMs: () => {
        clock += 5;
        return clock;
      },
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

    // 1. Dry-run arena succeeds with inference Bearer token alone (no admin token required)
    const dryRes = await fetch(`${gw.url}/api/arena`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        prompt: "Compare lock-free ring buffers vs channels",
        count: 2,
        dryRun: true,
      }),
    });
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as {
      status: string;
      dryRun: boolean;
      contestants: Array<{ family: string }>;
    };
    expect(dryBody.status).toBe("dry_run");
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.contestants).toHaveLength(2);
    expect(new Set(dryBody.contestants.map((c) => c.family)).size).toBe(2);

    // 2. Live arena without admin token returns 403
    const liveDenied = await fetch(`${gw.url}/api/arena`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        prompt: "Compare lock-free ring buffers vs channels",
        count: 2,
        dryRun: false,
      }),
    });
    expect(liveDenied.status).toBe(403);

    // 3. Live arena WITH admin token executes 2 families concurrently + 3rd-family blind judge
    const liveRes = await fetch(`${gw.url}/api/arena`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        prompt: "Compare lock-free ring buffers vs channels",
        count: 2,
        judge: true,
        dryRun: false,
      }),
    });
    expect(liveRes.status).toBe(200);
    const liveBody = (await liveRes.json()) as {
      arenaId: string;
      status: string;
      contestants: Array<{ status: string; ttftMs: number | null; streamingNative: boolean }>;
      judge?: { status: string; judgeCrossFamily: boolean; winnerModelId?: string };
      winners: { fastest?: unknown; bestQuality?: unknown; bestQuotaValue?: unknown };
    };
    expect(liveBody.status).toBe("completed");
    expect(liveBody.contestants).toHaveLength(2);
    expect(liveBody.contestants.every((c) => c.status === "completed")).toBe(true);
    expect(liveBody.contestants.every((c) => c.streamingNative)).toBe(true);
    expect(liveBody.contestants.every((c) => c.ttftMs !== null && c.ttftMs >= 0)).toBe(true);
    expect(liveBody.judge?.status).toBe("completed");
    expect(liveBody.judge?.judgeCrossFamily).toBe(true);
    expect(liveBody.winners.fastest).toBeDefined();
    expect(liveBody.winners.bestQuality).toBeDefined();
    expect(liveBody.winners.bestQuotaValue).toBeDefined();

    // 4. Persisted arena retrievable via GET /api/arena and GET /api/arena/:id
    const listRes = await fetch(`${gw.url}/api/arena?limit=10`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { runs: Array<{ arenaId: string }> };
    expect(listBody.runs.some((r) => r.arenaId === liveBody.arenaId)).toBe(true);

    const getRes = await fetch(`${gw.url}/api/arena/${encodeURIComponent(liveBody.arenaId)}`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(getRes.status).toBe(200);
    const fetched = (await getRes.json()) as { arenaId: string };
    expect(fetched.arenaId).toBe(liveBody.arenaId);

    // 5. MCP tools/list exposes 26 tools including headrace_arena & headrace_alerts
    const mcpListRes = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(mcpListRes.result.tools).toHaveLength(26);
    const toolNames = new Set(mcpListRes.result.tools.map((t) => t.name));
    expect(toolNames.has("headrace_arena")).toBe(true);
    expect(toolNames.has("headrace_alerts")).toBe(true);

    // Live headrace_arena over HTTP MCP requires admin token; dryRun works without admin token
    const mcpLiveDenied = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "headrace_arena", arguments: { prompt: "Test arena", count: 2 } },
        }),
      })
    ).json()) as { error?: { code: number; message: string } };
    expect(mcpLiveDenied.error?.code).toBe(-32000);

    const mcpLiveOk = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "headrace_arena",
            arguments: { prompt: "Test live MCP arena", count: 2, judge: false },
          },
        }),
      })
    ).json()) as { result?: { structuredContent?: { status: string } } };
    expect(mcpLiveOk.result?.structuredContent?.status).toBe("completed");

    // 6. Offline direct handleMcpJsonRpcRequest supports dryRun: true and rejects live cleanly (-32602)
    const store = new HeadraceStore(home);
    const offlineCtx = {
      accounts: makeThreeFamilyPool(NOW),
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      store,
      hiveStore: new HiveMemoryStore(store),
      coordStore: new HiveCoordinationStore(store),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      quotaReservations: new QuotaReservationBook(),
      nowMs: NOW,
      getCachedRadar: () => ({
        scannedAt: new Date(NOW).toISOString(),
        scannedFiles: 0,
        stalledSessions: [],
      }),
      projectSafeAccount: (a: AccountRecord) => ({ id: a.id, provider: a.provider }),
    };

    const offlineDry = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "headrace_arena",
          arguments: { prompt: "Offline dry run", count: 2, dryRun: true },
        },
      },
      offlineCtx,
    );
    expect(
      (offlineDry.response?.result as { structuredContent?: { dryRun?: boolean } })
        ?.structuredContent?.dryRun,
    ).toBe(true);

    const offlineLive = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "headrace_arena",
          arguments: { prompt: "Offline live rejected", count: 2, dryRun: false },
        },
      },
      offlineCtx,
    );
    expect((offlineLive.response?.error as { code?: number })?.code).toBe(-32602);
  });

  it("wires autoSyncNow & probePoolNow alert hooks, SSE replay, admin-gated ack, injection-proof osascript & webhook, and MCP headrace_alerts", async () => {
    const home = makeTempDir("headrace-v11-e2e-alerts-");
    const authToken = "c".repeat(64);
    const adminToken = "d".repeat(64);

    // Loopback webhook receiver
    const webhookPayloads: Array<Record<string, unknown>> = [];
    const webhookServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      try {
        webhookPayloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        // ignore
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, "127.0.0.1", () => resolve()));
    openServers.push(webhookServer);
    const webhookPort = (webhookServer.address() as AddressInfo).port;
    const webhookUrl = `http://127.0.0.1:${webhookPort}/alert-hook`;

    // Record injected macOS osascript invocations
    const osascriptCalls: Array<{ file: string; args: readonly string[] }> = [];
    const mockExecFile = (
      file: string,
      args: readonly string[],
      _opts: { shell?: boolean; timeout?: number; windowsHide?: boolean },
      cb: (error: Error | null, stdout?: string, stderr?: string) => void,
    ) => {
      osascriptCalls.push({ file, args });
      cb(null, "", "");
    };

    let currentRemaining = 0.04; // triggers low_quota_critical (<= 5%)
    const buildTelemetry = (): LocalTelemetrySnapshot => ({
      capturedAt: new Date(NOW).toISOString(),
      providers: [
        {
          accountId: "claude-max-alert",
          label: 'Claude Max "alice@example.com"\n" & do shell script "whoami" & "',
          provider: "anthropic",
          adapterKind: "claude_cli",
          installed: true,
          authenticated: true,
          models: ["claude-opus-4-6"],
          windows: [
            {
              kind: "weekly",
              remainingFraction: currentRemaining,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: new Date(NOW + 12 * HOUR_MS).toISOString(),
            },
          ],
          activeSessions: [],
          usage: [],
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
    });

    const probeAdapter: ProviderAdapter = {
      name: "probe-recovery-adapter",
      supports: () => true,
      async complete(_acc, req) {
        return {
          ok: true,
          response: {
            id: "m1",
            model: req.model,
            content: "ok",
            finishReason: "stop",
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          },
        };
      },
      async probeQuota() {
        return {
          ok: true,
          quota: {
            capturedAt: new Date(NOW + HOUR_MS).toISOString(),
            source: "cli_rpc",
            windows: [
              {
                kind: "weekly",
                remainingFraction: currentRemaining,
                windowDurationMs: 7 * DAY_MS,
                resetsAt: new Date(NOW + 7 * DAY_MS).toISOString(),
              },
            ],
          },
        };
      },
    };

    let nowCursor = NOW;
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: [],
      adapters: new AdapterRegistry([probeAdapter]),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      collectLocalTelemetryFn: async () => buildTelemetry(),
      enableMacOsNotifications: true,
      alertPlatform: "darwin",
      alertExecFileImpl: mockExecFile,
      alertWebhookUrl: webhookUrl,
      nowMs: () => nowCursor,
    });
    openGateways.push(gw);

    const authHeaders = { authorization: `Bearer ${authToken}` };
    const adminHeaders = {
      authorization: `Bearer ${authToken}`,
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    // 1. autoSyncNow() syncs critical quota AND automatically triggers alertService.evaluateNow()!
    await gw.autoSyncNow();
    await gw.alertService.flushNotifications();

    const listRes = await fetch(`${gw.url}/api/alerts`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      alerts: Array<{ id: string; kind: string; severity: string; status: string }>;
      summary: { unacknowledged: number; critical: number };
    };
    expect(listed.alerts.length).toBeGreaterThanOrEqual(1);
    const critAlert = listed.alerts.find((a) => a.kind === "low_quota_critical");
    expect(critAlert).toBeDefined();
    expect(critAlert?.severity).toBe("critical");
    expect(critAlert?.status).toBe("active");

    // 2. Verify injection-proof macOS osascript (`on run argv` after `--`) & PII scrubbing
    expect(osascriptCalls.length).toBeGreaterThanOrEqual(1);
    const osa = osascriptCalls[0];
    expect(osa?.file).toBe(MACOS_OSASCRIPT_PATH);
    expect(osa?.args.slice(0, 7)).toEqual([
      "-e",
      "on run argv",
      "-e",
      "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)",
      "-e",
      "end run",
      "--",
    ]);
    const osaArgPayload = osa?.args.slice(7).join(" ") ?? "";
    expect(osaArgPayload).not.toContain("alice@example.com");
    expect(osaArgPayload).not.toContain("\n");
    expect(osaArgPayload).not.toContain("\r");

    // 3. Verify loopback webhook received scrubbed alert payload
    expect(webhookPayloads.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(webhookPayloads[0])).not.toContain("alice@example.com");

    // 4. Verify SSE `/api/alerts/events` snapshot + Last-Event-ID=0 replay
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${gw.url}/api/alerts/events`, {
      headers: { ...authHeaders, "last-event-id": "0" },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body?.getReader();
    let sseText = "";
    if (sseReader) {
      for (let i = 0; i < 4; i += 1) {
        const { value, done } = await sseReader.read();
        if (done) break;
        sseText += new TextDecoder().decode(value);
        if (sseText.includes("event: alert_triggered")) break;
      }
      sseAbort.abort();
      await sseReader.cancel().catch(() => {});
    }
    expect(sseText).toContain("event: alert_snapshot");
    expect(sseText).toContain("event: alert_triggered");

    // 5. Ack requires admin token (403 without, 200 with)
    const ackDenied = await fetch(
      `${gw.url}/api/alerts/${encodeURIComponent(critAlert?.id ?? "")}/ack`,
      { method: "POST", headers: authHeaders },
    );
    expect(ackDenied.status).toBe(403);

    const ackOk = await fetch(
      `${gw.url}/api/alerts/${encodeURIComponent(critAlert?.id ?? "")}/ack`,
      { method: "POST", headers: adminHeaders },
    );
    expect(ackOk.status).toBe(200);
    const ackJson = (await ackOk.json()) as { acknowledged: boolean; alert: { status: string } };
    expect(ackJson.acknowledged).toBe(true);
    expect(ackJson.alert.status).toBe("acknowledged");

    // 6. MCP headrace_alerts via HTTP /mcp (list works with authToken; evaluate requires adminToken)
    const mcpAlertsList = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "headrace_alerts", arguments: { action: "list", status: "all" } },
        }),
      })
    ).json()) as { result?: { structuredContent?: { alerts: Array<{ id: string }> } } };
    expect(
      mcpAlertsList.result?.structuredContent?.alerts.some((a) => a.id === critAlert?.id),
    ).toBe(true);

    // 7. probePoolNow() after quota reset triggers automatic `reset_recovered`!
    currentRemaining = 0.92;
    nowCursor = NOW + HOUR_MS;
    await gw.probePoolNow();
    await gw.alertService.flushNotifications();

    const afterRecovery = (await (
      await fetch(`${gw.url}/api/alerts?status=all`, { headers: authHeaders })
    ).json()) as {
      alerts: Array<{ kind: string; status: string }>;
    };
    expect(afterRecovery.alerts.some((a) => a.kind === "reset_recovered")).toBe(true);
  });

  it("wires POST /v1/messages/count_tokens, Claude Max #1 -> Claude Max #2 -> Antigravity 3p SSE failover, anthropic_compat forwarding, and blocks HTTP anthropic_compat CRUD", async () => {
    const dir = makeTempDir("headrace-v11-e2e-anthropic-");
    const home = path.join(dir, "home");
    const claudeFail1 = path.join(dir, "claude-fail-1.mjs");
    const claudeFail2 = path.join(dir, "claude-fail-2.mjs");
    const agyOk = path.join(dir, "agy-ok.mjs");
    const argvLogPath = path.join(dir, "claude-args.json");

    writeExecutable(
      claudeFail1,
      `
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({
  type: "result",
  subtype: "error",
  is_error: true,
  result: "You have hit your 5-hour usage limit (429). Try again in 2h."
}));
process.exit(1);
`,
    );

    writeExecutable(
      claudeFail2,
      `
console.log(JSON.stringify({
  type: "result",
  subtype: "error",
  is_error: true,
  result: "Rate limit exceeded (429) on secondary Claude Max subscription."
}));
process.exit(1);
`,
    );

    writeExecutable(
      agyOk,
      `
console.log(JSON.stringify({ type: "init", session_id: "agy_sess_1", model: "claude-opus-5-5-high" }));
console.log(JSON.stringify({ type: "message", role: "assistant", content: "Hello from ", delta: true }));
console.log(JSON.stringify({ type: "message", role: "assistant", content: "Antigravity 3p!", delta: true }));
console.log(JSON.stringify({
  type: "result",
  status: "success",
  stats: { input_tokens: 18, output_tokens: 9, total_tokens: 27 }
}));
`,
    );

    const baseAnthropic = createDemoPool(NOW).find((a) => a.provider === "anthropic");
    if (!baseAnthropic) throw new Error("missing demo anthropic account");

    const claudeSub1: AccountRecord = {
      ...baseAnthropic,
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planGroup: "anthropic:sub-111111",
      adapterKind: "claude_cli",
      useHostHome: false,
      vaultDir: "claude-max-1",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      health: "healthy",
      activeTasks: 0,
      quota: {
        capturedAt: new Date(NOW).toISOString(),
        source: "cli_rpc",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.9,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(NOW + 2 * HOUR_MS).toISOString(),
          },
        ],
      },
    };
    const claudeSub2: AccountRecord = {
      ...claudeSub1,
      id: "claude-max-2",
      label: "Claude Max #2",
      planGroup: "anthropic:sub-222222",
      vaultDir: "claude-max-2",
      quota: {
        capturedAt: new Date(NOW).toISOString(),
        source: "cli_rpc",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.85,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(NOW + 3 * HOUR_MS).toISOString(),
          },
        ],
      },
    };
    const agyDualPool: AccountRecord = {
      ...claudeSub1,
      id: "antigravity-host",
      label: "Antigravity Host",
      provider: "antigravity",
      planGroup: "antigravity:sub-333333",
      adapterKind: "agy_cli",
      vaultDir: "antigravity-host",
      models: ["gemini-4-neon-high", "claude-opus-5-5-high", "claude-sonnet-5-5-high"],
      quotaPools: {
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
      },
      quota: {
        capturedAt: new Date(NOW).toISOString(),
        source: "cli_rpc",
        windows: [
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.8,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(NOW + 4 * HOUR_MS).toISOString(),
          },
        ],
      },
    };

    const claude1Adapter = new ClaudeCliAdapter({ binary: claudeFail1, headraceHome: home });
    const claude2Adapter = new ClaudeCliAdapter({ binary: claudeFail2, headraceHome: home });
    const agyAdapter = new AgyCliAdapter({ binary: agyOk, headraceHome: home });

    const routedClaude1: ProviderAdapter = {
      name: "claude-1-router",
      supports: (a) => a.id === "claude-max-1",
      complete: (a, r, s) => claude1Adapter.complete(a, r, s),
      completeStream: (a, r, c, s) => claude1Adapter.completeStream(a, r, c, s),
    };
    const routedClaude2: ProviderAdapter = {
      name: "claude-2-router",
      supports: (a) => a.id === "claude-max-2",
      complete: (a, r, s) => claude2Adapter.complete(a, r, s),
      completeStream: (a, r, c, s) => claude2Adapter.completeStream(a, r, c, s),
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: [claudeSub1, claudeSub2, agyDualPool],
      adapters: new AdapterRegistry([routedClaude1, routedClaude2, agyAdapter]),
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    // 1. POST /v1/messages/count_tokens returns deterministic input_tokens + request-id, while GET stays 404
    const countPost = await fetch(`${gw.url}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-opus-4-6-20260205",
        system: [
          { type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral" } },
        ],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "document",
                title: "spec.txt",
                source: { type: "text", media_type: "text/plain", data: "Requirements doc" },
              },
              { type: "text", text: "Summarize this spec." },
            ],
          },
        ],
        thinking: { type: "enabled", budget_tokens: 4096 },
      }),
    });
    expect(countPost.status).toBe(200);
    expect(countPost.headers.get("request-id")).toMatch(/^req_headrace_/);
    const countJson = (await countPost.json()) as { input_tokens: number };
    expect(countJson.input_tokens).toBeGreaterThan(10);

    const countGet = await fetch(`${gw.url}/v1/messages/count_tokens`);
    expect(countGet.status).toBe(404);
    const countGetBody = (await countGet.json()) as { type: string; error: { type: string } };
    expect(countGetBody.type).toBe("error");
    expect(countGetBody.error.type).toBe("not_found_error");

    // 2. Full 3-hop SSE failover: Claude Max #1 (429) -> Claude Max #2 (429) -> Antigravity 3p (200)
    const sseRes = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-opus-4-6-20260205",
        max_tokens: 512,
        stream: true,
        top_p: 0.9,
        stop_sequences: ["STOP_HERE"],
        thinking: { type: "enabled", budget_tokens: 10000 },
        output_config: { effort: "high" },
        metadata: { user_id: "claude-code-session-user-1" },
        system: [{ type: "text", text: "Be concise.", cache_control: { type: "ephemeral" } }],
        messages: [
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_1", content: [] },
              {
                type: "document",
                title: "notes.md",
                source: { type: "text", media_type: "text/plain", data: "Notes body" },
              },
              { type: "text", text: "Say hello from failover." },
            ],
          },
        ],
      }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("request-id")).toMatch(/^req_headrace_/);
    expect(sseRes.headers.get("x-headrace-account")).toBe("antigravity-host");
    expect(sseRes.headers.get("x-headrace-model")).toBe("claude-opus-5-5-high");
    expect(sseRes.headers.get("x-headrace-requested-model")).toBe("claude-opus-4-6-20260205");
    expect(sseRes.headers.get("x-headrace-attempts")).toBe("3");

    const sseBody = await sseRes.text();
    expect(sseBody).toContain("event: message_start");
    expect(sseBody).toContain("Hello from ");
    expect(sseBody).toContain("Antigravity 3p!");
    expect(sseBody).toContain("event: message_stop");

    // Verify Claude CLI received `--effort high` on attempt 1 before failing over!
    const loggedArgs = JSON.parse(fs.readFileSync(argvLogPath, "utf8")) as string[];
    const effortIdx = loggedArgs.indexOf("--effort");
    expect(effortIdx).toBeGreaterThanOrEqual(0);
    expect(loggedArgs[effortIdx + 1]).toBe("high");

    // 3. HTTP Pool CRUD strictly forbids creating anthropic_compat (matching openai_compat boundary)
    const forbidCrud = await fetch(`${gw.url}/api/pool/accounts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "evil-anthropic",
        provider: "anthropic",
        adapterKind: "anthropic_compat",
        models: ["claude-opus-4-6"],
      }),
    });
    expect(forbidCrud.status).toBe(403);

    // 4. Native anthropic_compat upstream forwards thinking/effort/stop_sequences/top_p and echoes stop_sequence
    let capturedUpstreamBody: Record<string, unknown> | null = null;
    const fakeAnthropicServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      capturedUpstreamBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_native_1",
          type: "message",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [{ type: "text", text: "Native Anthropic reply" }],
          stop_reason: "stop_sequence",
          stop_sequence: "END_SEQ",
          usage: { input_tokens: 15, output_tokens: 6 },
        }),
      );
    });
    await new Promise<void>((resolve) =>
      fakeAnthropicServer.listen(0, "127.0.0.1", () => resolve()),
    );
    openServers.push(fakeAnthropicServer);
    const nativePort = (fakeAnthropicServer.address() as AddressInfo).port;

    const nativeGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: makeTempDir("headrace-v11-e2e-native-"),
      accounts: [
        {
          ...baseAnthropic,
          id: "anthropic-direct",
          label: "Anthropic Direct",
          adapterKind: "anthropic_compat",
          billingKind: "local_free",
          baseUrl: `http://127.0.0.1:${nativePort}`,
          models: ["claude-opus-4-6"],
          health: "healthy",
          cooldownUntil: undefined,
          activeTasks: 0,
        },
      ],
      adapters: new AdapterRegistry([new AnthropicCompatAdapter()]),
      nowMs: () => NOW,
    });
    openGateways.push(nativeGw);

    const nativeRes = await fetch(`${nativeGw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-opus-4-6[1m]",
        max_tokens: 2048,
        stop_sequences: ["END_SEQ"],
        output_config: { effort: "medium" },
        messages: [{ role: "user", content: "Echo stop sequence" }],
      }),
    });
    expect(nativeRes.status).toBe(200);
    const nativeJson = (await nativeRes.json()) as {
      stop_reason: string;
      stop_sequence: string | null;
    };
    expect(nativeJson.stop_reason).toBe("stop_sequence");
    expect(nativeJson.stop_sequence).toBe("END_SEQ");
    expect(capturedUpstreamBody).toMatchObject({
      model: "claude-opus-4-6",
      stop_sequences: ["END_SEQ"],
      output_config: { effort: "medium" },
    });
  });

  it("wires Cockpit Dashboard Arena & Alerts cards, shortcuts 6/7, 24-Tool MCP, and all 3 Browser QA polish items with zero unsafe DOM APIs", async () => {
    const html = renderDashboardHtml();

    // Strict zero-XSS / zero-storage / minimal node:vm compatibility
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("outerHTML");
    expect(html).not.toContain("insertAdjacentHTML");
    expect(html).not.toContain("document.write");
    expect(html).not.toMatch(/\beval\s*\(/);
    expect(html).not.toContain("new Function");
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("sessionStorage");
    expect(html).not.toContain("document.cookie");

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    const inlineScript = scriptMatch?.[1] ?? "";
    expect(inlineScript).toBeTruthy();
    expect(inlineScript).not.toContain("querySelector");
    expect(inlineScript).not.toContain("classList");
    expect(() => new vm.Script(inlineScript, { filename: "v11-cockpit.js" })).not.toThrow();

    // Arena + Alerts + 26-Tool MCP markers
    expect(html).toContain("26-Tool MCP");
    expect(html).toContain('id="arena-card"');
    expect(html).toContain('id="qa-tab-arena"');
    expect(html).toContain('id="alerts-banner"');
    expect(html).toContain('id="alerts-card"');
    expect(html).toContain('id="jump-arena-btn"');
    expect(html).toContain('id="jump-alerts-btn"');

    // Polish (a): #hive-query responsive CSS
    expect(html).toContain("#hive-query { flex: 1 1 320px; min-width: 240px; }");
    expect(html).toMatch(
      /@media \(max-width: 720px\)[\s\S]*#hive-query\s*\{\s*flex:\s*1 1 100%;\s*min-width:\s*0;\s*width:\s*100%;\s*\}/,
    );

    // Polish (b): crisp placeholder & aria-label on #compose-goal, #chat-prompt, and Routing Simulator selects
    expect(html).toMatch(/id="compose-goal"[^>]*placeholder="[^"]+"[^>]*aria-label="[^"]+"/);
    expect(html).toMatch(/id="chat-prompt"[^>]*placeholder="[^"]+"[^>]*aria-label="[^"]+"/);
    expect(html).toMatch(/id="route-class"[^>]*aria-label="[^"]+"/);
    expect(html).toMatch(/id="route-preset"[^>]*aria-label="[^"]+"/);
    expect(html).toMatch(/id="route-weight"[^>]*aria-label="[^"]+"/);

    // Polish (c): consistent locked empty states on Infra, Telemetry, and Usage cards when unauthenticated
    expect(html).toContain(
      'id="infra-locked-note" style="display:none;">Locked — unlock with Bearer token above to load live data.</div>',
    );
    expect(html).toContain(
      'id="telemetry-locked-note" style="display:none;">Locked — unlock with Bearer token above to load live data.</div>',
    );
    expect(html).toContain(
      'id="usage-locked-note" style="display:none;">Locked — unlock with Bearer token above to load live data.</div>',
    );

    // Run in minimal node:vm to verify 401 shows locked notes and shortcuts 6 & 7 scroll Arena & Alerts
    interface MockEl {
      id: string;
      tag: string;
      tagName: string;
      className: string;
      title: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      style: Record<string, string>;
      options: MockEl[];
      children: MockEl[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      append: (...nodes: MockEl[]) => void;
      replaceChildren: () => void;
      addEventListener: (ev: string, fn: (e: unknown) => void) => void;
      scrollIntoView: () => void;
      focus: () => void;
    }

    const scrolled: string[] = [];
    const elements = new Map<string, MockEl>();
    const docListeners: Record<string, Array<(ev: unknown) => void>> = {};
    const makeEl = (tag = "div", id = ""): MockEl => {
      const node: MockEl = {
        id,
        tag,
        tagName: tag.toUpperCase(),
        className: "",
        title: "",
        value: "",
        checked: false,
        disabled: false,
        textContent: "",
        style: {},
        options: [],
        children: [],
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

    const ctx = vm.createContext({
      document: {
        getElementById: getEl,
        createElement: (tag: string) => makeEl(tag),
        body: makeEl("body", "body"),
        addEventListener(ev: string, fn: (e: unknown) => void) {
          docListeners[ev] ??= [];
          docListeners[ev].push(fn);
        },
      },
      window: { location: { origin: "http://127.0.0.1:7842" } },
      navigator: {},
      fetch: async () => ({
        ok: false,
        status: 401,
        headers: new Headers(),
        json: async () => ({ error: "Unauthorized" }),
      }),
      AbortController,
      TextDecoder,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      console,
    });

    vm.runInContext(inlineScript, ctx);
    await new Promise((r) => setTimeout(r, 40));

    // Unauthenticated 401 reveals consistent locked empty states on Infra, Telemetry, Usage
    expect(getEl("infra-locked-note").style.display).toBe("block");
    expect(getEl("telemetry-locked-note").style.display).toBe("block");
    expect(getEl("usage-locked-note").style.display).toBe("block");

    // Keyboard shortcuts 6 & 7 scroll Arena and Alerts cards
    for (const fn of docListeners.keydown ?? []) {
      fn({ key: "6", target: { tagName: "BODY" }, preventDefault() {} });
    }
    for (const fn of docListeners.keydown ?? []) {
      fn({ key: "7", target: { tagName: "BODY" }, preventDefault() {} });
    }
    expect(scrolled).toEqual(["arena-card", "alerts-card"]);

    // Quick-Action Arena tab switches cleanly
    getEl("qa-tab-arena").listeners.click?.[0]?.({});
    expect(getEl("qa-panel-arena").style.display).toBe("");
    expect(getEl("qa-panel-ask").style.display).toBe("none");
  });

  it("cancels and suppresses in-flight Alerts & Arena fetches on Lock Session and clears all residual state", async () => {
    const html = renderDashboardHtml();
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();

    interface MockEl {
      id: string;
      tag: string;
      tagName: string;
      className: string;
      title: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      style: Record<string, string>;
      options: MockEl[];
      children: MockEl[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      append: (...nodes: MockEl[]) => void;
      replaceChildren: () => void;
      addEventListener: (ev: string, fn: (e: unknown) => void) => void;
      scrollIntoView: () => void;
      focus: () => void;
    }

    const elements = new Map<string, MockEl>();
    const makeEl = (tag = "div", id = ""): MockEl => {
      const node: MockEl = {
        id,
        tag,
        tagName: tag.toUpperCase(),
        className: "",
        title: "",
        value: "",
        checked: false,
        disabled: false,
        textContent: "",
        style: {},
        options: [],
        children: [],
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
        scrollIntoView() {},
        focus() {},
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);
    getEl("connect-target").value = "mcp";
    getEl("alerts-status-filter").value = "open";
    getEl("alerts-severity-filter").value = "";

    const sampleAlertPayload = {
      capturedAt: new Date(NOW).toISOString(),
      thresholds: {
        warnRemainingPercent: 20,
        criticalRemainingPercent: 5,
        surplusHoursThreshold: 18,
      },
      alerts: [
        {
          id: "alrt_sensitive_1",
          kind: "low_quota_critical",
          severity: "critical",
          status: "active",
          accountId: "claude-max-1",
          accountLabel: "Claude Max #1",
          windowKind: "burst_5h",
          remainingPercent: 3,
          hoursUntilReset: 1.5,
          title: "Critical quota: Claude Max #1",
          message: "Sensitive active alert payload.",
        },
      ],
      summary: {
        totalActive: 1,
        unacknowledged: 1,
        critical: 1,
        warning: 0,
        info: 0,
        acknowledged: 0,
        resolvedHistory: 0,
      },
    };

    const sampleArenaRecord = {
      arenaId: "arena_lock_race_1",
      status: "completed",
      dryRun: false,
      contestants: [
        {
          slotIndex: 0,
          accountId: "claude-max-1",
          modelId: "claude-opus-4-6",
          family: "anthropic",
          status: "completed",
          ttftMs: 90,
          durationMs: 250,
          tokensPerSec: 80,
          usage: { promptTokens: 20, completionTokens: 40, totalTokens: 60 },
          estimatedApiEquivalentUsd: 0.002,
          output: "SENSITIVE ARENA SECRET OUTPUT",
          quotaImpact: { billingKind: "subscription", afterRemainingPercent: 60 },
        },
      ],
      winners: {
        fastest: { modelId: "claude-opus-4-6", metric: "250ms" },
      },
      judge: {
        status: "completed",
        judgeModelId: "gpt-5.3-codex",
        judgeFamily: "openai",
        judgeCrossFamily: true,
        verdictSummary: "SENSITIVE JUDGE VERDICT",
        scores: [],
      },
    };

    let holdNextRequests = false;
    let return401OnArena = false;
    const heldResponses: Array<{
      url: string;
      signal?: AbortSignal;
      resolve: () => void;
    }> = [];
    const sseRequests: Array<{ headers: Record<string, string>; signal?: AbortSignal }> = [];

    const mockFetch = (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const hdrs = (init?.headers ?? {}) as Record<string, string>;

      if (url.startsWith("/api/alerts/events")) {
        sseRequests.push({ headers: { ...hdrs }, signal: init?.signal ?? undefined });
        const encoder = new TextEncoder();
        let sent = false;
        const body = {
          getReader() {
            return {
              async read() {
                if (!sent) {
                  sent = true;
                  return {
                    done: false,
                    value: encoder.encode("id: 42\nevent: keepalive\ndata: {}\n\n"),
                  };
                }
                return await new Promise<{ done: true; value: undefined }>((resolve) => {
                  const sig = init?.signal;
                  if (sig?.aborted) {
                    resolve({ done: true, value: undefined });
                  } else {
                    sig?.addEventListener(
                      "abort",
                      () => resolve({ done: true, value: undefined }),
                      { once: true },
                    );
                  }
                });
              },
            };
          },
        };
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "text/event-stream" }),
          body,
        });
      }

      if (return401OnArena && url.startsWith("/api/arena")) {
        return Promise.resolve({
          ok: false,
          status: 401,
          headers: new Headers(),
          json: async () => ({ error: "Unauthorized" }),
        });
      }

      if (holdNextRequests && (url.startsWith("/api/alerts") || url.startsWith("/api/arena"))) {
        return new Promise((resolveFetch) => {
          const payload = url.startsWith("/api/alerts/evaluate")
            ? { transitionsCount: 1, summary: sampleAlertPayload.summary }
            : url.startsWith("/api/alerts")
              ? sampleAlertPayload
              : url.startsWith("/api/arena?")
                ? { runs: [sampleArenaRecord] }
                : sampleArenaRecord;
          heldResponses.push({
            url: `${method} ${url}`,
            signal: init?.signal ?? undefined,
            resolve: () =>
              resolveFetch({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => payload,
              }),
          });
        });
      }

      if (url === "/api/pool/status") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            summary: {
              totalAccounts: 0,
              healthyAccounts: 0,
              throttledAccounts: 0,
              authExpiredAccounts: 0,
              urgentDrainAccounts: [],
            },
            authDiagnostics: [],
            accounts: [],
            hive: { activeBlackboardCount: 0, activeMemoryCount: 0, workspaces: [] },
            authRequired: true,
            poolAdminMode: "open_loopback",
          }),
        });
      }
      if (url.startsWith("/api/alerts")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => sampleAlertPayload,
        });
      }
      if (url.startsWith("/api/arena?")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ runs: [sampleArenaRecord] }),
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
      if (url.startsWith("/api/arena/")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => sampleArenaRecord,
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
        body: makeEl("body", "body"),
        addEventListener() {},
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
    await new Promise((r) => setTimeout(r, 40));

    // Verify initial authenticated load populated Alerts banner/list, SSE stream, and Arena recent runs
    expect(getEl("alerts-banner").style.display).toBe("flex");
    expect(getEl("alerts-banner-msg").textContent).toContain("Critical quota: Claude Max #1");
    expect(getEl("alerts-list").children.length).toBeGreaterThan(0);
    expect(getEl("arena-recent-strip").children.length).toBeGreaterThan(1);
    expect(sseRequests).toHaveLength(1);

    // Start in-flight Alerts (GET + POST evaluate) AND Arena (POST /api/arena + GET /api/arena/:id) fetches
    holdNextRequests = true;
    getEl("alerts-refresh-btn").listeners.click?.[0]?.({});
    getEl("alerts-evaluate-btn").listeners.click?.[0]?.({});

    const arenaUi = (
      ctx as {
        __headraceArenaUi: {
          loadArenaById: (id: string) => Promise<void>;
          runArenaFromCard: () => void;
        };
      }
    ).__headraceArenaUi;
    getEl("arena-prompt").value = "Sensitive prompt";
    arenaUi.runArenaFromCard();
    void arenaUi.loadArenaById("arena_lock_race_1");
    await new Promise((r) => setTimeout(r, 15));

    expect(heldResponses.some((h) => h.url.startsWith("GET /api/alerts?"))).toBe(true);
    expect(heldResponses.some((h) => h.url.startsWith("POST /api/alerts/evaluate"))).toBe(true);
    expect(heldResponses.some((h) => h.url === "POST /api/arena")).toBe(true);
    expect(heldResponses.some((h) => h.url === "GET /api/arena/arena_lock_race_1")).toBe(true);

    // Click Lock Session while all 4 requests + SSE stream are still in flight!
    getEl("lock-gateway-btn").listeners.click?.[0]?.({});

    // Every in-flight AbortSignal (Alerts, Arena, and SSE) MUST be aborted immediately
    expect(sseRequests[0]?.signal?.aborted).toBe(true);
    for (const held of heldResponses) {
      expect(held.signal?.aborted, `expected abort on ${held.url}`).toBe(true);
    }

    // All residual UI state cleared immediately (alerts-list shows explicit locked note, zero sensitive data)
    expect(getEl("alerts-banner").style.display).toBe("none");
    expect(getEl("alerts-banner-msg").textContent).toBe("");
    expect(getEl("alerts-banner-badge").textContent).toBe("0 Alerts");
    expect(getEl("alerts-list").children).toHaveLength(1);
    expect(getEl("alerts-list").children[0]?.textContent).toBe(
      "Locked — unlock with Bearer token above to load live data.",
    );
    expect(getEl("alerts-count-badge").textContent).toBe("locked");
    expect(getEl("arena-status-pill").textContent).toBe("idle");
    expect(getEl("arena-table-wrap").children).toHaveLength(0);
    expect(getEl("arena-responses-grid").children).toHaveLength(0);
    expect(getEl("arena-judge-out").textContent).toBe("");

    // Now resolve ALL stale in-flight promises with sensitive payloads -> NONE may paint onto locked UI
    for (const held of heldResponses) {
      held.resolve();
    }
    await new Promise((r) => setTimeout(r, 30));

    expect(getEl("alerts-banner").style.display).toBe("none");
    expect(getEl("alerts-banner-msg").textContent).toBe("");
    expect(getEl("alerts-list").children).toHaveLength(1);
    expect(getEl("alerts-list").children[0]?.textContent).toBe(
      "Locked — unlock with Bearer token above to load live data.",
    );
    expect(getEl("alerts-action-out").textContent).toBe("");
    expect(getEl("arena-status-pill").textContent).toBe("idle");
    expect(getEl("arena-table-wrap").children).toHaveLength(0);
    expect(getEl("arena-responses-grid").children).toHaveLength(0);
    expect(getEl("arena-judge-out").textContent).toBe("");

    // Unlocking again reconnects SSE WITHOUT leaking pre-lock Last-Event-ID ("42")
    holdNextRequests = false;
    getEl("auth-token-input").value = "fresh-session-token";
    getEl("auth-unlock-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 40));
    expect(sseRequests).toHaveLength(2);
    expect(sseRequests[1]?.headers["last-event-id"]).toBeUndefined();

    // HTTP 401 on an Arena request invokes handleAuthExpired and locks the dashboard
    return401OnArena = true;
    await arenaUi.loadArenaById("arena_lock_race_1");
    await new Promise((r) => setTimeout(r, 20));
    expect(getEl("auth-banner").style.display).toBe("block");
    expect(getEl("alerts-banner").style.display).toBe("none");
    expect(getEl("arena-table-wrap").children).toHaveLength(0);
  });
});
