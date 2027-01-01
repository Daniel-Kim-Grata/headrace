import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  type ProviderAdapter,
} from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  HeadraceStore,
  HiveMemoryStore,
  QuotaReservationBook,
  saveGuardrailsConfig,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { renderDashboardHtml } from "../src/dashboard.js";
import {
  renderGuardrailsCardHtml,
  renderGuardrailsScriptJs,
  renderGuardrailsStylesCss,
} from "../src/dashboardGuardrails.js";
import { createGuardrailsService } from "../src/guardrailsService.js";
import { HEADRACE_MCP_TOOLS, handleMcpJsonRpcRequest } from "../src/mcp.js";
import { type RunningGateway, startGateway } from "../src/server.js";

const BASE_NOW = Date.parse("2026-12-29T19:00:00.000Z");
const DAY_MS = 86_400_000;

const tempDirs: string[] = [];
const gateways: RunningGateway[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v15-guardrails-gw-"));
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

function makePool(nowMs = BASE_NOW): AccountRecord[] {
  const capturedAt = new Date(nowMs).toISOString();
  const resetsAt = new Date(nowMs + 3 * DAY_MS).toISOString();
  return [
    {
      id: "claude-1",
      label: "Claude Max alice@example.com",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      models: ["claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.15,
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
            remainingFraction: 0.4,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(nowMs + 6 * DAY_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "ollama-1",
      label: "Ollama Local",
      provider: "local",
      planName: "ollama",
      billingKind: "local_free",
      models: ["qwen3-coder-local"],
      maxConcurrency: 2,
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
    },
  ];
}

function seedSpend(homeDir: string): void {
  const store = new HeadraceStore(homeDir);
  store.initDirs();
  store.appendLedgerEntry({
    timestamp: new Date(BASE_NOW - 3_600_000).toISOString(),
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
    estimatedAvoidedPaygUsd: 25,
  });
}

describe("v1.5.0 Pillar 1 — Gateway /api/guardrails, MCP route enforcement & Cockpit VM", () => {
  it("enforces Bearer auth, fail-closed 403 admin gating before body read, 400 validation, 405 methods, read-only evaluate, and live /api/route/explain + MCP enforcement", async () => {
    const authToken = "hr_v15_gr_auth_secret_11111";
    const adminToken = "hr_v15_gr_admin_secret_22222";

    // 1. cli_only mode: GET works with Bearer, PUT fails closed 403
    const cliHome = makeTempHome();
    seedSpend(cliHome);
    const cliGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: cliHome,
      accounts: makePool(),
      authToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(cliGw);

    expect((await fetch(`${cliGw.url}/api/guardrails`)).status).toBe(401);

    const cliGet = await fetch(`${cliGw.url}/api/guardrails`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(cliGet.status).toBe(200);
    const cliBody = (await cliGet.json()) as {
      config: GuardrailsConfig;
      currentSpend: { dailyUsd: number; monthlyUsd: number };
      evaluation: GuardrailEvaluationResult;
    };
    expect(cliBody.config.enabled).toBe(false);
    expect(cliBody.currentSpend.dailyUsd).toBe(25);
    expect(cliBody.currentSpend.monthlyUsd).toBe(25);

    const cliPutBlocked = await fetch(`${cliGw.url}/api/guardrails`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(cliPutBlocked.status).toBe(403);

    // 2. admin_token mode
    const adminHome = makeTempHome();
    seedSpend(adminHome);
    const adminGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: adminHome,
      accounts: makePool(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(adminGw);

    // Fail-closed 403 BEFORE body parsing (text/plain invalid body must still return 403!)
    const noAdminPlain = await fetch(`${adminGw.url}/api/guardrails`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "content-type": "text/plain",
      },
      body: "NOT_JSON",
    });
    expect(noAdminPlain.status).toBe(403);

    const wrongAdmin = await fetch(`${adminGw.url}/api/guardrails`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": "wrong-admin-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(wrongAdmin.status).toBe(403);

    // 405 Method Not Allowed with Allow header
    const delRes = await fetch(`${adminGw.url}/api/guardrails`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get("allow")).toContain("GET");
    expect(delRes.headers.get("allow")).toContain("PUT");

    const getEvalRes = await fetch(`${adminGw.url}/api/guardrails/evaluate`, {
      method: "GET",
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(getEvalRes.status).toBe(405);
    expect(getEvalRes.headers.get("allow")).toBe("POST");

    // 400 validation errors on PUT
    for (const rawBody of [
      '{"__proto__":{"x":1}}',
      '{"unknownKey":true}',
      '{"cwd":"/tmp"}',
      '{"defaultReserveFloorPct":99}',
      '{"softDailyUsd":100,"hardDailyUsd":50}',
      '{"poolReserveFloors":{"alice@corp.com":20}}',
      '{"onBudgetExceeded":"drop_all"}',
    ]) {
      const badPut = await fetch(`${adminGw.url}/api/guardrails`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
          "content-type": "application/json",
        },
        body: rawBody,
      });
      expect(badPut.status, `expected 400 for PUT ${rawBody}`).toBe(400);
    }

    // POST /api/guardrails/evaluate (Bearer-only, read-only, zero disk mutation)
    const evalRes = await fetch(`${adminGw.url}/api/guardrails/evaluate`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        trafficClass: "swarm",
        currentSpend: { dailyUsd: 30, monthlyUsd: 30 },
        configOverride: {
          enabled: true,
          defaultReserveFloorPct: 20,
          hardDailyUsd: 25,
          onBudgetExceeded: "downgrade_local",
        },
      }),
    });
    expect(evalRes.status).toBe(200);
    const evalBody = (await evalRes.json()) as {
      evaluation: GuardrailEvaluationResult;
    };
    expect(evalBody.evaluation.hardBudgetExceeded).toBe(true);
    expect(evalBody.evaluation.action).toBe("downgrade_local");
    expect(evalBody.evaluation.protectedPools).toHaveLength(1);
    expect(evalBody.evaluation.protectedPools[0]?.accountId).toBe("claude-1");
    expect(JSON.stringify(evalBody)).not.toContain("alice@example.com");
    // Verify disk was NOT mutated by evaluate
    expect(fs.existsSync(path.join(adminHome, "guardrails.json"))).toBe(false);

    // PUT /api/guardrails persists reserve floor (25%) with enabled: true
    const putFloor = await fetch(`${adminGw.url}/api/guardrails`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mode: "replace",
        enabled: true,
        defaultReserveFloorPct: 25,
        onBudgetExceeded: "downgrade_local",
      }),
    });
    expect(putFloor.status).toBe(200);
    expect(fs.existsSync(path.join(adminHome, "guardrails.json"))).toBe(true);

    // POST /api/route/explain enforces live persisted guardrails:
    // interactive -> claude-1 allowed (wins with preferredModel); swarm -> claude-1 (15% <= 25%) disqualified, gemini-1 wins!
    const explainInteractive = (await (
      await fetch(`${adminGw.url}/api/route/explain`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          promptSummary: "Interactive edit",
          taskClass: "backend_implementation",
          preset: "quality_first",
          preferredModel: "claude-opus-4-6",
          trafficClass: "interactive",
        }),
      })
    ).json()) as {
      selected?: { accountId?: string };
      disqualified?: Array<{ accountId: string; reasonCode: string }>;
      guardrails?: GuardrailEvaluationResult;
    };
    expect(explainInteractive.selected?.accountId).toBe("claude-1");
    expect(explainInteractive.guardrails?.protectedPools).toHaveLength(0);
    expect(
      explainInteractive.disqualified?.some(
        (d) => d.accountId === "claude-1" && d.reasonCode === "guardrail_reserve_floor",
      ),
    ).toBe(false);

    const explainSwarm = (await (
      await fetch(`${adminGw.url}/api/route/explain`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          promptSummary: "Swarm worker",
          taskClass: "backend_implementation",
          preset: "quality_first",
          preferredModel: "claude-opus-4-6",
          trafficClass: "swarm",
        }),
      })
    ).json()) as {
      selected?: { accountId?: string };
      disqualified?: Array<{ accountId: string; reasonCode: string }>;
      guardrails?: GuardrailEvaluationResult;
    };
    expect(explainSwarm.selected?.accountId).toBe("gemini-1");
    expect(
      explainSwarm.disqualified?.some(
        (d) => d.accountId === "claude-1" && d.reasonCode === "guardrail_reserve_floor",
      ),
    ).toBe(true);

    // MCP tools/list MUST stay at exactly 26 tools, and headrace_route_task honors trafficClass
    expect(HEADRACE_MCP_TOOLS).toHaveLength(26);
    const mcpListRes = await fetch(`${adminGw.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const mcpListBody = (await mcpListRes.json()) as {
      result?: { tools?: Array<{ name: string }> };
    };
    expect(mcpListBody.result?.tools).toHaveLength(26);

    const mcpRouteRes = await fetch(`${adminGw.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "headrace_route_task",
          arguments: {
            promptSummary: "Swarm refactor",
            taskClass: "backend_implementation",
            preset: "quality_first",
            trafficClass: "swarm",
          },
        },
      }),
    });
    expect(mcpRouteRes.status).toBe(200);
    const mcpRouteBody = (await mcpRouteRes.json()) as {
      result?: { content?: Array<{ text: string }> };
    };
    const mcpDecision = JSON.parse(mcpRouteBody.result?.content?.[0]?.text ?? "{}") as {
      selected?: { accountId?: string };
      guardrails?: GuardrailEvaluationResult;
    };
    expect(mcpDecision.selected?.accountId).toBe("gemini-1");
    expect(mcpDecision.guardrails?.trafficClass).toBe("swarm");
    expect(mcpDecision.guardrails?.protectedPools).toHaveLength(1);

    // PUT hard daily cap = $20 (current spend = $25) -> downgrade_local selects ollama-1!
    const putCap = await fetch(`${adminGw.url}/api/guardrails`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mode: "merge",
        hardDailyUsd: 20,
        onBudgetExceeded: "downgrade_local",
      }),
    });
    expect(putCap.status).toBe(200);

    const explainBudgetBlocked = (await (
      await fetch(`${adminGw.url}/api/route/explain`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          promptSummary: "Over budget",
          taskClass: "backend_implementation",
          preset: "quality_first",
        }),
      })
    ).json()) as { selected?: { accountId?: string } };
    expect(explainBudgetBlocked.selected?.accountId).toBe("ollama-1");

    // Invalid & duplicate trafficClass on GET /api/guardrails -> 400
    for (const query of [
      "?trafficClass=bogus",
      "?trafficClass=__proto__",
      "?trafficClass=",
      "?trafficClass=interactive&trafficClass=swarm",
    ]) {
      const badGet = await fetch(`${adminGw.url}/api/guardrails${query}`, {
        headers: { authorization: `Bearer ${authToken}` },
      });
      expect(badGet.status, `expected 400 for GET /api/guardrails${query}`).toBe(400);
    }

    // Invalid/non-string/__proto__ trafficClass on POST /api/route/explain -> 400
    for (const badTc of ["bogus", "__proto__", "", 123, null]) {
      const badExplain = await fetch(`${adminGw.url}/api/route/explain`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ promptSummary: "Test", trafficClass: badTc }),
      });
      expect(badExplain.status, `expected 400 for explain trafficClass=${String(badTc)}`).toBe(400);
    }

    // Invalid/non-string/__proto__ trafficClass on MCP headrace_route_task -> -32602
    for (const badTc of ["bogus", "__proto__", "", 123, null]) {
      const badMcpRes = await fetch(`${adminGw.url}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: "headrace_route_task",
            arguments: { promptSummary: "Test", trafficClass: badTc },
          },
        }),
      });
      const badMcpBody = (await badMcpRes.json()) as { error?: { code?: number } };
      expect(badMcpBody.error?.code, `expected -32602 for MCP trafficClass=${String(badTc)}`).toBe(
        -32602,
      );
    }

    // POST /api/guardrails/evaluate: unauthenticated 401 + 400 on unknown keys/__proto__/cwd/invalid spend/invalid configOverride
    expect(
      (
        await fetch(`${adminGw.url}/api/guardrails/evaluate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ trafficClass: "swarm" }),
        })
      ).status,
    ).toBe(401);

    for (const rawEvalBody of [
      '{"unknownKey":true}',
      '{"__proto__":{"polluted":true}}',
      '{"cwd":"/Users/alice/repo"}',
      '{"trafficClass":"__proto__"}',
      '{"trafficClass":123}',
      '{"currentSpend":{"dailyUsd":-1}}',
      '{"currentSpend":{"dailyUsd":999999999}}',
      '{"currentSpend":{"extra":1}}',
      '{"configOverride":{"defaultReserveFloorPct":99}}',
      '{"configOverride":{"softDailyUsd":100,"hardDailyUsd":50}}',
    ]) {
      const badEval = await fetch(`${adminGw.url}/api/guardrails/evaluate`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: rawEvalBody,
      });
      expect(badEval.status, `expected 400 for evaluate ${rawEvalBody}`).toBe(400);
    }
  });

  it("enforces guardrails on LIVE /v1/chat/completions, LIVE /api/swarms, LIVE /api/arena, direct/offline MCP, and quotaReservations parity", async () => {
    const authToken = "hr_v15_live_auth_secret_33333";
    const adminToken = "hr_v15_live_admin_secret_44444";
    const dispatchedCalls: Array<{ accountId: string; modelId: string }> = [];

    const trackingAdapter: ProviderAdapter = {
      name: "v15-guardrails-tracking-adapter",
      supports: () => true,
      async complete(account: AccountRecord, request: CompletionRequest) {
        dispatchedCalls.push({ accountId: account.id, modelId: request.model });
        const isJudge = request.messages.some((m) => m.role === "system");
        const content = isJudge
          ? JSON.stringify({
              scores: [
                {
                  label: "A",
                  accuracy: 9,
                  completeness: 9,
                  clarity: 9,
                  conciseness: 8,
                  overallScore: 9,
                  rationale: "Good.",
                },
                {
                  label: "B",
                  accuracy: 8,
                  completeness: 8,
                  clarity: 8,
                  conciseness: 8,
                  overallScore: 8,
                  rationale: "Solid.",
                },
              ],
              winnerLabel: "A",
              verdictSummary: "Candidate A wins.",
            })
          : `OK from ${account.id}/${request.model}`;
        return {
          ok: true,
          response: {
            id: `resp_${account.id}_${dispatchedCalls.length}`,
            model: request.model,
            content,
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 },
          },
        };
      },
      async completeStream(
        account: AccountRecord,
        request: CompletionRequest,
        callbacks: CompletionStreamCallbacks,
      ) {
        const res = await this.complete(account, request);
        if (res.ok) {
          callbacks.onStart?.({ id: res.response.id, model: res.response.model });
          callbacks.onDelta(res.response.content);
          callbacks.onDone?.(res.response);
        }
        return res;
      },
    };

    const home = makeTempHome();
    seedSpend(home); // $25 UTC daily spend already in ledger
    const pool = makePool();
    // Add a second below-qualityFloor local_free model so local-only Arena can run under downgrade_local
    // while block_non_free under quality_first still fails closed!
    const ollama = pool.find((a) => a.id === "ollama-1") as AccountRecord;
    ollama.models = ["qwen3-coder-local", "llama3.3-local"];

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: pool,
      adapters: new AdapterRegistry([trackingAdapter]),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(gw);

    const authHeaders = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
    };

    // 1. LIVE POST /v1/chat/completions under hardDailyUsd ($20 < $25 spend) + downgrade_local -> routes to ollama-1!
    expect(
      (
        await fetch(`${gw.url}/api/guardrails`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            mode: "replace",
            enabled: true,
            hardDailyUsd: 20,
            onBudgetExceeded: "downgrade_local",
          }),
        })
      ).status,
    ).toBe(200);

    dispatchedCalls.length = 0;
    const chatDowngrade = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        model: "headrace/quality_first",
        messages: [{ role: "user", content: "Write a helper" }],
      }),
    });
    expect(chatDowngrade.status).toBe(200);
    expect(chatDowngrade.headers.get("x-headrace-account")).toBe("ollama-1");
    expect(dispatchedCalls).toHaveLength(1);
    expect(dispatchedCalls[0]?.accountId).toBe("ollama-1");

    // 2. LIVE POST /v1/chat/completions under hardDailyUsd + block_non_free (quality_first fails closed, 0 calls!)
    expect(
      (
        await fetch(`${gw.url}/api/guardrails`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            mode: "replace",
            enabled: true,
            hardDailyUsd: 20,
            onBudgetExceeded: "block_non_free",
          }),
        })
      ).status,
    ).toBe(200);

    dispatchedCalls.length = 0;
    const chatBlocked = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        model: "headrace/quality_first",
        messages: [{ role: "user", content: "Write a helper" }],
      }),
    });
    expect(chatBlocked.status).toBe(503);
    expect(dispatchedCalls).toHaveLength(0);

    // 3. LIVE POST /api/swarms under reserve floor (25% -> protects claude-1 @ 15%, allows gemini-1 @ 40% & ollama-1)
    expect(
      (
        await fetch(`${gw.url}/api/guardrails`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            mode: "replace",
            enabled: true,
            defaultReserveFloorPct: 25,
            onBudgetExceeded: "warn",
          }),
        })
      ).status,
    ).toBe(200);

    dispatchedCalls.length = 0;
    const swarmLaunch = await fetch(`${gw.url}/api/swarms`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        goal: "Audit caching layer",
        topology: "fanout",
        preset: "quality_first",
        fanoutCount: 2,
        runSynthesizer: true,
        dryRun: false,
      }),
    });
    expect(swarmLaunch.status).toBe(202);
    const { swarmId } = (await swarmLaunch.json()) as { swarmId: string };
    let swarmStatus = "pending";
    for (let i = 0; i < 40; i += 1) {
      const poll = (await (
        await fetch(`${gw.url}/api/swarms/${encodeURIComponent(swarmId)}`, {
          headers: authHeaders,
        })
      ).json()) as { status: string };
      swarmStatus = poll.status;
      if (swarmStatus === "completed" || swarmStatus === "failed") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(swarmStatus).toBe("completed");
    expect(dispatchedCalls.length).toBeGreaterThanOrEqual(2);
    // claude-1 (15% <= 25% reserve floor) MUST NEVER be touched by live swarm!
    expect(dispatchedCalls.some((c) => c.accountId === "claude-1")).toBe(false);

    // 4. LIVE POST /api/arena under reserve floor (25%) -> claude-1 excluded from BOTH contestants & blind judge!
    dispatchedCalls.length = 0;
    const arenaFloorRes = await fetch(`${gw.url}/api/arena`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        prompt: "Compare mutex vs lock-free queue",
        count: 2,
        preset: "quality_first",
        judge: true,
        dryRun: false,
      }),
    });
    expect(arenaFloorRes.status).toBe(200);
    const arenaFloorBody = (await arenaFloorRes.json()) as {
      status: string;
      contestants: Array<{ accountId: string }>;
      judge?: { judgeAccountId?: string };
    };
    expect(arenaFloorBody.status).toBe("completed");
    expect(arenaFloorBody.contestants.some((c) => c.accountId === "claude-1")).toBe(false);
    expect(arenaFloorBody.judge?.judgeAccountId).not.toBe("claude-1");
    expect(dispatchedCalls.some((c) => c.accountId === "claude-1")).toBe(false);

    // 5. LIVE POST /api/swarms & /api/arena under hardDailyUsd ($20 < $25 spend) + downgrade_local -> ONLY ollama-1!
    expect(
      (
        await fetch(`${gw.url}/api/guardrails`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            mode: "replace",
            enabled: true,
            hardDailyUsd: 20,
            onBudgetExceeded: "downgrade_local",
          }),
        })
      ).status,
    ).toBe(200);

    dispatchedCalls.length = 0;
    const swarmCapLaunch = await fetch(`${gw.url}/api/swarms`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        goal: "Refactor parser",
        topology: "fanout",
        preset: "quality_first",
        fanoutCount: 2,
        runSynthesizer: false,
        dryRun: false,
      }),
    });
    expect(swarmCapLaunch.status).toBe(202);
    const { swarmId: capSwarmId } = (await swarmCapLaunch.json()) as { swarmId: string };
    let capStatus = "pending";
    for (let i = 0; i < 40; i += 1) {
      const poll = (await (
        await fetch(`${gw.url}/api/swarms/${encodeURIComponent(capSwarmId)}`, {
          headers: authHeaders,
        })
      ).json()) as { status: string };
      capStatus = poll.status;
      if (capStatus === "completed" || capStatus === "failed") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(capStatus).toBe("completed");
    expect(dispatchedCalls.length).toBe(2);
    expect(dispatchedCalls.every((c) => c.accountId === "ollama-1")).toBe(true);

    dispatchedCalls.length = 0;
    const arenaCapRes = await fetch(`${gw.url}/api/arena`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        prompt: "Compare hash maps",
        count: 2,
        preset: "quality_first",
        judge: true,
        dryRun: false,
      }),
    });
    expect(arenaCapRes.status).toBe(200);
    expect(dispatchedCalls.length).toBeGreaterThanOrEqual(2);
    expect(dispatchedCalls.every((c) => c.accountId === "ollama-1")).toBe(true);

    // 5b. LIVE POST /api/swarms (DAG topology) under hardDailyUsd + block_non_free (quality_first):
    // fails cleanly without dispatching ANY paid/subscription adapter!
    expect(
      (
        await fetch(`${gw.url}/api/guardrails`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            mode: "replace",
            enabled: true,
            hardDailyUsd: 20,
            onBudgetExceeded: "block_non_free",
          }),
        })
      ).status,
    ).toBe(200);

    dispatchedCalls.length = 0;
    const blockedDagLaunch = await fetch(`${gw.url}/api/swarms`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        goal: "Ship payments migration",
        topology: "dag",
        preset: "quality_first",
        dryRun: false,
      }),
    });
    expect(blockedDagLaunch.status).toBe(202);
    const { swarmId: blockedDagId } = (await blockedDagLaunch.json()) as { swarmId: string };
    let blockedDagStatus = "pending";
    for (let i = 0; i < 40; i += 1) {
      const poll = (await (
        await fetch(`${gw.url}/api/swarms/${encodeURIComponent(blockedDagId)}`, {
          headers: authHeaders,
        })
      ).json()) as { status: string };
      blockedDagStatus = poll.status;
      if (blockedDagStatus === "completed" || blockedDagStatus === "failed") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(blockedDagStatus).toBe("failed");
    expect(dispatchedCalls.some((c) => c.accountId !== "ollama-1")).toBe(false);

    // LIVE POST /api/arena under hardDailyUsd + block_non_free (quality_first): fails closed with 400 and 0 adapter calls!
    dispatchedCalls.length = 0;
    const arenaBlockedRes = await fetch(`${gw.url}/api/arena`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        prompt: "Compare hash maps",
        count: 2,
        preset: "quality_first",
        judge: true,
        dryRun: false,
      }),
    });
    expect(arenaBlockedRes.status).toBe(400);
    expect(dispatchedCalls).toHaveLength(0);

    // 6. Direct/offline MCP headrace_route_task (WITHOUT ctx.guardrailsService) enforces persisted guardrails.json
    const offlineHome = makeTempHome();
    seedSpend(offlineHome);
    const offlineStore = new HeadraceStore(offlineHome);
    await saveGuardrailsConfig(offlineStore, {
      mode: "replace",
      enabled: true,
      defaultReserveFloorPct: 25,
      onBudgetExceeded: "warn",
      nowMs: BASE_NOW,
    });
    const offlinePool = makePool();
    const offlineRes = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "headrace_route_task",
          arguments: {
            promptSummary: "Offline swarm worker",
            taskClass: "backend_implementation",
            preset: "quality_first",
            trafficClass: "swarm",
          },
        },
      },
      {
        accounts: offlinePool,
        authBroker: new AuthBroker(),
        store: offlineStore,
        hiveStore: new HiveMemoryStore(offlineStore),
        nowMs: BASE_NOW,
        getCachedRadar: () => ({
          scannedAt: new Date(BASE_NOW).toISOString(),
          scannedFiles: 0,
          stalledSessions: [],
        }),
        // Intentionally omit guardrailsService to test direct/offline fallback!
      },
    );
    const offlineText = (offlineRes.response as { result?: { content?: Array<{ text: string }> } })
      ?.result?.content?.[0]?.text;
    const offlineDecision = JSON.parse(offlineText ?? "{}") as {
      selected?: { accountId?: string };
      guardrails?: GuardrailEvaluationResult;
    };
    expect(offlineDecision.selected?.accountId).toBe("gemini-1");
    expect(offlineDecision.guardrails?.protectedPools).toHaveLength(1);
    expect(offlineDecision.guardrails?.protectedPools[0]?.accountId).toBe("claude-1");

    // Persist hardDailyUsd=$20 + downgrade_local -> offline MCP falls back to ollama-1!
    await saveGuardrailsConfig(offlineStore, {
      mode: "merge",
      hardDailyUsd: 20,
      onBudgetExceeded: "downgrade_local",
      nowMs: BASE_NOW,
    });
    const offlineCapRes = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "headrace_route_task",
          arguments: {
            promptSummary: "Offline over-budget route",
            taskClass: "backend_implementation",
            preset: "quality_first",
          },
        },
      },
      {
        accounts: offlinePool,
        authBroker: new AuthBroker(),
        store: offlineStore,
        hiveStore: new HiveMemoryStore(offlineStore),
        nowMs: BASE_NOW,
        getCachedRadar: () => ({
          scannedAt: new Date(BASE_NOW).toISOString(),
          scannedFiles: 0,
          stalledSessions: [],
        }),
      },
    );
    const offlineCapText = (
      offlineCapRes.response as { result?: { content?: Array<{ text: string }> } }
    )?.result?.content?.[0]?.text;
    const offlineCapDecision = JSON.parse(offlineCapText ?? "{}") as {
      selected?: { accountId?: string };
      guardrails?: GuardrailEvaluationResult;
    };
    expect(offlineCapDecision.selected?.accountId).toBe("ollama-1");
    expect(offlineCapDecision.guardrails?.hardBudgetExceeded).toBe(true);

    // 7. GuardrailsService quotaReservations parity
    const reservations = new QuotaReservationBook();
    const grSvc = createGuardrailsService({
      store: offlineStore,
      getAccounts: () => offlinePool,
      quotaReservations: reservations,
      nowMs: () => BASE_NOW,
    });
    // gemini-1 has 40% weekly remaining vs 25% reserve floor -> safe initially
    expect(
      grSvc
        .evaluate({ trafficClass: "swarm", nowMs: BASE_NOW })
        .protectedPools.some((p) => p.accountId === "gemini-1"),
    ).toBe(false);
    // Reserve 20% on gemini-1 weekly -> effective remaining = 20% <= 25% -> protected!
    const qHandle = reservations.reserve("gemini-1", { weekly: 0.2 }, 60_000, BASE_NOW);
    expect(
      grSvc
        .evaluate({ trafficClass: "swarm", nowMs: BASE_NOW })
        .protectedPools.some((p) => p.accountId === "gemini-1"),
    ).toBe(true);
    reservations.release(qHandle.id);
  });

  it("enforces zero-XSS & node:vm invariants on dashboardGuardrails (shortcut 0, admin lock/unlock, actionSeq race guard, and Lock wipe)", async () => {
    const dashboardHtml = renderDashboardHtml();
    const grHtml = renderGuardrailsCardHtml();
    const grCss = renderGuardrailsStylesCss();
    const grJs = renderGuardrailsScriptJs();

    expect(grHtml).toContain('id="guardrails-card"');
    expect(grHtml).toContain('id="guardrails-save-btn"');
    expect(grHtml).toContain('id="guardrails-reset-btn"');
    expect(grHtml).toContain('id="guardrails-eval-btn"');
    expect(dashboardHtml).toContain('id="jump-guardrails-btn"');
    expect(grCss).toContain(".gr-editor");
    expect(grJs).toContain("__headraceGuardrailsUi");

    for (const forbidden of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "new Function",
      "localStorage",
      "sessionStorage",
      "document.cookie",
      "querySelector",
      "querySelectorAll",
      "classList",
    ]) {
      expect(grHtml).not.toContain(forbidden);
      expect(grCss).not.toContain(forbidden);
      expect(grJs).not.toContain(forbidden);
      expect(dashboardHtml).not.toContain(forbidden);
    }
    expect(grJs).not.toMatch(/\beval\s*\(/);
    expect(dashboardHtml).not.toMatch(/\beval\s*\(/);

    const inlineScript = dashboardHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();
    expect(
      () => new vm.Script(inlineScript, { filename: "v15-cockpit-guardrails.js" }),
    ).not.toThrow();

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
      attrs: Record<string, string>;
      options: MockEl[];
      children: MockEl[];
      listeners: Record<string, Array<(ev?: unknown) => void>>;
      scrolled: number;
      setAttribute: (k: string, v: string) => void;
      append: (...nodes: MockEl[]) => void;
      replaceChildren: (...nodes: MockEl[]) => void;
      addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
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
        value:
          id === "guardrails-traffic-class-select"
            ? "interactive"
            : id === "guardrails-policy-select"
              ? "warn"
              : "",
        checked: false,
        disabled: false,
        textContent: "",
        style: {},
        attrs: {},
        options: [],
        children: [],
        listeners: {},
        scrolled: 0,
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
          this.scrolled += 1;
        },
        focus() {},
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);

    let currentAdminMode: "open_loopback" | "cli_only" = "open_loopback";
    let routeExplainCalls = 0;
    const grRequests: Array<{ method: string; url: string; body?: unknown }> = [];
    let holdNextPut = false;
    let holdNextEval = false;
    let forceNextGr401 = false;
    const heldPuts: Array<() => void> = [];
    const heldEvals: Array<() => void> = [];

    let serverState = {
      config: {
        schemaVersion: 1 as const,
        enabled: true,
        defaultReserveFloorPct: 20,
        softDailyUsd: 10,
        hardDailyUsd: 25,
        onBudgetExceeded: "downgrade_local" as const,
      },
      currentSpend: { dailyUsd: 12.5, monthlyUsd: 40 },
      evaluation: {
        evaluatedAt: new Date(BASE_NOW).toISOString(),
        enabled: true,
        trafficClass: "interactive" as const,
        policy: "downgrade_local" as const,
        currentSpend: { dailyUsd: 12.5, monthlyUsd: 40 },
        breaches: [
          {
            kind: "soft_daily_usd" as const,
            severity: "soft" as const,
            currentUsd: 12.5,
            limitUsd: 10,
            policy: "downgrade_local" as const,
            message: "Daily UTC spend ($12.50) reached soft cap ($10.00).",
          },
        ],
        protectedPools: [],
        hardBudgetExceeded: false,
        action: "warn" as const,
        recommendedActions: ["Monitor spend."],
      },
    };

    const mockFetch = async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pool/status") {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            summary: {
              totalAccounts: 2,
              healthyAccounts: 2,
              throttledAccounts: 0,
              authExpiredAccounts: 0,
              urgentDrainAccounts: [],
            },
            authDiagnostics: [],
            accounts: [],
            hive: { activeBlackboardCount: 0, activeMemoryCount: 0, workspaces: [] },
            poolAdminMode: currentAdminMode,
          }),
        };
      }
      if (url === "/api/route/explain") {
        routeExplainCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            explanation: "Routed",
            selected: null,
            rankedCandidates: [],
            disqualified: [],
          }),
        };
      }
      if (url.startsWith("/api/guardrails/evaluate")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        grRequests.push({ method, url, body });
        if (forceNextGr401) {
          forceNextGr401 = false;
          return {
            ok: false,
            status: 401,
            headers: new Headers(),
            json: async () => ({ error: "Unauthorized" }),
          };
        }
        const buildEvalResp = () => ({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            config: serverState.config,
            currentSpend: serverState.currentSpend,
            evaluation: {
              ...serverState.evaluation,
              trafficClass: body.trafficClass ?? "interactive",
              protectedPools: [
                {
                  accountId: "claude-1",
                  accountLabel: "Claude Max",
                  provider: "anthropic",
                  remainingPercent: 15,
                  reserveFloorPct: 20,
                  source: "default",
                },
              ],
            },
          }),
        });
        if (holdNextEval) {
          holdNextEval = false;
          return new Promise((resolve) => {
            heldEvals.push(() => resolve(buildEvalResp()));
          });
        }
        return buildEvalResp();
      }
      if (url.startsWith("/api/guardrails")) {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : undefined;
        grRequests.push({ method, url, body });
        if (forceNextGr401) {
          forceNextGr401 = false;
          return {
            ok: false,
            status: 401,
            headers: new Headers(),
            json: async () => ({ error: "Unauthorized" }),
          };
        }
        const queryTc =
          new URL(url, "http://127.0.0.1:7842").searchParams.get("trafficClass") ?? "interactive";
        const buildStateForTc = (tc: string) => ({
          ...serverState,
          evaluation: {
            ...serverState.evaluation,
            trafficClass: tc,
            protectedPools:
              serverState.config.enabled && tc !== "interactive"
                ? [
                    {
                      accountId: "claude-1",
                      accountLabel: "Claude Max",
                      provider: "anthropic",
                      remainingPercent: 15,
                      reserveFloorPct: 20,
                      source: "default",
                    },
                  ]
                : [],
          },
        });
        if (method === "PUT") {
          const buildPutResp = () => {
            if (body?.mode === "reset") {
              serverState = {
                ...serverState,
                config: {
                  schemaVersion: 1,
                  enabled: false,
                  defaultReserveFloorPct: 0,
                  softDailyUsd: 0,
                  hardDailyUsd: 0,
                  onBudgetExceeded: "warn" as unknown as "downgrade_local",
                },
                evaluation: {
                  ...serverState.evaluation,
                  enabled: false,
                  breaches: [],
                  action: "allow" as unknown as "warn",
                },
              };
            }
            return {
              ok: true,
              status: 200,
              headers: new Headers(),
              json: async () => buildStateForTc(queryTc),
            };
          };
          if (holdNextPut) {
            holdNextPut = false;
            return new Promise((resolve) => {
              heldPuts.push(() => resolve(buildPutResp()));
            });
          }
          return buildPutResp();
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => buildStateForTc(queryTc),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          ok: true,
          entries: [],
          summary: {},
          alerts: [],
          recipes: [],
          runs: [],
          providers: [],
          activeSessions: [],
          stalledSessions: [],
          usageByModel: [],
          checks: [],
        }),
      };
    };

    const docListeners: Record<string, Array<(ev?: unknown) => void>> = {};
    const sandbox: Record<string, unknown> = {
      document: {
        getElementById: (id: string) => getEl(id),
        createElement: (tag: string) => makeEl(tag),
        addEventListener: (ev: string, fn: (e?: unknown) => void) => {
          docListeners[ev] ??= [];
          docListeners[ev].push(fn);
        },
      },
      window: {
        location: { origin: "http://127.0.0.1:7842" },
        addEventListener: () => {},
      },
      fetch: mockFetch,
      AbortController,
      URLSearchParams,
      Headers,
      setTimeout: () => 0,
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      console,
    };
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    new vm.Script(inlineScript).runInContext(ctx);
    await new Promise((r) => setTimeout(r, 30));

    const grUi = sandbox.__headraceGuardrailsUi as {
      loadGuardrails: () => Promise<boolean>;
      saveGuardrails: () => Promise<boolean>;
      resetGuardrails: () => Promise<boolean>;
      evaluateGuardrailsUi: () => Promise<boolean>;
      clearGuardrailsView: () => void;
      syncAdminState: () => void;
    };
    expect(grUi).toBeDefined();

    // Initial load rendered spend & soft breach badge
    expect(getEl("guardrails-daily-spend").textContent).toBe("$12.50");
    expect(getEl("guardrails-status-badge").textContent).toContain("soft breach");
    expect(getEl("guardrails-breaches-list").children.length).toBe(1);
    expect(getEl("guardrails-save-btn").disabled).toBe(false);

    // Shortcut '0' scrolls to #guardrails-card
    const keyHandlers = docListeners.keydown ?? [];
    for (const h of keyHandlers) {
      h({ key: "0", target: { tagName: "BODY" }, preventDefault: () => {} });
    }
    expect(getEl("guardrails-card").scrolled).toBeGreaterThanOrEqual(1);

    // Evaluate calls POST /api/guardrails/evaluate and renders protected pool badges
    getEl("guardrails-traffic-class-select").value = "swarm";
    await grUi.evaluateGuardrailsUi();
    expect(
      grRequests.some((r) => r.method === "POST" && r.url === "/api/guardrails/evaluate"),
    ).toBe(true);
    expect(getEl("guardrails-protected-list").children.length).toBe(1);

    // Save forwards ?trafficClass=swarm on PUT /api/guardrails, preserves protected pools, and triggers route refresh
    const routesBefore = routeExplainCalls;
    await grUi.saveGuardrails();
    expect(
      grRequests.some((r) => r.method === "PUT" && r.url === "/api/guardrails?trafficClass=swarm"),
    ).toBe(true);
    expect(getEl("guardrails-protected-val").textContent).toBe("1");
    expect(getEl("guardrails-protected-sub").textContent).toContain("swarm");
    expect(routeExplainCalls).toBeGreaterThan(routesBefore);

    // $0 hard cap with positive spend renders 100% bar width and exhausted class
    const grUiFull = sandbox.__headraceGuardrailsUi as {
      renderGuardrailsState: (data: unknown, opts?: unknown) => void;
    };
    grUiFull.renderGuardrailsState(
      {
        config: {
          schemaVersion: 1,
          enabled: true,
          hardDailyUsd: 0,
          onBudgetExceeded: "downgrade_local",
        },
        currentSpend: { dailyUsd: 4.25, monthlyUsd: 4.25 },
        evaluation: {
          ...serverState.evaluation,
          hardBudgetExceeded: true,
          action: "downgrade_local",
        },
      },
      { syncInputs: false },
    );
    expect(getEl("guardrails-daily-bar-fill").style.width).toBe("100%");
    expect(getEl("guardrails-daily-bar-fill").className).toBe("bar-fill exhausted");

    // evaluateGuardrailsUi() with background loadGuardrails() queued mid-flight MUST NOT clobber unsaved draft inputs
    getEl("guardrails-default-floor-input").value = "33";
    holdNextEval = true;
    const inflightEval = grUi.evaluateGuardrailsUi();
    // Queue a deferred reload while evaluate is busy
    expect(await grUi.loadGuardrails()).toBe(false);
    for (const release of heldEvals) release();
    expect(await inflightEval).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(getEl("guardrails-default-floor-input").value).toBe("33");
    expect(getEl("guardrails-status-out").textContent).toContain("Simulated (swarm)");

    // resetGuardrails() forwards ?trafficClass=swarm and restores disabled state
    const resetOk = await grUi.resetGuardrails();
    expect(resetOk).toBe(true);
    expect(
      grRequests.some(
        (r) =>
          r.method === "PUT" &&
          r.url === "/api/guardrails?trafficClass=swarm" &&
          (r.body as { mode?: string } | undefined)?.mode === "reset",
      ),
    ).toBe(true);
    expect(getEl("guardrails-status-badge").textContent).toBe("disabled");

    // Action race guard: start a held PUT, then clearGuardrailsView() (Lock Session) mid-flight
    holdNextPut = true;
    const inflightPut = grUi.saveGuardrails();
    expect(getEl("guardrails-save-btn").disabled).toBe(true);
    grUi.clearGuardrailsView();
    expect(getEl("guardrails-status-badge").textContent).toBe("locked");
    expect(getEl("guardrails-daily-spend").textContent).toBe("—");
    expect(getEl("guardrails-breaches-list").children.length).toBe(0);
    expect(getEl("guardrails-save-btn").disabled).toBe(true);
    // Resolve stale inflight PUT: MUST NOT overwrite locked state or leave inputs disabled!
    for (const release of heldPuts) release();
    const putOutcome = await inflightPut;
    expect(putOutcome).toBe(false);
    expect(getEl("guardrails-status-badge").textContent).toBe("locked");
    expect(getEl("guardrails-default-floor-input").disabled).toBe(false);

    const triggerPoolReload = async () => {
      for (const fn of getEl("admin-token-clear-btn").listeners.click ?? []) {
        fn();
      }
      await new Promise((r) => setTimeout(r, 25));
    };

    // Real cli_only admin lock via loadPool() / updatePoolAdminControls() / syncAdminState() WITHOUT calling clearGuardrailsView()
    currentAdminMode = "cli_only";
    await triggerPoolReload();
    await grUi.loadGuardrails();
    grUi.syncAdminState();
    expect(getEl("guardrails-admin-note").style.display).toBe("block");
    expect(getEl("guardrails-admin-note").textContent).toContain("cli_only");
    expect(getEl("guardrails-save-btn").disabled).toBe(true);
    expect(getEl("guardrails-reset-btn").disabled).toBe(true);

    // Restore open_loopback and test HTTP 401 -> handleAuthExpired() on loadGuardrails, evaluateGuardrailsUi, saveGuardrails, resetGuardrails
    currentAdminMode = "open_loopback";
    await triggerPoolReload();
    await grUi.loadGuardrails();
    expect(getEl("guardrails-save-btn").disabled).toBe(false);

    // 401 on loadGuardrails()
    forceNextGr401 = true;
    expect(await grUi.loadGuardrails()).toBe(false);
    expect(getEl("guardrails-status-badge").textContent).toBe("locked");
    expect(getEl("auth-banner").style.display).toBe("block");

    // 401 on evaluateGuardrailsUi()
    await grUi.loadGuardrails();
    forceNextGr401 = true;
    expect(await grUi.evaluateGuardrailsUi()).toBe(false);
    expect(getEl("guardrails-status-badge").textContent).toBe("locked");

    // 401 on saveGuardrails()
    await triggerPoolReload();
    await grUi.loadGuardrails();
    forceNextGr401 = true;
    expect(await grUi.saveGuardrails()).toBe(false);
    expect(getEl("guardrails-status-badge").textContent).toBe("locked");

    // 401 on resetGuardrails()
    await triggerPoolReload();
    await grUi.loadGuardrails();
    forceNextGr401 = true;
    expect(await grUi.resetGuardrails()).toBe(false);
    expect(getEl("guardrails-status-badge").textContent).toBe("locked");
  });
});
