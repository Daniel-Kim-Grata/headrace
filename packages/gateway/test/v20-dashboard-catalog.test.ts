import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  renderCatalogScriptJs,
  renderCatalogSectionHtml,
  renderCatalogStylesCss,
} from "../src/dashboardCatalog.js";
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

interface CatalogUiHandle {
  loadCatalog: (opts?: {
    taskClass?: string;
    provider?: string;
    availableOnly?: boolean;
  }) => Promise<unknown>;
  renderCatalog: (matrix: unknown) => void;
  clearCatalogView: () => void;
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
    headers: new Headers(),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function createFullCockpitVm(
  html: string,
  mockFetch: (input: string | URL, init?: RequestInit) => Promise<unknown>,
  opts?: { omitUrlSearchParams?: boolean },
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

  const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);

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
  if (opts?.omitUrlSearchParams) {
    vm.runInContext("URLSearchParams = undefined;", ctx);
  }
  vm.runInContext(inlineScript, ctx);
  const catalogUi = (ctx as unknown as { __headraceCatalogUi: CatalogUiHandle })
    .__headraceCatalogUi;
  return { ctx, getEl, docListeners, catalogUi, parsedSelects };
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
    workspaces: [],
    schedules: [],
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

const SAMPLE_CATALOG_MATRIX = {
  schemaVersion: 1,
  capturedAt: "2026-12-30T08:00:00.000Z",
  filter: {
    taskClass: "quant_math_modeling",
    availableOnly: false,
  },
  summary: {
    totalModels: 3,
    availableModels: 2,
    providers: ["anthropic", "antigravity", "openai"],
  },
  entries: [
    {
      modelId: "gpt-5.3-codex",
      family: "openai",
      providers: ["openai"],
      contextWindow: 400_000,
      capabilities: ["tool_use", "extended_thinking", "structured_output"],
      paygBlendedCostPer1M: 7.5,
      available: true,
      availableAccountCount: 1,
      totalAccountCount: 1,
      bestRemainingPercent: 86,
      empiricalTrials: 14,
      rankScore: 0.942,
      scores: {
        architecture_planning: 0.91,
        backend_implementation: 0.95,
        frontend_ui_design: 0.85,
        bug_triage_debugging: 0.93,
        adversarial_code_review: 0.92,
        browser_e2e_qa: 0.84,
        mobile_qa: 0.82,
        multimodal_creative_review: 0.8,
        copy_and_scriptwriting: 0.86,
        quant_math_modeling: 0.942,
        fast_indexing_grep: 0.88,
      },
      accounts: [
        {
          accountId: "codex-pro-1",
          accountLabel: "Codex Pro #1",
          provider: "openai",
          billingKind: "subscription",
          available: true,
          remainingPercent: 86,
          hoursUntilReset: 5.5,
          paceStatus: "surplus_expiring",
        },
      ],
    },
    {
      modelId: "claude-opus-4-6",
      family: "anthropic",
      providers: ["anthropic", "antigravity"],
      contextWindow: 1_000_000,
      capabilities: ["tool_use", "vision", "extended_thinking", "long_context"],
      paygBlendedCostPer1M: 18.0,
      available: true,
      availableAccountCount: 2,
      totalAccountCount: 2,
      bestRemainingPercent: 72,
      empiricalTrials: 9,
      rankScore: 0.918,
      scores: {
        architecture_planning: 0.96,
        backend_implementation: 0.94,
        frontend_ui_design: 0.92,
        bug_triage_debugging: 0.93,
        adversarial_code_review: 0.95,
        browser_e2e_qa: 0.85,
        mobile_qa: 0.83,
        multimodal_creative_review: 0.88,
        copy_and_scriptwriting: 0.94,
        quant_math_modeling: 0.918,
        fast_indexing_grep: 0.78,
      },
      accounts: [
        {
          accountId: "agy-primary",
          accountLabel: "Antigravity Primary",
          provider: "antigravity",
          billingKind: "subscription",
          poolId: "3p",
          available: true,
          remainingPercent: 72,
          hoursUntilReset: 3.2,
          paceStatus: "surplus_expiring",
        },
        {
          accountId: "claude-max-1",
          accountLabel: "Claude Max #1",
          provider: "anthropic",
          billingKind: "subscription",
          available: true,
          remainingPercent: 45,
          hoursUntilReset: 72,
          paceStatus: "on_pace",
        },
      ],
    },
    {
      modelId: "gemini-4-neon-high",
      family: "google",
      providers: ["antigravity"],
      contextWindow: 1_000_000,
      capabilities: ["tool_use", "vision", "long_context"],
      paygBlendedCostPer1M: 5.0,
      available: false,
      availableAccountCount: 0,
      totalAccountCount: 1,
      bestRemainingPercent: null,
      empiricalTrials: 0,
      rankScore: 0.89,
      scores: {
        architecture_planning: 0.89,
        backend_implementation: 0.88,
        frontend_ui_design: 0.9,
        bug_triage_debugging: 0.86,
        adversarial_code_review: 0.87,
        browser_e2e_qa: 0.91,
        mobile_qa: 0.89,
        multimodal_creative_review: 0.93,
        copy_and_scriptwriting: 0.85,
        quant_math_modeling: 0.89,
        fast_indexing_grep: 0.9,
      },
      accounts: [
        {
          accountId: "agy-primary",
          accountLabel: "Antigravity Primary",
          provider: "antigravity",
          billingKind: "subscription",
          poolId: "gemini",
          available: false,
          reason: "quota_exhausted",
          remainingPercent: 0,
          hoursUntilReset: 1.5,
          paceStatus: "exhausted",
        },
      ],
    },
  ],
};

describe("v2.0.0 Pillar 3 Gateway: dashboardCatalog.ts Model Catalog Explorer pure-DOM & VM wiring", () => {
  it("contains ZERO forbidden DOM/JS APIs, verifies DOM order, mobile CSS, 1..9,0 shortcuts, 26-Tool MCP, and compiles cleanly", () => {
    const css = renderCatalogStylesCss();
    const sectionHtml = renderCatalogSectionHtml();
    const scriptJs = renderCatalogScriptJs();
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
        `dashboardCatalog.ts must not contain '${token}'`,
      ).not.toContain(token);
      expect(fullHtml, `full dashboard HTML must not contain '${token}'`).not.toContain(token);
    }

    // Required element IDs and CSS guards
    expect(sectionHtml).toContain('id="catalog-explorer-section"');
    expect(sectionHtml).toContain('id="catalog-task-class-select"');
    expect(sectionHtml).toContain('id="catalog-provider-select"');
    expect(sectionHtml).toContain('id="catalog-available-only"');
    expect(sectionHtml).toContain('id="catalog-refresh-btn"');
    expect(sectionHtml).toContain('id="catalog-kpis"');
    expect(sectionHtml).toContain('id="catalog-table-wrap"');
    expect(css).toContain("#catalog-kpis:empty");
    expect(css).toMatch(
      /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?#catalog-task-class-select[\s\S]*?flex:\s*0 0 auto;/,
    );

    // Exact section DOM order: #guardrails-card < #scheduler-mission-section < #catalog-explorer-section < #workspaces-explorer-section
    const guardrailsIdx = fullHtml.indexOf('id="guardrails-card"');
    const schedulerIdx = fullHtml.indexOf('id="scheduler-mission-section"');
    const catalogIdx = fullHtml.indexOf('id="catalog-explorer-section"');
    const workspacesIdx = fullHtml.indexOf('id="workspaces-explorer-section"');
    expect(guardrailsIdx).toBeGreaterThan(-1);
    expect(schedulerIdx).toBeGreaterThan(guardrailsIdx);
    expect(catalogIdx).toBeGreaterThan(schedulerIdx);
    expect(workspacesIdx).toBeGreaterThan(catalogIdx);

    // Zero new numeric shortcuts; 1..9, 0 and 26-Tool MCP preserved
    expect(scriptJs).not.toContain("keydown");
    expect(fullHtml).toContain('id="jump-telemetry-btn"');
    expect(fullHtml).toContain('id="jump-guardrails-btn"');
    expect(fullHtml).toContain("26-Tool MCP");
    expect(HEADRACE_MCP_TOOLS).toHaveLength(26);

    expect(() => new vm.Script(scriptJs)).not.toThrow();
    expect(() => new vm.Script(inlineScript)).not.toThrow();
  });

  it("loads catalog on boot, filters via taskClass/provider/availableOnly, renders KPIs & table, and triggers Simulate -> #route-class + runRoute() + scroll", async () => {
    const html = renderDashboardHtml();
    const catalogUrls: string[] = [];
    const routeExplainBodies: Array<Record<string, unknown>> = [];

    const harness = createFullCockpitVm(html, (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
      if (url === "/api/pool/status") return Promise.resolve(okJson(BASE_POOL_STATUS));
      if (url.startsWith("/api/models/catalog")) {
        catalogUrls.push(url);
        return Promise.resolve(okJson(SAMPLE_CATALOG_MATRIX));
      }
      if (url === "/api/route/explain") {
        routeExplainBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Promise.resolve(DEFAULT_FALLBACK());
      }
      return Promise.resolve(DEFAULT_FALLBACK());
    });

    await new Promise((r) => setTimeout(r, 40));

    // All 11 canonical TaskClasses + 7 providers exist in selects
    const tcOpts = harness.parsedSelects.get("catalog-task-class-select")?.values ?? [];
    for (const tc of [
      "",
      "architecture_planning",
      "backend_implementation",
      "frontend_ui_design",
      "bug_triage_debugging",
      "adversarial_code_review",
      "browser_e2e_qa",
      "mobile_qa",
      "multimodal_creative_review",
      "copy_and_scriptwriting",
      "quant_math_modeling",
      "fast_indexing_grep",
    ]) {
      expect(tcOpts).toContain(tc);
    }
    const provOpts = harness.parsedSelects.get("catalog-provider-select")?.values ?? [];
    for (const prov of [
      "",
      "openai",
      "anthropic",
      "google",
      "antigravity",
      "openrouter",
      "local",
      "custom",
    ]) {
      expect(provOpts).toContain(prov);
    }

    // Boot called /api/models/catalog with no bare ?
    expect(catalogUrls).toEqual(["/api/models/catalog"]);

    // 4 KPI cards rendered with exact metrics (2 unique expiring surplus pools: codex-pro-1 & agy-primary::3p)
    const kpis = harness.getEl("catalog-kpis");
    expect(kpis.children).toHaveLength(4);
    const kpiText = collectText(kpis);
    expect(kpiText).toContain("Models Matched");
    expect(kpiText).toContain("Pool-Available");
    expect(kpiText).toContain("Top Ranked Model");
    expect(kpiText).toContain("gpt-5.3-codex");
    expect(kpiText).toContain("Expiring Surplus Pools");
    expect(kpiText).toContain("2");

    // Table renders model IDs, family, context window, capabilities, rank score, pace badges, reset ETA
    const tableWrap = harness.getEl("catalog-table-wrap");
    const tableText = collectText(tableWrap);
    expect(tableText).toContain("gpt-5.3-codex");
    expect(tableText).toContain("400k ctx");
    expect(tableText).toContain("extended_thinking");
    expect(tableText).toContain("0.942");
    expect(tableText).toContain("Codex Pro #1");
    expect(tableText).toContain("86% left");
    expect(tableText).toContain("SURPLUS");
    expect(tableText).toContain("resets 5.5h");
    expect(tableText).toContain("claude-opus-4-6");
    expect(tableText).toContain("1M ctx");
    expect(tableText).toContain("Antigravity Primary [3p]");
    expect(tableText).toContain("EXHAUSTED");
    expect(tableText).toContain("quota_exhausted");

    // Apply all 3 filters -> verify exact query string construction
    harness.getEl("catalog-task-class-select").value = "quant_math_modeling";
    harness.getEl("catalog-task-class-select").listeners.change?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    expect(catalogUrls.at(-1)).toBe("/api/models/catalog?taskClass=quant_math_modeling");

    harness.getEl("catalog-provider-select").value = "antigravity";
    harness.getEl("catalog-provider-select").listeners.change?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    expect(catalogUrls.at(-1)).toBe(
      "/api/models/catalog?taskClass=quant_math_modeling&provider=antigravity",
    );

    harness.getEl("catalog-available-only").checked = true;
    harness.getEl("catalog-available-only").listeners.change?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    expect(catalogUrls.at(-1)).toBe(
      "/api/models/catalog?taskClass=quant_math_modeling&provider=antigravity&availableOnly=true",
    );

    // Click Simulate button -> sets #route-class to active taskClass, runs /api/route/explain, scrolls #route-output
    routeExplainBodies.length = 0;
    const routeOut = harness.getEl("route-output");
    const scrollsBefore = routeOut.scrollCount;
    const simButtons = findButtons(tableWrap, (b) => b.attrs["data-catalog-action"] === "simulate");
    expect(simButtons.length).toBe(3);
    simButtons[0]?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));

    expect(harness.getEl("route-class").value).toBe("quant_math_modeling");
    expect(routeExplainBodies).toHaveLength(1);
    expect(routeExplainBodies[0]?.taskClass).toBe("quant_math_modeling");
    expect(routeOut.scrollCount).toBe(scrollsBefore + 1);

    // When taskClass filter is "" (All), Simulate preserves existing #route-class and still invokes runRoute()
    harness.getEl("catalog-task-class-select").value = "";
    harness.getEl("route-class").value = "adversarial_code_review";
    routeExplainBodies.length = 0;
    simButtons[0]?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    expect(harness.getEl("route-class").value).toBe("adversarial_code_review");
    expect(routeExplainBodies).toHaveLength(1);
    expect(routeExplainBodies[0]?.taskClass).toBe("adversarial_code_review");
  });

  it("works in minimal VM without URLSearchParams, defends against XSS/prototype keys/C1 ANSI/secrets, and degrades gracefully on non-401", async () => {
    const html = renderDashboardHtml();
    const urls: string[] = [];
    const xssCanary = "<img src=x onerror=alert(1)>";
    const leakSecret = ["hrgw", "cat", "secret123456"].join("_");
    const leakHex = "abcdef01".repeat(4);
    let failMode = false;

    const harness = createFullCockpitVm(
      html,
      (input) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(BASE_POOL_STATUS));
        if (url.startsWith("/api/models/catalog")) {
          urls.push(url);
          if (failMode) {
            return Promise.resolve(
              okJson(
                {
                  error: `\x9b31mFAIL\x9b0m \x9d0;hidden-c1\x07\x1bPdcs-hide\x1b\\ /Users/alice/private.json alice@example.com ${leakSecret} ${leakHex}`,
                },
                503,
              ),
            );
          }
          return Promise.resolve(
            okJson({
              schemaVersion: 1,
              capturedAt: "2026-12-30T08:00:00.000Z",
              filter: { availableOnly: false },
              summary: { totalModels: 3, availableModels: 1, providers: ["openai"] },
              entries: [
                {
                  modelId: "__proto__",
                  family: "openai",
                  providers: ["openai"],
                  contextWindow: 1000,
                  capabilities: [],
                  paygBlendedCostPer1M: 1,
                  available: true,
                  availableAccountCount: 1,
                  totalAccountCount: 1,
                  bestRemainingPercent: 90,
                  empiricalTrials: 0,
                  rankScore: 0.99,
                  scores: {},
                  accounts: [],
                },
                {
                  modelId: `canary-${xssCanary}`,
                  family: "openai",
                  providers: ["openai"],
                  contextWindow: 128_000,
                  capabilities: ["tool_use"],
                  paygBlendedCostPer1M: 2.5,
                  available: true,
                  availableAccountCount: 1,
                  totalAccountCount: 1,
                  bestRemainingPercent: 50,
                  empiricalTrials: 2,
                  rankScore: 0.85,
                  scores: {},
                  accounts: [],
                },
              ],
            }),
          );
        }
        return Promise.resolve(DEFAULT_FALLBACK());
      },
      { omitUrlSearchParams: true },
    );

    await new Promise((r) => setTimeout(r, 40));

    // Minimal VM without URLSearchParams builds valid manual query strings
    await harness.catalogUi.loadCatalog({
      taskClass: "bug_triage_debugging",
      provider: "openai",
      availableOnly: true,
    });
    expect(urls.at(-1)).toBe(
      "/api/models/catalog?taskClass=bug_triage_debugging&provider=openai&availableOnly=true",
    );

    // Prototype entry filtered out; XSS canary escaped purely via textContent
    const tableWrap = harness.getEl("catalog-table-wrap");
    const renderedText = collectText(tableWrap);
    expect(renderedText).not.toContain("__proto__");
    expect(renderedText).toContain(xssCanary);
    expect(collectTags(tableWrap)).not.toContain("img");

    // Non-401 (503) degrades gracefully inside #catalog-table-wrap with full ANSI/PII/secret scrubbing and DOES NOT lock session
    failMode = true;
    await harness.catalogUi.loadCatalog();
    const errText = collectText(tableWrap);
    expect(errText).toContain("Model catalog unavailable");
    expect(errText).toContain("FAIL");
    expect(errText).not.toContain("\x9b");
    expect(errText).not.toContain("hidden-c1");
    expect(errText).not.toContain("dcs-hide");
    expect(errText).not.toContain("/Users/alice");
    expect(errText).not.toContain("alice@example.com");
    expect(errText).not.toContain(leakSecret);
    expect(errText).not.toContain(leakHex);
    expect(harness.getEl("catalog-kpis").children).toHaveLength(0);
    expect(harness.getEl("catalog-count-badge").textContent).toBe("unavailable");
    expect(harness.getEl("auth-unlock-row").style.display).not.toBe("flex");
  });

  it("defeats out-of-order races via AbortController + catalogReqSeq, aborts & clears on Lock Session, and handles HTTP 401 -> handleAuthExpired", async () => {
    const html = renderDashboardHtml();
    let mode: "normal" | "hold" | "401" = "normal";
    const held: Array<{ signal?: AbortSignal; resolve: (v: unknown) => void }> = [];

    const harness = createFullCockpitVm(html, (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
      if (url === "/api/pool/status") return Promise.resolve(okJson(BASE_POOL_STATUS));
      if (url.startsWith("/api/models/catalog")) {
        if (mode === "401") return Promise.resolve(okJson({ error: "Unauthorized" }, 401));
        if (mode === "hold") {
          return new Promise((resolve) => {
            held.push({ signal: init?.signal ?? undefined, resolve });
          });
        }
        return Promise.resolve(okJson(SAMPLE_CATALOG_MATRIX));
      }
      return Promise.resolve(DEFAULT_FALLBACK());
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(collectText(harness.getEl("catalog-table-wrap"))).toContain("gpt-5.3-codex");

    // 1. Out-of-order race: slow request aborted when newer refresh starts; late resolution ignored
    mode = "hold";
    const pSlow = harness.catalogUi.loadCatalog({ provider: "openai" });
    expect(held).toHaveLength(1);
    expect(held[0]?.signal?.aborted).toBe(false);

    mode = "normal";
    await harness.catalogUi.loadCatalog({ provider: "anthropic" });
    expect(held[0]?.signal?.aborted).toBe(true);

    held[0]?.resolve(
      okJson({
        schemaVersion: 1,
        capturedAt: "2026-12-30T08:00:00.000Z",
        filter: { availableOnly: false },
        summary: { totalModels: 1, availableModels: 1, providers: ["openai"] },
        entries: [
          {
            modelId: "STALE-MODEL-OVERWRITE",
            family: "openai",
            providers: ["openai"],
            contextWindow: 1000,
            capabilities: [],
            paygBlendedCostPer1M: 1,
            available: true,
            availableAccountCount: 1,
            totalAccountCount: 1,
            bestRemainingPercent: 90,
            empiricalTrials: 0,
            rankScore: 0.5,
            scores: {},
            accounts: [],
          },
        ],
      }),
    );
    await pSlow;
    expect(collectText(harness.getEl("catalog-table-wrap"))).not.toContain("STALE-MODEL-OVERWRITE");

    // 2. Lock Session aborts in-flight fetch, clears KPIs & table, and ignores late pre-lock 200
    held.length = 0;
    mode = "hold";
    const pPreLock = harness.catalogUi.loadCatalog();
    expect(held).toHaveLength(1);
    expect(held[0]?.signal?.aborted).toBe(false);

    harness.getEl("lock-gateway-btn").listeners.click?.[0]?.({});
    expect(held[0]?.signal?.aborted).toBe(true);
    expect(harness.getEl("catalog-kpis").children).toHaveLength(0);
    expect(harness.getEl("catalog-table-wrap").children).toHaveLength(0);
    expect(harness.getEl("catalog-count-badge").textContent).toBe("locked");

    held[0]?.resolve(
      okJson({
        schemaVersion: 1,
        capturedAt: "2026-12-30T08:00:00.000Z",
        filter: { availableOnly: false },
        summary: { totalModels: 1, availableModels: 1, providers: ["openai"] },
        entries: [
          {
            modelId: "PRELOCK-CATALOG-LEAK",
            family: "openai",
            providers: ["openai"],
            contextWindow: 1000,
            capabilities: [],
            paygBlendedCostPer1M: 1,
            available: true,
            availableAccountCount: 1,
            totalAccountCount: 1,
            bestRemainingPercent: 90,
            empiricalTrials: 0,
            rankScore: 0.5,
            scores: {},
            accounts: [],
          },
        ],
      }),
    );
    await pPreLock;
    expect(collectText(harness.getEl("catalog-table-wrap"))).not.toContain("PRELOCK-CATALOG-LEAK");

    // 3. Active session 401 -> handleAuthExpired reveals auth unlock row
    mode = "401";
    await harness.catalogUi.loadCatalog();
    expect(harness.getEl("auth-banner").style.display).toBe("block");
    expect(harness.getEl("auth-unlock-row").style.display).toBe("flex");

    // 4. Re-unlock & 'r' refresh shortcut re-trigger loadCatalog() and forward Bearer token
    const validToken = ["hr", "vm_cat_unlock_tok"].join("_");
    let authedCatalogCalls = 0;
    const authHarness = createFullCockpitVm(html, (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
      const authHdr = new Headers(init?.headers).get("authorization");
      if (authHdr !== `Bearer ${validToken}`) {
        return Promise.resolve(okJson({ error: "Unauthorized" }, 401));
      }
      if (url === "/api/pool/status") return Promise.resolve(okJson(BASE_POOL_STATUS));
      if (url.startsWith("/api/models/catalog")) {
        authedCatalogCalls += 1;
        return Promise.resolve(okJson(SAMPLE_CATALOG_MATRIX));
      }
      return Promise.resolve(DEFAULT_FALLBACK());
    });

    await new Promise((r) => setTimeout(r, 35));
    expect(authedCatalogCalls).toBe(0);

    authHarness.getEl("auth-token-input").value = validToken;
    authHarness.getEl("auth-unlock-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 40));
    expect(authedCatalogCalls).toBe(1);
    expect(collectText(authHarness.getEl("catalog-table-wrap"))).toContain("gpt-5.3-codex");

    for (const fn of authHarness.docListeners.keydown ?? []) {
      fn({ key: "r", preventDefault() {} });
    }
    await new Promise((r) => setTimeout(r, 35));
    expect(authedCatalogCalls).toBe(2);
  });
});
