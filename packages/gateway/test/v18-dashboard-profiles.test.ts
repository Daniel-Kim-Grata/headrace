import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  renderProfilesScriptJs,
  renderProfilesStylesCss,
  renderQaRouteProfileSelectHtml,
  renderRouteProfilePickerHtml,
} from "../src/dashboardProfiles.js";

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

    // Clear button resets activeRouteProfileId, select, and badge
    harness.getEl("route-profile-clear-btn").listeners.click?.[0]?.({});
    expect(harness.ui.getActiveRouteProfileId()).toBe("");
    expect(sel.value).toBe("");
    expect(harness.getEl("route-profile-badge").textContent).toBe("");
    expect(harness.getEl("route-profile-badge").style.display).toBe("none");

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
});
