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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v20-int-"));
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
            remainingFraction: 0.92,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: resetIso,
          },
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.6,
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
      maxConcurrency: 2,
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
            remainingFraction: 0.88,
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
      const prompt = req.messages.find((m) => m.role === "user")?.content ?? "";
      return {
        ok: true,
        response: {
          id: `chatcmpl_v20_${account.id}`,
          model: req.model,
          content: `batch-ok:${account.id}:${req.model}:${String(prompt).slice(0, 20)}`,
          finishReason: "stop",
          usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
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

describe("v2.0.0 Gateway End-to-End Integration", () => {
  it("wires /api/batch/*, /api/notifications* (with SSRF/DNS block & webhook masking), dynamic headroom throttling, alert forwarding, enforces pre-parse 401/403, and preserves 26-Tool MCP + pure-DOM Cockpit invariants", async () => {
    const home = makeTempHome();
    let clockMs = Date.UTC(2026, 11, 30, 9, 0, 0);
    let constrainedHeadroom = false;
    const authToken = ["hr", "v20_int_auth_111111"].join("_");
    const adminToken = ["hr", "v20_int_admin_222222"].join("_");
    const webhookSecretSegment = ["T000", "B000", "SecretHook9999"].join("/");

    const osascriptCalls: Array<{ file: string; args: readonly string[] }> = [];
    const fetchCalls: string[] = [];

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      setupHomeDir: "/Users/synthv20",
      accounts: makePool(clockMs),
      adapters: createFakeAdapterRegistry(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      schedulerTickMs: 0,
      radarScanRoots: [],
      antigravityBrainRoots: [],
      collectLocalTelemetryFn: async () => ({
        capturedAt: new Date(clockMs).toISOString(),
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
      probeHostHeadroomFn: (diskPath, atMs = clockMs) =>
        constrainedHeadroom
          ? {
              capturedAt: new Date(atMs).toISOString(),
              platform: "darwin",
              cpuCount: 16,
              loadAvg1m: 1.0,
              totalMemMb: 32768,
              freeMemMb: 5898,
              memoryFreePercent: 18,
              swapTotalMb: 4096,
              swapUsedMb: 2253,
              swapUsedPercent: 55,
              freeDiskGb: 120,
              diskPath,
            }
          : {
              capturedAt: new Date(atMs).toISOString(),
              platform: "darwin",
              cpuCount: 16,
              loadAvg1m: 1.0,
              totalMemMb: 32768,
              freeMemMb: 16384,
              memoryFreePercent: 50,
              swapTotalMb: 4096,
              swapUsedMb: 256,
              swapUsedPercent: 6.25,
              freeDiskGb: 120,
              diskPath,
            },
      alertPlatform: "darwin",
      alertExecFileImpl: ((file: string, args: readonly string[], _opts: unknown, cb?: unknown) => {
        osascriptCalls.push({ file, args: [...args] });
        const callback = typeof _opts === "function" ? _opts : cb;
        if (typeof callback === "function") {
          (callback as (err: Error | null, stdout: string, stderr: string) => void)(null, "", "");
        }
        return undefined as never;
      }) as never,
      alertFetchImpl: (async (url: string | URL) => {
        fetchCalls.push(String(url));
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
      notificationLookupImpl: async (hostname) => {
        if (hostname === "rebind.example.com") {
          return [{ address: "169.254.169.254", family: 4 }];
        }
        return [{ address: "93.184.216.34", family: 4 }];
      },
      nowMs: () => clockMs,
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
      // 1. Pre-parse 401 auth across all new v2.0.0 endpoints + pre-parse 403 on admin routes
      const synSecret = ["sk", "ant", "v20Unauth9999"].join("-");
      for (const reqSpec of [
        { method: "POST", path: `/api/batch/plan?${synSecret}=1` },
        { method: "POST", path: "/api/batch/run" },
        { method: "GET", path: `/api/notifications?${synSecret}=1` },
        { method: "PUT", path: "/api/notifications" },
        { method: "POST", path: "/api/notifications/test" },
      ]) {
        const unauth = await fetch(`${gw.url}${reqSpec.path}`, { method: reqSpec.method });
        expect(unauth.status, `unauth ${reqSpec.method} ${reqSpec.path}`).toBe(401);
      }

      for (const adminSpec of [
        { method: "POST", path: "/api/batch/run", body: "{not-json" },
        { method: "PUT", path: "/api/notifications", body: "{not-json" },
        { method: "POST", path: "/api/notifications/test", body: "{not-json" },
      ]) {
        const noAdmin = await fetch(`${gw.url}${adminSpec.path}`, {
          method: adminSpec.method,
          headers: authHeaders,
          body: adminSpec.body,
        });
        expect(noAdmin.status, `403 ${adminSpec.method} ${adminSpec.path}`).toBe(403);
      }

      // 2. POST /api/batch/plan (standard auth) + POST /api/batch/run (admin + NDJSON stream)
      const planRes = await fetch(`${gw.url}/api/batch/plan`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          maxConcurrency: 2,
          items: [
            { id: "task-1", prompt: "Summarize auth flow" },
            { id: "task-2", prompt: "Review router tests" },
          ],
        }),
      });
      expect(planRes.status).toBe(200);
      expect(planRes.headers.get("cache-control")).toBe("no-store");
      expect(planRes.headers.get("x-content-type-options")).toBe("nosniff");
      const planJson = (await planRes.json()) as {
        schemaVersion: number;
        totalItems: number;
        plannedCount: number;
      };
      expect(planJson.schemaVersion).toBe(1);
      expect(planJson.totalItems).toBe(2);
      expect(planJson.plannedCount).toBe(2);

      const runStreamRes = await fetch(`${gw.url}/api/batch/run`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          maxConcurrency: 2,
          stream: true,
          items: [
            { id: "run-1", prompt: "Hello batch 1" },
            { id: "run-2", prompt: "Hello batch 2" },
          ],
        }),
      });
      expect(runStreamRes.status).toBe(200);
      expect(runStreamRes.headers.get("content-type")).toContain("application/x-ndjson");
      expect(runStreamRes.headers.get("cache-control")).toBe("no-store");
      const ndjsonLines = (await runStreamRes.text())
        .trim()
        .split("\n")
        .map(
          (line) => JSON.parse(line) as { type: string; status?: string; completedCount?: number },
        );
      expect(ndjsonLines.some((l) => l.type === "start")).toBe(true);
      expect(ndjsonLines.filter((l) => l.type === "item" && l.status === "completed")).toHaveLength(
        2,
      );
      const summaryLine = ndjsonLines.find((l) => l.type === "summary");
      expect(summaryLine?.completedCount).toBe(2);

      // 2b. Live dynamic headroom concurrency throttling on POST /api/batch/plan
      constrainedHeadroom = true;
      clockMs += 10_000; // Advance past HEADROOM_CACHE_TTL_MS (5s)
      const throttledPlanRes = await fetch(`${gw.url}/api/batch/plan`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          maxConcurrency: 4,
          items: [
            { id: "thr-1", prompt: "Audit cache invalidation" },
            { id: "thr-2", prompt: "Check retry policy" },
            { id: "thr-3", prompt: "Verify rate limiter" },
            { id: "thr-4", prompt: "Inspect log scrubbing" },
          ],
        }),
      });
      expect(throttledPlanRes.status).toBe(200);
      const throttledPlanJson = (await throttledPlanRes.json()) as {
        headroomBlocked: boolean;
        headroomThrottled: boolean;
        requestedConcurrency: number;
        effectiveConcurrency: number;
      };
      expect(throttledPlanJson.headroomBlocked).toBe(false);
      expect(throttledPlanJson.headroomThrottled).toBe(true);
      expect(throttledPlanJson.requestedConcurrency).toBe(4);
      expect(throttledPlanJson.effectiveConcurrency).toBeLessThanOrEqual(2);
      constrainedHeadroom = false;
      clockMs += 10_000;

      // Unknown subpath static 404 (no secret/user reflection)
      const batch404 = await fetch(`${gw.url}/api/batch/${synSecret}/synthv20`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(batch404.status).toBe(404);
      const batch404Text = await batch404.text();
      expect(batch404Text).not.toContain(synSecret);
      expect(batch404Text).not.toContain("synthv20");

      // 3. Notifications PUT (with masked webhook URL), SSRF/DNS rebind block, and macOS test delivery
      const putNotifRes = await fetch(`${gw.url}/api/notifications`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({
          mode: "replace",
          enabled: true,
          allowedWebhookHosts: ["hooks.example.com", "rebind.example.com"],
          rules: [
            {
              id: "macos-ops",
              enabled: true,
              channel: "macos",
              events: ["test", "low_quota_critical", "quota_exhausted"],
              minSeverity: "info",
            },
            {
              id: "hook-ok",
              enabled: true,
              channel: "webhook",
              events: ["test", "low_quota_critical", "quota_exhausted"],
              minSeverity: "info",
              webhookUrl: `https://hooks.example.com/services/${webhookSecretSegment}`,
              webhookFormat: "headrace_v1",
            },
            {
              id: "hook-rebind",
              enabled: true,
              channel: "webhook",
              events: ["test"],
              minSeverity: "info",
              webhookUrl: "https://rebind.example.com/services/secretpath",
              webhookFormat: "headrace_v1",
            },
          ],
        }),
      });
      expect(putNotifRes.status).toBe(200);
      const putNotifText = await putNotifRes.text();
      expect(putNotifText).not.toContain(webhookSecretSegment);
      expect(putNotifText).toContain("[REDACTED_PATH]");

      const getNotifRes = await fetch(`${gw.url}/api/notifications`, { headers: authHeaders });
      expect(getNotifRes.status).toBe(200);
      expect(getNotifRes.headers.get("cache-control")).toBe("no-store");
      const getNotifText = await getNotifRes.text();
      expect(getNotifText).not.toContain(webhookSecretSegment);
      expect(getNotifText).toContain("https://hooks.example.com/[REDACTED_PATH]");

      // macOS test delivery invokes /usr/bin/osascript safely
      const testMacRes = await fetch(`${gw.url}/api/notifications/test`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ ruleId: "macos-ops" }),
      });
      expect(testMacRes.status).toBe(200);
      expect(osascriptCalls.length).toBeGreaterThanOrEqual(1);
      expect(osascriptCalls[0]?.file).toBe("/usr/bin/osascript");

      // Live succeeding POST /api/notifications/test on hook-ok hits hooks.example.com and masks URL
      const testHookOkRes = await fetch(`${gw.url}/api/notifications/test`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ ruleId: "hook-ok" }),
      });
      expect(testHookOkRes.status).toBe(200);
      const testHookOkText = await testHookOkRes.text();
      expect(testHookOkText).not.toContain(webhookSecretSegment);
      const testHookOkJson = JSON.parse(testHookOkText) as {
        deliveredCount: number;
        receipt: { outcome: string; maskedWebhookUrl?: string };
      };
      expect(testHookOkJson.deliveredCount).toBe(1);
      expect(testHookOkJson.receipt.outcome).toBe("sent");
      expect(testHookOkJson.receipt.maskedWebhookUrl).toBe(
        "https://hooks.example.com/[REDACTED_PATH]",
      );
      expect(fetchCalls.some((u) => u.startsWith("https://hooks.example.com/"))).toBe(true);

      // DNS-rebind to 169.254.169.254 is blocked before fetch
      const testRebindRes = await fetch(`${gw.url}/api/notifications/test`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ ruleId: "hook-rebind" }),
      });
      expect(testRebindRes.status).toBe(200);
      const testRebindText = await testRebindRes.text();
      expect(testRebindText).not.toContain("secretpath");
      expect(fetchCalls.some((u) => u.includes("rebind.example.com"))).toBe(false);

      // 3b. Live POST /api/alerts/evaluate with low-quota account forwards alert transitions to notificationsService
      const lowQuotaAccount = gw.accounts.find((a) => a.id === "codex-host");
      expect(lowQuotaAccount?.quota?.windows[0]).toBeDefined();
      if (lowQuotaAccount?.quota?.windows[0]) {
        lowQuotaAccount.quota.windows[0].remainingFraction = 0.03;
      }
      clockMs += 60_000;
      const fetchCallsBeforeEval = fetchCalls.length;
      const osascriptCallsBeforeEval = osascriptCalls.length;

      const evalAlertsRes = await fetch(`${gw.url}/api/alerts/evaluate`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      expect(evalAlertsRes.status).toBe(200);
      const evalAlertsJson = (await evalAlertsRes.json()) as {
        transitionsCount: number;
        alerts: Array<{ kind: string; accountId: string }>;
      };
      expect(evalAlertsJson.transitionsCount).toBeGreaterThanOrEqual(1);
      expect(
        evalAlertsJson.alerts.some(
          (a) => a.accountId === "codex-host" && a.kind === "low_quota_critical",
        ),
      ).toBe(true);
      expect(fetchCalls.length).toBe(fetchCallsBeforeEval + 1);
      expect(osascriptCalls.length).toBe(osascriptCallsBeforeEval + 1);

      const postAlertNotifRes = await fetch(`${gw.url}/api/notifications`, {
        headers: authHeaders,
      });
      expect(postAlertNotifRes.status).toBe(200);
      const postAlertNotifText = await postAlertNotifRes.text();
      expect(postAlertNotifText).not.toContain(webhookSecretSegment);
      const postAlertNotifJson = JSON.parse(postAlertNotifText) as {
        recentDeliveries: Array<{
          ruleId: string;
          eventType: string;
          outcome: string;
          maskedWebhookUrl?: string;
        }>;
      };
      expect(
        postAlertNotifJson.recentDeliveries.some(
          (d) =>
            d.ruleId === "hook-ok" &&
            d.eventType === "low_quota_critical" &&
            d.outcome === "sent" &&
            d.maskedWebhookUrl === "https://hooks.example.com/[REDACTED_PATH]",
        ),
      ).toBe(true);
      expect(
        postAlertNotifJson.recentDeliveries.some(
          (d) =>
            d.ruleId === "macos-ops" &&
            d.eventType === "low_quota_critical" &&
            d.outcome === "sent",
        ),
      ).toBe(true);

      // Re-evaluating the same episode does NOT double-notify
      const repeatEvalRes = await fetch(`${gw.url}/api/alerts/evaluate`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      expect(repeatEvalRes.status).toBe(200);
      expect(fetchCalls.length).toBe(fetchCallsBeforeEval + 1);
      expect(osascriptCalls.length).toBe(osascriptCallsBeforeEval + 1);

      // Unknown notification subpath static 404
      const notif404 = await fetch(`${gw.url}/api/notifications/${synSecret}/synthv20`, {
        headers: authHeaders,
      });
      expect(notif404.status).toBe(404);
      const notif404Text = await notif404.text();
      expect(notif404Text).not.toContain(synSecret);
      expect(notif404Text).not.toContain("synthv20");

      // 4. Hard invariants: 26-Tool MCP + semver version + pure-DOM Cockpit ordering & syntax
      expect(HEADRACE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
      expect(HEADRACE_MCP_TOOLS).toHaveLength(26);

      const html = renderDashboardHtml();
      expect(html).toContain(`v${HEADRACE_VERSION}`);
      expect(html).toContain("26-Tool MCP");
      expect(html).toContain('id="catalog-explorer-section"');
      expect(html).toContain('id="workspaces-explorer-section"');

      const idxGuardrails = html.indexOf('id="guardrails-card"');
      const idxScheduler = html.indexOf('id="scheduler-mission-section"');
      const idxCatalog = html.indexOf('id="catalog-explorer-section"');
      const idxWorkspaces = html.indexOf('id="workspaces-explorer-section"');
      expect(idxGuardrails).toBeGreaterThan(0);
      expect(idxScheduler).toBeGreaterThan(idxGuardrails);
      expect(idxCatalog).toBeGreaterThan(idxScheduler);
      expect(idxWorkspaces).toBeGreaterThan(idxCatalog);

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

      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch?.[1]).toBeTruthy();
      expect(() => new vm.Script(scriptMatch?.[1] ?? "")).not.toThrow();
    } finally {
      await gw.close();
    }
  });
});
