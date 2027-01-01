import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  type ProviderAdapter,
} from "@headrace/adapters";
import {
  type AccountRecord,
  type ArenaRunRecord,
  AuthBroker,
  GUARDRAIL_DAILY_EPISODE_KEY,
  GUARDRAIL_MONTHLY_EPISODE_KEY,
  HeadraceStore,
  HiveMemoryStore,
  type QuotaAlertRecord,
  saveGuardrailsConfig,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  HEADRACE_ALERTS_MCP_TOOL,
  MACOS_OSASCRIPT_PATH,
  createAlertService,
  handleAlertsMcpCall,
  sanitizeMacOsNotificationArg,
} from "../src/alertService.js";
import { HEADRACE_MCP_TOOLS, handleMcpJsonRpcRequest } from "../src/mcp.js";
import { type RunningGateway, startGateway } from "../src/server.js";

const BASE_NOW = Date.parse("2026-12-29T19:00:00.000Z");
const DAY_MS = 86_400_000;

const tempDirs: string[] = [];
const gateways: RunningGateway[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v16-guardrails-gw-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (gateways.length > 0) {
    const gw = gateways.pop();
    if (gw) await gw.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makePool(nowMs = BASE_NOW, includeLocal = true): AccountRecord[] {
  const capturedAt = new Date(nowMs).toISOString();
  const resetsAt = new Date(nowMs + 4 * DAY_MS).toISOString();
  const pool: AccountRecord[] = [
    {
      id: "claude-1",
      label: "Claude Max alice@example.com",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-111111",
      billingKind: "subscription",
      models: ["claude-opus-4-6"],
      maxConcurrency: 4,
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
            remainingFraction: 0.7,
            windowDurationMs: 7 * DAY_MS,
            resetsAt,
          },
        ],
      },
    },
    {
      id: "gemini-1",
      label: "Gemini Ultra",
      provider: "google",
      planName: "gemini-ultra",
      planGroup: "google:sub-222222",
      billingKind: "subscription",
      models: ["gemini-2.5-pro"],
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
            remainingFraction: 0.75,
            windowDurationMs: 7 * DAY_MS,
            resetsAt,
          },
        ],
      },
    },
    {
      id: "codex-1",
      label: "Codex Pro",
      provider: "openai",
      planName: "chatgpt-pro",
      planGroup: "openai:sub-333333",
      billingKind: "subscription",
      models: ["gpt-5.3-codex"],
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
            remainingFraction: 0.8,
            windowDurationMs: 7 * DAY_MS,
            resetsAt,
          },
        ],
      },
    },
  ];
  if (includeLocal) {
    pool.push({
      id: "ollama-1",
      label: "Ollama Local",
      provider: "local",
      planName: "ollama",
      billingKind: "local_free",
      models: ["qwen3-coder-local"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.95,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [],
      },
    });
  }
  return pool;
}

function seedSpend(homeDir: string, usd: number, atMs = BASE_NOW - 1_800_000): void {
  const store = new HeadraceStore(homeDir);
  store.initDirs();
  store.appendLedgerEntry({
    timestamp: new Date(atMs).toISOString(),
    accountId: "claude-1",
    accountLabel: "Claude Max",
    provider: "anthropic",
    billingKind: "subscription",
    modelId: "claude-opus-4-6",
    taskClass: "backend_implementation",
    promptTokens: 500_000,
    completionTokens: 500_000,
    totalTokens: 1_000_000,
    spilloverUrgency: 0.7,
    paceRatio: 1.4,
    rescuedSpillover: true,
    estimatedAvoidedPaygUsd: usd,
  });
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (collected: string) => boolean,
  timeoutMs = 4_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const next = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining),
      ),
    ]);
    if (next.value) {
      buf += decoder.decode(next.value, { stream: true });
      if (predicate(buf)) return buf;
    }
    if (next.done) break;
  }
  return buf;
}

function makeMockArenaAdapter(opts: {
  dispatched: Array<{ accountId: string; model: string; isJudge: boolean }>;
  contestantTokens: number;
}): ProviderAdapter {
  const buildJudgeJson = (userPrompt: string): string => {
    const labels = [...userPrompt.matchAll(/<candidate id="([A-D])">/g)].map((m) => m[1] ?? "A");
    const uniqueLabels = labels.length > 0 ? [...new Set(labels)] : ["A", "B"];
    return JSON.stringify({
      scores: uniqueLabels.map((label, idx) => ({
        label,
        accuracy: idx === 0 ? 9 : 8,
        completeness: 8,
        clarity: 9,
        conciseness: 8,
        overallScore: idx === 0 ? 8.8 : 8.1,
        rationale: `Candidate ${label} solid.`,
      })),
      winnerLabel: uniqueLabels[0],
      verdictSummary: `Candidate ${uniqueLabels[0]} leads slightly.`,
    });
  };

  return {
    name: "v16-arena-guardrails-adapter",
    supports: () => true,
    async complete(account: AccountRecord, request: CompletionRequest) {
      const isJudge = request.messages.some((m) => m.role === "system");
      opts.dispatched.push({ accountId: account.id, model: request.model, isJudge });
      const content = isJudge
        ? buildJudgeJson(request.messages[1]?.content ?? "")
        : `Answer from ${account.id}/${request.model}`;
      const promptTokens = isJudge ? 200 : Math.floor(opts.contestantTokens / 2);
      const completionTokens = isJudge ? 100 : opts.contestantTokens - promptTokens;
      return {
        ok: true,
        response: {
          id: `resp_${account.id}_${opts.dispatched.length}`,
          model: request.model,
          content,
          finishReason: "stop",
          usage: {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
          },
        },
      };
    },
    async completeStream(
      account: AccountRecord,
      request: CompletionRequest,
      callbacks: CompletionStreamCallbacks,
    ) {
      const res = await this.complete(account, request);
      if (res.ok && res.response.content) {
        callbacks.onStart?.({ id: res.response.id, model: res.response.model });
        callbacks.onDelta(res.response.content);
        callbacks.onDone?.(res.response);
      }
      return res;
    },
  };
}

describe("v1.6.0 Pillar 1 — Gateway Guardrail Alerts, SSE, MCP & Arena Spend Re-check", () => {
  it("preserves the 26-tool MCP invariant and documents guardrail budget alerts on headrace_alerts", () => {
    expect(HEADRACE_MCP_TOOLS).toHaveLength(26);
    expect(HEADRACE_ALERTS_MCP_TOOL.name).toBe("headrace_alerts");
    expect(HEADRACE_ALERTS_MCP_TOOL.description).toContain("guardrail_soft_budget");
    expect(HEADRACE_ALERTS_MCP_TOOL.description).toContain("guardrail_hard_budget");
  });

  it("emits, escalates, streams via SSE, notifies safely, and resolves guardrail budget alerts via live HTTP + offline MCP", async () => {
    const home = makeTempHome();
    seedSpend(home, 15);

    const authToken = "hr_v16_alert_auth_token_11111";
    const adminToken = "hr_v16_alert_admin_token_22222";
    const authHeaders = { authorization: `Bearer ${authToken}` };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    const macOsCalls: Array<{ file: string; args: readonly string[] }> = [];
    const webhookBodies: Array<Record<string, unknown>> = [];
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makePool(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
      enableMacOsNotifications: true,
      alertPlatform: "darwin",
      alertWebhookUrl: "https://hooks.example.com/headrace-alerts",
      alertFetchImpl: (async (_input, init) => {
        if (typeof init?.body === "string") {
          webhookBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
      alertExecFileImpl: (file, args, _opts, cb) => {
        macOsCalls.push({ file, args });
        cb(null, "", "");
      },
    });
    gateways.push(gw);

    // Query hygiene & 405 + Allow + security headers on /api/alerts*
    const dupQueryRes = await fetch(`${gw.url}/api/alerts?status=open&status=all`, {
      headers: authHeaders,
    });
    expect(dupQueryRes.status).toBe(400);
    const hostileQueryRes = await fetch(`${gw.url}/api/alerts?cwd=/etc`, {
      headers: authHeaders,
    });
    expect(hostileQueryRes.status).toBe(400);
    const methodRes = await fetch(`${gw.url}/api/alerts`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(methodRes.status).toBe(405);
    expect(methodRes.headers.get("allow")).toBe("GET");
    expect(methodRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(methodRes.headers.get("cache-control")).toBe("no-store");

    // 1. Guardrails disabled by default -> POST /api/alerts/evaluate emits 0 guardrail alerts
    const disabledEval = await fetch(`${gw.url}/api/alerts/evaluate`, {
      method: "POST",
      headers: adminHeaders,
      body: "{}",
    });
    expect(disabledEval.status).toBe(200);
    const disabledBody = (await disabledEval.json()) as { alerts: QuotaAlertRecord[] };
    expect(disabledBody.alerts.filter((a) => a.accountId === "guardrails")).toHaveLength(0);

    // Connect SSE listener before enabling guardrails
    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${gw.url}/api/alerts/events`, {
      headers: authHeaders,
      signal: sseCtrl.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) return;
    await readSseUntil(reader, (s) => s.includes("event: alert_snapshot"));

    // 2. Enable guardrails with softDailyUsd=10, hardDailyUsd=25 -> spend=$15 triggers guardrail_soft_budget!
    expect(
      (
        await fetch(`${gw.url}/api/guardrails`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            mode: "replace",
            enabled: true,
            softDailyUsd: 10,
            hardDailyUsd: 25,
            softMonthlyUsd: 100,
            hardMonthlyUsd: 200,
            onBudgetExceeded: "downgrade_local",
          }),
        })
      ).status,
    ).toBe(200);

    const softEval = await fetch(`${gw.url}/api/alerts/evaluate`, {
      method: "POST",
      headers: adminHeaders,
      body: "{}",
    });
    expect(softEval.status).toBe(200);
    const softBody = (await softEval.json()) as { alerts: QuotaAlertRecord[] };
    const softAlert = softBody.alerts.find((a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY);
    expect(softAlert?.kind).toBe("guardrail_soft_budget");
    expect(softAlert?.severity).toBe("warning");
    expect(softAlert?.accountLabel).toBe("Spend Guardrails");
    expect(softAlert?.provider).toBe("custom");
    expect(softAlert?.resetsAt).toBe("2026-12-30T00:00:00.000Z");

    const sseSoft = await readSseUntil(
      reader,
      (s) => s.includes("event: alert_triggered") && s.includes("guardrail_soft_budget"),
    );
    expect(sseSoft).toContain("guardrail_soft_budget");
    expect(sseSoft).not.toContain("alice@example.com");
    expect(sseSoft).not.toContain(home);

    // Verify macOS osascript received positional argv safely without shell interpolation
    expect(macOsCalls.length).toBeGreaterThanOrEqual(1);
    expect(macOsCalls[0]?.file).toBe(MACOS_OSASCRIPT_PATH);
    expect(macOsCalls[0]?.args).toContain("--");

    // Verify webhook received sanitized guardrail_soft_budget payload
    await new Promise((r) => setTimeout(r, 30));
    expect(
      webhookBodies.some(
        (b) =>
          b.event === "alert_triggered" &&
          (b.alert as QuotaAlertRecord | undefined)?.kind === "guardrail_soft_budget",
      ),
    ).toBe(true);
    expect(JSON.stringify(webhookBodies)).not.toContain("alice@example.com");
    expect(JSON.stringify(webhookBodies)).not.toContain(home);

    // 3. Lower hardDailyUsd to 12 (spend=$15 >= $12) -> escalates to guardrail_hard_budget over SSE!
    expect(
      (
        await fetch(`${gw.url}/api/guardrails`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            mode: "merge",
            hardDailyUsd: 12,
          }),
        })
      ).status,
    ).toBe(200);

    const hardEval = await fetch(`${gw.url}/api/alerts/evaluate`, {
      method: "POST",
      headers: adminHeaders,
      body: "{}",
    });
    expect(hardEval.status).toBe(200);
    const hardBody = (await hardEval.json()) as { alerts: QuotaAlertRecord[] };
    const hardAlert = hardBody.alerts.find((a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY);
    expect(hardAlert?.kind).toBe("guardrail_hard_budget");
    expect(hardAlert?.severity).toBe("critical");

    const sseEsc = await readSseUntil(
      reader,
      (s) => s.includes("event: alert_escalated") && s.includes("guardrail_hard_budget"),
    );
    expect(sseEsc).toContain("guardrail_hard_budget");

    // 4. Disable guardrails -> POST /api/alerts/evaluate resolves guardrail alert and emits alert_resolved over SSE!
    expect(
      (
        await fetch(`${gw.url}/api/guardrails`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({ mode: "merge", enabled: false }),
        })
      ).status,
    ).toBe(200);

    const resolvedEval = await fetch(`${gw.url}/api/alerts/evaluate`, {
      method: "POST",
      headers: adminHeaders,
      body: "{}",
    });
    expect(resolvedEval.status).toBe(200);
    const resolvedBody = (await resolvedEval.json()) as { alerts: QuotaAlertRecord[] };
    expect(resolvedBody.alerts.filter((a) => a.accountId === "guardrails")).toHaveLength(0);

    const sseResEvent = await readSseUntil(
      reader,
      (s) => s.includes("event: alert_resolved") && s.includes("guardrails:budget:daily"),
    );
    expect(sseResEvent).toContain("alert_resolved");

    sseCtrl.abort();
    await reader.cancel().catch(() => {});

    // 5. Offline MCP headrace_alerts (NO alertService) evaluates persisted guardrails.json & ledger spend
    const offlineHome = makeTempHome();
    seedSpend(offlineHome, 150);
    const offlineStore = new HeadraceStore(offlineHome);
    await saveGuardrailsConfig(offlineStore, {
      mode: "replace",
      enabled: true,
      softDailyUsd: 50,
      hardDailyUsd: 100,
      softMonthlyUsd: 120,
      hardMonthlyUsd: 500,
      onBudgetExceeded: "block_non_free",
      nowMs: BASE_NOW,
    });

    const mcpEval = await handleAlertsMcpCall(
      { action: "evaluate" },
      {
        store: offlineStore,
        accounts: makePool(),
        nowMs: BASE_NOW,
        homeDir: offlineHome,
      },
    );
    const mcpAlerts = (mcpEval.alerts as QuotaAlertRecord[]) ?? [];
    const mcpDaily = mcpAlerts.find((a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY);
    const mcpMonthly = mcpAlerts.find((a) => a.episodeKey === GUARDRAIL_MONTHLY_EPISODE_KEY);
    expect(mcpDaily?.kind).toBe("guardrail_hard_budget");
    expect(mcpMonthly?.kind).toBe("guardrail_soft_budget");

    // Disable guardrails offline -> MCP evaluate cleanly resolves both guardrail episodes
    await saveGuardrailsConfig(offlineStore, {
      mode: "merge",
      enabled: false,
      nowMs: BASE_NOW + 60_000,
    });
    const mcpResolved = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "headrace_alerts",
          arguments: { action: "evaluate" },
        },
      },
      {
        accounts: makePool(),
        authBroker: new AuthBroker(),
        store: offlineStore,
        hiveStore: new HiveMemoryStore(offlineHome),
        nowMs: BASE_NOW + 60_000,
        getCachedRadar: () => ({
          scannedAt: new Date(BASE_NOW + 60_000).toISOString(),
          scannedFiles: 0,
          stalledSessions: [],
        }),
        projectSafeAccount: (a) => ({ id: a.id, label: a.label, provider: a.provider }),
      },
    );
    const structured = (
      mcpResolved.response.result as { structuredContent: { alerts: QuotaAlertRecord[] } }
    ).structuredContent;
    expect(structured.alerts.filter((a) => a.accountId === "guardrails")).toHaveLength(0);
    // 6. Verify currentSpend is computed ONLY when guardrails.enabled === true (both AlertService & offline MCP)
    const spyHome = makeTempHome();
    const spyStore = new HeadraceStore(spyHome);
    spyStore.initDirs();
    let serviceSpendCalls = 0;
    let enabledFlag = false;
    const svc = createAlertService({
      store: spyStore,
      getAccounts: () => makePool(),
      getGuardrailsConfig: () => ({
        schemaVersion: 1,
        enabled: enabledFlag,
        softDailyUsd: 10,
        onBudgetExceeded: "warn",
      }),
      getCurrentSpend: () => {
        serviceSpendCalls += 1;
        return { dailyUsd: 15, monthlyUsd: 15 };
      },
      nowMs: () => BASE_NOW,
      env: {},
    });
    try {
      const rOff = await svc.evaluateNow();
      expect(serviceSpendCalls).toBe(0);
      expect(rOff.activeAlerts.filter((a) => a.accountId === "guardrails")).toHaveLength(0);

      enabledFlag = true;
      const rOn = await svc.evaluateNow();
      expect(serviceSpendCalls).toBe(1);
      expect(rOn.activeAlerts.some((a) => a.kind === "guardrail_soft_budget")).toBe(true);

      enabledFlag = false;
      const rOffAgain = await svc.evaluateNow();
      expect(serviceSpendCalls).toBe(1);
      expect(rOffAgain.activeAlerts.filter((a) => a.accountId === "guardrails")).toHaveLength(0);
    } finally {
      svc.close();
    }

    let mcpSpendCalls = 0;
    await handleAlertsMcpCall(
      { action: "evaluate" },
      {
        store: spyStore,
        accounts: makePool(),
        getGuardrailsConfig: () => ({
          schemaVersion: 1,
          enabled: false,
          softDailyUsd: 10,
          onBudgetExceeded: "warn",
        }),
        getCurrentSpend: () => {
          mcpSpendCalls += 1;
          return { dailyUsd: 99, monthlyUsd: 99 };
        },
        nowMs: BASE_NOW,
      },
    );
    expect(mcpSpendCalls).toBe(0);
  });

  it("attaches sanitized guardrails snapshot on live POST /api/arena and re-checks fresh spend before blind judge dispatch", async () => {
    const authToken = "hr_v16_arena_auth_token_11111";
    const adminToken = "hr_v16_arena_admin_token_22222";
    const authHeaders = { authorization: `Bearer ${authToken}` };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    // Scenario A: Non-free pool + block_non_free where initial spend ($9.50) < hardDailyUsd ($10),
    // so 2 contestants run and push spend over $10 -> blind judge is IMMEDIATELY gated (0 judge calls)!
    const homeA = makeTempHome();
    seedSpend(homeA, 9.5);
    const dispatchedA: Array<{ accountId: string; model: string; isJudge: boolean }> = [];
    const adaptersA = new AdapterRegistry([
      makeMockArenaAdapter({
        dispatched: dispatchedA,
        contestantTokens: 200_000, // Each contestant spends >$0.50 PAYG-equivalent -> crosses $10 cap!
      }),
    ]);

    const gwA = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: homeA,
      accounts: makePool(BASE_NOW, false),
      adapters: adaptersA,
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(gwA);

    // Query hygiene & 405 + Allow on /api/arena
    expect(
      (await fetch(`${gwA.url}/api/arena?limit=5&limit=10`, { headers: authHeaders })).status,
    ).toBe(400);
    expect((await fetch(`${gwA.url}/api/arena?cwd=/etc`, { headers: authHeaders })).status).toBe(
      400,
    );
    const delArena = await fetch(`${gwA.url}/api/arena`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delArena.status).toBe(405);
    expect(delArena.headers.get("allow")).toContain("GET");
    expect(delArena.headers.get("allow")).toContain("POST");

    // Disabled guardrails -> dryRun omits guardrails snapshot
    const dryDisabled = await fetch(`${gwA.url}/api/arena`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "Dry run with guardrails disabled",
        count: 2,
        dryRun: true,
      }),
    });
    expect(dryDisabled.status).toBe(200);
    const dryDisabledBody = (await dryDisabled.json()) as ArenaRunRecord;
    expect(dryDisabledBody.guardrails).toBeUndefined();

    expect(
      (
        await fetch(`${gwA.url}/api/guardrails`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            mode: "replace",
            enabled: true,
            defaultReserveFloorPct: 10,
            hardDailyUsd: 10,
            onBudgetExceeded: "block_non_free",
          }),
        })
      ).status,
    ).toBe(200);

    // Enabled guardrails -> dryRun attaches guardrails snapshot cleanly
    const dryEnabled = await fetch(`${gwA.url}/api/arena`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "Dry run with guardrails enabled",
        count: 2,
        dryRun: true,
      }),
    });
    expect(dryEnabled.status).toBe(200);
    const dryEnabledBody = (await dryEnabled.json()) as ArenaRunRecord;
    expect(dryEnabledBody.guardrails?.enabled).toBe(true);
    expect(dryEnabledBody.guardrails?.trafficClass).toBe("arena");
    expect(dryEnabledBody.guardrails?.hardBudgetExceeded).toBe(false);

    const arenaResA = await fetch(`${gwA.url}/api/arena`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        prompt: "Compare B-trees and LSM trees",
        count: 2,
        preset: "quality_first",
        judge: true,
        dryRun: false,
      }),
    });
    expect(arenaResA.status).toBe(200);
    const arenaBodyA = (await arenaResA.json()) as ArenaRunRecord;
    expect(arenaBodyA.status).toBe("completed");
    expect(arenaBodyA.contestants).toHaveLength(2);
    expect(dispatchedA.filter((c) => !c.isJudge)).toHaveLength(2);
    // Blind judge MUST have been skipped with 0 judge upstream calls because contestant spend crossed $10!
    expect(dispatchedA.filter((c) => c.isJudge)).toHaveLength(0);
    expect(arenaBodyA.judge?.status).toBe("skipped");
    expect(arenaBodyA.guardrails).toBeDefined();
    expect(arenaBodyA.guardrails?.enabled).toBe(true);
    expect(arenaBodyA.guardrails?.trafficClass).toBe("arena");
    expect(arenaBodyA.guardrails?.hardBudgetExceeded).toBe(true);
    expect(arenaBodyA.guardrails?.currentSpend.dailyUsd).toBeGreaterThanOrEqual(10);
    // Sanitized: zero emails or temp home paths in persisted/returned record
    const rawA = JSON.stringify(arenaBodyA);
    expect(rawA).not.toContain("alice@example.com");
    expect(rawA).not.toContain(homeA);

    // Scenario B: Pool with ollama-1 + downgrade_local where contestants cross hardDailyUsd ($10)
    // -> blind judge MUST be downgraded strictly onto local_free ollama-1!
    const homeB = makeTempHome();
    seedSpend(homeB, 9.5);
    const dispatchedB: Array<{ accountId: string; model: string; isJudge: boolean }> = [];
    const adaptersB = new AdapterRegistry([
      makeMockArenaAdapter({
        dispatched: dispatchedB,
        contestantTokens: 200_000,
      }),
    ]);

    const gwB = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: homeB,
      accounts: makePool(BASE_NOW, true),
      adapters: adaptersB,
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(gwB);

    expect(
      (
        await fetch(`${gwB.url}/api/guardrails`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            mode: "replace",
            enabled: true,
            hardDailyUsd: 10,
            onBudgetExceeded: "downgrade_local",
          }),
        })
      ).status,
    ).toBe(200);

    const arenaResB = await fetch(`${gwB.url}/api/arena`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        prompt: "Compare Raft and Paxos",
        accounts: ["claude-1", "gemini-1"],
        preset: "quality_first",
        judge: true,
        dryRun: false,
      }),
    });
    expect(arenaResB.status).toBe(200);
    const arenaBodyB = (await arenaResB.json()) as ArenaRunRecord;
    expect(arenaBodyB.status).toBe("completed");
    expect(arenaBodyB.judge?.status).toBe("completed");
    expect(arenaBodyB.judge?.judgeAccountId).toBe("ollama-1");
    expect(dispatchedB.filter((c) => c.isJudge).every((c) => c.accountId === "ollama-1")).toBe(
      true,
    );
    expect(arenaBodyB.guardrails?.hardBudgetExceeded).toBe(true);
    expect(arenaBodyB.guardrails?.action).toBe("downgrade_local");
  });

  it("enforces strict per-route query allowlists on /api/alerts* and /api/arena*, sets no-store/nosniff on SSE 429/503, strips 7-bit/8-bit ANSI in osascript sanitizer, and supports offline MCP list/ack round-trip on guardrail alerts", async () => {
    const home = makeTempHome();
    seedSpend(home, 150);

    const authToken = "hr_v16_hardening_auth_11111";
    const adminToken = "hr_v16_hardening_admin_22222";
    const authHeaders = { authorization: `Bearer ${authToken}` };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makePool(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(gw);

    // 1. GET /api/alerts strict allowlist: allows status/severity/limit; rejects unknown, case-variant dup, exact dup, hostile, malformed %
    expect(
      (
        await fetch(`${gw.url}/api/alerts?status=open&severity=warning&limit=10`, {
          headers: authHeaders,
        })
      ).status,
    ).toBe(200);
    for (const badAlertsQuery of [
      "/api/alerts?unknown=1",
      "/api/alerts?status=open&STATUS=all",
      "/api/alerts?STATUS=open",
      "/api/alerts?status=open&status=all",
      "/api/alerts?cwd=/etc",
      "/api/alerts?__proto__=1",
      "/api/alerts?constructor=1",
      "/api/alerts?prototype=1",
      "/api/alerts?repoDir=/tmp",
      "/api/alerts?status=%ZZ",
      "/api/alerts?%E0%A4%A=1",
      "/api/alerts?status=open%2",
    ]) {
      const r = await fetch(`${gw.url}${badAlertsQuery}`, { headers: authHeaders });
      expect(r.status).toBe(400);
    }

    // 2. GET /api/alerts/events strict allowlist: allows sinceSeq; rejects unknown/case-variant/malformed with no-store & nosniff
    for (const badEventsQuery of [
      "/api/alerts/events?status=open",
      "/api/alerts/events?foo=1",
      "/api/alerts/events?sinceSeq=0&SINCESEQ=1",
      "/api/alerts/events?sinceSeq=%ZZ",
    ]) {
      const r = await fetch(`${gw.url}${badEventsQuery}`, { headers: authHeaders });
      expect(r.status).toBe(400);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // 3. POST /api/alerts/evaluate, /api/alerts/ack-all, /api/alerts/:id/ack reject ANY query parameters with 400
    for (const badPost of [
      "/api/alerts/evaluate?status=open",
      "/api/alerts/evaluate?foo=bar",
      "/api/alerts/evaluate?%ZZ=1",
      "/api/alerts/ack-all?foo=1",
      "/api/alerts/ack-all?status=open",
      "/api/alerts/alrt_test123/ack?foo=1",
      "/api/alerts/alrt_test123/ack?cwd=/etc",
    ]) {
      const r = await fetch(`${gw.url}${badPost}`, {
        method: "POST",
        headers: adminHeaders,
        body: "{}",
      });
      expect(r.status).toBe(400);
    }

    // 4. /api/arena strict per-route allowlist (GET /api/arena -> limit only; POST /api/arena & GET /api/arena/:id -> empty)
    expect((await fetch(`${gw.url}/api/arena?limit=5`, { headers: authHeaders })).status).toBe(200);
    for (const badArenaGet of [
      "/api/arena?foo=bar",
      "/api/arena?limit=5&LIMIT=10",
      "/api/arena?LIMIT=5",
      "/api/arena?limit=%ZZ",
      "/api/arena?__proto__=1",
      "/api/arena/arena_test_1?foo=bar",
      "/api/arena/arena_test_1?limit=5",
    ]) {
      const r = await fetch(`${gw.url}${badArenaGet}`, { headers: authHeaders });
      expect(r.status).toBe(400);
    }
    for (const badArenaPost of ["/api/arena?limit=5", "/api/arena?foo=bar", "/api/arena?%ZZ=1"]) {
      const r = await fetch(`${gw.url}${badArenaPost}`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ prompt: "Compare", count: 2, dryRun: true }),
      });
      expect(r.status).toBe(400);
    }

    // 5. SSE 429 (max subscribers) and 503 (shutting down) responses include Cache-Control: no-store & X-Content-Type-Options: nosniff
    const sseHome = makeTempHome();
    const sseStore = new HeadraceStore(sseHome);
    sseStore.initDirs();
    const tinySseService = createAlertService({
      store: sseStore,
      maxSseSubscribers: 1,
      sseHeartbeatMs: 60_000,
      nowMs: () => BASE_NOW,
      env: {},
    });
    const http = await import("node:http");
    const sseServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      tinySseService.handleSseRequest(req, res, url);
    });
    await new Promise<void>((resolve) => sseServer.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = sseServer.address();
      const sseBase = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      const ctrl1 = new AbortController();
      const sub1 = await fetch(`${sseBase}/api/alerts/events?sinceSeq=0`, {
        signal: ctrl1.signal,
      });
      expect(sub1.status).toBe(200);
      const reader1 = sub1.body?.getReader();
      if (reader1) {
        await readSseUntil(reader1, (s) => s.includes("event: alert_snapshot"));
      }

      const res429 = await fetch(`${sseBase}/api/alerts/events`);
      expect(res429.status).toBe(429);
      expect(res429.headers.get("cache-control")).toBe("no-store");
      expect(res429.headers.get("x-content-type-options")).toBe("nosniff");

      ctrl1.abort();
      await reader1?.cancel().catch(() => {});
      tinySseService.close();

      const res503 = await fetch(`${sseBase}/api/alerts/events`);
      expect(res503.status).toBe(503);
      expect(res503.headers.get("cache-control")).toBe("no-store");
      expect(res503.headers.get("x-content-type-options")).toBe("nosniff");
    } finally {
      tinySseService.close();
      await new Promise<void>((resolve) => sseServer.close(() => resolve()));
    }

    // 6. sanitizeMacOsNotificationArg strips 7-bit CSI/OSC + 8-bit C1 ANSI while preserving lone ESC behavior
    const ESC = String.fromCharCode(0x1b);
    const BEL = String.fromCharCode(0x07);
    expect(sanitizeMacOsNotificationArg("hi\n\r\0\x1bthere")).toBe("hi there");
    const safeOsascriptArg = sanitizeMacOsNotificationArg(
      `${ESC}[31mBudget${ESC}[0m ${ESC}]8;;https://evil.test${BEL}alert${ESC}]8;;${BEL} \u009b32mnow\u009b0m \u009d0;c1title\u009c hr_secret123456`,
    );
    expect(safeOsascriptArg).toBe("Budget alert now [REDACTED]");

    // 7. Offline MCP headrace_alerts evaluate -> list -> ack -> list round-trip on persisted guardrail alerts
    const offlineHome = makeTempHome();
    seedSpend(offlineHome, 150);
    const offlineStore = new HeadraceStore(offlineHome);
    await saveGuardrailsConfig(offlineStore, {
      mode: "replace",
      enabled: true,
      softDailyUsd: 50,
      hardDailyUsd: 100,
      softMonthlyUsd: 120,
      hardMonthlyUsd: 500,
      onBudgetExceeded: "block_non_free",
      nowMs: BASE_NOW,
    });

    const evalOut = await handleAlertsMcpCall(
      { action: "evaluate" },
      { store: offlineStore, accounts: makePool(), nowMs: BASE_NOW, homeDir: offlineHome },
    );
    const evalAlerts = (evalOut.alerts as QuotaAlertRecord[]) ?? [];
    const dailyAlert = evalAlerts.find((a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY);
    const monthlyAlert = evalAlerts.find((a) => a.episodeKey === GUARDRAIL_MONTHLY_EPISODE_KEY);
    expect(dailyAlert?.kind).toBe("guardrail_hard_budget");
    expect(monthlyAlert?.kind).toBe("guardrail_soft_budget");

    const listedActive = await handleAlertsMcpCall(
      { action: "list", status: "active" },
      { store: offlineStore, homeDir: offlineHome },
    );
    expect(((listedActive.alerts as QuotaAlertRecord[]) ?? []).map((a) => a.id)).toContain(
      dailyAlert?.id,
    );

    const ackOut = await handleAlertsMcpCall(
      { action: "ack", alertId: dailyAlert?.id ?? "" },
      { store: offlineStore, nowMs: BASE_NOW + 30_000, homeDir: offlineHome },
    );
    expect(ackOut.action).toBe("ack");
    expect(ackOut.acknowledged).toBe(true);
    expect(ackOut.changed).toBe(true);
    expect((ackOut.alert as QuotaAlertRecord | undefined)?.status).toBe("acknowledged");

    const listedAcked = await handleAlertsMcpCall(
      { action: "list", status: "acknowledged" },
      { store: offlineStore, homeDir: offlineHome },
    );
    expect(((listedAcked.alerts as QuotaAlertRecord[]) ?? []).map((a) => a.id)).toEqual([
      dailyAlert?.id,
    ]);

    const listedStillActive = await handleAlertsMcpCall(
      { action: "list", status: "active" },
      { store: offlineStore, homeDir: offlineHome },
    );
    expect(((listedStillActive.alerts as QuotaAlertRecord[]) ?? []).map((a) => a.id)).toEqual([
      monthlyAlert?.id,
    ]);
  });
});
