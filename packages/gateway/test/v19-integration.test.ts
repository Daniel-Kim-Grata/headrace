import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  type ForecastReport,
  HEADRACE_VERSION,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  type TelemetryHistoryPoint,
  appendTelemetryHistoryPoint,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { HEADRACE_MCP_TOOLS, renderDashboardHtml, startGateway } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v19-int-"));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function makePool(nowMs: number): AccountRecord[] {
  const resetIso = new Date(nowMs + 72 * 3_600_000).toISOString();
  return [
    {
      id: "antigravity-host",
      label: "Antigravity (Host)",
      provider: "antigravity",
      adapterKind: "agy_cli",
      billingKind: "subscription",
      planName: "antigravity-ultra",
      planGroup: "antigravity-primary",
      models: ["claude-opus-5-5-high", "gemini-4-neon-high"],
      maxConcurrency: 4,
      activeTasks: 0,
      allowedTrustTiers: ["public", "private"],
      zeroDataRetention: false,
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.9,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: resetIso,
          },
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.55,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: resetIso,
          },
        ],
      },
    },
    {
      id: "codex-host",
      label: "Codex (Host)",
      provider: "openai",
      adapterKind: "codex_cli",
      billingKind: "subscription",
      planName: "chatgpt-pro",
      models: ["gpt-6.3-astra"],
      maxConcurrency: 4,
      activeTasks: 0,
      allowedTrustTiers: ["public", "private"],
      zeroDataRetention: false,
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: resetIso,
          },
        ],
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
          id: "chatcmpl_v19_int",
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
  return new AdapterRegistry([makeFake("agy_cli"), makeFake("codex_cli")]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.9.0 Gateway End-to-End Integration", () => {
  it("wires /api/forecast, /api/workspaces*, enforces pre-parse 401 auth & strict query/header hygiene, preserves 26-Tool MCP and pure-DOM Cockpit invariants", async () => {
    const home = makeTempHome();
    const nowMs = Date.UTC(2026, 11, 30, 8, 0, 0);
    const authToken = ["hr", "v19_int_auth_111111"].join("_");
    const adminToken = ["hr", "v19_int_admin_222222"].join("_");

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      setupHomeDir: "/Users/synthv19",
      accounts: makePool(nowMs),
      adapters: createFakeAdapterRegistry(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      schedulerTickMs: 0,
      radarScanRoots: [],
      antigravityBrainRoots: [],
      collectLocalTelemetryFn: async (): Promise<LocalTelemetrySnapshot> => ({
        capturedAt: new Date(nowMs).toISOString(),
        providers: [],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [],
        usageByRepo: [],
        totalEstimatedCostUsd: 0,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      }),
      nowMs: () => nowMs,
      probeHostHeadroomFn: (_diskPath, atMs = nowMs) => ({
        capturedAt: new Date(atMs).toISOString(),
        platform: process.platform,
        cpuCount: 16,
        loadAvg1m: 1.0,
        totalMemMb: 32768,
        freeMemMb: 16384,
        memoryFreePercent: 50,
        swapTotalMb: 4096,
        swapUsedMb: 256,
        swapUsedPercent: 6.25,
        diskPath: _diskPath,
        freeDiskGb: 120,
      }),
    });

    const authHeaders = { authorization: `Bearer ${authToken}` };

    try {
      // 1. Seed genuine telemetry history point & Hive workspace memory/lease (including regulated/quarantined items that MUST be excluded)
      const histStore = new HeadraceStore(home);
      histStore.initDirs();
      const resetIso = new Date(nowMs + 72 * 3_600_000).toISOString();
      const historyPoint: TelemetryHistoryPoint = {
        schemaVersion: 1,
        timestamp: new Date(nowMs - 24 * 3_600_000).toISOString(),
        source: "auto_sync",
        pools: [
          {
            key: "antigravity-host:3p",
            accountId: "antigravity-host",
            label: "Antigravity (Host) (3p)",
            provider: "antigravity",
            planName: "antigravity-ultra",
            planGroup: "antigravity-primary",
            poolId: "3p",
            billingKind: "subscription",
            remainingPercent: 92,
            weeklyRemainingPercent: 92,
            resetsAt: resetIso,
            burnUsd24h: 12.0,
            turns24h: 40,
            tokens24h: 120_000,
          },
          {
            key: "codex-host",
            accountId: "codex-host",
            label: "Codex (Host)",
            provider: "openai",
            planName: "chatgpt-pro",
            billingKind: "subscription",
            remainingPercent: 88,
            weeklyRemainingPercent: 88,
            resetsAt: resetIso,
            burnUsd24h: 6.5,
            turns24h: 25,
            tokens24h: 80_000,
          },
        ],
        totalBurnUsd24h: 18.5,
        totalTurns24h: 65,
        totalTokens24h: 200_000,
        ledgerAvoidedPaygUsd: 14.3,
        ledgerRescuedSpilloverUsd: 4.2,
        activeSessions: 2,
        stalledSessions: 0,
      };
      const appendRes = await appendTelemetryHistoryPoint(histStore, historyPoint);
      expect(appendRes.appended).toBe(true);
      expect(appendRes.totalPoints).toBe(1);

      await gw.hiveStore.post(
        {
          workspaceId: "demo-repo-1a2b3c4d",
          kind: "decision",
          title: "Use strict pure DOM in Cockpit",
          summary: "Keep zero forbidden DOM APIs across all dashboard modules.",
          relatedFiles: ["packages/gateway/src/dashboard.ts"],
          trustTier: "private",
          verificationStatus: "verified",
          provenance: { origin: "human" },
        },
        nowMs - 10 * 60_000,
      );
      await gw.hiveStore.post(
        {
          workspaceId: "demo-repo-1a2b3c4d",
          kind: "decision",
          title: "REGULATED_SECRET_DO_NOT_LEAK",
          summary: "Top secret regulated clinical payload",
          relatedFiles: ["secret.ts"],
          trustTier: "regulated",
          requireZeroDataRetention: true,
          provenance: { origin: "human" },
        },
        nowMs - 5 * 60_000,
      );
      await gw.hiveStore.post(
        {
          workspaceId: "demo-repo-1a2b3c4d",
          kind: "fact",
          title: "QUARANTINED_SANDBOX_DO_NOT_LEAK",
          summary: "Untrusted sandbox output",
          relatedFiles: ["untrusted.ts"],
          trustTier: "private",
          provenance: { origin: "sandbox", agentId: "rogue-box" },
        },
        nowMs - 5 * 60_000,
      );

      // 2. Pre-parse 401 auth gate across all new v1.9.0 routes (even with hostile query/path params)
      const synSecret = ["sk", "ant", "v19UnauthTest9999"].join("-");
      const synPathSecret = ["sk", "ant", "test"].join("-");
      for (const pathWithHostile of [
        `/api/forecast?${synSecret}=1`,
        "/api/forecast?",
        `/api/forecast/${synPathSecret}/synthv19`,
        `/api/workspaces?${synSecret}=1`,
        "/api/workspaces/demo-repo?bad=1",
        "/api/workspaces/demo-repo/handoff?format=markdown",
        "/api/schedules",
        "/api/auth/health",
        "/api/autopilot",
      ]) {
        const unauth = await fetch(`${gw.url}${pathWithHostile}`);
        expect(unauth.status, `unauth ${pathWithHostile}`).toBe(401);
        const badBearer = await fetch(`${gw.url}${pathWithHostile}`, {
          headers: { authorization: "Bearer wrong-token" },
        });
        expect(badBearer.status, `badBearer ${pathWithHostile}`).toBe(401);
      }

      // 3. /api/forecast live E2E + real persisted history burn + strict query/subpath hygiene
      const forecastRes = await fetch(`${gw.url}/api/forecast?days=30`, { headers: authHeaders });
      expect(forecastRes.status).toBe(200);
      expect(forecastRes.headers.get("cache-control")).toBe("no-store");
      expect(forecastRes.headers.get("x-content-type-options")).toBe("nosniff");
      const forecastJson = (await forecastRes.json()) as ForecastReport;
      expect(forecastJson.schemaVersion).toBe(1);
      expect(forecastJson.days).toBe(30);
      expect(forecastJson.dataSources.hasHistory).toBe(true);
      expect(forecastJson.historySampleCount).toBe(1);
      expect(forecastJson.totals.observedApiValue30dUsd).toBe(18.5);
      expect(forecastJson.totals.projectedMonthlyApiValueUsd).toBe(555);
      expect(forecastJson.totals.projectedHorizonApiValueUsd).toBe(555);
      expect(forecastJson.billingUnits.length).toBeGreaterThanOrEqual(2);
      expect(
        forecastJson.billingUnits.every(
          (u) => u.observedApiValue30dUsd > 0 && u.projectedMonthlyApiValueUsd > 0,
        ),
      ).toBe(true);
      expect(forecastJson.recommendations.length).toBeGreaterThanOrEqual(1);

      const forecastBareQ = await fetch(`${gw.url}/api/forecast?`, { headers: authHeaders });
      expect(forecastBareQ.status).toBe(400);
      const forecastHostileQ = await fetch(`${gw.url}/api/forecast?${synSecret}=1`, {
        headers: authHeaders,
      });
      expect(forecastHostileQ.status).toBe(400);
      expect(await forecastHostileQ.text()).not.toContain(synSecret);

      const forecastApiTokenQ = await fetch(`${gw.url}/api/forecast?api_token=1`, {
        headers: authHeaders,
      });
      expect(forecastApiTokenQ.status).toBe(400);
      expect(forecastApiTokenQ.headers.get("cache-control")).toBe("no-store");
      expect(forecastApiTokenQ.headers.get("x-content-type-options")).toBe("nosniff");
      const apiTokenErrText = await forecastApiTokenQ.text();
      expect(apiTokenErrText).toContain("supplied");
      expect(apiTokenErrText).not.toContain("api_token");

      const forecastSubpathRes = await fetch(`${gw.url}/api/forecast/${synPathSecret}/synthv19`, {
        headers: authHeaders,
      });
      expect(forecastSubpathRes.status).toBe(404);
      expect(forecastSubpathRes.headers.get("cache-control")).toBe("no-store");
      expect(forecastSubpathRes.headers.get("x-content-type-options")).toBe("nosniff");
      const subpathText = await forecastSubpathRes.text();
      expect(JSON.parse(subpathText)).toEqual({ error: "Forecast endpoint not found." });
      expect(subpathText).not.toContain(synPathSecret);
      expect(subpathText).not.toContain("synthv19");

      // 3b. Pillar 2 live gateway endpoints: /api/schedules, /api/auth/health, /api/autopilot
      const schedulesRes = await fetch(`${gw.url}/api/schedules`, { headers: authHeaders });
      expect(schedulesRes.status).toBe(200);
      expect(schedulesRes.headers.get("cache-control")).toBe("no-store");
      expect(schedulesRes.headers.get("x-content-type-options")).toBe("nosniff");
      const schedulesJson = (await schedulesRes.json()) as {
        schedules: unknown[];
        totalCount: number;
        enabledCount: number;
        tickMs: number;
      };
      expect(Array.isArray(schedulesJson.schedules)).toBe(true);
      expect(typeof schedulesJson.totalCount).toBe("number");
      expect(typeof schedulesJson.enabledCount).toBe("number");
      expect(schedulesJson.tickMs).toBe(0);

      const authHealthRes = await fetch(`${gw.url}/api/auth/health`, { headers: authHeaders });
      expect(authHealthRes.status).toBe(200);
      expect(authHealthRes.headers.get("cache-control")).toBe("no-store");
      expect(authHealthRes.headers.get("x-content-type-options")).toBe("nosniff");
      const authHealthText = await authHealthRes.text();
      expect(authHealthText).not.toContain("synthv19");
      const authHealthJson = JSON.parse(authHealthText) as {
        accounts?: unknown[];
        diagnostics?: unknown[];
      };
      expect(Array.isArray(authHealthJson.diagnostics)).toBe(true);
      expect((authHealthJson.diagnostics ?? []).length).toBeGreaterThanOrEqual(2);

      const autopilotRes = await fetch(`${gw.url}/api/autopilot`, { headers: authHeaders });
      expect(autopilotRes.status).toBe(200);
      expect(autopilotRes.headers.get("cache-control")).toBe("no-store");
      expect(autopilotRes.headers.get("x-content-type-options")).toBe("nosniff");
      const autopilotJson = (await autopilotRes.json()) as {
        config?: Record<string, unknown>;
        state?: Record<string, unknown>;
        recommendations?: unknown[];
      };
      expect(autopilotJson.config).toBeDefined();
      expect(autopilotJson.state).toBeDefined();
      expect(Array.isArray(autopilotJson.recommendations)).toBe(true);

      // 4. /api/workspaces*, /api/workspaces/:repo, /api/workspaces/:repo/handoff (JSON + Markdown) + privacy boundary
      const wsListRes = await fetch(`${gw.url}/api/workspaces?hours=24&limit=20`, {
        headers: authHeaders,
      });
      expect(wsListRes.status).toBe(200);
      expect(wsListRes.headers.get("cache-control")).toBe("no-store");
      expect(wsListRes.headers.get("x-content-type-options")).toBe("nosniff");
      const wsListJson = (await wsListRes.json()) as {
        schemaVersion: number;
        workspaces: Array<{ repo: string; hive: { memoryCount: number; blackboardCount: number } }>;
      };
      expect(wsListJson.schemaVersion).toBe(1);
      const demoWs = wsListJson.workspaces.find((w) => w.repo === "demo-repo");
      expect(demoWs).toBeDefined();
      expect(demoWs?.hive.blackboardCount).toBe(1);
      expect(demoWs?.hive.memoryCount).toBe(0);

      const wsShowRes = await fetch(`${gw.url}/api/workspaces/demo-repo?hours=24`, {
        headers: authHeaders,
      });
      expect(wsShowRes.status).toBe(200);

      const wsHandoffJsonRes = await fetch(
        `${gw.url}/api/workspaces/demo-repo/handoff?format=json&hours=24`,
        { headers: authHeaders },
      );
      expect(wsHandoffJsonRes.status).toBe(200);
      const wsHandoffText = await wsHandoffJsonRes.text();
      expect(wsHandoffText).toContain("Use strict pure DOM in Cockpit");
      expect(wsHandoffText).not.toContain("REGULATED_SECRET_DO_NOT_LEAK");
      expect(wsHandoffText).not.toContain("QUARANTINED_SANDBOX_DO_NOT_LEAK");
      expect(wsHandoffText).not.toContain("synthv19");

      const wsHandoffMdRes = await fetch(
        `${gw.url}/api/workspaces/demo-repo/handoff?format=markdown&hours=24`,
        { headers: authHeaders },
      );
      expect(wsHandoffMdRes.status).toBe(200);
      expect(wsHandoffMdRes.headers.get("content-type")).toContain("text/markdown");
      const mdBody = await wsHandoffMdRes.text();
      expect(mdBody).toContain("demo-repo");
      expect(mdBody).not.toContain("REGULATED_SECRET_DO_NOT_LEAK");
      expect(mdBody).not.toContain("QUARANTINED_SANDBOX_DO_NOT_LEAK");

      const wsBadUserRes = await fetch(`${gw.url}/api/workspaces/synthv19`, {
        headers: authHeaders,
      });
      expect(wsBadUserRes.status).toBe(400);
      expect(await wsBadUserRes.text()).not.toContain("synthv19");

      // 5. Hard invariants: 26-Tool MCP + version + pure-DOM Cockpit ordering & syntax
      expect(HEADRACE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
      expect(HEADRACE_MCP_TOOLS).toHaveLength(26);

      const html = renderDashboardHtml();
      expect(html).toContain(`v${HEADRACE_VERSION}`);
      expect(html).toContain("26-Tool MCP");
      expect(html).toContain('id="usage-forecast-section"');
      expect(html).toContain('id="scheduler-mission-section"');

      // DOM order inside #usage-card and after #guardrails-card
      const idxSessions = html.indexOf('id="sessions-filter-bar"');
      const idxActive = html.indexOf('id="active-sessions-list"');
      const idxRepos = html.indexOf('id="usage-repos-section"');
      const idxEff = html.indexOf('id="usage-efficiency-section"');
      const idxForecast = html.indexOf('id="usage-forecast-section"');
      const idxSwarm = html.indexOf('id="swarm-card"');
      const idxGuardrails = html.indexOf('id="guardrails-card"');
      const idxScheduler = html.indexOf('id="scheduler-mission-section"');
      expect(idxSessions).toBeGreaterThan(0);
      expect(idxActive).toBeGreaterThan(idxSessions);
      expect(idxRepos).toBeGreaterThan(idxActive);
      expect(idxEff).toBeGreaterThan(idxRepos);
      expect(idxForecast).toBeGreaterThan(idxEff);
      expect(idxSwarm).toBeGreaterThan(idxForecast);
      expect(idxScheduler).toBeGreaterThan(idxGuardrails);

      // Zero forbidden DOM/JS APIs in rendered HTML/script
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
        expect(html, `forbidden API ${forbidden}`).not.toContain(forbidden);
      }

      // Inline script compiles cleanly in node:vm
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch?.[1]).toBeTruthy();
      expect(() => new vm.Script(scriptMatch?.[1] ?? "")).not.toThrow();
    } finally {
      await gw.close();
    }
  });
});
