import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { type EfficiencyReport, type LocalTelemetrySnapshot, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  HEADRACE_MCP_TOOLS,
  type RunningGateway,
  renderDashboardHtml,
  startGateway,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T20:00:00.000Z");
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

function makeTelemetryFixture(windowHours = 24): LocalTelemetrySnapshot {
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
        cacheReadTokens: 900_000,
        cacheCreationTokens: 50_000,
        estimatedCostUsd: 3.1,
        turns: 10,
        windowHours,
      },
      {
        provider: "openai",
        accountLabel: "Codex Pro",
        model: "gpt-5.3-codex",
        inputTokens: 400_000,
        outputTokens: 40_000,
        cacheReadTokens: 50_000,
        cacheCreationTokens: 50_000,
        estimatedCostUsd: 2.5,
        turns: 6,
        windowHours,
      },
    ],
    usageByRepo: [
      {
        repo: "/Users/alice/projects/headrace",
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 900_000,
        cacheCreationTokens: 50_000,
        totalTokens: 1_070_000,
        estimatedCostUsd: 3.1,
        turns: 10,
        sessions: 2,
        activeSessions: 1,
        stalledSessions: 0,
        providers: ["anthropic", "openai"],
        topModels: ["claude-opus-4-6", "gpt-5.3-codex"],
        byProvider: [],
      },
    ],
    totalEstimatedCostUsd: 5.6,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("v1.7.0 Pillar 3 Gateway: /api/efficiency, Live Sticky Routing & Cockpit UI", () => {
  it("enforces Bearer auth, strict query allowlist (400), method allowlist (405+Allow), no-store/nosniff, refresh & windowHours", async () => {
    const tmpRoot = makeTempDir("headrace-v17-eff-gw-");
    const authToken = "c".repeat(64);
    const observedCalls: Array<{ windowHours?: number }> = [];

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: path.join(tmpRoot, "headrace-home"),
      setupHomeDir: tmpRoot,
      accounts: createDemoPool(NOW),
      authToken,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async (opts) => {
        observedCalls.push({ windowHours: opts?.windowHours });
        return makeTelemetryFixture(opts?.windowHours ?? 24);
      },
    });
    openGateways.push(gw);

    const authHeaders = { authorization: `Bearer ${authToken}` };

    // 1. Unauthorized -> 401
    const unauth = await fetch(`${gw.url}/api/efficiency`);
    expect(unauth.status).toBe(401);

    // 2. Default GET /api/efficiency -> 200 with no-store & nosniff & zero host paths
    const res1 = await fetch(`${gw.url}/api/efficiency`, { headers: authHeaders });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("cache-control")).toBe("no-store");
    expect(res1.headers.get("x-content-type-options")).toBe("nosniff");
    const body1 = (await res1.json()) as EfficiencyReport;
    expect(body1.schemaVersion).toBe(1);
    expect(body1.hours).toBe(24);
    expect(body1.totals.turns).toBe(16);
    expect(body1.byTool.map((t) => t.key)).toEqual(["claude", "codex"]);
    expect(JSON.stringify(body1)).not.toContain("/Users/alice");
    expect(observedCalls).toHaveLength(1);

    // 3. Cached default 24h vs refresh=1 vs hours=168
    const resCached = await fetch(`${gw.url}/api/efficiency?hours=24&refresh=0`, {
      headers: authHeaders,
    });
    expect(resCached.status).toBe(200);
    expect(observedCalls).toHaveLength(1);

    const resRefresh = await fetch(`${gw.url}/api/efficiency?hours=24&refresh=1`, {
      headers: authHeaders,
    });
    expect(resRefresh.status).toBe(200);
    expect(observedCalls).toHaveLength(2);

    const resWeek = await fetch(`${gw.url}/api/efficiency?hours=168&refresh=false`, {
      headers: authHeaders,
    });
    expect(resWeek.status).toBe(200);
    const bodyWeek = (await resWeek.json()) as EfficiencyReport;
    expect(bodyWeek.hours).toBe(168);
    expect(observedCalls).toHaveLength(3);
    expect(observedCalls[2]?.windowHours).toBe(168);

    // 4. Non-GET -> 405 + Allow: GET + no-store + nosniff
    for (const method of ["POST", "PUT", "DELETE", "PATCH"] as const) {
      const mRes = await fetch(`${gw.url}/api/efficiency`, {
        method,
        headers: authHeaders,
      });
      expect(mRes.status).toBe(405);
      expect(mRes.headers.get("allow")).toBe("GET");
      expect(mRes.headers.get("cache-control")).toBe("no-store");
      expect(mRes.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // 5. Strict query allowlist rejections -> 400 + no-store + nosniff
    const badQueries = [
      "?",
      "?foo=bar",
      "?HOURS=24",
      "?hours=24&hours=48",
      "?hours=24&HOURS=168",
      "?%68ours=24&hours=48",
      "?&hours=24",
      "?hours=24&",
      "?hours=24&&refresh=1",
      "?hours=%ZZ",
      "?%ZZ=1",
      "?__proto__=1",
      "?constructor=1",
      "?prototype=1",
      "?cwd=/etc",
      "?home=/Users/alice",
      "?path=/etc/passwd",
      "?homeDir=/tmp",
      "?workspacePath=/tmp",
      "?repoDir=/tmp",
      "?configDir=/tmp",
      "?headraceHome=/tmp",
      "?hours=0",
      "?hours=721",
      "?hours=24.5",
      "?hours=-1",
      "?hours=abc",
      "?hours=",
      "?hours=24%20",
      "?hours=+24",
      "?refresh=yes",
      "?refresh=2",
      "?refresh=",
    ];
    for (const q of badQueries) {
      const badRes = await fetch(`${gw.url}/api/efficiency${q}`, { headers: authHeaders });
      expect(badRes.status, `expected 400 for query '${q}'`).toBe(400);
      expect(badRes.headers.get("cache-control")).toBe("no-store");
      expect(badRes.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("tracks live sticky routing hits and failover switches via /v1/chat/completions without leaking raw sessionId", async () => {
    const tmpRoot = makeTempDir("headrace-v17-eff-sticky-");
    const mock = new MockProviderAdapter();
    const accounts = createDemoPool(NOW);

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: path.join(tmpRoot, "headrace-home"),
      setupHomeDir: tmpRoot,
      accounts,
      adapters: new AdapterRegistry([mock]),
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => {
        throw new Error("Simulated telemetry backend offline");
      },
    });
    openGateways.push(gw);

    const rawSessionId = "secret-session-alpha-998877";
    const postChat = () =>
      fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-session-id": rawSessionId,
          "x-headrace-task-class": "backend_implementation",
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "Write an idempotent SQL migration." }],
        }),
      });

    // Turn 1: new sticky session
    const r1 = await postChat();
    expect(r1.status).toBe(200);
    const firstAccountId = r1.headers.get("x-headrace-account") ?? "";
    expect(firstAccountId).toBeTruthy();

    // Turn 2: sticky hit on the exact same account
    const r2 = await postChat();
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-headrace-account")).toBe(firstAccountId);

    // Inject 429 burst fault on firstAccountId -> Turn 3 forces failover sticky switch
    const firstAccount = accounts.find((a) => a.id === firstAccountId);
    expect(firstAccount).toBeDefined();
    mock.injectFault(firstAccountId, {
      provider: firstAccount?.provider ?? "openai",
      httpStatus: 429,
      message: "5h rolling burst window exhausted",
      retryAfterMs: 900_000,
    });

    const r3 = await postChat();
    expect(r3.status).toBe(200);
    const switchedAccountId = r3.headers.get("x-headrace-account") ?? "";
    expect(switchedAccountId).toBeTruthy();
    expect(switchedAccountId).not.toBe(firstAccountId);

    // GET /api/efficiency succeeds gracefully even when local telemetry throws,
    // reporting live sticky counters, switch hotspot, ledger tokens, and ZERO raw sessionId!
    const effRes = await fetch(`${gw.url}/api/efficiency?hours=24`);
    expect(effRes.status).toBe(200);
    expect(effRes.headers.get("cache-control")).toBe("no-store");
    expect(effRes.headers.get("x-content-type-options")).toBe("nosniff");

    const eff = (await effRes.json()) as EfficiencyReport;
    expect(eff.stickyRouting).toEqual({
      trackedSessions: 1,
      evaluatedRequests: 3,
      stickyHits: 1,
      stickySwitches: 1,
      newSessions: 1,
      hitRate: 0.5,
      hitRatePct: 50,
      source: "gateway_live",
    });
    expect(eff.totals.ledgerRoutedTokens).toBeGreaterThan(0);
    expect(eff.hotspots.some((h) => h.kind === "sticky_switch" && h.switches === 1)).toBe(true);
    expect(JSON.stringify(eff)).not.toContain(rawSessionId);
  });

  it("satisfies Cockpit HTML/CSS/DOM security invariants and defeats out-of-order races, Lock Session races, 401 expiry, and HTML injection in node:vm", async () => {
    const html = renderDashboardHtml();
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();

    // 1. Static invariants: ZERO forbidden DOM/JS APIs in rendered dashboard HTML & JS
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
      "classList",
    ];
    for (const tok of forbiddenTokens) {
      expect(html, `rendered dashboard must not contain forbidden API '${tok}'`).not.toContain(tok);
    }

    // 2. Preserves 26-Tool MCP pill, exact 26-tool MCP contract, #sessions-filter-bar before
    //    #active-sessions-list, and #usage-efficiency-section inside #usage-card directly after #usage-repos-section
    expect(HEADRACE_MCP_TOOLS).toHaveLength(26);
    expect(html).toContain("26-Tool MCP");
    const filterIdx = html.indexOf('id="sessions-filter-bar"');
    const activeListIdx = html.indexOf('id="active-sessions-list"');
    const reposIdx = html.indexOf('id="usage-repos-section"');
    const effIdx = html.indexOf('id="usage-efficiency-section"');
    const swarmCardIdx = html.indexOf('id="swarm-card"');
    expect(filterIdx).toBeGreaterThan(0);
    expect(activeListIdx).toBeGreaterThan(filterIdx);
    expect(reposIdx).toBeGreaterThan(activeListIdx);
    expect(effIdx).toBeGreaterThan(reposIdx);
    expect(swarmCardIdx).toBeGreaterThan(effIdx);

    // Responsive CSS invariants
    expect(html).toContain("repeat(auto-fit, minmax(170px, 1fr))");
    expect(html).toContain(".table-scroll");
    expect(html).toContain("@media (max-width: 720px)");

    // Syntax check via node:vm Script compilation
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

    interface EfficiencyUiHandle {
      loadEfficiency: (windowHours?: number, forceRefresh?: boolean) => Promise<unknown>;
      renderEfficiency: (report: unknown, fallbackHours?: number) => void;
      clearEfficiencyView: () => void;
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
      const effUi = (ctx as unknown as { __headraceEfficiencyUi: EfficiencyUiHandle })
        .__headraceEfficiencyUi;
      return { ctx, getEl, collectText, collectTags, effUi };
    }

    const okJson = (payload: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(),
      json: async () => payload,
    });

    const basePoolPayload = {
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
      poolAdminMode: "open_loopback",
    };

    const sampleEfficiency = (hours: number, tag: string): EfficiencyReport => ({
      schemaVersion: 1,
      capturedAt: iso(NOW),
      hours,
      totals: {
        turns: 10,
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 900_000,
        cacheCreationTokens: 50_000,
        totalPromptInputTokens: 1_050_000,
        cacheHitRatio: 0.8571,
        cacheHitPct: 85.71,
        grossCacheSavingsUsd: 14.625,
        cacheCreationOverheadUsd: 0.3125,
        netCacheSavingsUsd: 14.3125,
        uncachedInputCostUsd: 1.875,
        estimatedUncachedWasteUsd: 0,
        ledgerRoutedTokens: 0,
        ledgerAvoidedPaygUsd: 0,
      },
      byTool: [
        {
          key: "claude",
          provider: "anthropic",
          turns: 10,
          inputTokens: 100_000,
          outputTokens: 20_000,
          cacheReadTokens: 900_000,
          cacheCreationTokens: 50_000,
          totalPromptInputTokens: 1_050_000,
          cacheHitRatio: 0.8571,
          cacheHitPct: 85.71,
          grossCacheSavingsUsd: 14.625,
          cacheCreationOverheadUsd: 0.3125,
          netCacheSavingsUsd: 14.3125,
          uncachedInputCostUsd: 1.875,
          estimatedUncachedWasteUsd: 0,
        },
      ],
      byModel: [
        {
          key: tag,
          provider: "anthropic",
          turns: 10,
          inputTokens: 100_000,
          outputTokens: 20_000,
          cacheReadTokens: 900_000,
          cacheCreationTokens: 50_000,
          totalPromptInputTokens: 1_050_000,
          cacheHitRatio: 0.8571,
          cacheHitPct: 85.71,
          grossCacheSavingsUsd: 14.625,
          cacheCreationOverheadUsd: 0.3125,
          netCacheSavingsUsd: 14.3125,
          uncachedInputCostUsd: 1.875,
          estimatedUncachedWasteUsd: 0,
        },
      ],
      stickyRouting: {
        trackedSessions: 2,
        evaluatedRequests: 5,
        stickyHits: 4,
        stickySwitches: 1,
        newSessions: 0,
        hitRate: 0.8,
        hitRatePct: 80,
        source: "gateway_live",
      },
      hotspots: [
        {
          label: tag,
          kind: "sticky_switch",
          switches: 1,
          turns: 5,
          cacheHitPct: 85.71,
          providers: ["anthropic"],
          detail: `Hotspot detail for ${tag}`,
        },
      ],
      advisories: [
        {
          code: "cache_savings_healthy",
          severity: "info",
          message: `Advisory for ${tag}`,
        },
      ],
    });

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

    // --- Race Test A: Out-of-order loadEfficiency abort & stale-response defeat ---
    {
      const heldEff: Array<{
        url: string;
        signal?: AbortSignal;
        resolve: (resp: unknown) => void;
      }> = [];
      let holdEff = false;
      let nextEffPayload = sampleEfficiency(24, "boot-model");

      const harness = createCockpitVm((input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url.startsWith("/api/efficiency")) {
          if (holdEff) {
            return new Promise((resolve) => {
              heldEff.push({ url, signal: init?.signal ?? undefined, resolve });
            });
          }
          return Promise.resolve(okJson(nextEffPayload));
        }
        return Promise.resolve(defaultFallbackResponse());
      });

      await new Promise((r) => setTimeout(r, 40));
      const wrap = harness.getEl("efficiency-summary-wrap");
      expect(harness.collectText(wrap)).toContain("boot-model");
      expect(harness.collectText(wrap)).toContain("85.7%");

      // Launch slow request #1 (hours=168), then fast request #2 (hours=24)
      holdEff = true;
      const pSlow = harness.effUi.loadEfficiency(168, false);
      expect(heldEff).toHaveLength(1);
      expect(heldEff[0]?.url).toBe("/api/efficiency?hours=168");
      expect(heldEff[0]?.signal?.aborted).toBe(false);

      holdEff = false;
      nextEffPayload = sampleEfficiency(24, "fresh-winner-24h");
      await harness.effUi.loadEfficiency(24, true);

      expect(heldEff[0]?.signal?.aborted).toBe(true);
      expect(harness.collectText(wrap)).toContain("fresh-winner-24h");

      // Late resolution of stale #1 MUST NOT overwrite DOM!
      heldEff[0]?.resolve(okJson(sampleEfficiency(168, "STALE-168H-OVERWRITE")));
      await pSlow;
      await new Promise((r) => setTimeout(r, 15));
      expect(harness.collectText(wrap)).toContain("fresh-winner-24h");
      expect(harness.collectText(wrap)).not.toContain("STALE-168H-OVERWRITE");
    }

    // --- Race Test B: End-to-end #lock-gateway-btn -> lockDashboard() -> clearEfficiencyView() against pre-lock 200 and 401 ---
    for (const preLockStatus of [200, 401] as const) {
      const heldPreLock: Array<{ signal?: AbortSignal; resolve: (resp: unknown) => void }> = [];
      let holdEff = false;

      const harness = createCockpitVm((input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url.startsWith("/api/efficiency")) {
          if (holdEff) {
            return new Promise((resolve) => {
              heldPreLock.push({ signal: init?.signal ?? undefined, resolve });
            });
          }
          return Promise.resolve(okJson(sampleEfficiency(24, "unlocked-model")));
        }
        return Promise.resolve(defaultFallbackResponse());
      });

      await new Promise((r) => setTimeout(r, 40));
      const wrap = harness.getEl("efficiency-summary-wrap");
      expect(harness.collectText(wrap)).toContain("unlocked-model");

      // Start in-flight /api/efficiency BEFORE clicking Lock Session
      holdEff = true;
      const pPreLock = harness.effUi.loadEfficiency(168, false);
      expect(heldPreLock).toHaveLength(1);
      expect(heldPreLock[0]?.signal?.aborted).toBe(false);

      // End-to-end click on #lock-gateway-btn -> lockDashboard() -> sessionSeq++ -> clearEfficiencyView()
      harness.getEl("lock-gateway-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 15));

      expect(heldPreLock[0]?.signal?.aborted).toBe(true);
      expect(wrap.children).toHaveLength(0);
      expect(harness.getEl("auth-banner-msg").textContent).toContain("Dashboard locked.");

      // Resolve pre-lock request with 200 or 401 -> MUST be completely ignored!
      if (preLockStatus === 200) {
        heldPreLock[0]?.resolve(okJson(sampleEfficiency(168, "PRELOCK-200-LEAK")));
      } else {
        heldPreLock[0]?.resolve(okJson({ error: "Unauthorized" }, 401));
      }
      await pPreLock;
      await new Promise((r) => setTimeout(r, 20));

      expect(wrap.children).toHaveLength(0);
      expect(harness.collectText(wrap)).not.toContain("PRELOCK-200-LEAK");
      expect(harness.getEl("auth-banner-msg").textContent).toContain("Dashboard locked.");
      expect(harness.getEl("auth-banner-msg").textContent).not.toContain("HTTP 401");
    }

    // --- Race Test C: Active session 401 from /api/efficiency calls handleAuthExpired() ---
    {
      let effReturn401 = false;
      const harness = createCockpitVm((input) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url.startsWith("/api/efficiency")) {
          if (effReturn401) return Promise.resolve(okJson({ error: "Unauthorized" }, 401));
          return Promise.resolve(okJson(sampleEfficiency(24, "active-ok")));
        }
        return Promise.resolve(defaultFallbackResponse());
      });

      await new Promise((r) => setTimeout(r, 40));
      effReturn401 = true;
      await harness.effUi.loadEfficiency(24, true);
      expect(harness.getEl("auth-banner").style.display).toBe("block");
      expect(harness.getEl("auth-banner-msg").textContent).toContain("HTTP 401");
      expect(harness.getEl("efficiency-summary-wrap").children).toHaveLength(0);
    }

    // --- Test D: HTML-injection canary rendered strictly via textContent + URLSearchParams fallback ---
    {
      const canary = "<img src=x onerror=alert(1)>";
      const requestedUrls: string[] = [];
      const harness = createCockpitVm(
        (input) => {
          const url = String(input);
          if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
          if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
          if (url.startsWith("/api/efficiency")) {
            requestedUrls.push(url);
            return Promise.resolve(okJson(sampleEfficiency(24, canary)));
          }
          return Promise.resolve(defaultFallbackResponse());
        },
        { omitUrlSearchParams: true },
      );

      await new Promise((r) => setTimeout(r, 40));
      const wrap = harness.getEl("efficiency-summary-wrap");
      const tags = harness.collectTags(wrap);
      expect(tags).not.toContain("img");
      expect(tags).not.toContain("script");
      expect(harness.collectText(wrap)).toContain(canary);
      expect(requestedUrls).toEqual(["/api/efficiency?hours=24"]);
    }

    // --- Test E: Non-401 loadUsageRadar() HTTP 500 failure calls clearEfficiencyView(), clearing
    //             #efficiency-summary-wrap AND aborting/invalidating an in-flight /api/efficiency fetch
    //             so a late 200 cannot overwrite the errored card ---
    {
      const heldEff: Array<{
        url: string;
        signal?: AbortSignal;
        resolve: (resp: unknown) => void;
      }> = [];
      let holdEff = false;
      let usageFail500 = false;

      const harness = createCockpitVm((input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url.startsWith("/api/usage")) {
          if (usageFail500) {
            return Promise.resolve(okJson({ error: "Usage collector failed" }, 500));
          }
          return Promise.resolve(defaultFallbackResponse());
        }
        if (url.startsWith("/api/efficiency")) {
          if (holdEff) {
            return new Promise((resolve) => {
              heldEff.push({ url, signal: init?.signal ?? undefined, resolve });
            });
          }
          return Promise.resolve(okJson(sampleEfficiency(24, "pre-error-model")));
        }
        return Promise.resolve(defaultFallbackResponse());
      });

      await new Promise((r) => setTimeout(r, 40));
      const wrap = harness.getEl("efficiency-summary-wrap");
      expect(harness.collectText(wrap)).toContain("pre-error-model");

      // Launch an in-flight /api/efficiency fetch before triggering failing loadUsageRadar()
      holdEff = true;
      const pInFlight = harness.effUi.loadEfficiency(168, false);
      expect(heldEff).toHaveLength(1);
      expect(heldEff[0]?.signal?.aborted).toBe(false);

      // Fail /api/usage with HTTP 500 via end-to-end #refresh-usage-btn click
      usageFail500 = true;
      harness.getEl("refresh-usage-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 35));

      expect(heldEff[0]?.signal?.aborted).toBe(true);
      expect(wrap.children).toHaveLength(0);
      expect(harness.collectText(harness.getEl("usage-table-wrap"))).toContain(
        "Usage unavailable: Usage collector failed",
      );
      expect(harness.getEl("auth-banner-msg").textContent).not.toContain("HTTP 401");

      // Resolve the aborted in-flight /api/efficiency fetch late with 200 -> MUST NOT overwrite!
      heldEff[0]?.resolve(okJson(sampleEfficiency(168, "LATE-200-AFTER-USAGE-500")));
      await pInFlight;
      await new Promise((r) => setTimeout(r, 20));
      expect(wrap.children).toHaveLength(0);
      expect(harness.collectText(wrap)).not.toContain("LATE-200-AFTER-USAGE-500");
    }

    // --- Test F: End-to-end #usage-window-select change (24 -> 168) and #refresh-usage-btn click
    //             driving loadUsageRadar() -> loadEfficiency() with updated hours=168 URL ---
    {
      const usageUrls: string[] = [];
      const effUrls: string[] = [];

      const harness = createCockpitVm((input) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url.startsWith("/api/usage")) {
          usageUrls.push(url);
          const reqWin = url.includes("windowHours=168") ? 168 : 24;
          return Promise.resolve(
            okJson({
              windowHours: reqWin,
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
            }),
          );
        }
        if (url.startsWith("/api/efficiency")) {
          effUrls.push(url);
          const reqHours = url.includes("hours=168") ? 168 : 24;
          return Promise.resolve(
            okJson(sampleEfficiency(reqHours, reqHours === 168 ? "model-168h" : "model-24h")),
          );
        }
        return Promise.resolve(defaultFallbackResponse());
      });

      await new Promise((r) => setTimeout(r, 40));
      const wrap = harness.getEl("efficiency-summary-wrap");
      expect(usageUrls).toContain("/api/usage?windowHours=24");
      expect(effUrls).toContain("/api/efficiency?hours=24");
      expect(harness.collectText(wrap)).toContain("model-24h");
      expect(harness.collectText(wrap)).toContain("(24h)");

      // Change #usage-window-select from 24 -> 168
      const winSel = harness.getEl("usage-window-select");
      winSel.value = "168";
      winSel.listeners.change?.[0]?.({});
      await new Promise((r) => setTimeout(r, 40));

      expect(usageUrls).toContain("/api/usage?windowHours=168");
      expect(effUrls).toContain("/api/efficiency?hours=168");
      expect(harness.collectText(wrap)).toContain("model-168h");
      expect(harness.collectText(wrap)).toContain("(168h)");

      // Click #refresh-usage-btn while on 168h window
      const refreshBtn = harness.getEl("refresh-usage-btn");
      refreshBtn.listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 40));

      expect(usageUrls).toContain("/api/usage?windowHours=168&refresh=1");
      expect(effUrls).toContain("/api/efficiency?hours=168&refresh=1");
      expect(refreshBtn.disabled).toBe(false);
      expect(refreshBtn.textContent).toBe("Refresh Usage");
    }

    // --- Test G: Non-401 /api/efficiency HTTP 500 rendering cleanly inside #efficiency-summary-wrap,
    //             request-time hours snapshot fallback when report.hours is omitted, and
    //             cold_cache_repo badge showing "% hit" instead of "0 sw" ---
    {
      let mode: "boot" | "error500" | "omittedHours" | "emptyOmittedHours" = "boot";
      const harness = createCockpitVm((input) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url.startsWith("/api/efficiency")) {
          if (mode === "error500") {
            return Promise.resolve(okJson({ error: "Efficiency engine unavailable" }, 500));
          }
          if (mode === "omittedHours") {
            const full = sampleEfficiency(168, "omitted-hours-model");
            const { hours: _omitted, ...withoutHours } = full;
            return Promise.resolve(
              okJson({
                ...withoutHours,
                hotspots: [
                  {
                    label: "cold-repo-zero-sw",
                    kind: "cold_cache_repo",
                    switches: 0,
                    turns: 9,
                    cacheHitPct: 18.5,
                    providers: ["anthropic"],
                    detail: "Cold prompt cache (18.5% hit rate).",
                  },
                  {
                    label: "cold-repo-stalled",
                    kind: "cold_cache_repo",
                    switches: 2,
                    turns: 11,
                    cacheHitPct: 10,
                    providers: ["openai"],
                    detail: "2 stalled sessions.",
                  },
                ],
              }),
            );
          }
          if (mode === "emptyOmittedHours") {
            return Promise.resolve(
              okJson({
                schemaVersion: 1,
                totals: { totalPromptInputTokens: 0 },
                stickyRouting: { evaluatedRequests: 0 },
                hotspots: [],
              }),
            );
          }
          return Promise.resolve(okJson(sampleEfficiency(24, "boot-ok")));
        }
        return Promise.resolve(defaultFallbackResponse());
      });

      await new Promise((r) => setTimeout(r, 40));
      const wrap = harness.getEl("efficiency-summary-wrap");
      expect(harness.collectText(wrap)).toContain("boot-ok");

      // 1. Non-401 /api/efficiency HTTP 500 renders cleanly in #efficiency-summary-wrap without locking
      mode = "error500";
      await harness.effUi.loadEfficiency(24, true);
      expect(harness.collectText(wrap)).toContain(
        "Efficiency telemetry unavailable: Efficiency engine unavailable",
      );
      expect(harness.getEl("auth-banner-msg").textContent).not.toContain("HTTP 401");

      // 2. Omitted report.hours falls back to request-time hours snapshot (168h) + cold_cache_repo badge
      mode = "omittedHours";
      await harness.effUi.loadEfficiency(168, false);
      const renderedText = harness.collectText(wrap);
      expect(renderedText).toContain("omitted-hours-model");
      expect(renderedText).toContain("(168h)");
      expect(renderedText).toContain("cold_cache_repo · 18.5% hit");
      expect(renderedText).not.toContain("cold_cache_repo · 0 sw");
      expect(renderedText).toContain("cold_cache_repo · 2 sw");

      // 3. Empty report with omitted hours falls back to request-time hours snapshot (72h)
      mode = "emptyOmittedHours";
      await harness.effUi.loadEfficiency(72, false);
      expect(harness.collectText(wrap)).toContain("last 72h yet.");
    }
  });
});
