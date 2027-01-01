import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderRecipesPickerHtml,
  renderRecipesScriptJs,
  renderRecipesStylesCss,
} from "../src/dashboardRecipes.js";
import {
  HEADRACE_MCP_TOOLS,
  type RunningGateway,
  handleMcpJsonRpcRequest,
  renderDashboardHtml,
  startGateway,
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

function makeMultiFamilyPool(nowMs = NOW): AccountRecord[] {
  return [
    {
      id: "openai-pro",
      label: "OpenAI Pro",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["gpt-5.3-codex", "gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(nowMs),
        source: "mock",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.82,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(nowMs + 2 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "claude-max",
      label: "Claude Max",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(nowMs),
        source: "mock",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.78,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(nowMs + 3 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "gemini-ultra",
      label: "Gemini Ultra",
      provider: "google",
      planName: "google-ai-ultra",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["gemini-3.1-pro"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(nowMs),
        source: "mock",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(nowMs + 4 * DAY_MS),
          },
        ],
      },
    },
  ];
}

function makeStubAdapter(): ProviderAdapter {
  return {
    name: "recipes-test-adapter",
    supports: () => true,
    async complete(account, request) {
      return {
        ok: true,
        response: {
          id: `resp-${account.id}`,
          model: request.model,
          content: `Completed analysis on ${account.id}/${request.model}`,
          finishReason: "stop",
          usage: { promptTokens: 120, completionTokens: 80, totalTokens: 200 },
        },
      };
    },
  };
}

describe("Headrace v1.4.0 Gateway Recipes Service, MCP & Cockpit UI", () => {
  it("serves CRUD + /run with fail-closed admin auth, dry-run Bearer access, and strict input hardening", async () => {
    const home = makeTempDir("headrace-v14-recipes-gw-");
    const authToken = "a".repeat(48);
    const adminToken = "b".repeat(48);

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makeMultiFamilyPool(),
      adapters: new AdapterRegistry([makeStubAdapter()]),
      authToken,
      adminToken,
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    const bearerHeaders = { authorization: `Bearer ${authToken}` };
    const adminHeaders = {
      authorization: `Bearer ${authToken}`,
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    // Unauthenticated GET fails with 401
    const unauth = await fetch(`${gw.url}/api/recipes`);
    expect(unauth.status).toBe(401);

    // Authenticated GET /api/recipes lists all 5 built-ins
    const listRes = await fetch(`${gw.url}/api/recipes`, { headers: bearerHeaders });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      recipes: Array<{ id: string; source: string }>;
      builtinCount: number;
      userCount: number;
    };
    expect(listJson.builtinCount).toBe(5);
    expect(listJson.userCount).toBe(0);
    expect(listJson.recipes.map((r) => r.id)).toContain("pr-adversarial-review");

    // GET /api/recipes/:id validation & 404
    expect(
      (await fetch(`${gw.url}/api/recipes/INVALID!!`, { headers: bearerHeaders })).status,
    ).toBe(400);
    expect(
      (await fetch(`${gw.url}/api/recipes/does-not-exist`, { headers: bearerHeaders })).status,
    ).toBe(404);
    const showRes = await fetch(`${gw.url}/api/recipes/architecture-debate`, {
      headers: bearerHeaders,
    });
    expect(showRes.status).toBe(200);
    const showJson = (await showRes.json()) as { recipe: { id: string; debateRounds: number } };
    expect(showJson.recipe.debateRounds).toBe(2);

    // 405 on unsupported methods
    expect(
      (await fetch(`${gw.url}/api/recipes`, { method: "PATCH", headers: bearerHeaders })).status,
    ).toBe(405);
    expect(
      (
        await fetch(`${gw.url}/api/recipes/pr-adversarial-review`, {
          method: "POST",
          headers: bearerHeaders,
        })
      ).status,
    ).toBe(405);
    expect(
      (
        await fetch(`${gw.url}/api/recipes/pr-adversarial-review/run`, {
          method: "GET",
          headers: bearerHeaders,
        })
      ).status,
    ).toBe(405);

    // Fail-closed 403 on mutations without admin token
    const validUserRecipe = {
      id: "team-code-audit",
      name: "Team Code Audit",
      description: "Custom multi-model review",
      topology: "fanout",
      preset: "quality_first",
      maxParallel: 2,
      variables: [
        { name: "goal", description: "Audit target", required: true },
        {
          name: "workspace",
          description: "Workspace ID",
          required: false,
          defaultValue: "headrace",
        },
      ],
      goalTemplate: "Team audit for {{workspace}}: {{goal}}",
    };

    expect(
      (
        await fetch(`${gw.url}/api/recipes`, {
          method: "POST",
          headers: { ...bearerHeaders, "content-type": "application/json" },
          body: JSON.stringify(validUserRecipe),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${gw.url}/api/recipes/team-code-audit`, {
          method: "PUT",
          headers: { ...bearerHeaders, "content-type": "application/json" },
          body: JSON.stringify(validUserRecipe),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${gw.url}/api/recipes/team-code-audit`, {
          method: "DELETE",
          headers: bearerHeaders,
        })
      ).status,
    ).toBe(403);

    // Live /run must fail closed with 403 BEFORE template compilation (even with missing required vars)
    expect(
      (
        await fetch(`${gw.url}/api/recipes/pr-adversarial-review/run`, {
          method: "POST",
          headers: { ...bearerHeaders, "content-type": "application/json" },
          body: JSON.stringify({ dryRun: false, vars: {} }),
        })
      ).status,
    ).toBe(403);

    // Built-in conflict returns 409; forbidden shell key returns 400
    expect(
      (
        await fetch(`${gw.url}/api/recipes`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ ...validUserRecipe, id: "pr-adversarial-review" }),
        })
      ).status,
    ).toBe(409);

    expect(
      (
        await fetch(`${gw.url}/api/recipes`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ ...validUserRecipe, shell: "/bin/sh" }),
        })
      ).status,
    ).toBe(400);

    // POST creates user recipe (201)
    const createRes = await fetch(`${gw.url}/api/recipes`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify(validUserRecipe),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { recipe: { id: string; source: string } };
    expect(created.recipe.id).toBe("team-code-audit");
    expect(created.recipe.source).toBe("user");

    // PUT validates mismatched id (400) and upserts matching id (200)
    expect(
      (
        await fetch(`${gw.url}/api/recipes/team-code-audit`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({ ...validUserRecipe, id: "wrong-id" }),
        })
      ).status,
    ).toBe(400);

    // PUT rejects own __proto__ even when id is injected from URL
    expect(
      (
        await fetch(`${gw.url}/api/recipes/team-code-audit`, {
          method: "PUT",
          headers: adminHeaders,
          body: '{"__proto__":{"polluted":true},"name":"Bad","topology":"fanout","variables":[],"goalTemplate":"Hi"}',
        })
      ).status,
    ).toBe(400);

    const putRes = await fetch(`${gw.url}/api/recipes/team-code-audit`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ ...validUserRecipe, name: "Team Code Audit v2" }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as { recipe: { name: string } };
    expect(putJson.recipe.name).toBe("Team Code Audit v2");

    // POST /api/recipes/:id/run rejects host paths (400)
    expect(
      (
        await fetch(`${gw.url}/api/recipes/pr-adversarial-review/run`, {
          method: "POST",
          headers: { ...bearerHeaders, "content-type": "application/json" },
          body: JSON.stringify({ vars: { goal: "Audit" }, cwd: "/etc", dryRun: true }),
        })
      ).status,
    ).toBe(400);

    // Dry-run works with read-only Bearer auth (no admin token required!)
    const dryRes = await fetch(`${gw.url}/api/recipes/pr-adversarial-review/run`, {
      method: "POST",
      headers: { ...bearerHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        vars: { goal: "Check {{workspace}} auth", workspace: "billing-api" },
        dryRun: true,
      }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson = (await dryRes.json()) as {
      dryRun: boolean;
      recipeId: string;
      record: { goal: string };
      plan: { workers: Array<{ workerId: string }> };
    };
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.recipeId).toBe("pr-adversarial-review");
    // Single-pass substitution verified over HTTP!
    expect(dryJson.record.goal).toBe(
      "Adversarial PR review for billing-api: Check {{workspace}} auth",
    );
    expect(dryJson.plan.workers.map((w) => w.workerId)).toEqual([
      "behavior-reviewer",
      "security-reviewer",
      "test-gap-verifier",
    ]);

    // Live run fails closed (403) without admin token
    const liveDenied = await fetch(`${gw.url}/api/recipes/team-code-audit/run`, {
      method: "POST",
      headers: { ...bearerHeaders, "content-type": "application/json" },
      body: JSON.stringify({ vars: { goal: "Live audit" }, dryRun: false }),
    });
    expect(liveDenied.status).toBe(403);

    // Live run succeeds (202) with admin token
    const liveOk = await fetch(`${gw.url}/api/recipes/team-code-audit/run`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ vars: { goal: "Live audit" }, dryRun: false }),
    });
    expect(liveOk.status).toBe(202);
    const liveJson = (await liveOk.json()) as {
      swarmId: string;
      recipeId: string;
      dryRun: boolean;
    };
    expect(liveJson.dryRun).toBe(false);
    expect(liveJson.recipeId).toBe("team-code-audit");
    expect(liveJson.swarmId).toBeTruthy();

    // DELETE refuses built-in (400), deletes user recipe (200), then returns 404
    expect(
      (
        await fetch(`${gw.url}/api/recipes/pr-adversarial-review`, {
          method: "DELETE",
          headers: adminHeaders,
        })
      ).status,
    ).toBe(400);

    const delRes = await fetch(`${gw.url}/api/recipes/team-code-audit`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, id: "team-code-audit" });

    expect(
      (
        await fetch(`${gw.url}/api/recipes/team-code-audit`, {
          method: "DELETE",
          headers: adminHeaders,
        })
      ).status,
    ).toBe(404);

    // Separate gateway in cli_only mode (authToken without adminToken): dry-run succeeds, mutations fail closed 403
    const cliOnlyHome = makeTempDir("headrace-v14-recipes-clionly-");
    const cliOnlyGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: cliOnlyHome,
      accounts: makeMultiFamilyPool(),
      authToken,
      nowMs: () => NOW,
    });
    openGateways.push(cliOnlyGw);

    expect(
      (
        await fetch(`${cliOnlyGw.url}/api/recipes`, {
          method: "POST",
          headers: { ...bearerHeaders, "content-type": "application/json" },
          body: JSON.stringify(validUserRecipe),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${cliOnlyGw.url}/api/recipes/pr-adversarial-review/run`, {
          method: "POST",
          headers: { ...bearerHeaders, "content-type": "application/json" },
          body: JSON.stringify({ vars: { goal: "Audit" }, dryRun: false }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${cliOnlyGw.url}/api/recipes/pr-adversarial-review/run`, {
          method: "POST",
          headers: { ...bearerHeaders, "content-type": "application/json" },
          body: JSON.stringify({ vars: { goal: "Audit" }, dryRun: true }),
        })
      ).status,
    ).toBe(200);
  });

  it("supports MCP headrace_swarm_start with recipeId + recipeVars while preserving exact 26 MCP tools", async () => {
    expect(HEADRACE_MCP_TOOLS).toHaveLength(26);

    const home = makeTempDir("headrace-v14-recipes-mcp-");
    const store = new HeadraceStore(home);
    const hiveStore = new HiveMemoryStore(home);
    const coordStore = new HiveCoordinationStore(home);
    const accounts = makeMultiFamilyPool();

    const mcpCtx = {
      accounts,
      authBroker: new AuthBroker(),
      store,
      hiveStore,
      coordStore,
      trajectoryTracker: new QuotaTrajectoryTracker(),
      quotaReservations: new QuotaReservationBook(),
      nowMs: NOW,
      getCachedRadar: () => ({ scannedAt: iso(NOW), scannedFiles: 0, stalledSessions: [] }),
      projectSafeAccount: (a: AccountRecord) => ({
        id: a.id,
        label: a.label,
        provider: a.provider,
      }),
    };

    const res = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Verify {{workspace}} failover",
            workspaceId: "payments-svc",
            recipeId: "pr-adversarial-review",
            recipeVars: { workspace: "payments-svc" },
            dryRun: true,
          },
        },
      },
      mcpCtx,
    );

    expect(res.statusCode).toBe(200);
    const rpc = res.response as {
      result?: {
        structuredContent?: {
          dryRun: boolean;
          topology: string;
          preset: string;
          record: { goal: string };
          plan: { workers: Array<{ workerId: string }> };
        };
      };
      error?: { message: string };
    };
    expect(rpc.error).toBeUndefined();
    const sc = rpc.result?.structuredContent;
    expect(sc?.dryRun).toBe(true);
    expect(sc?.topology).toBe("fanout");
    expect(sc?.preset).toBe("quality_first");
    expect(sc?.record.goal).toBe(
      "Adversarial PR review for payments-svc: Verify {{workspace}} failover",
    );
    expect(sc?.plan.workers.map((w) => w.workerId)).toEqual([
      "behavior-reviewer",
      "security-reviewer",
      "test-gap-verifier",
    ]);

    // Debate recipe with rounds override works over MCP
    const debateRes = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Choose event bus architecture",
            recipeId: "architecture-debate",
            rounds: 3,
            dryRun: true,
          },
        },
      },
      mcpCtx,
    );
    const debateSc = (
      debateRes.response as {
        result?: { structuredContent?: { topology: string; plan: { debateRounds?: number } } };
      }
    ).result?.structuredContent;
    expect(debateSc?.topology).toBe("debate");
    expect(debateSc?.plan.debateRounds).toBe(3);

    // Unknown recipe returns JSON-RPC invalid params (-32602)
    const missingRes = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Test",
            recipeId: "nonexistent-recipe",
            dryRun: true,
          },
        },
      },
      mcpCtx,
    );
    expect((missingRes.response as { error?: { code: number } }).error?.code).toBe(-32602);
  });

  it("enforces zero-XSS & minimal node:vm compatibility in dashboardRecipes.ts and full Cockpit UI", async () => {
    const fragments = [
      renderRecipesStylesCss(),
      renderRecipesPickerHtml(),
      renderRecipesScriptJs(),
    ].join("\n");
    const html = renderDashboardHtml();

    for (const target of [fragments, html]) {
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
        expect(target).not.toContain(forbidden);
      }
      expect(target).not.toMatch(/\beval\s*\(/);
    }

    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();
    expect(inlineScript).not.toContain("querySelector");
    expect(inlineScript).not.toContain("classList");
    expect(() => new vm.Script(inlineScript, { filename: "v14-recipes-cockpit.js" })).not.toThrow();

    // Minimal node:vm DOM harness verifying select, dynamic vars, apply, dry-run launch, save/delete, admin gating, and Lock wipe
    interface MockEl {
      id: string;
      tag: string;
      tagName: string;
      className: string;
      title: string;
      placeholder: string;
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
    }

    const elements = new Map<string, MockEl>();
    const makeEl = (tag = "div", id = ""): MockEl => {
      const node: MockEl = {
        id,
        tag,
        tagName: tag.toUpperCase(),
        className: "",
        title: "",
        placeholder: "",
        value: "",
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
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);
    getEl("connect-target").value = "mcp";
    getEl("swarm-topology").value = "fanout";
    getEl("swarm-preset").value = "balanced";
    getEl("swarm-parallel").value = "3";
    getEl("swarm-rounds").value = "2";
    getEl("swarm-cross-family").checked = true;
    getEl("swarm-dry-run").checked = true;

    const storedRecipes: Array<Record<string, unknown>> = [
      {
        schemaVersion: 1,
        id: "pr-adversarial-review",
        name: "PR Adversarial Review",
        description: "3 cross-family specialists",
        source: "builtin",
        topology: "fanout",
        preset: "quality_first",
        maxParallel: 3,
        crossFamily: true,
        runSynthesizer: true,
        variables: [
          { name: "goal", description: "PR scope", required: true },
          {
            name: "workspace",
            description: "Repo workspace",
            required: false,
            defaultValue: "default-workspace",
          },
        ],
        goalTemplate: "PR review for {{workspace}}: {{goal}}",
        workers: [
          { id: "behavior-reviewer" },
          { id: "security-reviewer" },
          { id: "test-gap-verifier" },
        ],
      },
    ];

    const runCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const postRecipeCalls: Array<Record<string, unknown>> = [];
    const deleteCalls: string[] = [];

    const mockFetch = (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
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
      if (url === "/api/recipes" && method === "GET") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            recipes: storedRecipes,
            builtinCount: storedRecipes.filter((r) => r.source === "builtin").length,
            userCount: storedRecipes.filter((r) => r.source === "user").length,
          }),
        });
      }
      if (url === "/api/recipes" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postRecipeCalls.push(body);
        const created = { ...body, schemaVersion: 1, source: "user" };
        storedRecipes.push(created);
        return Promise.resolve({
          ok: true,
          status: 201,
          headers: new Headers(),
          json: async () => ({ recipe: created }),
        });
      }
      if (url.startsWith("/api/recipes/") && url.endsWith("/run") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        runCalls.push({ url, body });
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            swarmId: "swarm-recipe-vm-1",
            dryRun: true,
            status: "completed",
            topology: "fanout",
            preset: "quality_first",
            record: {
              swarmId: "swarm-recipe-vm-1",
              goal: "PR review for default-workspace: Check OAuth",
              topology: "fanout",
              status: "completed",
              results: [],
            },
            plan: {
              topology: "fanout",
              preset: "quality_first",
              workers: [],
              totalEstimatedCostUsd: 0,
              totalEstimatedAvoidedPaygUsd: 0.05,
              modelFamilies: ["anthropic", "openai"],
              advisories: [],
            },
          }),
        });
      }
      if (url.startsWith("/api/recipes/") && method === "DELETE") {
        const delId = decodeURIComponent(url.slice("/api/recipes/".length));
        deleteCalls.push(delId);
        const idx = storedRecipes.findIndex((r) => r.id === delId);
        if (idx >= 0) storedRecipes.splice(idx, 1);
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ deleted: true, id: delId }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({}),
      });
    };

    const sandbox: Record<string, unknown> = {
      console,
      setTimeout,
      clearTimeout,
      URL,
      URLSearchParams,
      Headers,
      AbortController,
      encodeURIComponent,
      fetch: mockFetch,
      window: { location: { origin: "http://127.0.0.1:7842" } },
      navigator: {},
      document: {
        getElementById: (id: string) => getEl(id),
        createElement: (tag: string) => makeEl(tag),
        addEventListener: () => {},
      },
    };
    sandbox.globalThis = sandbox;

    vm.runInNewContext(inlineScript, sandbox, { filename: "v14-recipes-cockpit.js" });
    await new Promise((r) => setTimeout(r, 40));

    const recipesUi = sandbox.__headraceRecipesUi as {
      loadRecipes: () => Promise<boolean>;
      clearRecipesView: () => void;
      syncAdminState: () => void;
    };
    expect(recipesUi).toBeDefined();

    // Select built-in recipe and trigger change
    const sel = getEl("swarm-recipe-select");
    expect(sel.options.some((o) => o.value === "pr-adversarial-review")).toBe(true);
    sel.value = "pr-adversarial-review";
    for (const fn of sel.listeners.change ?? []) fn();

    // Dynamic variable inputs rendered purely via createElement
    const varsWrap = getEl("swarm-recipe-vars");
    expect(varsWrap.children).toHaveLength(2);
    expect(getEl("swarm-recipe-delete-btn").style.display).toBe("none"); // built-in cannot be deleted
    expect(getEl("recipe-save-box").style.display).toBe(""); // visible in open_loopback

    // Apply populates Mission Control controls
    for (const fn of getEl("swarm-recipe-apply-btn").listeners.click ?? []) fn();
    expect(getEl("swarm-preset").value).toBe("quality_first");
    expect(getEl("swarm-topology").value).toBe("fanout");

    // Run uses fallback #swarm-goal when goal var input left blank
    getEl("swarm-goal").value = "Check OAuth";
    for (const fn of getEl("swarm-recipe-run-btn").listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]?.url).toBe("/api/recipes/pr-adversarial-review/run");
    expect(runCalls[0]?.body).toEqual({
      vars: { goal: "Check OAuth", workspace: "default-workspace" },
      dryRun: true,
    });
    expect(getEl("swarm-status-pill").textContent).toContain("swarm-recipe-vm-1");

    // Save current setup as a user recipe (verifies regex variable extraction!)
    getEl("recipe-save-id").value = "my-custom-flow";
    getEl("recipe-save-name").value = "My Custom Flow";
    getEl("recipe-save-goal-tpl").value = "Audit {{workspace}}: {{goal}}";
    for (const fn of getEl("recipe-save-btn").listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 25));

    expect(postRecipeCalls).toHaveLength(1);
    expect(postRecipeCalls[0]?.id).toBe("my-custom-flow");
    expect(postRecipeCalls[0]?.variables).toEqual([
      {
        name: "workspace",
        description: "Safe workspace or repository identifier",
        required: false,
        defaultValue: "default-workspace",
      },
      { name: "goal", description: "Value for goal", required: true },
    ]);
    // User recipe is now selected and deletable
    expect(getEl("swarm-recipe-delete-btn").style.display).toBe("");

    // Delete the user recipe
    for (const fn of getEl("swarm-recipe-delete-btn").listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 25));
    expect(deleteCalls).toEqual(["my-custom-flow"]);

    // Lock Session wipes all recipe DOM state and hides admin save box
    for (const fn of getEl("lock-gateway-btn").listeners.click ?? []) fn();
    expect(getEl("swarm-recipe-vars").children).toHaveLength(0);
    expect(getEl("recipe-save-box").style.display).toBe("none");
    expect(getEl("swarm-recipe-select").value).toBe("");
  });

  it("enforces live HTTP POST /mcp auth, hostile recipeVars rejection, and renders synthesizerPromptTemplate end-to-end across HTTP /mcp and /api/recipes/:id/run", async () => {
    const home = makeTempDir("headrace-v14-recipes-live-e2e-");
    const authToken = "e".repeat(48);
    const adminToken = "f".repeat(48);

    const capturedPrompts: Array<{ accountId: string; model: string; promptText: string }> = [];
    const recordingAdapter: ProviderAdapter = {
      name: "recipes-recording-adapter",
      supports: () => true,
      async complete(account, request) {
        const promptText = request.messages.map((m) => m.content).join("\n");
        capturedPrompts.push({ accountId: account.id, model: request.model, promptText });
        return {
          ok: true,
          response: {
            id: `resp-${account.id}-${capturedPrompts.length}`,
            model: request.model,
            content: `Analysis from ${account.id}/${request.model}`,
            finishReason: "stop",
            usage: { promptTokens: 100, completionTokens: 60, totalTokens: 160 },
          },
        };
      },
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makeMultiFamilyPool(),
      adapters: new AdapterRegistry([recordingAdapter]),
      authToken,
      adminToken,
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    const bearerJsonHeaders = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };
    const adminJsonHeaders = {
      authorization: `Bearer ${authToken}`,
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    const waitForSwarmDone = async (swarmId: string) => {
      for (let i = 0; i < 60; i += 1) {
        const stRes = await fetch(`${gw.url}/api/swarms/${encodeURIComponent(swarmId)}`, {
          headers: { authorization: `Bearer ${authToken}` },
        });
        const stJson = (await stRes.json()) as { status: string; active: boolean };
        if (!stJson.active && stJson.status !== "pending" && stJson.status !== "running") {
          return stJson;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for swarm ${swarmId} to finish`);
    };

    // 1. HTTP POST /api/recipes/:id/run rejects hostile vars (__proto__, cwd, traversal, host path, workspace conflict) with 400
    const hostileHttpPayloads = [
      '{"vars":{"__proto__":{"polluted":true},"goal":"Audit"},"dryRun":true}',
      JSON.stringify({ vars: { goal: "Audit", cwd: "/etc" }, dryRun: true }),
      JSON.stringify({ vars: { goal: "Audit", workspace: "../etc" }, dryRun: true }),
      JSON.stringify({ vars: { goal: "Audit", workspace: "/Users/alice/repo" }, dryRun: true }),
      JSON.stringify({
        vars: { goal: "Audit", workspace: "repo-a" },
        workspaceId: "repo-b",
        dryRun: true,
      }),
    ];
    for (const rawBody of hostileHttpPayloads) {
      const badRes = await fetch(`${gw.url}/api/recipes/pr-adversarial-review/run`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: rawBody,
      });
      expect(badRes.status).toBe(400);
    }

    // 2. Live HTTP POST /api/recipes/pr-adversarial-review/run forwards rendered synthesizerPromptTemplate to Judge adapter
    capturedPrompts.length = 0;
    const httpLiveRes = await fetch(`${gw.url}/api/recipes/pr-adversarial-review/run`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({
        vars: { goal: "Check gateway token rotation", workspace: "gateway-auth" },
        dryRun: false,
      }),
    });
    expect(httpLiveRes.status).toBe(202);
    const httpLiveJson = (await httpLiveRes.json()) as { swarmId: string };
    const httpDone = await waitForSwarmDone(httpLiveJson.swarmId);
    expect(httpDone.status).toBe("completed");
    expect(capturedPrompts.length).toBeGreaterThanOrEqual(4); // 3 workers + 1 Judge
    expect(
      capturedPrompts.some((p) =>
        p.promptText.includes(
          "Synthesize the three specialist reviews for gateway-auth into a deduplicated P0/P1/P2 severity verdict with concrete remediation actions for: Check gateway token rotation",
        ),
      ),
    ).toBe(true);

    // 3. Real HTTP POST /mcp: live headrace_swarm_start with recipeId MUST fail closed (-32000) without admin token
    capturedPrompts.length = 0;
    for (const dryRunField of [{ dryRun: false }, {}]) {
      const deniedMcp = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "headrace_swarm_start",
            arguments: {
              goal: "Audit billing webhooks",
              workspaceId: "billing-core",
              recipeId: "pr-adversarial-review",
              ...dryRunField,
            },
          },
        }),
      });
      expect(deniedMcp.status).toBe(200);
      const deniedJson = (await deniedMcp.json()) as { error?: { code: number; message: string } };
      expect(deniedJson.error?.code).toBe(-32000);
    }
    expect(capturedPrompts).toHaveLength(0);

    // 4. Real HTTP POST /mcp: hostile recipeVars (__proto__, constructor, cwd, ../etc, /Users/alice/repo, conflict) rejected with -32602
    const hostileMcpBodies = [
      '{"jsonrpc":"2.0","id":20,"method":"tools/call","params":{"name":"headrace_swarm_start","arguments":{"goal":"Audit","recipeId":"pr-adversarial-review","recipeVars":{"__proto__":{"polluted":true}},"dryRun":true}}}',
      JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Audit",
            recipeId: "pr-adversarial-review",
            recipeVars: { constructor: "evil" },
            dryRun: true,
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Audit",
            recipeId: "pr-adversarial-review",
            recipeVars: { cwd: "/etc" },
            dryRun: true,
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Audit",
            recipeId: "pr-adversarial-review",
            recipeVars: { workspace: "../etc" },
            dryRun: true,
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Audit",
            recipeId: "pr-adversarial-review",
            recipeVars: { workspace: "/Users/alice/repo" },
            dryRun: true,
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 25,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Audit",
            workspaceId: "repo-a",
            recipeId: "pr-adversarial-review",
            recipeVars: { workspace: "repo-b" },
            dryRun: true,
          },
        },
      }),
    ];
    for (const rawBody of hostileMcpBodies) {
      const badMcp = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: rawBody,
      });
      expect(badMcp.status).toBe(200);
      const badJson = (await badMcp.json()) as { error?: { code: number } };
      expect(badJson.error?.code).toBe(-32602);
    }

    // 5. Real HTTP POST /mcp: live headrace_swarm_start WITH admin token executes recipe workers AND rendered synthesizerPromptTemplate
    capturedPrompts.length = 0;
    const okMcp = await fetch(`${gw.url}/mcp`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Audit billing webhooks",
            workspaceId: "billing-core",
            recipeId: "pr-adversarial-review",
            dryRun: false,
          },
        },
      }),
    });
    expect(okMcp.status).toBe(200);
    const okMcpJson = (await okMcp.json()) as {
      result?: { structuredContent?: { swarmId: string; dryRun: boolean } };
      error?: { message: string };
    };
    expect(okMcpJson.error).toBeUndefined();
    const mcpSwarmId = okMcpJson.result?.structuredContent?.swarmId ?? "";
    expect(mcpSwarmId).toBeTruthy();
    expect(okMcpJson.result?.structuredContent?.dryRun).toBe(false);

    const mcpDone = await waitForSwarmDone(mcpSwarmId);
    expect(mcpDone.status).toBe("completed");
    // All 3 recipe workers reached the mock adapter
    expect(
      capturedPrompts.some((p) =>
        p.promptText.includes("Audit workspace 'billing-core' changes for functional bugs"),
      ),
    ).toBe(true);
    expect(
      capturedPrompts.some((p) =>
        p.promptText.includes(
          "Audit workspace 'billing-core' changes for authentication/authorization bypasses",
        ),
      ),
    ).toBe(true);
    expect(
      capturedPrompts.some((p) =>
        p.promptText.includes("Identify missing unit/integration tests, rollback hazards"),
      ),
    ).toBe(true);
    // Rendered synthesizerPromptTemplate reached the mock Judge adapter!
    expect(
      capturedPrompts.some((p) =>
        p.promptText.includes(
          "Synthesize the three specialist reviews for billing-core into a deduplicated P0/P1/P2 severity verdict with concrete remediation actions for: Audit billing webhooks",
        ),
      ),
    ).toBe(true);

    // 6. Live architecture-debate recipe also forwards rendered synthesizerPromptTemplate to Debate Judge
    capturedPrompts.length = 0;
    const debateLiveRes = await fetch(`${gw.url}/api/recipes/architecture-debate/run`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({
        vars: { goal: "Evaluate streaming protocol", workspace: "edge-proxy" },
        rounds: 1,
        dryRun: false,
      }),
    });
    expect(debateLiveRes.status).toBe(202);
    const debateLiveJson = (await debateLiveRes.json()) as { swarmId: string };
    const debateDone = await waitForSwarmDone(debateLiveJson.swarmId);
    expect(debateDone.status).toBe("completed");
    expect(
      capturedPrompts.some((p) =>
        p.promptText.includes(
          "Synthesize the multi-round blind cross-family architecture debate for edge-proxy into a battle-tested consensus decision, trade-off matrix, and explicit dissent log for: Evaluate streaming protocol",
        ),
      ),
    ).toBe(true);
  });

  it("handles Lock Session & HTTP 401 during delete/save, cli_only admin gating, seenVars prototype safety, and live-to-dryRun SSE cleanup in node:vm", async () => {
    const html = renderDashboardHtml();
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();

    interface MockEl {
      id: string;
      tag: string;
      tagName: string;
      className: string;
      title: string;
      placeholder: string;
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
    }

    const buildVmHarness = (opts: {
      poolAdminMode?: string;
      customFetch?: (
        url: string,
        method: string,
        init?: RequestInit,
      ) => Promise<unknown> | undefined;
    }) => {
      const elements = new Map<string, MockEl>();
      const makeEl = (tag = "div", id = ""): MockEl => {
        const node: MockEl = {
          id,
          tag,
          tagName: tag.toUpperCase(),
          className: "",
          title: "",
          placeholder: "",
          value: "",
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
        };
        if (id) elements.set(id, node);
        return node;
      };
      const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);
      getEl("connect-target").value = "mcp";
      getEl("swarm-topology").value = "fanout";
      getEl("swarm-preset").value = "balanced";
      getEl("swarm-parallel").value = "3";
      getEl("swarm-rounds").value = "2";
      getEl("swarm-cross-family").checked = true;
      getEl("swarm-dry-run").checked = false;

      const recipes: Array<Record<string, unknown>> = [
        {
          schemaVersion: 1,
          id: "pr-adversarial-review",
          name: "PR Adversarial Review",
          description: "Built-in review",
          source: "builtin",
          topology: "fanout",
          preset: "quality_first",
          maxParallel: 3,
          crossFamily: true,
          runSynthesizer: true,
          variables: [{ name: "goal", description: "PR scope", required: true }],
          goalTemplate: "Review {{goal}}",
        },
        {
          schemaVersion: 1,
          id: "secret-user-recipe",
          name: "Secret User Recipe",
          description: "User recipe",
          source: "user",
          topology: "fanout",
          preset: "balanced",
          maxParallel: 2,
          crossFamily: true,
          runSynthesizer: true,
          variables: [{ name: "goal", description: "Goal", required: true }],
          goalTemplate: "Run {{goal}}",
        },
      ];

      const fetchImpl = (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        const custom = opts.customFetch?.(url, method, init);
        if (custom) return custom;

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
              poolAdminMode: opts.poolAdminMode ?? "open_loopback",
            }),
          });
        }
        if (url === "/api/recipes" && method === "GET") {
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
              recipes,
              builtinCount: recipes.filter((r) => r.source === "builtin").length,
              userCount: recipes.filter((r) => r.source === "user").length,
            }),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({}),
        });
      };

      const sandbox: Record<string, unknown> = {
        console,
        setTimeout,
        clearTimeout,
        URL,
        URLSearchParams,
        Headers,
        AbortController,
        TextDecoder,
        encodeURIComponent,
        fetch: fetchImpl,
        window: { location: { origin: "http://127.0.0.1:7842" } },
        navigator: {},
        document: {
          getElementById: (id: string) => getEl(id),
          createElement: (tag: string) => makeEl(tag),
          addEventListener: () => {},
        },
      };
      sandbox.globalThis = sandbox;
      vm.runInNewContext(inlineScript, sandbox, { filename: "v14-recipes-edge-vm.js" });
      return { getEl, recipes, sandbox };
    };

    // (a) cli_only disables Save and Delete even when a user recipe is selected
    {
      const { getEl } = buildVmHarness({ poolAdminMode: "cli_only" });
      await new Promise((r) => setTimeout(r, 35));
      const sel = getEl("swarm-recipe-select");
      sel.value = "secret-user-recipe";
      for (const fn of sel.listeners.change ?? []) fn();

      expect(getEl("recipe-save-box").style.display).toBe("none");
      expect(getEl("recipe-save-btn").disabled).toBe(true);
      expect(getEl("swarm-recipe-delete-btn").style.display).toBe("none");
      expect(getEl("swarm-recipe-delete-btn").disabled).toBe(true);
    }

    // (b) Lock Session during in-flight follow-up GET /api/recipes after DELETE leaves #swarm-recipe-status empty & hidden
    {
      let recipeGetCount = 0;
      let resolveSecondGet: ((v: unknown) => void) | null = null;
      const { getEl } = buildVmHarness({
        customFetch(url, method) {
          if (url === "/api/recipes" && method === "GET") {
            recipeGetCount += 1;
            if (recipeGetCount >= 2) {
              return new Promise((resolve) => {
                resolveSecondGet = resolve;
              });
            }
          }
          if (url === "/api/recipes/secret-user-recipe" && method === "DELETE") {
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: new Headers(),
              json: async () => ({ deleted: true, id: "secret-user-recipe" }),
            });
          }
          return undefined;
        },
      });
      await new Promise((r) => setTimeout(r, 35));
      const sel = getEl("swarm-recipe-select");
      sel.value = "secret-user-recipe";
      for (const fn of sel.listeners.change ?? []) fn();

      for (const fn of getEl("swarm-recipe-delete-btn").listeners.click ?? []) fn();
      await new Promise((r) => setTimeout(r, 15));
      // Lock Session while follow-up loadRecipes() is in flight
      for (const fn of getEl("lock-gateway-btn").listeners.click ?? []) fn();
      resolveSecondGet?.({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ recipes: [], builtinCount: 0, userCount: 0 }),
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(getEl("swarm-recipe-status").textContent).toBe("");
      expect(getEl("swarm-recipe-status").style.display).toBe("none");
    }

    // (c) HTTP 401 on follow-up GET /api/recipes after DELETE and SAVE leaves #swarm-recipe-status empty & hidden
    for (const mode of ["delete", "save"] as const) {
      let recipeGetCount = 0;
      const capturedSaveBodies: Array<Record<string, unknown>> = [];
      const { getEl } = buildVmHarness({
        customFetch(url, method, init) {
          if (url === "/api/recipes" && method === "GET") {
            recipeGetCount += 1;
            if (recipeGetCount >= 2) {
              return Promise.resolve({
                ok: false,
                status: 401,
                headers: new Headers(),
                json: async () => ({ error: "Unauthorized" }),
              });
            }
          }
          if (url === "/api/recipes/secret-user-recipe" && method === "DELETE") {
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: new Headers(),
              json: async () => ({ deleted: true, id: "secret-user-recipe" }),
            });
          }
          if (url === "/api/recipes" && method === "POST") {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            capturedSaveBodies.push(parsed);
            return Promise.resolve({
              ok: true,
              status: 201,
              headers: new Headers(),
              json: async () => ({ recipe: { ...parsed, source: "user" } }),
            });
          }
          return undefined;
        },
      });
      await new Promise((r) => setTimeout(r, 35));

      if (mode === "delete") {
        const sel = getEl("swarm-recipe-select");
        sel.value = "secret-user-recipe";
        for (const fn of sel.listeners.change ?? []) fn();
        for (const fn of getEl("swarm-recipe-delete-btn").listeners.click ?? []) fn();
      } else {
        getEl("recipe-save-id").value = "proto-safe-rec";
        getEl("recipe-save-name").value = "Proto Safe Rec";
        // Also verifies Object.create(null) seenVars extracts {{toString}} cleanly!
        getEl("recipe-save-goal-tpl").value = "Inspect {{toString}} and {{goal}}";
        for (const fn of getEl("recipe-save-btn").listeners.click ?? []) fn();
      }
      await new Promise((r) => setTimeout(r, 25));

      expect(getEl("swarm-recipe-status").textContent).toBe("");
      expect(getEl("swarm-recipe-status").style.display).toBe("none");
      if (mode === "save") {
        expect(capturedSaveBodies).toHaveLength(1);
        expect(
          (capturedSaveBodies[0]?.variables as Array<{ name: string }>)?.map((v) => v.name),
        ).toEqual(["toString", "goal"]);
      }
    }

    // (d) Lock Session during in-flight follow-up GET /api/recipes after SAVE leaves #swarm-recipe-status empty & hidden
    {
      let recipeGetCount = 0;
      let resolveSecondGet: ((v: unknown) => void) | null = null;
      const { getEl } = buildVmHarness({
        customFetch(url, method, init) {
          if (url === "/api/recipes" && method === "GET") {
            recipeGetCount += 1;
            if (recipeGetCount >= 2) {
              return new Promise((resolve) => {
                resolveSecondGet = resolve;
              });
            }
          }
          if (url === "/api/recipes" && method === "POST") {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            return Promise.resolve({
              ok: true,
              status: 201,
              headers: new Headers(),
              json: async () => ({ recipe: { ...parsed, source: "user" } }),
            });
          }
          return undefined;
        },
      });
      await new Promise((r) => setTimeout(r, 35));
      getEl("recipe-save-id").value = "lock-mid-save";
      getEl("recipe-save-name").value = "Lock Mid Save";
      getEl("recipe-save-goal-tpl").value = "Run {{goal}}";
      for (const fn of getEl("recipe-save-btn").listeners.click ?? []) fn();
      await new Promise((r) => setTimeout(r, 15));
      for (const fn of getEl("lock-gateway-btn").listeners.click ?? []) fn();
      resolveSecondGet?.({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ recipes: [], builtinCount: 0, userCount: 0 }),
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(getEl("swarm-recipe-status").textContent).toBe("");
      expect(getEl("swarm-recipe-status").style.display).toBe("none");
    }

    // (e) Live swarm followed by dry-run recipe aborts active SSE stream, clears activeSwarmId, restores Launch & disables Cancel
    {
      let activeSseSignal: AbortSignal | undefined;
      const cancelRequests: string[] = [];
      const { getEl } = buildVmHarness({
        customFetch(url, method, init) {
          if (url === "/api/recipes/pr-adversarial-review/run" && method === "POST") {
            const body = JSON.parse(String(init?.body ?? "{}")) as { dryRun?: boolean };
            if (!body.dryRun) {
              return Promise.resolve({
                ok: true,
                status: 202,
                headers: new Headers(),
                json: async () => ({
                  swarmId: "swarm-live-sse-1",
                  dryRun: false,
                  status: "running",
                  topology: "fanout",
                  preset: "quality_first",
                  record: {
                    swarmId: "swarm-live-sse-1",
                    goal: "Live run",
                    topology: "fanout",
                    status: "running",
                    results: [],
                  },
                }),
              });
            }
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: new Headers(),
              json: async () => ({
                swarmId: "swarm-dry-recipe-2",
                dryRun: true,
                status: "completed",
                topology: "fanout",
                preset: "quality_first",
                record: {
                  swarmId: "swarm-dry-recipe-2",
                  goal: "Dry run",
                  topology: "fanout",
                  status: "completed",
                  results: [],
                },
                plan: {
                  topology: "fanout",
                  preset: "quality_first",
                  workers: [],
                  totalEstimatedCostUsd: 0,
                  totalEstimatedAvoidedPaygUsd: 0,
                  modelFamilies: [],
                  advisories: [],
                },
              }),
            });
          }
          if (url === "/api/swarms/swarm-live-sse-1/events") {
            activeSseSignal = init?.signal ?? undefined;
            return new Promise((_resolve, reject) => {
              activeSseSignal?.addEventListener(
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
          if (url.endsWith("/cancel") && method === "POST") {
            cancelRequests.push(url);
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: new Headers(),
              json: async () => ({ cancelled: true }),
            });
          }
          return undefined;
        },
      });
      await new Promise((r) => setTimeout(r, 35));

      const sel = getEl("swarm-recipe-select");
      sel.value = "pr-adversarial-review";
      for (const fn of sel.listeners.change ?? []) fn();
      getEl("swarm-goal").value = "Audit auth flow";

      // 1. Launch live swarm
      getEl("swarm-dry-run").checked = false;
      for (const fn of getEl("swarm-recipe-run-btn").listeners.click ?? []) fn();
      await new Promise((r) => setTimeout(r, 25));

      expect(activeSseSignal).toBeDefined();
      expect(activeSseSignal?.aborted).toBe(false);
      expect(getEl("swarm-launch-btn").disabled).toBe(true);
      expect(getEl("swarm-launch-btn").textContent).toBe("Running...");
      expect(getEl("swarm-cancel-btn").disabled).toBe(false);

      // 2. Run dry-run recipe while live SSE is open
      getEl("swarm-dry-run").checked = true;
      for (const fn of getEl("swarm-recipe-run-btn").listeners.click ?? []) fn();
      await new Promise((r) => setTimeout(r, 25));

      expect(activeSseSignal?.aborted).toBe(true);
      expect(getEl("swarm-launch-btn").disabled).toBe(false);
      expect(getEl("swarm-launch-btn").textContent).toBe("Launch Swarm");
      expect(getEl("swarm-cancel-btn").disabled).toBe(true);
      expect(getEl("swarm-cancel-btn").textContent).toBe("Cancel Swarm");
      expect(getEl("swarm-status-pill").textContent).toContain("swarm-dry-recipe-2");

      // Clicking Cancel Swarm now must be a no-op because activeSwarmId was cleared!
      for (const fn of getEl("swarm-cancel-btn").listeners.click ?? []) fn();
      await new Promise((r) => setTimeout(r, 15));
      expect(cancelRequests).toHaveLength(0);
    }
  });
});
