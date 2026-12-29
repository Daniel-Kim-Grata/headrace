import vm from "node:vm";
import type {
  AutoSyncStatus,
  HostInfraHealthSnapshot,
  LocalTelemetrySnapshot,
  PoolRunwayReport,
} from "@headrace/core";
import { describe, expect, it } from "vitest";
import { renderDashboardHtml } from "../src/dashboard.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");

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
  options: MockEl[];
  children: MockEl[];
  childElementCount: number;
  listeners: Record<string, Array<(ev: unknown) => void>>;
  append: (...nodes: MockEl[]) => void;
  replaceChildren: () => void;
  addEventListener: (ev: string, fn: (e: unknown) => void) => void;
  remove: () => void;
  scrollIntoView?: (opts?: unknown) => void;
  focus?: () => void;
}

function collectText(node: MockEl): string {
  return [node.textContent, ...node.children.map(collectText)].filter(Boolean).join(" | ");
}

function collectClasses(node: MockEl): string[] {
  const out: string[] = [];
  if (node.className) out.push(node.className);
  for (const child of node.children) {
    out.push(...collectClasses(child));
  }
  return out;
}

function makeMockFixtures(nowMs = NOW): {
  autoSyncOk: AutoSyncStatus;
  autoSyncOff: AutoSyncStatus;
  autoSyncErr: AutoSyncStatus;
  infraSnap: HostInfraHealthSnapshot;
  telSnap: LocalTelemetrySnapshot & { autoSync: AutoSyncStatus };
  runway24: PoolRunwayReport;
  runway168: PoolRunwayReport;
} {
  const capturedAt = new Date(nowMs).toISOString();
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();

  const autoSyncOk: AutoSyncStatus = {
    enabled: true,
    intervalMs: 300_000,
    running: false,
    lastRunAt: iso(-60_000),
    lastSuccessAt: iso(-60_000),
    lastError: null,
    runsTotal: 4,
    lastAddedCount: 1,
    lastUpdatedCount: 2,
  };
  const autoSyncOff: AutoSyncStatus = {
    enabled: false,
    intervalMs: 0,
    running: false,
    lastRunAt: null,
    lastSuccessAt: null,
    lastError: null,
    runsTotal: 0,
  };
  const autoSyncErr: AutoSyncStatus = {
    enabled: true,
    intervalMs: 300_000,
    running: false,
    lastRunAt: iso(-30_000),
    lastSuccessAt: iso(-360_000),
    lastError: "vault lock busy",
    runsTotal: 5,
  };

  const infraSnap: HostInfraHealthSnapshot = {
    capturedAt,
    overallStatus: "ok",
    checks: [
      { name: "cli:agy", category: "cli", status: "ok", summary: "agy available (1.0.0)" },
      { name: "cli:claude", category: "cli", status: "ok", summary: "claude available (2.1.0)" },
      {
        name: "agswitch",
        category: "account_switch",
        status: "ok",
        summary: "Active agswitch profile: work",
        details: { profile: "work" },
      },
      {
        name: "work-radar",
        category: "worktrees",
        status: "ok",
        summary: "All tracked worktrees clean",
      },
    ],
    hostHeadroom: {
      platform: "darwin",
      arch: "arm64",
      cpuCount: 12,
      loadAvg1m: 1.8,
      totalMemoryMb: 32768,
      freeMemoryMb: 19200,
      usedMemoryPercent: 41,
      diskAvailableGb: 140.2,
    },
  };

  const telSnap: LocalTelemetrySnapshot & { autoSync: AutoSyncStatus } = {
    capturedAt,
    autoSync: autoSyncOk,
    providers: [
      {
        provider: "antigravity",
        adapterKind: "agy_cli",
        accountId: "antigravity-host",
        label: "Antigravity (Host)",
        installed: true,
        authenticated: true,
        planTier: "antigravity-ultra",
        planGroup: "antigravity:sub-a1b2c3d4e5f6",
        models: ["gemini-4-neon-high", "claude-4-6-sonnet"],
        quotaPools: {
          gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
          "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
        },
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.91,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: iso(18 * 3_600_000),
            capturedAt,
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.22,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(4 * 3_600_000),
            capturedAt,
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-code-primary",
        label: "Claude Code (Default)",
        installed: true,
        authenticated: true,
        planTier: "max_20x",
        planGroup: "anthropic:sub-111111aaaaaa",
        models: ["claude-sonnet-4-6", "claude-opus-4-6"],
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.0,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(2 * 3_600_000),
            capturedAt,
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-code-account2",
        label: "Claude Code (Account 2)",
        installed: true,
        authenticated: true,
        planTier: "max_20x",
        planGroup: "anthropic:sub-222222bbbbbb",
        models: ["claude-sonnet-4-6", "claude-opus-4-6"],
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.78,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: iso(72 * 3_600_000),
            capturedAt,
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: false,
        advisories: [],
      },
    ],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [
      {
        provider: "antigravity",
        accountLabel: "Antigravity (Host)",
        model: "gemini-4-neon-high",
        inputTokens: 150_000,
        outputTokens: 25_000,
        estimatedCostUsd: 1.85,
        turns: 16,
        windowHours: 24,
      },
    ],
    totalEstimatedCostUsd: 1.85,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };

  const makeRunway = (windowHours: number): PoolRunwayReport => ({
    capturedAt,
    windowHours,
    entries: [
      {
        accountId: "claude-code-primary",
        label: "Claude Code (Default)",
        provider: "anthropic",
        planGroup: "anthropic:sub-111111aaaaaa",
        billingKind: "subscription",
        health: "throttled_burst",
        primaryWindowKind: "burst_5h",
        remainingFraction: 0,
        hoursUntilReset: 2,
        projectedHoursToExhaustion: 0,
        projectedRemainingAtReset: 0,
        burnRateFractionPerHour: 0.25,
        paceStatus: "exhausted",
        recentUsage: {
          windowHours,
          turns: windowHours === 168 ? 140 : 22,
          totalTokens: windowHours === 168 ? 2_400_000 : 340_000,
          estimatedCostUsd: windowHours === 168 ? 24.5 : 3.8,
          tokensPerHour: 14_200,
          usdPerHour: 0.16,
        },
        windows: [],
        recommendedAction:
          "5h burst exhausted (resets in 2.0h) — shift work to Claude Code (Account 2).",
        shiftTargets: ["claude-code-account2"],
      },
      {
        accountId: "antigravity-host",
        label: "Antigravity (Host)",
        provider: "antigravity",
        planGroup: "antigravity:sub-a1b2c3d4e5f6",
        poolId: "3p",
        poolLabel: "Claude and GPT",
        billingKind: "subscription",
        health: "healthy",
        primaryWindowKind: "burst_5h",
        remainingFraction: 0.22,
        hoursUntilReset: 4,
        projectedHoursToExhaustion: 1.5,
        projectedRemainingAtReset: 0,
        burnRateFractionPerHour: 0.146,
        paceStatus: "burning_fast",
        recentUsage: {
          windowHours,
          turns: 18,
          totalTokens: 210_000,
          estimatedCostUsd: 2.1,
          tokensPerHour: 8_750,
          usdPerHour: 0.09,
        },
        windows: [],
        recommendedAction:
          "3p pool burning fast (~1.5h runway vs 4.0h reset) — offload to Gemini Models.",
        shiftTargets: ["antigravity-host:gemini"],
      },
      {
        accountId: "antigravity-host",
        label: "Antigravity (Host)",
        provider: "antigravity",
        planGroup: "antigravity:sub-a1b2c3d4e5f6",
        poolId: "gemini",
        poolLabel: "Gemini Models",
        billingKind: "subscription",
        health: "healthy",
        primaryWindowKind: "weekly",
        remainingFraction: 0.91,
        hoursUntilReset: 18,
        projectedHoursToExhaustion: null,
        projectedRemainingAtReset: 0.82,
        burnRateFractionPerHour: 0.005,
        paceStatus: "surplus_expiring",
        recentUsage: {
          windowHours,
          turns: 10,
          totalTokens: 175_000,
          estimatedCostUsd: 1.85,
          tokensPerHour: 7_290,
          usdPerHour: 0.08,
        },
        windows: [],
        recommendedAction:
          "91% weekly surplus expiring in 18.0h — route heavy tasks with headrace/drain_first.",
      },
      {
        accountId: "claude-code-account2",
        label: "Claude Code (Account 2)",
        provider: "anthropic",
        planGroup: "anthropic:sub-222222bbbbbb",
        billingKind: "subscription",
        health: "healthy",
        primaryWindowKind: "weekly",
        remainingFraction: 0.78,
        hoursUntilReset: 72,
        projectedHoursToExhaustion: null,
        projectedRemainingAtReset: 0.12,
        burnRateFractionPerHour: 0.009,
        paceStatus: "on_pace",
        recentUsage: {
          windowHours,
          turns: 12,
          totalTokens: 120_000,
          estimatedCostUsd: 1.4,
          tokensPerHour: 5_000,
          usdPerHour: 0.06,
        },
        windows: [],
        recommendedAction: "On pace — 78% remaining with 3.0d until reset.",
      },
    ],
    summary: {
      surplusExpiringCount: 1,
      onPaceCount: 1,
      burningFastCount: 1,
      exhaustedCount: 1,
      topAction: "5h burst exhausted (resets in 2.0h) — shift work to Claude Code (Account 2).",
    },
  });

  return {
    autoSyncOk,
    autoSyncOff,
    autoSyncErr,
    infraSnap,
    telSnap,
    runway24: makeRunway(24),
    runway168: makeRunway(168),
  };
}

describe("v1.0.0 Cockpit Dashboard Daily-Driver Upgrades", () => {
  it("enforces zero unsafe DOM/storage APIs, 24-Tool MCP + mcp-stdio options, responsive CSS, and valid inline script syntax", () => {
    const html = renderDashboardHtml();

    // Strict zero-XSS / zero-persistence / zero-dynamic-eval security invariants
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("outerHTML");
    expect(html).not.toContain("insertAdjacentHTML");
    expect(html).not.toContain("document.write");
    expect(html).not.toMatch(/\beval\s*\(/);
    expect(html).not.toContain("new Function");
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("sessionStorage");
    expect(html).not.toContain("document.cookie");

    // Minimal node:vm DOM compatibility (must never use querySelector or classList)
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch?.[1]).toBeTruthy();
    const inlineScript = scriptMatch?.[1] ?? "";
    expect(inlineScript).not.toContain("querySelector");
    expect(inlineScript).not.toContain("classList");
    expect(() => new vm.Script(inlineScript, { filename: "v10-cockpit.js" })).not.toThrow();

    // Required v1.0.0 Cockpit elements & responsive polish
    expect(html).toContain('id="cockpit-toolbar"');
    expect(html).toContain('id="autosync-pill"');
    expect(html).toContain('id="active-profiles-strip"');
    expect(html).toContain('id="top-sync-now-btn"');
    expect(html).toContain('id="quick-action-open-btn"');
    expect(html).toContain('id="shortcuts-help-btn"');
    expect(html).toContain('id="shortcuts-help-bar"');
    expect(html).toContain('id="quick-action-drawer"');
    expect(html).toContain('id="qa-tab-ask"');
    expect(html).toContain('id="qa-tab-route"');
    expect(html).toContain('id="qa-tab-swarm"');
    expect(html).toContain('id="usage-window-select"');
    expect(html).toContain('id="usage-runway-wrap"');
    expect(html).toContain('id="pool-card"');
    expect(html).toContain("24-Tool MCP");
    expect(html).toContain("MCP Config (24 Tools)");
    expect(html).toContain('<option value="mcp-stdio">MCP Stdio (Zero-Token, 24 Tools)</option>');
    expect(html).toContain("@media (max-width: 720px)");
  });

  it("runs cleanly inside a minimal node:vm document (no addEventListener, no scrollIntoView, no focus)", async () => {
    const html = renderDashboardHtml();
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    const { telSnap, infraSnap, runway24 } = makeMockFixtures();

    const elements = new Map<string, MockEl>();
    const makeEl = (tag = "div", id = ""): MockEl => {
      const node: MockEl = {
        id,
        tag,
        tagName: tag.toUpperCase(),
        className: "",
        title: "",
        value: "",
        checked: false,
        disabled: false,
        textContent: "",
        style: {},
        options: [],
        children: [],
        get childElementCount() {
          return this.children.length;
        },
        listeners: {},
        append(...nodes: MockEl[]) {
          this.children.push(...nodes);
          this.options.push(...nodes);
        },
        replaceChildren() {
          this.children.length = 0;
          this.options.length = 0;
        },
        addEventListener(ev: string, fn: (e: unknown) => void) {
          this.listeners[ev] ??= [];
          this.listeners[ev].push(fn);
        },
        remove() {},
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);
    getEl("connect-target").value = "mcp-stdio";

    const okJson = (data: unknown) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => data,
    });
    const mockFetch = async (url: string) => {
      if (url === "/health") return okJson({ status: "ok", autoSync: telSnap.autoSync });
      if (url === "/api/pool/status") {
        return okJson({
          poolAdminMode: "open_loopback",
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
        });
      }
      if (url.startsWith("/api/infra")) return okJson(infraSnap);
      if (url.startsWith("/api/telemetry/local")) return okJson(telSnap);
      if (url.startsWith("/api/usage")) {
        return okJson({
          capturedAt: telSnap.capturedAt,
          windowHours: 24,
          totals: {
            totalLocalTokens: 175_000,
            localEstimatedCostUsd: 1.85,
            estimatedRescuedSpilloverUsd: 0.4,
            estimatedAvoidedPaygUsd: 1.2,
          },
          byModel: telSnap.usageByModel,
          activeSessions: [],
          stalledSessions: [],
          runway: runway24,
        });
      }
      if (url === "/v1/models") return okJson({ data: [{ id: "auto", owned_by: "headrace" }] });
      if (url === "/api/route/explain") {
        return okJson({ explanation: "ok", rankedCandidates: [], disqualified: [] });
      }
      if (url === "/api/compose") {
        return okJson({
          packName: "Backend",
          packId: "backend-cicd",
          inventory: { hasCrossFamilyDiversity: true },
          nodes: [],
        });
      }
      return okJson({});
    };

    // Minimal document: ONLY getElementById, createElement, body
    const ctx = vm.createContext({
      document: {
        getElementById: getEl,
        createElement: (tag: string) => makeEl(tag),
        body: makeEl("body", "body"),
      },
      window: { location: { origin: "http://127.0.0.1:7842" } },
      navigator: {},
      fetch: mockFetch,
      AbortController,
      TextDecoder,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      console,
    });

    expect(() => vm.runInContext(script, ctx)).not.toThrow();
    await new Promise((r) => setTimeout(r, 40));

    // Verify mcp-stdio zero-token snippet rendered cleanly
    const connectOut = getEl("connect-output").textContent;
    expect(connectOut).toContain('"command": "headrace"');
    expect(connectOut).toContain('"mcp"');
    expect(connectOut).not.toContain("Authorization");
    expect(connectOut).not.toContain("HEADRACE_GATEWAY_TOKEN");

    // Clicking jump button and top sync must not throw when scrollIntoView/focus are absent
    expect(() => getEl("jump-pool-btn").listeners.click?.[0]?.({})).not.toThrow();
    expect(() => getEl("quick-action-open-btn").listeners.click?.[0]?.({})).not.toThrow();
    expect(getEl("quick-action-drawer").style.display).toBe("block");
  });

  it("wires Auto-Sync pill, Active Profiles Strip, Runway & planGroup badges, 24h/7d selector, Quick-Action Drawer + Lock cleanup, admin-locked Sync hint, and keyboard shortcuts", async () => {
    const html = renderDashboardHtml();
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    const { autoSyncOk, autoSyncOff, autoSyncErr, infraSnap, telSnap, runway24, runway168 } =
      makeMockFixtures();

    const scrolledIds: string[] = [];
    const focusedIds: string[] = [];
    const elements = new Map<string, MockEl>();
    const makeEl = (tag = "div", id = ""): MockEl => {
      const node: MockEl = {
        id,
        tag,
        tagName: tag.toUpperCase(),
        className: "",
        title: "",
        value: "",
        checked: false,
        disabled: false,
        textContent: "",
        style: {},
        options: [],
        children: [],
        get childElementCount() {
          return this.children.length;
        },
        listeners: {},
        append(...nodes: MockEl[]) {
          this.children.push(...nodes);
          this.options.push(...nodes);
        },
        replaceChildren() {
          this.children.length = 0;
          this.options.length = 0;
        },
        addEventListener(ev: string, fn: (e: unknown) => void) {
          this.listeners[ev] ??= [];
          this.listeners[ev].push(fn);
        },
        remove() {},
        scrollIntoView() {
          if (this.id) scrolledIds.push(this.id);
        },
        focus() {
          if (this.id) focusedIds.push(this.id);
        },
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);

    // Seed HTML control defaults
    getEl("usage-window-select").value = "24";
    getEl("connect-target").value = "mcp";
    getEl("chat-model").value = "auto";
    getEl("qa-ask-model").value = "headrace/drain_first";
    getEl("qa-route-class").value = "adversarial_code_review";
    getEl("qa-route-preset").value = "drain_first";
    getEl("qa-route-weight").value = "heavy";
    getEl("qa-swarm-topology").value = "dag";
    getEl("qa-swarm-dry-run").checked = false;
    getEl("route-class").value = "backend_implementation";
    getEl("route-preset").value = "balanced";
    getEl("route-weight").value = "medium";
    getEl("hive-workspace").value = "default-workspace";
    getEl("hive-scope").value = "all";
    getEl("hive-trust").value = "private";

    const docListeners: Record<string, Array<(ev: unknown) => void>> = {};
    const dispatchDocKey = (ev: Record<string, unknown>) => {
      for (const fn of docListeners.keydown ?? []) fn(ev);
    };

    let currentPoolAdminMode = "open_loopback";
    let currentAutoSync: AutoSyncStatus = autoSyncOk;
    let syncCallCount = 0;
    const usageRequestedUrls: string[] = [];
    const swarmRequests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> =
      [];
    let holdQaAsk = false;
    let capturedQaAskSignal: AbortSignal | undefined;
    let capturedSwarmStreamSignal: AbortSignal | undefined;

    const encoder = new TextEncoder();
    const makeSseBody = (chunks: string[], signal?: AbortSignal) => {
      let idx = 0;
      return {
        getReader() {
          return {
            async read() {
              if (idx >= chunks.length) return { done: true, value: undefined };
              if (signal?.aborted) {
                const err = new Error("Aborted");
                err.name = "AbortError";
                throw err;
              }
              const chunk = chunks[idx];
              idx += 1;
              return { done: false, value: encoder.encode(chunk) };
            },
            async cancel() {},
          };
        },
      };
    };

    const okJson = (data: unknown, extraHeaders?: Record<string, string>) => ({
      ok: true,
      status: 200,
      headers: new Headers(extraHeaders),
      json: async () => data,
    });

    const mockFetch = async (
      url: string,
      init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        signal?: AbortSignal;
      },
    ) => {
      if (url === "/health") {
        return okJson({ status: "ok", autoSync: currentAutoSync });
      }
      if (url === "/api/pool/status") {
        return okJson({
          poolAdminMode: currentPoolAdminMode,
          summary: {
            totalAccounts: 3,
            healthyAccounts: 2,
            throttledAccounts: 1,
            authExpiredAccounts: 0,
            urgentDrainAccounts: [],
          },
          authDiagnostics: [],
          accounts: [
            {
              account: {
                id: "antigravity-host",
                label: "Antigravity (Host)",
                provider: "antigravity",
                planName: "antigravity-ultra",
                planGroup: "antigravity:sub-a1b2c3d4e5f6",
                billingKind: "subscription",
                quotaPools: {
                  gemini: { label: "Gemini Models" },
                  "3p": { label: "Claude and GPT" },
                },
                models: ["gemini-4-neon-high", "claude-4-6-sonnet"],
                health: "healthy",
                quota: { windows: [] },
              },
              spilloverUrgency: 0.72,
              windowUrgencies: [
                {
                  kind: "weekly",
                  poolId: "gemini",
                  remainingFraction: 0.91,
                  timeToResetMs: 18 * 3_600_000,
                  paceRatio: 2.1,
                  riskLevel: "high",
                },
                {
                  kind: "burst_5h",
                  poolId: "3p",
                  remainingFraction: 0.22,
                  timeToResetMs: 4 * 3_600_000,
                  paceRatio: 0.4,
                  riskLevel: "normal",
                },
              ],
            },
            {
              account: {
                id: "claude-code-primary",
                label: "Claude Code (Default)",
                provider: "anthropic",
                planName: "max_20x",
                planGroup: "anthropic:sub-111111aaaaaa",
                billingKind: "subscription",
                models: ["claude-sonnet-4-6"],
                health: "throttled_burst",
                quota: { windows: [] },
              },
              spilloverUrgency: 0,
              windowUrgencies: [
                {
                  kind: "burst_5h",
                  remainingFraction: 0,
                  timeToResetMs: 2 * 3_600_000,
                  paceRatio: 0,
                  riskLevel: "exhausted",
                },
              ],
            },
            {
              account: {
                id: "claude-code-account2",
                label: "Claude Code (Account 2)",
                provider: "anthropic",
                planName: "max_20x",
                planGroup: "anthropic:sub-222222bbbbbb",
                billingKind: "subscription",
                models: ["claude-sonnet-4-6"],
                health: "healthy",
                quota: { windows: [] },
              },
              spilloverUrgency: 0.3,
              windowUrgencies: [
                {
                  kind: "weekly",
                  remainingFraction: 0.78,
                  timeToResetMs: 72 * 3_600_000,
                  paceRatio: 1.05,
                  riskLevel: "normal",
                },
              ],
            },
          ],
          hive: { activeBlackboardCount: 0, activeMemoryCount: 0, workspaces: [] },
        });
      }
      if (url === "/api/savings") return okJson({ estimatedRescuedSpilloverUsd: 1.4 });
      if (url === "/api/routing/reservations") return okJson({ activeCount: 0, reservations: {} });
      if (url === "/api/savings/audit")
        return okJson({ valid: true, checkedCount: 2, anomalyCount: 0 });
      if (url === "/api/host/headroom") return okJson({});
      if (url.startsWith("/api/savings/series")) return okJson({ buckets: [] });
      if (url === "/v1/models") {
        return okJson({
          data: [
            { id: "auto", owned_by: "headrace" },
            { id: "headrace/drain_first", owned_by: "headrace" },
            { id: "gemini-4-neon-high", owned_by: "antigravity" },
          ],
        });
      }
      if (url === "/api/runs") return okJson({ runs: [] });
      if (url.startsWith("/api/infra")) return okJson(infraSnap);
      if (url.startsWith("/api/telemetry/local")) {
        return okJson({ ...telSnap, autoSync: currentAutoSync });
      }
      if (url === "/api/telemetry/sync" && init?.method === "POST") {
        syncCallCount += 1;
        return okJson({
          addedAccountIds: [],
          updatedAccountIds: ["antigravity-host"],
          totalPoolAccounts: 3,
        });
      }
      if (url.startsWith("/api/usage")) {
        usageRequestedUrls.push(url);
        const is7d = url.includes("windowHours=168");
        return okJson({
          capturedAt: telSnap.capturedAt,
          windowHours: is7d ? 168 : 24,
          totals: {
            totalLocalTokens: is7d ? 2_905_000 : 845_000,
            localEstimatedCostUsd: is7d ? 29.85 : 9.15,
            estimatedRescuedSpilloverUsd: 1.4,
            estimatedAvoidedPaygUsd: 4.5,
          },
          byModel: telSnap.usageByModel,
          activeSessions: [],
          stalledSessions: [],
          runway: is7d ? runway168 : runway24,
        });
      }
      if (url === "/v1/chat/completions" && init?.method === "POST") {
        capturedQaAskSignal = init.signal;
        if (holdQaAsk) {
          return new Promise((_resolve, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                reject(err);
              },
              { once: true },
            );
          });
        }
        return okJson(
          { choices: [{ message: { content: "Quick Ask routed answer." } }] },
          {
            "x-headrace-account": "antigravity-host",
            "x-headrace-model": "gemini-4-neon-high",
            "x-headrace-score": "0.941",
            "x-headrace-preset": "drain_first",
          },
        );
      }
      if (url === "/api/route/explain" && init?.method === "POST") {
        return okJson({
          explanation: "Selected antigravity-host/gemini-4-neon-high for expiring weekly surplus.",
          selected: {
            accountId: "antigravity-host",
            modelId: "gemini-4-neon-high",
            breakdown: {
              totalScore: 0.932,
              evalScore: 0.91,
              spilloverUrgency: 0.85,
              burstHeadroom: 0.96,
            },
          },
          rankedCandidates: [
            {
              accountId: "antigravity-host",
              modelId: "gemini-4-neon-high",
              breakdown: {
                totalScore: 0.932,
                evalScore: 0.91,
                spilloverUrgency: 0.85,
                burstHeadroom: 0.96,
              },
            },
            {
              accountId: "claude-code-account2",
              modelId: "claude-opus-4-6",
              breakdown: {
                totalScore: 0.847,
                evalScore: 0.94,
                spilloverUrgency: 0.3,
                burstHeadroom: 0.88,
              },
            },
          ],
          disqualified: [],
        });
      }
      if (url.startsWith("/api/swarms?limit")) {
        return okJson({ activeCount: 0, maxActiveSwarms: 4, swarms: [] });
      }
      if (url === "/api/swarms" && init?.method === "POST") {
        const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
        swarmRequests.push({ headers: init.headers ?? {}, body });
        if (body.dryRun) {
          return okJson({
            swarmId: "qa-swarm-dry",
            dryRun: true,
            plan: {
              topology: body.topology,
              preset: "balanced",
              workers: [
                {
                  workerId: "w-1",
                  role: "architect",
                  title: "Plan",
                  accountId: "antigravity-host",
                  modelId: "gemini-4-neon-high",
                },
              ],
              modelFamilies: ["google"],
              totalEstimatedCostUsd: 0.01,
              totalEstimatedAvoidedPaygUsd: 0.01,
            },
          });
        }
        return {
          ok: true,
          status: 202,
          headers: new Headers(),
          json: async () => ({
            swarmId: "qa-swarm-live-1",
            dryRun: false,
            record: {
              swarmId: "qa-swarm-live-1",
              status: "running",
              results: [
                {
                  workerId: "w-live-1",
                  role: "reviewer",
                  title: "Audit",
                  status: "pending",
                },
              ],
            },
          }),
        };
      }
      if (url === "/api/swarms/qa-swarm-live-1/events") {
        capturedSwarmStreamSignal = init?.signal;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "text/event-stream" }),
          body: makeSseBody(
            [
              `event: worker_routed\ndata: ${JSON.stringify({ kind: "worker_routed", workerId: "w-live-1", role: "reviewer", accountId: "antigravity-host", modelId: "gemini-4-neon-high", message: "Routed" })}\n\n`,
              `event: swarm_completed\ndata: ${JSON.stringify({ kind: "swarm_completed", message: "Complete" })}\n\n`,
              `event: swarm_snapshot\ndata: ${JSON.stringify({ swarmId: "qa-swarm-live-1", status: "completed", results: [{ workerId: "w-live-1", role: "reviewer", title: "Audit", status: "completed", modelId: "gemini-4-neon-high", output: "Live drawer SSE ok" }] })}\n\n`,
            ],
            init?.signal,
          ),
        };
      }
      if (url === "/api/compose") {
        return okJson({
          packName: "Backend",
          packId: "backend-cicd",
          inventory: { hasCrossFamilyDiversity: true },
          nodes: [],
        });
      }
      if (url === "/v1/hive/memory/query") {
        return okJson({
          summary: {
            workspaceId: "default-workspace",
            activeBlackboardCount: 0,
            activeMemoryCount: 0,
            verifiedCount: 0,
            quarantinedCount: 0,
            potentiallyStaleCount: 0,
          },
          hits: [],
        });
      }
      if (url.startsWith("/v1/hive/signals")) {
        return okJson({ activePeerLeases: [], latestSeq: 0, signals: [], cursor: 0 });
      }
      return okJson({});
    };

    const ctx = vm.createContext({
      document: {
        getElementById: getEl,
        createElement: (tag: string) => makeEl(tag),
        body: makeEl("body", "body"),
        addEventListener(ev: string, fn: (e: unknown) => void) {
          docListeners[ev] ??= [];
          docListeners[ev].push(fn);
        },
      },
      window: { location: { origin: "http://127.0.0.1:7842" } },
      navigator: {},
      fetch: mockFetch,
      AbortController,
      TextDecoder,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      console,
    });

    vm.runInContext(script, ctx);
    await new Promise((r) => setTimeout(r, 50));

    // 1. Auto-Sync pill renders 5m · ok (...)
    expect(getEl("autosync-pill").textContent).toMatch(/^Auto-Sync: 5m · ok \(/);
    expect(getEl("autosync-pill").className).toContain("healthy");

    // 2. Infra strip displays `agswitch: work` directly in badge text
    const infraText = collectText(getEl("infra-health-strip"));
    expect(infraText).toContain("agswitch: work");

    // 3. Active Profiles Strip shows agswitch: work + Claude #1 / Claude #2 auth & short planGroups
    const profilesText = collectText(getEl("active-profiles-strip"));
    expect(profilesText).toContain("agswitch: work");
    expect(profilesText).toContain("Claude #1: ok");
    expect(profilesText).toContain("sub-111111");
    expect(profilesText).toContain("Claude #2: ok");
    expect(profilesText).toContain("sub-222222");

    // 4. Usage Runway panel renders exhausted, burning_fast, surplus_expiring, on_pace + recommendedAction
    const runwayText = collectText(getEl("usage-runway-wrap"));
    expect(runwayText).toContain("EXHAUSTED");
    expect(runwayText).toContain("BURN FAST ~1.5h");
    expect(runwayText).toContain("SURPLUS");
    expect(runwayText).toContain("ON PACE");
    expect(runwayText).toContain("shift work to Claude Code (Account 2)");
    expect(runwayText).toContain("offload to Gemini Models");
    expect(runwayText).toContain("headrace/drain_first");

    // 5. Telemetry & Pool cards render deterministic planGroup badges + runway pace badges + recommendedAction
    const telText = collectText(getEl("telemetry-grid"));
    expect(telText).toContain("plan: sub-a1b2c3");
    expect(telText).toContain("plan: sub-111111");
    expect(telText).toContain("plan: sub-222222");
    expect(telText).toContain("SURPLUS");
    expect(telText).toContain("BURN FAST ~1.5h");
    expect(telText).toContain("EXHAUSTED");
    expect(telText).toContain("headrace/drain_first");

    const poolText = collectText(getEl("pool-list"));
    expect(poolText).toContain("plan: sub-a1b2c3");
    expect(poolText).toContain("plan: sub-111111");
    expect(poolText).toContain("SURPLUS");
    expect(poolText).toContain("BURN FAST ~1.5h");
    expect(poolText).toContain("EXHAUSTED");
    expect(poolText).toContain("shift work to Claude Code (Account 2)");
    expect(collectClasses(getEl("pool-list")).some((c) => /plan-tone-[0-5]/.test(c))).toBe(true);

    // 6. Auto-Sync pill transitions cleanly for `off` and `error` states on telemetry refresh
    currentAutoSync = autoSyncOff;
    getEl("refresh-telemetry-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("autosync-pill").textContent).toBe("Auto-Sync: off");

    currentAutoSync = autoSyncErr;
    getEl("refresh-telemetry-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("autosync-pill").textContent).toContain("Auto-Sync: error (vault lock busy)");
    expect(getEl("autosync-pill").className).toContain("throttled");

    // 7. Usage window selector switches 24h -> 168h
    expect(usageRequestedUrls.some((u) => u.includes("windowHours=24"))).toBe(true);
    getEl("usage-window-select").value = "168";
    getEl("usage-window-select").listeners.change?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(usageRequestedUrls.some((u) => u.includes("windowHours=168"))).toBe(true);
    expect(collectText(getEl("usage-kpis"))).toContain("168h");
    expect(collectText(getEl("usage-runway-wrap"))).toContain("(7d)");

    // 8. Connect snippet mcp-stdio renders zero-token config
    getEl("connect-target").value = "mcp-stdio";
    getEl("connect-target").listeners.change?.[0]?.({});
    expect(getEl("connect-output").textContent).toContain('"command": "headrace"');
    expect(getEl("connect-output").textContent).toContain('"mcp"');

    // 9. Keyboard shortcuts: `k`, `?`, `Escape`, `1`-`5`, and ignoring form-field targets
    dispatchDocKey({ key: "k", target: { tagName: "BODY" } });
    expect(getEl("quick-action-drawer").style.display).toBe("block");

    // Typing `k` inside an INPUT must NOT toggle the drawer
    dispatchDocKey({ key: "k", target: { tagName: "INPUT" } });
    expect(getEl("quick-action-drawer").style.display).toBe("block");

    // `?` toggles shortcuts help bar; typing `?` in TEXTAREA is ignored
    dispatchDocKey({ key: "?", target: { tagName: "TEXTAREA" } });
    expect(getEl("shortcuts-help-bar").style.display).not.toBe("flex");
    dispatchDocKey({ key: "?", target: { tagName: "BODY" } });
    expect(getEl("shortcuts-help-bar").style.display).toBe("flex");

    // `Escape` closes BOTH drawer and help bar even from an INPUT
    dispatchDocKey({ key: "Escape", target: { tagName: "INPUT" } });
    expect(getEl("quick-action-drawer").style.display).toBe("none");
    expect(getEl("shortcuts-help-bar").style.display).toBe("none");

    // Cmd/Ctrl+K works even from an INPUT
    dispatchDocKey({ key: "k", metaKey: true, target: { tagName: "INPUT" } });
    expect(getEl("quick-action-drawer").style.display).toBe("block");

    // Section jump shortcuts 1..5
    scrolledIds.length = 0;
    dispatchDocKey({ key: "1", target: { tagName: "BODY" } });
    dispatchDocKey({ key: "2", target: { tagName: "BODY" } });
    dispatchDocKey({ key: "3", target: { tagName: "BODY" } });
    dispatchDocKey({ key: "4", target: { tagName: "BODY" } });
    dispatchDocKey({ key: "5", target: { tagName: "BODY" } });
    expect(scrolledIds).toEqual([
      "telemetry-card",
      "usage-card",
      "swarm-card",
      "pool-card",
      "hive-card",
    ]);

    // 10. Quick-Action Drawer: Ask, Route, and Swarm tabs
    getEl("qa-ask-prompt").value = "Summarize quota strategy";
    getEl("qa-ask-send-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(collectText(getEl("qa-ask-provenance"))).toContain("account: antigravity-host");
    expect(collectText(getEl("qa-ask-provenance"))).toContain("model: gemini-4-neon-high");
    expect(collectText(getEl("qa-ask-provenance"))).toContain("score: 0.941");
    expect(getEl("qa-ask-output").textContent).toContain("Quick Ask routed answer.");

    getEl("qa-tab-route").listeners.click?.[0]?.({});
    expect(getEl("qa-panel-route").style.display).toBe("");
    expect(getEl("qa-panel-ask").style.display).toBe("none");
    getEl("qa-route-run-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("qa-route-output").textContent).toContain(
      "TOP CHOICE: antigravity-host / gemini-4-neon-high",
    );
    expect(getEl("qa-route-output").textContent).toContain(
      "RUNNER-UP:  claude-code-account2 / claude-opus-4-6",
    );
    expect(getEl("qa-route-output").textContent).toContain("0.932");

    // Swarm tab: dryRun omits admin header; live sends admin header & attaches SSE Mission Control
    getEl("qa-tab-swarm").listeners.click?.[0]?.({});
    getEl("qa-swarm-goal").value = "Verify auth failover";
    getEl("qa-swarm-dry-run").checked = true;
    getEl("qa-swarm-launch-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(swarmRequests).toHaveLength(1);
    expect(swarmRequests[0]?.body.dryRun).toBe(true);
    expect(swarmRequests[0]?.headers["x-headrace-admin-token"]).toBeUndefined();

    // Switch gateway to admin_token mode, test 1-click Sync Local Now hint + scroll/focus, then unlock admin
    currentPoolAdminMode = "admin_token";
    dispatchDocKey({ key: "r", target: { tagName: "BODY" } });
    await new Promise((r) => setTimeout(r, 40));

    scrolledIds.length = 0;
    focusedIds.length = 0;
    const syncBeforeLocked = syncCallCount;
    getEl("top-sync-now-btn").listeners.click?.[0]?.({});
    expect(syncCallCount).toBe(syncBeforeLocked);
    expect(getEl("toolbar-hint").style.display).toBe("block");
    expect(getEl("toolbar-hint").textContent).toContain("X-Headrace-Admin-Token");
    expect(scrolledIds).toContain("admin-token-input");
    expect(focusedIds).toContain("admin-token-input");

    // Unlock admin token -> 1-click Sync Local Now & Quick Swarm live both include X-Headrace-Admin-Token
    getEl("admin-token-input").value = "super-secret-admin-token";
    getEl("admin-token-set-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));

    getEl("top-sync-now-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(syncCallCount).toBe(syncBeforeLocked + 1);

    getEl("qa-swarm-dry-run").checked = false;
    getEl("qa-swarm-launch-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 40));
    expect(swarmRequests).toHaveLength(2);
    expect(swarmRequests[1]?.headers["x-headrace-admin-token"]).toBe("super-secret-admin-token");
    expect(capturedSwarmStreamSignal).toBeDefined();
    expect(collectText(getEl("swarm-workers-grid"))).toContain("Live drawer SSE ok");

    // 11. Lock Session mid-Quick-Ask aborts fetch, clears drawer outputs/inputs, closes drawer & wipes runway/profiles
    holdQaAsk = true;
    getEl("qa-tab-ask").listeners.click?.[0]?.({});
    getEl("qa-ask-prompt").value = "Sensitive prompt in quick drawer";
    getEl("qa-ask-send-btn").listeners.click?.[0]?.({});
    expect(getEl("qa-ask-send-btn").disabled).toBe(true);
    expect(capturedQaAskSignal?.aborted).toBe(false);

    getEl("lock-gateway-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 25));

    expect(capturedQaAskSignal?.aborted).toBe(true);
    expect(getEl("quick-action-drawer").style.display).toBe("none");
    expect(getEl("shortcuts-help-bar").style.display).toBe("none");
    expect(getEl("qa-ask-prompt").value).toBe("");
    expect(getEl("qa-swarm-goal").value).toBe("");
    expect(getEl("qa-ask-provenance").children).toHaveLength(0);
    expect(getEl("qa-ask-output").textContent).toBe("");
    expect(getEl("qa-route-output").textContent).toBe("");
    expect(getEl("qa-swarm-output").textContent).toBe("");
    expect(getEl("qa-ask-send-btn").disabled).toBe(false);
    expect(getEl("qa-ask-send-btn").textContent).toBe("Run Ask");
    expect(getEl("active-profiles-strip").children).toHaveLength(0);
    expect(getEl("usage-runway-wrap").children).toHaveLength(0);
    expect(getEl("autosync-pill").textContent).toBe("Auto-Sync: locked");
  });
});
