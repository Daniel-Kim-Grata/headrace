import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import { type AccountRecord, HEADRACE_VERSION } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { HEADRACE_MCP_TOOLS, renderDashboardHtml, startGateway } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v18-int-"));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function makePool(nowMs: number): AccountRecord[] {
  const resetIso = new Date(nowMs + 12 * 3_600_000).toISOString();
  return [
    {
      id: "anthropic-zdr",
      label: "Claude Enterprise ZDR",
      provider: "anthropic",
      adapterKind: "anthropic_compat",
      billingKind: "subscription",
      models: ["claude-sonnet-4-6", "claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      allowedTrustTiers: ["public", "private", "regulated"],
      zeroDataRetention: true,
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        windows: [{ kind: "weekly", remainingFraction: 0.82, resetsAt: resetIso }],
      },
    },
    {
      id: "openai-std",
      label: "Codex Standard",
      provider: "openai",
      adapterKind: "openai_compat",
      billingKind: "subscription",
      models: ["gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      allowedTrustTiers: ["public", "private"],
      zeroDataRetention: false,
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        windows: [{ kind: "weekly", remainingFraction: 0.95, resetsAt: resetIso }],
      },
    },
  ];
}

function createFakeAdapterRegistry(): AdapterRegistry {
  const makeFake = (name: string): ProviderAdapter => ({
    name,
    supports: (account) => account.adapterKind === name,
    supportsClientTools: () => true,
    async complete(account, req) {
      return {
        ok: true,
        response: {
          id: "chatcmpl_v18_int",
          model: req.model,
          content: `ok:${account.id}:${req.model}`,
          finishReason: "stop",
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          latencyMs: 5,
        },
      };
    },
    async probeQuota(account) {
      return { ok: true, quota: account.quota };
    },
  });
  return new AdapterRegistry([makeFake("anthropic_compat"), makeFake("openai_compat")]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.8.0 Gateway End-to-End Integration", () => {
  it("wires /api/models/catalog, /api/profiles*, X-Headrace-Profile on /v1/* & /api/route/explain, /api/schedules*, and preserves 26-Tool MCP + pure-DOM Cockpit", async () => {
    const home = makeTempHome();
    const nowMs = Date.UTC(2026, 11, 30, 6, 0, 0);
    const authToken = ["hr", "v18_int_auth_123456"].join("_");
    const adminToken = ["hr", "v18_int_admin_987654"].join("_");

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makePool(nowMs),
      adapters: createFakeAdapterRegistry(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      nowMs: () => nowMs,
      probeHostHeadroomFn: (_diskPath, atMs = nowMs) => ({
        capturedAt: new Date(atMs).toISOString(),
        cpuCount: 16,
        loadAvg1m: 1.0,
        loadPerCpu: 0.0625,
        totalMemoryMiB: 32768,
        freeMemoryMiB: 16384,
        freeMemoryFraction: 0.5,
        swapTotalMiB: 4096,
        swapUsedMiB: 512,
        swapUsedFraction: 0.125,
        diskPath: _diskPath,
        freeDiskGiB: 100,
      }),
    });

    const authHeaders = { authorization: `Bearer ${authToken}` };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    try {
      // 1. Model Catalog Explorer
      const catRes = await fetch(
        `${gw.url}/api/models/catalog?taskClass=backend_implementation&availableOnly=true`,
        { headers: authHeaders },
      );
      expect(catRes.status).toBe(200);
      expect(catRes.headers.get("cache-control")).toBe("no-store");
      expect(catRes.headers.get("x-content-type-options")).toBe("nosniff");
      const catBody = (await catRes.json()) as {
        summary: { availableModels: number };
        entries: Array<{ modelId: string }>;
      };
      expect(catBody.summary.availableModels).toBeGreaterThanOrEqual(3);
      expect(catBody.entries.some((e) => e.modelId === "claude-sonnet-4-6")).toBe(true);

      // 2. Profiles CRUD + built-in 409 + admin 403
      const listProfRes = await fetch(`${gw.url}/api/profiles`, { headers: authHeaders });
      expect(listProfRes.status).toBe(200);
      const listProfBody = (await listProfRes.json()) as { builtinCount: number };
      expect(listProfBody.builtinCount).toBe(4);

      const unauthPut = await fetch(`${gw.url}/api/profiles/custom-fast`, {
        method: "PUT",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ preset: "drain_first" }),
      });
      expect(unauthPut.status).toBe(403);

      const conflictPut = await fetch(`${gw.url}/api/profiles/regulated-zdr`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ preset: "balanced" }),
      });
      expect(conflictPut.status).toBe(409);

      const createProf = await fetch(`${gw.url}/api/profiles/anthropic-only`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({
          preset: "balanced",
          preferredProviders: ["anthropic"],
          excludedProviders: ["openai"],
        }),
      });
      expect(createProf.status).toBe(200);

      // 3. POST /api/route/explain with profile + monotonic ZDR enforcement
      const explainRes = await fetch(`${gw.url}/api/route/explain`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ profile: "regulated-zdr" }),
      });
      expect(explainRes.status).toBe(200);
      const explainBody = (await explainRes.json()) as {
        selected: { accountId: string } | null;
      };
      expect(explainBody.selected?.accountId).toBe("anthropic-zdr");

      const downgradeExplain = await fetch(`${gw.url}/api/route/explain`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ profile: "regulated-zdr", requireZeroDataRetention: false }),
      });
      expect(downgradeExplain.status).toBe(400);

      const badProfileExplain = await fetch(`${gw.url}/api/route/explain`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ profile: "nonexistent-profile" }),
      });
      expect(badProfileExplain.status).toBe(400);

      // 4. X-Headrace-Profile on POST /v1/chat/completions AND POST /v1/messages
      const oaiRes = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          "x-headrace-profile": "regulated-zdr",
        },
        body: JSON.stringify({
          model: "headrace/auto",
          messages: [{ role: "user", content: "Ping ZDR" }],
        }),
      });
      expect(oaiRes.status).toBe(200);
      expect(oaiRes.headers.get("x-headrace-profile")).toBe("regulated-zdr");
      expect(oaiRes.headers.get("x-headrace-provider")).toBe("anthropic");
      const oaiBody = (await oaiRes.json()) as {
        headrace: { accountId: string; profileId: string };
      };
      expect(oaiBody.headrace.accountId).toBe("anthropic-zdr");
      expect(oaiBody.headrace.profileId).toBe("regulated-zdr");

      const anthRes = await fetch(`${gw.url}/v1/messages`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-headrace-profile": "anthropic-only",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 64,
          messages: [{ role: "user", content: "Ping Anthropic profile" }],
        }),
      });
      expect(anthRes.status).toBe(200);
      expect(anthRes.headers.get("x-headrace-profile")).toBe("anthropic-only");
      expect(anthRes.headers.get("x-headrace-provider")).toBe("anthropic");
      const anthBody = (await anthRes.json()) as {
        headrace: { accountId: string; profileId: string };
      };
      expect(anthBody.headrace.accountId).toBe("anthropic-zdr");
      expect(anthBody.headrace.profileId).toBe("anthropic-only");

      const downgradeOai = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          "x-headrace-profile": "regulated-zdr",
          "x-headrace-zero-retention": "false",
        },
        body: JSON.stringify({
          model: "headrace/auto",
          messages: [{ role: "user", content: "Try downgrade" }],
        }),
      });
      expect(downgradeOai.status).toBe(400);

      // 5. Gateway Scheduler API lifecycle (create -> dry-run -> delete)
      expect(gw.schedulerService.tickMs).toBe(0); // Disabled by default under VITEST!
      const schedCreate = await fetch(`${gw.url}/api/schedules`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "nightly-alerts",
          kind: "alerts_evaluate",
          intervalMinutes: 60,
          enabled: true,
        }),
      });
      expect(schedCreate.status).toBe(201);

      const schedRun = await fetch(`${gw.url}/api/schedules/nightly-alerts/run`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ dryRun: true }),
      });
      expect(schedRun.status).toBe(200);
      const schedRunBody = (await schedRun.json()) as { dryRun: boolean };
      expect(schedRunBody.dryRun).toBe(true);

      const schedDel = await fetch(`${gw.url}/api/schedules/nightly-alerts`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      expect(schedDel.status).toBe(200);

      // 6. Hard invariants: 26-Tool MCP + v1.8.0 pure-DOM Cockpit
      expect(HEADRACE_MCP_TOOLS).toHaveLength(26);
      const html = renderDashboardHtml();
      expect(html).toContain(`v${HEADRACE_VERSION}`);
      expect(html).toContain("26-Tool MCP");
      expect(html).toContain('id="route-profiles-bar"');
      expect(html).toContain('id="qa-route-profile-select"');
      expect(html).toContain('id="sessions-filter-bar"');
      expect(html).toContain('id="usage-efficiency-section"');
      for (const forbidden of [
        "innerHTML",
        "outerHTML",
        "insertAdjacentHTML",
        "document.write",
        "eval(",
        "new Function",
        "localStorage",
        "sessionStorage",
        "document.cookie",
        "querySelector",
        "classList",
      ]) {
        expect(html).not.toContain(forbidden);
      }
    } finally {
      await gw.close();
    }
  });

  it("enforces pre-parse 401 (unauthenticated & bad-Bearer) and 403 (missing & wrong admin token) across /api/models/catalog, /api/profiles*, and /api/schedules* through startGateway()", async () => {
    const home = makeTempHome();
    const nowMs = Date.UTC(2026, 11, 30, 6, 30, 0);
    const authToken = ["hr", "v18_preparse_auth_1111"].join("_");
    const badBearer = ["hr", "v18_preparse_bad_2222"].join("_");
    const adminToken = ["hr", "v18_preparse_admin_3333"].join("_");
    const wrongAdmin = ["hr", "v18_preparse_wrong_4444"].join("_");

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makePool(nowMs),
      adapters: createFakeAdapterRegistry(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      nowMs: () => nowMs,
      probeHostHeadroomFn: (_diskPath, atMs = nowMs) => ({
        capturedAt: new Date(atMs).toISOString(),
        cpuCount: 16,
        loadAvg1m: 1.0,
        loadPerCpu: 0.0625,
        totalMemoryMiB: 32768,
        freeMemoryMiB: 16384,
        freeMemoryFraction: 0.5,
        swapTotalMiB: 4096,
        swapUsedMiB: 512,
        swapUsedFraction: 0.125,
        diskPath: _diskPath,
        freeDiskGiB: 100,
      }),
    });

    try {
      const authModes: Array<{ label: string; headers: Record<string, string> }> = [
        { label: "unauthenticated", headers: {} },
        { label: "bad-bearer", headers: { authorization: `Bearer ${badBearer}` } },
      ];

      const routesFor401: Array<{
        method: "GET" | "POST" | "PUT" | "DELETE";
        path: string;
        withBadBody?: boolean;
      }> = [
        { method: "GET", path: "/api/models/catalog?__proto__=1&cwd=/etc/passwd&bad=%ZZ" },
        { method: "GET", path: "/api/profiles?__proto__=1&bad=%ZZ" },
        { method: "GET", path: "/api/profiles/INVALID_UPPER_ID?__proto__=1" },
        {
          method: "PUT",
          path: "/api/profiles/INVALID_UPPER_ID?__proto__=1",
          withBadBody: true,
        },
        { method: "DELETE", path: "/api/profiles/INVALID_UPPER_ID?__proto__=1" },
        { method: "GET", path: "/api/schedules?__proto__=1&bad=%ZZ" },
        {
          method: "POST",
          path: "/api/schedules?__proto__=1&cwd=/etc/passwd",
          withBadBody: true,
        },
        { method: "GET", path: "/api/schedules/INVALID_UPPER_ID?__proto__=1" },
        {
          method: "PUT",
          path: "/api/schedules/INVALID_UPPER_ID?__proto__=1",
          withBadBody: true,
        },
        { method: "DELETE", path: "/api/schedules/INVALID_UPPER_ID?__proto__=1" },
        {
          method: "POST",
          path: "/api/schedules/INVALID_UPPER_ID/run?__proto__=1",
          withBadBody: true,
        },
      ];

      // 1. Pre-parse 401 (both unauthenticated AND bad-Bearer) with hostile queries, invalid IDs & non-JSON bodies
      for (const mode of authModes) {
        for (const route of routesFor401) {
          const res = await fetch(`${gw.url}${route.path}`, {
            method: route.method,
            headers: {
              ...mode.headers,
              ...(route.withBadBody ? { "content-type": "text/plain" } : {}),
            },
            ...(route.withBadBody ? { body: "NOT_VALID_JSON{{{" } : {}),
          });
          expect(res.status, `${mode.label} ${route.method} ${route.path}`).toBe(401);
          expect(res.headers.get("cache-control")).toBe("no-store");
          expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        }
      }

      // 2. Pre-parse 403 admin auth (missing AND wrong x-headrace-admin-token) on all mutating /api/schedules* routes
      const adminAuthModes: Array<{ label: string; headers: Record<string, string> }> = [
        {
          label: "missing-admin-token",
          headers: { authorization: `Bearer ${authToken}` },
        },
        {
          label: "wrong-admin-token",
          headers: {
            authorization: `Bearer ${authToken}`,
            "x-headrace-admin-token": wrongAdmin,
          },
        },
      ];

      const mutatingScheduleRoutes: Array<{
        method: "POST" | "PUT" | "DELETE";
        path: string;
        withBadBody?: boolean;
      }> = [
        {
          method: "POST",
          path: "/api/schedules?__proto__=1&bad=%ZZ",
          withBadBody: true,
        },
        {
          method: "PUT",
          path: "/api/schedules/INVALID_UPPER_ID?__proto__=1",
          withBadBody: true,
        },
        { method: "DELETE", path: "/api/schedules/INVALID_UPPER_ID?__proto__=1" },
        {
          method: "POST",
          path: "/api/schedules/INVALID_UPPER_ID/run?__proto__=1",
          withBadBody: true,
        },
      ];

      for (const mode of adminAuthModes) {
        for (const route of mutatingScheduleRoutes) {
          const res = await fetch(`${gw.url}${route.path}`, {
            method: route.method,
            headers: {
              ...mode.headers,
              ...(route.withBadBody ? { "content-type": "text/plain" } : {}),
            },
            ...(route.withBadBody ? { body: "NOT_VALID_JSON{{{" } : {}),
          });
          expect(res.status, `${mode.label} ${route.method} ${route.path}`).toBe(403);
          expect(res.headers.get("cache-control")).toBe("no-store");
          expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        }
      }
    } finally {
      await gw.close();
    }
  });

  it("validates scheduled architecture-debate dry-runs (with goal preserving goalTemplate framing vs missing required goal failing cleanly)", async () => {
    const home = makeTempHome();
    const nowMs = Date.UTC(2026, 11, 30, 7, 0, 0);
    const authToken = ["hr", "v18_recipe_sched_auth_555"].join("_");
    const adminToken = ["hr", "v18_recipe_sched_admin_666"].join("_");

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makePool(nowMs),
      adapters: createFakeAdapterRegistry(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      nowMs: () => nowMs,
      probeHostHeadroomFn: (_diskPath, atMs = nowMs) => ({
        capturedAt: new Date(atMs).toISOString(),
        cpuCount: 16,
        loadAvg1m: 1.0,
        loadPerCpu: 0.0625,
        totalMemoryMiB: 32768,
        freeMemoryMiB: 16384,
        freeMemoryFraction: 0.5,
        swapTotalMiB: 4096,
        swapUsedMiB: 512,
        swapUsedFraction: 0.125,
        diskPath: _diskPath,
        freeDiskGiB: 100,
      }),
    });

    const authHeaders = { authorization: `Bearer ${authToken}` };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    try {
      // (a) Built-in architecture-debate WITH goal: "Redis vs Postgres"
      const createWithGoal = await fetch(`${gw.url}/api/schedules`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "arch-debate-with-goal",
          kind: "recipe_live",
          intervalMinutes: 60,
          enabled: true,
          recipeId: "architecture-debate",
          goal: "Redis vs Postgres",
          allowLiveExecution: true,
        }),
      });
      expect(createWithGoal.status).toBe(201);

      const dryWithGoalRes = await fetch(`${gw.url}/api/schedules/arch-debate-with-goal/run`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ dryRun: true }),
      });
      expect(dryWithGoalRes.status).toBe(200);
      expect(dryWithGoalRes.headers.get("cache-control")).toBe("no-store");
      expect(dryWithGoalRes.headers.get("x-content-type-options")).toBe("nosniff");
      const dryWithGoalBody = (await dryWithGoalRes.json()) as {
        dryRun: boolean;
        admission: { admitted: boolean };
        run: { status: string; summary: string; error?: string };
        schedule: { runCount: number };
      };
      expect(dryWithGoalBody.dryRun).toBe(true);
      expect(dryWithGoalBody.admission.admitted).toBe(true);
      expect(dryWithGoalBody.run.status).toBe("ok");
      expect(dryWithGoalBody.run.summary).toMatch(
        /Recipe 'architecture-debate' dry-run completed \(swarm-[^)]+\)\./,
      );
      expect(dryWithGoalBody.schedule.runCount).toBe(0);

      // Verify goalTemplate framing is preserved (not raw-clobbered to "Redis vs Postgres") via live launch against fake adapter
      const liveWithGoalRes = await fetch(`${gw.url}/api/schedules/arch-debate-with-goal/run`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ dryRun: false }),
      });
      expect(liveWithGoalRes.status).toBe(200);
      const liveWithGoalBody = (await liveWithGoalRes.json()) as {
        dryRun: boolean;
        admission: { admitted: boolean };
        run: { status: string; summary: string };
      };
      expect(liveWithGoalBody.dryRun).toBe(false);
      expect(liveWithGoalBody.admission.admitted).toBe(true);
      expect(liveWithGoalBody.run.status).toBe("ok");
      const liveSwarmId = liveWithGoalBody.run.summary.match(/\((swarm-[^)]+)\)/)?.[1];
      expect(liveSwarmId).toBeTruthy();

      const swarmViewRes = await fetch(`${gw.url}/api/swarms/${liveSwarmId}`, {
        headers: authHeaders,
      });
      expect(swarmViewRes.status).toBe(200);
      const swarmView = (await swarmViewRes.json()) as { goal: string; topology: string };
      expect(swarmView.topology).toBe("debate");
      expect(swarmView.goal).toBe(
        "Multi-round cross-family architecture debate for default-workspace: Redis vs Postgres",
      );
      expect(swarmView.goal).not.toBe("Redis vs Postgres");

      const delWithGoal = await fetch(`${gw.url}/api/schedules/arch-debate-with-goal`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      expect(delWithGoal.status).toBe(200);

      // (b) Built-in architecture-debate WITHOUT goal -> fails dry-run cleanly with missing required variable error
      const createNoGoal = await fetch(`${gw.url}/api/schedules`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "arch-debate-no-goal",
          kind: "recipe_dry_run",
          intervalMinutes: 60,
          enabled: true,
          recipeId: "architecture-debate",
        }),
      });
      expect(createNoGoal.status).toBe(201);

      const dryNoGoalRes = await fetch(`${gw.url}/api/schedules/arch-debate-no-goal/run`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ dryRun: true }),
      });
      expect(dryNoGoalRes.status).toBe(200);
      expect(dryNoGoalRes.headers.get("cache-control")).toBe("no-store");
      expect(dryNoGoalRes.headers.get("x-content-type-options")).toBe("nosniff");
      const dryNoGoalBody = (await dryNoGoalRes.json()) as {
        dryRun: boolean;
        admission: { admitted: boolean };
        run: { status: string; summary: string; error?: string };
        schedule: { runCount: number };
      };
      expect(dryNoGoalBody.dryRun).toBe(true);
      expect(dryNoGoalBody.admission.admitted).toBe(true);
      expect(dryNoGoalBody.run.status).toBe("error");
      expect(dryNoGoalBody.run.status).not.toBe("ok");
      expect(dryNoGoalBody.run.error).toMatch(/Missing required recipe variable 'goal'/i);
      expect(dryNoGoalBody.run.summary).toMatch(/Missing required recipe variable 'goal'/i);
      expect(dryNoGoalBody.schedule.runCount).toBe(0);

      const delNoGoal = await fetch(`${gw.url}/api/schedules/arch-debate-no-goal`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      expect(delNoGoal.status).toBe(200);
    } finally {
      await gw.close();
    }
  });

  it("maps setupHomeDir invalid profile IDs to 400 and unexpected profile storage errors to 500 on /v1/* and /api/route/explain, and scrubs malformed scheduler JSON errors", async () => {
    const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    const homeDir = makeTempHome();
    const authToken = ["hr", "v18", "err", "auth", "99999"].join("_");
    const adminToken = ["hr", "v18", "err", "admin", "99999"].join("_");
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: homeDir,
      setupHomeDir: "/Users/synthdev",
      authToken,
      adminToken,
      accounts: makePool(nowMs),
      adapters: createFakeAdapterRegistry(),
      autoSyncIntervalMs: 0,
      schedulerTickMs: 0,
      nowMs: () => nowMs,
      probeHostHeadroomFn: (_diskPath, atMs = nowMs) => ({
        capturedAt: new Date(atMs).toISOString(),
        cpuCount: 16,
        loadAvg1m: 1.0,
        loadPerCpu: 0.0625,
        totalMemoryMiB: 32768,
        freeMemoryMiB: 16384,
        freeMemoryFraction: 0.5,
        swapTotalMiB: 4096,
        swapUsedMiB: 512,
        swapUsedFraction: 0.125,
        diskPath: _diskPath,
        freeDiskGiB: 100,
      }),
    });

    const authHeaders = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
    };

    try {
      // 1. setupHomeDir username rejected as HTTP 400 (not 500) on both /v1/* and /api/route/explain
      const explainBadUser = await fetch(`${gw.url}/api/route/explain`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ promptSummary: "hello", profile: "synthdev" }),
      });
      expect(explainBadUser.status).toBe(400);
      expect(await explainBadUser.text()).not.toContain("synthdev");

      const chatBadUser = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { ...authHeaders, "x-headrace-profile": "synthdev" },
        body: JSON.stringify({
          model: "headrace:auto",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(chatBadUser.status).toBe(400);
      expect(await chatBadUser.text()).not.toContain("synthdev");

      // 2. Malformed JSON with synthetic secret on POST /api/schedules returns scrubbed 400
      const synSecret = ["sk", "ant", "malformedJson9999"].join("-");
      const badSchedJson = await fetch(`${gw.url}/api/schedules`, {
        method: "POST",
        headers: adminHeaders,
        body: `{${synSecret}`,
      });
      expect(badSchedJson.status).toBe(400);
      expect(badSchedJson.headers.get("cache-control")).toBe("no-store");
      expect(badSchedJson.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await badSchedJson.text()).not.toContain(synSecret);

      // 3. Symlinked profiles.json causes unexpected storage error -> HTTP 500 "Internal server error." (NOT 400)
      const decoyTarget = path.join(homeDir, "decoy-profiles.json");
      fs.writeFileSync(decoyTarget, "{}", "utf8");
      const profilesPath = path.join(homeDir, "profiles.json");
      if (fs.existsSync(profilesPath)) {
        fs.unlinkSync(profilesPath);
      }
      fs.symlinkSync(decoyTarget, profilesPath);

      const explainFsErr = await fetch(`${gw.url}/api/route/explain`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ promptSummary: "hello", profile: "custom-nonbuiltin" }),
      });
      expect(explainFsErr.status).toBe(500);
      const explainFsText = await explainFsErr.text();
      expect(explainFsText).toContain("Internal server error");
      expect(explainFsText).not.toContain(homeDir);

      const chatFsErr = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { ...authHeaders, "x-headrace-profile": "custom-nonbuiltin" },
        body: JSON.stringify({
          model: "headrace:auto",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(chatFsErr.status).toBe(500);
      const chatFsText = await chatFsErr.text();
      expect(chatFsText).toContain("Internal server error");
      expect(chatFsText).not.toContain(homeDir);
    } finally {
      await gw.close();
    }
  });
});
