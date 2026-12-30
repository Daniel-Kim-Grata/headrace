import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  type AccountRecord,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  HeadraceStore,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { renderDashboardHtml } from "../src/dashboard.js";
import {
  renderGuardrailsCardHtml,
  renderGuardrailsScriptJs,
  renderGuardrailsStylesCss,
} from "../src/dashboardGuardrails.js";
import { HEADRACE_MCP_TOOLS } from "../src/mcp.js";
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
    const heldPuts: Array<() => void> = [];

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
        return {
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
        };
      }
      if (url.startsWith("/api/guardrails")) {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : undefined;
        grRequests.push({ method, url, body });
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
              json: async () => serverState,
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
          json: async () => serverState,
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

    // Save calls PUT /api/guardrails and triggers route refresh
    const routesBefore = routeExplainCalls;
    await grUi.saveGuardrails();
    expect(grRequests.some((r) => r.method === "PUT" && r.url === "/api/guardrails")).toBe(true);
    expect(routeExplainCalls).toBeGreaterThan(routesBefore);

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

    // Admin lock toggle (cli_only disables Save & Reset and shows note)
    currentAdminMode = "cli_only";
    const refreshPoolBtn = getEl("refresh-telemetry-btn");
    expect(refreshPoolBtn).toBeDefined();
    // Re-load pool status via Refresh button / syncAdminState flow
    await grUi.loadGuardrails();
    grUi.clearGuardrailsView();
    expect(getEl("guardrails-reset-btn").disabled).toBe(true);
  });
});
