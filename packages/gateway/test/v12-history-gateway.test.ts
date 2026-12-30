import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  type AccountRecord,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  type TelemetryHistoryReport,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderHistoryCardHtml,
  renderHistoryScriptJs,
  renderHistoryStylesCss,
} from "../src/dashboardHistory.js";
import {
  HEADRACE_HISTORY_MCP_TOOL,
  HistoryMcpParamError,
  type HistoryService,
  createHistoryService,
  handleHistoryHttpRequest,
  handleHistoryMcpCall,
} from "../src/historyService.js";

const BASE_NOW = Date.parse("2026-12-29T19:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v12-history-gw-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeAccounts(nowMs: number, claudeRem = 0.65, agy3pRem = 0.4): AccountRecord[] {
  return [
    {
      id: "claude-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-sonnet-4-6", "claude-opus-4-6"],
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
            remainingFraction: claudeRem,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(nowMs + 3 * DAY_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "agy-main",
      label: "Antigravity Ultra",
      provider: "antigravity",
      planName: "google-ai-ultra",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      quotaPools: {
        gemini: { label: "Gemini", modelPatterns: ["gemini-*"] },
        "3p": { label: "3P", modelPatterns: ["claude-*", "gpt-*"] },
      },
      models: ["gemini-3.1-pro-high", "claude-opus-4-6"],
      maxConcurrency: 2,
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
            poolId: "gemini",
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(nowMs + 4 * DAY_MS).toISOString(),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: agy3pRem,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(nowMs + 4 * DAY_MS).toISOString(),
          },
        ],
      },
    },
  ];
}

function makeTelemetry(nowMs: number, claudeUsd: number, agyUsd: number): LocalTelemetrySnapshot {
  return {
    capturedAt: new Date(nowMs).toISOString(),
    providers: [],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        model: "claude-opus-4-6",
        inputTokens: 120_000,
        outputTokens: 30_000,
        estimatedCostUsd: claudeUsd,
        turns: 14,
      },
      {
        provider: "antigravity",
        accountLabel: "Antigravity Ultra",
        model: "claude-opus-4-6",
        inputTokens: 80_000,
        outputTokens: 20_000,
        estimatedCostUsd: agyUsd,
        turns: 10,
      },
    ],
    totalEstimatedCostUsd: claudeUsd + agyUsd,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

async function startHistoryHttpServer(service: HistoryService): Promise<{ baseUrl: string }> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const sendJson = (r: http.ServerResponse, code: number, body: unknown) => {
      r.writeHead(code, { "content-type": "application/json; charset=utf-8" });
      r.end(JSON.stringify(body));
    };
    try {
      const handled = await handleHistoryHttpRequest(service, req, res, url, { sendJson });
      if (!handled) {
        sendJson(res, 404, { error: "Not found." });
      }
    } catch (err) {
      const code =
        err && typeof err === "object" && "statusCode" in err && typeof err.statusCode === "number"
          ? err.statusCode
          : 500;
      sendJson(res, code, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}` };
}

describe("v1.2.0 Pillar 2 — Gateway History Service, HTTP Route, MCP Tool #26 & Cockpit Pure-DOM SVG", () => {
  it("records sync snapshots, serves GET /api/history with filtering, and rejects invalid query params with HTTP 400", async () => {
    const store = makeTempStore();
    let currentAccounts = makeAccounts(BASE_NOW - 2 * HOUR_MS, 0.8, 0.6);
    const service = createHistoryService({
      store,
      getAccounts: () => currentAccounts,
      nowMs: () => BASE_NOW,
    });

    await service.recordSyncSnapshot({
      accounts: currentAccounts,
      telemetry: makeTelemetry(BASE_NOW - 2 * HOUR_MS, 18, 9),
      source: "auto_sync",
      nowMs: BASE_NOW - 2 * HOUR_MS,
    });

    currentAccounts = makeAccounts(BASE_NOW, 0.55, 0.35);
    await service.recordSyncSnapshot({
      accounts: currentAccounts,
      telemetry: makeTelemetry(BASE_NOW, 32, 16),
      source: "manual_sync",
      nowMs: BASE_NOW,
    });

    const { baseUrl } = await startHistoryHttpServer(service);

    // 1. Default GET /api/history
    const res = await fetch(`${baseUrl}/api/history?days=7`);
    expect(res.status).toBe(200);
    const report = (await res.json()) as TelemetryHistoryReport;
    expect(report.sampleCount).toBe(2);
    expect(report.byAccount).toHaveLength(3); // claude-1 + agy:gemini + agy:3p
    expect(report.roi.monthlySubscriptionCostUsd).toBe(450); // $200 + $250 (deduped dual pool!)
    expect(report.roi.estimatedApiValueUsd).toBe(48); // $32 + $16
    expect(report.series.quotaByPool).toHaveLength(3);
    expect(report.series.burnTimeline).toHaveLength(2);

    // 2. Provider filter + includeSeries=false
    const filteredRes = await fetch(
      `${baseUrl}/api/history?days=7&provider=anthropic&includeSeries=false`,
    );
    expect(filteredRes.status).toBe(200);
    const filtered = (await filteredRes.json()) as TelemetryHistoryReport;
    expect(filtered.byAccount).toHaveLength(1);
    expect(filtered.byAccount[0]?.accountId).toBe("claude-1");
    expect(filtered.roi.monthlySubscriptionCostUsd).toBe(200);
    expect(filtered.series.quotaByPool).toHaveLength(0);
    expect(filtered.series.burnTimeline).toHaveLength(0);

    // 3. Invalid query parameters rejected with HTTP 400
    for (const badQuery of [
      "days=0",
      "days=91",
      "days=abc",
      "provider=unknownvendor",
      "accountId=../etc/passwd",
      "accountId=__proto__",
      "maxSeriesPoints=5",
      "maxSeriesPoints=500",
      "includeSeries=maybe",
    ]) {
      const badRes = await fetch(`${baseUrl}/api/history?${badQuery}`);
      expect(badRes.status, `expected 400 for ?${badQuery}`).toBe(400);
    }

    // 4. Non-GET method on /api/history falls through cleanly (404)
    const postRes = await fetch(`${baseUrl}/api/history`, { method: "POST" });
    expect(postRes.status).toBe(404);
  });

  it("handles MCP tool #26 (headrace_history) in live gateway mode, offline direct mode, and rejects invalid arguments", async () => {
    expect(HEADRACE_HISTORY_MCP_TOOL.name).toBe("headrace_history");
    expect(HEADRACE_HISTORY_MCP_TOOL.inputSchema.additionalProperties).toBe(false);

    const store = makeTempStore();
    const service = createHistoryService({
      store,
      getAccounts: () => makeAccounts(BASE_NOW),
      nowMs: () => BASE_NOW,
    });
    await service.recordSyncSnapshot({
      telemetry: makeTelemetry(BASE_NOW, 24, 12),
      source: "auto_sync",
      nowMs: BASE_NOW,
    });

    // Live gateway mode
    const liveRes = await handleHistoryMcpCall(
      { days: 7, provider: "anthropic" },
      { historyService: service },
    );
    expect(liveRes.sampleCount).toBe(1);
    expect(liveRes.byAccount).toHaveLength(1);
    expect(liveRes.byAccount[0]?.provider).toBe("anthropic");

    // Offline direct mode (no historyService, only store!)
    const directRes = await handleHistoryMcpCall(
      { days: 7, includeSeries: true, maxSeriesPoints: 24 },
      { store, nowMs: BASE_NOW },
    );
    expect(directRes.sampleCount).toBe(1);
    expect(directRes.byAccount).toHaveLength(3);
    expect(directRes.roi.monthlySubscriptionCostUsd).toBe(450);

    // Parameter validation errors
    await expect(handleHistoryMcpCall({ unknownField: 1 }, { store })).rejects.toThrow(
      HistoryMcpParamError,
    );
    await expect(handleHistoryMcpCall({ days: 0 }, { store })).rejects.toThrow(
      HistoryMcpParamError,
    );
    await expect(handleHistoryMcpCall({ days: 95 }, { store })).rejects.toThrow(
      HistoryMcpParamError,
    );
    await expect(handleHistoryMcpCall({ provider: "invalid" }, { store })).rejects.toThrow(
      HistoryMcpParamError,
    );
    await expect(handleHistoryMcpCall({ accountId: "../bad" }, { store })).rejects.toThrow(
      HistoryMcpParamError,
    );
    await expect(handleHistoryMcpCall({ includeSeries: "yes" }, { store })).rejects.toThrow(
      HistoryMcpParamError,
    );
    await expect(handleHistoryMcpCall({ maxSeriesPoints: 4 }, { store })).rejects.toThrow(
      HistoryMcpParamError,
    );
  });

  it("renders pure-DOM SVG sparklines in node:vm with ZERO forbidden patterns, full SVG NS support, minimal-DOM fallback, and Lock Session race protection", async () => {
    const css = renderHistoryStylesCss();
    const html = renderHistoryCardHtml();
    const script = renderHistoryScriptJs();
    const combined = `${css}\n${html}\n${script}`;

    // Strictly zero forbidden unsafe or incompatible DOM patterns
    for (const forbidden of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "localStorage",
      "sessionStorage",
      "document.cookie",
      "querySelector",
      "classList",
    ]) {
      expect(combined).not.toContain(forbidden);
    }
    expect(combined).not.toMatch(/\beval\s*\(/);
    expect(html).toContain('id="history-card"');
    expect(html).toContain('id="history-days-select"');

    const sampleReport: TelemetryHistoryReport = {
      capturedAt: new Date(BASE_NOW).toISOString(),
      days: 7,
      maxPoints: 2016,
      sampleCount: 3,
      totalStoredPoints: 3,
      observedHours: 4,
      oldestTimestamp: new Date(BASE_NOW - 4 * HOUR_MS).toISOString(),
      newestTimestamp: new Date(BASE_NOW).toISOString(),
      roi: {
        estimatedApiValueUsd: 42,
        projectedMonthlyApiValueUsd: 1260,
        monthlySubscriptionCostUsd: 200,
        proratedSubscriptionCostUsd: 6.67,
        roiMultiple: 6.3,
        netValueSavedUsd: 35.33,
        ledgerAvoidedPaygUsdDelta: 10,
        ledgerRescuedSpilloverUsdDelta: 4,
        avgWeeklyUtilizationPercent: 45,
      },
      resetWaste: {
        detectedResets: 1,
        realizedWasteUsd: 12,
        projectedWasteUsd: 5.5,
        totalEstimatedWasteUsd: 17.5,
        avgPreResetRemainingPercent: 25,
      },
      peakBurnHours: [
        { hourUtc: 15, labelUtc: "15:00Z", avgBurnUsdPerHour: 14, avgTurnsPerHour: 12 },
      ],
      hourlyBurnProfile: Array.from({ length: 24 }, (_, h) => ({
        hourUtc: h,
        avgBurnUsdPerHour: h === 15 ? 14 : h === 16 ? 5 : 0,
        avgTurnsPerHour: h === 15 ? 12 : 0,
        sampleCount: h === 15 ? 2 : 0,
        isPeak: h === 15,
      })),
      byAccount: [
        {
          key: "claude-1",
          accountId: "claude-1",
          label: "Claude Max #1",
          provider: "anthropic",
          billingKind: "subscription",
          monthlySubscriptionCostUsd: 200,
          proratedSubscriptionCostUsd: 6.67,
          costSource: "inferred",
          estimatedApiValueUsd: 42,
          projectedMonthlyApiValueUsd: 1260,
          roiMultiple: 6.3,
          netValueSavedUsd: 35.33,
          latestRemainingPercent: 55,
          minRemainingPercent: 55,
          weeklyUtilizationPercent: 45,
          resetCount: 1,
          realizedResetWastePercent: 25,
          realizedResetWasteUsd: 12,
          projectedResetWastePercent: 12,
          projectedResetWasteUsd: 5.5,
          totalTurnsObserved: 32,
          sampleCount: 3,
        },
      ],
      series: {
        quotaByPool: [
          {
            key: "claude-1",
            accountId: "claude-1",
            label: "Claude Max #1",
            provider: "anthropic",
            latestRemainingPercent: 55,
            points: [
              { ts: new Date(BASE_NOW - 4 * HOUR_MS).toISOString(), remainingPercent: 80 },
              { ts: new Date(BASE_NOW - 2 * HOUR_MS).toISOString(), remainingPercent: 68 },
              { ts: new Date(BASE_NOW).toISOString(), remainingPercent: 55 },
            ],
          },
        ],
        burnTimeline: [
          {
            ts: new Date(BASE_NOW - 4 * HOUR_MS).toISOString(),
            totalBurnUsd24h: 10,
            totalTurns24h: 8,
            activeSessions: 1,
            stalledSessions: 0,
          },
          {
            ts: new Date(BASE_NOW - 2 * HOUR_MS).toISOString(),
            totalBurnUsd24h: 28,
            totalTurns24h: 20,
            activeSessions: 2,
            stalledSessions: 0,
          },
          {
            ts: new Date(BASE_NOW).toISOString(),
            totalBurnUsd24h: 42,
            totalTurns24h: 32,
            activeSessions: 1,
            stalledSessions: 0,
          },
        ],
      },
    };

    const HISTORY_IDS = [
      "history-card",
      "history-sample-badge",
      "history-days-select",
      "history-refresh-btn",
      "history-kpi-roi",
      "history-kpi-roi-sub",
      "history-kpi-saved",
      "history-kpi-saved-sub",
      "history-kpi-util",
      "history-kpi-util-sub",
      "history-kpi-waste",
      "history-kpi-waste-sub",
      "history-sparklines",
      "history-burn-chart",
      "history-burn-meta",
      "history-hourly-chart",
      "history-peak-meta",
      "history-roi-table",
      "history-status-out",
    ];

    interface MockNode {
      id: string;
      tag: string;
      ns?: string;
      className: string;
      textContent: string;
      value: string;
      style: Record<string, string>;
      attrs: Record<string, string>;
      children: MockNode[];
      listeners: Record<string, Array<() => void>>;
      setAttribute?: (k: string, v: string) => void;
      append: (...nodes: MockNode[]) => void;
      replaceChildren: () => void;
      addEventListener: (ev: string, fn: () => void) => void;
    }

    const createDomHarness = (withSvgNs: boolean) => {
      const elements = new Map<string, MockNode>();
      const makeNode = (tag: string, id = "", ns?: string): MockNode => {
        const node: MockNode = {
          id,
          tag,
          ns,
          className: "",
          textContent: "",
          value: id === "history-days-select" ? "7" : "",
          style: {},
          attrs: {},
          children: [],
          listeners: {},
          ...(withSvgNs
            ? {
                setAttribute(k: string, v: string) {
                  this.attrs[k] = v;
                  if (k === "class") this.className = v;
                },
              }
            : {}),
          append(...nodes) {
            this.children.push(...nodes);
          },
          replaceChildren() {
            this.children = [];
          },
          addEventListener(ev, fn) {
            this.listeners[ev] = this.listeners[ev] ?? [];
            this.listeners[ev].push(fn);
          },
        };
        if (id) elements.set(id, node);
        return node;
      };
      for (const id of HISTORY_IDS) makeNode("div", id);
      return { elements, makeNode };
    };

    // Case A: Full browser SVG DOM (with createElementNS + setAttribute) + Lock Session race guard!
    const fullDom = createDomHarness(true);
    const slowFetchHolder: { resolve?: (val: unknown) => void } = {};
    const fetchedUrls: string[] = [];
    const signals: AbortSignal[] = [];

    const fullCtx = vm.createContext({
      document: {
        getElementById: (id: string) => fullDom.elements.get(id) ?? null,
        createElement: (tag: string) => fullDom.makeNode(tag),
        createElementNS: (ns: string, tag: string) => fullDom.makeNode(tag, "", ns),
      },
      fetch: (url: string, init?: { signal?: AbortSignal }) => {
        fetchedUrls.push(url);
        if (init?.signal) signals.push(init.signal);
        if (url.includes("days=30")) {
          // Slow response to test clearHistoryView() race + AbortController!
          return new Promise((resolve) => {
            slowFetchHolder.resolve = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => sampleReport,
        });
      },
      URLSearchParams,
      AbortController,
      Object,
      Array,
      String,
      Number,
      Math,
    });

    new vm.Script(script, { filename: "v12-history-full.js" }).runInContext(fullCtx);
    const ui = (
      fullCtx as {
        __headraceHistoryUi: {
          loadHistoryAnalytics: () => Promise<boolean>;
          clearHistoryView: () => void;
          renderHistoryReport: (r: unknown) => void;
        };
      }
    ).__headraceHistoryUi;

    expect(await ui.loadHistoryAnalytics()).toBe(true);
    expect(fetchedUrls[0]).toContain("/api/history?days=7");
    expect(fullDom.elements.get("history-kpi-roi")?.textContent).toBe("6.30x");
    expect(fullDom.elements.get("history-kpi-saved")?.textContent).toBe("+$35.33");
    expect(fullDom.elements.get("history-kpi-util")?.textContent).toBe("45.0%");
    expect(fullDom.elements.get("history-kpi-waste")?.textContent).toBe("$17.50");

    // Verify real SVG elements created in http://www.w3.org/2000/svg namespace
    const sparkCard = fullDom.elements.get("history-sparklines")?.children[0];
    const sparkSvg = sparkCard?.children.find((c) => c.tag === "svg");
    expect(sparkSvg?.ns).toBe("http://www.w3.org/2000/svg");
    expect(sparkSvg?.children.some((c) => c.tag === "polyline")).toBe(true);
    expect(sparkSvg?.children.some((c) => c.tag === "path")).toBe(true);
    expect(sparkSvg?.children.some((c) => c.tag === "circle")).toBe(true);

    const hourlySvg = fullDom.elements.get("history-hourly-chart")?.children[0];
    expect(hourlySvg?.ns).toBe("http://www.w3.org/2000/svg");
    expect(hourlySvg?.children.filter((c) => c.tag === "rect")).toHaveLength(24);
    expect(fullDom.elements.get("history-roi-table")?.children[0]?.tag).toBe("table");

    // Trigger slow fetch (days=30), then Lock Session via clearHistoryView() BEFORE fetch resolves!
    const daysEl = fullDom.elements.get("history-days-select");
    if (daysEl) daysEl.value = "30";
    const inflightPromise = ui.loadHistoryAnalytics();
    expect(signals[signals.length - 1]?.aborted).toBe(false);

    ui.clearHistoryView();
    expect(signals[signals.length - 1]?.aborted).toBe(true);
    expect(fullDom.elements.get("history-sample-badge")?.textContent).toBe("locked");
    expect(fullDom.elements.get("history-kpi-roi")?.textContent).toBe("—");
    expect(fullDom.elements.get("history-sparklines")?.children).toHaveLength(0);

    // Even if the slow fetch resolves AFTER lock, sequence guard drops stale payload!
    slowFetchHolder.resolve?.({
      ok: true,
      status: 200,
      json: async () => sampleReport,
    });
    expect(await inflightPromise).toBe(false);
    expect(fullDom.elements.get("history-sample-badge")?.textContent).toBe("locked");
    expect(fullDom.elements.get("history-kpi-roi")?.textContent).toBe("—");

    // Case B: Minimal v10/v11 node:vm DOM (NO createElementNS, NO setAttribute) + empty {} payload!
    const miniDom = createDomHarness(false);
    const miniCtx = vm.createContext({
      document: {
        getElementById: (id: string) => miniDom.elements.get(id) ?? null,
        createElement: (tag: string) => miniDom.makeNode(tag),
      },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
      URLSearchParams,
      AbortController,
      Object,
      Array,
      String,
      Number,
      Math,
    });
    expect(() =>
      new vm.Script(script, { filename: "v12-history-mini.js" }).runInContext(miniCtx),
    ).not.toThrow();
    const miniUi = (
      miniCtx as {
        __headraceHistoryUi: {
          loadHistoryAnalytics: () => Promise<boolean>;
          renderHistoryReport: (r: unknown) => void;
        };
      }
    ).__headraceHistoryUi;
    expect(await miniUi.loadHistoryAnalytics()).toBe(true);
    expect(() => miniUi.renderHistoryReport(sampleReport)).not.toThrow();
    expect(miniDom.elements.get("history-kpi-roi")?.textContent).toBe("6.30x");
  });
});
