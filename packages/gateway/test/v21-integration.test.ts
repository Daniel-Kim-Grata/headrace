import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import { type AccountRecord, HEADRACE_VERSION } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { HEADRACE_MCP_TOOLS, renderDashboardHtml, startGateway } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v21-int-"));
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
      maxConcurrency: 2,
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
            remainingFraction: 0.65,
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
      models: ["gpt-6.3-astra", "gpt-6.1-sol"],
      maxConcurrency: 2,
      activeTasks: 0,
      allowedTrustTiers: ["public", "private", "regulated"],
      zeroDataRetention: true,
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
        model: req.model,
        content: `ok:${account.id}`,
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        latencyMs: 5,
      };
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

describe("Headrace v2.1.0 end-to-end gateway integration & invariants", () => {
  it("wires drill + executive report HTTP routes with zero live mutation, read-only guards, and pure-DOM Cockpit v2.1.0 sections", async () => {
    const home = makeTempHome();
    const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
    const authToken = ["hr", "test", "v21", "auth", "123456"].join("_");
    const adminToken = ["hr", "test", "v21", "admin", "789012"].join("_");
    const synSecret = ["hr", "int", "secret", "abcdef987654"].join("_");
    const pool = makePool(nowMs);
    const poolBeforeJson = JSON.stringify(pool);

    let telemetryRefreshFlags: Array<boolean | undefined> = [];

    const gw = await startGateway({
      port: 0,
      host: "127.0.0.1",
      homeDir: home,
      setupHomeDir: home,
      authToken,
      poolAdminToken: adminToken,
      poolAdminMode: "admin_token",
      accounts: pool,
      adapters: createFakeAdapterRegistry(),
      nowMs: () => nowMs,
      collectLocalTelemetryFn: async (_opts) => {
        telemetryRefreshFlags.push(false);
        return {
          capturedAt: new Date(nowMs).toISOString(),
          subscriptions: [],
          usage: [],
          usageByRepo: [
            {
              repo: "headrace",
              inputTokens: 12000,
              outputTokens: 4000,
              cacheReadTokens: 8000,
              cacheCreationTokens: 1000,
              totalTokens: 25000,
              turns: 14,
              estimatedUsd: 0.42,
              tools: ["codex"],
            },
          ],
          sessions: [],
          totals: {
            inputTokens: 12000,
            outputTokens: 4000,
            cacheReadTokens: 8000,
            cacheCreationTokens: 1000,
            totalTokens: 25000,
            turns: 14,
            estimatedUsd: 0.42,
          },
          warnings: [],
        };
      },
      probeHostHeadroomFn: () => ({
        capturedAt: new Date(nowMs).toISOString(),
        platform: "darwin",
        cpuCount: 16,
        loadAvg1m: 2.1,
        loadPerCpu: 0.13,
        totalMemMb: 65536,
        freeMemMb: 28000,
        memoryFreePercent: 42.7,
        swapTotalMb: 4096,
        swapUsedMb: 512,
        swapUsedPercent: 12.5,
        freeDiskGb: 180,
      }),
    });

    try {
      const authHeaders = { Authorization: `Bearer ${authToken}` };

      // 1. Standard auth required on /api/drill/* and /api/report (unauth -> 401)
      const unauthDrill = await fetch(`${gw.url}/api/drill/scenarios`);
      expect(unauthDrill.status).toBe(401);
      const unauthReport = await fetch(`${gw.url}/api/report`);
      expect(unauthReport.status).toBe(401);

      // 2. Pillar 2: GET /api/drill/scenarios & POST /api/drill (standard auth, zero live pool mutation)
      const scenariosRes = await fetch(`${gw.url}/api/drill/scenarios`, { headers: authHeaders });
      expect(scenariosRes.status).toBe(200);
      expect(scenariosRes.headers.get("cache-control")).toBe("no-store");
      expect(scenariosRes.headers.get("x-content-type-options")).toBe("nosniff");
      const scenariosBody = (await scenariosRes.json()) as {
        scenarios: Array<{ id: string }>;
      };
      expect(scenariosBody.scenarios.map((s) => s.id)).toEqual(
        expect.arrayContaining([
          "provider_outage",
          "account_exhausted",
          "auth_expired",
          "rate_limit_storm",
          "host_memory_pressure",
          "zdr_strict_fallback",
          "all",
        ]),
      );

      const drillRes = await fetch(`${gw.url}/api/drill`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ scenario: "all" }),
      });
      expect(drillRes.status).toBe(200);
      const drillBody = (await drillRes.json()) as {
        schemaVersion: number;
        overallScore: number;
        grade: string;
        scenarios: Array<{ id: string }>;
      };
      expect(drillBody.schemaVersion).toBe(1);
      expect(drillBody.overallScore).toBeGreaterThanOrEqual(0);
      expect(drillBody.overallScore).toBeLessThanOrEqual(100);
      expect(["A", "B", "C", "D", "F"]).toContain(drillBody.grade);
      expect(drillBody.scenarios).toHaveLength(6);

      // Live pool MUST be strictly untouched after running full chaos drill suite
      expect(JSON.stringify(pool)).toBe(poolBeforeJson);

      // Oversized POST /api/drill (>16 KiB) rejected before parsing
      const hugeRes = await fetch(`${gw.url}/api/drill`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ scenario: "all", pad: "x".repeat(20_000) }),
      });
      expect([400, 413]).toContain(hugeRes.status);

      // Unknown /api/drill/* subpath static 404 (never reflects path secret)
      const drill404 = await fetch(`${gw.url}/api/drill/${synSecret}/bad`, {
        headers: authHeaders,
      });
      expect(drill404.status).toBe(404);
      const drill404Text = await drill404.text();
      expect(drill404Text).not.toContain(synSecret);

      // 3. Pillar 3: GET /api/report JSON & Markdown with live drill summary + zero PII
      telemetryRefreshFlags = [];
      const reportJsonRes = await fetch(`${gw.url}/api/report?days=30&format=json`, {
        headers: authHeaders,
      });
      expect(reportJsonRes.status).toBe(200);
      expect(reportJsonRes.headers.get("cache-control")).toBe("no-store");
      expect(reportJsonRes.headers.get("x-content-type-options")).toBe("nosniff");
      const reportBody = (await reportJsonRes.json()) as {
        schemaVersion: number;
        headraceVersion: string;
        days: number;
        resilience: { available: boolean; resilienceScore: number | null; grade: string | null };
      };
      expect(reportBody.schemaVersion).toBe(1);
      expect(reportBody.headraceVersion).toBe(HEADRACE_VERSION);
      expect(reportBody.days).toBe(30);
      expect(reportBody.resilience.available).toBe(true);
      expect(reportBody.resilience.resilienceScore).toBe(drillBody.overallScore);
      expect(reportBody.resilience.grade).toBe(drillBody.grade);

      const reportMdRes = await fetch(`${gw.url}/api/report?days=14&format=markdown`, {
        headers: authHeaders,
      });
      expect(reportMdRes.status).toBe(200);
      expect(reportMdRes.headers.get("content-type")).toContain("text/markdown");
      const reportMd = await reportMdRes.text();
      expect(reportMd).toContain("Headrace Executive Report");
      expect(reportMd).not.toContain(home);
      expect(reportMd).not.toContain(authToken);
      expect(reportMd).not.toContain(adminToken);

      // Unknown /api/report/* subpath static 404
      const report404 = await fetch(`${gw.url}/api/report/${synSecret}/sub`, {
        headers: authHeaders,
      });
      expect(report404.status).toBe(404);
      const report404Text = await report404.text();
      expect(report404Text).not.toContain(synSecret);

      // 4. Hard invariants: 26-Tool MCP + semver + pure-DOM Cockpit ordering & syntax
      expect(HEADRACE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
      expect(HEADRACE_MCP_TOOLS).toHaveLength(26);

      const html = renderDashboardHtml();
      expect(html).toContain(`v${HEADRACE_VERSION}`);
      expect(html).toContain("26-Tool MCP");
      expect(html).toContain('id="batch-launcher-section"');
      expect(html).toContain('id="notifications-manager-section"');

      const idxGuardrails = html.indexOf('id="guardrails-card"');
      const idxScheduler = html.indexOf('id="scheduler-mission-section"');
      const idxCatalog = html.indexOf('id="catalog-explorer-section"');
      const idxWorkspaces = html.indexOf('id="workspaces-explorer-section"');
      const idxBatch = html.indexOf('id="batch-launcher-section"');
      const idxNotif = html.indexOf('id="notifications-manager-section"');
      expect(idxGuardrails).toBeGreaterThan(0);
      expect(idxScheduler).toBeGreaterThan(idxGuardrails);
      expect(idxCatalog).toBeGreaterThan(idxScheduler);
      expect(idxWorkspaces).toBeGreaterThan(idxCatalog);
      expect(idxBatch).toBeGreaterThan(idxWorkspaces);
      expect(idxNotif).toBeGreaterThan(idxBatch);

      // Zero forbidden DOM / JS APIs across entire rendered Cockpit HTML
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
        "querySelectorAll",
        "classList",
      ]) {
        expect(html).not.toContain(forbidden);
      }

      // Inline <script> compiles cleanly under strict node:vm
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).toBeTruthy();
      expect(() => new vm.Script(scriptMatch?.[1] ?? "")).not.toThrow();
    } finally {
      await gw.close();
    }
  });
});
