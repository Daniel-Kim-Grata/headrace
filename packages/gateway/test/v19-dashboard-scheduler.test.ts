import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  renderSchedulerScriptJs,
  renderSchedulerSectionHtml,
  renderSchedulerStylesCss,
} from "../src/dashboardScheduler.js";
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
  setAttribute: (k: string, v: string) => void;
  append: (...nodes: MockEl[]) => void;
  replaceChildren: (...nodes: MockEl[]) => void;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  scrollIntoView: () => void;
  focus: () => void;
}

interface SchedulerUiHandle {
  loadSchedulerMission: (opts?: { preserveActionOut?: boolean }) => Promise<boolean>;
  clearSchedulerView: () => void;
  syncAdminState: () => void;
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
  };
}

function createFullCockpitVm(
  html: string,
  mockFetch: (input: string | URL, init?: RequestInit) => Promise<unknown>,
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
  const schedulerUi = (ctx as unknown as { __headraceSchedulerUi: SchedulerUiHandle })
    .__headraceSchedulerUi;
  return { ctx, getEl, docListeners, schedulerUi };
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
    usageByModel: [],
    explanation: "ok",
    rankedCandidates: [],
    disqualified: [],
    packName: "Backend",
    packId: "backend-cicd",
    inventory: { hasCrossFamilyDiversity: true },
    nodes: [],
  });

const SAMPLE_SCHEDULES = [
  {
    schemaVersion: 1,
    id: "alerts-30m",
    kind: "alerts_evaluate",
    enabled: true,
    intervalMinutes: 30,
    nextRunAt: "2026-12-29T18:30:00.000Z",
    lastRunAt: "2026-12-29T18:00:00.000Z",
    lastStatus: "skipped_headroom",
    lastSkipReason: "RAM headroom below floor",
    runCount: 6,
    recentRuns: [],
  },
  {
    schemaVersion: 1,
    id: "daily-diag",
    kind: "diagnostic_snapshot",
    enabled: false,
    utcHour: 8,
    utcMinute: 15,
    nextRunAt: null,
    lastRunAt: "2026-12-29T08:15:00.000Z",
    lastStatus: "ok",
    runCount: 2,
    recentRuns: [],
  },
];

describe("v1.9.0 Pillar 2 Gateway: dashboardScheduler.ts Mission Control pure-DOM & VM wiring", () => {
  it("contains ZERO forbidden DOM/JS APIs, mounts cleanly after guardrails, preserves 1..9,0 shortcuts & 26-Tool MCP", () => {
    const css = renderSchedulerStylesCss();
    const sectionHtml = renderSchedulerSectionHtml();
    const scriptJs = renderSchedulerScriptJs();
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
        `dashboardScheduler.ts must not contain '${token}'`,
      ).not.toContain(token);
      expect(fullHtml, `full dashboard HTML must not contain '${token}'`).not.toContain(token);
    }

    expect(sectionHtml).toContain('id="scheduler-mission-section"');
    expect(sectionHtml).toContain('id="ops-readiness-strip"');
    expect(sectionHtml).toContain('id="scheduler-list-wrap"');
    expect(sectionHtml).toContain('id="scheduler-admin-note"');
    expect(sectionHtml).toContain('id="scheduler-action-out"');

    // Mounted right after #guardrails-card
    const guardrailsIdx = fullHtml.indexOf('id="guardrails-card"');
    const schedulerIdx = fullHtml.indexOf('id="scheduler-mission-section"');
    expect(guardrailsIdx).toBeGreaterThan(-1);
    expect(schedulerIdx).toBeGreaterThan(guardrailsIdx);

    // Mobile #route-profile-select uses flex: 0 0 auto so it doesn't shrink awkwardly in column layout
    expect(fullHtml).toMatch(
      /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?#route-profile-select[\s\S]*?flex:\s*0 0 auto;/,
    );

    // Zero new numeric shortcuts in dashboardScheduler.ts and 1..9, 0 preserved
    expect(scriptJs).not.toContain("keydown");
    expect(fullHtml).toContain('id="jump-guardrails-btn"');
    expect(fullHtml).toContain("26-Tool MCP");
    expect(HEADRACE_MCP_TOOLS).toHaveLength(26);

    expect(() => new vm.Script(scriptJs)).not.toThrow();
    expect(() => new vm.Script(inlineScript)).not.toThrow();
  });

  it("boots with auth/autopilot/schedules, syncs admin locked->unlocked, executes PUT toggle & POST run, prevents double-click via busyIds, and scrubs 409/403 feedback", async () => {
    const html = renderDashboardHtml();
    const adminSecret = ["hr", "adm", "vm_sched_tok"].join("_");
    const leakSecret = ["sk", "ant", "leak123456789"].join("-");
    const xssCanary = "<img src=x onerror=alert(1)>";

    let schedulesState = [
      ...SAMPLE_SCHEDULES.map((s) => ({ ...s })),
      {
        schemaVersion: 1,
        id: "canary-sched",
        kind: "autopilot_tick",
        enabled: true,
        intervalMinutes: 60,
        description: `Safe ${xssCanary}`,
        nextRunAt: "2026-12-29T19:00:00.000Z",
        lastRunAt: null,
        lastStatus: null,
        runCount: 0,
        recentRuns: [],
      },
    ];
    let authMode: "ok" | "expiring" | "alert" = "alert";
    let autopilotMode: "heavy" | "wait" | "normal" = "heavy";
    let return409OnRun = false;
    let holdNextRun = false;
    let heldRunResolve: ((val: unknown) => void) | null = null;

    const putCalls: Array<{
      url: string;
      body: Record<string, unknown>;
      adminHeader: string | null;
    }> = [];
    const runCalls: Array<{
      url: string;
      body: Record<string, unknown>;
      adminHeader: string | null;
    }> = [];

    const harness = createFullCockpitVm(html, (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const hdrs = new Headers(init?.headers);

      if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
      if (url === "/api/pool/status") {
        return Promise.resolve(
          okJson({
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
            poolAdminMode: "admin_token",
          }),
        );
      }
      if (url === "/api/auth/health") {
        const summary =
          authMode === "ok"
            ? {
                total: 2,
                healthy: 2,
                expiring_soon: 0,
                auth_expired: 0,
                degraded: 0,
                no_models: 0,
                offline: 0,
              }
            : authMode === "expiring"
              ? {
                  total: 2,
                  healthy: 0,
                  expiring_soon: 2,
                  auth_expired: 0,
                  degraded: 0,
                  no_models: 0,
                  offline: 0,
                }
              : {
                  total: 3,
                  healthy: 0,
                  expiring_soon: 0,
                  auth_expired: 1,
                  degraded: 2,
                  no_models: 0,
                  offline: 0,
                };
        return Promise.resolve(okJson({ schemaVersion: 1, summary, entries: [], advisories: [] }));
      }
      if (url === "/api/autopilot") {
        const recommendations =
          autopilotMode === "heavy"
            ? [{ action: "heavy_swarm_open", waitMinutes: null, message: "secret /Users/alice" }]
            : autopilotMode === "wait"
              ? [{ action: "wait_for_reset", waitMinutes: 25, message: "wait" }]
              : [{ action: "normal", waitMinutes: null, message: "normal" }];
        return Promise.resolve(
          okJson({
            config: { autoCalibrateEnabled: autopilotMode === "heavy", resetAlertsEnabled: true },
            state: { recentResetTransitions: [] },
            recommendations,
          }),
        );
      }
      if (url === "/api/schedules" && method === "GET") {
        return Promise.resolve(
          okJson({ schedules: schedulesState, totalCount: schedulesState.length }),
        );
      }
      if (url.startsWith("/api/schedules/") && url.endsWith("/run") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        runCalls.push({ url, body, adminHeader: hdrs.get("x-headrace-admin-token") });
        if (return409OnRun) {
          return Promise.resolve(
            okJson(
              { error: `Conflict on /Users/alice/vault for alice@example.com ${leakSecret}` },
              409,
            ),
          );
        }
        if (holdNextRun) {
          holdNextRun = false;
          return new Promise((resolve) => {
            heldRunResolve = resolve;
          });
        }
        return Promise.resolve(
          okJson({
            schedule: schedulesState[0],
            run: { status: "ok", summary: "Alerts evaluated (0 active)." },
            dryRun: false,
          }),
        );
      }
      if (url.startsWith("/api/schedules/") && method === "PUT") {
        const id = decodeURIComponent(url.slice("/api/schedules/".length));
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        putCalls.push({ url, body, adminHeader: hdrs.get("x-headrace-admin-token") });
        schedulesState = schedulesState.map((s) =>
          s.id === id ? { ...s, enabled: Boolean(body.enabled) } : s,
        );
        return Promise.resolve(okJson({ schedule: schedulesState.find((s) => s.id === id) }));
      }
      return Promise.resolve(DEFAULT_FALLBACK());
    });

    await new Promise((r) => setTimeout(r, 40));

    // 1. Ops readiness strip rendered Auth ALERT + Heavy swarm window + Auto-Calibrate: ON (zero PII)
    const strip = harness.getEl("ops-readiness-strip");
    const stripText = collectText(strip);
    expect(stripText).toContain("AUTH ALERT: 1 expired · 2 degraded");
    expect(stripText).toContain("Heavy swarm window open now");
    expect(stripText).toContain("Auto-Calibrate: ON");
    expect(stripText).not.toContain("/Users/alice");

    // 2. Schedule list rendered cadences, statuses, skip reason, and XSS canary strictly via textContent
    const listWrap = harness.getEl("scheduler-list-wrap");
    const listText = collectText(listWrap);
    expect(listText).toContain("alerts-30m");
    expect(listText).toContain("every 30m");
    expect(listText).toContain("RAM headroom below floor");
    expect(listText).toContain("daily-diag");
    expect(listText).toContain("daily 08:15 UTC");
    expect(listText).toContain(xssCanary);
    expect(collectTags(listWrap)).not.toContain("img");

    // 3. Admin locked state (`admin_token` without token): note visible & all schedule buttons disabled!
    const adminNote = harness.getEl("scheduler-admin-note");
    expect(adminNote.style.display).toBe("block");
    expect(adminNote.textContent).toContain("X-Headrace-Admin-Token");
    const lockedToggleBtns = findButtons(
      listWrap,
      (b) => b.attrs["data-sched-action"] === "toggle",
    );
    const lockedRunBtns = findButtons(listWrap, (b) => b.attrs["data-sched-action"] === "run");
    expect(lockedToggleBtns.length).toBe(3);
    expect(lockedToggleBtns.every((b) => b.disabled)).toBe(true);
    expect(lockedRunBtns.every((b) => b.disabled)).toBe(true);

    // 4. Unlock admin token -> updatePoolAdminControls() calls syncAdminState() -> note hidden & buttons enabled!
    harness.getEl("admin-token-input").value = adminSecret;
    harness.getEl("admin-token-set-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(adminNote.style.display).toBe("none");
    const unlockedRunBtns = findButtons(listWrap, (b) => b.attrs["data-sched-action"] === "run");
    expect(unlockedRunBtns.every((b) => !b.disabled)).toBe(true);

    // 5. Click Disable on `alerts-30m` -> PUT /api/schedules/alerts-30m { enabled: false } with admin header + reload
    const alertsToggleBtn = findButtons(
      listWrap,
      (b) => b.attrs["data-sched-action"] === "toggle" && b.attrs["data-sched-id"] === "alerts-30m",
    )[0];
    expect(alertsToggleBtn?.textContent).toBe("Disable");
    alertsToggleBtn?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));

    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]).toEqual({
      url: "/api/schedules/alerts-30m",
      body: { enabled: false },
      adminHeader: adminSecret,
    });
    expect(harness.getEl("scheduler-action-out").textContent).toContain("disabled");
    const alertsToggleAfter = findButtons(
      listWrap,
      (b) => b.attrs["data-sched-action"] === "toggle" && b.attrs["data-sched-id"] === "alerts-30m",
    )[0];
    expect(alertsToggleAfter?.textContent).toBe("Enable");

    // 6. Per-schedule busyIds double-click prevention on Run Now
    holdNextRun = true;
    const alertsRunBtn = findButtons(
      listWrap,
      (b) => b.attrs["data-sched-action"] === "run" && b.attrs["data-sched-id"] === "alerts-30m",
    )[0];
    const dailyRunBtn = findButtons(
      listWrap,
      (b) => b.attrs["data-sched-action"] === "run" && b.attrs["data-sched-id"] === "daily-diag",
    )[0];
    alertsRunBtn?.listeners.click?.[0]?.({});
    // Immediate second click on same schedule MUST be ignored & buttons disabled!
    expect(alertsRunBtn?.disabled).toBe(true);
    expect(dailyRunBtn?.disabled).toBe(false);
    alertsRunBtn?.listeners.click?.[0]?.({});
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]).toEqual({
      url: "/api/schedules/alerts-30m/run",
      body: { dryRun: false },
      adminHeader: adminSecret,
    });

    heldRunResolve?.(
      okJson({
        schedule: schedulesState[0],
        run: { status: "ok", summary: "Alerts evaluated (0 active)." },
        dryRun: false,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.getEl("scheduler-action-out").textContent).toContain("status=ok");

    // 7. HTTP 409 conflict displays scrubbed feedback (no /Users/alice, no email, no secret)
    return409OnRun = true;
    const runBtnFor409 = findButtons(
      listWrap,
      (b) => b.attrs["data-sched-action"] === "run" && b.attrs["data-sched-id"] === "alerts-30m",
    )[0];
    runBtnFor409?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    const errOut = harness.getEl("scheduler-action-out").textContent;
    expect(errOut).toContain("Conflict");
    expect(errOut).not.toContain("/Users/alice");
    expect(errOut).not.toContain("alice@example.com");
    expect(errOut).not.toContain(leakSecret);

    // 8. Refresh switches Auth & Autopilot badges cleanly (EXPIRING + Wait 25m + Auto-Calibrate: OFF)
    authMode = "expiring";
    autopilotMode = "wait";
    await harness.schedulerUi.loadSchedulerMission();
    const stripWait = collectText(strip);
    expect(stripWait).toContain("AUTH EXPIRING (2)");
    expect(stripWait).toContain("Wait 25m for quota reset");
    expect(stripWait).toContain("Auto-Calibrate: OFF");

    authMode = "ok";
    autopilotMode = "normal";
    await harness.schedulerUi.loadSchedulerMission();
    const stripOk = collectText(strip);
    expect(stripOk).toContain("AUTH OK");
    expect(stripOk).toContain("Normal routing window");
  });

  it("handles HTTP 401 -> handleAuthExpired, aborts in-flight calls on Lock Session, and degrades gracefully on 404/503", async () => {
    const html = renderDashboardHtml();

    // A. Minimal mock returning 404 on auth/autopilot/schedules -> degrades cleanly, zero errors thrown
    {
      const harness = createFullCockpitVm(html, (input) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") {
          return Promise.resolve(
            okJson({
              summary: {
                totalAccounts: 0,
                healthyAccounts: 0,
                throttledAccounts: 0,
                authExpiredAccounts: 0,
                urgentDrainAccounts: [],
              },
              authDiagnostics: [],
              accounts: [],
              hive: { activeBlackboardCount: 0, activeMemoryCount: 0, workspaces: [] },
              poolAdminMode: "cli_only",
            }),
          );
        }
        if (url === "/api/auth/health" || url === "/api/autopilot" || url === "/api/schedules") {
          return Promise.resolve(okJson({ error: "Not found" }, 404));
        }
        return Promise.resolve(DEFAULT_FALLBACK());
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(collectText(harness.getEl("ops-readiness-strip"))).toContain("AUTH: unavailable");
      expect(collectText(harness.getEl("ops-readiness-strip"))).toContain("Autopilot: unavailable");
      expect(harness.getEl("scheduler-admin-note").textContent).toContain("cli_only");
    }

    // B. Active 401 triggers handleAuthExpired (auth banner unlocks) AND Lock Session aborts pre-lock load
    {
      let holdSched = false;
      const heldSignals: Array<{ signal?: AbortSignal; resolve: (v: unknown) => void }> = [];
      let return401 = false;

      const harness = createFullCockpitVm(html, (input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") {
          return Promise.resolve(
            okJson({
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
            }),
          );
        }
        if (url === "/api/schedules") {
          if (return401) {
            return Promise.resolve(okJson({ error: "Unauthorized" }, 401));
          }
          if (holdSched) {
            return new Promise((resolve) => {
              heldSignals.push({ signal: init?.signal ?? undefined, resolve });
            });
          }
          return Promise.resolve(okJson({ schedules: SAMPLE_SCHEDULES }));
        }
        if (url === "/api/auth/health") {
          return Promise.resolve(
            okJson({
              summary: { total: 1, healthy: 1, expiring_soon: 0, auth_expired: 0, degraded: 0 },
            }),
          );
        }
        if (url === "/api/autopilot") {
          return Promise.resolve(
            okJson({ config: { autoCalibrateEnabled: false }, recommendations: [] }),
          );
        }
        return Promise.resolve(DEFAULT_FALLBACK());
      });

      await new Promise((r) => setTimeout(r, 40));
      expect(collectText(harness.getEl("scheduler-list-wrap"))).toContain("alerts-30m");

      // Trigger slow reload, then Lock Session -> signal aborted & DOM cleared
      holdSched = true;
      const slowLoad = harness.schedulerUi.loadSchedulerMission();
      expect(heldSignals).toHaveLength(1);
      expect(heldSignals[0]?.signal?.aborted).toBe(false);

      harness.getEl("lock-gateway-btn").listeners.click?.[0]?.({});
      expect(heldSignals[0]?.signal?.aborted).toBe(true);
      expect(harness.getEl("scheduler-count-badge").textContent).toBe("locked");
      expect(collectText(harness.getEl("scheduler-list-wrap"))).toBe("");

      // Late 200 resolution from pre-lock MUST NOT repopulate DOM!
      heldSignals[0]?.resolve(
        okJson({
          schedules: [
            {
              schemaVersion: 1,
              id: "prelock-leak",
              kind: "alerts_evaluate",
              enabled: true,
              intervalMinutes: 30,
            },
          ],
        }),
      );
      await slowLoad;
      expect(collectText(harness.getEl("scheduler-list-wrap"))).not.toContain("prelock-leak");

      // Active session 401 -> handleAuthExpired reveals auth unlock row
      holdSched = false;
      return401 = true;
      await harness.schedulerUi.loadSchedulerMission();
      expect(harness.getEl("auth-banner").style.display).toBe("block");
      expect(harness.getEl("auth-unlock-row").style.display).toBe("flex");
    }

    // C. Out-of-order loadSchedulerMission race, in-flight Run Now abort on lock, 403 scrubbed error, 401 on mutation, and refresh button
    {
      let mode: "normal" | "hold_load" | "hold_run" | "run_401" | "put_403" = "normal";
      const heldLoads: Array<{ signal?: AbortSignal; resolve: (v: unknown) => void }> = [];
      const heldRuns: Array<{ signal?: AbortSignal; resolve: (v: unknown) => void }> = [];
      const secretLeak = ["hrgw", "forbid", "xyz123456"].join("_");
      let schedGetCount = 0;

      const harness = createFullCockpitVm(html, (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") {
          return Promise.resolve(
            okJson({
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
            }),
          );
        }
        if (url === "/api/auth/health") {
          return Promise.resolve(
            okJson({
              summary: { total: 1, healthy: 1, expiring_soon: 0, auth_expired: 0, degraded: 0 },
            }),
          );
        }
        if (url === "/api/autopilot") {
          return Promise.resolve(
            okJson({ config: { autoCalibrateEnabled: true }, recommendations: [] }),
          );
        }
        if (url === "/api/schedules" && method === "GET") {
          schedGetCount += 1;
          if (mode === "hold_load") {
            mode = "normal";
            return new Promise((resolve) => {
              heldLoads.push({ signal: init?.signal ?? undefined, resolve });
            });
          }
          return Promise.resolve(okJson({ schedules: SAMPLE_SCHEDULES }));
        }
        if (url.startsWith("/api/schedules/") && url.endsWith("/run") && method === "POST") {
          if (mode === "hold_run") {
            mode = "normal";
            return new Promise((resolve) => {
              heldRuns.push({ signal: init?.signal ?? undefined, resolve });
            });
          }
          if (mode === "run_401") {
            return Promise.resolve(okJson({ error: "Unauthorized" }, 401));
          }
          return Promise.resolve(okJson({ run: { status: "ok", summary: "ok" } }));
        }
        if (url.startsWith("/api/schedules/") && method === "PUT") {
          if (mode === "put_403") {
            return Promise.resolve(
              okJson({ error: `Forbidden for /Users/alice ${secretLeak}` }, 403),
            );
          }
          return Promise.resolve(okJson({ schedule: SAMPLE_SCHEDULES[0] }));
        }
        return Promise.resolve(DEFAULT_FALLBACK());
      });

      await new Promise((r) => setTimeout(r, 40));

      // 1. Out-of-order loadSchedulerMission race: second load aborts first; late first MUST NOT overwrite
      mode = "hold_load";
      const slowLoad = harness.schedulerUi.loadSchedulerMission();
      expect(heldLoads).toHaveLength(1);
      expect(heldLoads[0]?.signal?.aborted).toBe(false);

      const beforeRefresh = schedGetCount;
      harness.getEl("scheduler-refresh-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 25));
      expect(schedGetCount).toBe(beforeRefresh + 1);
      expect(heldLoads[0]?.signal?.aborted).toBe(true);

      heldLoads[0]?.resolve(
        okJson({
          schedules: [
            {
              schemaVersion: 1,
              id: "stale-overwrite-sched",
              kind: "alerts_evaluate",
              enabled: true,
              intervalMinutes: 15,
            },
          ],
        }),
      );
      await slowLoad;
      expect(collectText(harness.getEl("scheduler-list-wrap"))).toContain("alerts-30m");
      expect(collectText(harness.getEl("scheduler-list-wrap"))).not.toContain(
        "stale-overwrite-sched",
      );

      // 2. HTTP 403 on PUT toggle shows scrubbed error (no /Users/alice, no secretLeak)
      mode = "put_403";
      const toggleBtn = findButtons(
        harness.getEl("scheduler-list-wrap"),
        (b) =>
          b.attrs["data-sched-action"] === "toggle" && b.attrs["data-sched-id"] === "alerts-30m",
      )[0];
      toggleBtn?.listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 25));
      const out403 = harness.getEl("scheduler-action-out").textContent;
      expect(out403).toContain("Forbidden");
      expect(out403).not.toContain("/Users/alice");
      expect(out403).not.toContain(secretLeak);

      // 3. Launch slow POST /run, then Lock Session -> aborts mutation & ignores late 200
      mode = "hold_run";
      const runBtnHold = findButtons(
        harness.getEl("scheduler-list-wrap"),
        (b) => b.attrs["data-sched-action"] === "run" && b.attrs["data-sched-id"] === "alerts-30m",
      )[0];
      runBtnHold?.listeners.click?.[0]?.({});
      expect(heldRuns).toHaveLength(1);
      expect(heldRuns[0]?.signal?.aborted).toBe(false);

      harness.getEl("lock-gateway-btn").listeners.click?.[0]?.({});
      expect(heldRuns[0]?.signal?.aborted).toBe(true);
      heldRuns[0]?.resolve(okJson({ run: { status: "ok", summary: "LATE_RUN_LEAK" } }));
      await new Promise((r) => setTimeout(r, 25));
      expect(harness.getEl("scheduler-action-out").textContent).not.toContain("LATE_RUN_LEAK");

      // 4. Re-unlock dashboard -> verify HTTP 401 on POST /run invokes handleAuthExpired()
      mode = "normal";
      harness.getEl("auth-token-input").value = ["hr", "vm_reunlock_tok"].join("_");
      harness.getEl("auth-unlock-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 35));

      mode = "run_401";
      const runBtn401 = findButtons(
        harness.getEl("scheduler-list-wrap"),
        (b) => b.attrs["data-sched-action"] === "run" && b.attrs["data-sched-id"] === "alerts-30m",
      )[0];
      runBtn401?.listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 25));
      expect(harness.getEl("auth-banner").style.display).toBe("block");
    }
  });

  it("guards #scheduler-action-out across overlapping mutations on different schedule IDs, scrubs C1 CSI/OSC and 7-bit DCS/SOS/PM/APC, and refreshes forecast on cost override", async () => {
    const html = renderDashboardHtml();
    let schedulesState = SAMPLE_SCHEDULES.map((s) => ({ ...s }));
    const heldMutations: Array<{
      id: string;
      kind: "run" | "toggle";
      resolve: (val: unknown) => void;
    }> = [];
    let holdAlertsRun = false;
    let holdAlertsToggle = false;
    let c1ErrorOnNextRun = false;
    let forecastFetchCount = 0;

    const harness = createFullCockpitVm(html, (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
      if (url === "/api/pool/status") {
        return Promise.resolve(
          okJson({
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
          }),
        );
      }
      if (url === "/api/auth/health") {
        return Promise.resolve(
          okJson({
            summary: { total: 2, healthy: 2, expiring_soon: 0, auth_expired: 0, degraded: 0 },
          }),
        );
      }
      if (url === "/api/autopilot") {
        return Promise.resolve(
          okJson({ config: { autoCalibrateEnabled: true }, recommendations: [] }),
        );
      }
      if (url === "/api/schedules" && method === "GET") {
        return Promise.resolve(
          okJson({ schedules: schedulesState, totalCount: schedulesState.length }),
        );
      }
      if (url.startsWith("/api/schedules/") && url.endsWith("/run") && method === "POST") {
        const id = decodeURIComponent(
          url.slice("/api/schedules/".length, url.length - "/run".length),
        );
        if (c1ErrorOnNextRun) {
          c1ErrorOnNextRun = false;
          return Promise.resolve(
            okJson(
              {
                error:
                  "\x9b31mALERT\x9b0m \x9d0;hidden-c1-bel\x07\x9d2;hidden-c1-st\x9c" +
                  "\x1bPdcs-secret\x1b\\\x1bXsos-secret\x9c\x1b^pm-secret\x1b\\\x1b_apc-secret\x1b\\" +
                  " schedule-failure",
              },
              409,
            ),
          );
        }
        if (holdAlertsRun && id === "alerts-30m") {
          holdAlertsRun = false;
          return new Promise((resolve) => {
            heldMutations.push({ id, kind: "run", resolve });
          });
        }
        return Promise.resolve(
          okJson({
            schedule: schedulesState.find((s) => s.id === id),
            run: { status: "ok", summary: `NEWER_${id}_RUN_OK` },
            dryRun: false,
          }),
        );
      }
      if (url.startsWith("/api/schedules/") && method === "PUT") {
        const id = decodeURIComponent(url.slice("/api/schedules/".length));
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (holdAlertsToggle && id === "alerts-30m") {
          holdAlertsToggle = false;
          return new Promise((resolve) => {
            heldMutations.push({ id, kind: "toggle", resolve });
          });
        }
        schedulesState = schedulesState.map((s) =>
          s.id === id ? { ...s, enabled: Boolean(body.enabled) } : s,
        );
        return Promise.resolve(okJson({ schedule: schedulesState.find((s) => s.id === id) }));
      }
      if (url.startsWith("/api/forecast")) {
        forecastFetchCount += 1;
        return Promise.resolve(
          okJson({
            schemaVersion: 1,
            capturedAt: "2026-12-29T18:00:00.000Z",
            days: 30,
            historySampleCount: 1,
            observedDays: 1,
            dataSources: {
              hasHistory: true,
              hasLiveTelemetry: true,
              hasRunway: true,
              accountCount: 1,
            },
            totals: {
              billingUnitCount: 1,
              paidSubscriptionCount: 1,
              monthlySubscriptionCostUsd: 150,
              observedApiValue7dUsd: 60,
              observedApiValue30dUsd: 200,
              observedApiValueHorizonUsd: 200,
              projectedMonthlyApiValueUsd: 250,
              projectedHorizonApiValueUsd: 250,
              blendedRoiMultiple7d: 1.7,
              blendedRoiMultiple30d: 1.7,
              netMonthlyValueUsd: 100,
              projectedRolloverWasteUsd: 0,
              avgRemainingPercent: 70,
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
            billingUnits: [],
            recommendations: [],
          }),
        );
      }
      if (url === "/api/costs") {
        return Promise.resolve(
          okJson({
            schemaVersion: 1,
            updatedAt: "2026-12-29T18:00:00.000Z",
            overrides: { schemaVersion: 1 },
            effective: [
              {
                accountId: "claude-max-1",
                label: "Claude Max",
                provider: "anthropic",
                planName: "max",
                billingKind: "subscription",
                monthlyUsd: 150,
                costSource: "configured",
                matchedScope: "account",
                overrideKey: "claude-max-1",
              },
            ],
            totalMonthlyUsd: 150,
            defaults: {},
            maxCostUsd: 10_000,
          }),
        );
      }
      return Promise.resolve(DEFAULT_FALLBACK());
    });

    await new Promise((r) => setTimeout(r, 40));

    // 1. Overlapping mutations on two DIFFERENT schedule IDs (stale 200 success MUST NOT overwrite newer banner)
    holdAlertsRun = true;
    const alertsRunBtn = findButtons(
      harness.getEl("scheduler-list-wrap"),
      (b) => b.attrs["data-sched-action"] === "run" && b.attrs["data-sched-id"] === "alerts-30m",
    )[0];
    const dailyToggleBtn = findButtons(
      harness.getEl("scheduler-list-wrap"),
      (b) => b.attrs["data-sched-action"] === "toggle" && b.attrs["data-sched-id"] === "daily-diag",
    )[0];
    expect(alertsRunBtn).toBeDefined();
    expect(dailyToggleBtn).toBeDefined();

    // Start mutation #1 on alerts-30m (held in flight -> reqActionSeq=1)
    alertsRunBtn?.listeners.click?.[0]?.({});
    expect(heldMutations).toHaveLength(1);
    expect(heldMutations[0]?.id).toBe("alerts-30m");

    // Start mutation #2 on daily-diag (completes immediately -> reqActionSeq=2)
    dailyToggleBtn?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.getEl("scheduler-action-out").textContent).toBe(
      "Schedule 'daily-diag' enabled.",
    );

    // Now resolve stale mutation #1 -> MUST NOT overwrite daily-diag's newer banner!
    heldMutations.shift()?.resolve(
      okJson({
        schedule: schedulesState[0],
        run: { status: "ok", summary: "STALE_ALERTS_RUN_SHOULD_NOT_CLOBBER" },
        dryRun: false,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.getEl("scheduler-action-out").textContent).toBe(
      "Schedule 'daily-diag' enabled.",
    );
    expect(harness.getEl("scheduler-action-out").textContent).not.toContain(
      "STALE_ALERTS_RUN_SHOULD_NOT_CLOBBER",
    );

    // 2. Overlapping mutations where stale request fails with HTTP 409 (MUST NOT overwrite newer run banner!)
    holdAlertsToggle = true;
    const alertsToggleBtn2 = findButtons(
      harness.getEl("scheduler-list-wrap"),
      (b) => b.attrs["data-sched-action"] === "toggle" && b.attrs["data-sched-id"] === "alerts-30m",
    )[0];
    const dailyRunBtn2 = findButtons(
      harness.getEl("scheduler-list-wrap"),
      (b) => b.attrs["data-sched-action"] === "run" && b.attrs["data-sched-id"] === "daily-diag",
    )[0];

    alertsToggleBtn2?.listeners.click?.[0]?.({});
    expect(heldMutations).toHaveLength(1);
    expect(heldMutations[0]?.kind).toBe("toggle");

    dailyRunBtn2?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.getEl("scheduler-action-out").textContent).toContain("NEWER_daily-diag_RUN_OK");

    heldMutations.shift()?.resolve(okJson({ error: "STALE_409_CLOBBER_ATTEMPT" }, 409));
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.getEl("scheduler-action-out").textContent).toContain("NEWER_daily-diag_RUN_OK");
    expect(harness.getEl("scheduler-action-out").textContent).not.toContain(
      "STALE_409_CLOBBER_ATTEMPT",
    );

    // 3. 8-bit C1 CSI (`\x9b31m`), C1 OSC (`\x9d`), and 7-bit DCS/SOS/PM/APC leave zero residue in scrubbed UI errors
    c1ErrorOnNextRun = true;
    const alertsRunForC1 = findButtons(
      harness.getEl("scheduler-list-wrap"),
      (b) => b.attrs["data-sched-action"] === "run" && b.attrs["data-sched-id"] === "alerts-30m",
    )[0];
    alertsRunForC1?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    const c1Out = harness.getEl("scheduler-action-out").textContent;
    expect(c1Out).toContain("ALERT");
    expect(c1Out).toContain("schedule-failure");
    expect(c1Out).not.toContain("31m");
    expect(c1Out).not.toContain("0m");
    expect(c1Out).not.toContain("\x9b");
    expect(c1Out).not.toContain("\x9d");
    expect(c1Out).not.toContain("\x1b");
    expect(c1Out).not.toContain("hidden-c1-bel");
    expect(c1Out).not.toContain("hidden-c1-st");
    expect(c1Out).not.toContain("dcs-secret");
    expect(c1Out).not.toContain("sos-secret");
    expect(c1Out).not.toContain("pm-secret");
    expect(c1Out).not.toContain("apc-secret");

    // 4. Saving/resetting subscription cost override refreshes #usage-forecast-section via __headraceForecastUi.loadForecast()
    const costsUi = (
      harness.ctx as unknown as {
        __headraceCostsUi?: { resetAllCosts: () => Promise<boolean> };
      }
    ).__headraceCostsUi;
    expect(costsUi).toBeDefined();
    const forecastBefore = forecastFetchCount;
    const resetOk = await costsUi?.resetAllCosts();
    await new Promise((r) => setTimeout(r, 25));
    expect(resetOk).toBe(true);
    expect(forecastFetchCount).toBeGreaterThan(forecastBefore);
  });
});
