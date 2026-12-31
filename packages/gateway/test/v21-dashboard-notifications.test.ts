import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  HeadraceStore,
  NOTIFICATION_EVENT_KINDS,
  loadNotificationsConfig,
  saveNotificationsConfig,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderNotificationsScriptJs,
  renderNotificationsSectionHtml,
  renderNotificationsStylesCss,
} from "../src/dashboardNotifications.js";
import {
  type NotificationsService,
  createNotificationsService,
} from "../src/notificationsService.js";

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
  open: boolean;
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
  focus: () => void;
}

interface NotificationsUiHandle {
  loadNotifications: (opts?: {
    preserveActionOut?: boolean;
    syncSettingsInputs?: boolean;
  }) => Promise<boolean>;
  syncAdminState: () => void;
  clearNotificationsView: () => void;
}

const tempDirs: string[] = [];
const services: NotificationsService[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (services.length > 0) {
    const svc = services.pop();
    if (svc) await svc.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

function createNotificationsVm(
  mockFetch: (input: string | URL, init?: RequestInit) => Promise<unknown>,
  opts?: {
    poolAdminMode?: "open_loopback" | "admin_token" | "cli_only";
    adminToken?: string;
    authToken?: string;
    useFetchJsonSafe?: boolean;
  },
) {
  const sectionHtml = renderNotificationsSectionHtml();
  const scriptJs = renderNotificationsScriptJs();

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
      open: false,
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
      focus() {},
    };
    if (id) elements.set(id, node);
    return node;
  };

  // Hydrate initial inputs, selects, buttons, forms, details from sectionHtml
  const selectRe = /<select\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g;
  for (const m of sectionHtml.matchAll(selectRe)) {
    const selId = m[1] ?? "";
    const body = m[2] ?? "";
    const sel = makeEl("select", selId);
    let selectedValue = "";
    for (const om of body.matchAll(/<option\b([^>]*)>/g)) {
      const attrs = om[1] ?? "";
      const val = attrs.match(/\bvalue="([^"]*)"/)?.[1] ?? "";
      const opt = makeEl("option");
      opt.value = val;
      opt.textContent = val;
      sel.append(opt);
      if (/\bselected\b/.test(attrs)) selectedValue = val;
    }
    sel.value = selectedValue || (sel.options[0]?.value ?? "");
  }

  for (const m of sectionHtml.matchAll(/<input\b([^>]*)>/g)) {
    const attrs = m[1] ?? "";
    const id = attrs.match(/\bid="([^"]+)"/)?.[1] ?? "";
    if (!id) continue;
    const inp = makeEl("input", id);
    inp.type = attrs.match(/\btype="([^"]+)"/)?.[1] ?? "text";
    inp.value = attrs.match(/\bvalue="([^"]*)"/)?.[1] ?? "";
    inp.checked = /\bchecked\b/.test(attrs);
  }

  for (const m of sectionHtml.matchAll(/<(button|form|details)\b([^>]*)>/g)) {
    const tag = m[1] ?? "div";
    const attrs = m[2] ?? "";
    const id = attrs.match(/\bid="([^"]+)"/)?.[1] ?? "";
    if (!id) continue;
    const el = makeEl(tag, id);
    if (tag === "button") {
      el.type = attrs.match(/\btype="([^"]+)"/)?.[1] ?? "button";
    }
  }

  // Match initial inline hidden style for #notifications-admin-note and #notifications-action-out
  const adminNote = makeEl("div", "notifications-admin-note");
  adminNote.style.display = "none";
  const actionOut = makeEl("div", "notifications-action-out");
  actionOut.style.display = "none";

  const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);

  let poolAdminMode: "open_loopback" | "admin_token" | "cli_only" =
    opts?.poolAdminMode ?? "open_loopback";
  let gatewayAdminToken = opts?.adminToken ?? "";
  let gatewayAuthToken = opts?.authToken ?? "";
  let sessionSeq = 0;
  const authExpiredMessages: string[] = [];

  const canMutateAdmin = () =>
    poolAdminMode === "open_loopback" ||
    (poolAdminMode === "admin_token" && Boolean(gatewayAdminToken));

  const authHeaders = (base?: Record<string, string>, includeAdmin?: boolean) => {
    const out: Record<string, string> = { ...(base ?? {}) };
    if (gatewayAuthToken) {
      out.authorization = `Bearer ${gatewayAuthToken}`;
    }
    if (includeAdmin && gatewayAdminToken) {
      out["x-headrace-admin-token"] = gatewayAdminToken;
    }
    return out;
  };

  const sandbox: Record<string, unknown> = {
    document: {
      getElementById: getEl,
      createElement: (tag: string) => makeEl(tag),
    },
    fetch: mockFetch,
    authHeaders,
    canMutateAdmin,
    handleAuthExpired: (msg: string) => {
      authExpiredMessages.push(msg);
      sessionSeq += 1;
      gatewayAuthToken = "";
      gatewayAdminToken = "";
      poolAdminMode = "cli_only";
    },
    AbortController,
    URL,
    Headers,
    Map,
    Set,
    setTimeout,
    clearTimeout,
    console,
  };

  Object.defineProperty(sandbox, "poolAdminMode", {
    enumerable: true,
    configurable: true,
    get: () => poolAdminMode,
    set: (v: "open_loopback" | "admin_token" | "cli_only") => {
      poolAdminMode = v;
    },
  });

  Object.defineProperty(sandbox, "sessionSeq", {
    enumerable: true,
    configurable: true,
    get: () => sessionSeq,
    set: (v: number) => {
      sessionSeq = v;
    },
  });

  if (opts?.useFetchJsonSafe !== false) {
    sandbox.fetchJsonSafe = async (
      url: string,
      init?: RequestInit,
      includeAdmin?: boolean,
    ): Promise<{ ok: boolean; status: number; data: unknown; error: string | null }> => {
      try {
        const merged = { ...(init ?? {}) };
        merged.headers = authHeaders(
          (merged.headers as Record<string, string> | undefined) ?? {},
          includeAdmin === true,
        );
        const res = (await mockFetch(url, merged)) as {
          ok: boolean;
          status: number;
          json: () => Promise<unknown>;
        };
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          const errMsg =
            data &&
            typeof data === "object" &&
            typeof (data as { error?: unknown }).error === "string"
              ? (data as { error: string }).error
              : `Request failed (HTTP ${res.status})`;
          return { ok: false, status: res.status, data, error: errMsg };
        }
        if (data === null) {
          return {
            ok: false,
            status: res.status,
            data: null,
            error: `Invalid JSON response (HTTP ${res.status})`,
          };
        }
        return { ok: true, status: res.status, data, error: null };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          data: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };
  }

  const ctx = vm.createContext(sandbox);
  vm.runInContext(scriptJs, ctx);
  const ui = (ctx as unknown as { __headraceNotificationsUi: NotificationsUiHandle })
    .__headraceNotificationsUi;

  return {
    ctx,
    getEl,
    ui,
    authExpiredMessages,
    setAdminMode(mode: "open_loopback" | "admin_token" | "cli_only", token = "") {
      poolAdminMode = mode;
      gatewayAdminToken = token;
    },
    bumpSessionSeq() {
      sessionSeq += 1;
    },
  };
}

const SAMPLE_GET_PAYLOAD = {
  config: {
    schemaVersion: 1,
    enabled: true,
    rateLimitPerMinute: 12,
    defaultCooldownMinutes: 45,
    quietHoursUtc: {
      enabled: true,
      startHour: 23,
      endHour: 6,
      bypassCritical: true,
    },
    allowedWebhookHosts: ["hooks.slack.com"],
    rules: [
      {
        id: "slack-ops",
        enabled: true,
        channel: "webhook",
        events: ["low_quota_critical", "quota_exhausted", "auth_expired"],
        minSeverity: "critical",
        cooldownMinutes: 15,
        maskedWebhookUrl: "https://hooks.slack.com/[REDACTED_PATH]",
        webhookFormat: "slack_text",
        label: "Ops Slack Alerts",
      },
      {
        id: "macos-default",
        enabled: false,
        channel: "macos",
        events: ["low_quota_warning", "guardrail_soft_budget"],
        minSeverity: "warning",
        label: "Desktop Warnings",
      },
    ],
    updatedAt: "2026-12-30T09:00:00.000Z",
  },
  recentDeliveries: [
    {
      id: "notif-aaa111",
      timestamp: "2026-12-30T09:15:00.000Z",
      ruleId: "slack-ops",
      channel: "webhook",
      eventType: "low_quota_critical",
      severity: "critical",
      episodeKey: "acct-1:weekly",
      outcome: "sent",
      maskedWebhookUrl: "https://hooks.slack.com/[REDACTED_PATH]",
      httpStatus: 200,
      title: "Headrace · Quota Critical",
    },
    {
      id: "notif-bbb222",
      timestamp: "2026-12-30T09:10:00.000Z",
      ruleId: "macos-default",
      channel: "macos",
      eventType: "low_quota_warning",
      severity: "warning",
      episodeKey: "acct-1:daily",
      outcome: "suppressed_quiet_hours",
      reason: "Suppressed by UTC quiet hours.",
      title: "Headrace · Quota Warning",
    },
  ],
  summary: {
    enabled: true,
    ruleCount: 2,
    enabledRuleCount: 1,
    sent24h: 3,
    suppressed24h: 2,
    failed24h: 0,
    legacyEnvActive: false,
  },
};

describe("v2.1.0 Pillar 1B Gateway: dashboardNotifications.ts Notification Rules Manager UI", () => {
  it("contains ZERO forbidden DOM/JS APIs, zero webhook URL inputs, mobile CSS, canonical events, and compiles cleanly", () => {
    const css = renderNotificationsStylesCss();
    const html = renderNotificationsSectionHtml();
    const js = renderNotificationsScriptJs();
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
      expect(combined, `dashboardNotifications.ts must not contain '${token}'`).not.toContain(
        token,
      );
    }

    // Zero new keyboard shortcuts
    expect(js).not.toContain("keydown");

    // Required root & control IDs
    const requiredIds = [
      "notifications-manager-section",
      "notifications-status-badge",
      "notifications-refresh-btn",
      "notifications-admin-note",
      "notifications-kpis",
      "notifications-settings-form",
      "notif-global-enabled",
      "notif-rate-limit",
      "notif-default-cooldown",
      "notif-quiet-enabled",
      "notif-quiet-start",
      "notif-quiet-end",
      "notif-quiet-bypass-critical",
      "notif-hosts-list",
      "notif-host-input",
      "notif-host-add-btn",
      "notif-save-settings-btn",
      "notifications-rules-wrap",
      "notif-add-macos-box",
      "notif-new-id",
      "notif-new-label",
      "notif-new-severity",
      "notif-new-cooldown",
      "notif-add-macos-btn",
      "notifications-deliveries-wrap",
      "notifications-action-out",
    ];
    for (const id of requiredIds) {
      expect(html, `missing id="${id}"`).toContain(`id="${id}"`);
    }

    // All canonical NOTIFICATION_EVENT_KINDS rendered as checkboxes
    for (const kind of NOTIFICATION_EVENT_KINDS) {
      expect(html).toContain(`id="notif-event-${kind}"`);
      expect(html).toContain(`value="${kind}"`);
    }

    // Zero-secret webhook boundary: ZERO webhook URL input fields anywhere in HTML; explicit CLI-only note inside <details id="notif-add-macos-box">
    expect(html).not.toMatch(/<input[^>]*webhook[^>]*url/i);
    expect(html).not.toContain('type="url"');
    const detailsBody =
      html.match(/<details[^>]*id="notif-add-macos-box"[^>]*>([\s\S]*?)<\/details>/)?.[1] ?? "";
    expect(detailsBody).toContain("CLI-only");
    expect(detailsBody).toContain("headrace notify add");

    // CSS prefix, :root tokens, empty KPI hide rule, mobile responsive <= 720px
    expect(css).toContain(".notif-head");
    expect(css).toContain(".notif-table");
    expect(css).toContain("#notifications-kpis:empty");
    expect(css).toContain("var(--surface-2)");
    expect(css).toContain("var(--border)");
    expect(css).toMatch(
      /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?#notif-host-input[\s\S]*?width:\s*100%/,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.notif-kpis\s*\{\s*grid-template-columns:\s*1fr;/,
    );

    // JS compiles cleanly with vm.Script
    expect(() => new vm.Script(js)).not.toThrow();
  });

  it("loads notifications, renders KPIs, settings, rules (masked webhook only), deliveries, scrubs XSS/ANSI/PII, and drops prototype rule IDs", async () => {
    const rawLeakSecret = [
      "https://hooks.slack.com/services",
      "T00001",
      "B00002",
      "SECRETTOKEN999",
    ].join("/");
    const syntheticApiKey = ["sk", "proj", "notif9876543210abcdef"].join("-");
    const xssCanary = "<img src=x onerror=alert(1)>";

    const poisonedPayload = {
      ...SAMPLE_GET_PAYLOAD,
      config: {
        ...SAMPLE_GET_PAYLOAD.config,
        rules: [
          {
            ...SAMPLE_GET_PAYLOAD.config.rules[0],
            // Even if a buggy server sent raw webhookUrl, UI must NEVER read/render/keep it
            webhookUrl: rawLeakSecret,
            label: `Ops \x9b31mSlack\x9b0m ${xssCanary}`,
          },
          SAMPLE_GET_PAYLOAD.config.rules[1],
          {
            id: "__proto__",
            enabled: true,
            channel: "macos",
            events: ["test"],
            minSeverity: "info",
          },
          {
            id: "constructor",
            enabled: true,
            channel: "macos",
            events: ["test"],
            minSeverity: "info",
          },
          {
            id: "prototype",
            enabled: true,
            channel: "macos",
            events: ["test"],
            minSeverity: "info",
          },
        ],
      },
      recentDeliveries: [
        ...SAMPLE_GET_PAYLOAD.recentDeliveries,
        {
          id: "notif-ccc333",
          timestamp: "2026-12-30T09:05:00.000Z",
          ruleId: "slack-ops",
          channel: "webhook",
          eventType: "test",
          severity: "info",
          episodeKey: "test:slack-ops",
          outcome: "failed",
          maskedWebhookUrl: "https://hooks.slack.com/[REDACTED_PATH]",
          reason: `Failed ${rawLeakSecret} /Users/alice/vault alice@example.com ${syntheticApiKey} \x9d0;hidden\x07`,
          title: "Headrace · Test Notification",
        },
      ],
    };

    const vmHarness = createNotificationsVm(async (input) => {
      if (String(input) === "/api/notifications") {
        return okJson(poisonedPayload);
      }
      return okJson({ error: "Not found" }, 404);
    });

    const loaded = await vmHarness.ui.loadNotifications();
    expect(loaded).toBe(true);

    // Status badge & 5 KPIs
    expect(vmHarness.getEl("notifications-status-badge").textContent).toContain(
      "enabled · 1/2 rules",
    );
    const kpis = vmHarness.getEl("notifications-kpis");
    expect(kpis.children).toHaveLength(5);
    const kpiText = collectText(kpis);
    expect(kpiText).toContain("Status");
    expect(kpiText).toContain("ENABLED");
    expect(kpiText).toContain("Enabled Rules");
    expect(kpiText).toContain("1 / 2");
    expect(kpiText).toContain("Sent (24h)");
    expect(kpiText).toContain("Suppressed (24h)");
    expect(kpiText).toContain("Failed (24h)");

    // Settings form hydrated from config
    expect(vmHarness.getEl("notif-global-enabled").checked).toBe(true);
    expect(vmHarness.getEl("notif-rate-limit").value).toBe("12");
    expect(vmHarness.getEl("notif-default-cooldown").value).toBe("45");
    expect(vmHarness.getEl("notif-quiet-enabled").checked).toBe(true);
    expect(vmHarness.getEl("notif-quiet-start").value).toBe("23");
    expect(vmHarness.getEl("notif-quiet-end").value).toBe("6");
    expect(vmHarness.getEl("notif-quiet-bypass-critical").checked).toBe(true);
    expect(collectText(vmHarness.getEl("notif-hosts-list"))).toContain("hooks.slack.com");

    // Rules table shows ONLY maskedWebhookUrl + webhookFormat, ZERO raw webhook secret, ZERO prototype IDs, XSS as textContent only
    const rulesWrap = vmHarness.getEl("notifications-rules-wrap");
    const rulesText = collectText(rulesWrap);
    expect(rulesText).toContain("slack-ops");
    expect(rulesText).toContain("https://hooks.slack.com/[REDACTED_PATH]");
    expect(rulesText).toContain("slack_text");
    expect(rulesText).toContain("macos-default");
    expect(rulesText).toContain("macOS Notification Center");
    expect(rulesText).toContain(xssCanary);
    expect(collectTags(rulesWrap)).not.toContain("img");
    expect(rulesText).not.toContain("SECRETTOKEN999");
    expect(rulesText).not.toContain("T00001");
    expect(rulesText).not.toContain("__proto__");
    expect(rulesText).not.toContain("constructor");
    expect(rulesText).not.toContain("prototype");
    expect(rulesText).not.toContain("\x9b");

    // Recent deliveries scrubbed of raw webhook path, paths, emails, secrets, C1 OSC
    const deliveriesWrap = vmHarness.getEl("notifications-deliveries-wrap");
    const delivText = collectText(deliveriesWrap);
    expect(delivText).toContain("low_quota_critical");
    expect(delivText).toContain("suppressed_quiet_hours");
    expect(delivText).toContain("HTTP 200");
    expect(delivText).not.toContain("SECRETTOKEN999");
    expect(delivText).not.toContain("/Users/alice");
    expect(delivText).not.toContain("alice@example.com");
    expect(delivText).not.toContain(syntheticApiKey);
    expect(delivText).not.toContain("hidden");
  });

  it("enforces admin gating across cli_only, admin_token locked, and admin_token unlocked states", async () => {
    const mutationCalls: Array<{ method: string; url: string; adminHeader: string | null }> = [];
    const syntheticAdminTok = ["adm", "tok", "9988776655443322"].join("-");

    const vmHarness = createNotificationsVm(
      async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        const hdrs = new Headers(init?.headers);
        if (method !== "GET") {
          mutationCalls.push({
            method,
            url,
            adminHeader: hdrs.get("x-headrace-admin-token"),
          });
        }
        if (url === "/api/notifications" && method === "GET") {
          return okJson(SAMPLE_GET_PAYLOAD);
        }
        if (url === "/api/notifications" && method === "PUT") {
          return okJson({
            config: SAMPLE_GET_PAYLOAD.config,
            summary: SAMPLE_GET_PAYLOAD.summary,
          });
        }
        return okJson({ error: "Not found" }, 404);
      },
      { poolAdminMode: "cli_only" },
    );

    await vmHarness.ui.loadNotifications();

    // 1. cli_only mode: read-only banner shown, all mutating buttons disabled, clicks blocked
    const note = vmHarness.getEl("notifications-admin-note");
    expect(note.style.display).toBe("block");
    expect(note.textContent).toContain("cli_only");
    expect(vmHarness.getEl("notif-save-settings-btn").disabled).toBe(true);
    expect(vmHarness.getEl("notif-host-add-btn").disabled).toBe(true);
    expect(vmHarness.getEl("notif-add-macos-btn").disabled).toBe(true);

    const rulesWrap = vmHarness.getEl("notifications-rules-wrap");
    const ruleBtns = findButtons(rulesWrap, () => true);
    expect(ruleBtns.length).toBeGreaterThanOrEqual(8);
    for (const btn of ruleBtns) {
      expect(btn.disabled).toBe(true);
    }

    // Attempt direct click while locked -> zero HTTP mutations
    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    ruleBtns[0]?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 15));
    expect(mutationCalls).toHaveLength(0);
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "Admin authorization",
    );

    // 2. admin_token locked (no token yet)
    vmHarness.setAdminMode("admin_token", "");
    vmHarness.ui.syncAdminState();
    expect(note.style.display).toBe("block");
    expect(note.textContent).toContain("X-Headrace-Admin-Token");
    expect(vmHarness.getEl("notif-save-settings-btn").disabled).toBe(true);
    expect(vmHarness.getEl("notif-add-macos-btn").disabled).toBe(true);

    // 3. admin_token unlocked -> note hidden, controls enabled, admin header sent on PUT
    vmHarness.setAdminMode("admin_token", syntheticAdminTok);
    vmHarness.ui.syncAdminState();
    expect(note.style.display).toBe("none");
    expect(vmHarness.getEl("notif-save-settings-btn").disabled).toBe(false);
    expect(vmHarness.getEl("notif-host-add-btn").disabled).toBe(false);
    expect(vmHarness.getEl("notif-add-macos-btn").disabled).toBe(false);
    for (const btn of findButtons(rulesWrap, () => true)) {
      expect(btn.disabled).toBe(false);
    }

    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    expect(mutationCalls).toHaveLength(1);
    expect(mutationCalls[0]?.method).toBe("PUT");
    expect(mutationCalls[0]?.adminHeader).toBe(syntheticAdminTok);
  });

  it("preserves maskedWebhookUrl with ZERO raw webhookUrl across toggle, settings save, macOS creation, dry-run, and delete against real NotificationsService", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v21-notif-ui-"));
    tempDirs.push(tmpDir);
    const store = new HeadraceStore(tmpDir);
    store.initDirs();

    const secretSegment = ["T99999", "B88888", "SecretPathTokenXYZ"].join("/");
    const realWebhookUrl = `https://hooks.slack.com/services/${secretSegment}`;

    await saveNotificationsConfig(
      store,
      {
        enabled: true,
        rateLimitPerMinute: 10,
        defaultCooldownMinutes: 30,
        allowedWebhookHosts: ["hooks.slack.com"],
        rules: [
          {
            id: "slack-ops",
            enabled: true,
            channel: "webhook",
            events: ["low_quota_critical", "quota_exhausted"],
            minSeverity: "critical",
            webhookUrl: realWebhookUrl,
            webhookFormat: "slack_text",
            label: "Ops Slack",
          },
        ],
      },
      { mode: "replace", homeDir: tmpDir },
    );

    const svc = createNotificationsService({
      store,
      homeDir: tmpDir,
      platform: "darwin",
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      execFileImpl: (_file, _args, _opts, cb) => cb(null, "", ""),
    });
    services.push(svc);

    const putBodies: Array<Record<string, unknown>> = [];
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const sendJson = (
        response: http.ServerResponse,
        statusCode: number,
        body: unknown,
        extraHeaders?: Record<string, string>,
      ) => {
        const serialized = JSON.stringify(body);
        response.writeHead(statusCode, {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(serialized),
          ...extraHeaders,
        });
        response.end(serialized);
      };
      const readJsonBody = async (request: http.IncomingMessage) => {
        const chunks: Buffer[] = [];
        for await (const c of request) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        }
        const txt = Buffer.concat(chunks).toString("utf8").trim();
        const parsed = txt ? (JSON.parse(txt) as Record<string, unknown>) : {};
        if ((request.method ?? "").toUpperCase() === "PUT") {
          putBodies.push(parsed);
        }
        return parsed;
      };
      const handled = await svc.handleHttpRequest(req, res, url, {
        sendJson,
        readJsonBody,
        assertAdminAuthorized: () => {},
      });
      if (!handled) {
        sendJson(res, 404, { error: "Not found" });
      }
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    servers.push(srv);
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const vmHarness = createNotificationsVm(
      (input, init) => fetch(`${baseUrl}${String(input)}`, init),
      { poolAdminMode: "open_loopback" },
    );

    const waitFor = async (predicate: () => boolean, timeoutMs = 2_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    // 1. Load notifications -> masked URL shown, ZERO raw secret anywhere in DOM
    expect(await vmHarness.ui.loadNotifications()).toBe(true);
    const rulesWrap = vmHarness.getEl("notifications-rules-wrap");
    expect(collectText(rulesWrap)).toContain("https://hooks.slack.com/[REDACTED_PATH]");
    expect(collectText(rulesWrap)).not.toContain("SecretPathTokenXYZ");

    // 2. Toggle webhook rule disabled -> PUT sends maskedWebhookUrl, ZERO webhookUrl, server preserves raw secret!
    const toggleBtn = findButtons(
      rulesWrap,
      (b) =>
        b.attrs["data-notif-action"] === "toggle" && b.attrs["data-notif-rule-id"] === "slack-ops",
    )[0];
    expect(toggleBtn).toBeDefined();
    toggleBtn?.listeners.click?.[0]?.({});
    await waitFor(() =>
      vmHarness
        .getEl("notifications-action-out")
        .textContent.includes("Notification rule 'slack-ops' disabled"),
    );

    expect(putBodies).toHaveLength(1);
    const togglePutJson = JSON.stringify(putBodies[0]);
    expect(togglePutJson).toContain('"maskedWebhookUrl":"https://hooks.slack.com/[REDACTED_PATH]"');
    expect(togglePutJson).not.toContain("webhookUrl");
    expect(togglePutJson).not.toContain("SecretPathTokenXYZ");

    const afterToggleDisk = loadNotificationsConfig(store, tmpDir);
    expect(afterToggleDisk.rules[0]?.enabled).toBe(false);
    expect(afterToggleDisk.rules[0]?.webhookUrl).toBe(realWebhookUrl);

    // 3. Add a macOS desktop rule via #notif-add-macos-box
    vmHarness.getEl("notif-new-id").value = "macos-urgent";
    vmHarness.getEl("notif-new-label").value = "Urgent Desktop";
    vmHarness.getEl("notif-new-severity").value = "critical";
    vmHarness.getEl("notif-new-cooldown").value = "15";
    vmHarness.getEl("notif-event-quota_exhausted").checked = true;
    vmHarness.getEl("notif-add-macos-btn").listeners.click?.[0]?.({});
    await waitFor(() =>
      vmHarness
        .getEl("notifications-action-out")
        .textContent.includes("Added macOS notification rule 'macos-urgent'"),
    );

    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "Added macOS notification rule 'macos-urgent'",
    );
    expect(vmHarness.getEl("notif-new-id").value).toBe("");
    const afterAddDisk = loadNotificationsConfig(store, tmpDir);
    expect(afterAddDisk.rules).toHaveLength(2);
    expect(afterAddDisk.rules.find((r) => r.id === "slack-ops")?.webhookUrl).toBe(realWebhookUrl);
    const macRule = afterAddDisk.rules.find((r) => r.id === "macos-urgent");
    expect(macRule?.channel).toBe("macos");
    expect(macRule?.cooldownMinutes).toBe(15);
    expect(macRule?.minSeverity).toBe("critical");

    // 4. Add allowed host & save global settings -> webhook secret still preserved!
    vmHarness.getEl("notif-host-input").value = "Hooks.Discord.Com";
    vmHarness.getEl("notif-host-add-btn").listeners.click?.[0]?.({});
    expect(collectText(vmHarness.getEl("notif-hosts-list"))).toContain("hooks.discord.com");

    vmHarness.getEl("notif-rate-limit").value = "15";
    vmHarness.getEl("notif-default-cooldown").value = "20";
    vmHarness.getEl("notif-quiet-enabled").checked = true;
    vmHarness.getEl("notif-quiet-start").value = "22";
    vmHarness.getEl("notif-quiet-end").value = "6";
    vmHarness.getEl("notif-quiet-bypass-critical").checked = true;
    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    await waitFor(
      () =>
        loadNotificationsConfig(store, tmpDir).rateLimitPerMinute === 15 &&
        !vmHarness.getEl("notif-save-settings-btn").disabled,
    );

    const afterSettingsDisk = loadNotificationsConfig(store, tmpDir);
    expect(afterSettingsDisk.rateLimitPerMinute).toBe(15);
    expect(afterSettingsDisk.defaultCooldownMinutes).toBe(20);
    expect(afterSettingsDisk.allowedWebhookHosts).toEqual(["hooks.slack.com", "hooks.discord.com"]);
    expect(afterSettingsDisk.quietHoursUtc).toEqual({
      enabled: true,
      startHour: 22,
      endHour: 6,
      bypassCritical: true,
    });
    expect(afterSettingsDisk.rules.find((r) => r.id === "slack-ops")?.webhookUrl).toBe(
      realWebhookUrl,
    );

    // 5. Dry-run test on webhook rule & Live test on macOS rule
    const dryBtn = findButtons(
      rulesWrap,
      (b) =>
        b.attrs["data-notif-action"] === "test-dry" &&
        b.attrs["data-notif-rule-id"] === "slack-ops",
    )[0];
    dryBtn?.listeners.click?.[0]?.({});
    await waitFor(() =>
      vmHarness.getEl("notifications-action-out").textContent.includes("Dry-run test 'slack-ops'"),
    );
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "Dry-run test 'slack-ops'",
    );
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain("outcome=dry_run");
    expect(vmHarness.getEl("notifications-action-out").textContent).not.toContain(
      "SecretPathTokenXYZ",
    );

    const liveBtn = findButtons(
      rulesWrap,
      (b) =>
        b.attrs["data-notif-action"] === "test-live" &&
        b.attrs["data-notif-rule-id"] === "macos-urgent",
    )[0];
    liveBtn?.listeners.click?.[0]?.({});
    await waitFor(
      () =>
        vmHarness
          .getEl("notifications-action-out")
          .textContent.includes("Live test 'macos-urgent'") &&
        collectText(vmHarness.getEl("notifications-deliveries-wrap")).includes("macos-urgent"),
    );
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "Live test 'macos-urgent'",
    );
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain("outcome=sent");
    expect(collectText(vmHarness.getEl("notifications-deliveries-wrap"))).toContain("macos-urgent");

    // 6. Delete macOS rule -> webhook rule & secret remain completely intact!
    const delBtn = findButtons(
      rulesWrap,
      (b) =>
        b.attrs["data-notif-action"] === "delete" &&
        b.attrs["data-notif-rule-id"] === "macos-urgent",
    )[0];
    delBtn?.listeners.click?.[0]?.({});
    await waitFor(() =>
      vmHarness
        .getEl("notifications-action-out")
        .textContent.includes("Deleted notification rule 'macos-urgent'"),
    );

    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "Deleted notification rule 'macos-urgent'",
    );
    const afterDeleteDisk = loadNotificationsConfig(store, tmpDir);
    expect(afterDeleteDisk.rules).toHaveLength(1);
    expect(afterDeleteDisk.rules[0]?.id).toBe("slack-ops");
    expect(afterDeleteDisk.rules[0]?.webhookUrl).toBe(realWebhookUrl);

    // Every single PUT body across the entire session carried ZERO raw webhookUrl
    for (const body of putBodies) {
      const text = JSON.stringify(body);
      expect(text).not.toContain("webhookUrl");
      expect(text).not.toContain("SecretPathTokenXYZ");
    }
  });

  it("validates bare host allowlist entries (rejects schemes/paths/ports/secrets/IPs/internal) and removes hosts cleanly", async () => {
    const putPayloads: Array<Record<string, unknown>> = [];
    const vmHarness = createNotificationsVm(async (input, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (String(input) === "/api/notifications" && method === "GET") {
        return okJson(SAMPLE_GET_PAYLOAD);
      }
      if (String(input) === "/api/notifications" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        putPayloads.push(body);
        return okJson({
          config: { ...SAMPLE_GET_PAYLOAD.config, allowedWebhookHosts: body.allowedWebhookHosts },
          summary: SAMPLE_GET_PAYLOAD.summary,
        });
      }
      return okJson({ error: "Not found" }, 404);
    });

    await vmHarness.ui.loadNotifications();

    const badHosts = [
      "https://hooks.discord.com",
      "hooks.discord.com/api/webhooks/123",
      "hooks.discord.com:443",
      "*.slack.com",
      "user@hooks.slack.com",
      "127.0.0.1",
      "localhost",
      "10.0.0.1",
      "0x7f000001",
      "metadata.google.internal",
      "printer.local",
      "intranet",
      "__proto__",
      ["sk", "live", "secret123456.example.com"].join("_"),
    ];

    for (const bad of badHosts) {
      vmHarness.getEl("notif-host-input").value = bad;
      vmHarness.getEl("notif-host-add-btn").listeners.click?.[0]?.({});
      expect(collectText(vmHarness.getEl("notif-hosts-list"))).not.toContain(bad.toLowerCase());
      expect(vmHarness.getEl("notifications-action-out").style.display).toBe("block");
    }

    // Valid bare hostname succeeds & normalizes case
    vmHarness.getEl("notif-host-input").value = "Events.PagerDuty.Com";
    vmHarness.getEl("notif-host-add-btn").listeners.click?.[0]?.({});
    expect(vmHarness.getEl("notif-host-input").value).toBe("");
    expect(collectText(vmHarness.getEl("notif-hosts-list"))).toContain("events.pagerduty.com");

    // Duplicate rejected
    vmHarness.getEl("notif-host-input").value = "events.pagerduty.com";
    vmHarness.getEl("notif-host-add-btn").listeners.click?.[0]?.({});
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "already in the allowlist",
    );

    // Remove newly added host via chip Remove button
    const rmBtn = findButtons(
      vmHarness.getEl("notif-hosts-list"),
      (b) =>
        b.attrs["data-notif-action"] === "remove-host" &&
        b.attrs["data-notif-host"] === "events.pagerduty.com",
    )[0];
    expect(rmBtn).toBeDefined();
    rmBtn?.listeners.click?.[0]?.({});
    expect(collectText(vmHarness.getEl("notif-hosts-list"))).not.toContain("events.pagerduty.com");

    // Reject prototype / invalid / duplicate rule IDs and empty event list in macOS creator
    for (const badId of ["__proto__", "constructor", "prototype", "BAD_UPPER", "a", "slack-ops"]) {
      vmHarness.getEl("notif-new-id").value = badId;
      vmHarness.getEl("notif-add-macos-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(putPayloads).toHaveLength(0);

    // Reject empty selected events
    vmHarness.getEl("notif-new-id").value = "macos-empty-ev";
    for (const kind of NOTIFICATION_EVENT_KINDS) {
      vmHarness.getEl(`notif-event-${kind}`).checked = false;
    }
    vmHarness.getEl("notif-add-macos-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 5));
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "Select at least one notification event kind",
    );
    expect(putPayloads).toHaveLength(0);

    // Reject out-of-range settings inputs without sending PUT
    vmHarness.getEl("notif-rate-limit").value = "99";
    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 5));
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain("1..30");
    expect(putPayloads).toHaveLength(0);
  });

  it("handles 400, 401, 403, and 503 error recovery with scrubbed messages, syncAdminState, and handleAuthExpired", async () => {
    let putStatus = 200;
    let testStatus = 200;
    let getStatus = 200;
    const leakSecret = ["ghp", "notiferrorsecret987654"].join("_");
    const rawUrlLeak = ["https://hooks.slack.com/services", "T11", "B22", "SECRET888"].join("/");

    const vmHarness = createNotificationsVm(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/notifications" && method === "GET") {
        if (getStatus === 401) return okJson({ error: "Unauthorized" }, 401);
        if (getStatus === 503) return okJson({ error: "Service unavailable" }, 503);
        return okJson(SAMPLE_GET_PAYLOAD);
      }
      if (url === "/api/notifications" && method === "PUT") {
        if (putStatus === 400) {
          return okJson(
            { error: `Invalid patch at /Users/alice/cfg ${rawUrlLeak} ${leakSecret}` },
            400,
          );
        }
        if (putStatus === 403) {
          return okJson({ error: `Forbidden for alice@example.com ${leakSecret}` }, 403);
        }
        if (putStatus === 401) {
          return okJson({ error: "Token expired" }, 401);
        }
        return okJson({
          config: SAMPLE_GET_PAYLOAD.config,
          summary: SAMPLE_GET_PAYLOAD.summary,
        });
      }
      if (url === "/api/notifications/test" && method === "POST") {
        if (testStatus === 403) {
          return okJson({ error: `Admin token required ${leakSecret}` }, 403);
        }
        if (testStatus === 401) {
          return okJson({ error: "Unauthorized" }, 401);
        }
        return okJson({
          dryRun: true,
          deliveredCount: 0,
          failedCount: 0,
          suppressedCount: 0,
          receipt: { outcome: "dry_run", reason: "ok" },
        });
      }
      return okJson({ error: "Not found" }, 404);
    });

    await vmHarness.ui.loadNotifications();

    // 1. 400 validation error -> scrubbed message, controls re-enabled cleanly
    putStatus = 400;
    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    const err400Text = vmHarness.getEl("notifications-action-out").textContent;
    expect(err400Text).toContain("Invalid patch");
    expect(err400Text).not.toContain("/Users/alice");
    expect(err400Text).not.toContain("SECRET888");
    expect(err400Text).not.toContain(leakSecret);
    expect(vmHarness.getEl("notif-save-settings-btn").disabled).toBe(false);

    // 2. 403 on PUT -> scrubbed message + syncAdminState() invoked
    putStatus = 403;
    vmHarness.setAdminMode("admin_token", "valid-for-click");
    vmHarness.ui.syncAdminState();
    const saveClick = vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0];
    // Simulate token expiring right before response so syncAdminState reflects locked mode
    const putPromise = Promise.resolve().then(() => {
      saveClick?.({ preventDefault() {} });
    });
    vmHarness.setAdminMode("admin_token", "");
    await putPromise;
    await new Promise((r) => setTimeout(r, 20));
    expect(vmHarness.getEl("notifications-admin-note").style.display).toBe("block");

    // 403 on POST test -> scrubbed message + syncAdminState()
    vmHarness.setAdminMode("open_loopback");
    vmHarness.ui.syncAdminState();
    testStatus = 403;
    const dryBtn = findButtons(
      vmHarness.getEl("notifications-rules-wrap"),
      (b) =>
        b.attrs["data-notif-action"] === "test-dry" &&
        b.attrs["data-notif-rule-id"] === "slack-ops",
    )[0];
    dryBtn?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    const err403Text = vmHarness.getEl("notifications-action-out").textContent;
    expect(err403Text).toContain("Admin token required");
    expect(err403Text).not.toContain(leakSecret);
    expect(dryBtn?.disabled).toBe(false);

    // 3. 401 on POST test -> handleAuthExpired invoked
    testStatus = 401;
    dryBtn?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    expect(vmHarness.authExpiredMessages.length).toBeGreaterThanOrEqual(1);

    // 4. 503 on GET -> degraded unavailable state and blocks addMacOsRule so server rules cannot be wiped
    vmHarness.setAdminMode("open_loopback");
    vmHarness.ui.syncAdminState();
    getStatus = 503;
    expect(await vmHarness.ui.loadNotifications()).toBe(false);
    expect(vmHarness.getEl("notifications-status-badge").textContent).toBe("unavailable");
    vmHarness.getEl("notif-new-id").value = "macos-while-down";
    vmHarness.getEl("notif-add-macos-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 15));
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "Load current notification rules first",
    );

    // 5. 401 on GET -> handleAuthExpired invoked
    const expiredBefore = vmHarness.authExpiredMessages.length;
    getStatus = 401;
    expect(await vmHarness.ui.loadNotifications()).toBe(false);
    expect(vmHarness.authExpiredMessages.length).toBe(expiredBefore + 1);

    // 6. Refresh button click & form submit event wiring
    getStatus = 200;
    putStatus = 200;
    vmHarness.setAdminMode("open_loopback");
    vmHarness.ui.syncAdminState();
    vmHarness.getEl("notifications-refresh-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 25));
    expect(vmHarness.getEl("notifications-status-badge").textContent).toContain(
      "enabled · 1/2 rules",
    );

    let formPrevented = false;
    vmHarness.getEl("notifications-settings-form").listeners.submit?.[0]?.({
      preventDefault() {
        formPrevented = true;
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(formPrevented).toBe(true);
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "Saved notification settings",
    );

    // 7. 403 on add macOS rule -> scrubbed error + syncAdminState()
    putStatus = 403;
    vmHarness.getEl("notif-new-id").value = "macos-forbidden";
    vmHarness.getEl("notif-add-macos-btn").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 25));
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain("Forbidden");
    expect(vmHarness.getEl("notifications-action-out").textContent).not.toContain(leakSecret);
    expect(vmHarness.getEl("notifications-action-out").textContent).not.toContain(
      "alice@example.com",
    );
  });

  it("enforces per-rule busyRuleIds isolation, monotonic loadSeq, and clearNotificationsView() abort & race safety", async () => {
    const heldGets: Array<{ signal?: AbortSignal; resolve: (v: unknown) => void }> = [];
    const heldTests: Array<{
      ruleId: string;
      signal?: AbortSignal;
      resolve: (v: unknown) => void;
    }> = [];
    let holdGet = false;
    let holdTest = false;

    const vmHarness = createNotificationsVm(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/notifications" && method === "GET") {
        if (holdGet) {
          return new Promise((resolve) => {
            heldGets.push({ signal: init?.signal ?? undefined, resolve });
          });
        }
        return okJson(SAMPLE_GET_PAYLOAD);
      }
      if (url === "/api/notifications/test" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { ruleId?: string };
        if (holdTest) {
          return new Promise((resolve) => {
            heldTests.push({
              ruleId: body.ruleId ?? "",
              signal: init?.signal ?? undefined,
              resolve,
            });
          });
        }
        return okJson({
          dryRun: true,
          deliveredCount: 0,
          failedCount: 0,
          suppressedCount: 0,
          receipt: { outcome: "dry_run", reason: "ok" },
        });
      }
      return okJson({ error: "Not found" }, 404);
    });

    await vmHarness.ui.loadNotifications();

    // 1. Per-rule busyRuleIds: holding Dry-Run on slack-ops disables slack-ops buttons ONLY, leaving macos-default enabled!
    holdTest = true;
    const rulesWrap = vmHarness.getEl("notifications-rules-wrap");
    const slackDry = findButtons(
      rulesWrap,
      (b) =>
        b.attrs["data-notif-action"] === "test-dry" &&
        b.attrs["data-notif-rule-id"] === "slack-ops",
    )[0];
    const slackLive = findButtons(
      rulesWrap,
      (b) =>
        b.attrs["data-notif-action"] === "test-live" &&
        b.attrs["data-notif-rule-id"] === "slack-ops",
    )[0];
    const macDry = findButtons(
      rulesWrap,
      (b) =>
        b.attrs["data-notif-action"] === "test-dry" &&
        b.attrs["data-notif-rule-id"] === "macos-default",
    )[0];

    slackDry?.listeners.click?.[0]?.({});
    expect(heldTests).toHaveLength(1);
    expect(slackDry?.disabled).toBe(true);
    expect(slackLive?.disabled).toBe(true);
    expect(macDry?.disabled).toBe(false);

    // 2. Rapid loadNotifications race: second load aborts first & late first response cannot clobber second
    holdGet = true;
    const slowLoad1 = vmHarness.ui.loadNotifications();
    expect(heldGets).toHaveLength(1);
    expect(heldGets[0]?.signal?.aborted).toBe(false);

    holdGet = false;
    const fastLoad2 = await vmHarness.ui.loadNotifications();
    expect(fastLoad2).toBe(true);
    expect(heldGets[0]?.signal?.aborted).toBe(true);

    // Late resolution of first load with stale disabled payload MUST be ignored
    heldGets[0]?.resolve(
      okJson({
        ...SAMPLE_GET_PAYLOAD,
        config: { ...SAMPLE_GET_PAYLOAD.config, enabled: false, rules: [] },
        summary: {
          ...SAMPLE_GET_PAYLOAD.summary,
          enabled: false,
          ruleCount: 0,
          enabledRuleCount: 0,
        },
      }),
    );
    expect(await slowLoad1).toBe(false);
    expect(vmHarness.getEl("notifications-status-badge").textContent).toContain(
      "enabled · 1/2 rules",
    );

    // 3. clearNotificationsView() aborts in-flight load & action fetches, wipes DOM/state, ignores late responses
    holdGet = true;
    vmHarness.getEl("notif-host-input").value = "draft.example.com";
    vmHarness.getEl("notif-new-id").value = "draft-rule";
    vmHarness.getEl("notif-add-macos-box").open = true;

    const heldLoadBeforeClear = vmHarness.ui.loadNotifications();
    const lastHeldGet = heldGets[heldGets.length - 1];
    expect(lastHeldGet?.signal?.aborted).toBe(false);
    expect(heldTests[0]?.signal?.aborted).toBe(false);

    vmHarness.ui.clearNotificationsView();

    expect(lastHeldGet?.signal?.aborted).toBe(true);
    expect(heldTests[0]?.signal?.aborted).toBe(true);
    expect(vmHarness.getEl("notifications-status-badge").textContent).toBe("locked");
    expect(vmHarness.getEl("notifications-kpis").children).toHaveLength(0);
    expect(vmHarness.getEl("notifications-rules-wrap").children).toHaveLength(0);
    expect(vmHarness.getEl("notifications-deliveries-wrap").children).toHaveLength(0);
    expect(vmHarness.getEl("notif-hosts-list").children).toHaveLength(0);
    expect(vmHarness.getEl("notifications-action-out").style.display).toBe("none");
    expect(vmHarness.getEl("notif-host-input").value).toBe("");
    expect(vmHarness.getEl("notif-new-id").value).toBe("");
    expect(vmHarness.getEl("notif-add-macos-box").open).toBe(false);

    // Late resolutions AFTER clearNotificationsView() MUST NOT repopulate DOM or action-out!
    lastHeldGet?.resolve(okJson(SAMPLE_GET_PAYLOAD));
    heldTests[0]?.resolve(
      okJson({
        dryRun: true,
        deliveredCount: 0,
        failedCount: 0,
        suppressedCount: 0,
        receipt: { outcome: "dry_run", reason: "stale" },
      }),
    );
    expect(await heldLoadBeforeClear).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(vmHarness.getEl("notifications-status-badge").textContent).toBe("locked");
    expect(vmHarness.getEl("notifications-kpis").children).toHaveLength(0);
    expect(vmHarness.getEl("notifications-action-out").style.display).toBe("none");
  });

  it("works cleanly without global fetchJsonSafe fallback and respects outer sessionSeq invalidation", async () => {
    const heldGets: Array<(v: unknown) => void> = [];
    const vmHarness = createNotificationsVm(
      async (input) => {
        if (String(input) === "/api/notifications") {
          return new Promise((resolve) => {
            heldGets.push(resolve);
          });
        }
        return okJson({ error: "Not found" }, 404);
      },
      { useFetchJsonSafe: false },
    );

    const p = vmHarness.ui.loadNotifications();
    expect(heldGets).toHaveLength(1);
    vmHarness.bumpSessionSeq();
    heldGets[0]?.(okJson(SAMPLE_GET_PAYLOAD));
    expect(await p).toBe(false);
    expect(vmHarness.getEl("notifications-kpis").children).toHaveLength(0);
  });

  it("never deletes CLI-added webhook rules or secrets when Save Settings runs from stale Cockpit state (mode: merge without rules)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v21-notif-p21-"));
    tempDirs.push(tmpDir);
    const store = new HeadraceStore(tmpDir);
    store.initDirs();

    // Start with 0 rules and empty allowedWebhookHosts on disk
    await saveNotificationsConfig(
      store,
      {
        enabled: false,
        rateLimitPerMinute: 10,
        defaultCooldownMinutes: 30,
        allowedWebhookHosts: [],
        rules: [],
      },
      { mode: "replace", homeDir: tmpDir },
    );

    const svc = createNotificationsService({
      store,
      homeDir: tmpDir,
      platform: "darwin",
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      execFileImpl: (_file, _args, _opts, cb) => cb(null, "", ""),
    });
    services.push(svc);

    const putRecords: Array<{ body: Record<string, unknown>; status: number }> = [];
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let capturedPutBody: Record<string, unknown> | null = null;
      const sendJson = (
        response: http.ServerResponse,
        statusCode: number,
        body: unknown,
        extraHeaders?: Record<string, string>,
      ) => {
        if (capturedPutBody !== null) {
          putRecords.push({ body: capturedPutBody, status: statusCode });
        }
        const serialized = JSON.stringify(body);
        response.writeHead(statusCode, {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(serialized),
          ...extraHeaders,
        });
        response.end(serialized);
      };
      const readJsonBody = async (request: http.IncomingMessage) => {
        const chunks: Buffer[] = [];
        for await (const c of request) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        }
        const txt = Buffer.concat(chunks).toString("utf8").trim();
        const parsed = txt ? (JSON.parse(txt) as Record<string, unknown>) : {};
        if ((request.method ?? "").toUpperCase() === "PUT") {
          capturedPutBody = parsed;
        }
        return parsed;
      };
      const handled = await svc.handleHttpRequest(req, res, url, {
        sendJson,
        readJsonBody,
        assertAdminAuthorized: () => {},
      });
      if (!handled) {
        sendJson(res, 404, { error: "Not found" });
      }
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    servers.push(srv);
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const vmHarness = createNotificationsVm(
      (input, init) => fetch(`${baseUrl}${String(input)}`, init),
      { poolAdminMode: "open_loopback" },
    );

    const waitFor = async (predicate: () => boolean, timeoutMs = 2_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    // 1. Cockpit loads initial state with 0 rules and 0 hosts
    expect(await vmHarness.ui.loadNotifications()).toBe(true);
    expect(vmHarness.getEl("notifications-status-badge").textContent).toContain("0 rules");

    // 2. Simulate CLI (`headrace notify add --channel webhook --allow-host hooks.slack.com`) writing directly to disk
    const cliSecretPath = ["T12345", "B67890", "CliWebhookSecret99"].join("/");
    const cliWebhookUrl = `https://hooks.slack.com/services/${cliSecretPath}`;
    await saveNotificationsConfig(
      store,
      {
        enabled: true,
        rateLimitPerMinute: 10,
        defaultCooldownMinutes: 30,
        allowedWebhookHosts: ["hooks.slack.com"],
        rules: [
          {
            id: "cli-slack",
            enabled: true,
            channel: "webhook",
            events: ["low_quota_critical", "quota_exhausted"],
            minSeverity: "critical",
            webhookUrl: cliWebhookUrl,
            webhookFormat: "slack_text",
            label: "CLI Added Slack",
          },
        ],
      },
      { mode: "replace", homeDir: tmpDir },
    );

    // 3. Cockpit clicks Save Settings while its stale draftAllowedHosts is still [] (missing hooks.slack.com):
    //    PUT sends mode: "merge" WITHOUT rules -> backend rejects with 400 and preserves disk state!
    vmHarness.getEl("notif-rate-limit").value = "14";
    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    await waitFor(
      () => putRecords.length === 1 && !vmHarness.getEl("notif-save-settings-btn").disabled,
    );

    expect(putRecords[0]?.status).toBe(400);
    expect(putRecords[0]?.body.mode).toBe("merge");
    expect("rules" in (putRecords[0]?.body ?? {})).toBe(false);
    expect(vmHarness.getEl("notifications-action-out").textContent).not.toContain(
      "CliWebhookSecret99",
    );

    const diskAfter400 = loadNotificationsConfig(store, tmpDir);
    expect(diskAfter400.rules).toHaveLength(1);
    expect(diskAfter400.rules[0]?.id).toBe("cli-slack");
    expect(diskAfter400.rules[0]?.webhookUrl).toBe(cliWebhookUrl);
    expect(diskAfter400.allowedWebhookHosts).toEqual(["hooks.slack.com"]);

    // 4. Add hooks.slack.com to Cockpit allowlist and Save Settings -> succeeds (200) and preserves CLI rule & secret!
    vmHarness.getEl("notif-host-input").value = "hooks.slack.com";
    vmHarness.getEl("notif-host-add-btn").listeners.click?.[0]?.({});
    vmHarness.getEl("notif-global-enabled").checked = true;
    vmHarness.getEl("notif-rate-limit").value = "18";
    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    await waitFor(
      () =>
        putRecords.length === 2 &&
        !vmHarness.getEl("notif-save-settings-btn").disabled &&
        collectText(vmHarness.getEl("notifications-rules-wrap")).includes("cli-slack"),
    );

    expect(putRecords[1]?.status).toBe(200);
    expect(putRecords[1]?.body.mode).toBe("merge");
    expect("rules" in (putRecords[1]?.body ?? {})).toBe(false);

    const diskAfter200 = loadNotificationsConfig(store, tmpDir);
    expect(diskAfter200.rateLimitPerMinute).toBe(18);
    expect(diskAfter200.rules).toHaveLength(1);
    expect(diskAfter200.rules[0]?.id).toBe("cli-slack");
    expect(diskAfter200.rules[0]?.webhookUrl).toBe(cliWebhookUrl);

    // Cockpit refreshed rules view now shows the CLI webhook masked with ZERO raw secret
    const rulesText = collectText(vmHarness.getEl("notifications-rules-wrap"));
    expect(rulesText).toContain("cli-slack");
    expect(rulesText).toContain("https://hooks.slack.com/[REDACTED_PATH]");
    expect(rulesText).not.toContain("CliWebhookSecret99");

    // 5. Add a SECOND CLI webhook rule on disk for the already-allowlisted host while Cockpit doesn't know about it yet;
    //    clicking Save Settings in Cockpit (preserving existing allowlisted host) preserves BOTH CLI webhook rules & secrets!
    const cliSecretPath2 = ["T55555", "B44444", "SecondCliSecret88"].join("/");
    const cliWebhookUrl2 = `https://hooks.slack.com/services/${cliSecretPath2}`;
    await saveNotificationsConfig(
      store,
      {
        rules: [
          ...diskAfter200.rules,
          {
            id: "cli-slack-2",
            enabled: true,
            channel: "webhook",
            events: ["auth_expired"],
            minSeverity: "warning",
            webhookUrl: cliWebhookUrl2,
            webhookFormat: "slack_text",
          },
        ],
      },
      { mode: "merge", homeDir: tmpDir },
    );

    vmHarness.getEl("notif-default-cooldown").value = "25";
    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    await waitFor(
      () => putRecords.length === 3 && !vmHarness.getEl("notif-save-settings-btn").disabled,
    );

    expect(putRecords[2]?.status).toBe(200);
    expect("rules" in (putRecords[2]?.body ?? {})).toBe(false);
    const diskAfterSecondSave = loadNotificationsConfig(store, tmpDir);
    expect(diskAfterSecondSave.defaultCooldownMinutes).toBe(25);
    expect(diskAfterSecondSave.rules).toHaveLength(2);
    expect(diskAfterSecondSave.rules.find((r) => r.id === "cli-slack")?.webhookUrl).toBe(
      cliWebhookUrl,
    );
    expect(diskAfterSecondSave.rules.find((r) => r.id === "cli-slack-2")?.webhookUrl).toBe(
      cliWebhookUrl2,
    );
  });

  it("blocks Save Settings client-side with ZERO PUT before initial loadNotifications() succeeds or after a 503", async () => {
    const putCalls: Array<Record<string, unknown>> = [];
    let getStatus = 200;
    let putErrorText = "";

    const vmHarness = createNotificationsVm(
      async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/notifications" && method === "GET") {
          if (getStatus === 503) return okJson({ error: "Service unavailable" }, 503);
          return okJson(SAMPLE_GET_PAYLOAD);
        }
        if (url === "/api/notifications" && method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          putCalls.push(body);
          if (putErrorText) return okJson({ error: putErrorText }, 400);
          return okJson({
            config: SAMPLE_GET_PAYLOAD.config,
            summary: SAMPLE_GET_PAYLOAD.summary,
          });
        }
        return okJson({ error: "Not found" }, 404);
      },
      { poolAdminMode: "open_loopback" },
    );

    // 1. Before initial loadNotifications() succeeds: click & form submit MUST send ZERO PUT
    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    vmHarness.getEl("notifications-settings-form").listeners.submit?.[0]?.({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 15));
    expect(putCalls).toHaveLength(0);
    expect(vmHarness.getEl("notifications-action-out").style.display).toBe("block");
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "Load current notification settings first",
    );

    // 2. Load succeeds, then subsequent GET returns 503 -> hasLoadedConfig resets false -> Save Settings blocked again
    expect(await vmHarness.ui.loadNotifications()).toBe(true);
    getStatus = 503;
    expect(await vmHarness.ui.loadNotifications()).toBe(false);

    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    vmHarness.getEl("notifications-settings-form").listeners.submit?.[0]?.({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 15));
    expect(putCalls).toHaveLength(0);
    expect(vmHarness.getEl("notifications-action-out").textContent).toContain(
      "Load current notification settings first",
    );

    // 3. Recovery after GET returns 200 -> linear O(N) email regex scrubs pathological error strings in < 100ms
    expect(renderNotificationsScriptJs()).toContain(
      "/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)+[A-Za-z]{2,}/g",
    );
    getStatus = 200;
    expect(await vmHarness.ui.loadNotifications()).toBe(true);

    putErrorText = `a@${"a.".repeat(16_000)}1`;
    const t0 = performance.now();
    vmHarness.getEl("notif-save-settings-btn").listeners.click?.[0]?.({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    expect(performance.now() - t0).toBeLessThan(100);
    expect(putCalls).toHaveLength(1);
    expect("rules" in (putCalls[0] ?? {})).toBe(false);
  });
});
