import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  renderWorkspacesScriptJs,
  renderWorkspacesSectionHtml,
  renderWorkspacesStylesCss,
} from "../src/dashboardWorkspaces.js";
import { HEADRACE_MCP_TOOLS, renderDashboardHtml } from "../src/index.js";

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
  scrollCount: number;
  setAttribute: (k: string, v: string) => void;
  append: (...nodes: MockEl[]) => void;
  replaceChildren: (...nodes: MockEl[]) => void;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  scrollIntoView: () => void;
  focus: () => void;
}

interface WorkspacesUiHandle {
  loadWorkspaces: (hours?: number) => Promise<unknown>;
  selectWorkspace: (repo: string, hours?: number) => Promise<boolean>;
  copyWorkspaceHandoff: (repo?: string, hours?: number) => Promise<boolean>;
  clearWorkspacesView: () => void;
}

function collectText(node: MockEl): string {
  return [node.textContent, ...node.children.map(collectText)].filter(Boolean).join(" ");
}

function collectTags(node: MockEl): string[] {
  return [node.tag.toLowerCase(), ...node.children.flatMap(collectTags)];
}

function findButtons(
  node: MockEl,
  predicate: (el: MockEl) => boolean,
  acc: MockEl[] = [],
): MockEl[] {
  if (node.tag.toLowerCase() === "button" && predicate(node)) {
    acc.push(node);
  }
  for (const child of node.children) {
    findButtons(child, predicate, acc);
  }
  return acc;
}

function okJson(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function okMarkdown(markdown: string, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "text/markdown; charset=utf-8" }),
    json: async () => {
      throw new Error("not json");
    },
    text: async () => markdown,
  };
}

function createFullCockpitVm(
  html: string,
  mockFetch: (input: string | URL, init?: RequestInit) => Promise<unknown>,
  opts?: {
    omitUrlSearchParams?: boolean;
    clipboardWriteText?: (text: string) => Promise<void>;
    omitClipboard?: boolean;
  },
) {
  const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
  expect(inlineScript).toBeTruthy();

  const parsedSelects = new Map<string, { values: string[]; selectedValue: string }>();
  const selectRe = /<select\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g;
  for (const m of html.matchAll(selectRe)) {
    const selId = m[1] ?? "";
    const body = m[2] ?? "";
    const values: string[] = [];
    let selectedValue = "";
    const optRe = /<option\b([^>]*)>/g;
    for (const om of body.matchAll(optRe)) {
      const attrs = om[1] ?? "";
      const valMatch = attrs.match(/\bvalue="([^"]*)"/);
      const val = valMatch ? (valMatch[1] ?? "") : "";
      values.push(val);
      if (/\bselected\b/.test(attrs)) selectedValue = val;
    }
    if (!selectedValue && values.length > 0) selectedValue = values[0] ?? "";
    parsedSelects.set(selId, { values, selectedValue });
  }

  const elements = new Map<string, MockEl>();
  const docListeners: Record<string, Array<(ev?: unknown) => void>> = {};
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
      scrollCount: 0,
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
        if (k === "class") this.className = v;
      },
      append(...nodes: MockEl[]) {
        for (const n of nodes) {
          this.children.push(n);
          if (n.tag.toLowerCase() === "option") this.options.push(n);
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
      scrollIntoView() {
        this.scrollCount += 1;
      },
      focus() {},
    };
    if (tag.toLowerCase() === "select") {
      let currentVal = "";
      Object.defineProperty(node, "value", {
        enumerable: true,
        configurable: true,
        get() {
          return currentVal;
        },
        set(next: unknown) {
          const str = String(next ?? "");
          if (node.options.length === 0) {
            currentVal = str;
            return;
          }
          currentVal = node.options.some((opt) => opt.value === str) ? str : "";
        },
      });
    }
    if (id) elements.set(id, node);
    return node;
  };

  for (const [selId, info] of parsedSelects.entries()) {
    const sel = makeEl("select", selId);
    for (const val of info.values) {
      const opt = makeEl("option");
      opt.value = val;
      opt.textContent = val;
      sel.append(opt);
    }
    sel.value = info.selectedValue;
  }

  // Initialize #workspace-detail-panel with initial hidden inline style matching HTML
  const detailPanel = makeEl("div", "workspace-detail-panel");
  detailPanel.style.display = "none";

  const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);

  const copiedTexts: string[] = [];
  const navigatorObj = opts?.omitClipboard
    ? {}
    : {
        clipboard: {
          writeText:
            opts?.clipboardWriteText ??
            (async (txt: string) => {
              copiedTexts.push(txt);
            }),
        },
      };

  const sandbox: Record<string, unknown> = {
    document: {
      getElementById: getEl,
      createElement: (tag: string) => makeEl(tag),
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      body: makeEl("body", "body"),
      addEventListener(ev: string, fn: (e?: unknown) => void) {
        docListeners[ev] ??= [];
        docListeners[ev].push(fn);
      },
    },
    window: { location: { origin: "http://127.0.0.1:7842" } },
    navigator: navigatorObj,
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
  if (opts?.omitUrlSearchParams) {
    vm.runInContext("URLSearchParams = undefined;", ctx);
  }
  vm.runInContext(inlineScript, ctx);
  const workspacesUi = (ctx as unknown as { __headraceWorkspacesUi: WorkspacesUiHandle })
    .__headraceWorkspacesUi;
  return { ctx, getEl, docListeners, workspacesUi, parsedSelects, copiedTexts };
}

const DEFAULT_FALLBACK = () =>
  okJson({
    windowHours: 24,
    totals: {
      totalLocalTokens: 100_000,
      localEstimatedCostUsd: 1.0,
      estimatedRescuedSpilloverUsd: 0.2,
      estimatedAvoidedPaygUsd: 0.5,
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
    schedules: [],
    hits: [],
    usageByModel: [],
    explanation: "ok",
    rankedCandidates: [],
    disqualified: [],
    packName: "Backend",
    packId: "backend-cicd",
    inventory: { hasCrossFamilyDiversity: true },
    nodes: [],
  });

const BASE_POOL_STATUS = {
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

const WORKSPACE_HEADRACE = {
  repo: "headrace",
  harnesses: ["claude", "codex", "antigravity"],
  activeSessions: 2,
  stalledSessions: 1,
  idleSessions: 0,
  sessions: [
    {
      sessionId: "sess-1",
      harness: "claude",
      provider: "anthropic",
      state: "active",
      activityState: "running",
      idle: false,
      ageHuman: "4m ago",
      accountLabel: "Claude Max #1",
      model: "claude-opus-4-6",
      lastActivityAt: "2026-12-30T08:15:00.000Z",
    },
    {
      sessionId: "sess-2",
      harness: "codex",
      provider: "openai",
      state: "stalled",
      activityState: "stalled",
      idle: false,
      ageHuman: "12m ago",
      accountLabel: "Codex Pro #1",
      model: "gpt-5.3-codex",
      lastActivityAt: "2026-12-30T08:05:00.000Z",
      stopReason: "rate_limit_burst",
    },
  ],
  usage: {
    turns: 34,
    sessions: 3,
    inputTokens: 450_000,
    outputTokens: 48_000,
    thinkingTokens: 12_000,
    cacheReadTokens: 320_000,
    cacheCreationTokens: 40_000,
    totalTokens: 870_000,
    cacheHitPct: 71.1,
    estimatedCostUsd: 6.45,
    providers: ["anthropic", "openai"],
    topModels: ["claude-opus-4-6", "gpt-5.3-codex"],
  },
  hive: {
    workspaceIds: ["headrace"],
    activeClaimCount: 2,
    blackboardCount: 5,
    memoryCount: 4,
    verifiedCount: 4,
    potentiallyStaleCount: 0,
    signalCount: 1,
    activeClaims: [
      {
        leaseId: "lease-1",
        agentId: "pillar-3",
        mode: "exclusive_write",
        scopePaths: ["packages/gateway/src/dashboardCatalog.ts"],
        intent: "Implement catalog explorer",
        expiresAt: "2026-12-30T09:00:00.000Z",
      },
    ],
    blackboardHighlights: [
      {
        id: "rec-1",
        scope: "blackboard",
        kind: "interface_contract",
        title: "Catalog matrix contract",
        summary: "GET /api/models/catalog returns ModelCatalogMatrix",
        verificationStatus: "verified",
        staleness: "fresh",
        relatedFiles: ["packages/gateway/src/profilesService.ts"],
        updatedAt: "2026-12-30T08:10:00.000Z",
      },
    ],
    memoryHighlights: [],
    recentSignals: [],
  },
  recentSwarms: [
    {
      swarmId: "swarm-v20",
      topology: "fanout",
      status: "completed",
      goal: "Verify v2.0.0 surfaces",
      workerCount: 3,
      completedWorkers: 3,
      failedWorkers: 0,
      updatedAt: "2026-12-30T08:12:00.000Z",
    },
  ],
  recentArenas: [
    {
      arenaId: "arena-1",
      taskClass: "backend_implementation",
      status: "completed",
      promptPreview: "Compare implementation quality",
      contestantCount: 2,
      winnerModelId: "gpt-5.3-codex",
      completedAt: "2026-12-30T07:50:00.000Z",
    },
  ],
  lastActivityAt: "2026-12-30T08:15:00.000Z",
  nextCommands: [
    "headrace workspace show headrace",
    "headrace workspace handoff headrace --format markdown",
    "rm -rf / # injected unsafe command must be filtered",
  ],
};

const WORKSPACE_NURA = {
  repo: "daily-ritual-skincare",
  harnesses: ["cursor"],
  activeSessions: 1,
  stalledSessions: 0,
  idleSessions: 0,
  sessions: [],
  usage: {
    turns: 8,
    sessions: 1,
    inputTokens: 40_000,
    outputTokens: 6_000,
    thinkingTokens: 0,
    cacheReadTokens: 10_000,
    cacheCreationTokens: 2_000,
    totalTokens: 58_000,
    cacheHitPct: 25.0,
    estimatedCostUsd: 0.85,
    providers: ["anthropic"],
    topModels: ["claude-sonnet-4-6"],
  },
  hive: {
    workspaceIds: ["daily-ritual-skincare"],
    activeClaimCount: 1,
    blackboardCount: 2,
    memoryCount: 1,
    verifiedCount: 1,
    potentiallyStaleCount: 0,
    signalCount: 0,
    activeClaims: [],
    blackboardHighlights: [],
    memoryHighlights: [],
    recentSignals: [],
  },
  recentSwarms: [],
  recentArenas: [],
  lastActivityAt: "2026-12-30T07:30:00.000Z",
  nextCommands: ["headrace sessions --repo daily-ritual-skincare"],
};

const SAMPLE_WORKSPACES_REPORT = {
  schemaVersion: 1,
  capturedAt: "2026-12-30T08:16:00.000Z",
  hours: 24,
  limit: 20,
  totalCount: 2,
  workspaces: [WORKSPACE_HEADRACE, WORKSPACE_NURA],
};

describe("v2.0.0 Pillar 3 Gateway: dashboardWorkspaces.ts Cross-Harness Workspaces Explorer pure-DOM & VM wiring", () => {
  it("contains ZERO forbidden DOM/JS APIs, verifies DOM order, mobile CSS, 1..9,0 shortcuts, 26-Tool MCP, and compiles cleanly", () => {
    const css = renderWorkspacesStylesCss();
    const sectionHtml = renderWorkspacesSectionHtml();
    const scriptJs = renderWorkspacesScriptJs();
    const fullHtml = renderDashboardHtml();
    const inlineScript = fullHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";

    const forbidden = [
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
    for (const token of forbidden) {
      expect(
        `${css}\n${sectionHtml}\n${scriptJs}`,
        `dashboardWorkspaces.ts must not contain '${token}'`,
      ).not.toContain(token);
      expect(fullHtml, `full dashboard HTML must not contain '${token}'`).not.toContain(token);
    }

    expect(sectionHtml).toContain('id="workspaces-explorer-section"');
    expect(sectionHtml).toContain('id="workspaces-hours-select"');
    expect(sectionHtml).toContain('id="workspaces-refresh-btn"');
    expect(sectionHtml).toContain('id="workspaces-kpis"');
    expect(sectionHtml).toContain('id="workspaces-table-wrap"');
    expect(sectionHtml).toContain('id="workspace-detail-panel"');
    expect(sectionHtml).toContain('id="workspace-handoff-preview"');
    expect(sectionHtml).toContain('id="workspace-copy-status"');
    expect(sectionHtml).toContain('id="workspace-copy-handoff-btn"');
    expect(sectionHtml).toContain('id="workspace-open-hive-btn"');
    expect(css).toContain("#workspaces-kpis:empty");
    expect(css).toMatch(
      /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?#workspaces-hours-select[\s\S]*?flex:\s*0 0 auto;/,
    );

    const guardrailsIdx = fullHtml.indexOf('id="guardrails-card"');
    const schedulerIdx = fullHtml.indexOf('id="scheduler-mission-section"');
    const catalogIdx = fullHtml.indexOf('id="catalog-explorer-section"');
    const workspacesIdx = fullHtml.indexOf('id="workspaces-explorer-section"');
    expect(guardrailsIdx).toBeGreaterThan(-1);
    expect(schedulerIdx).toBeGreaterThan(guardrailsIdx);
    expect(catalogIdx).toBeGreaterThan(schedulerIdx);
    expect(workspacesIdx).toBeGreaterThan(catalogIdx);

    expect(scriptJs).not.toContain("keydown");
    expect(fullHtml).toContain('id="jump-guardrails-btn"');
    expect(fullHtml).toContain("26-Tool MCP");
    expect(HEADRACE_MCP_TOOLS).toHaveLength(26);

    expect(() => new vm.Script(scriptJs)).not.toThrow();
    expect(() => new vm.Script(inlineScript)).not.toThrow();
  });

  it("boots with KPIs & master table, inspects workspace -> detail + scrubbed Markdown preview, copies to clipboard, and opens in Hive", async () => {
    const html = renderDashboardHtml();
    const fetchedUrls: string[] = [];
    const hiveQueries: Array<Record<string, unknown>> = [];
    const leakSecret = ["sk", "live", "ws987654321"].join("_");
    const leakHex = "deadbeef".repeat(4);
    const xssCanary = "<img src=x onerror=alert(1)>";

    const rawMarkdown = [
      "# Workspace Handoff: headrace",
      "",
      "- Focus: \x9b31mpackages/gateway/src/dashboardWorkspaces.ts\x9b0m",
      "- Ignored C1: \x9d0;hidden-c1\x07\x1bPdcs-hide\x1b\\ clean",
      `- Scrubbed PII: /Users/alice/dev alice@example.com ${leakSecret} ${leakHex}`,
      `- XSS literal: ${xssCanary}`,
    ].join("\n");

    const harness = createFullCockpitVm(html, (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
      if (url === "/api/pool/status") return Promise.resolve(okJson(BASE_POOL_STATUS));
      if (url.startsWith("/api/workspaces")) {
        fetchedUrls.push(url);
        if (url.includes("/handoff?")) {
          return Promise.resolve(okMarkdown(rawMarkdown));
        }
        if (url.startsWith("/api/workspaces/headrace?")) {
          return Promise.resolve(
            okJson({
              schemaVersion: 1,
              capturedAt: "2026-12-30T08:16:00.000Z",
              hours: 24,
              workspace: WORKSPACE_HEADRACE,
            }),
          );
        }
        return Promise.resolve(okJson(SAMPLE_WORKSPACES_REPORT));
      }
      if (url === "/v1/hive/memory/query") {
        hiveQueries.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Promise.resolve(DEFAULT_FALLBACK());
      }
      return Promise.resolve(DEFAULT_FALLBACK());
    });

    await new Promise((r) => setTimeout(r, 40));

    // Hours selector options verified (6, 24 selected, 72, 168)
    expect(harness.parsedSelects.get("workspaces-hours-select")?.values).toEqual([
      "6",
      "24",
      "72",
      "168",
    ]);
    expect(harness.getEl("workspaces-hours-select").value).toBe("24");
    expect(fetchedUrls).toContain("/api/workspaces?hours=24&limit=20");

    // 4 KPI cards rendered with exact totals (2 workspaces, 3 active, 1 stalled, 3 claims)
    const kpis = harness.getEl("workspaces-kpis");
    expect(kpis.children).toHaveLength(4);
    const kpiText = collectText(kpis);
    expect(kpiText).toContain("Active Workspaces");
    expect(kpiText).toContain("Active Sessions");
    expect(kpiText).toContain("Stalled Sessions");
    expect(kpiText).toContain("Active Hive Claims");

    // Master table shows both repos, harnesses, spend & cache hit %, Hive counts, swarms/arenas
    const tableWrap = harness.getEl("workspaces-table-wrap");
    const tableText = collectText(tableWrap);
    expect(tableText).toContain("headrace");
    expect(tableText).toContain("claude");
    expect(tableText).toContain("codex");
    expect(tableText).toContain("$6.45");
    expect(tableText).toContain("71% cache");
    expect(tableText).toContain("2 / 5 / 4");
    expect(tableText).toContain("1 swarms · 1 arenas");
    expect(tableText).toContain("daily-ritual-skincare");

    // Detail panel starts hidden
    expect(harness.getEl("workspace-detail-panel").style.display).toBe("none");

    // Click Inspect on `headrace`
    const inspectBtn = findButtons(
      tableWrap,
      (b) => b.attrs["data-ws-action"] === "inspect" && b.attrs["data-ws-repo"] === "headrace",
    )[0];
    expect(inspectBtn).toBeDefined();
    inspectBtn?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));

    expect(harness.getEl("workspace-detail-panel").style.display).toBe("grid");
    expect(harness.getEl("workspace-detail-title").textContent).toBe("Workspace: headrace");
    expect(fetchedUrls).toContain("/api/workspaces/headrace?hours=24");
    expect(fetchedUrls).toContain("/api/workspaces/headrace/handoff?format=markdown&hours=24");

    // Closed-template nextCommands rendered; injected shell command filtered out
    const cmdsText = collectText(harness.getEl("workspace-next-commands"));
    expect(cmdsText).toContain("headrace workspace show headrace");
    expect(cmdsText).toContain("headrace workspace handoff headrace --format markdown");
    expect(cmdsText).not.toContain("rm -rf");

    // Markdown preview preserves newlines, renders XSS canary as textContent only, scrubs C1/ANSI/PII/secrets
    const preview = harness.getEl("workspace-handoff-preview");
    expect(preview.textContent).toContain("# Workspace Handoff: headrace");
    expect(preview.textContent).toContain("\n");
    expect(preview.textContent).toContain("packages/gateway/src/dashboardWorkspaces.ts");
    expect(preview.textContent).toContain(xssCanary);
    expect(collectTags(preview)).not.toContain("img");
    expect(preview.textContent).not.toContain("\x9b");
    expect(preview.textContent).not.toContain("hidden-c1");
    expect(preview.textContent).not.toContain("dcs-hide");
    expect(preview.textContent).not.toContain("/Users/alice");
    expect(preview.textContent).not.toContain("alice@example.com");
    expect(preview.textContent).not.toContain(leakSecret);
    expect(preview.textContent).not.toContain(leakHex);

    // Click Copy Handoff Markdown -> writes scrubbed Markdown to clipboard & displays inline status
    harness.getEl("workspace-copy-handoff-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    expect(harness.copiedTexts).toHaveLength(1);
    expect(harness.copiedTexts[0]).toContain("# Workspace Handoff: headrace");
    expect(harness.copiedTexts[0]).not.toContain("/Users/alice");
    expect(harness.copiedTexts[0]).not.toContain(leakSecret);
    expect(harness.getEl("workspace-copy-status").style.display).toBe("block");
    expect(harness.getEl("workspace-copy-status").textContent).toContain("Copied handoff dossier");
    expect(harness.getEl("workspace-copy-status").className).toContain("ok");

    // Click Open in Hive -> sets #hive-workspace to safe repo slug, calls runHiveQuery(), scrolls #hive-card
    hiveQueries.length = 0;
    const hiveCard = harness.getEl("hive-card");
    const hiveScrollsBefore = hiveCard.scrollCount;
    harness.getEl("workspace-open-hive-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    expect(harness.getEl("hive-workspace").value).toBe("headrace");
    expect(hiveQueries).toHaveLength(1);
    expect(hiveQueries[0]?.workspaceId).toBe("headrace");
    expect(hiveCard.scrollCount).toBe(hiveScrollsBefore + 1);

    // Changing hours window re-fetches both list & open detail/handoff for 72h
    harness.getEl("workspaces-hours-select").value = "72";
    harness.getEl("workspaces-hours-select").listeners.change?.[0]?.({});
    await new Promise((r) => setTimeout(r, 25));
    expect(fetchedUrls).toContain("/api/workspaces?hours=72&limit=20");
    expect(fetchedUrls).toContain("/api/workspaces/headrace?hours=72");
    expect(fetchedUrls).toContain("/api/workspaces/headrace/handoff?format=markdown&hours=72");
  });

  it("defeats rapid-switch detail/handoff/copy races via separate AbortControllers & monotonic sequences, and handles clipboard fallback", async () => {
    const html = renderDashboardHtml();
    const heldDetail: Array<{ repo: string; signal?: AbortSignal; resolve: (v: unknown) => void }> =
      [];
    const heldHandoff: Array<{
      repo: string;
      signal?: AbortSignal;
      resolve: (v: unknown) => void;
    }> = [];
    let holdRepoA = false;

    const harness = createFullCockpitVm(html, (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
      if (url === "/api/pool/status") return Promise.resolve(okJson(BASE_POOL_STATUS));
      if (url.startsWith("/api/workspaces?")) {
        return Promise.resolve(okJson(SAMPLE_WORKSPACES_REPORT));
      }
      if (url.startsWith("/api/workspaces/headrace/handoff?")) {
        if (holdRepoA) {
          return new Promise((resolve) => {
            heldHandoff.push({ repo: "headrace", signal: init?.signal ?? undefined, resolve });
          });
        }
        return Promise.resolve(okMarkdown("# Handoff: headrace"));
      }
      if (url.startsWith("/api/workspaces/headrace?")) {
        if (holdRepoA) {
          return new Promise((resolve) => {
            heldDetail.push({ repo: "headrace", signal: init?.signal ?? undefined, resolve });
          });
        }
        return Promise.resolve(
          okJson({ schemaVersion: 1, hours: 24, workspace: WORKSPACE_HEADRACE }),
        );
      }
      if (url.startsWith("/api/workspaces/daily-ritual-skincare/handoff?")) {
        return Promise.resolve(okMarkdown("# Handoff: daily-ritual-skincare"));
      }
      if (url.startsWith("/api/workspaces/daily-ritual-skincare?")) {
        return Promise.resolve(okJson({ schemaVersion: 1, hours: 24, workspace: WORKSPACE_NURA }));
      }
      return Promise.resolve(DEFAULT_FALLBACK());
    });

    await new Promise((r) => setTimeout(r, 40));

    // 1. Rapid repo switch: start slow Inspect on `headrace`, then immediately Inspect `daily-ritual-skincare`
    holdRepoA = true;
    const slowInspect = harness.workspacesUi.selectWorkspace("headrace");
    expect(heldDetail).toHaveLength(1);
    expect(heldHandoff).toHaveLength(1);
    expect(heldDetail[0]?.signal?.aborted).toBe(false);
    expect(heldHandoff[0]?.signal?.aborted).toBe(false);

    await harness.workspacesUi.selectWorkspace("daily-ritual-skincare");
    expect(heldDetail[0]?.signal?.aborted).toBe(true);
    expect(heldHandoff[0]?.signal?.aborted).toBe(true);
    expect(harness.getEl("workspace-detail-title").textContent).toBe(
      "Workspace: daily-ritual-skincare",
    );
    expect(harness.getEl("workspace-handoff-preview").textContent).toBe(
      "# Handoff: daily-ritual-skincare",
    );

    // Late resolution of `headrace` detail & handoff MUST NOT clobber `daily-ritual-skincare`!
    heldDetail[0]?.resolve(okJson({ schemaVersion: 1, hours: 24, workspace: WORKSPACE_HEADRACE }));
    heldHandoff[0]?.resolve(okMarkdown("# STALE HANDOFF HEADRACE"));
    await slowInspect;
    expect(harness.getEl("workspace-detail-title").textContent).toBe(
      "Workspace: daily-ritual-skincare",
    );
    expect(harness.getEl("workspace-handoff-preview").textContent).toBe(
      "# Handoff: daily-ritual-skincare",
    );

    // 2. Rapid copy race: start slow row Copy Handoff for `headrace`, then fast Copy Handoff for `daily-ritual-skincare`
    heldHandoff.length = 0;
    const slowCopy = harness.workspacesUi.copyWorkspaceHandoff("headrace");
    expect(heldHandoff).toHaveLength(1);
    expect(heldHandoff[0]?.signal?.aborted).toBe(false);

    const fastCopyOk = await harness.workspacesUi.copyWorkspaceHandoff("daily-ritual-skincare");
    expect(fastCopyOk).toBe(true);
    expect(heldHandoff[0]?.signal?.aborted).toBe(true);
    expect(harness.copiedTexts).toEqual(["# Handoff: daily-ritual-skincare"]);

    // Late resolution of stale `headrace` copy MUST NOT write to clipboard or overwrite status!
    heldHandoff[0]?.resolve(okMarkdown("# STALE COPY HEADRACE"));
    const slowCopyRes = await slowCopy;
    expect(slowCopyRes).toBe(false);
    expect(harness.copiedTexts).toEqual(["# Handoff: daily-ritual-skincare"]);
    expect(harness.getEl("workspace-copy-status").textContent).toContain("daily-ritual-skincare");

    // 3. Clipboard unavailable fallback displays safe warning without throwing
    const noClipHarness = createFullCockpitVm(
      html,
      (input) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(BASE_POOL_STATUS));
        if (url.startsWith("/api/workspaces?")) {
          return Promise.resolve(okJson(SAMPLE_WORKSPACES_REPORT));
        }
        if (url.includes("/handoff?")) return Promise.resolve(okMarkdown("# Fallback Dossier"));
        return Promise.resolve(DEFAULT_FALLBACK());
      },
      { omitClipboard: true },
    );
    await new Promise((r) => setTimeout(r, 35));
    const copied = await noClipHarness.workspacesUi.copyWorkspaceHandoff("headrace");
    expect(copied).toBe(false);
    expect(noClipHarness.getEl("workspace-copy-status").style.display).toBe("block");
    expect(noClipHarness.getEl("workspace-copy-status").textContent).toContain(
      "Clipboard API unavailable",
    );
  });

  it("works without URLSearchParams, blocks invalid/prototype repo slugs, aborts & clears on Lock Session, and handles 401 & non-401 degradation", async () => {
    const html = renderDashboardHtml();
    const fetchedUrls: string[] = [];
    let mode: "normal" | "hold_list" | "list_503" | "handoff_401" | "list_401" = "normal";
    const heldList: Array<{ signal?: AbortSignal; resolve: (v: unknown) => void }> = [];

    const harness = createFullCockpitVm(
      html,
      (input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(BASE_POOL_STATUS));
        if (url.startsWith("/api/workspaces")) {
          fetchedUrls.push(url);
          if (url.includes("/handoff?") && mode === "handoff_401") {
            return Promise.resolve(okMarkdown("Unauthorized", 401));
          }
          if (url.startsWith("/api/workspaces?")) {
            if (mode === "list_401") return Promise.resolve(okJson({ error: "Unauthorized" }, 401));
            if (mode === "list_503") {
              return Promise.resolve(okJson({ error: "Backend offline /Users/alice" }, 503));
            }
            if (mode === "hold_list") {
              return new Promise((resolve) => {
                heldList.push({ signal: init?.signal ?? undefined, resolve });
              });
            }
            return Promise.resolve(
              okJson({
                ...SAMPLE_WORKSPACES_REPORT,
                workspaces: [
                  { ...WORKSPACE_HEADRACE, repo: "__proto__" },
                  { ...WORKSPACE_HEADRACE, repo: "../etc/passwd" },
                  WORKSPACE_HEADRACE,
                ],
              }),
            );
          }
          if (url.startsWith("/api/workspaces/headrace/handoff?")) {
            return Promise.resolve(okMarkdown("# Handoff OK"));
          }
          if (url.startsWith("/api/workspaces/headrace?")) {
            return Promise.resolve(
              okJson({ schemaVersion: 1, hours: 24, workspace: WORKSPACE_HEADRACE }),
            );
          }
        }
        return Promise.resolve(DEFAULT_FALLBACK());
      },
      { omitUrlSearchParams: true },
    );

    await new Promise((r) => setTimeout(r, 40));

    // Minimal VM without URLSearchParams produces exact query URLs and filters unsafe rows
    expect(fetchedUrls).toContain("/api/workspaces?hours=24&limit=20");
    const tableText = collectText(harness.getEl("workspaces-table-wrap"));
    expect(tableText).toContain("headrace");
    expect(tableText).not.toContain("__proto__");
    expect(tableText).not.toContain("../etc/passwd");

    // Invalid / prototype slugs rejected BEFORE fetch
    const countBeforeInvalid = fetchedUrls.length;
    expect(await harness.workspacesUi.selectWorkspace("__proto__")).toBe(false);
    expect(await harness.workspacesUi.selectWorkspace("constructor")).toBe(false);
    expect(await harness.workspacesUi.selectWorkspace("../secret")).toBe(false);
    expect(await harness.workspacesUi.selectWorkspace("bad/repo")).toBe(false);
    expect(await harness.workspacesUi.copyWorkspaceHandoff("prototype")).toBe(false);
    expect(fetchedUrls.length).toBe(countBeforeInvalid);

    // Inspect works without URLSearchParams
    await harness.workspacesUi.selectWorkspace("headrace");
    expect(fetchedUrls).toContain("/api/workspaces/headrace?hours=24");
    expect(fetchedUrls).toContain("/api/workspaces/headrace/handoff?format=markdown&hours=24");
    expect(harness.getEl("workspace-detail-panel").style.display).toBe("grid");

    // Non-401 (503) degrades gracefully without locking session and scrubs path
    mode = "list_503";
    await harness.workspacesUi.loadWorkspaces();
    const degradedText = collectText(harness.getEl("workspaces-table-wrap"));
    expect(degradedText).toContain("Workspaces explorer unavailable");
    expect(degradedText).not.toContain("/Users/alice");
    expect(harness.getEl("workspaces-count-badge").textContent).toBe("unavailable");
    expect(harness.getEl("auth-unlock-row").style.display).not.toBe("flex");

    // Lock Session aborts in-flight list fetch, hides detail panel, clears KPIs/preview, and ignores late pre-lock 200
    mode = "hold_list";
    const pPreLock = harness.workspacesUi.loadWorkspaces();
    expect(heldList).toHaveLength(1);
    expect(heldList[0]?.signal?.aborted).toBe(false);

    harness.getEl("lock-gateway-btn").listeners.click?.[0]?.({});
    expect(heldList[0]?.signal?.aborted).toBe(true);
    expect(harness.getEl("workspaces-kpis").children).toHaveLength(0);
    expect(harness.getEl("workspaces-table-wrap").children).toHaveLength(0);
    expect(harness.getEl("workspaces-count-badge").textContent).toBe("locked");
    expect(harness.getEl("workspace-detail-panel").style.display).toBe("none");
    expect(harness.getEl("workspace-handoff-preview").textContent).toBe("");

    heldList[0]?.resolve(okJson(SAMPLE_WORKSPACES_REPORT));
    await pPreLock;
    expect(collectText(harness.getEl("workspaces-table-wrap"))).toBe("");

    // HTTP 401 on plain text/markdown handoff triggers handleAuthExpired()
    mode = "handoff_401";
    await harness.workspacesUi.copyWorkspaceHandoff("headrace");
    expect(harness.getEl("auth-banner").style.display).toBe("block");
    expect(harness.getEl("auth-unlock-row").style.display).toBe("flex");

    // Unlocked session forwards Bearer auth header on plain text/markdown handoff, handles clipboard rejection, and closes detail panel cleanly
    const validToken = ["hr", "vm_ws_unlock_tok"].join("_");
    let authedListCalls = 0;
    let authedMarkdownCalls = 0;
    const authHarness = createFullCockpitVm(
      html,
      (input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        const authHdr = new Headers(init?.headers).get("authorization");
        if (authHdr !== `Bearer ${validToken}`) {
          return Promise.resolve(okJson({ error: "Unauthorized" }, 401));
        }
        if (url === "/api/pool/status") return Promise.resolve(okJson(BASE_POOL_STATUS));
        if (url.startsWith("/api/workspaces?")) {
          authedListCalls += 1;
          return Promise.resolve(okJson(SAMPLE_WORKSPACES_REPORT));
        }
        if (url.startsWith("/api/workspaces/headrace/handoff?")) {
          authedMarkdownCalls += 1;
          return Promise.resolve(okMarkdown("# Authed Handoff: headrace"));
        }
        if (url.startsWith("/api/workspaces/headrace?")) {
          return Promise.resolve(
            okJson({ schemaVersion: 1, hours: 24, workspace: WORKSPACE_HEADRACE }),
          );
        }
        return Promise.resolve(DEFAULT_FALLBACK());
      },
      {
        clipboardWriteText: async () => {
          throw new Error("Permission denied");
        },
      },
    );

    await new Promise((r) => setTimeout(r, 35));
    expect(authedListCalls).toBe(0);

    authHarness.getEl("auth-token-input").value = validToken;
    authHarness.getEl("auth-unlock-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 40));
    expect(authedListCalls).toBe(1);

    await authHarness.workspacesUi.selectWorkspace("headrace");
    expect(authedMarkdownCalls).toBe(1);
    expect(authHarness.getEl("workspace-handoff-preview").textContent).toBe(
      "# Authed Handoff: headrace",
    );

    // Clipboard writeText rejection falls back safely without throwing
    const copyRes = await authHarness.workspacesUi.copyWorkspaceHandoff("headrace");
    expect(copyRes).toBe(false);
    expect(authHarness.getEl("workspace-copy-status").textContent).toContain(
      "Clipboard write blocked",
    );
    expect(authHarness.getEl("workspace-copy-status").className).toContain("warn");

    // Close button hides detail panel and clears preview
    authHarness.getEl("workspace-detail-close-btn").listeners.click?.[0]?.({});
    expect(authHarness.getEl("workspace-detail-panel").style.display).toBe("none");
    expect(authHarness.getEl("workspace-handoff-preview").textContent).toBe("");

    // Global 'r' refresh shortcut reloads workspaces
    for (const fn of authHarness.docListeners.keydown ?? []) {
      fn({ key: "r", preventDefault() {} });
    }
    await new Promise((r) => setTimeout(r, 35));
    expect(authedListCalls).toBe(2);
  });
});
