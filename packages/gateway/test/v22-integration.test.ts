import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  CANONICAL_TASK_CLASSES,
  HEADRACE_VERSION,
  PLAYBOOK_IDS,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { HEADRACE_MCP_TOOLS, renderDashboardHtml, startGateway } from "../src/index.js";

const tempDirs: string[] = [];

function sendRawHttpRequest(
  port: number,
  method: string,
  rawPath: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: rawPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v22-int-"));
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
            remainingFraction: 0.85,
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
            remainingFraction: 0.08,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: new Date(nowMs + 100 * 3_600_000).toISOString(),
          },
        ],
      },
    },
  ];
}

function makeNoopAdapters(): AdapterRegistry {
  const makeFake = (name: string): ProviderAdapter => ({
    name,
    supports: (account) => account.adapterKind === name,
    supportsClientTools: () => true,
    async complete(_account, req) {
      return {
        ok: true as const,
        response: {
          id: `resp-${name}`,
          model: req.model,
          content: JSON.stringify({
            severity: "high",
            category: "incident_triage",
            immediateAction: "Fail over to healthy backup account and inspect error logs.",
          }),
          finishReason: "stop" as const,
          usage: { promptTokens: 40, completionTokens: 28, totalTokens: 68 },
        },
      };
    },
  });
  return new AdapterRegistry([
    makeFake("agy_cli"),
    makeFake("codex_cli"),
    makeFake("claude_cli"),
    makeFake("gemini_cli"),
    makeFake("mock"),
  ]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Headrace v2.2.0 end-to-end gateway integration & invariants", () => {
  it("wires playbooks + benchmarks HTTP routes, enforces pre-parse admin auth, and preserves all Cockpit v2.2.0 hard invariants", async () => {
    const nowMs = Date.parse("2026-12-31T18:00:00.000Z");
    const home = makeTempHome();
    const authToken = ["hrgw", "v22", "auth", "tok"].join("_");
    const adminToken = ["hrgw", "v22", "adm", "tok"].join("_");
    const synSecret = ["sk", "v22", "fake", "9999"].join("-");

    const gw = await startGateway({
      port: 0,
      host: "127.0.0.1",
      headraceHome: home,
      setupHomeDir: home,
      accounts: makePool(nowMs),
      adapters: makeNoopAdapters(),
      authToken,
      adminToken,
      persistAuthState: false,
      persistPoolState: false,
      nowMs: () => nowMs,
      collectLocalTelemetryFn: async () => ({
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
      probeHostHeadroomFn: () => ({
        capturedAt: new Date(nowMs).toISOString(),
        platform: "darwin",
        cpuCount: 16,
        loadAvg1m: 1.5,
        loadPerCpu: 0.09,
        totalMemMb: 65536,
        freeMemMb: 32000,
        memoryFreePercent: 48.8,
        swapTotalMb: 4096,
        swapUsedMb: 0,
        swapUsedPercent: 0,
        freeDiskGb: 200,
      }),
    });

    const authHeaders = { Authorization: `Bearer ${authToken}` };
    const adminHeaders = {
      Authorization: `Bearer ${authToken}`,
      "X-Headrace-Admin-Token": adminToken,
      "Content-Type": "application/json",
    };

    try {
      // 1. Operational Playbooks HTTP routes
      const pbOverviewRes = await fetch(`${gw.url}/api/playbooks`, { headers: authHeaders });
      expect(pbOverviewRes.status).toBe(200);
      expect(pbOverviewRes.headers.get("cache-control")).toBe("no-store");
      expect(pbOverviewRes.headers.get("x-content-type-options")).toBe("nosniff");
      const pbOverview = (await pbOverviewRes.json()) as {
        schemaVersion: number;
        playbooks: Array<{ id: string }>;
      };
      expect(pbOverview.schemaVersion).toBe(1);
      expect(pbOverview.playbooks.map((p) => p.id)).toEqual([...PLAYBOOK_IDS]);

      const pbPreviewRes = await fetch(`${gw.url}/api/playbooks/close_failover_spof/preview`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(pbPreviewRes.status).toBe(200);

      // Apply requires pre-parse admin auth (403 without admin header)
      const pbApply403 = await fetch(`${gw.url}/api/playbooks/close_failover_spof/apply`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(pbApply403.status).toBe(403);

      // Manual playbook returns 409 Conflict with admin token
      const pbManual409 = await fetch(`${gw.url}/api/playbooks/remediate_auth_expiry/apply`, {
        method: "POST",
        headers: adminHeaders,
        body: "{}",
      });
      expect(pbManual409.status).toBe(409);

      // Safe-config playbook applies monotonically once, then returns 409 on idempotent re-apply
      const pbApply200 = await fetch(`${gw.url}/api/playbooks/close_failover_spof/apply`, {
        method: "POST",
        headers: adminHeaders,
        body: "{}",
      });
      expect(pbApply200.status).toBe(200);
      expect(fs.existsSync(path.join(home, "notifications.json"))).toBe(true);
      const pbApplyRepeat409 = await fetch(`${gw.url}/api/playbooks/close_failover_spof/apply`, {
        method: "POST",
        headers: adminHeaders,
        body: "{}",
      });
      expect(pbApplyRepeat409.status).toBe(409);

      // Static scrubbed 404 on unknown playbook ID
      const pb404 = await fetch(`${gw.url}/api/playbooks/${synSecret}/preview`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(pb404.status).toBe(404);
      expect(await pb404.text()).not.toContain(synSecret);

      // Internal path-traversal apply variants enforce pre-parse 403 without admin & 400 with admin
      const pbTrav403 = await sendRawHttpRequest(
        gw.port,
        "POST",
        "/api/playbooks/mitigate_burn_fast/%2e%2e/apply",
        { ...authHeaders, "Content-Type": "application/json" },
        "{}",
      );
      expect(pbTrav403.status).toBe(403);
      const pbTrav400 = await sendRawHttpRequest(
        gw.port,
        "POST",
        "/api/playbooks/mitigate_burn_fast/%2e%2e/apply",
        adminHeaders,
        "{}",
      );
      expect(pbTrav400.status).toBe(400);

      // 2. Multi-Model Prompt Benchmark Suite HTTP routes
      const benchListRes = await fetch(`${gw.url}/api/benchmarks`, { headers: authHeaders });
      expect(benchListRes.status).toBe(200);
      expect(benchListRes.headers.get("cache-control")).toBe("no-store");
      const benchList = (await benchListRes.json()) as {
        schemaVersion: number;
        suites: Array<{ id: string }>;
      };
      expect(benchList.schemaVersion).toBe(1);
      expect(benchList.suites.map((s) => s.id)).toEqual([
        "coding_correctness",
        "architecture_synthesis",
        "fast_triage_latency",
      ]);

      const benchPlanRes = await fetch(`${gw.url}/api/benchmarks/plan`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ suiteId: "fast_triage_latency", maxTokens: 192 }),
      });
      expect(benchPlanRes.status).toBe(200);
      const benchPlan = (await benchPlanRes.json()) as {
        suite: { defaultMaxTokens: number; cases: Array<{ maxTokens: number }> };
      };
      expect(benchPlan.suite.defaultMaxTokens).toBe(192);
      expect(benchPlan.suite.cases.every((c) => c.maxTokens === 192)).toBe(true);

      // Benchmark path-traversal variants enforce pre-parse 403 without admin & 400 with admin
      const benchTrav403 = await sendRawHttpRequest(
        gw.port,
        "POST",
        "/api/benchmarks/%2e%2e/run",
        { ...authHeaders, "Content-Type": "application/json" },
        JSON.stringify({ suiteId: "fast_triage_latency", dryRun: true }),
      );
      expect(benchTrav403.status).toBe(403);
      const benchTrav400 = await sendRawHttpRequest(
        gw.port,
        "POST",
        "/api/benchmarks/foo/%2e%2e/run",
        adminHeaders,
        JSON.stringify({ suiteId: "fast_triage_latency", dryRun: true }),
      );
      expect(benchTrav400.status).toBe(400);

      // Live/dry run requires pre-parse admin auth (403 without admin token)
      const benchRun403 = await fetch(`${gw.url}/api/benchmarks/run`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ suiteId: "fast_triage_latency", dryRun: true }),
      });
      expect(benchRun403.status).toBe(403);

      // dryRun with admin token succeeds with zero calibration persistence
      const benchDryRes = await fetch(`${gw.url}/api/benchmarks/run`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          suiteId: "fast_triage_latency",
          dryRun: true,
          recordCalibration: true,
        }),
      });
      expect(benchDryRes.status).toBe(200);
      const benchDry = (await benchDryRes.json()) as {
        calibrationRecorded: boolean;
        observationsRecorded: number;
      };
      expect(benchDry.calibrationRecorded).toBe(false);
      expect(benchDry.observationsRecorded).toBe(0);
      expect(fs.existsSync(path.join(home, "eval-overrides.json"))).toBe(false);

      // Live run against fake adapters with recordCalibration=true persists eval-overrides.json
      const benchLiveRes = await fetch(`${gw.url}/api/benchmarks/run`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          suiteId: "fast_triage_latency",
          dryRun: false,
          recordCalibration: true,
          targets: ["antigravity-host:gemini-4-neon-high"],
        }),
      });
      expect(benchLiveRes.status).toBe(200);
      const benchLive = (await benchLiveRes.json()) as {
        calibrationRecorded: boolean;
        observationsRecorded: number;
        totalExecutions: number;
        overallPassRate: number;
        caseResults: Array<{ status: string; passed: boolean }>;
      };
      expect(benchLive.totalExecutions).toBe(3);
      expect(benchLive.overallPassRate).toBe(1);
      expect(benchLive.caseResults.every((c) => c.status === "completed" && c.passed)).toBe(true);
      expect(benchLive.calibrationRecorded).toBe(true);
      expect(benchLive.observationsRecorded).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(home, "eval-overrides.json"))).toBe(true);

      // 3. Hard Invariants: 26-Tool MCP, 11 TaskClasses, version 2.2.0, 8-section Cockpit order, zero forbidden DOM APIs
      expect(HEADRACE_VERSION).toBe("2.2.0");
      expect(HEADRACE_MCP_TOOLS).toHaveLength(26);
      expect(CANONICAL_TASK_CLASSES).toHaveLength(11);

      const html = renderDashboardHtml();
      expect(html).toContain(`v${HEADRACE_VERSION}`);
      expect(html).toContain("26-Tool MCP");

      const orderedIds = [
        'id="guardrails-card"',
        'id="scheduler-mission-section"',
        'id="catalog-explorer-section"',
        'id="workspaces-explorer-section"',
        'id="batch-launcher-section"',
        'id="notifications-manager-section"',
        'id="drill-studio-section"',
        'id="report-studio-section"',
      ];
      let prevIdx = 0;
      for (const marker of orderedIds) {
        const idx = html.indexOf(marker);
        expect(idx, `Missing or out-of-order marker: ${marker}`).toBeGreaterThan(prevIdx);
        prevIdx = idx;
      }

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

      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).toBeTruthy();
      expect(() => new vm.Script(scriptMatch?.[1] ?? "")).not.toThrow();
    } finally {
      await gw.close();
    }
  });
});
