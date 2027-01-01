import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import type {
  AccountRecord,
  LocalTelemetrySnapshot,
  UnifiedSessionRecord,
  UnifiedSessionsReport,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningGateway, renderDashboardHtml, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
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

function makeGatewayPool(): AccountRecord[] {
  return [
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max1",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.6,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 2 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-2",
      label: "Claude Max #2",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max2",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.96,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 4 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            remainingFraction: 0.95,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(NOW + 3 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "codex-host",
      label: "Codex (Host)",
      provider: "openai",
      planName: "chatgpt-pro",
      planGroup: "openai:sub-codex1",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 5 * DAY_MS),
          },
        ],
      },
    },
  ];
}

function makeGatewayTelemetry(nowMs = NOW): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(nowMs),
    providers: [
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-1",
        label: "Claude Max #1",
        installed: true,
        authenticated: true,
        planGroup: "anthropic:sub-max1",
        models: ["claude-opus-4-6"],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
    ],
    activeSessions: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1 alice@example.com",
        sessionId: "sess-gw-claude-1",
        pid: 4242,
        cwd: "/Users/alice/projects/headrace",
        model: "claude-opus-4-6",
        status: "active",
        updatedAt: iso(nowMs - 2 * MINUTE_MS),
        source: "claude_sessions",
      },
      {
        provider: "google",
        accountLabel: "Gemini CLI (Host)",
        sessionId: "sess-gw-gemini-1",
        cwd: "/Users/alice/projects/payments",
        model: "gemini-2.5-pro",
        status: "active",
        updatedAt: iso(nowMs - 20 * MINUTE_MS),
        source: "gemini_cli",
      },
    ],
    stalledSessions: [
      {
        sessionId: "sess-gw-codex-stalled",
        tool: "codex",
        cwd: "/Users/alice/projects/headrace",
        lastActivityAt: iso(nowMs - 5 * MINUTE_MS),
        stopReason: "rate_limit_burst",
        detail:
          "429 burst for alice@example.com org_secret999999 sk-ant-api03-secretvalue1234567890 in /Users/alice/projects/headrace",
      },
    ],
    usageByModel: [],
    usageByRepo: [
      {
        repo: "headrace",
        inputTokens: 80_000,
        outputTokens: 20_000,
        totalTokens: 100_000,
        estimatedCostUsd: 1.2,
        turns: 10,
        sessions: 2,
        activeSessions: 1,
        stalledSessions: 1,
        providers: ["anthropic", "openai"],
        topModels: ["claude-opus-4-6", "gpt-5.3-codex"],
        byProvider: [
          { provider: "anthropic", turns: 6, totalTokens: 60_000, estimatedCostUsd: 0.75 },
          { provider: "openai", turns: 4, totalTokens: 40_000, estimatedCostUsd: 0.45 },
        ],
      },
    ],
    totalEstimatedCostUsd: 1.2,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("v1.6.0 Pillar 2 Gateway: /api/sessions, Security Invariants & Cockpit Filter Bar", () => {
  it("enforces Bearer 401, filters /api/sessions, serves /api/sessions/:id (200/400/404/405), rejects duplicate/hostile/unknown query params, sets nosniff/no-store, and strips PII/paths", async () => {
    const tmpRoot = makeTempDir("headrace-v16-sess-gw-");
    const authToken = "f".repeat(64);
    let telCalls = 0;

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: path.join(tmpRoot, "headrace-home"),
      setupHomeDir: tmpRoot,
      antigravityBrainRoots: [],
      accounts: makeGatewayPool(),
      authToken,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => {
        telCalls += 1;
        return makeGatewayTelemetry(NOW);
      },
    });
    openGateways.push(gw);

    const authHeaders = { authorization: `Bearer ${authToken}` };

    // 1. Bearer auth 401 without token
    expect((await fetch(`${gw.url}/api/sessions`)).status).toBe(401);
    expect((await fetch(`${gw.url}/api/sessions/sess-gw-claude-1`)).status).toBe(401);

    // 2. GET /api/sessions -> 200 with no-store & nosniff & zero PII/paths/cwd/pid
    const listRes = await fetch(`${gw.url}/api/sessions`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    expect(listRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(telCalls).toBe(1);

    const listBody = (await listRes.json()) as UnifiedSessionsReport;
    expect(listBody.summary.total).toBe(3);
    expect(listBody.summary.stalled).toBe(1);
    expect(listBody.summary.active).toBe(2);
    expect(listBody.summary.idle).toBe(1);

    const rawJson = JSON.stringify(listBody);
    expect(rawJson).not.toContain("alice@example.com");
    expect(rawJson).not.toContain("org_secret999999");
    expect(rawJson).not.toContain("sk-ant-api03-secretvalue");
    expect(rawJson).not.toContain("/Users/alice");
    expect(rawJson).not.toContain('"cwd"');
    expect(rawJson).not.toContain('"pid"');

    // 3. Filtering (?status, ?tool, ?repo, ?refresh=1)
    const stalledRes = await fetch(`${gw.url}/api/sessions?status=stalled`, {
      headers: authHeaders,
    });
    expect(stalledRes.status).toBe(200);
    const stalledJson = (await stalledRes.json()) as UnifiedSessionsReport;
    expect(stalledJson.sessions.map((s) => s.sessionId)).toEqual(["sess-gw-codex-stalled"]);
    expect(telCalls).toBe(1); // served from telemetry cache

    const refreshRes = await fetch(`${gw.url}/api/sessions?tool=gemini&repo=payments&refresh=1`, {
      headers: authHeaders,
    });
    expect(refreshRes.status).toBe(200);
    expect(telCalls).toBe(2); // refresh=1 bypassed telemetry cache!
    const refreshJson = (await refreshRes.json()) as UnifiedSessionsReport;
    expect(refreshJson.sessions.map((s) => s.sessionId)).toEqual(["sess-gw-gemini-1"]);

    // 4. GET /api/sessions/:id -> 200, 404, 400 (malformed percent-encoding & invalid IDs)
    const detailRes = await fetch(`${gw.url}/api/sessions/sess-gw-claude-1`, {
      headers: authHeaders,
    });
    expect(detailRes.status).toBe(200);
    expect(detailRes.headers.get("cache-control")).toBe("no-store");
    expect(detailRes.headers.get("x-content-type-options")).toBe("nosniff");
    const detailJson = (await detailRes.json()) as {
      capturedAt: string;
      session: UnifiedSessionRecord;
    };
    expect(detailJson.session.sessionId).toBe("sess-gw-claude-1");
    expect(detailJson.session.handoffTarget?.accountId).toBe("claude-max-2");
    expect(detailJson.session.handoffTarget?.planGroup).not.toBe("anthropic:sub-max1");

    const notFoundRes = await fetch(`${gw.url}/api/sessions/does-not-exist-99`, {
      headers: authHeaders,
    });
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.headers.get("x-content-type-options")).toBe("nosniff");

    for (const badIdPath of [
      "/api/sessions/%E0%A4%A",
      "/api/sessions/__proto__",
      "/api/sessions/constructor",
      "/api/sessions/prototype",
      "/api/sessions/..%2Fetc%2Fpasswd",
      "/api/sessions/hr_secret12345678",
      "/api/sessions/sk-ant-api03-1234567890123456",
    ]) {
      const badRes = await fetch(`${gw.url}${badIdPath}`, { headers: authHeaders });
      expect(badRes.status).toBe(400);
      expect(badRes.headers.get("cache-control")).toBe("no-store");
      expect(badRes.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // 5. Reject duplicate, hostile/host-path, and unknown query params with 400
    for (const badQuery of [
      "/api/sessions?status=active&status=stalled",
      "/api/sessions?tool=claude&tool=codex",
      "/api/sessions?refresh=1&refresh=0",
      "/api/sessions?cwd=/etc",
      "/api/sessions?home=/Users/alice",
      "/api/sessions?path=/tmp",
      "/api/sessions?homeDir=/Users/alice",
      "/api/sessions?workspacePath=/tmp/repo",
      "/api/sessions?__proto__=1",
      "/api/sessions?constructor=1",
      "/api/sessions?prototype=1",
      "/api/sessions?unknownParam=1",
      "/api/sessions?status=bogus",
      "/api/sessions?tool=bogus",
      "/api/sessions?repo=../etc",
      "/api/sessions?refresh=maybe",
      "/api/sessions/sess-gw-claude-1?cwd=/etc",
      "/api/sessions/sess-gw-claude-1?refresh=1&refresh=1",
    ]) {
      const res = await fetch(`${gw.url}${badQuery}`, { headers: authHeaders });
      expect(res.status, `expected 400 for ${badQuery}`).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // 6. Non-GET methods on /api/sessions* -> 405 + Allow: GET + nosniff + no-store
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const route of ["/api/sessions", "/api/sessions/sess-gw-claude-1"]) {
        const res = await fetch(`${gw.url}${route}`, { method, headers: authHeaders });
        expect(res.status, `expected 405 for ${method} ${route}`).toBe(405);
        expect(res.headers.get("allow")).toBe("GET");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      }
    }

    // 7. /api/sessions/handoff remains routed to HandoffService (never hijacked)
    const handoffRes = await fetch(`${gw.url}/api/sessions/handoff`, { headers: authHeaders });
    expect(handoffRes.status).toBe(200);
    const handoffJson = (await handoffRes.json()) as { stalledSessions: unknown[] };
    expect(Array.isArray(handoffJson.stalledSessions)).toBe(true);
  });

  it("renders pure-DOM #sessions-filter-bar in Cockpit, supports chip filtering, preserves #active-sessions-list.children[0] + Handoff button, handles 401 -> handleAuthExpired, and aborts/resets on clearSessionsView()", async () => {
    const html = renderDashboardHtml();

    // Strict static security audit
    for (const forbidden of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "new Function",
      "localStorage",
      "sessionStorage",
      "document.cookie",
    ]) {
      expect(html).not.toContain(forbidden);
    }
    expect(html).not.toMatch(/\beval\s*\(/);

    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();
    expect(inlineScript).not.toContain("querySelector");
    expect(inlineScript).not.toContain("classList");
    expect(
      () => new vm.Script(inlineScript, { filename: "v16-sessions-cockpit.js" }),
    ).not.toThrow();

    // #sessions-filter-bar appears directly before #active-sessions-list inside #usage-card
    const filterBarIdx = html.indexOf('id="sessions-filter-bar"');
    const listIdx = html.indexOf('id="active-sessions-list"');
    expect(filterBarIdx).toBeGreaterThan(-1);
    expect(listIdx).toBeGreaterThan(filterBarIdx);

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
    const findBtnByText = (node: MockEl | undefined, label: string): MockEl | null => {
      if (!node) return null;
      if (node.tag === "button" && node.textContent === label) return node;
      for (const ch of node.children) {
        const hit = findBtnByText(ch, label);
        if (hit) return hit;
      }
      return null;
    };

    const sessionsRequests: Array<{ url: string; signal?: AbortSignal }> = [];
    const heldSessionFetches: Array<{ resolve: () => void; signal?: AbortSignal }> = [];
    let holdSessionsFetch = false;
    let sessionsReturn401 = false;

    const mockFetch = (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/alerts/events")) {
        return Promise.resolve({ ok: false, status: 503, headers: new Headers() });
      }
      if (url === "/api/pool/status") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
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
        });
      }
      if (url.startsWith("/api/usage")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            windowHours: 24,
            totals: {
              totalLocalTokens: 100_000,
              localEstimatedCostUsd: 1.2,
              estimatedRescuedSpilloverUsd: 0.4,
              estimatedAvoidedPaygUsd: 0.8,
            },
            byModel: [],
            activeSessions: [
              {
                provider: "anthropic",
                accountLabel: "Claude Max #1",
                sessionId: "vm-claude-active",
                cwd: "headrace",
                model: "claude-opus-4-6",
                status: "active",
                updatedAt: iso(NOW - MINUTE_MS),
                source: "claude_sessions",
              },
            ],
            stalledSessions: [
              {
                sessionId: "vm-codex-stalled",
                tool: "codex",
                cwd: "payments",
                stopReason: "rate_limit_burst",
                detail: "Hit 5h burst cap",
                recommendedAccountId: "claude-max-2",
              },
            ],
            runway: { entries: [], summary: {} },
          }),
        });
      }
      if (url.startsWith("/api/sessions/handoff")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            session: {
              sessionId: "vm-codex-stalled",
              tool: "codex",
              stopReason: "rate_limit_burst",
              workspaceId: "payments",
            },
            routing: { selectedAccountId: "claude-max-2", selectedModelId: "claude-opus-4-6" },
            continuation: { prompt: "Resume payments task" },
          }),
        });
      }
      if (url.startsWith("/api/sessions")) {
        sessionsRequests.push({ url, signal: init?.signal ?? undefined });
        if (sessionsReturn401) {
          return Promise.resolve({
            ok: false,
            status: 401,
            headers: new Headers(),
            json: async () => ({ error: "Unauthorized" }),
          });
        }
        if (holdSessionsFetch) {
          return new Promise((resolve) => {
            heldSessionFetches.push({
              signal: init?.signal ?? undefined,
              resolve: () =>
                resolve({
                  ok: true,
                  status: 200,
                  headers: new Headers(),
                  json: async () => ({
                    schemaVersion: 1,
                    capturedAt: iso(NOW),
                    filter: { status: "all" },
                    sessions: [
                      {
                        sessionId: "stale-after-lock",
                        tool: "claude",
                        provider: "anthropic",
                        state: "active",
                        activityState: "active",
                        idle: false,
                        ageMs: 1000,
                        ageHuman: "1s",
                        repo: "stale-repo",
                        accountLabel: "STALE LEAK",
                        lastActivityAt: iso(NOW),
                      },
                    ],
                    summary: {
                      total: 1,
                      active: 1,
                      idle: 0,
                      stalled: 0,
                      byTool: { claude: 1, codex: 0, antigravity: 0, gemini: 0 },
                      repos: ["stale-repo"],
                    },
                  }),
                }),
            });
          });
        }
        const parsed = new URL(url, "http://127.0.0.1:7842");
        const st = parsed.searchParams.get("status") ?? "all";
        const tl = parsed.searchParams.get("tool") ?? "";
        const rp = parsed.searchParams.get("repo") ?? "";
        const allItems = [
          {
            sessionId: "vm-claude-active",
            tool: "claude",
            provider: "anthropic",
            state: "active",
            activityState: "active",
            idle: false,
            ageMs: 60_000,
            ageHuman: "1m",
            repo: "headrace",
            accountLabel: "Claude Max #1",
            model: "claude-opus-4-6",
            lastActivityAt: iso(NOW - 60_000),
            handoffTarget: {
              accountId: "claude-max-2",
              accountLabel: "Claude Max #2",
              provider: "anthropic",
              modelId: "claude-opus-4-6",
              reason: "Alternate planGroup",
            },
          },
          {
            sessionId: "vm-codex-stalled",
            tool: "codex",
            provider: "openai",
            state: "stalled",
            activityState: "stalled",
            idle: false,
            ageMs: 300_000,
            ageHuman: "5m",
            repo: "payments",
            accountLabel: "Codex (Host)",
            stopReason: "rate_limit_burst",
            stallDetail: "Hit 5h burst cap",
            lastActivityAt: iso(NOW - 300_000),
            handoffTarget: {
              accountId: "claude-max-2",
              accountLabel: "Claude Max #2",
              provider: "anthropic",
              modelId: "claude-opus-4-6",
              reason: "Alternate planGroup",
            },
          },
        ].filter(
          (item) =>
            (st === "all" || item.state === st) &&
            (!tl || item.tool === tl) &&
            (!rp || item.repo === rp),
        );
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            schemaVersion: 1,
            capturedAt: iso(NOW),
            filter: { status: st },
            sessions: allItems,
            summary: {
              total: allItems.length,
              active: allItems.filter((x) => x.state === "active").length,
              idle: 0,
              stalled: allItems.filter((x) => x.state === "stalled").length,
              byTool: { claude: 1, codex: 1, antigravity: 0, gemini: 0 },
              repos: ["headrace", "payments"],
            },
          }),
        });
      }
      if (url === "/api/route/explain") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ explanation: "ok", rankedCandidates: [], disqualified: [] }),
        });
      }
      if (url === "/api/compose") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            packName: "Backend",
            packId: "backend-cicd",
            inventory: { hasCrossFamilyDiversity: true },
            nodes: [],
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          checks: [],
          providers: [],
          runs: [],
          records: [],
          entries: [],
          usageByModel: [],
          activeSessions: [],
          stalledSessions: [],
        }),
      });
    };

    const ctx = vm.createContext({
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
      URLSearchParams,
      Headers,
      Map,
      Set,
      setTimeout,
      clearTimeout,
      console,
    });

    vm.runInContext(inlineScript, ctx);
    await new Promise((r) => setTimeout(r, 50));

    // 1. Initial syncFromUsage renders both sessions; children[0] is a real session-item!
    const listEl = getEl("active-sessions-list");
    expect(listEl.children).toHaveLength(2);
    expect(listEl.children[0]?.className).toBe("session-item");
    expect(collectText(listEl)).toContain("Claude Max #1");
    expect(collectText(listEl)).toContain("STALLED (codex): rate_limit_burst");

    // Repo chips built dynamically from current sessions!
    const repoRow = getEl("sessions-repo-chips");
    expect(repoRow.style.display).toBe("flex");
    expect(collectText(repoRow)).toContain("headrace");
    expect(collectText(repoRow)).toContain("payments");

    // 2. Click "Stalled" status chip -> shows only stalled item at children[0] + Handoff button works!
    getEl("sessions-status-stalled").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("sessions-status-stalled").className).toBe("sessions-chip active");
    expect(getEl("sessions-status-all").className).toBe("sessions-chip");
    expect(listEl.children).toHaveLength(1);
    const firstStalledEl = listEl.children[0];
    expect(firstStalledEl).toBeDefined();
    expect(firstStalledEl ? collectText(firstStalledEl) : "").toContain(
      "STALLED (codex): rate_limit_burst",
    );
    expect(sessionsRequests.some((r) => r.url === "/api/sessions?status=stalled")).toBe(true);

    const handoffBtn = findBtnByText(listEl.children[0], "Handoff");
    expect(handoffBtn).not.toBeNull();
    handoffBtn?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("handoff-modal").style.display).toBe("flex");
    expect(getEl("handoff-status-pill").textContent).toBe("target: claude-max-2");

    // 3. Click "All" + "claude" tool chip -> fetches /api/sessions?tool=claude
    getEl("sessions-status-all").listeners.click?.[0]?.({});
    getEl("sessions-tool-claude").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(listEl.children).toHaveLength(1);
    const firstClaudeEl = listEl.children[0];
    expect(firstClaudeEl ? collectText(firstClaudeEl) : "").toContain("Claude Max #1");
    expect(sessionsRequests.some((r) => r.url === "/api/sessions?tool=claude")).toBe(true);

    // 4. Click repo chip "payments" (after resetting tool to All Tools) -> filters to payments
    getEl("sessions-tool-all").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 20));
    const paymentsChip = findBtnByText(repoRow, "payments");
    expect(paymentsChip).not.toBeNull();
    paymentsChip?.listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(listEl.children).toHaveLength(1);
    const firstPaymentsEl = listEl.children[0];
    expect(firstPaymentsEl ? collectText(firstPaymentsEl) : "").toContain(
      "STALLED (codex): rate_limit_burst",
    );
    expect(sessionsRequests.some((r) => r.url === "/api/sessions?repo=payments")).toBe(true);

    // 5. clearSessionsView() aborts in-flight fetch, resets filters & chips, clears list, and ignores stale resolve
    holdSessionsFetch = true;
    getEl("sessions-status-active").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 15));
    expect(heldSessionFetches).toHaveLength(1);
    expect(heldSessionFetches[0]?.signal?.aborted).toBe(false);

    const sessionsUi = (
      ctx as unknown as {
        __headraceSessionsUi: {
          clearSessionsView: () => void;
          getFilterState: () => { status: string; tool: string; repo: string };
        };
      }
    ).__headraceSessionsUi;
    sessionsUi.clearSessionsView();
    expect(heldSessionFetches[0]?.signal?.aborted).toBe(true);
    expect(sessionsUi.getFilterState()).toEqual({ status: "all", tool: "", repo: "" });
    expect(getEl("sessions-status-all").className).toBe("sessions-chip active");
    expect(getEl("sessions-tool-all").className).toBe("sessions-chip active");
    expect(getEl("sessions-repo-chips").style.display).toBe("none");
    expect(listEl.children).toHaveLength(0);

    // Resolving stale promise must NOT paint onto cleared view
    heldSessionFetches[0]?.resolve();
    await new Promise((r) => setTimeout(r, 25));
    expect(listEl.children).toHaveLength(0);

    // 6. HTTP 401 from /api/sessions triggers handleAuthExpired()!
    holdSessionsFetch = false;
    sessionsReturn401 = true;
    getEl("sessions-status-stalled").listeners.click?.[0]?.({});
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("auth-banner").style.display).toBe("block");
    expect(getEl("auth-banner-msg").textContent).toContain("HTTP 401");
    expect(listEl.children).toHaveLength(0);
  });

  it("defeats syncFromUsage forward & reverse races, rapid overlapping chip races, end-to-end lockDashboard() pre-lock 200/401 races, non-401 usage failure cleanup, and HTML-injection canaries", async () => {
    const html = renderDashboardHtml();
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();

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

    interface SessionsUiHandle {
      syncFromUsage: (active: unknown[], stalled: unknown[], meta?: unknown) => void;
      loadSessions: (forceRefresh?: boolean) => Promise<unknown>;
      setFilter: (
        patch: { status?: string; tool?: string; repo?: string },
        opts?: { fetchRemote?: boolean },
      ) => void;
      clearSessionsView: () => void;
      getInteractionEpoch: () => number;
      getFilterState: () => { status: string; tool: string; repo: string };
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
      const findBtnByText = (node: MockEl | undefined, label: string): MockEl | null => {
        if (!node) return null;
        if (node.tag === "button" && node.textContent === label) return node;
        for (const ch of node.children) {
          const hit = findBtnByText(ch, label);
          if (hit) return hit;
        }
        return null;
      };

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
      const sessionsUi = (ctx as unknown as { __headraceSessionsUi: SessionsUiHandle })
        .__headraceSessionsUi;
      return { ctx, getEl, collectText, collectTags, findBtnByText, sessionsUi };
    }

    const okJson = (payload: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(),
      json: async () => payload,
    });

    const baseUsagePayload = (activeSessions: unknown[], stalledSessions: unknown[]) => ({
      windowHours: 24,
      totals: {
        totalLocalTokens: 100_000,
        localEstimatedCostUsd: 1.2,
        estimatedRescuedSpilloverUsd: 0.4,
        estimatedAvoidedPaygUsd: 0.8,
      },
      byModel: [],
      activeSessions,
      stalledSessions,
      runway: { entries: [], summary: {} },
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

    // --- Test (1): syncFromUsage() forward race AND reverse race ---
    {
      let holdUsage = false;
      let holdSessions = false;
      let usagePayload = baseUsagePayload(
        [
          {
            provider: "anthropic",
            accountLabel: "Claude Boot",
            sessionId: "s-boot-headrace",
            cwd: "headrace",
            model: "claude-opus-4-6",
            status: "active",
            updatedAt: iso(NOW - MINUTE_MS),
            source: "claude_sessions",
          },
        ],
        [
          {
            sessionId: "s-boot-payments",
            tool: "codex",
            cwd: "payments",
            stopReason: "rate_limit_burst",
            detail: "Burst cap",
          },
        ],
      );
      const heldUsages: Array<{ resolve: (payload?: unknown) => void }> = [];
      const heldSessions: Array<{
        url: string;
        signal?: AbortSignal;
        resolve: (resp: unknown) => void;
      }> = [];
      let nextSessionsResp: unknown = {
        schemaVersion: 1,
        capturedAt: iso(NOW),
        filter: { status: "all" },
        sessions: [],
        summary: {
          total: 0,
          active: 0,
          idle: 0,
          stalled: 0,
          byTool: { claude: 0, codex: 0, antigravity: 0, gemini: 0 },
          repos: ["headrace"],
        },
      };

      const harness = createCockpitVm((input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url.startsWith("/api/usage")) {
          if (holdUsage) {
            return new Promise((resolve) => {
              heldUsages.push({
                resolve: (override) => resolve(okJson(override ?? usagePayload)),
              });
            });
          }
          return Promise.resolve(okJson(usagePayload));
        }
        if (url.startsWith("/api/sessions")) {
          if (holdSessions) {
            return new Promise((resolve) => {
              heldSessions.push({
                url,
                signal: init?.signal ?? undefined,
                resolve,
              });
            });
          }
          return Promise.resolve(okJson(nextSessionsResp));
        }
        return Promise.resolve(
          okJson({
            checks: [],
            providers: [],
            runs: [],
            records: [],
            entries: [],
            usageByModel: [],
            activeSessions: [],
            stalledSessions: [],
            explanation: "ok",
            rankedCandidates: [],
            disqualified: [],
            packName: "Backend",
            packId: "backend-cicd",
            inventory: { hasCrossFamilyDiversity: true },
            nodes: [],
          }),
        );
      });

      await new Promise((r) => setTimeout(r, 40));
      const listEl = harness.getEl("active-sessions-list");
      const repoRow = harness.getEl("sessions-repo-chips");
      expect(listEl.children).toHaveLength(2);
      expect(harness.collectText(repoRow)).toContain("payments");

      // (1a) Forward race: in-flight GET /api/sessions?repo=payments vs Refresh Usage resolving without payments
      holdSessions = true;
      const paymentsChip = harness.findBtnByText(repoRow, "payments");
      expect(paymentsChip).not.toBeNull();
      paymentsChip?.listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 15));
      expect(heldSessions).toHaveLength(1);
      expect(heldSessions[0]?.url).toBe("/api/sessions?repo=payments");
      expect(heldSessions[0]?.signal?.aborted).toBe(false);

      // Refresh Usage returns snapshot WITHOUT payments; triggers fresh /api/sessions?repo=payments&refresh=1 and aborts #1!
      usagePayload = baseUsagePayload(
        [
          {
            provider: "anthropic",
            accountLabel: "Claude Fresh",
            sessionId: "s-fresh-headrace",
            cwd: "headrace",
            model: "claude-opus-4-6",
            status: "active",
            updatedAt: iso(NOW),
            source: "claude_sessions",
          },
        ],
        [],
      );
      harness.getEl("refresh-usage-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 20));
      expect(heldSessions[0]?.signal?.aborted).toBe(true);
      expect(heldSessions).toHaveLength(2);
      expect(heldSessions[1]?.url).toBe("/api/sessions?repo=payments&refresh=1");

      // Resolve fresh request #2 (no matching payments sessions), then resolve stale request #1!
      heldSessions[1]?.resolve(
        okJson({
          schemaVersion: 1,
          capturedAt: iso(NOW),
          filter: { status: "all", repo: "payments" },
          sessions: [],
          summary: {
            total: 0,
            active: 0,
            idle: 0,
            stalled: 0,
            byTool: { claude: 0, codex: 0, antigravity: 0, gemini: 0 },
            repos: ["headrace"],
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(harness.collectText(listEl)).toContain("No sessions match the active filters.");

      // Late resolution of stale #1 MUST NOT overwrite DOM or corrupt cachedSessions!
      heldSessions[0]?.resolve(
        okJson({
          schemaVersion: 1,
          capturedAt: iso(NOW),
          filter: { status: "all", repo: "payments" },
          sessions: [
            {
              sessionId: "s-stale-payments-leak",
              tool: "codex",
              provider: "openai",
              state: "active",
              activityState: "active",
              idle: false,
              ageMs: 1000,
              ageHuman: "1s",
              repo: "payments",
              accountLabel: "STALE PAYMENTS LEAK",
              lastActivityAt: iso(NOW),
            },
          ],
          summary: {
            total: 1,
            active: 1,
            idle: 0,
            stalled: 0,
            byTool: { claude: 0, codex: 1, antigravity: 0, gemini: 0 },
            repos: ["payments"],
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(harness.collectText(listEl)).not.toContain("STALE PAYMENTS LEAK");

      // Also verify direct unfiltered syncFromUsage() aborts an in-flight pre-usage loadSessions()
      // and ignores its late resolution!
      harness.sessionsUi.clearSessionsView();
      const beforeDirectSyncCount = heldSessions.length;
      void harness.sessionsUi.loadSessions(false);
      await new Promise((r) => setTimeout(r, 10));
      expect(heldSessions).toHaveLength(beforeDirectSyncCount + 1);
      const inFlightPreSync = heldSessions[beforeDirectSyncCount];
      expect(inFlightPreSync?.signal?.aborted).toBe(false);
      harness.sessionsUi.syncFromUsage(
        [
          {
            provider: "anthropic",
            accountLabel: "Claude Unfiltered",
            sessionId: "s-unfiltered",
            cwd: "headrace",
            status: "active",
          },
        ],
        [],
      );
      expect(inFlightPreSync?.signal?.aborted).toBe(true);
      inFlightPreSync?.resolve(
        okJson({
          schemaVersion: 1,
          capturedAt: iso(NOW),
          filter: { status: "all" },
          sessions: [
            {
              sessionId: "s-late-presync",
              tool: "codex",
              provider: "openai",
              state: "active",
              activityState: "active",
              idle: false,
              ageMs: 1000,
              ageHuman: "1s",
              repo: "late-repo",
              accountLabel: "LATE PRESYNC LEAK",
              lastActivityAt: iso(NOW),
            },
          ],
          summary: {
            total: 1,
            active: 1,
            idle: 0,
            stalled: 0,
            byTool: { claude: 0, codex: 1, antigravity: 0, gemini: 0 },
            repos: ["late-repo"],
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(harness.collectText(listEl)).toContain("Claude Unfiltered");
      expect(harness.collectText(listEl)).not.toContain("LATE PRESYNC LEAK");

      // Also verify setFilter(..., { fetchRemote: false }) aborts any in-flight /api/sessions fetch!
      const beforeLocalFilterCount = heldSessions.length;
      void harness.sessionsUi.loadSessions(false);
      await new Promise((r) => setTimeout(r, 10));
      expect(heldSessions).toHaveLength(beforeLocalFilterCount + 1);
      const inFlightPreLocal = heldSessions[beforeLocalFilterCount];
      expect(inFlightPreLocal?.signal?.aborted).toBe(false);
      harness.sessionsUi.setFilter({ tool: "claude" }, { fetchRemote: false });
      expect(inFlightPreLocal?.signal?.aborted).toBe(true);

      // (1b) Reverse race: slow /api/usage started BEFORE newer chip filter must NOT clobber /api/sessions data, knownRepos, currentRepo, or DOM!
      harness.sessionsUi.clearSessionsView();
      holdSessions = false;
      holdUsage = true;
      harness.getEl("refresh-usage-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 15));
      expect(heldUsages).toHaveLength(1);

      // User clicks repo filter -> high-fidelity /api/sessions resolves while slow /api/usage is still pending!
      nextSessionsResp = {
        schemaVersion: 1,
        capturedAt: iso(NOW),
        filter: { status: "all", repo: "payments" },
        sessions: [
          {
            sessionId: "s-agy-hifi",
            tool: "antigravity",
            provider: "antigravity",
            state: "stalled",
            activityState: "stalled",
            idle: false,
            ageMs: 240_000,
            ageHuman: "4m",
            repo: "payments",
            accountLabel: "Antigravity HighFi",
            stopReason: "rate_limit_weekly",
            stallDetail: "Brain quota hit",
            lastActivityAt: iso(NOW - 240_000),
            handoffTarget: {
              accountId: "claude-max-2",
              accountLabel: "Claude Max #2",
              provider: "anthropic",
              modelId: "claude-opus-4-6",
              reason: "Alternate planGroup",
            },
          },
        ],
        summary: {
          total: 1,
          active: 0,
          idle: 0,
          stalled: 1,
          byTool: { claude: 0, codex: 0, antigravity: 1, gemini: 0 },
          repos: ["headrace", "ops", "payments"],
        },
      };
      harness.sessionsUi.setFilter({ repo: "payments" });
      await new Promise((r) => setTimeout(r, 25));
      expect(harness.sessionsUi.getFilterState()).toEqual({
        status: "all",
        tool: "",
        repo: "payments",
      });
      expect(harness.collectText(listEl)).toContain("STALLED (antigravity): rate_limit_weekly");
      expect(harness.collectText(repoRow)).toContain("ops");
      expect(harness.collectText(repoRow)).toContain("payments");

      // Now resolve the older slow /api/usage WITHOUT payments/ops and with lower-fidelity data!
      heldUsages[0]?.resolve(
        baseUsagePayload(
          [
            {
              provider: "anthropic",
              accountLabel: "STALE USAGE CLOBBER",
              sessionId: "s-stale-usage",
              cwd: "headrace",
              status: "active",
            },
          ],
          [],
        ),
      );
      await new Promise((r) => setTimeout(r, 25));

      expect(harness.sessionsUi.getFilterState()).toEqual({
        status: "all",
        tool: "",
        repo: "payments",
      });
      expect(harness.collectText(repoRow)).toContain("ops");
      expect(harness.collectText(repoRow)).toContain("payments");
      expect(harness.collectText(listEl)).toContain("STALLED (antigravity): rate_limit_weekly");
      expect(harness.collectText(listEl)).not.toContain("STALE USAGE CLOBBER");
    }

    // --- Test (2): Rapid overlapping chip clicks resolving out of order ---
    {
      const heldClaude: Array<{ signal?: AbortSignal; resolve: (r: unknown) => void }> = [];
      const harness = createCockpitVm((input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url.startsWith("/api/usage")) {
          return Promise.resolve(
            okJson(
              baseUsagePayload(
                [
                  {
                    provider: "anthropic",
                    accountLabel: "Claude Initial",
                    sessionId: "s-init-claude",
                    cwd: "headrace",
                    status: "active",
                  },
                ],
                [],
              ),
            ),
          );
        }
        if (url === "/api/sessions?tool=claude") {
          return new Promise((resolve) => {
            heldClaude.push({ signal: init?.signal ?? undefined, resolve });
          });
        }
        if (url === "/api/sessions?tool=codex") {
          return Promise.resolve(
            okJson({
              schemaVersion: 1,
              capturedAt: iso(NOW),
              filter: { status: "all", tool: "codex" },
              sessions: [
                {
                  sessionId: "s-codex-winner",
                  tool: "codex",
                  provider: "openai",
                  state: "active",
                  activityState: "active",
                  idle: false,
                  ageMs: 30_000,
                  ageHuman: "30s",
                  repo: "billing",
                  accountLabel: "Codex Winner",
                  lastActivityAt: iso(NOW - 30_000),
                },
              ],
              summary: {
                total: 1,
                active: 1,
                idle: 0,
                stalled: 0,
                byTool: { claude: 0, codex: 1, antigravity: 0, gemini: 0 },
                repos: ["billing"],
              },
            }),
          );
        }
        return Promise.resolve(
          okJson({
            checks: [],
            providers: [],
            runs: [],
            records: [],
            entries: [],
            usageByModel: [],
            activeSessions: [],
            stalledSessions: [],
            explanation: "ok",
            rankedCandidates: [],
            disqualified: [],
            packName: "Backend",
            packId: "backend-cicd",
            inventory: { hasCrossFamilyDiversity: true },
            nodes: [],
          }),
        );
      });

      await new Promise((r) => setTimeout(r, 40));
      const listEl = harness.getEl("active-sessions-list");

      // Rapid click #1 (claude, held) -> click #2 (codex, resolves immediately)
      harness.getEl("sessions-tool-claude").listeners.click?.[0]?.({});
      expect(heldClaude).toHaveLength(1);
      expect(heldClaude[0]?.signal?.aborted).toBe(false);

      harness.getEl("sessions-tool-codex").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 25));
      expect(heldClaude[0]?.signal?.aborted).toBe(true);
      expect(harness.collectText(listEl)).toContain("Codex Winner");

      // Now stale claude resolves AFTER codex -> MUST NOT overwrite DOM or corrupt cachedSessions!
      heldClaude[0]?.resolve(
        okJson({
          schemaVersion: 1,
          capturedAt: iso(NOW),
          filter: { status: "all", tool: "claude" },
          sessions: [
            {
              sessionId: "s-claude-stale",
              tool: "claude",
              provider: "anthropic",
              state: "active",
              activityState: "active",
              idle: false,
              ageMs: 1000,
              ageHuman: "1s",
              repo: "stale-repo",
              accountLabel: "CLAUDE STALE OVERWRITE",
              lastActivityAt: iso(NOW),
            },
          ],
          summary: {
            total: 1,
            active: 1,
            idle: 0,
            stalled: 0,
            byTool: { claude: 1, codex: 0, antigravity: 0, gemini: 0 },
            repos: ["stale-repo"],
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 25));

      expect(harness.sessionsUi.getFilterState().tool).toBe("codex");
      expect(harness.collectText(listEl)).toContain("Codex Winner");
      expect(harness.collectText(listEl)).not.toContain("CLAUDE STALE OVERWRITE");

      // Clearing tool filter locally must NOT surface stale claude data from cachedSessions!
      harness.sessionsUi.setFilter({ tool: "" }, { fetchRemote: false });
      expect(harness.collectText(listEl)).not.toContain("CLAUDE STALE OVERWRITE");
      expect(harness.collectText(listEl)).toContain("Claude Initial");
    }

    // --- Test (3): End-to-end #lock-gateway-btn -> lockDashboard() -> sessionSeq++ -> clearSessionsView() against pre-lock 200 and 401 + non-401 usage failure ---
    for (const preLockStatus of [200, 401] as const) {
      const heldPreLock: Array<{ signal?: AbortSignal; resolve: (r: unknown) => void }> = [];
      let failUsageWith500 = false;
      const harness = createCockpitVm((input, init) => {
        const url = String(input);
        if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
        if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
        if (url.startsWith("/api/usage")) {
          if (failUsageWith500) {
            return Promise.resolve(okJson({ error: "Telemetry backend down" }, 500));
          }
          return Promise.resolve(
            okJson(
              baseUsagePayload(
                [
                  {
                    provider: "anthropic",
                    accountLabel: "Claude Active",
                    sessionId: "s-lock-1",
                    cwd: "headrace",
                    status: "active",
                  },
                ],
                [],
              ),
            ),
          );
        }
        if (url.startsWith("/api/sessions")) {
          return new Promise((resolve) => {
            heldPreLock.push({ signal: init?.signal ?? undefined, resolve });
          });
        }
        return Promise.resolve(
          okJson({
            checks: [],
            providers: [],
            runs: [],
            records: [],
            entries: [],
            usageByModel: [],
            activeSessions: [],
            stalledSessions: [],
            explanation: "ok",
            rankedCandidates: [],
            disqualified: [],
            packName: "Backend",
            packId: "backend-cicd",
            inventory: { hasCrossFamilyDiversity: true },
            nodes: [],
          }),
        );
      });

      await new Promise((r) => setTimeout(r, 40));
      const listEl = harness.getEl("active-sessions-list");
      const repoRow = harness.getEl("sessions-repo-chips");
      expect(listEl.children).toHaveLength(1);
      expect(repoRow.style.display).toBe("flex");

      // Trigger in-flight /api/sessions request BEFORE locking
      harness.getEl("sessions-status-active").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 15));
      expect(heldPreLock).toHaveLength(1);
      expect(heldPreLock[0]?.signal?.aborted).toBe(false);

      // End-to-end click on #lock-gateway-btn -> lockDashboard() -> sessionSeq++ -> clearDashboardDataViews() -> clearSessionsView()
      harness.getEl("lock-gateway-btn").listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 15));

      expect(heldPreLock[0]?.signal?.aborted).toBe(true);
      expect(harness.sessionsUi.getFilterState()).toEqual({ status: "all", tool: "", repo: "" });
      expect(listEl.children).toHaveLength(0);
      expect(repoRow.style.display).toBe("none");
      expect(harness.getEl("auth-banner-msg").textContent).toContain("Dashboard locked.");

      // Resolve pre-lock request with 200 or 401 -> MUST be completely ignored!
      if (preLockStatus === 200) {
        heldPreLock[0]?.resolve(
          okJson({
            schemaVersion: 1,
            capturedAt: iso(NOW),
            filter: { status: "active" },
            sessions: [
              {
                sessionId: "s-prelock-leak",
                tool: "claude",
                provider: "anthropic",
                state: "active",
                activityState: "active",
                idle: false,
                ageMs: 1000,
                ageHuman: "1s",
                repo: "secret-repo",
                accountLabel: "PRELOCK 200 LEAK",
                lastActivityAt: iso(NOW),
              },
            ],
            summary: {
              total: 1,
              active: 1,
              idle: 0,
              stalled: 0,
              byTool: { claude: 1, codex: 0, antigravity: 0, gemini: 0 },
              repos: ["secret-repo"],
            },
          }),
        );
      } else {
        heldPreLock[0]?.resolve(okJson({ error: "Unauthorized" }, 401));
      }
      await new Promise((r) => setTimeout(r, 25));

      expect(listEl.children).toHaveLength(0);
      expect(repoRow.style.display).toBe("none");
      expect(harness.getEl("auth-banner-msg").textContent).toContain("Dashboard locked.");
      expect(harness.getEl("auth-banner-msg").textContent).not.toContain("HTTP 401");

      // Non-401 /api/usage failure (HTTP 500) clears #sessions-repo-chips & aborts in-flight /api/sessions!
      if (preLockStatus === 200) {
        harness.sessionsUi.syncFromUsage(
          [
            {
              provider: "anthropic",
              accountLabel: "Restored",
              sessionId: "s-restored",
              cwd: "headrace",
              status: "active",
            },
          ],
          [],
        );
        expect(repoRow.style.display).toBe("flex");
        harness.getEl("sessions-status-active").listeners.click?.[0]?.({});
        await new Promise((r) => setTimeout(r, 15));
        const inFlightBefore500 = heldPreLock[heldPreLock.length - 1];
        expect(inFlightBefore500?.signal?.aborted).toBe(false);

        failUsageWith500 = true;
        harness.getEl("refresh-usage-btn").listeners.click?.[0]?.({});
        await new Promise((r) => setTimeout(r, 25));
        expect(inFlightBefore500?.signal?.aborted).toBe(true);
        expect(listEl.children).toHaveLength(0);
        expect(repoRow.style.display).toBe("none");
      }
    }

    // --- Test (4): HTML-injection canary rendered strictly via textContent (zero HTML tag nodes) + URLSearchParams fallback ---
    {
      const canary = "<img src=x onerror=alert(1)>";
      const requestedUrls: string[] = [];
      const harness = createCockpitVm(
        (input) => {
          const url = String(input);
          if (url.startsWith("/api/alerts/events")) return Promise.resolve(okJson({}, 503));
          if (url === "/api/pool/status") return Promise.resolve(okJson(basePoolPayload));
          if (url.startsWith("/api/usage")) {
            return Promise.resolve(
              okJson(
                baseUsagePayload(
                  [
                    {
                      provider: "anthropic",
                      accountLabel: `${canary} Claude`,
                      sessionId: "s-xss-1",
                      cwd: canary,
                      model: "claude-opus-4-6",
                      status: "active",
                    },
                  ],
                  [
                    {
                      sessionId: "s-xss-2",
                      tool: "codex",
                      cwd: canary,
                      stopReason: "rate_limit_burst",
                      detail: `<script>alert(1)</script>${canary}`,
                    },
                  ],
                ),
              ),
            );
          }
          if (url.startsWith("/api/sessions")) {
            requestedUrls.push(url);
            return Promise.resolve(
              okJson({
                schemaVersion: 1,
                capturedAt: iso(NOW),
                filter: { status: "all", repo: canary },
                sessions: [
                  {
                    sessionId: "s-xss-1",
                    tool: "claude",
                    provider: "anthropic",
                    state: "active",
                    activityState: "active",
                    idle: false,
                    ageMs: 5000,
                    ageHuman: "5s",
                    repo: canary,
                    accountLabel: `${canary} Claude`,
                    lastActivityAt: iso(NOW - 5000),
                  },
                ],
                summary: {
                  total: 1,
                  active: 1,
                  idle: 0,
                  stalled: 0,
                  byTool: { claude: 1, codex: 0, antigravity: 0, gemini: 0 },
                  repos: [canary],
                },
              }),
            );
          }
          return Promise.resolve(
            okJson({
              checks: [],
              providers: [],
              runs: [],
              records: [],
              entries: [],
              usageByModel: [],
              activeSessions: [],
              stalledSessions: [],
              explanation: "ok",
              rankedCandidates: [],
              disqualified: [],
              packName: "Backend",
              packId: "backend-cicd",
              inventory: { hasCrossFamilyDiversity: true },
              nodes: [],
            }),
          );
        },
        { omitUrlSearchParams: true },
      );

      await new Promise((r) => setTimeout(r, 40));
      const listEl = harness.getEl("active-sessions-list");
      const repoRow = harness.getEl("sessions-repo-chips");

      // Zero injected <img> or <script> DOM tag nodes created; literal canary lives safely in textContent!
      const listTags = harness.collectTags(listEl);
      const repoTags = harness.collectTags(repoRow);
      expect(listTags).not.toContain("img");
      expect(listTags).not.toContain("script");
      expect(repoTags).not.toContain("img");
      expect(repoTags).not.toContain("script");
      expect(harness.collectText(listEl)).toContain(canary);
      expect(harness.collectText(repoRow)).toContain(canary);

      // Clicking the canary repo chip works cleanly even when URLSearchParams is absent in minimal node:vm!
      const canaryChip = harness.findBtnByText(repoRow, canary);
      expect(canaryChip).not.toBeNull();
      canaryChip?.listeners.click?.[0]?.({});
      await new Promise((r) => setTimeout(r, 25));
      expect(requestedUrls).toEqual([`/api/sessions?repo=${encodeURIComponent(canary)}`]);
      expect(harness.collectTags(listEl)).not.toContain("img");
      expect(harness.collectText(listEl)).toContain(canary);
    }
  });
});
