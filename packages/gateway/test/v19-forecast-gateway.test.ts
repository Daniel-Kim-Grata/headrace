import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  type ForecastReport,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  appendTelemetryHistoryPoint,
  buildTelemetryHistoryPoint,
  createDemoPool,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  HEADRACE_MCP_TOOLS,
  type RunningGateway,
  renderDashboardHtml,
  startGateway,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T20:00:00.000Z");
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

function makeTelemetryFixture(): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(NOW),
    providers: [],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        model: "claude-opus-4-6",
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 600_000,
        cacheCreationTokens: 50_000,
        estimatedCostUsd: 12.5,
        turns: 15,
        windowHours: 24,
      },
    ],
    usageByRepo: [],
    totalEstimatedCostUsd: 12.5,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("v1.9.0 Pillar 1 Gateway: /api/forecast & Cockpit Forecast UI", () => {
  it("enforces Bearer auth, days=7/30/90, strict query allowlist (400 masked & scrubbed), 405+Allow, and no-store/nosniff", async () => {
    const tmpRoot = makeTempDir("headrace-v19-fc-gw-");
    const headraceHome = path.join(tmpRoot, "headrace-home");
    const fakeUserHome = path.join(tmpRoot, "Users", "zoeoperator");
    fs.mkdirSync(fakeUserHome, { recursive: true });

    const accounts = createDemoPool(NOW);
    const store = new HeadraceStore(headraceHome);
    store.initDirs();
    store.savePool(accounts);

    // Seed 3 days of telemetry history so forecast computes real burn & ROI
    for (let d = 2; d >= 0; d -= 1) {
      const pt = buildTelemetryHistoryPoint({
        accounts,
        telemetry: makeTelemetryFixture(),
        source: "auto_sync",
        nowMs: NOW - d * DAY_MS,
        homeDir: fakeUserHome,
      });
      await appendTelemetryHistoryPoint(store, pt);
    }

    const authToken = "f".repeat(64);
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome,
      setupHomeDir: fakeUserHome,
      accounts,
      authToken,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeTelemetryFixture(),
    });
    openGateways.push(gw);

    const authHeaders = { authorization: `Bearer ${authToken}` };

    // 1. Unauthorized -> 401
    const unauth = await fetch(`${gw.url}/api/forecast`);
    expect(unauth.status).toBe(401);

    // 2. Default GET /api/forecast -> 200 (days=30), SAFE_HEADERS
    const res30 = await fetch(`${gw.url}/api/forecast`, { headers: authHeaders });
    expect(res30.status).toBe(200);
    expect(res30.headers.get("cache-control")).toBe("no-store");
    expect(res30.headers.get("x-content-type-options")).toBe("nosniff");
    const body30 = (await res30.json()) as ForecastReport;
    expect(body30.schemaVersion).toBe(1);
    expect(body30.days).toBe(30);
    expect(body30.billingUnits.length).toBeGreaterThan(0);
    expect(body30.dataSources.hasHistory).toBe(true);
    expect(JSON.stringify(body30)).not.toContain("zoeoperator");

    // 3. Explicit days=7 and days=90 + direct service call
    const res7 = await fetch(`${gw.url}/api/forecast?days=7`, { headers: authHeaders });
    expect(res7.status).toBe(200);
    expect(((await res7.json()) as ForecastReport).days).toBe(7);

    const res90 = await fetch(`${gw.url}/api/forecast?days=90`, { headers: authHeaders });
    expect(res90.status).toBe(200);
    expect(((await res90.json()) as ForecastReport).days).toBe(90);

    const directReport = await gw.forecastService.getForecast({ days: 14, nowMs: NOW });
    expect(directReport.days).toBe(14);
    expect(directReport.billingUnits.length).toBeGreaterThan(0);

    // 4. Non-GET -> 405 + Allow: GET + SAFE_HEADERS
    for (const method of ["POST", "PUT", "DELETE", "PATCH"] as const) {
      const mRes = await fetch(`${gw.url}/api/forecast`, { method, headers: authHeaders });
      expect(mRes.status).toBe(405);
      expect(mRes.headers.get("allow")).toBe("GET");
      expect(mRes.headers.get("cache-control")).toBe("no-store");
      expect(mRes.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // 5. Strict query allowlist -> 400 + SAFE_HEADERS (including bare ?)
    const badQueries = [
      "?",
      "?foo=bar",
      "?DAYS=30",
      "?days=30&days=7",
      "?days=30&DAYS=7",
      "?%64ays=30&days=7",
      "?&days=30",
      "?days=30&",
      "?days=30&&days=7",
      "?days=%ZZ",
      "?%ZZ=1",
      "?__proto__=1",
      "?constructor=1",
      "?prototype=1",
      "?cwd=/etc",
      "?home=/Users/zoeoperator",
      "?path=/etc/passwd",
      "?homeDir=/tmp",
      "?workspacePath=/tmp",
      "?repoDir=/tmp",
      "?configDir=/tmp",
      "?headraceHome=/tmp",
      "?days=0",
      "?days=6",
      "?days=91",
      "?days=30.5",
      "?days=-7",
      "?days=abc",
      "?days=",
      "?days=30%20",
      "?days=+30",
      "?refresh=1",
    ];
    for (const q of badQueries) {
      const badRes = await fetch(`${gw.url}/api/forecast${q}`, { headers: authHeaders });
      expect(badRes.status, `expected 400 for query '${q}'`).toBe(400);
      expect(badRes.headers.get("cache-control")).toBe("no-store");
      expect(badRes.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // 6. Sensitive/secret/OS-username/UUID/32-hex query keys are MASKED to "supplied" & SCRUBBED in 400 errors!
    const synKeys = [
      ["hr", "secretkey1234"].join("_"),
      ["hrgw", "tok123456"].join("_"),
      ["sk", "proj", "leak12345"].join("-"),
      ["sk", "live", "leak12345"].join("_"),
      ["ghp", "SyntheticGhKey123"].join("_"),
      ["AIza", "FakeGoogleKey123"].join(""),
      ["eyJ", "hbGciOiJIUzI1NiJ9"].join(""),
      ["acct", "12345678"].join("_"),
      "zoeoperator",
      "123e4567-e89b-12d3-a456-426614174000",
      "deadbeef".repeat(4),
      "api_token",
      "access_token",
      "client_secret",
      "password",
      "api_key",
      "authorization",
      "bearer",
      "cookie",
      "credential",
      "private_key",
    ];
    for (const secretKey of synKeys) {
      const r = await fetch(`${gw.url}/api/forecast?${encodeURIComponent(secretKey)}=1`, {
        headers: authHeaders,
      });
      expect(r.status).toBe(400);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      const errBody = (await r.json()) as { error: string };
      expect(errBody.error).toContain("supplied");
      expect(errBody.error).not.toContain(secretKey);
      expect(errBody.error).not.toContain("zoeoperator");
    }

    // 7. Unknown /api/forecast/* subpaths return static 404 with SAFE_HEADERS and ZERO reflection
    const synPathSecret = ["sk", "ant", "subpathLeak9999"].join("-");
    const subpathCases: Array<{ method: "GET" | "POST" | "DELETE"; path: string }> = [
      { method: "GET", path: "/api/forecast/" },
      { method: "GET", path: "/api/forecast/extra" },
      { method: "POST", path: "/api/forecast/extra" },
      { method: "DELETE", path: `/api/forecast/${synPathSecret}/zoeoperator` },
      { method: "GET", path: `/api/forecast/${synPathSecret}/zoeoperator` },
    ];
    for (const tc of subpathCases) {
      const subRes = await fetch(`${gw.url}${tc.path}`, {
        method: tc.method,
        headers: authHeaders,
      });
      expect(subRes.status, `${tc.method} ${tc.path}`).toBe(404);
      expect(subRes.headers.get("cache-control")).toBe("no-store");
      expect(subRes.headers.get("x-content-type-options")).toBe("nosniff");
      const subText = await subRes.text();
      expect(JSON.parse(subText)).toEqual({ error: "Forecast endpoint not found." });
      expect(subText).not.toContain("extra");
      expect(subText).not.toContain(synPathSecret);
      expect(subText).not.toContain("zoeoperator");
    }
  });

  it("degrades gracefully when local telemetry backend throws", async () => {
    const tmpRoot = makeTempDir("headrace-v19-fc-degrade-");
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: path.join(tmpRoot, "headrace-home"),
      setupHomeDir: tmpRoot,
      accounts: createDemoPool(NOW),
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => {
        throw new Error("Simulated local telemetry offline");
      },
    });
    openGateways.push(gw);

    const res = await fetch(`${gw.url}/api/forecast?days=30`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = (await res.json()) as ForecastReport;
    expect(body.schemaVersion).toBe(1);
    expect(body.dataSources.hasLiveTelemetry).toBe(false);
    expect(body.billingUnits.length).toBeGreaterThan(0);
  });

  it("wires full renderDashboardHtml() in node:vm across boot, days selector, out-of-order race, Lock Session abort, 401 expiry, non-401 degradation, and zero forbidden APIs", async () => {
    const html = renderDashboardHtml();
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();

    // 1. Static security invariants: ZERO forbidden DOM/JS APIs anywhere in rendered HTML/CSS/JS
    const forbiddenTokens = [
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
    ];
    for (const tok of forbiddenTokens) {
      expect(html, `rendered dashboard must not contain forbidden API '${tok}'`).not.toContain(tok);
    }

    // 2. DOM ordering & 26-Tool MCP invariance
    expect(HEADRACE_MCP_TOOLS).toHaveLength(26);
    expect(html).toContain("26-Tool MCP");
    const effIdx = html.indexOf('id="usage-efficiency-section"');
    const fcIdx = html.indexOf('id="usage-forecast-section"');
    const swarmIdx = html.indexOf('id="swarm-card"');
    expect(effIdx).toBeGreaterThan(0);
    expect(fcIdx).toBeGreaterThan(effIdx);
    expect(swarmIdx).toBeGreaterThan(fcIdx);

    expect(html).toContain('id="forecast-days-select"');
    expect(html).toContain('<option value="7">7d</option>');
    expect(html).toContain('<option value="30" selected>30d</option>');
    expect(html).toContain('<option value="90">90d</option>');
    expect(html).toContain(".forecast-kpis");
    expect(html).toContain(".table-scroll");
    expect(html).toContain("@media (max-width: 720px)");

    expect(() => new vm.Script(inlineScript)).not.toThrow();

    interface MockEl {
      id: string;
      tag: string;
      tagName: string;
      type: string;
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

    interface ForecastUiHandle {
      loadForecast: (daysOpt?: number) => Promise<unknown>;
      renderForecast: (report: unknown, fallbackDays?: number) => void;
      clearForecastView: () => void;
    }

    function createCockpitVm(
      mockFetch: (input: string | URL, init?: RequestInit) => Promise<unknown>,
      opts?: { omitUrlSearchParams?: boolean },
    ) {
      const elements = new Map<string, MockEl>();
      const makeEl = (tag = "div", id = ""): MockEl => {
        const node: MockEl = {
          id,
          tag,
          tagName: tag.toUpperCase(),
          type: "",
          className: "",
          title: "",
          value: id === "forecast-days-select" ? "30" : "",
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
      const collectText = (node: MockEl): string =>
        [node.textContent, ...node.children.map(collectText)].filter(Boolean).join(" ");
      const collectTags = (node: MockEl): string[] => [
        node.tag.toLowerCase(),
        ...node.children.flatMap(collectTags),
      ];

      const sandbox: Record<string, unknown> = {
        document: {
          getElementById: getEl,
          createElement: (tag: string) => makeEl(tag),
          createElementNS: (_ns: string, tag: string) => makeEl(tag),
          body: makeEl("body", "body"),
          addEventListener() {},
        },
        window: { location: { origin: "http://127.0.0.1:7842" } },
        navigator: {},
        fetch: mockFetch,
        AbortController,
        TextDecoder,
        URL,
        Headers,
        Map,
        Set,
        setTimeout,
        clearTimeout,
        console,
      };
      if (!opts?.omitUrlSearchParams) {
        sandbox.URLSearchParams = URLSearchParams;
      }

      const ctx = vm.createContext(sandbox);
      vm.runInContext(inlineScript, ctx);
      const forecastUi = (ctx as unknown as { __headraceForecastUi: ForecastUiHandle })
        .__headraceForecastUi;
      return { ctx, getEl, collectText, collectTags, forecastUi };
    }

    const okJson = (payload: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(),
      json: async () => payload,
    });

    const sampleForecast = (days: number, labelTag: string): ForecastReport => ({
      schemaVersion: 1,
      capturedAt: iso(NOW),
      days,
      historySampleCount: 12,
      observedDays: 7,
      dataSources: {
        hasHistory: true,
        hasLiveTelemetry: true,
        hasRunway: true,
        accountCount: 1,
      },
      totals: {
        billingUnitCount: 1,
        paidSubscriptionCount: 1,
        monthlySubscriptionCostUsd: 200,
        observedApiValue7dUsd: 105,
        observedApiValue30dUsd: 105,
        observedApiValueHorizonUsd: 105,
        projectedMonthlyApiValueUsd: 450,
        projectedHorizonApiValueUsd: days * 15,
        blendedRoiMultiple7d: 2.25,
        blendedRoiMultiple30d: 2.25,
        netMonthlyValueUsd: 250,
        projectedRolloverWasteUsd: 14,
        avgRemainingPercent: 55,
        tierStatusCounts: {
          right_sized: 1,
          under_utilized: 0,
          idle: 0,
          over_saturated: 0,
          payg: 0,
          local_free: 0,
          insufficient_data: 0,
        },
      },
      billingUnits: [
        {
          billingUnitKey: "account:claude-max",
          label: labelTag,
          provider: "anthropic",
          accountIds: ["claude-max"],
          poolIds: [],
          planName: "Claude Max 20x",
          billingKind: "subscription",
          monthlyCostUsd: 200,
          costSource: "inferred",
          health: "healthy",
          observedDays7d: 7,
          observedDays30d: 7,
          observedDaysHorizon: 7,
          observedApiValue7dUsd: 105,
          observedApiValue30dUsd: 105,
          observedApiValueHorizonUsd: 105,
          dailyBurn7dUsd: 15,
          dailyBurn30dUsd: 15,
          dailyBurnHorizonUsd: 15,
          projectedMonthlyApiValueUsd: 450,
          projectedHorizonApiValueUsd: days * 15,
          burnTrend: "steady",
          remainingPercent: 55,
          burnRatePctPerDay: 12,
          exhaustionEtaHours: 110,
          hoursUntilReset: 48,
          projectedRolloverWastePct: 30,
          projectedRolloverWasteUsd: 14,
          roiMultiple7d: 2.25,
          roiMultiple30d: 2.25,
          netMonthlyValueUsd: 250,
          tierStatus: "right_sized",
          sampleCount: 12,
          turnsObserved: 80,
        },
      ],
      recommendations: [
        {
          code: "right_sized_summary",
          severity: "info",
          title: "Subscription tier sizing summary",
          message: `All 1 paid subscription is right-sized (${labelTag}).`,
          commandHint: "headrace autopilot status",
        },
      ],
    });

    const basePoolPayload = {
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
    };

    const defaultFallbackResponse = () =>
      okJson({
        windowHours: 24,
        totals: {
          totalLocalTokens: 100_000,
          localEstimatedCostUsd: 1.2,
          estimatedRescuedSpilloverUsd: 0.4,
          estimatedAvoidedPaygUsd: 0.8,
        },
        byModel: [],
        byRepo: [],
        activeSessions: [],
        stalledSessions: [],
        runway: { entries: [], summary: {} },
        checks: [],
        providers: [],
        runs: [],
        records: [],
        entries: [],
        usageByModel: [],
        explanation: "ok",
        rankedCandidates: [],
        disqualified: [],
        packName: "Backend",
        packId: "backend-cicd",
        inventory: { hasCrossFamilyDiversity: true },
        nodes: [],
      });

    // A. Boot + days selector change + HTML injection safety + omit URLSearchParams fallback
    const seenForecastUrls: string[] = [];
    const xssCanary = "<img src=x onerror=alert(1)>";
    const hBoot = createCockpitVm(
      async (input) => {
        const u = String(input);
        if (u.startsWith("/api/alerts/events")) return okJson({}, 503);
        if (u === "/api/pool/status") return okJson(basePoolPayload);
        if (u.startsWith("/api/forecast")) {
          seenForecastUrls.push(u);
          const days = u.includes("days=90") ? 90 : u.includes("days=7") ? 7 : 30;
          return okJson(sampleForecast(days, `Claude-${days}d-${xssCanary}`));
        }
        return defaultFallbackResponse();
      },
      { omitUrlSearchParams: true },
    );

    await new Promise((r) => setTimeout(r, 40));
    expect(seenForecastUrls).toContain("/api/forecast?days=30");

    const wrap = hBoot.getEl("forecast-summary-wrap");
    const bootText = hBoot.collectText(wrap);
    expect(bootText).toContain("30d Proj. API Value");
    expect(bootText).toContain("Monthly Sub Cost");
    expect(bootText).toContain("Blended ROI");
    expect(bootText).toContain("Proj. Rollover Waste");
    expect(bootText).toContain("2.25x");
    expect(bootText).toContain("right_sized");
    expect(bootText).toContain("headrace autopilot status");
    // HTML canary rendered via textContent ONLY — zero <img> elements created!
    expect(bootText).toContain(xssCanary);
    expect(hBoot.collectTags(wrap)).not.toContain("img");
    expect(hBoot.collectTags(wrap)).toContain("table");

    // Change #forecast-days-select to 90 -> fires /api/forecast?days=90
    const sel = hBoot.getEl("forecast-days-select");
    sel.value = "90";
    sel.listeners.change?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    expect(seenForecastUrls).toContain("/api/forecast?days=90");
    expect(hBoot.collectText(wrap)).toContain("Claude-90d");

    // B. Out-of-order race: slow days=7 superseded by fast days=90 -> slow aborted & ignored
    const held: Array<{ signal?: AbortSignal; resolve: (val: unknown) => void }> = [];
    let holdNext = false;
    const hRace = createCockpitVm(async (input, init) => {
      const u = String(input);
      if (u.startsWith("/api/alerts/events")) return okJson({}, 503);
      if (u === "/api/pool/status") return okJson(basePoolPayload);
      if (u.startsWith("/api/forecast") && holdNext) {
        return new Promise((resolve) => {
          held.push({ signal: init?.signal ?? undefined, resolve });
        });
      }
      if (u.startsWith("/api/forecast")) {
        return okJson(sampleForecast(90, "FRESH-90D-WINNER"));
      }
      return defaultFallbackResponse();
    });
    await new Promise((r) => setTimeout(r, 40));

    holdNext = true;
    const pSlow = hRace.forecastUi.loadForecast(7);
    expect(held).toHaveLength(1);
    expect(held[0]?.signal?.aborted).toBe(false);

    holdNext = false;
    await hRace.forecastUi.loadForecast(90);
    expect(held[0]?.signal?.aborted).toBe(true);
    expect(hRace.collectText(hRace.getEl("forecast-summary-wrap"))).toContain("FRESH-90D-WINNER");

    // Stale request resolves late -> MUST NOT overwrite DOM
    held[0]?.resolve(okJson(sampleForecast(7, "STALE-7D-OVERWRITE")));
    await pSlow;
    const afterRaceText = hRace.collectText(hRace.getEl("forecast-summary-wrap"));
    expect(afterRaceText).toContain("FRESH-90D-WINNER");
    expect(afterRaceText).not.toContain("STALE-7D-OVERWRITE");

    // C. Lock Session race: clearForecastView aborts in-flight fetch & ignores late 200 and late 401
    for (const lateStatus of [200, 401] as const) {
      const lockHeld: Array<{ signal?: AbortSignal; resolve: (val: unknown) => void }> = [];
      let lockHold = false;
      const hLock = createCockpitVm(async (input, init) => {
        const u = String(input);
        if (u.startsWith("/api/alerts/events")) return okJson({}, 503);
        if (u === "/api/pool/status") return okJson(basePoolPayload);
        if (u.startsWith("/api/forecast") && lockHold) {
          return new Promise((resolve) => {
            lockHeld.push({ signal: init?.signal ?? undefined, resolve });
          });
        }
        return defaultFallbackResponse();
      });
      await new Promise((r) => setTimeout(r, 40));

      lockHold = true;
      const pPreLock = hLock.forecastUi.loadForecast(30);
      expect(lockHeld).toHaveLength(1);

      // Trigger full Lock Session via lock button click (which calls clearDashboardDataViews -> clearForecastView)
      const lockBtn = hLock.getEl("lock-gateway-btn");
      expect(lockBtn.listeners.click?.length ?? 0).toBeGreaterThan(0);
      lockBtn.listeners.click?.[0]?.({});
      expect(lockHeld[0]?.signal?.aborted).toBe(true);
      expect(hLock.getEl("forecast-summary-wrap").children).toHaveLength(0);

      lockHeld[0]?.resolve(
        lateStatus === 200
          ? okJson(sampleForecast(30, "PRELOCK-GHOST-LEAK"))
          : okJson({ error: "Unauthorized" }, 401),
      );
      await pPreLock;
      expect(hLock.collectText(hLock.getEl("forecast-summary-wrap"))).not.toContain(
        "PRELOCK-GHOST-LEAK",
      );
      if (lateStatus === 401) {
        expect(hLock.getEl("auth-banner-msg").textContent).toContain("Dashboard locked");
        expect(hLock.getEl("auth-banner-msg").textContent).not.toContain("HTTP 401");
      }
    }

    // D. Active session 401 -> handleAuthExpired() shows auth banner; non-401 (503) degrades gracefully WITHOUT locking!
    let fcStatus = 503;
    const hErr = createCockpitVm(async (input) => {
      const u = String(input);
      if (u.startsWith("/api/alerts/events")) return okJson({}, 503);
      if (u === "/api/pool/status") return okJson(basePoolPayload);
      if (u.startsWith("/api/forecast")) {
        return okJson(
          { error: fcStatus === 401 ? "Unauthorized" : "Forecast backend busy" },
          fcStatus,
        );
      }
      return defaultFallbackResponse();
    });
    await new Promise((r) => setTimeout(r, 40));

    // Non-401 -> graceful degradation in #forecast-summary-wrap WITHOUT locking session or showing unlock row
    await hErr.forecastUi.loadForecast(30);
    expect(hErr.collectText(hErr.getEl("forecast-summary-wrap"))).toContain(
      "Forecast telemetry unavailable:",
    );
    expect(hErr.collectText(hErr.getEl("forecast-summary-wrap"))).toContain(
      "Forecast backend busy",
    );
    expect(hErr.getEl("auth-unlock-row").style.display).not.toBe("flex");
    expect(hErr.getEl("auth-banner-msg").textContent).not.toContain("HTTP 401");

    // Active 401 -> calls handleAuthExpired() -> shows unlock row with HTTP 401 message & clears forecast wrap
    fcStatus = 401;
    await hErr.forecastUi.loadForecast(30);
    expect(hErr.getEl("auth-banner").style.display).toBe("block");
    expect(hErr.getEl("auth-unlock-row").style.display).toBe("flex");
    expect(hErr.getEl("auth-banner-msg").textContent).toContain("HTTP 401");
    expect(hErr.getEl("forecast-summary-wrap").children).toHaveLength(0);
  });
});
