import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  HeadraceStore,
  type LocalTelemetrySnapshot,
  type RepoUsageBreakdown,
  createDemoPool,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderUsageReposScriptJs,
  renderUsageReposSectionHtml,
  renderUsageReposStylesCss,
} from "../src/dashboardUsageRepos.js";
import {
  HEADRACE_MCP_TOOLS,
  type RunningGateway,
  projectSafeLocalTelemetry,
  renderDashboardHtml,
  startGateway,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const tempDirs: string[] = [];
const gateways: RunningGateway[] = [];

function makeTempDir(prefix = "headrace-v13-usage-repo-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (gateways.length > 0) {
    const gw = gateways.pop();
    if (gw) await gw.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTelemetryFixture(nowMs: number): LocalTelemetrySnapshot {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  const anthropicPatientRepo: RepoUsageBreakdown = {
    repo: "patient-backend",
    inputTokens: 9_000,
    outputTokens: 2_000,
    totalTokens: 11_000,
    estimatedCostUsd: 0.4,
    turns: 2,
    sessions: 1,
    activeSessions: 0,
    stalledSessions: 0,
    providers: ["anthropic"],
    topModels: ["claude-sonnet-4-6"],
    byProvider: [{ provider: "anthropic", turns: 2, totalTokens: 11_000, estimatedCostUsd: 0.4 }],
    windowHours: 24,
  };
  const anthropicRepos: RepoUsageBreakdown[] = [
    {
      repo: "headrace",
      inputTokens: 15_000,
      outputTokens: 3_000,
      totalTokens: 18_000,
      estimatedCostUsd: 0.65,
      turns: 4,
      sessions: 2,
      activeSessions: 0,
      stalledSessions: 0,
      providers: ["anthropic"],
      topModels: ["claude-opus-4-6"],
      byProvider: [
        { provider: "anthropic", turns: 4, totalTokens: 18_000, estimatedCostUsd: 0.65 },
      ],
      windowHours: 24,
    },
    anthropicPatientRepo,
  ];
  const openaiRepos: RepoUsageBreakdown[] = [
    {
      repo: "headrace",
      inputTokens: 12_000,
      outputTokens: 2_500,
      totalTokens: 14_500,
      estimatedCostUsd: 0.35,
      turns: 3,
      sessions: 1,
      activeSessions: 0,
      stalledSessions: 0,
      providers: ["openai"],
      topModels: ["gpt-5.3-codex"],
      byProvider: [{ provider: "openai", turns: 3, totalTokens: 14_500, estimatedCostUsd: 0.35 }],
      windowHours: 24,
    },
  ];
  const mergedRepos: RepoUsageBreakdown[] = [
    {
      repo: "headrace",
      inputTokens: 27_000,
      outputTokens: 5_500,
      totalTokens: 32_500,
      estimatedCostUsd: 1.0,
      turns: 7,
      sessions: 3,
      activeSessions: 1,
      stalledSessions: 1,
      providers: ["anthropic", "openai"],
      topModels: ["claude-opus-4-6", "gpt-5.3-codex"],
      byProvider: [
        { provider: "anthropic", turns: 4, totalTokens: 18_000, estimatedCostUsd: 0.65 },
        { provider: "openai", turns: 3, totalTokens: 14_500, estimatedCostUsd: 0.35 },
      ],
      windowHours: 24,
    },
    anthropicPatientRepo,
  ];

  return {
    capturedAt: iso(0),
    providers: [
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-code-primary",
        label: "Claude Code (Default)",
        installed: true,
        authenticated: true,
        planTier: "max_20x",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
        windows: [],
        activeSessions: [
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Default)",
            sessionId: "cl-sess-1",
            cwd: "/Users/secretuser/headrace",
            model: "claude-opus-4-6",
            status: "running",
            updatedAt: iso(-60_000),
            source: "claude_sessions",
          },
        ],
        usage: [
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Default)",
            model: "claude-opus-4-6",
            inputTokens: 15_000,
            outputTokens: 3_000,
            estimatedCostUsd: 0.65,
            turns: 4,
            windowHours: 24,
          },
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Default)",
            model: "claude-sonnet-4-6",
            inputTokens: 9_000,
            outputTokens: 2_000,
            estimatedCostUsd: 0.4,
            turns: 2,
            windowHours: 24,
          },
        ],
        usageByRepo: anthropicRepos,
        configDir: "/Users/secretuser/.claude",
        advisories: [],
      },
      {
        provider: "openai",
        adapterKind: "codex_cli",
        accountId: "codex-host",
        label: "Codex (Host)",
        installed: true,
        authenticated: true,
        planTier: "pro",
        models: ["gpt-5.3-codex"],
        windows: [],
        activeSessions: [],
        usage: [
          {
            provider: "openai",
            accountLabel: "Codex (Host)",
            model: "gpt-5.3-codex",
            inputTokens: 12_000,
            outputTokens: 2_500,
            estimatedCostUsd: 0.35,
            turns: 3,
            windowHours: 24,
          },
        ],
        usageByRepo: openaiRepos,
        configDir: "/Users/secretuser/.codex",
        advisories: [],
      },
    ],
    activeSessions: [
      {
        provider: "anthropic",
        accountLabel: "Claude Code (Default)",
        sessionId: "cl-sess-1",
        cwd: "/Users/secretuser/headrace",
        model: "claude-opus-4-6",
        status: "running",
        updatedAt: iso(-60_000),
        source: "claude_sessions",
      },
    ],
    stalledSessions: [
      {
        sessionId: "cl-stalled-1",
        tool: "claude",
        cwd: "/Users/secretuser/headrace/.worktrees/feat-auth",
        lastActivityAt: iso(-120_000),
        stopReason: "rate_limit_burst",
        detail: "Hit 429 in /Users/secretuser/headrace",
      },
    ],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Code (Default)",
        model: "claude-opus-4-6",
        inputTokens: 15_000,
        outputTokens: 3_000,
        estimatedCostUsd: 0.65,
        turns: 4,
        windowHours: 24,
      },
      {
        provider: "anthropic",
        accountLabel: "Claude Code (Default)",
        model: "claude-sonnet-4-6",
        inputTokens: 9_000,
        outputTokens: 2_000,
        estimatedCostUsd: 0.4,
        turns: 2,
        windowHours: 24,
      },
      {
        provider: "openai",
        accountLabel: "Codex (Host)",
        model: "gpt-5.3-codex",
        inputTokens: 12_000,
        outputTokens: 2_500,
        estimatedCostUsd: 0.35,
        turns: 3,
        windowHours: 24,
      },
    ],
    usageByRepo: mergedRepos,
    totalEstimatedCostUsd: 1.4,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("v1.3.0 Pillar 3 — Gateway /api/usage, MCP headrace_usage, PII projection, and Cockpit node:vm", () => {
  it("GET /api/usage returns byRepo, filters by ?repo= & ?provider=, and returns 400 on invalid ?repo=", async () => {
    const homeDir = makeTempDir();
    const store = new HeadraceStore(homeDir);
    const pool = createDemoPool(NOW);
    const gw = await startGateway({
      port: 0,
      host: "127.0.0.1",
      accounts: pool,
      store,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeTelemetryFixture(NOW),
    });
    gateways.push(gw);

    // 1. Full GET /api/usage
    const resAll = await fetch(`${gw.url}/api/usage`);
    expect(resAll.status).toBe(200);
    const bodyAll = (await resAll.json()) as {
      byRepo: RepoUsageBreakdown[];
      activeSessions: Array<{ cwd?: string }>;
      stalledSessions: Array<{ cwd?: string }>;
    };
    expect(bodyAll.byRepo.map((r) => r.repo)).toEqual(["headrace", "patient-backend"]);
    expect(bodyAll.byRepo[0]?.estimatedCostUsd).toBe(1.0);
    expect(bodyAll.byRepo[0]?.activeSessions).toBe(1);
    expect(bodyAll.byRepo[0]?.stalledSessions).toBe(1);
    expect(bodyAll.byRepo[0]?.providers).toEqual(["anthropic", "openai"]);
    // Zero raw paths or username leakage anywhere in payload
    expect(JSON.stringify(bodyAll)).not.toContain("secretuser");
    expect(JSON.stringify(bodyAll)).not.toContain("/Users/");

    // 2. Filtered by ?repo=headrace
    const resRepo = await fetch(`${gw.url}/api/usage?repo=headrace`);
    expect(resRepo.status).toBe(200);
    const bodyRepo = (await resRepo.json()) as { byRepo: RepoUsageBreakdown[] };
    expect(bodyRepo.byRepo).toHaveLength(1);
    expect(bodyRepo.byRepo[0]?.repo).toBe("headrace");

    // 3. Filtered by ?provider=openai
    const resProv = await fetch(`${gw.url}/api/usage?provider=openai`);
    expect(resProv.status).toBe(200);
    const bodyProv = (await resProv.json()) as { byRepo: RepoUsageBreakdown[] };
    expect(bodyProv.byRepo).toHaveLength(1);
    expect(bodyProv.byRepo[0]?.repo).toBe("headrace");
    expect(bodyProv.byRepo[0]?.estimatedCostUsd).toBe(0.35);
    expect(bodyProv.byRepo[0]?.providers).toEqual(["openai"]);

    // 4. Invalid ?repo= values -> HTTP 400
    for (const bad of [
      "../etc",
      "/Users/foo/bar",
      "alice@example.com",
      "__proto__",
      "d8bb072f-b0c3-4a91-9d5c-4aaa45c4e733",
      "sk-proj-1234567890abcdefghijklmnop",
    ]) {
      const badRes = await fetch(`${gw.url}/api/usage?repo=${encodeURIComponent(bad)}`);
      expect(badRes.status).toBe(400);
    }
  });

  it("MCP headrace_usage returns byRepo, supports optional repo filter, rejects bad repo with -32602, and keeps 26 tools", async () => {
    expect(HEADRACE_MCP_TOOLS).toHaveLength(26);

    const homeDir = makeTempDir();
    const store = new HeadraceStore(homeDir);
    const pool = createDemoPool(NOW);
    const gw = await startGateway({
      port: 0,
      host: "127.0.0.1",
      accounts: pool,
      store,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeTelemetryFixture(NOW),
    });
    gateways.push(gw);

    const mcpCall = async (id: number, args: Record<string, unknown>) => {
      const res = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "headrace_usage", arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        result?: { structuredContent: { byRepo: RepoUsageBreakdown[] } };
        error?: { code: number; message: string };
      };
    };

    // Unfiltered
    const allRes = await mcpCall(1, {});
    expect(allRes.error).toBeUndefined();
    expect(allRes.result?.structuredContent.byRepo.map((r) => r.repo)).toEqual([
      "headrace",
      "patient-backend",
    ]);

    // Filtered by repo
    const repoRes = await mcpCall(2, { repo: "patient-backend" });
    expect(repoRes.error).toBeUndefined();
    expect(repoRes.result?.structuredContent.byRepo).toHaveLength(1);
    expect(repoRes.result?.structuredContent.byRepo[0]?.repo).toBe("patient-backend");

    // Invalid repo -> JSON-RPC -32602
    for (const badRepo of ["../etc", "/Users/alice/headrace", "alice@corp.io", "__proto__", 123]) {
      const errRes = await mcpCall(3, { repo: badRepo });
      expect(errRes.error?.code).toBe(-32602);
    }
  });

  it("projectSafeLocalTelemetry redacts homeDir username in cwd to ~home and scrubs dirty usageByRepo entries", () => {
    const realHome = os.homedir();
    const raw = makeTelemetryFixture(NOW);
    raw.activeSessions.push({
      provider: "anthropic",
      accountLabel: "Claude Code (Default)",
      sessionId: "home-sess",
      cwd: realHome,
      status: "active",
      updatedAt: new Date(NOW).toISOString(),
      source: "claude_sessions",
    });
    raw.usageByRepo = [
      ...(raw.usageByRepo ?? []),
      {
        repo: "alice@example.com",
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        estimatedCostUsd: 0.01,
        turns: 1,
        sessions: 1,
        activeSessions: 0,
        stalledSessions: 0,
        providers: ["openai"],
        topModels: ["gpt-5.3-codex", "secret-alice@example.com"],
        byProvider: [{ provider: "openai", turns: 1, totalTokens: 150, estimatedCostUsd: 0.01 }],
      },
    ];

    const safe = projectSafeLocalTelemetry(raw);
    const homeSess = safe.activeSessions.find((s) => s.sessionId === "home-sess");
    expect(homeSess?.cwd).toBe("~home");
    expect(safe.stalledSessions[0]?.cwd).toBe("headrace");

    const dirtyRow = safe.usageByRepo?.find((r) => r.totalTokens === 150);
    expect(dirtyRow?.repo).toBe("unknown");
    expect(JSON.stringify(safe)).not.toContain("alice@example.com");
    expect(JSON.stringify(safe)).not.toContain("secretuser");
    expect(JSON.stringify(safe)).not.toContain(realHome);
  });

  it("Cockpit dashboardUsageRepos obeys strict zero-XSS / minimal node:vm invariants and renders + clears #usage-repos-wrap", async () => {
    const moduleOutputs = [
      renderUsageReposStylesCss(),
      renderUsageReposSectionHtml(),
      renderUsageReposScriptJs(),
    ].join("\n");
    const html = renderDashboardHtml();

    for (const target of [moduleOutputs, html]) {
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
        expect(target).not.toContain(forbidden);
      }
      expect(target).not.toMatch(/\beval\s*\(/);
    }

    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();
    expect(inlineScript).not.toContain("querySelector");
    expect(inlineScript).not.toContain("classList");
    expect(
      () => new vm.Script(inlineScript, { filename: "v13-cockpit-usage-repos.js" }),
    ).not.toThrow();
    expect(html).toContain('id="usage-repos-section"');
    expect(html).toContain('id="usage-repos-wrap"');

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
        className: "",
        title: "",
        value: id === "usage-window-select" ? "24" : "",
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
          this.children = [];
          this.options = [];
          this.append(...nodes);
        },
        addEventListener(ev: string, fn: (e?: unknown) => void) {
          const list = this.listeners[ev] ?? [];
          list.push(fn);
          this.listeners[ev] = list;
        },
        scrollIntoView() {},
        focus() {},
      };
      if (id) elements.set(id, node);
      return node;
    };

    const getOrCreate = (id: string): MockEl => {
      let existing = elements.get(id);
      if (!existing) {
        existing = makeEl("div", id);
      }
      return existing;
    };

    const collectText = (node: MockEl): string =>
      [node.textContent, ...node.children.map(collectText)].filter(Boolean).join(" ");

    const sandboxFetch = async (url: string) => {
      if (url.startsWith("/api/usage")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            capturedAt: new Date(NOW).toISOString(),
            windowHours: 24,
            totals: {
              totalLocalTokens: 32_500,
              localEstimatedCostUsd: 1.4,
              estimatedRescuedSpilloverUsd: 0.25,
              estimatedAvoidedPaygUsd: 1.4,
            },
            byModel: [],
            byRepo: [
              {
                repo: "headrace",
                inputTokens: 27_000,
                outputTokens: 5_500,
                totalTokens: 32_500,
                estimatedCostUsd: 1.0,
                turns: 7,
                sessions: 3,
                activeSessions: 2,
                stalledSessions: 1,
                providers: ["anthropic", "openai"],
                topModels: ["claude-opus-4-6", "gpt-5.3-codex"],
                byProvider: [],
              },
              {
                repo: "patient-backend",
                inputTokens: 9_000,
                outputTokens: 2_000,
                totalTokens: 11_000,
                estimatedCostUsd: 0.4,
                turns: 2,
                sessions: 1,
                activeSessions: 0,
                stalledSessions: 0,
                providers: ["anthropic"],
                topModels: ["claude-sonnet-4-6"],
                byProvider: [],
              },
            ],
            activeSessions: [],
            stalledSessions: [],
            runway: { entries: [], summary: {} },
          }),
        };
      }
      if (url.startsWith("/api/pool/status")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            summary: {
              totalAccounts: 1,
              healthyAccounts: 1,
              urgentDrainAccounts: [],
              throttledAccounts: 0,
              authExpiredAccounts: 0,
            },
            accounts: [],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const sandbox: Record<string, unknown> = {
      document: {
        getElementById: getOrCreate,
        createElement: (tag: string) => makeEl(tag),
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        addEventListener: () => {},
      },
      window: { location: { origin: "http://127.0.0.1:8787" } },
      navigator: {},
      fetch: sandboxFetch,
      URL,
      URLSearchParams,
      AbortController,
      setTimeout,
      clearTimeout,
      console,
      Date,
      Math,
      JSON,
      Map,
      Set,
      Array,
      Object,
      Number,
      String,
      Boolean,
      RegExp,
      Promise,
    };
    sandbox.globalThis = sandbox;

    vm.runInNewContext(inlineScript, sandbox, { filename: "v13-cockpit-usage-repos.js" });

    // Wait for async initialization fetch microtasks
    await new Promise((r) => setTimeout(r, 40));

    const wrap = getOrCreate("usage-repos-wrap");
    const renderedText = collectText(wrap);
    expect(renderedText).toContain("headrace");
    expect(renderedText).toContain("patient-backend");
    expect(renderedText).toContain("$1.0000");
    expect(renderedText).toContain("71.4%");
    expect(renderedText).toContain("32.5k tok");
    expect(renderedText).toContain("7 turns");
    expect(renderedText).toContain("2 active");
    expect(renderedText).toContain("1 stalled");
    expect(renderedText).toContain("anthropic");
    expect(renderedText).toContain("openai");

    // Verify proportional bar fill widths rendered
    const listEl = wrap.children[0];
    expect(listEl?.children).toHaveLength(2);
    const firstBarFill = listEl?.children[0]?.children[1]?.children[0];
    const secondBarFill = listEl?.children[1]?.children[1]?.children[0];
    expect(firstBarFill?.style.width).toBe("100%");
    expect(secondBarFill?.style.width).toBe("40%");

    // Verify empty state renders cleanly
    const ui = sandbox.__headraceUsageReposUi as {
      renderUsageByRepo: (rows: unknown[], hours: number) => void;
      clearUsageReposView: () => void;
    };
    ui.renderUsageByRepo([], 24);
    expect(collectText(wrap)).toContain("No repo or workspace spend recorded");

    // Verify adversarial XSS payloads render purely as inert textContent (zero <script> elements created)
    ui.renderUsageByRepo(
      [
        {
          repo: "<script>alert(1)</script>",
          estimatedCostUsd: 0.5,
          totalTokens: 1000,
          turns: 1,
          providers: ["<img src=x>"],
          topModels: ["<svg onload=alert(1)>"],
        },
      ],
      24,
    );
    const collectTags = (node: MockEl): string[] => [
      node.tag,
      ...node.children.flatMap(collectTags),
    ];
    expect(collectTags(wrap)).not.toContain("script");
    expect(collectTags(wrap)).not.toContain("img");
    expect(collectTags(wrap)).not.toContain("svg");
    expect(collectText(wrap)).toContain("<script>alert(1)</script>");

    // Verify Lock Session clears #usage-repos-wrap
    expect(wrap.children.length).toBeGreaterThan(0);
    const lockBtn = getOrCreate("lock-gateway-btn");
    for (const fn of lockBtn.listeners.click ?? []) {
      fn();
    }
    expect(wrap.children).toHaveLength(0);

    // Verify projectSafeLocalTelemetry scrubs secrets/emails inside nested byProvider[].topModels
    const rawWithNestedSecret = makeTelemetryFixture(NOW);
    rawWithNestedSecret.usageByRepo = [
      {
        repo: "headrace",
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        estimatedCostUsd: 0.25,
        turns: 2,
        sessions: 1,
        activeSessions: 0,
        stalledSessions: 0,
        providers: ["anthropic"],
        topModels: [
          "claude-opus-4-6",
          "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
          "/Users/secretperson/models/llama.gguf",
          "C:/Users/secretperson/models/qwen.gguf",
          "file:///Users/secretperson/models/qwen.gguf",
        ],
        byProvider: [
          {
            provider: "anthropic",
            turns: 2,
            totalTokens: 1500,
            estimatedCostUsd: 0.25,
            topModels: [
              "claude-opus-4-6",
              "alice@example.com",
              "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
              "/Users/secretperson/models/llama.gguf",
              "C:/Users/secretperson/models/qwen.gguf",
              "file:///Users/secretperson/models/qwen.gguf",
            ],
          },
        ],
      },
    ];
    const safeProjected = projectSafeLocalTelemetry(rawWithNestedSecret);
    const safeStr = JSON.stringify(safeProjected.usageByRepo);
    expect(safeStr).not.toContain("alice@example.com");
    expect(safeStr).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456");
    expect(safeStr).not.toContain("secretperson");
    expect(safeStr).not.toContain("llama.gguf");
    expect(safeProjected.usageByRepo?.[0]?.topModels).toEqual(["claude-opus-4-6"]);
    expect(safeProjected.usageByRepo?.[0]?.byProvider[0]?.topModels).toEqual(["claude-opus-4-6"]);
  });
});
