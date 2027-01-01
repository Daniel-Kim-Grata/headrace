import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  renderProfilesScriptJs,
  renderProfilesStylesCss,
  renderQaRouteProfileSelectHtml,
  renderRouteProfilePickerHtml,
} from "../src/dashboardProfiles.js";
import { HEADRACE_MCP_TOOLS, renderDashboardHtml } from "../src/index.js";

interface MockEl {
  id: string;
  tag: string;
  tagName: string;
  className: string;
  value: string;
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
}

interface ProfilesUiHandle {
  loadProfiles: () => Promise<unknown>;
  clearProfilesView: () => void;
  getActiveRouteProfileId: () => string;
  getActiveQaRouteProfileId: () => string;
}

function createProfilesVm(options: {
  fetchJsonSafe: (url: string, init?: RequestInit, includeAdmin?: boolean) => Promise<unknown>;
  onRunRoute?: () => void;
  onAuthExpired?: (msg: string) => void;
}) {
  const elements = new Map<string, MockEl>();
  const makeEl = (tag = "div", id = ""): MockEl => {
    const node: MockEl = {
      id,
      tag,
      tagName: tag.toUpperCase(),
      className: "",
      value: "",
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
    };
    if (id) elements.set(id, node);
    return node;
  };
  const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);

  // Pre-seed relevant DOM controls
  makeEl("select", "route-profile-select");
  makeEl("button", "route-profile-apply-btn");
  makeEl("button", "route-profile-clear-btn");
  makeEl("span", "route-profile-badge");
  const routePreset = makeEl("select", "route-preset");
  routePreset.value = "balanced";
  const routeClass = makeEl("select", "route-class");
  routeClass.value = "backend_implementation";
  const routeWeight = makeEl("select", "route-weight");
  routeWeight.value = "medium";

  makeEl("select", "qa-route-profile-select");
  const qaPreset = makeEl("select", "qa-route-preset");
  qaPreset.value = "balanced";
  const qaClass = makeEl("select", "qa-route-class");
  qaClass.value = "backend_implementation";
  const qaWeight = makeEl("select", "qa-route-weight");
  qaWeight.value = "medium";

  const collectText = (node: MockEl): string =>
    [node.textContent, ...node.children.map(collectText)].filter(Boolean).join(" ");
  const collectTags = (node: MockEl): string[] => [
    node.tag.toLowerCase(),
    ...node.children.flatMap(collectTags),
  ];

  const sandbox: Record<string, unknown> = {
    sessionSeq: 0,
    fetchJsonSafe: options.fetchJsonSafe,
    runRoute: () => options.onRunRoute?.(),
    handleAuthExpired: (msg: string) => options.onAuthExpired?.(msg),
    document: {
      getElementById: getEl,
      createElement: (tag: string) => makeEl(tag),
    },
    AbortController,
    console,
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(renderProfilesScriptJs(), ctx);
  const ui = (ctx as unknown as { __headraceProfilesUi: ProfilesUiHandle }).__headraceProfilesUi;

  return {
    ctx: ctx as unknown as { sessionSeq: number },
    ui,
    getEl,
    collectText,
    collectTags,
  };
}

const SAMPLE_PROFILES = [
  {
    schemaVersion: 1,
    id: "default-balanced",
    source: "builtin",
    description: "Balanced default routing",
    preset: "balanced",
  },
  {
    schemaVersion: 1,
    id: "regulated-zdr",
    source: "builtin",
    description: "Zero-data-retention regulated routing",
    preset: "quality_first",
    taskClass: "adversarial_code_review",
    weight: "heavy",
    trustTier: "regulated",
    requireZeroDataRetention: true,
  },
  {
    schemaVersion: 1,
    id: "surplus-drain",
    source: "builtin",
    description: "Drain expiring surplus quota first",
    preset: "drain_first",
    taskClass: "backend_implementation",
    weight: "medium",
  },
];

describe("v1.8.0 Pillar 3 Gateway: dashboardProfiles.ts pure-DOM & race defenses", () => {
  it("contains ZERO forbidden DOM/JS APIs, exposes expected elements & responsive CSS, and compiles cleanly in node:vm", () => {
    const css = renderProfilesStylesCss();
    const pickerHtml = renderRouteProfilePickerHtml();
    const qaHtml = renderQaRouteProfileSelectHtml();
    const scriptJs = renderProfilesScriptJs();
    const combined = `${css}\n${pickerHtml}\n${qaHtml}\n${scriptJs}`;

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
      "classList",
    ];
    for (const token of forbidden) {
      expect(combined, `must not contain forbidden API '${token}'`).not.toContain(token);
    }

    expect(pickerHtml).toContain('id="route-profiles-bar"');
    expect(pickerHtml).toContain('id="route-profile-select"');
    expect(pickerHtml).toContain('id="route-profile-apply-btn"');
    expect(pickerHtml).toContain('id="route-profile-clear-btn"');
    expect(pickerHtml).toContain('id="route-profile-badge"');
    expect(qaHtml).toContain('id="qa-route-profile-select"');
    expect(css).toContain("#route-profiles-bar");
    expect(css).toContain("@media (max-width: 720px)");
    expect(css).toContain("overflow-wrap: anywhere");

    expect(() => new vm.Script(scriptJs)).not.toThrow();
  });

  it("loads profiles, applies & clears Routing Simulator + QA selects, triggers runRoute, and escapes HTML injection strictly via textContent", async () => {
    let runRouteCalls = 0;
    const xssCanary = "<img src=x onerror=alert(1)>";
    const profilesWithCanary = [
      ...SAMPLE_PROFILES,
      {
        schemaVersion: 1,
        id: `canary-${xssCanary}`,
        source: "user",
        description: `Injected ${xssCanary}`,
        preset: "conserve_cost",
      },
    ];

    const harness = createProfilesVm({
      fetchJsonSafe: async () => ({
        ok: true,
        status: 200,
        data: { profiles: profilesWithCanary },
        error: null,
      }),
      onRunRoute: () => {
        runRouteCalls += 1;
      },
    });

    await harness.ui.loadProfiles();

    const sel = harness.getEl("route-profile-select");
    const qaSel = harness.getEl("qa-route-profile-select");
    // Placeholder + 4 profiles = 5 options
    expect(sel.children).toHaveLength(5);
    expect(qaSel.children).toHaveLength(5);

    // HTML injection canary rendered purely via textContent — ZERO <img> elements created!
    expect(harness.collectText(sel)).toContain(xssCanary);
    expect(harness.collectTags(sel)).not.toContain("img");
    expect(harness.collectTags(qaSel)).not.toContain("img");

    // Apply 'regulated-zdr' -> syncs preset/class/weight, sets badge via textContent, invokes runRoute()
    sel.value = "regulated-zdr";
    harness.getEl("route-profile-apply-btn").listeners.click?.[0]?.({});

    expect(harness.getEl("route-preset").value).toBe("quality_first");
    expect(harness.getEl("route-class").value).toBe("adversarial_code_review");
    expect(harness.getEl("route-weight").value).toBe("heavy");
    expect(harness.ui.getActiveRouteProfileId()).toBe("regulated-zdr");
    expect(harness.getEl("route-profile-badge").textContent).toContain("regulated-zdr");
    expect(harness.getEl("route-profile-badge").textContent).toContain("ZDR");
    expect(runRouteCalls).toBe(1);

    // Clear button resets activeRouteProfileId, select, and badge, and re-runs runRoute()
    harness.getEl("route-profile-clear-btn").listeners.click?.[0]?.({});
    expect(harness.ui.getActiveRouteProfileId()).toBe("");
    expect(sel.value).toBe("");
    expect(harness.getEl("route-profile-badge").textContent).toBe("");
    expect(harness.getEl("route-profile-badge").style.display).toBe("none");
    expect(runRouteCalls).toBe(2);

    // Quick Action profile select change syncs QA route controls and updates getActiveQaRouteProfileId()
    qaSel.value = "regulated-zdr";
    qaSel.listeners.change?.[0]?.({});
    expect(harness.ui.getActiveQaRouteProfileId()).toBe("regulated-zdr");
    expect(harness.getEl("qa-route-preset").value).toBe("quality_first");
    expect(harness.getEl("qa-route-class").value).toBe("adversarial_code_review");
    expect(harness.getEl("qa-route-weight").value).toBe("heavy");
  });

  it("defeats out-of-order loadProfiles races via AbortController + profilesLoadSeq", async () => {
    const held: Array<{ signal?: AbortSignal; resolve: (val: unknown) => void }> = [];
    let holdNext = true;

    const harness = createProfilesVm({
      fetchJsonSafe: (_url, init) => {
        if (holdNext) {
          return new Promise((resolve) => {
            held.push({ signal: init?.signal ?? undefined, resolve });
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          data: {
            profiles: [
              { schemaVersion: 1, id: "fresh-winner", source: "user", preset: "drain_first" },
            ],
          },
          error: null,
        });
      },
    });

    const pSlow = harness.ui.loadProfiles();
    expect(held).toHaveLength(1);
    expect(held[0]?.signal?.aborted).toBe(false);

    holdNext = false;
    await harness.ui.loadProfiles();

    expect(held[0]?.signal?.aborted).toBe(true);
    expect(harness.collectText(harness.getEl("route-profile-select"))).toContain("fresh-winner");

    // Late resolution of stale request #1 MUST NOT overwrite DOM!
    held[0]?.resolve({
      ok: true,
      status: 200,
      data: {
        profiles: [{ schemaVersion: 1, id: "STALE-OVERWRITE", source: "user", preset: "balanced" }],
      },
      error: null,
    });
    await pSlow;

    const selText = harness.collectText(harness.getEl("route-profile-select"));
    expect(selText).toContain("fresh-winner");
    expect(selText).not.toContain("STALE-OVERWRITE");
  });

  it("handles HTTP 401 -> handleAuthExpired and defeats pre-lock in-flight 200 and 401 races on clearProfilesView()", async () => {
    // 1. Active session 401 triggers handleAuthExpired
    let expiredCalls = 0;
    const h401 = createProfilesVm({
      fetchJsonSafe: async () => ({
        ok: false,
        status: 401,
        data: { error: "Unauthorized" },
        error: "Unauthorized",
      }),
      onAuthExpired: () => {
        expiredCalls += 1;
      },
    });
    await h401.ui.loadProfiles();
    expect(expiredCalls).toBe(1);

    // 2. Pre-lock in-flight 200 and 401 are both aborted and ignored after lock + clearProfilesView()
    for (const lateStatus of [200, 401] as const) {
      let authExpiredCount = 0;
      const held: Array<{ signal?: AbortSignal; resolve: (val: unknown) => void }> = [];
      let hold = false;

      const harness = createProfilesVm({
        fetchJsonSafe: (_url, init) => {
          if (hold) {
            return new Promise((resolve) => {
              held.push({ signal: init?.signal ?? undefined, resolve });
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            data: { profiles: SAMPLE_PROFILES },
            error: null,
          });
        },
        onAuthExpired: () => {
          authExpiredCount += 1;
        },
      });

      await harness.ui.loadProfiles();
      const sel = harness.getEl("route-profile-select");
      sel.value = "regulated-zdr";
      harness.getEl("route-profile-apply-btn").listeners.click?.[0]?.({});
      expect(harness.ui.getActiveRouteProfileId()).toBe("regulated-zdr");

      // Launch slow request BEFORE locking session
      hold = true;
      const pPreLock = harness.ui.loadProfiles();
      expect(held).toHaveLength(1);
      expect(held[0]?.signal?.aborted).toBe(false);

      // Simulate Lock Session: bump sessionSeq and clearProfilesView()
      harness.ctx.sessionSeq += 1;
      harness.ui.clearProfilesView();

      expect(held[0]?.signal?.aborted).toBe(true);
      expect(harness.ui.getActiveRouteProfileId()).toBe("");
      expect(harness.ui.getActiveQaRouteProfileId()).toBe("");
      expect(sel.children).toHaveLength(1);
      expect(harness.getEl("qa-route-profile-select").children).toHaveLength(1);
      expect(harness.getEl("route-profile-badge").textContent).toBe("");

      // Resolve pre-lock fetch with 200 or 401 -> MUST be completely ignored!
      if (lateStatus === 200) {
        held[0]?.resolve({
          ok: true,
          status: 200,
          data: {
            profiles: [
              { schemaVersion: 1, id: "PRELOCK-LEAK", source: "user", preset: "balanced" },
            ],
          },
          error: null,
        });
      } else {
        held[0]?.resolve({
          ok: false,
          status: 401,
          data: { error: "Unauthorized" },
          error: "Unauthorized",
        });
      }
      await pPreLock;

      expect(harness.collectText(sel)).not.toContain("PRELOCK-LEAK");
      expect(authExpiredCount).toBe(0);
    }
  });

  it("wires full renderDashboardHtml() in node:vm with realistic <select> validation across boot, unlock, refresh, lock races, bug_triage_debugging, QA route, and clear", async () => {
    const html = renderDashboardHtml();
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();

    // Static invariants on full rendered Cockpit HTML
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
    expect(HEADRACE_MCP_TOOLS).toHaveLength(26);
    expect(html).toContain("26-Tool MCP");
    expect(() => new vm.Script(inlineScript)).not.toThrow();

    // Parse all static <select id="..."> elements and their <option value="..."> children
    // from rendered HTML so the VM enforces browser-faithful <select>.value semantics.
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
        if (/\bselected\b/.test(attrs)) {
          selectedValue = val;
        }
      }
      if (!selectedValue && values.length > 0) {
        selectedValue = values[0] ?? "";
      }
      parsedSelects.set(selId, { values, selectedValue });
    }

    // Both #route-class and #qa-route-class must offer all 11 canonical TaskClass values,
    // including bug_triage_debugging so profiles targeting it never coerce <select>.value to "".
    const canonicalTaskClasses = [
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
    ];
    for (const tc of canonicalTaskClasses) {
      expect(parsedSelects.get("route-class")?.values).toContain(tc);
      expect(parsedSelects.get("qa-route-class")?.values).toContain(tc);
    }

    interface CockpitMockEl extends MockEl {
      type: string;
      title: string;
      checked: boolean;
      scrollIntoView: () => void;
      focus: () => void;
    }

    function createCockpitVm(
      mockFetch: (input: string | URL, init?: RequestInit) => Promise<unknown>,
    ) {
      const elements = new Map<string, CockpitMockEl>();
      const docListeners: Record<string, Array<(ev?: unknown) => void>> = {};
      const makeEl = (tag = "div", id = ""): CockpitMockEl => {
        const node: CockpitMockEl = {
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
              if (n.tag.toLowerCase() === "option") {
                this.options.push(n);
              }
              if (n.id) elements.set(n.id, n as CockpitMockEl);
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
              // Realistic HTMLSelectElement behavior: reject any value absent from <option> children.
              currentVal = node.options.some((opt) => opt.value === str) ? str : "";
            },
          });
        }
        if (id) elements.set(id, node);
        return node;
      };

      // Pre-seed every static <select> parsed from renderDashboardHtml() with its <option> children.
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

      const getEl = (id: string): CockpitMockEl => elements.get(id) ?? makeEl("div", id);
      const collectText = (node: MockEl): string =>
        [node.textContent, ...node.children.map(collectText)].filter(Boolean).join(" ");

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
        URLSearchParams,
        Headers,
        Map,
        Set,
        setTimeout,
        clearTimeout,
        console,
      };

      const ctx = vm.createContext(sandbox);
      vm.runInContext(inlineScript, ctx);
      const profilesUi = (ctx as unknown as { __headraceProfilesUi: ProfilesUiHandle })
        .__headraceProfilesUi;
      return { ctx, getEl, docListeners, collectText, profilesUi };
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

    const WIRING_PROFILES = [
      ...SAMPLE_PROFILES,
      {
        schemaVersion: 1,
        id: "debug-triage",
        source: "user",
        description: "Bug triage and debugging route",
        preset: "quality_first",
        taskClass: "bug_triage_debugging",
        weight: "heavy",
      },
      {
        schemaVersion: 1,
        id: "unknown-option-profile",
        source: "user",
        description: "Carries an unrecognized future taskClass",
        preset: "drain_first",
        taskClass: "future_unlisted_task_class",
        weight: "light",
      },
    ];

    // --- 1. Boot loadPool().then() -> loadProfiles(), apply bug_triage_debugging, missing-option guard,
    //        clear re-runs runRoute() without profile, QA route profile + runQuickActionRoute(), and refreshAllCockpit() ---
    {
      let profilesFetches = 0;
      const routeExplainBodies: Array<Record<string, unknown>> = [];

      const harness = createCockpitVm((input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url === "/api/profiles") {
          profilesFetches += 1;
          return Promise.resolve(okJson({ profiles: WIRING_PROFILES }));
        }
        if (url === "/api/route/explain") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          routeExplainBodies.push(parsed);
          return Promise.resolve(defaultFallbackResponse());
        }
        return Promise.resolve(defaultFallbackResponse());
      });

      await new Promise((r) => setTimeout(r, 40));

      // Boot loaded GET /api/profiles and populated both profile <select>s
      expect(profilesFetches).toBe(1);
      const routeProfSel = harness.getEl("route-profile-select");
      const qaProfSel = harness.getEl("qa-route-profile-select");
      expect(routeProfSel.options).toHaveLength(WIRING_PROFILES.length + 1);
      expect(qaProfSel.options).toHaveLength(WIRING_PROFILES.length + 1);
      expect(harness.collectText(routeProfSel)).toContain("debug-triage");
      expect(harness.collectText(qaProfSel)).toContain("debug-triage");

      // Apply profile targeting bug_triage_debugging on #route-profile-select
      routeExplainBodies.length = 0;
      routeProfSel.value = "debug-triage";
      expect(routeProfSel.value).toBe("debug-triage");
      harness.getEl("route-profile-apply-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 20));

      expect(harness.getEl("route-class").value).toBe("bug_triage_debugging");
      expect(harness.getEl("route-preset").value).toBe("quality_first");
      expect(harness.getEl("route-weight").value).toBe("heavy");
      expect(harness.profilesUi.getActiveRouteProfileId()).toBe("debug-triage");
      expect(routeExplainBodies).toHaveLength(1);
      expect(routeExplainBodies[0]).toMatchObject({
        profile: "debug-triage",
        taskClass: "bug_triage_debugging",
        preset: "quality_first",
        weight: "heavy",
      });

      // Missing-option guard: profile with unrecognized taskClass keeps existing #route-class value (never coerces to "")
      routeProfSel.value = "unknown-option-profile";
      harness.getEl("route-profile-apply-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 20));
      expect(harness.getEl("route-class").value).toBe("bug_triage_debugging");
      expect(harness.getEl("route-preset").value).toBe("drain_first");
      expect(harness.getEl("route-weight").value).toBe("light");

      // Clicking #route-profile-clear-btn clears activeRouteProfileId and re-runs runRoute() WITHOUT profile
      routeExplainBodies.length = 0;
      harness.getEl("route-profile-clear-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 20));

      expect(harness.profilesUi.getActiveRouteProfileId()).toBe("");
      expect(routeProfSel.value).toBe("");
      expect(harness.getEl("route-profile-badge").style.display).toBe("none");
      expect(routeExplainBodies).toHaveLength(1);
      expect(Object.hasOwn(routeExplainBodies[0] ?? {}, "profile")).toBe(false);

      // Selecting debug-triage on #qa-route-profile-select updates #qa-route-class and runQuickActionRoute() posts it
      routeExplainBodies.length = 0;
      qaProfSel.value = "debug-triage";
      expect(qaProfSel.value).toBe("debug-triage");
      qaProfSel.listeners.change?.[0]?.({});
      expect(harness.getEl("qa-route-class").value).toBe("bug_triage_debugging");
      expect(harness.getEl("qa-route-preset").value).toBe("quality_first");
      expect(harness.getEl("qa-route-weight").value).toBe("heavy");
      expect(harness.profilesUi.getActiveQaRouteProfileId()).toBe("debug-triage");

      harness.getEl("qa-route-run-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 20));
      expect(routeExplainBodies).toHaveLength(1);
      expect(routeExplainBodies[0]).toMatchObject({
        profile: "debug-triage",
        taskClass: "bug_triage_debugging",
        preset: "quality_first",
        weight: "heavy",
      });

      // refreshAllCockpit() (via global 'r' shortcut) triggers loadProfiles()
      const fetchesBeforeRefresh = profilesFetches;
      for (const fn of harness.docListeners.keydown ?? []) {
        fn({ key: "r", preventDefault() {} });
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(profilesFetches).toBe(fetchesBeforeRefresh + 1);
    }

    // --- 2. unlockWithToken() triggers loadProfiles() after 401-locked boot ---
    {
      const validToken = ["hr", "vm_unlock_profiles_tok"].join("_");
      let authedProfileLoads = 0;

      const harness = createCockpitVm((input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        const authHdr = new Headers(init?.headers).get("authorization");
        if (authHdr !== `Bearer ${validToken}`) {
          return Promise.resolve(okJson({ error: "Unauthorized" }, 401));
        }
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url === "/api/profiles") {
          authedProfileLoads += 1;
          return Promise.resolve(okJson({ profiles: WIRING_PROFILES }));
        }
        return Promise.resolve(defaultFallbackResponse());
      });

      await new Promise((r) => setTimeout(r, 35));
      expect(authedProfileLoads).toBe(0);
      expect(harness.getEl("route-profile-select").options).toHaveLength(1);

      harness.getEl("auth-token-input").value = validToken;
      harness.getEl("auth-unlock-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 40));

      expect(authedProfileLoads).toBe(1);
      expect(harness.getEl("route-profile-select").options).toHaveLength(
        WIRING_PROFILES.length + 1,
      );
      expect(harness.getEl("qa-route-profile-select").options).toHaveLength(
        WIRING_PROFILES.length + 1,
      );
      expect(harness.collectText(harness.getEl("route-profile-select"))).toContain("debug-triage");
    }

    // --- 3. End-to-end #lock-gateway-btn -> lockDashboard() -> clearDashboardDataViews() -> clearProfilesView()
    //        aborts in-flight /api/profiles and defeats late 200 & 401 responses ---
    for (const preLockStatus of [200, 401] as const) {
      const heldPreLock: Array<{ signal?: AbortSignal; resolve: (resp: unknown) => void }> = [];
      let holdProfiles = false;

      const harness = createCockpitVm((input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url === "/api/profiles") {
          if (holdProfiles) {
            return new Promise((resolve) => {
              heldPreLock.push({ signal: init?.signal ?? undefined, resolve });
            });
          }
          return Promise.resolve(okJson({ profiles: WIRING_PROFILES }));
        }
        return Promise.resolve(defaultFallbackResponse());
      });

      await new Promise((r) => setTimeout(r, 40));
      const routeProfSel = harness.getEl("route-profile-select");
      routeProfSel.value = "debug-triage";
      harness.getEl("route-profile-apply-btn").listeners.click?.[0]?.({});
      expect(harness.profilesUi.getActiveRouteProfileId()).toBe("debug-triage");

      // Launch slow /api/profiles fetch BEFORE clicking Lock Session
      holdProfiles = true;
      const pPreLock = harness.profilesUi.loadProfiles();
      expect(heldPreLock).toHaveLength(1);
      expect(heldPreLock[0]?.signal?.aborted).toBe(false);

      // End-to-end click on #lock-gateway-btn -> lockDashboard() -> clearDashboardDataViews() -> clearProfilesView()
      harness.getEl("lock-gateway-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 15));

      expect(heldPreLock[0]?.signal?.aborted).toBe(true);
      expect(harness.profilesUi.getActiveRouteProfileId()).toBe("");
      expect(harness.profilesUi.getActiveQaRouteProfileId()).toBe("");
      expect(routeProfSel.options).toHaveLength(1);
      expect(harness.getEl("qa-route-profile-select").options).toHaveLength(1);
      expect(harness.getEl("route-profile-badge").textContent).toBe("");
      expect(harness.getEl("auth-banner-msg").textContent).toContain("Dashboard locked.");

      // Resolve pre-lock fetch with 200 or 401 -> MUST be completely ignored!
      if (preLockStatus === 200) {
        heldPreLock[0]?.resolve(
          okJson({
            profiles: [
              { schemaVersion: 1, id: "PRELOCK-200-LEAK", source: "user", preset: "balanced" },
            ],
          }),
        );
      } else {
        heldPreLock[0]?.resolve(okJson({ error: "Unauthorized" }, 401));
      }
      await pPreLock;
      await new Promise((r) => setTimeout(r, 20));

      expect(routeProfSel.options).toHaveLength(1);
      expect(harness.collectText(routeProfSel)).not.toContain("PRELOCK-200-LEAK");
      expect(harness.getEl("auth-banner-msg").textContent).toContain("Dashboard locked.");
      expect(harness.getEl("auth-banner-msg").textContent).not.toContain("HTTP 401");
    }
  });
});
