import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import { type AccountRecord, HEADRACE_VERSION, appendTelemetryHistoryPoint } from "@headrace/core";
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
        windows: [
          { kind: "weekly", poolId: "3p", remainingFraction: 0.9, resetsAt: resetIso },
          { kind: "weekly", poolId: "gemini", remainingFraction: 0.55, resetsAt: resetIso },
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
        windows: [{ kind: "weekly", remainingFraction: 0.85, resetsAt: resetIso }],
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
      collectLocalTelemetryFn: async () => ({
        capturedAt: new Date(nowMs).toISOString(),
        usageWindowHours: 24,
        providers: [],
        usageByModel: [],
        usageByRepo: [],
        activeSessions: [],
        totalLocalTokens: 0,
        totalEstimatedCostUsd: 0,
        warnings: [],
      }),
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
        swapUsedMiB: 256,
        swapUsedFraction: 0.0625,
        diskPath: _diskPath,
        freeDiskGiB: 120,
      }),
    });

    const authHeaders = { authorization: `Bearer ${authToken}` };

    try {
      // 1. Seed telemetry history point & Hive workspace memory/lease (including regulated/quarantined items that MUST be excluded)
      const histStore = new (await import("@headrace/core")).HeadraceStore(home);
      appendTelemetryHistoryPoint(
        histStore,
        {
          schemaVersion: 1,
          capturedAt: new Date(nowMs - 24 * 3_600_000).toISOString(),
          source: "autosync",
          windowHours: 24,
          totals: {
            localTokens: 200_000,
            localEstimatedCostUsd: 18.5,
            rescuedSpilloverUsd: 4.2,
            avoidedPaygUsd: 14.3,
            activeSessions: 2,
            stalledSessions: 0,
          },
          accounts: [
            {
              accountId: "antigravity-host",
              provider: "antigravity",
              billingKind: "subscription",
              planName: "antigravity-ultra",
              planGroup: "antigravity-primary",
              poolId: "3p",
              remainingFraction: 0.92,
              turns: 40,
              totalTokens: 120_000,
              estimatedCostUsd: 12.0,
              health: "healthy",
            },
            {
              accountId: "codex-host",
              provider: "openai",
              billingKind: "subscription",
              planName: "chatgpt-pro",
              remainingFraction: 0.88,
              turns: 25,
              totalTokens: 80_000,
              estimatedCostUsd: 6.5,
              health: "healthy",
            },
          ],
        },
        nowMs,
      );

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
      for (const pathWithHostile of [
        `/api/forecast?${synSecret}=1`,
        "/api/forecast?",
        `/api/workspaces?${synSecret}=1`,
        "/api/workspaces/demo-repo?bad=1",
        "/api/workspaces/demo-repo/handoff?format=markdown",
      ]) {
        const unauth = await fetch(`${gw.url}${pathWithHostile}`);
        expect(unauth.status, `unauth ${pathWithHostile}`).toBe(401);
        const badBearer = await fetch(`${gw.url}${pathWithHostile}`, {
          headers: { authorization: "Bearer wrong-token" },
        });
        expect(badBearer.status, `badBearer ${pathWithHostile}`).toBe(401);
      }

      // 3. /api/forecast live E2E + strict query validation
      const forecastRes = await fetch(`${gw.url}/api/forecast?days=30`, { headers: authHeaders });
      expect(forecastRes.status).toBe(200);
      expect(forecastRes.headers.get("cache-control")).toBe("no-store");
      expect(forecastRes.headers.get("x-content-type-options")).toBe("nosniff");
      const forecastJson = (await forecastRes.json()) as {
        schemaVersion: number;
        days: number;
        billingUnits: Array<{ billingUnitKey: string }>;
        recommendations: Array<{ commandHint: string }>;
      };
      expect(forecastJson.schemaVersion).toBe(1);
      expect(forecastJson.days).toBe(30);
      expect(forecastJson.billingUnits.length).toBeGreaterThanOrEqual(2);
      expect(forecastJson.recommendations.length).toBeGreaterThanOrEqual(1);

      const forecastBareQ = await fetch(`${gw.url}/api/forecast?`, { headers: authHeaders });
      expect(forecastBareQ.status).toBe(400);
      const forecastHostileQ = await fetch(`${gw.url}/api/forecast?${synSecret}=1`, {
        headers: authHeaders,
      });
      expect(forecastHostileQ.status).toBe(400);
      expect(await forecastHostileQ.text()).not.toContain(synSecret);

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
      expect(HEADRACE_VERSION).toBe("1.9.0");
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
