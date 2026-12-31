import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  renderBatchScriptJs,
  renderBatchSectionHtml,
  renderBatchStylesCss,
} from "../src/dashboardBatch.js";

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

interface BatchUiHandle {
  planBatch: (opts?: Record<string, unknown>) => Promise<unknown>;
  runBatch: (opts?: Record<string, unknown>) => Promise<unknown>;
  cancelBatch: () => boolean;
  syncAdminState: () => void;
  clearBatchView: () => void;
}

function collectText(node: MockEl): string {
  return [node.textContent, ...node.children.map(collectText)].filter(Boolean).join(" ");
}

function collectTags(node: MockEl): string[] {
  return [node.tag.toLowerCase(), ...node.children.flatMap(collectTags)];
}

function findNodes(node: MockEl, predicate: (el: MockEl) => boolean, acc: MockEl[] = []): MockEl[] {
  if (predicate(node)) acc.push(node);
  for (const child of node.children) {
    findNodes(child, predicate, acc);
  }
  return acc;
}

function okJson(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function createBatchVm(
  mockFetch: (input: string | URL, init?: RequestInit) => Promise<unknown>,
  opts?: {
    poolAdminMode?: "open_loopback" | "admin_token" | "cli_only";
    adminToken?: string;
    authToken?: string;
    omitAbortController?: boolean;
    useFetchJsonSafe?: boolean;
  },
) {
  const sectionHtml = renderBatchSectionHtml();
  const scriptJs = renderBatchScriptJs();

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
      scrollIntoView() {},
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

  // Parse <select> options and defaults directly from section HTML
  const parsedSelects = new Map<string, { values: string[]; selectedValue: string }>();
  const selectRe = /<select\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g;
  for (const m of sectionHtml.matchAll(selectRe)) {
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

    const sel = makeEl("select", selId);
    for (const val of values) {
      const opt = makeEl("option");
      opt.value = val;
      opt.textContent = val;
      sel.append(opt);
    }
    sel.value = selectedValue;
  }

  // Parse <input> defaults (value, checked, type) from section HTML
  const inputRe = /<input\b([^>]*?)\/?>/g;
  for (const m of sectionHtml.matchAll(inputRe)) {
    const attrs = m[1] ?? "";
    const idMatch = attrs.match(/\bid="([^"]+)"/);
    if (!idMatch?.[1]) continue;
    const el = makeEl("input", idMatch[1]);
    const typeMatch = attrs.match(/\btype="([^"]+)"/);
    if (typeMatch?.[1]) el.type = typeMatch[1];
    const valMatch = attrs.match(/\bvalue="([^"]*)"/);
    if (valMatch) el.value = valMatch[1] ?? "";
    if (/\bchecked\b/.test(attrs)) el.checked = true;
    if (/\bdisabled\b/.test(attrs)) el.disabled = true;
  }

  // Parse <textarea> and <button> defaults from section HTML
  const taRe = /<textarea\b([^>]*)>/g;
  for (const m of sectionHtml.matchAll(taRe)) {
    const attrs = m[1] ?? "";
    const idMatch = attrs.match(/\bid="([^"]+)"/);
    if (!idMatch?.[1]) continue;
    makeEl("textarea", idMatch[1]);
  }
  const btnRe = /<button\b([^>]*)>/g;
  for (const m of sectionHtml.matchAll(btnRe)) {
    const attrs = m[1] ?? "";
    const idMatch = attrs.match(/\bid="([^"]+)"/);
    if (!idMatch?.[1]) continue;
    const el = makeEl("button", idMatch[1]);
    if (/\bdisabled\b/.test(attrs)) el.disabled = true;
  }

  const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);

  let hostAdminMode: "open_loopback" | "admin_token" | "cli_only" =
    opts?.poolAdminMode ?? "open_loopback";
  let hostAdminToken = opts?.adminToken ?? "";
  let hostAuthToken = opts?.authToken ?? "";
  let hostSessionSeq = 0;
  const authExpiredCalls: string[] = [];

  const hostCanMutateAdmin = () =>
    hostAdminMode === "open_loopback" ||
    (hostAdminMode === "admin_token" && Boolean(hostAdminToken));

  const hostAuthHeaders = (base?: Record<string, string>, includeAdmin?: boolean) => {
    const out: Record<string, string> = { ...(base ?? {}) };
    if (hostAuthToken) out.authorization = `Bearer ${hostAuthToken}`;
    if (includeAdmin && hostAdminToken) out["x-headrace-admin-token"] = hostAdminToken;
    return out;
  };

  const hostFetchJsonSafe = async (url: string, init?: RequestInit, includeAdmin?: boolean) => {
    try {
      const reqInit: RequestInit = {
        ...(init ?? {}),
        headers: hostAuthHeaders(
          (init?.headers as Record<string, string> | undefined) ?? {},
          includeAdmin === true,
        ),
      };
      const raw = (await mockFetch(url, reqInit)) as {
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      };
      const data = await raw.json().catch(() => null);
      if (!raw.ok) {
        const errMsg =
          data &&
          typeof data === "object" &&
          typeof (data as { error?: unknown }).error === "string"
            ? (data as { error: string }).error
            : `Request failed (HTTP ${raw.status})`;
        return { ok: false, status: raw.status, data, error: errMsg };
      }
      return { ok: true, status: raw.status, data, error: null };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const sandbox: Record<string, unknown> = {
    document: {
      getElementById: getEl,
      createElement: (tag: string) => makeEl(tag),
    },
    fetch: mockFetch,
    TextDecoder,
    Headers,
    Map,
    Set,
    setTimeout,
    clearTimeout,
    console,
    canMutateAdmin: hostCanMutateAdmin,
    authHeaders: hostAuthHeaders,
    handleAuthExpired: (msg: string) => {
      authExpiredCalls.push(msg);
      hostSessionSeq += 1;
      hostAuthToken = "";
      hostAdminToken = "";
      hostAdminMode = "cli_only";
      const ui = (ctx as unknown as { __headraceBatchUi?: BatchUiHandle }).__headraceBatchUi;
      ui?.clearBatchView();
    },
  };
  if (opts?.useFetchJsonSafe !== false) {
    sandbox.fetchJsonSafe = hostFetchJsonSafe;
  }
  if (!opts?.omitAbortController) {
    sandbox.AbortController = AbortController;
  }

  Object.defineProperty(sandbox, "poolAdminMode", {
    enumerable: true,
    configurable: true,
    get() {
      return hostAdminMode;
    },
  });
  Object.defineProperty(sandbox, "sessionSeq", {
    enumerable: true,
    configurable: true,
    get() {
      return hostSessionSeq;
    },
  });

  const ctx = vm.createContext(sandbox);
  if (opts?.omitAbortController) {
    vm.runInContext("AbortController = undefined;", ctx);
  }
  vm.runInContext(scriptJs, ctx);
  const batchUi = (ctx as unknown as { __headraceBatchUi: BatchUiHandle }).__headraceBatchUi;

  return {
    ctx,
    getEl,
    parsedSelects,
    batchUi,
    authExpiredCalls,
    setAdminState(mode: "open_loopback" | "admin_token" | "cli_only", token = "") {
      hostAdminMode = mode;
      hostAdminToken = token;
      batchUi.syncAdminState();
    },
    bumpSessionSeq() {
      hostSessionSeq += 1;
    },
  };
}

const SAMPLE_PLAN_REPORT = {
  schemaVersion: 1,
  plannedAt: "2026-12-30T14:00:00.000Z",
  totalItems: 2,
  plannedCount: 2,
  unroutableCount: 0,
  blockedGuardrailCount: 0,
  blockedHeadroomCount: 0,
  requestedConcurrency: 4,
  effectiveConcurrency: 4,
  trafficClass: "background",
  headroomBlocked: false,
  headroomThrottled: false,
  headroomReasons: [],
  guardrailBlocked: false,
  totalEstimatedUsd: 0.0125,
  totalEstimatedAvoidedPaygUsd: 0.084,
  planGroups: [
    {
      planGroup: "sub-claude-max",
      memberAccountIds: ["claude-max-1"],
      concurrencyCap: 3,
      plannedItems: 2,
    },
  ],
  planItems: [
    {
      index: 0,
      id: "item-001",
      status: "planned",
      taskClass: "backend_implementation",
      preset: "balanced",
      weight: "medium",
      trustTier: "private",
      requireZeroDataRetention: false,
      accountId: "claude-max-1",
      accountLabel: "Claude Max #1",
      poolId: "3p",
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      billingKind: "subscription",
      score: 0.914,
      estimatedUsd: 0,
      estimatedAvoidedPaygUsd: 0.042,
    },
    {
      index: 1,
      id: "item-002",
      status: "planned",
      taskClass: "backend_implementation",
      preset: "balanced",
      weight: "medium",
      trustTier: "private",
      requireZeroDataRetention: false,
      accountId: "codex-pro-1",
      accountLabel: "Codex Pro #1",
      provider: "openai",
      modelId: "gpt-5.3-codex",
      billingKind: "subscription",
      score: 0.892,
      estimatedUsd: 0.0125,
      estimatedAvoidedPaygUsd: 0.042,
    },
  ],
  advisories: [],
};

describe("v2.1.0 Pillar 1A Gateway: dashboardBatch.ts Cockpit Batch Launcher UI", () => {
  it("contains ZERO forbidden DOM/JS APIs, compiles cleanly in node:vm, enforces mobile responsive CSS, all 11 TaskClasses, and default checked dry-run", () => {
    const css = renderBatchStylesCss();
    const html = renderBatchSectionHtml();
    const js = renderBatchScriptJs();
    const combined = `${css}\n${html}\n${js}`;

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
      expect(combined, `dashboardBatch.ts must not contain '${token}'`).not.toContain(token);
    }

    // Zero keyboard shortcuts added (1..9, 0 reserved)
    expect(js).not.toContain("keydown");

    // Required root & control IDs
    for (const id of [
      "batch-launcher-section",
      "batch-status-badge",
      "batch-admin-note",
      "batch-prompts-input",
      "batch-task-class",
      "batch-preset",
      "batch-weight",
      "batch-traffic-class",
      "batch-concurrency",
      "batch-timeout-sec",
      "batch-fail-fast",
      "batch-dry-run",
      "batch-plan-btn",
      "batch-run-btn",
      "batch-cancel-btn",
      "batch-progress-wrap",
      "batch-plan-wrap",
      "batch-results-wrap",
      "batch-action-out",
    ]) {
      expect(html, `missing element id='${id}'`).toContain(`id="${id}"`);
    }

    // Textarea rows="5" and #batch-dry-run default checked
    expect(html).toMatch(/<textarea\b[^>]*id="batch-prompts-input"[^>]*rows="5"/);
    expect(html).toMatch(/<input\b[^>]*id="batch-dry-run"[^>]*\bchecked\b/);

    // All 11 canonical TaskClasses present
    for (const tc of [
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
      expect(html).toContain(`value="${tc}"`);
    }

    // Mobile responsive CSS (<= 720px) with min-width: 0; width: 100% and .batch-* prefix + .table-scroll usage
    expect(css).toContain(".batch-admin-note");
    expect(css).toContain(".batch-kpis");
    expect(css).toContain(".batch-table");
    expect(css).toMatch(
      /\.batch-progress-wrap\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\);[\s\S]*?min-width:\s*0;/,
    );
    expect(css).toMatch(
      /\.batch-plan-wrap,\s*\.batch-results-wrap\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\);[\s\S]*?min-width:\s*0;/,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?#batch-prompts-input[\s\S]*?min-width:\s*0;[\s\S]*?width:\s*100%;/,
    );
    expect(js).toContain("table-scroll");
    expect(js).toContain("bar-track");
    expect(js).toContain("bar-fill");

    // Clean VM compilation
    expect(() => new vm.Script(js)).not.toThrow();
  });

  it("supports Plan Batch under standard auth (cli_only & locked admin_token), parses lines / JSON array / JSONL up to 100 items, and rejects >100 items or prototype IDs", async () => {
    const planRequests: Array<{
      url: string;
      body: Record<string, unknown>;
      headers: Record<string, string>;
    }> = [];

    const harness = createBatchVm(
      async (input, init) => {
        const url = String(input);
        const hdrs: Record<string, string> = {};
        if (init?.headers && typeof init.headers === "object") {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            hdrs[k.toLowerCase()] = String(v);
          }
        }
        if (url === "/api/batch/plan") {
          planRequests.push({
            url,
            body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
            headers: hdrs,
          });
          return okJson(SAMPLE_PLAN_REPORT);
        }
        return okJson({ error: "unexpected" }, 404);
      },
      {
        poolAdminMode: "cli_only",
        authToken: ["hrgw", "std", "plan_tok_01"].join("_"),
        omitAbortController: true,
      },
    );

    // Initially in cli_only: admin note shown, Plan Batch enabled, Run Batch & Cancel disabled, dryRun checked
    expect(harness.getEl("batch-dry-run").checked).toBe(true);
    expect(harness.getEl("batch-plan-btn").disabled).toBe(false);
    expect(harness.getEl("batch-run-btn").disabled).toBe(true);
    expect(harness.getEl("batch-cancel-btn").disabled).toBe(true);
    expect(harness.getEl("batch-admin-note").style.display).toBe("block");
    expect(harness.getEl("batch-admin-note").textContent).toContain("cli_only");
    expect(harness.getEl("batch-admin-note").textContent).toContain("Plan Batch");

    // Switch to locked admin_token -> note updates to explain unlocking admin token
    harness.setAdminState("admin_token", "");
    expect(harness.getEl("batch-admin-note").style.display).toBe("block");
    expect(harness.getEl("batch-admin-note").textContent).toContain("X-Headrace-Admin-Token");
    expect(harness.getEl("batch-run-btn").disabled).toBe(true);
    expect(harness.getEl("batch-plan-btn").disabled).toBe(false);

    // 1. Plain lines input -> auto IDs item-001, item-002
    harness.getEl("batch-prompts-input").value =
      "Audit retry jitter logic\n\nCheck dual-pool quota accounting";
    harness.getEl("batch-task-class").value = "adversarial_code_review";
    harness.getEl("batch-preset").value = "drain_first";
    harness.getEl("batch-weight").value = "heavy";
    harness.getEl("batch-traffic-class").value = "swarm";
    harness.getEl("batch-concurrency").value = "6";
    harness.getEl("batch-timeout-sec").value = "90";
    harness.getEl("batch-fail-fast").checked = true;

    await harness.batchUi.planBatch();
    expect(planRequests).toHaveLength(1);
    expect(planRequests[0]?.headers.authorization).toContain("Bearer ");
    expect(planRequests[0]?.headers["x-headrace-admin-token"]).toBeUndefined();
    expect(planRequests[0]?.body).toEqual({
      items: [
        { id: "item-001", prompt: "Audit retry jitter logic" },
        { id: "item-002", prompt: "Check dual-pool quota accounting" },
      ],
      defaults: {
        taskClass: "adversarial_code_review",
        preset: "drain_first",
        weight: "heavy",
      },
      maxConcurrency: 6,
      trafficClass: "swarm",
      timeoutSec: 90,
      failFast: true,
    });

    // Plan view rendered KPIs, planGroups, and table without echoing raw prompt text
    const planWrap = harness.getEl("batch-plan-wrap");
    const planText = collectText(planWrap);
    expect(planText).toContain("2 / 2");
    expect(planText).toContain("claude-sonnet-4-6");
    expect(planText).toContain("Claude Max #1 [3p]");
    expect(planText).toContain("gpt-5.3-codex");
    expect(planText).toContain("sub-claude-max");
    expect(planText).not.toContain("Audit retry jitter logic");
    expect(harness.getEl("batch-status-badge").textContent).toBe("planned 2/2");

    // 2. JSON array mixing strings & objects with explicit ID collision avoidance
    planRequests.length = 0;
    harness.getEl("batch-prompts-input").value = JSON.stringify([
      { id: "item-001", prompt: "First explicit", taskClass: "quant_math_modeling" },
      "Second auto",
      { id: "custom-a", prompt: "Third explicit", weight: "light" },
    ]);
    await harness.batchUi.planBatch();
    expect(planRequests).toHaveLength(1);
    expect(planRequests[0]?.body.items).toEqual([
      { id: "item-001", prompt: "First explicit", taskClass: "quant_math_modeling" },
      { id: "item-002", prompt: "Second auto" },
      { id: "custom-a", prompt: "Third explicit", weight: "light" },
    ]);

    // 3. JSONL objects
    planRequests.length = 0;
    harness.getEl("batch-prompts-input").value = [
      JSON.stringify({ id: "j-1", prompt: "JSONL alpha" }),
      JSON.stringify({ prompt: "JSONL beta", preset: "quality_first" }),
    ].join("\n");
    await harness.batchUi.planBatch();
    expect(planRequests).toHaveLength(1);
    expect(planRequests[0]?.body.items).toEqual([
      { id: "j-1", prompt: "JSONL alpha" },
      { id: "item-001", prompt: "JSONL beta", preset: "quality_first" },
    ]);

    // 4. Boundary: exactly 100 items accepted (item-001..item-100); 101 rejected
    planRequests.length = 0;
    const hundredLines = Array.from({ length: 100 }, (_, i) => `Prompt ${i + 1}`).join("\n");
    harness.getEl("batch-prompts-input").value = hundredLines;
    await harness.batchUi.planBatch();
    expect(planRequests).toHaveLength(1);
    const sent100 = planRequests[0]?.body.items as Array<{ id: string }>;
    expect(sent100).toHaveLength(100);
    expect(sent100[0]?.id).toBe("item-001");
    expect(sent100[99]?.id).toBe("item-100");

    planRequests.length = 0;
    const hundredOneLines = Array.from({ length: 101 }, (_, i) => `Prompt ${i + 1}`).join("\n");
    harness.getEl("batch-prompts-input").value = hundredOneLines;
    expect(await harness.batchUi.planBatch()).toBeNull();
    expect(planRequests).toHaveLength(0);
    expect(harness.getEl("batch-action-out").textContent).toContain("100");

    // 5. Rejects __proto__, constructor, prototype IDs & prototype keys without calling fetch
    for (const badId of ["__proto__", "constructor", "prototype"]) {
      planRequests.length = 0;
      harness.getEl("batch-prompts-input").value = JSON.stringify([
        { id: badId, prompt: "Sneaky prompt" },
      ]);
      expect(await harness.batchUi.planBatch()).toBeNull();
      expect(planRequests).toHaveLength(0);
      expect(harness.getEl("batch-action-out").textContent).toContain("invalid id");
    }

    planRequests.length = 0;
    harness.getEl("batch-prompts-input").value = '{"__proto__":{"polluted":true},"prompt":"hi"}';
    expect(await harness.batchUi.planBatch()).toBeNull();
    expect(planRequests).toHaveLength(0);
    expect(harness.getEl("batch-action-out").textContent).toContain("prototype key");
  });

  it("enforces admin gating on Run Batch, streams chunked NDJSON with split UTF-8 & split JSON lines, and supports .text() VM fallback", async () => {
    const adminTok = ["hr", "adm", "batch_run_tok_99"].join("_");
    const runCalls: Array<{
      body: Record<string, unknown>;
      adminHeader: string | null;
    }> = [];
    let streamMode: "reader" | "text_fallback" = "reader";

    const encoder = new TextEncoder();

    const startEvt = {
      type: "start",
      schemaVersion: 1,
      batchId: "batch_stream_01",
      startedAt: "2026-12-30T14:01:00.000Z",
      totalItems: 2,
      requestedConcurrency: 4,
      effectiveConcurrency: 2,
      trafficClass: "background",
      dryRun: false,
    };
    const item2Evt = {
      type: "item",
      index: 1,
      id: "item-002",
      status: "completed",
      taskClass: "backend_implementation",
      weight: "medium",
      accountId: "codex-pro-1",
      accountLabel: "Codex Pro #1",
      provider: "openai",
      modelId: "gpt-5.3-codex",
      latencyMs: 620,
      queueWaitMs: 12,
      usage: { promptTokens: 40, completionTokens: 60, totalTokens: 100 },
      estimatedUsd: 0.005,
      estimatedAvoidedPaygUsd: 0.021,
      output: "Café rocket 🚀 verified cleanly",
    };
    const item1Evt = {
      type: "item",
      index: 0,
      id: "item-001",
      status: "completed",
      taskClass: "backend_implementation",
      weight: "medium",
      accountId: "claude-max-1",
      accountLabel: "Claude Max #1",
      poolId: "3p",
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      latencyMs: 410,
      queueWaitMs: 5,
      usage: { promptTokens: 30, completionTokens: 70, totalTokens: 100 },
      estimatedUsd: 0,
      estimatedAvoidedPaygUsd: 0.035,
      output: "First item output ok",
    };
    const summaryEvt = {
      type: "summary",
      schemaVersion: 1,
      batchId: "batch_stream_01",
      status: "completed",
      dryRun: false,
      startedAt: "2026-12-30T14:01:00.000Z",
      completedAt: "2026-12-30T14:01:01.000Z",
      durationMs: 1000,
      totalItems: 2,
      completedCount: 2,
      failedCount: 0,
      timedOutCount: 0,
      dryRunCount: 0,
      unroutableCount: 0,
      skippedGuardrailCount: 0,
      skippedHeadroomCount: 0,
      skippedFailFastCount: 0,
      cancelledCount: 0,
      requestedConcurrency: 4,
      effectiveConcurrency: 2,
      trafficClass: "background",
      totalPromptTokens: 70,
      totalCompletionTokens: 130,
      totalTokens: 200,
      totalEstimatedUsd: 0.005,
      totalEstimatedAvoidedPaygUsd: 0.056,
      advisories: ["All 2 items routed via subscription surplus."],
    };

    const ndjsonLines = [
      JSON.stringify(startEvt),
      JSON.stringify(item2Evt),
      JSON.stringify(item1Evt),
      JSON.stringify(summaryEvt),
    ].join("\n");

    const harness = createBatchVm(
      async (input, init) => {
        const url = String(input);
        const hdrs = new Headers(init?.headers);
        if (url === "/api/batch/run") {
          runCalls.push({
            body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
            adminHeader: hdrs.get("x-headrace-admin-token"),
          });

          if (streamMode === "text_fallback") {
            return {
              ok: true,
              status: 200,
              headers: new Headers({ "content-type": "application/x-ndjson" }),
              text: async () => `${ndjsonLines}\n`,
            };
          }

          // Split right inside multi-byte UTF-8 "🚀" (4 bytes) and across JSON line boundaries!
          const fullBytes = encoder.encode(`${ndjsonLines}\n`);
          const rocketBytes = encoder.encode("🚀");
          let rocketOffset = -1;
          for (let i = 0; i <= fullBytes.length - rocketBytes.length; i += 1) {
            if (
              fullBytes[i] === rocketBytes[0] &&
              fullBytes[i + 1] === rocketBytes[1] &&
              fullBytes[i + 2] === rocketBytes[2] &&
              fullBytes[i + 3] === rocketBytes[3]
            ) {
              rocketOffset = i;
              break;
            }
          }
          expect(rocketOffset).toBeGreaterThan(0);

          const chunks = [
            fullBytes.subarray(0, 35), // mid start line
            fullBytes.subarray(35, rocketOffset + 2), // mid 4-byte UTF-8 🚀 emoji!
            fullBytes.subarray(rocketOffset + 2, rocketOffset + 40),
            fullBytes.subarray(rocketOffset + 40),
          ];
          let idx = 0;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/x-ndjson" }),
            body: {
              getReader() {
                return {
                  async read() {
                    if (idx < chunks.length) {
                      const value = chunks[idx];
                      idx += 1;
                      return { done: false, value };
                    }
                    return { done: true, value: undefined };
                  },
                  async cancel() {},
                };
              },
            },
          };
        }
        return okJson({ error: "unexpected" }, 404);
      },
      { poolAdminMode: "admin_token", adminToken: "" },
    );

    // 1. Locked admin_token refuses runBatch without network call
    harness.getEl("batch-prompts-input").value = "Prompt one\nPrompt two";
    expect(harness.getEl("batch-run-btn").disabled).toBe(true);
    expect(await harness.batchUi.runBatch()).toBeNull();
    expect(runCalls).toHaveLength(0);
    expect(harness.getEl("batch-action-out").textContent).toContain("Admin authorization required");

    // 2. Unlock admin token -> Run Batch enabled, admin note hidden
    harness.setAdminState("admin_token", adminTok);
    expect(harness.getEl("batch-run-btn").disabled).toBe(false);
    expect(harness.getEl("batch-admin-note").style.display).toBe("none");

    // Uncheck dry-run for live run
    harness.getEl("batch-dry-run").checked = false;
    streamMode = "reader";
    const runRes = (await harness.batchUi.runBatch()) as {
      items: Array<{ id: string }>;
      summary: { status: string };
    };
    expect(runRes).toBeTruthy();
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]?.adminHeader).toBe(adminTok);
    expect(runCalls[0]?.body.stream).toBe(true);
    expect(runCalls[0]?.body.dryRun).toBe(false);

    // Verify split UTF-8 decoded cleanly & items sorted by index (item-001 before item-002)
    const progWrap = harness.getEl("batch-progress-wrap");
    expect(progWrap.style.display).toBe("grid");
    const fills = findNodes(progWrap, (n) => n.className.includes("bar-fill"));
    expect(fills).toHaveLength(1);
    expect(fills[0]?.style.width).toBe("100%");
    const progText = collectText(progWrap);
    expect(progText).toContain("batch_stream_01");
    expect(progText).toContain("2 / 2 items (100%)");
    expect(progText).toContain("200");

    const resText = collectText(harness.getEl("batch-results-wrap"));
    expect(resText).toContain("Café rocket 🚀 verified cleanly");
    expect(resText).toContain("First item output ok");
    expect(resText.indexOf("item-001")).toBeLessThan(resText.indexOf("item-002"));
    expect(resText).toContain("All 2 items routed via subscription surplus.");
    expect(harness.getEl("batch-status-badge").textContent).toBe("completed (2)");
    expect(harness.getEl("batch-cancel-btn").disabled).toBe(true);

    // 3. Fallback to res.text() when res.body is absent in minimal VM mocks
    streamMode = "text_fallback";
    harness.getEl("batch-dry-run").checked = true;
    const fallbackRes = (await harness.batchUi.runBatch()) as {
      items: Array<{ id: string }>;
      summary: { status: string };
    };
    expect(fallbackRes?.items).toHaveLength(2);
    expect(fallbackRes?.summary.status).toBe("completed");
    expect(runCalls[1]?.body.dryRun).toBe(true);
  });

  it("supports cancelBatch() mid-stream, aborts signal & cancels reader, and preserves partial results", async () => {
    let capturedSignal: AbortSignal | undefined;
    let readerCancelled = false;
    let releaseSecondRead: ((val: { done: boolean; value?: Uint8Array }) => void) | null = null;
    let readCount = 0;

    const encoder = new TextEncoder();
    const firstChunk = encoder.encode(
      `${JSON.stringify({
        type: "start",
        schemaVersion: 1,
        batchId: "batch_cancel_01",
        startedAt: "2026-12-30T14:02:00.000Z",
        totalItems: 2,
        requestedConcurrency: 2,
        effectiveConcurrency: 2,
        trafficClass: "background",
        dryRun: false,
      })}\n${JSON.stringify({
        type: "item",
        index: 0,
        id: "item-001",
        status: "completed",
        taskClass: "backend_implementation",
        weight: "medium",
        modelId: "claude-sonnet-4-6",
        latencyMs: 120,
        queueWaitMs: 0,
        usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
        estimatedUsd: 0,
        estimatedAvoidedPaygUsd: 0.01,
        output: "Partial item 1 finished",
      })}\n`,
    );

    const harness = createBatchVm(async (input, init) => {
      if (String(input) === "/api/batch/run") {
        capturedSignal = init?.signal ?? undefined;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/x-ndjson" }),
          body: {
            getReader() {
              return {
                async read() {
                  readCount += 1;
                  if (readCount === 1) {
                    return { done: false, value: firstChunk };
                  }
                  return new Promise((resolve) => {
                    releaseSecondRead = resolve;
                  });
                },
                async cancel() {
                  readerCancelled = true;
                },
              };
            },
          },
        };
      }
      return okJson({}, 404);
    });

    // Idle cancel returns false
    expect(harness.batchUi.cancelBatch()).toBe(false);

    harness.getEl("batch-prompts-input").value = "Task 1\nTask 2";
    const runPromise = harness.batchUi.runBatch();
    await new Promise((r) => setTimeout(r, 20));

    // Active streaming state: Cancel enabled, Plan & Run disabled, 1/2 partial result visible
    expect(harness.getEl("batch-cancel-btn").disabled).toBe(false);
    expect(harness.getEl("batch-plan-btn").disabled).toBe(true);
    expect(harness.getEl("batch-run-btn").disabled).toBe(true);
    expect(collectText(harness.getEl("batch-results-wrap"))).toContain("Partial item 1 finished");
    expect(capturedSignal?.aborted).toBe(false);

    // Click Cancel -> aborts controller, cancels reader, updates UI immediately
    expect(harness.batchUi.cancelBatch()).toBe(true);
    expect(capturedSignal?.aborted).toBe(true);
    expect(readerCancelled).toBe(true);
    expect(harness.getEl("batch-status-badge").textContent).toBe("cancelled");
    expect(harness.getEl("batch-action-out").textContent).toContain("cancelled");
    expect(harness.getEl("batch-cancel-btn").disabled).toBe(true);
    expect(harness.getEl("batch-plan-btn").disabled).toBe(false);
    expect(harness.getEl("batch-run-btn").disabled).toBe(false);

    // Late chunk delivered after cancel is ignored
    releaseSecondRead?.({
      done: false,
      value: encoder.encode(
        `${JSON.stringify({
          type: "item",
          index: 1,
          id: "item-002",
          status: "completed",
          taskClass: "backend_implementation",
          weight: "medium",
          latencyMs: 50,
          queueWaitMs: 0,
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          estimatedUsd: 0,
          estimatedAvoidedPaygUsd: 0,
          output: "STALE-LATE-CHUNK-SHOULD-NOT-RENDER",
        })}\n`,
      ),
    });
    await runPromise;

    const finalResText = collectText(harness.getEl("batch-results-wrap"));
    expect(finalResText).toContain("Partial item 1 finished");
    expect(finalResText).not.toContain("STALE-LATE-CHUNK-SHOULD-NOT-RENDER");
  });

  it("handles HTTP 401 -> handleAuthExpired and HTTP 403 -> scrubbed error + syncAdminState()", async () => {
    const leakToken = ["sk", "proj", "forbiddenSecret12345"].join("-");
    const leakGh = ["ghp", "1234567890abcdefghij"].join("_");
    let responseMode: "401_plan" | "403_run" | "401_run" = "403_run";

    const harness = createBatchVm(
      async (input) => {
        const url = String(input);
        if (url === "/api/batch/plan" && responseMode === "401_plan") {
          return okJson({ error: "Unauthorized" }, 401);
        }
        if (url === "/api/batch/run" && responseMode === "403_run") {
          return okJson(
            {
              error: `\x1b[31mDenied\x1b[0m for /Users/alice/vault/admin.token alice@example.com ${leakToken} ${leakGh}`,
            },
            403,
          );
        }
        if (url === "/api/batch/run" && responseMode === "401_run") {
          return okJson({ error: "Unauthorized" }, 401);
        }
        return okJson(SAMPLE_PLAN_REPORT);
      },
      { poolAdminMode: "open_loopback" },
    );

    // 1. 403 on runBatch -> scrubbed error, badge "admin locked", syncAdminState called, NO handleAuthExpired
    let adminUnlocked = true;
    const syncHarness = createBatchVm(
      async (input) => {
        const url = String(input);
        if (url === "/api/batch/run") {
          adminUnlocked = false;
          return okJson(
            {
              error: `\x1b[31mDenied\x1b[0m for /Users/alice/vault/admin.token alice@example.com ${leakToken} ${leakGh}`,
            },
            403,
          );
        }
        return okJson(SAMPLE_PLAN_REPORT);
      },
      { poolAdminMode: "admin_token", adminToken: ["hr", "adm", "stale_tok"].join("_") },
    );
    // Simulate host canMutateAdmin flipping false when 403 returns so syncAdminState() locks UI
    (syncHarness.ctx as Record<string, unknown>).canMutateAdmin = () => adminUnlocked;
    syncHarness.getEl("batch-prompts-input").value = "Run check";
    expect(syncHarness.getEl("batch-run-btn").disabled).toBe(false);
    expect(await syncHarness.batchUi.runBatch()).toBeNull();
    expect(syncHarness.authExpiredCalls).toHaveLength(0);
    const out403 = syncHarness.getEl("batch-action-out").textContent;
    expect(out403).toContain("Denied");
    expect(out403).not.toContain("\x1b");
    expect(out403).not.toContain("/Users/alice");
    expect(out403).not.toContain("alice@example.com");
    expect(out403).not.toContain(leakToken);
    expect(out403).not.toContain(leakGh);
    expect(syncHarness.getEl("batch-status-badge").textContent).toBe("admin locked");
    expect(syncHarness.getEl("batch-run-btn").disabled).toBe(true);
    expect(syncHarness.getEl("batch-admin-note").style.display).toBe("block");

    // 2. 401 on planBatch -> handleAuthExpired invoked & view cleared (also works via standalone fetch without fetchJsonSafe)
    const standaloneHarness = createBatchVm(
      async (input) => {
        if (String(input) === "/api/batch/plan") {
          return okJson(SAMPLE_PLAN_REPORT);
        }
        return okJson({}, 404);
      },
      { useFetchJsonSafe: false, poolAdminMode: "cli_only" },
    );
    standaloneHarness.getEl("batch-prompts-input").value = "Standalone button click prompt";
    standaloneHarness.getEl("batch-plan-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    expect(standaloneHarness.getEl("batch-status-badge").textContent).toBe("planned 2/2");

    responseMode = "401_plan";
    harness.getEl("batch-prompts-input").value = "Plan 401 test";
    expect(await harness.batchUi.planBatch()).toBeNull();
    expect(harness.authExpiredCalls).toHaveLength(1);
    expect(harness.getEl("batch-prompts-input").value).toBe("");
    expect(harness.getEl("batch-status-badge").textContent).toBe("locked");

    // 3. 401 on runBatch -> handleAuthExpired invoked
    harness.setAdminState("open_loopback");
    responseMode = "401_run";
    harness.getEl("batch-prompts-input").value = "Run 401 test";
    expect(await harness.batchUi.runBatch()).toBeNull();
    expect(harness.authExpiredCalls).toHaveLength(2);
    expect(harness.getEl("batch-status-badge").textContent).toBe("locked");
  });

  it("defeats clearBatchView() and out-of-order stale-response races, wipes inputs/DOM, and scrubs paths, secrets, PEM blocks, C1 ANSI, and XSS", async () => {
    const heldPlans: Array<{ signal?: AbortSignal; resolve: (v: unknown) => void }> = [];
    const heldRuns: Array<{ signal?: AbortSignal; resolve: (v: unknown) => void }> = [];
    let holdMode = true;

    const syntheticSkAnt = ["sk", "ant", "api03", "syntheticsecret999"].join("-");
    const syntheticGlpat = ["glpat", "syntheticSecret0123456"].join("-");
    const syntheticAws = ["AKIA", "IOSFODNN7SYNTHETIC"].join("");
    const syntheticPem = [
      `${"-----"}BEGIN RSA PRIVATE KEY${"-----"}`,
      "MIIEowIBAAKCAQEA0synthetic0base640body",
      `${"-----"}END RSA PRIVATE KEY${"-----"}`,
    ].join("\n");
    const xssCanary = "<img src=x onerror=alert(1)>";

    const harness = createBatchVm(async (input, init) => {
      const url = String(input);
      if (url === "/api/batch/plan") {
        if (holdMode) {
          return new Promise((resolve) => {
            heldPlans.push({ signal: init?.signal ?? undefined, resolve });
          });
        }
        return okJson({
          ...SAMPLE_PLAN_REPORT,
          advisories: [
            `\x9b31mALERT\x9b0m \x9d0;hidden-osc\x07 /Users/alice/repo/key.pem file:///Users/alice/tok C:\\Users\\bob\\creds.txt ${syntheticSkAnt} ${syntheticGlpat} ${syntheticAws}`,
          ],
          planItems: [
            {
              ...SAMPLE_PLAN_REPORT.planItems[0],
              id: `item-xss-${xssCanary}`,
              reason: `Warn ${syntheticPem} ${xssCanary}`,
            },
            {
              ...SAMPLE_PLAN_REPORT.planItems[1],
              id: "__proto__",
            },
          ],
        });
      }
      if (url === "/api/batch/run") {
        return new Promise((resolve) => {
          heldRuns.push({ signal: init?.signal ?? undefined, resolve });
        });
      }
      return okJson({}, 404);
    });

    // 1. Out-of-order planBatch race: slow plan aborted when newer plan starts
    harness.getEl("batch-prompts-input").value = "Prompt with /Users/alice/secret-prompt.txt";
    harness.getEl("batch-dry-run").checked = false;
    harness.getEl("batch-fail-fast").checked = true;

    const pSlowPlan = harness.batchUi.planBatch();
    expect(heldPlans).toHaveLength(1);
    expect(heldPlans[0]?.signal?.aborted).toBe(false);

    holdMode = false;
    await harness.batchUi.planBatch();
    expect(heldPlans[0]?.signal?.aborted).toBe(true);

    // Late resolution of first plan is ignored
    heldPlans[0]?.resolve(
      okJson({
        ...SAMPLE_PLAN_REPORT,
        advisories: ["STALE-PLAN-SHOULD-BE-IGNORED"],
      }),
    );
    await pSlowPlan;

    // Verify scrubbing & XSS safety on rendered plan
    const planWrap = harness.getEl("batch-plan-wrap");
    const planText = collectText(planWrap);
    expect(planText).not.toContain("STALE-PLAN-SHOULD-BE-IGNORED");
    expect(planText).not.toContain("secret-prompt.txt");
    expect(planText).not.toContain("__proto__");
    expect(planText).not.toContain("\x9b");
    expect(planText).not.toContain("hidden-osc");
    expect(planText).not.toContain("/Users/alice");
    expect(planText).not.toContain("C:\\Users\\bob");
    expect(planText).not.toContain(syntheticSkAnt);
    expect(planText).not.toContain(syntheticGlpat);
    expect(planText).not.toContain(syntheticAws);
    expect(planText).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(planText).toContain("<redacted-path>");
    expect(planText).toContain("[REDACTED]");
    expect(planText).toContain(xssCanary);
    expect(collectTags(planWrap)).not.toContain("img");

    // 2. clearBatchView() aborts active runBatch, wipes inputs/DOM, resets defaults, rejects stale resolution
    const pPreClearRun = harness.batchUi.runBatch();
    expect(heldRuns).toHaveLength(1);
    expect(heldRuns[0]?.signal?.aborted).toBe(false);

    harness.batchUi.clearBatchView();
    expect(heldRuns[0]?.signal?.aborted).toBe(true);
    expect(harness.getEl("batch-prompts-input").value).toBe("");
    expect(harness.getEl("batch-dry-run").checked).toBe(true);
    expect(harness.getEl("batch-fail-fast").checked).toBe(false);
    expect(harness.getEl("batch-concurrency").value).toBe("4");
    expect(harness.getEl("batch-timeout-sec").value).toBe("120");
    expect(harness.getEl("batch-plan-wrap").children).toHaveLength(0);
    expect(harness.getEl("batch-results-wrap").children).toHaveLength(0);
    expect(harness.getEl("batch-progress-wrap").children).toHaveLength(0);
    expect(harness.getEl("batch-progress-wrap").style.display).toBe("none");
    expect(harness.getEl("batch-status-badge").textContent).toBe("locked");

    // Stale pre-clear run resolves later -> MUST NOT repopulate DOM
    heldRuns[0]?.resolve({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/x-ndjson" }),
      text: async () =>
        `${JSON.stringify({
          type: "summary",
          schemaVersion: 1,
          batchId: "STALE_POST_CLEAR",
          status: "completed",
          dryRun: false,
          startedAt: "2026-12-30T14:00:00.000Z",
          completedAt: "2026-12-30T14:00:01.000Z",
          durationMs: 1000,
          totalItems: 1,
          completedCount: 1,
          failedCount: 0,
          timedOutCount: 0,
          dryRunCount: 0,
          unroutableCount: 0,
          skippedGuardrailCount: 0,
          skippedHeadroomCount: 0,
          skippedFailFastCount: 0,
          cancelledCount: 0,
          requestedConcurrency: 4,
          effectiveConcurrency: 4,
          trafficClass: "background",
          totalPromptTokens: 1,
          totalCompletionTokens: 1,
          totalTokens: 2,
          totalEstimatedUsd: 0,
          totalEstimatedAvoidedPaygUsd: 0,
          advisories: [],
        })}\n`,
    });
    expect(await pPreClearRun).toBeNull();
    expect(harness.getEl("batch-progress-wrap").children).toHaveLength(0);
    expect(harness.getEl("batch-results-wrap").children).toHaveLength(0);
    expect(harness.getEl("batch-status-badge").textContent).toBe("locked");

    // 3. Host sessionSeq bump alone also rejects in-flight response
    holdMode = true;
    heldPlans.length = 0;
    harness.getEl("batch-prompts-input").value = "Session race check";
    const pSessionRace = harness.batchUi.planBatch();
    harness.bumpSessionSeq();
    heldPlans[0]?.resolve(okJson(SAMPLE_PLAN_REPORT));
    expect(await pSessionRace).toBeNull();
    expect(harness.getEl("batch-plan-wrap").children).toHaveLength(0);
  });

  it("enforces MAX_NDJSON_LINE_CHARS (128000) and MAX_STREAM_LINES (256) safely without crashing", async () => {
    const oversizeLine = `${JSON.stringify({ type: "item", id: "huge", output: "x".repeat(130_000) })}\n`;
    const validSummary = `${JSON.stringify({
      type: "summary",
      schemaVersion: 1,
      batchId: "batch_bounded_01",
      status: "completed",
      dryRun: true,
      startedAt: "2026-12-30T14:05:00.000Z",
      completedAt: "2026-12-30T14:05:00.100Z",
      durationMs: 100,
      totalItems: 1,
      completedCount: 0,
      failedCount: 0,
      timedOutCount: 0,
      dryRunCount: 1,
      unroutableCount: 0,
      skippedGuardrailCount: 0,
      skippedHeadroomCount: 0,
      skippedFailFastCount: 0,
      cancelledCount: 0,
      requestedConcurrency: 4,
      effectiveConcurrency: 4,
      trafficClass: "background",
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      totalEstimatedUsd: 0,
      totalEstimatedAvoidedPaygUsd: 0,
      advisories: [],
    })}\n`;

    let mode: "oversize_chunked" | "many_lines" | "scrub_items" = "oversize_chunked";
    const encoder = new TextEncoder();
    const leakBearer = ["Bearer ", "eyJ", "syntheticJwtPayload123"].join("");
    const leakPath = "/Users/alice/private/prod.env";

    const harness = createBatchVm(async (input) => {
      if (String(input) === "/api/batch/run") {
        if (mode === "oversize_chunked") {
          const oversizeBytes = encoder.encode(oversizeLine + validSummary);
          const chunks = [
            oversizeBytes.subarray(0, 70_000),
            oversizeBytes.subarray(70_000, 140_000),
            oversizeBytes.subarray(140_000),
          ];
          let idx = 0;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/x-ndjson" }),
            body: {
              getReader() {
                return {
                  async read() {
                    if (idx < chunks.length) {
                      const value = chunks[idx];
                      idx += 1;
                      return { done: false, value };
                    }
                    return { done: true, value: undefined };
                  },
                  async cancel() {},
                };
              },
            },
          };
        }
        if (mode === "scrub_items") {
          const lines = [
            JSON.stringify({
              type: "item",
              index: 0,
              id: "item-001",
              status: "completed",
              taskClass: "backend_implementation",
              weight: "medium",
              latencyMs: 50,
              queueWaitMs: 0,
              usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
              estimatedUsd: 0,
              estimatedAvoidedPaygUsd: 0,
              output: `Safe output ${leakPath} ${leakBearer} <img src=x onerror=alert(1)>`,
            }),
            JSON.stringify({
              type: "item",
              index: 1,
              id: "item-002",
              status: "failed",
              taskClass: "backend_implementation",
              weight: "medium",
              latencyMs: 40,
              queueWaitMs: 0,
              usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
              estimatedUsd: 0,
              estimatedAvoidedPaygUsd: 0,
              error: `Error reading ${leakPath} with ${leakBearer}`,
            }),
          ].join("\n");
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/x-ndjson" }),
            text: async () => `${lines}\n`,
          };
        }
        const manyLines = Array.from({ length: 270 }, (_, i) =>
          JSON.stringify({
            type: "item",
            index: i,
            id: `item-${String(i + 1).padStart(3, "0")}`,
            status: "dry_run",
            taskClass: "backend_implementation",
            weight: "medium",
            latencyMs: 0,
            queueWaitMs: 0,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            estimatedUsd: 0,
            estimatedAvoidedPaygUsd: 0,
          }),
        ).join("\n");
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/x-ndjson" }),
          text: async () => `${manyLines}\n`,
        };
      }
      return okJson({}, 404);
    });

    // Oversize line split across 3 getReader() chunks dropped cleanly, subsequent valid summary still parsed
    harness.getEl("batch-prompts-input").value = "One prompt";
    const res1 = (await harness.batchUi.runBatch()) as { summary: { batchId: string } };
    expect(res1?.summary?.batchId).toBe("batch_bounded_01");
    expect(harness.getEl("batch-action-out").textContent).toContain("oversize");

    // >256 NDJSON lines truncated cleanly at MAX_STREAM_LINES = 256
    mode = "many_lines";
    const res2 = (await harness.batchUi.runBatch()) as { items: unknown[] };
    expect(res2?.items).toHaveLength(256);
    expect(harness.getEl("batch-action-out").textContent).toContain("256");

    // Streaming item output & error scrub paths, bearer tokens, and escape XSS via textContent
    mode = "scrub_items";
    await harness.batchUi.runBatch();
    const resWrap = harness.getEl("batch-results-wrap");
    const resText = collectText(resWrap);
    expect(resText).not.toContain("/Users/alice");
    expect(resText).not.toContain("syntheticJwtPayload123");
    expect(resText).toContain("<redacted-path>");
    expect(resText).toContain("Bearer [REDACTED]");
    expect(collectTags(resWrap)).not.toContain("img");
  });

  it("fails closed on document-level defaults/batch options and nested prototype keys in pasted JSON with ZERO fetch calls", async () => {
    const fetchCalls: Array<{ url: string; body: string }> = [];
    const harness = createBatchVm(async (input, init) => {
      fetchCalls.push({ url: String(input), body: String(init?.body ?? "") });
      return okJson(SAMPLE_PLAN_REPORT);
    });

    // 1. Wrapper object with ONLY "items" succeeds
    harness.getEl("batch-prompts-input").value = JSON.stringify({
      items: [{ prompt: "Safe items-only wrapper" }],
    });
    expect(await harness.batchUi.planBatch()).toBeTruthy();
    expect(fetchCalls).toHaveLength(1);

    // 2. Wrapper object with regulated/ZDR/profile defaults MUST fail closed on BOTH planBatch & runBatch
    fetchCalls.length = 0;
    const regulatedDoc = JSON.stringify({
      defaults: {
        trustTier: "regulated",
        requireZeroDataRetention: true,
        profile: "strict-zdr",
      },
      items: [{ prompt: "Analyze regulated data" }],
    });
    harness.getEl("batch-prompts-input").value = regulatedDoc;

    expect(await harness.batchUi.planBatch()).toBeNull();
    expect(fetchCalls).toHaveLength(0);
    const planErr = harness.getEl("batch-action-out").textContent;
    expect(planErr).toContain("defaults");
    expect(planErr).toContain("trustTier");
    expect(planErr).toContain("requireZeroDataRetention");
    expect(planErr).toContain("profile");
    expect(planErr).toContain("headrace batch --input");
    expect(harness.getEl("batch-status-badge").textContent).toBe("invalid input");

    expect(await harness.batchUi.runBatch()).toBeNull();
    expect(fetchCalls).toHaveLength(0);

    // 3. Every other document-level batch option or unknown top-level key fails closed with ZERO fetch
    const disallowedDocPayloads = [
      JSON.stringify({ maxConcurrency: 2, items: [{ prompt: "hi" }] }),
      JSON.stringify({ trafficClass: "swarm", items: [{ prompt: "hi" }] }),
      JSON.stringify({ timeoutSec: 30, items: [{ prompt: "hi" }] }),
      JSON.stringify({ failFast: true, items: [{ prompt: "hi" }] }),
      JSON.stringify({ dryRun: false, items: [{ prompt: "hi" }] }),
      JSON.stringify({ stream: false, items: [{ prompt: "hi" }] }),
      JSON.stringify({ extraField: "nope", items: [{ prompt: "hi" }] }),
      JSON.stringify({ defaults: { trustTier: "regulated" }, prompt: "hi" }),
    ];
    for (const badDoc of disallowedDocPayloads) {
      fetchCalls.length = 0;
      harness.getEl("batch-prompts-input").value = badDoc;
      expect(await harness.batchUi.planBatch()).toBeNull();
      expect(fetchCalls).toHaveLength(0);
      expect(harness.getEl("batch-action-out").textContent).toContain("headrace batch --input");
    }

    // 4. Nested prototype keys in defaults, JSON arrays, and JSONL lines fail closed with ZERO fetch
    const protoPayloads = [
      '{"defaults":{"__proto__":{"polluted":true}},"items":[{"prompt":"hi"}]}',
      '[{"prompt":"hi","nested":{"constructor":{"polluted":true}}}]',
      '{"prompt":"line 1"}\n{"prompt":"line 2","nested":{"prototype":{"polluted":true}}}',
    ];
    for (const payload of protoPayloads) {
      fetchCalls.length = 0;
      harness.getEl("batch-prompts-input").value = payload;
      expect(await harness.batchUi.planBatch()).toBeNull();
      expect(await harness.batchUi.runBatch()).toBeNull();
      expect(fetchCalls).toHaveLength(0);
      expect(harness.getEl("batch-action-out").textContent).toContain("prototype key");
    }
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("scrubs pathological email-like inputs in strictly linear O(N) time (< 100ms)", async () => {
    const js = renderBatchScriptJs();
    expect(js).toContain(
      "/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)+[A-Za-z]{2,}/g",
    );

    const longAlpha = "a".repeat(32_000);
    const longDottedDomain = `a@${"a.".repeat(16_000)}1`;
    let currentError = "";

    const harness = createBatchVm(async (input) => {
      if (String(input) === "/api/batch/plan") {
        return okJson({ error: currentError }, 400);
      }
      return okJson({}, 404);
    });
    harness.getEl("batch-prompts-input").value = "ReDoS timing check";

    currentError = longAlpha;
    const t0 = performance.now();
    await harness.batchUi.planBatch();
    const dtAlpha = performance.now() - t0;
    expect(dtAlpha).toBeLessThan(100);

    currentError = longDottedDomain;
    const t1 = performance.now();
    await harness.batchUi.planBatch();
    const dtDotted = performance.now() - t1;
    expect(dtDotted).toBeLessThan(100);

    // Normal email redaction still works cleanly
    currentError = "Notify ops.team+alerts@sub.example.com immediately";
    await harness.batchUi.planBatch();
    expect(harness.getEl("batch-action-out").textContent).toBe(
      "Notify [redacted-email] immediately",
    );
  });

  it("handles premature NDJSON EOF, mid-stream errors, syncAdminState locked->idle reset, plan-without-AbortController cancellation, and non-streaming prototype-key rejection", async () => {
    const encoder = new TextEncoder();
    const startLine = JSON.stringify({
      type: "start",
      schemaVersion: 1,
      batchId: "batch_p3_01",
      startedAt: "2026-12-30T14:10:00.000Z",
      totalItems: 2,
      requestedConcurrency: 2,
      effectiveConcurrency: 2,
      trafficClass: "background",
      dryRun: false,
    });
    const item1Line = JSON.stringify({
      type: "item",
      index: 0,
      id: "item-001",
      status: "completed",
      taskClass: "backend_implementation",
      weight: "medium",
      modelId: "claude-sonnet-4-6",
      latencyMs: 110,
      queueWaitMs: 0,
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
      estimatedUsd: 0,
      estimatedAvoidedPaygUsd: 0.01,
      output: "First item completed before EOF",
    });

    let runMode: "premature_eof" | "mid_stream_throw" | "non_stream_poison" = "premature_eof";
    const harness = createBatchVm(async (input) => {
      if (String(input) === "/api/batch/run") {
        if (runMode === "premature_eof") {
          let readIdx = 0;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/x-ndjson" }),
            body: {
              getReader() {
                return {
                  async read() {
                    readIdx += 1;
                    if (readIdx === 1) {
                      return { done: false, value: encoder.encode(`${startLine}\n${item1Line}\n`) };
                    }
                    return { done: true, value: undefined };
                  },
                  async cancel() {},
                };
              },
            },
          };
        }
        if (runMode === "mid_stream_throw") {
          let readIdx = 0;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/x-ndjson" }),
            body: {
              getReader() {
                return {
                  async read() {
                    readIdx += 1;
                    if (readIdx === 1) {
                      return { done: false, value: encoder.encode(`${startLine}\n${item1Line}\n`) };
                    }
                    throw new Error("socket reset mid-stream");
                  },
                  async cancel() {},
                };
              },
            },
          };
        }
        // Non-streaming JSON payload with prototype-polluting keys on one item & on summary
        const rawPoisonJson =
          '{"results":[' +
          '{"__proto__":{"pollutedItem":true},"index":0,"id":"poison-item","status":"completed","output":"MUST-NOT-RENDER"},' +
          '{"index":1,"id":"clean-item","status":"completed","output":"Clean item rendered"}' +
          '],"summary":{"__proto__":{"pollutedSummary":true},"status":"completed","totalItems":2}}';
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          text: async () => rawPoisonJson,
        };
      }
      return okJson(SAMPLE_PLAN_REPORT);
    });

    // 1. Premature NDJSON EOF without summary -> warning badge "incomplete (1)", NO "STREAMING"/"streaming..." stuck
    harness.getEl("batch-prompts-input").value = "Task 1\nTask 2";
    runMode = "premature_eof";
    await harness.batchUi.runBatch();
    expect(harness.getEl("batch-status-badge").textContent).toBe("incomplete (1)");
    expect(harness.getEl("batch-status-badge").className).toBe("badge critical");
    const eofProgText = collectText(harness.getEl("batch-progress-wrap"));
    expect(eofProgText).not.toContain("STREAMING");
    expect(eofProgText).not.toContain("streaming...");
    expect(eofProgText).toContain("INCOMPLETE");
    expect(harness.getEl("batch-plan-btn").disabled).toBe(false);
    expect(harness.getEl("batch-run-btn").disabled).toBe(false);
    expect(harness.getEl("batch-cancel-btn").disabled).toBe(true);

    // 2. Mid-stream throw -> isRunning=false & progress wrap re-rendered without "STREAMING"/"streaming..."
    runMode = "mid_stream_throw";
    await harness.batchUi.runBatch();
    expect(harness.getEl("batch-status-badge").textContent).toBe("run error");
    expect(harness.getEl("batch-status-badge").className).toBe("badge throttled");
    const errProgText = collectText(harness.getEl("batch-progress-wrap"));
    expect(errProgText).not.toContain("STREAMING");
    expect(errProgText).not.toContain("streaming...");
    expect(errProgText).toContain("ERROR");
    expect(harness.getEl("batch-run-btn").disabled).toBe(false);
    expect(harness.getEl("batch-cancel-btn").disabled).toBe(true);

    // 3. Non-streaming response checks Object.getOwnPropertyNames BEFORE Object.assign
    runMode = "non_stream_poison";
    await harness.batchUi.runBatch();
    const resText = collectText(harness.getEl("batch-results-wrap"));
    expect(resText).toContain("clean-item");
    expect(resText).toContain("Clean item rendered");
    expect(resText).not.toContain("poison-item");
    expect(resText).not.toContain("MUST-NOT-RENDER");
    // Poisoned summary was rejected before Object.assign, so run finishes as incomplete (1)
    expect(harness.getEl("batch-status-badge").textContent).toBe("incomplete (1)");
    expect((Object.prototype as Record<string, unknown>).pollutedItem).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).pollutedSummary).toBeUndefined();

    // 4. syncAdminState() resets badge from "locked" -> "idle" (muted-badge) when idle
    harness.batchUi.clearBatchView();
    expect(harness.getEl("batch-status-badge").textContent).toBe("locked");
    harness.batchUi.syncAdminState();
    expect(harness.getEl("batch-status-badge").textContent).toBe("idle");
    expect(harness.getEl("batch-status-badge").className).toBe("badge muted-badge");

    // 5. runBatch() cancels in-flight planBatch() even when AbortController is omitted (isPlanning || activePlanAbort)
    let resolvePendingPlan: ((v: unknown) => void) | null = null;
    const noAbortHarness = createBatchVm(
      async (input) => {
        if (String(input) === "/api/batch/plan") {
          return new Promise((resolve) => {
            resolvePendingPlan = resolve;
          });
        }
        if (String(input) === "/api/batch/run") {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/x-ndjson" }),
            text: async () =>
              `${JSON.stringify({
                type: "summary",
                schemaVersion: 1,
                batchId: "batch_no_abort_01",
                status: "completed",
                dryRun: true,
                startedAt: "2026-12-30T14:15:00.000Z",
                completedAt: "2026-12-30T14:15:00.100Z",
                durationMs: 100,
                totalItems: 1,
                completedCount: 0,
                failedCount: 0,
                timedOutCount: 0,
                dryRunCount: 1,
                unroutableCount: 0,
                skippedGuardrailCount: 0,
                skippedHeadroomCount: 0,
                skippedFailFastCount: 0,
                cancelledCount: 0,
                requestedConcurrency: 4,
                effectiveConcurrency: 4,
                trafficClass: "background",
                totalPromptTokens: 0,
                totalCompletionTokens: 0,
                totalTokens: 0,
                totalEstimatedUsd: 0,
                totalEstimatedAvoidedPaygUsd: 0,
                advisories: [],
              })}\n`,
          };
        }
        return okJson({}, 404);
      },
      { omitAbortController: true },
    );

    noAbortHarness.getEl("batch-prompts-input").value = "Single prompt";
    const pendingPlan = noAbortHarness.batchUi.planBatch();
    await new Promise((r) => setTimeout(r, 10));
    expect(noAbortHarness.getEl("batch-plan-btn").disabled).toBe(true);

    // Invoke runBatch while isPlanning=true and activePlanAbort=null
    await noAbortHarness.batchUi.runBatch();
    expect(noAbortHarness.getEl("batch-status-badge").textContent).toBe("completed (1)");
    expect(noAbortHarness.getEl("batch-plan-btn").disabled).toBe(false);

    // Late resolution of invalidated plan MUST be ignored
    resolvePendingPlan?.(
      okJson({
        ...SAMPLE_PLAN_REPORT,
        advisories: ["STALE-PLAN-AFTER-RUN-WITHOUT-ABORT"],
      }),
    );
    expect(await pendingPlan).toBeNull();
    expect(collectText(noAbortHarness.getEl("batch-plan-wrap"))).not.toContain(
      "STALE-PLAN-AFTER-RUN-WITHOUT-ABORT",
    );
  });
});
