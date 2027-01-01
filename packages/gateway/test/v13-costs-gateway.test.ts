import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  type AccountRecord,
  HeadraceStore,
  type SubscriptionCostsSnapshot,
  type TelemetryHistoryReport,
  resolveSubscriptionCostsPath,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { renderDashboardHtml } from "../src/dashboard.js";
import {
  renderCostsEditorHtml,
  renderCostsScriptJs,
  renderCostsStylesCss,
} from "../src/dashboardCosts.js";
import { renderHistoryCardHtml } from "../src/dashboardHistory.js";
import { type RunningGateway, startGateway } from "../src/server.js";

const BASE_NOW = Date.parse("2026-12-29T19:00:00.000Z");
const DAY_MS = 24 * 3_600_000;

const tempDirs: string[] = [];
const gateways: RunningGateway[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v13-costs-gw-"));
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

function makeAccounts(nowMs = BASE_NOW): AccountRecord[] {
  return [
    {
      id: "claude-max-1",
      label: "Claude Max alice@example.com /Users/danielkim/.claude",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-aabbcc112233",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      useHostHome: true,
      models: ["claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(nowMs + 3 * DAY_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "claude-max-1-alt",
      label: "Claude Max Sibling",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-aabbcc112233",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(nowMs + 3 * DAY_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "codex-pro-1",
      label: "Codex Pro #1",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.8,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(nowMs + 4 * DAY_MS).toISOString(),
          },
        ],
      },
    },
  ];
}

describe("v1.3.0 Pillar 1 — Gateway /api/costs & Cockpit Inline Cost Editor", () => {
  it("enforces auth, fail-closed 403 admin guards (cli_only & admin_token), 400 validation, 405 method guard, persistence, and live /api/history ROI recalculation", async () => {
    const authToken = "hr_auth_test_token_12345";
    const adminToken = "hr_admin_test_token_67890";

    // 1. cli_only mode (authToken without adminToken): GET works with Bearer, PUT fails closed with 403
    const cliOnlyHome = makeTempHome();
    const cliOnlyGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: cliOnlyHome,
      accounts: makeAccounts(),
      authToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(cliOnlyGw);

    const noAuthRes = await fetch(`${cliOnlyGw.url}/api/costs`);
    expect(noAuthRes.status).toBe(401);

    const okGetRes = await fetch(`${cliOnlyGw.url}/api/costs`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(okGetRes.status).toBe(200);
    const cliOnlySnapshot = (await okGetRes.json()) as SubscriptionCostsSnapshot;
    expect(cliOnlySnapshot.totalMonthlyUsd).toBe(400); // $200 (deduped claude) + $200 (codex)
    expect(JSON.stringify(cliOnlySnapshot)).not.toContain("alice@example.com");
    expect(JSON.stringify(cliOnlySnapshot)).not.toContain("/Users/danielkim");

    const cliOnlyPutRes = await fetch(`${cliOnlyGw.url}/api/costs`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ mode: "merge", byAccountId: { "claude-max-1": 150 } }),
    });
    expect(cliOnlyPutRes.status).toBe(403);

    // 2. admin_token mode: requires X-Headrace-Admin-Token on PUT, validates payloads, persists 0600, updates /api/history ROI
    const adminHome = makeTempHome();
    const adminGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: adminHome,
      accounts: makeAccounts(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(adminGw);

    // Seed a history point so we can verify live ROI recalculation on GET /api/history
    await adminGw.historyService.recordSyncSnapshot({
      accounts: makeAccounts(),
      telemetry: {
        capturedAt: new Date(BASE_NOW).toISOString(),
        providers: [],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [
          {
            provider: "anthropic",
            accountLabel: "Claude Max alice@example.com /Users/danielkim/.claude",
            model: "claude-opus-4-6",
            inputTokens: 100_000,
            outputTokens: 20_000,
            estimatedCostUsd: 30,
            turns: 12,
          },
          {
            provider: "openai",
            accountLabel: "Codex Pro #1",
            model: "gpt-5.4",
            inputTokens: 80_000,
            outputTokens: 15_000,
            estimatedCostUsd: 20,
            turns: 8,
          },
        ],
        totalEstimatedCostUsd: 50,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      },
      source: "manual_sync",
      nowMs: BASE_NOW,
    });

    // Missing / bad admin token fails closed with 403 BEFORE body parsing
    const missingAdminRes = await fetch(`${adminGw.url}/api/costs`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "content-type": "text/plain",
      },
      body: "not even json",
    });
    expect(missingAdminRes.status).toBe(403);

    const badAdminRes = await fetch(`${adminGw.url}/api/costs`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": "wrong-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ mode: "reset" }),
    });
    expect(badAdminRes.status).toBe(403);

    // Unsupported HTTP method -> 405
    const postRes = await fetch(`${adminGw.url}/api/costs`, {
      method: "POST",
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(postRes.status).toBe(405);

    const deleteRes = await fetch(`${adminGw.url}/api/costs`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(deleteRes.status).toBe(405);

    // Invalid payloads -> 400
    const badBodies = [
      '{"unknownField": 123}',
      '{"__proto__": {"polluted": true}}',
      '{"byAccountId": {"__proto__": 100}}',
      '{"mode": "invalid"}',
      '{"mode": "merge", "byAccountId": {"claude-max-1": -5}}',
      '{"mode": "merge", "byAccountId": {"claude-max-1": 10001}}',
      '{"mode": "replace", "byAccountId": {"claude-max-1": null}}',
      '{"mode": "merge", "byProvider": {"nonexistent": 50}}',
      '{"mode": "merge", "byAccountId": {"alice@example.com": 50}}',
    ];
    for (const rawBody of badBodies) {
      const badRes = await fetch(`${adminGw.url}/api/costs`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
          "content-type": "application/json",
        },
        body: rawBody,
      });
      expect(badRes.status, `expected 400 for ${rawBody}`).toBe(400);
    }

    // Baseline /api/history before cost override: $400/mo ($200 + $200)
    const histBeforeRes = await fetch(`${adminGw.url}/api/history?days=7`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(histBeforeRes.status).toBe(200);
    const histBefore = (await histBeforeRes.json()) as TelemetryHistoryReport;
    expect(histBefore.roi.monthlySubscriptionCostUsd).toBe(400);

    // Valid PUT merge -> $100 for claude-max-1, $50 for codex-pro-1 -> total $150/mo
    const putMergeRes = await fetch(`${adminGw.url}/api/costs`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mode: "merge",
        byAccountId: { "claude-max-1": 100, "codex-pro-1": 50 },
      }),
    });
    expect(putMergeRes.status).toBe(200);
    const mergedSnap = (await putMergeRes.json()) as SubscriptionCostsSnapshot;
    expect(mergedSnap.totalMonthlyUsd).toBe(150);
    expect(mergedSnap.overrides).toEqual({
      schemaVersion: 1,
      byAccountId: { "claude-max-1": 100, "codex-pro-1": 50 },
    });

    // Verify canonical file & 0600 perms
    const costsPath = resolveSubscriptionCostsPath(new HeadraceStore(adminHome));
    expect(fs.existsSync(costsPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(costsPath).mode & 0o777).toBe(0o600);
    }

    // /api/history immediately reflects new $150/mo cost (prorated 1d = $5, $50 value => 10x ROI!)
    const histAfterRes = await fetch(`${adminGw.url}/api/history?days=7`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(histAfterRes.status).toBe(200);
    const histAfter = (await histAfterRes.json()) as TelemetryHistoryReport;
    expect(histAfter.roi.monthlySubscriptionCostUsd).toBe(150);
    expect(histAfter.roi.proratedSubscriptionCostUsd).toBe(5);
    expect(histAfter.roi.roiMultiple).toBe(10);

    // PUT merge null deletion removes codex-pro-1 override (falls back to $200 inferred -> $300 total)
    const putDelRes = await fetch(`${adminGw.url}/api/costs`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mode: "merge",
        byAccountId: { "codex-pro-1": null },
      }),
    });
    expect(putDelRes.status).toBe(200);
    const afterDel = (await putDelRes.json()) as SubscriptionCostsSnapshot;
    expect(afterDel.totalMonthlyUsd).toBe(300);
    expect(afterDel.overrides.byAccountId).toEqual({ "claude-max-1": 100 });

    // PUT reset clears everything -> back to $400 inferred
    const putResetRes = await fetch(`${adminGw.url}/api/costs`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ mode: "reset" }),
    });
    expect(putResetRes.status).toBe(200);
    const afterReset = (await putResetRes.json()) as SubscriptionCostsSnapshot;
    expect(afterReset.totalMonthlyUsd).toBe(400);
    expect(afterReset.overrides).toEqual({});
  });

  it("embeds zero-XSS pure-DOM Cost Editor inside #history-card and executes cleanly inside a minimal node:vm Cockpit harness", async () => {
    const dashboardHtml = renderDashboardHtml();
    const historyHtml = renderHistoryCardHtml();
    const costsHtml = renderCostsEditorHtml();
    const costsCss = renderCostsStylesCss();
    const costsJs = renderCostsScriptJs();

    expect(historyHtml).toContain('id="costs-editor-box"');
    expect(historyHtml).toContain('id="costs-total-badge"');
    expect(costsHtml).toContain('id="costs-save-btn"');
    expect(costsHtml).toContain('id="costs-reset-all-btn"');
    expect(costsCss).toContain(".costs-editor-box");
    expect(costsJs).toContain("__headraceCostsUi");

    // Strict zero-XSS & node:vm compatibility across full dashboard & cost fragments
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
      expect(dashboardHtml).not.toContain(forbidden);
      expect(costsHtml).not.toContain(forbidden);
      expect(costsJs).not.toContain(forbidden);
    }
    expect(dashboardHtml).not.toMatch(/\beval\s*\(/);
    expect(costsJs).not.toMatch(/\beval\s*\(/);

    const inlineScript = dashboardHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();
    expect(inlineScript).not.toContain("querySelector");
    expect(inlineScript).not.toContain("classList");
    expect(() => new vm.Script(inlineScript, { filename: "v13-cockpit-costs.js" })).not.toThrow();

    // Minimal node:vm DOM harness mirroring v12-integration-e2e.test.ts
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
        value: id === "history-days-select" ? "7" : "",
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
        scrollIntoView() {},
        focus() {},
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);

    const putCalls: Array<{ body: unknown; headers: Record<string, string> }> = [];
    let historyRefreshCount = 0;
    let currentAdminMode: "open_loopback" | "cli_only" = "open_loopback";
    let holdNextCostsGet = false;
    let forceCosts401 = false;
    const heldCostsGets: Array<() => void> = [];
    let currentCostsState: SubscriptionCostsSnapshot = {
      schemaVersion: 1,
      updatedAt: new Date(BASE_NOW).toISOString(),
      overrides: { schemaVersion: 1, byAccountId: { "claude-max-1": 180 } },
      effective: [
        {
          accountId: "claude-max-1",
          label: "Claude Max #1",
          provider: "anthropic",
          planName: "claude-max-20x",
          billingKind: "subscription",
          monthlyUsd: 180,
          costSource: "configured",
          matchedScope: "account",
          overrideKey: "claude-max-1",
        },
        {
          accountId: "codex-pro-1",
          label: "Codex Pro #1",
          provider: "openai",
          planName: "chatgpt-pro",
          billingKind: "subscription",
          monthlyUsd: 200,
          costSource: "inferred",
          matchedScope: "none",
        },
      ],
      totalMonthlyUsd: 380,
      defaults: { claude_max_20x: 200 },
      maxCostUsd: 10_000,
    };

    const mockFetch = async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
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
      if (url.startsWith("/api/history")) {
        historyRefreshCount += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            capturedAt: new Date(BASE_NOW).toISOString(),
            days: 7,
            maxPoints: 2016,
            sampleCount: 1,
            totalStoredPoints: 1,
            observedHours: 24,
            oldestTimestamp: new Date(BASE_NOW).toISOString(),
            newestTimestamp: new Date(BASE_NOW).toISOString(),
            roi: {
              estimatedApiValueUsd: 50,
              projectedMonthlyApiValueUsd: 1500,
              monthlySubscriptionCostUsd: currentCostsState.totalMonthlyUsd,
              proratedSubscriptionCostUsd: currentCostsState.totalMonthlyUsd / 30,
              roiMultiple: 5,
              netValueSavedUsd: 40,
              ledgerAvoidedPaygUsdDelta: 0,
              ledgerRescuedSpilloverUsdDelta: 0,
              avgWeeklyUtilizationPercent: 35,
            },
            resetWaste: {
              detectedResets: 0,
              realizedWasteUsd: 0,
              projectedWasteUsd: 0,
              totalEstimatedWasteUsd: 0,
              avgPreResetRemainingPercent: null,
            },
            peakBurnHours: [],
            hourlyBurnProfile: [],
            byAccount: [],
            series: { quotaByPool: [], burnTimeline: [] },
          }),
        };
      }
      if (url === "/api/costs") {
        const method = (init?.method ?? "GET").toUpperCase();
        if (forceCosts401) {
          return {
            ok: false,
            status: 401,
            headers: new Headers(),
            json: async () => ({ error: "Unauthorized" }),
          };
        }
        if (method === "GET" && holdNextCostsGet) {
          holdNextCostsGet = false;
          return new Promise((resolve) => {
            heldCostsGets.push(() =>
              resolve({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                  ...currentCostsState,
                  totalMonthlyUsd: 9999,
                }),
              }),
            );
          });
        }
        if (method === "PUT") {
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          putCalls.push({
            body: parsedBody,
            headers: (init?.headers as Record<string, string>) ?? {},
          });
          if (parsedBody.mode === "reset") {
            currentCostsState = {
              ...currentCostsState,
              overrides: {},
              effective: currentCostsState.effective.map((e) => ({
                ...e,
                monthlyUsd: 200,
                costSource: "inferred",
                matchedScope: "none",
                overrideKey: undefined,
              })),
              totalMonthlyUsd: 400,
            };
          } else if (parsedBody.byAccountId && typeof parsedBody.byAccountId === "object") {
            const patch = parsedBody.byAccountId as Record<string, number | null>;
            currentCostsState = {
              ...currentCostsState,
              effective: currentCostsState.effective.map((e) => {
                if (Object.hasOwn(patch, e.accountId)) {
                  const val = patch[e.accountId];
                  if (val === null) {
                    return {
                      ...e,
                      monthlyUsd: 200,
                      costSource: "inferred",
                      matchedScope: "none",
                      overrideKey: undefined,
                    };
                  }
                  return {
                    ...e,
                    monthlyUsd: val,
                    costSource: "configured",
                    matchedScope: "account",
                    overrideKey: e.accountId,
                  };
                }
                return e;
              }),
            };
            currentCostsState.totalMonthlyUsd = currentCostsState.effective.reduce(
              (s, e) => s + e.monthlyUsd,
              0,
            );
          }
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => currentCostsState,
        };
      }
      if (url.startsWith("/api/alerts/events")) {
        return { ok: false, status: 503, headers: new Headers() };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({}),
      };
    };

    const sandbox: Record<string, unknown> = {
      console,
      URL,
      URLSearchParams,
      Headers,
      AbortController,
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => {},
      fetch: mockFetch,
      location: { origin: "http://127.0.0.1:8787" },
      window: {
        location: { origin: "http://127.0.0.1:8787" },
        addEventListener: () => {},
      },
      navigator: { clipboard: { writeText: async () => {} } },
      document: {
        getElementById: getEl,
        createElement: (tag: string) => makeEl(tag),
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        addEventListener: () => {},
      },
    };
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(inlineScript, ctx);
    await new Promise((r) => setTimeout(r, 25));

    const costsUi = sandbox.__headraceCostsUi as {
      loadCosts: () => Promise<boolean>;
      clearCostsView: () => void;
      syncAdminState: () => void;
      saveAllCosts: () => Promise<boolean>;
      resetAllCosts: () => Promise<boolean>;
    };
    expect(costsUi).toBeDefined();
    expect(getEl("costs-total-badge").textContent).toBe("Budget: $380.00/mo");
    expect(getEl("costs-rows-list").children).toHaveLength(2);

    // Edit second row input (codex-pro-1: 200 -> 125) and save
    const row1 = getEl("costs-rows-list").children[1];
    const row1Controls = row1?.children[1];
    const codexInput = row1Controls?.children.find((c) => c.tag === "input");
    expect(codexInput?.value).toBe("200");
    if (codexInput) codexInput.value = "125";

    const historyCallsBeforeSave = historyRefreshCount;
    const saveOk = await costsUi.saveAllCosts();
    expect(saveOk).toBe(true);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]?.body).toEqual({ mode: "merge", byAccountId: { "codex-pro-1": 125 } });
    expect(getEl("costs-total-badge").textContent).toBe("Budget: $305.00/mo");
    // Immediately refreshed /api/history!
    expect(historyRefreshCount).toBeGreaterThan(historyCallsBeforeSave);

    // Click per-row Clear button on first row (claude-max-1)
    const row0ClearBtn = getEl("costs-rows-list").children[0]?.children[1]?.children.find(
      (c) => c.tag === "button",
    );
    expect(row0ClearBtn?.disabled).toBe(false);
    row0ClearBtn?.listeners.click?.[0]?.();
    await new Promise((r) => setTimeout(r, 15));
    expect(putCalls).toHaveLength(2);
    expect(putCalls[1]?.body).toEqual({ mode: "merge", byAccountId: { "claude-max-1": null } });
    expect(getEl("costs-total-badge").textContent).toBe("Budget: $325.00/mo");

    // Reset all overrides
    const resetOk = await costsUi.resetAllCosts();
    expect(resetOk).toBe(true);
    expect(putCalls).toHaveLength(3);
    expect(putCalls[2]?.body).toEqual({ mode: "reset" });
    expect(getEl("costs-total-badge").textContent).toBe("Budget: $400.00/mo");

    // Lock / clear view cleans up DOM, disables buttons, and discards stale in-flight GET /api/costs
    holdNextCostsGet = true;
    const inFlightLoad = costsUi.loadCosts();
    costsUi.clearCostsView();
    expect(getEl("costs-total-badge").textContent).toBe("Budget: locked");
    expect(getEl("costs-rows-list").children).toHaveLength(0);
    expect(getEl("costs-save-btn").disabled).toBe(true);
    expect(getEl("costs-reset-all-btn").disabled).toBe(true);
    heldCostsGets.shift()?.();
    expect(await inFlightLoad).toBe(false);
    expect(getEl("costs-total-badge").textContent).toBe("Budget: locked");

    // 401 response triggers handleAuthExpired -> read-only cli_only & cleared costs view
    forceCosts401 = true;
    const unauthorizedOk = await costsUi.loadCosts();
    expect(unauthorizedOk).toBe(false);
    expect(getEl("costs-total-badge").textContent).toBe("Budget: locked");
    expect(getEl("costs-save-btn").disabled).toBe(true);

    // Re-enable fetch under cli_only mode -> read-only note shown & inputs/buttons disabled
    forceCosts401 = false;
    currentAdminMode = "cli_only";
    expect(await costsUi.loadCosts()).toBe(true);
    expect(getEl("costs-admin-note").style.display).toBe("block");
    expect(getEl("costs-admin-note").textContent).toMatch(/Read-only/i);
    expect(getEl("costs-save-btn").disabled).toBe(true);
    expect(getEl("costs-reset-all-btn").disabled).toBe(true);
    const readonlyInput = getEl("costs-rows-list").children[0]?.children[1]?.children.find(
      (c) => c.tag === "input",
    );
    expect(readonlyInput?.disabled).toBe(true);
  });
});
