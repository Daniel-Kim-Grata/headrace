import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  type AccountRecord,
  type ArenaRunRecord,
  HeadraceStore,
  type SwarmRunRecord,
  writeJsonAtomic,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderArenaReplayTriggerHtml,
  renderReplayModalHtml,
  renderReplayScriptJs,
  renderReplayStylesCss,
  renderSwarmReplayTriggerHtml,
} from "../src/dashboardReplay.js";
import { type RunningGateway, renderDashboardHtml, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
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

function makeDemoAccounts(): AccountRecord[] {
  return [
    {
      id: "claude-max",
      label: "Claude Max",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(NOW),
        source: "mock",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 2 * DAY_MS),
          },
        ],
      },
    },
  ];
}

function seedSwarmAndArena(store: HeadraceStore): {
  swarm: SwarmRunRecord;
  arena: ArenaRunRecord;
} {
  const swarm: SwarmRunRecord = {
    schemaVersion: 1,
    swarmId: "swarm-exp-01",
    goal: "Audit checkout API at /Users/alice/secret/repo for alice@corp.com",
    topology: "debate",
    status: "completed",
    workspacePath: "/Users/alice/secret/repo",
    preset: "balanced",
    createdAt: iso(NOW - 5_000),
    updatedAt: iso(NOW),
    completedAt: iso(NOW),
    spec: {
      swarmId: "swarm-exp-01",
      goal: "Audit checkout API",
      topology: "debate",
      debateRounds: 2,
      workers: [],
    },
    results: [
      {
        workerId: "debate-r1-d1",
        role: "researcher",
        title: "Round 1 Draft — Debater A",
        round: 1,
        debaterSlot: 1,
        status: "completed",
        provider: "anthropic",
        modelId: "claude-opus-4-6",
        family: "anthropic",
        accountLabel: "Claude Max (acct_99999999)",
        worktreePath: "/Users/alice/secret/repo/.wt/a",
        branchName: "secret-branch",
        startedAt: iso(NOW - 5_000),
        completedAt: iso(NOW - 3_000),
        durationMs: 2_000,
        attempts: 1,
        output: "1. **Proposal** — Enforce idempotency keys.",
        usage: { inputTokens: 500, outputTokens: 300, totalTokens: 800, estimatedCostUsd: 0 },
      },
      {
        workerId: "debate-r2-d1",
        role: "reviewer",
        title: "Round 2 Critique — Debater A",
        round: 2,
        debaterSlot: 1,
        status: "completed",
        provider: "anthropic",
        modelId: "claude-opus-4-6",
        family: "anthropic",
        startedAt: iso(NOW - 2_800),
        completedAt: iso(NOW - 1_000),
        durationMs: 1_800,
        attempts: 2,
        output: "1. **Blind Spots** — Replay window expiry race.",
        usage: { inputTokens: 600, outputTokens: 400, totalTokens: 1_000, estimatedCostUsd: 0 },
      },
    ],
    synthesis: {
      workerId: "synthesizer",
      role: "synthesizer",
      title: "Judge Synthesis",
      status: "completed",
      provider: "google",
      modelId: "gemini-2.5-pro",
      family: "google",
      startedAt: iso(NOW - 1_000),
      completedAt: iso(NOW),
      durationMs: 1_000,
      attempts: 1,
      output: [
        "## 1. Battle-Tested Consensus Answer",
        "- Require signed idempotency keys (never log sk-proj-1234567890abcdef).",
        "## 2. Blind Spots & Edge Cases Caught in Debate",
        "- Key TTL expiry races with payment retries.",
      ].join("\n"),
      usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1_000, estimatedCostUsd: 0 },
    },
    events: [],
  };

  const arena: ArenaRunRecord = {
    schemaVersion: 1,
    arenaId: "arena-exp-01",
    createdAt: iso(NOW - 4_000),
    completedAt: iso(NOW - 500),
    status: "completed",
    dryRun: false,
    prompt: "Benchmark parser design for /Users/alice/secret/repo",
    promptHash: "hash1",
    taskClass: "backend_implementation",
    preset: "balanced",
    weight: "medium",
    trustTier: "private",
    requireZeroDataRetention: false,
    plan: [],
    contestants: [
      {
        slotIndex: 0,
        accountId: "claude-max",
        accountLabel: "Claude Max alice@corp.com",
        provider: "anthropic",
        family: "anthropic",
        modelId: "claude-opus-4-6",
        billingKind: "subscription",
        status: "completed",
        output: "Use zero-copy byte scanner.",
        startedAt: iso(NOW - 4_000),
        completedAt: iso(NOW - 2_000),
        durationMs: 2_000,
        ttftMs: 250,
        queueWaitMs: 5,
        streamingNative: true,
        tokensPerSec: 70,
        usage: { promptTokens: 300, completionTokens: 500, totalTokens: 800 },
        estimatedApiEquivalentUsd: 0.02,
        estimatedAvoidedPaygUsd: 0.02,
        quotaImpact: {
          beforeRemainingPercent: 85,
          afterRemainingPercent: 84.8,
          deltaPercent: -0.2,
          spilloverUrgency: 0.3,
          paceRatio: 1.0,
          rescuedSpillover: false,
          billingKind: "subscription",
        },
      },
    ],
    judge: {
      status: "completed",
      judgeAccountId: "gemini-1",
      judgeAccountLabel: "Gemini Pro",
      judgeProvider: "google",
      judgeFamily: "google",
      judgeModelId: "gemini-2.5-pro",
      judgeCrossFamily: true,
      blindOrder: [
        { label: "A", contestantIndex: 0, accountId: "claude-max", modelId: "claude-opus-4-6" },
      ],
      scores: [
        {
          label: "A",
          contestantIndex: 0,
          accountId: "claude-max",
          modelId: "claude-opus-4-6",
          accuracy: 9.5,
          completeness: 9.0,
          clarity: 9.3,
          conciseness: 9.1,
          overallScore: 9.2,
          rationale: "Zero-copy parsing avoids heap churn.",
        },
      ],
      winnerLabel: "A",
      winnerContestantIndex: 0,
      winnerAccountId: "claude-max",
      winnerModelId: "claude-opus-4-6",
      verdictSummary: "Candidate A wins cleanly.",
      durationMs: 900,
    },
    winners: {},
    advisories: [],
    totalDurationMs: 3_500,
    totalEstimatedApiEquivalentUsd: 0.02,
    totalEstimatedAvoidedPaygUsd: 0.02,
  };

  store.saveSwarmRun(swarm);
  writeJsonAtomic(store.arenasPath, {
    schemaVersion: 1,
    updatedAt: iso(NOW),
    runs: [arena],
  });
  return { swarm, arena };
}

describe("Headrace v1.5.0 Gateway Replay Export & Cockpit Modal", () => {
  it("serves Bearer-protected swarm and arena exports with strict headers, validation, and zero PII", async () => {
    const home = makeTempDir("headrace-v15-replay-gw-");
    const store = new HeadraceStore(home);
    seedSwarmAndArena(store);

    const authToken = "test-replay-bearer-token-123456";
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makeDemoAccounts(),
      authToken,
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    const authHeaders = { authorization: `Bearer ${authToken}` };

    // 401 without Bearer
    expect((await fetch(`${gw.url}/api/swarms/swarm-exp-01/export`)).status).toBe(401);
    expect((await fetch(`${gw.url}/api/arena/arena-exp-01/export`)).status).toBe(401);

    // 200 default format=md for swarm
    const swMdRes = await fetch(`${gw.url}/api/swarms/swarm-exp-01/export`, {
      headers: authHeaders,
    });
    expect(swMdRes.status).toBe(200);
    expect(swMdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(swMdRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(swMdRes.headers.get("cache-control")).toBe("no-store");
    expect(swMdRes.headers.get("content-disposition")).toBe(
      'attachment; filename="headrace-swarm-swarm-exp-01.md"',
    );
    const swMd = await swMdRes.text();
    expect(swMd).toContain("# Headrace Swarm Replay: `swarm-exp-01`");
    expect(swMd).toContain("## Debate Rounds & Highlights");
    expect(swMd).not.toContain("/Users/alice/secret/repo");
    expect(swMd).not.toContain("alice@corp.com");
    expect(swMd).not.toContain("sk-proj-1234567890abcdef");
    expect(swMd).not.toContain("acct_99999999");

    // 200 format=json for swarm
    const swJsonRes = await fetch(`${gw.url}/api/swarms/swarm-exp-01/export?format=json`, {
      headers: authHeaders,
    });
    expect(swJsonRes.status).toBe(200);
    expect(swJsonRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(swJsonRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(swJsonRes.headers.get("cache-control")).toBe("no-store");
    expect(swJsonRes.headers.get("content-disposition")).toBe(
      'attachment; filename="headrace-swarm-swarm-exp-01.json"',
    );
    const swDoc = (await swJsonRes.json()) as {
      kind: string;
      id: string;
      totals: { failoverCount: number };
      debate?: { rounds: unknown[] };
    };
    expect(swDoc.kind).toBe("swarm");
    expect(swDoc.id).toBe("swarm-exp-01");
    expect(swDoc.totals.failoverCount).toBe(1);
    expect(swDoc.debate?.rounds).toHaveLength(2);

    // 200 format=md & format=json for arena
    const arMdRes = await fetch(`${gw.url}/api/arena/arena-exp-01/export?format=md`, {
      headers: authHeaders,
    });
    expect(arMdRes.status).toBe(200);
    expect(arMdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(arMdRes.headers.get("content-disposition")).toBe(
      'attachment; filename="headrace-arena-arena-exp-01.md"',
    );
    const arMd = await arMdRes.text();
    expect(arMd).toContain("## Blind Judge Rubric");
    expect(arMd).not.toContain("/Users/alice/secret/repo");
    expect(arMd).not.toContain("alice@corp.com");

    const arJsonRes = await fetch(`${gw.url}/api/arena/arena-exp-01/export?format=json`, {
      headers: authHeaders,
    });
    expect(arJsonRes.status).toBe(200);
    expect(arJsonRes.headers.get("content-disposition")).toBe(
      'attachment; filename="headrace-arena-arena-exp-01.json"',
    );

    // 400 invalid IDs / malformed encoding / traversal / CRLF / prototype keys / invalid format
    for (const badPath of [
      "/api/swarms/%ZZ/export",
      "/api/swarms/..%2Fsecret/export",
      "/api/swarms/__proto__/export",
      "/api/swarms/constructor/export",
      "/api/swarms/swarm-1%0d%0aInjected/export",
      "/api/arena/%ZZ/export",
      "/api/arena/..%2Fetc/export",
      "/api/swarms/swarm-exp-01/export?format=html",
      "/api/swarms/swarm-exp-01/export?format=",
      "/api/swarms/swarm-exp-01/export?format=md&format=json",
      "/api/swarms/swarm-exp-01/export?format=md&format=md",
      "/api/arena/arena-exp-01/export?format=yaml",
      "/api/arena/arena-exp-01/export?format=md&format=json",
      "/api/arena/arena-exp-01/export?format=json&format=md",
    ]) {
      const badRes = await fetch(`${gw.url}${badPath}`, { headers: authHeaders });
      expect(badRes.status, `expected 400 for ${badPath}`).toBe(400);
    }

    // 404 missing IDs
    expect(
      (await fetch(`${gw.url}/api/swarms/swarm-missing-999/export`, { headers: authHeaders }))
        .status,
    ).toBe(404);
    expect(
      (await fetch(`${gw.url}/api/arena/arena-missing-999/export`, { headers: authHeaders }))
        .status,
    ).toBe(404);

    // 405 non-GET with Allow: GET
    for (const method of ["POST", "PUT", "DELETE"]) {
      const swMethodRes = await fetch(`${gw.url}/api/swarms/swarm-exp-01/export`, {
        method,
        headers: authHeaders,
      });
      expect(swMethodRes.status).toBe(405);
      expect(swMethodRes.headers.get("allow")).toBe("GET");

      const arMethodRes = await fetch(`${gw.url}/api/arena/arena-exp-01/export`, {
        method,
        headers: authHeaders,
      });
      expect(arMethodRes.status).toBe(405);
      expect(arMethodRes.headers.get("allow")).toBe("GET");
    }
  });

  it("enforces zero-XSS & minimal node:vm compatibility in dashboardReplay.ts and Cockpit modal lifecycle", async () => {
    const fragments = [
      renderReplayStylesCss(),
      renderSwarmReplayTriggerHtml(),
      renderArenaReplayTriggerHtml(),
      renderReplayModalHtml(),
      renderReplayScriptJs(),
    ].join("\n");
    const html = renderDashboardHtml();

    for (const target of [fragments, html]) {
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
    expect(html).toContain('<span class="kbd">1</span>–<span class="kbd">0</span> Jump Sections');
    expect(html).not.toContain(
      '<span class="kbd">1</span>–<span class="kbd">8</span> Jump Sections',
    );
    expect(() => new vm.Script(inlineScript, { filename: "v15-replay-cockpit.js" })).not.toThrow();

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
      href: string;
      download: string;
      style: Record<string, string>;
      children: MockEl[];
      listeners: Record<string, Array<(ev?: unknown) => void>>;
      clicked: boolean;
      removed: boolean;
      setAttribute: (k: string, v: string) => void;
      append: (...nodes: MockEl[]) => void;
      replaceChildren: (...nodes: MockEl[]) => void;
      addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
      click: () => void;
      remove: () => void;
    }

    const elements = new Map<string, MockEl>();
    const docListeners: Record<string, Array<(ev?: unknown) => void>> = {};
    const createdLinks: MockEl[] = [];

    const makeEl = (tag = "div", id = ""): MockEl => {
      const node: MockEl = {
        id,
        tag,
        tagName: tag.toUpperCase(),
        className: "",
        title: "",
        value: "",
        checked: false,
        disabled: id === "swarm-replay-btn" || id === "arena-replay-btn",
        textContent: "",
        href: "",
        download: "",
        style: id === "replay-modal" ? { display: "none" } : {},
        children: [],
        listeners: {},
        clicked: false,
        removed: false,
        setAttribute() {},
        append(...nodes: MockEl[]) {
          for (const n of nodes) {
            this.children.push(n);
            if (n.id) elements.set(n.id, n);
          }
        },
        replaceChildren(...nodes: MockEl[]) {
          this.children.length = 0;
          this.append(...nodes);
        },
        addEventListener(ev: string, fn: (e?: unknown) => void) {
          this.listeners[ev] ??= [];
          this.listeners[ev].push(fn);
        },
        click() {
          this.clicked = true;
        },
        remove() {
          this.removed = true;
        },
      };
      if (id) elements.set(id, node);
      if (tag === "a") createdLinks.push(node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);
    const bodyEl = makeEl("body", "__body__");
    getEl("connect-target").value = "mcp";
    getEl("swarm-replay-btn").disabled = true;
    getEl("arena-replay-btn").disabled = true;
    getEl("replay-modal").style.display = "none";

    const copiedTexts: string[] = [];
    let pendingClipboardResolve: (() => void) | null = null;
    let holdNextClipboard = false;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const deferredRevokeTimers: Array<() => void> = [];
    const slowResolvers: Array<(value: unknown) => void> = [];
    const capturedSlowSignals: AbortSignal[] = [];
    let failNextSwarmLaunch = false;
    let nextSwarmLaunchCounter = 0;

    const mockSwarmDoc = {
      schemaVersion: 1,
      kind: "swarm",
      id: "swarm-vm-1",
      status: "completed",
      title: "Debate migration plan",
      topology: "debate",
      preset: "balanced",
      createdAt: iso(NOW),
      totalDurationMs: 4_000,
      totals: {
        spanCount: 2,
        completedCount: 2,
        failedCount: 0,
        inputTokens: 800,
        outputTokens: 400,
        totalTokens: 1_200,
        estimatedCostUsd: 0,
        estimatedAvoidedPaygUsd: 0.03,
        failoverCount: 1,
      },
      waterfall: [
        {
          id: "debate-r1-d1",
          label: "Debater A",
          kind: "worker",
          round: 1,
          status: "completed",
          modelId: "claude-opus-4-6",
          startOffsetMs: 0,
          durationMs: 2_500,
          inputTokens: 500,
          outputTokens: 250,
          totalTokens: 750,
          estimatedCostUsd: 0,
          estimatedAvoidedPaygUsd: 0.02,
        },
        {
          id: "synthesizer",
          label: "Judge",
          kind: "synthesizer",
          status: "completed",
          modelId: "gemini-2.5-pro",
          startOffsetMs: 2_500,
          durationMs: 1_500,
          inputTokens: 300,
          outputTokens: 150,
          totalTokens: 450,
          estimatedCostUsd: 0,
          estimatedAvoidedPaygUsd: 0.01,
        },
      ],
      modelSummary: [],
      debate: {
        rounds: [{ round: 1, participants: 1, completed: 1, avgDurationMs: 2_500 }],
        highlights: {
          consensus: ["Use idempotent CDC backfill."],
          blindSpots: ["Watch lock timeout."],
          dissent: [],
          provenance: ["Debater A (R1): claude-opus-4-6"],
        },
      },
      synthesisSummary: "Use idempotent CDC backfill.",
    };
    const mockSwarmMd = "# Headrace Swarm Replay: `swarm-vm-1`\n";
    const mockArenaDoc = {
      schemaVersion: 1,
      kind: "arena",
      id: "arena-vm-1",
      status: "completed",
      title: "Compare ring buffers vs channels",
      taskClass: "backend_implementation",
      preset: "balanced",
      createdAt: iso(NOW),
      totalDurationMs: 2_600,
      totals: {
        spanCount: 2,
        completedCount: 2,
        failedCount: 0,
        inputTokens: 400,
        outputTokens: 600,
        totalTokens: 1_000,
        estimatedCostUsd: 0,
        estimatedAvoidedPaygUsd: 0.01,
        failoverCount: 0,
      },
      waterfall: [
        {
          id: "contestant-1",
          label: "#1 claude-sonnet-4-6",
          kind: "contestant",
          status: "completed",
          modelId: "claude-sonnet-4-6",
          startOffsetMs: 0,
          durationMs: 1_800,
          ttftMs: 290,
          inputTokens: 400,
          outputTokens: 600,
          totalTokens: 1_000,
          estimatedCostUsd: 0,
          estimatedAvoidedPaygUsd: 0.01,
        },
        {
          id: "judge",
          label: "Blind Judge (gemini-2.5-pro)",
          kind: "judge",
          status: "completed",
          modelId: "gemini-2.5-pro",
          startOffsetMs: 1_800,
          durationMs: 800,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          estimatedAvoidedPaygUsd: 0,
        },
      ],
      modelSummary: [],
      judge: {
        status: "completed",
        judgeModelId: "gemini-2.5-pro",
        judgeFamily: "google",
        crossFamily: true,
        winnerModelId: "claude-sonnet-4-6",
        verdictSummary: "Candidate A wins on bounded latency.",
        scores: [
          {
            label: "A",
            modelId: "claude-sonnet-4-6",
            overallScore: 9.3,
            accuracy: 9.4,
            completeness: 9.2,
            clarity: 9.3,
            conciseness: 9.1,
            rationale: "Clear memory ordering analysis.",
          },
        ],
      },
    };
    const mockArenaMd = "# Headrace Arena Replay: `arena-vm-1`\n";

    const mockFetch = (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pool/status") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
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
        });
      }
      if (url === "/api/swarms/swarm-vm-1/export?format=json") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => mockSwarmDoc,
        });
      }
      if (url === "/api/swarms/swarm-vm-1/export?format=md") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => mockSwarmMd,
        });
      }
      if (url === "/api/swarms/swarm-live-1/export?format=json") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ...mockSwarmDoc, id: "swarm-live-1" }),
        });
      }
      if (url === "/api/swarms/swarm-live-1/export?format=md") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => "# Headrace Swarm Replay: `swarm-live-1`\n",
        });
      }
      if (url === "/api/swarms/swarm-401-json/export?format=json") {
        return Promise.resolve({
          ok: false,
          status: 401,
          headers: new Headers(),
          json: async () => ({ error: "Unauthorized" }),
        });
      }
      if (url === "/api/swarms/swarm-401-json/export?format=md") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => mockSwarmMd,
        });
      }
      if (url === "/api/arena/arena-401-md/export?format=json") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => mockArenaDoc,
        });
      }
      if (url === "/api/arena/arena-401-md/export?format=md") {
        return Promise.resolve({
          ok: false,
          status: 401,
          headers: new Headers(),
          json: async () => ({ error: "Unauthorized" }),
          text: async () => "",
        });
      }
      if (url === "/api/swarms" && init?.method === "POST") {
        if (failNextSwarmLaunch) {
          failNextSwarmLaunch = false;
          return Promise.resolve({
            ok: false,
            status: 500,
            headers: new Headers(),
            json: async () => ({ error: "Simulated swarm failure" }),
          });
        }
        const body = JSON.parse(String(init.body ?? "{}")) as {
          dryRun?: boolean;
          topology?: string;
          preset?: string;
        };
        nextSwarmLaunchCounter += 1;
        if (body.dryRun) {
          const swarmId = `swarm-dry-${nextSwarmLaunchCounter}`;
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
              dryRun: true,
              swarmId,
              record: { swarmId, status: "dry_run", results: [] },
              plan: {
                topology: body.topology ?? "fanout",
                preset: body.preset ?? "balanced",
                modelFamilies: ["anthropic"],
                totalEstimatedCostUsd: 0,
                totalEstimatedAvoidedPaygUsd: 0.01,
                workers: [],
              },
            }),
          });
        }
        const swarmId = "swarm-live-1";
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            dryRun: false,
            swarmId,
            record: { swarmId, status: "running", results: [] },
          }),
        });
      }
      if (url === "/api/swarms/swarm-live-1/events") {
        return Promise.resolve({
          ok: false,
          status: 204,
          headers: new Headers(),
          body: null,
        });
      }
      if (url === "/api/swarms?limit=8") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            activeCount: 0,
            maxActiveSwarms: 4,
            swarms: [
              {
                swarmId: "swarm-vm-1",
                topology: "debate",
                status: "completed",
                completedWorkers: 1,
                workerCount: 1,
              },
            ],
          }),
        });
      }
      if (url === "/api/swarms/swarm-vm-1") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            swarmId: "swarm-vm-1",
            status: "completed",
            results: [],
            events: [],
          }),
        });
      }
      if (url === "/api/arena/arena-vm-1") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            arenaId: "arena-vm-1",
            dryRun: false,
            status: "completed",
            contestants: [],
            winners: {},
          }),
        });
      }
      if (url === "/api/arena/arena-vm-1/export?format=json") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => mockArenaDoc,
        });
      }
      if (url === "/api/arena/arena-vm-1/export?format=md") {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => mockArenaMd,
        });
      }
      if (url.startsWith("/api/arena/arena-slow-1/export")) {
        if (init?.signal) capturedSlowSignals.push(init.signal);
        return new Promise((resolve) => {
          slowResolvers.push(resolve);
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({}),
        text: async () => "",
      });
    };

    const MockUrl = Object.assign(
      function MockUrlCtor(input: string, base?: string) {
        return new URL(input, base);
      },
      {
        createObjectURL: () => {
          const fake = `blob:headrace-${createdUrls.length + 1}`;
          createdUrls.push(fake);
          return fake;
        },
        revokeObjectURL: (u: string) => {
          revokedUrls.push(u);
        },
      },
    );

    const sandboxSetTimeout = (fn: () => void, ms?: number) => {
      if (ms === 1000) {
        deferredRevokeTimers.push(fn);
        return deferredRevokeTimers.length;
      }
      return setTimeout(fn, ms);
    };

    const sandbox: Record<string, unknown> = {
      console,
      setTimeout: sandboxSetTimeout,
      clearTimeout,
      URL: MockUrl,
      URLSearchParams,
      Headers,
      Blob,
      AbortController,
      encodeURIComponent,
      fetch: mockFetch,
      window: { location: { origin: "http://127.0.0.1:7842" } },
      navigator: {
        clipboard: {
          writeText: async (text: string) => {
            copiedTexts.push(text);
            if (holdNextClipboard) {
              holdNextClipboard = false;
              await new Promise<void>((resolve) => {
                pendingClipboardResolve = resolve;
              });
            }
          },
        },
      },
      document: {
        body: bodyEl,
        getElementById: (id: string) => getEl(id),
        createElement: (tag: string) => makeEl(tag),
        addEventListener: (ev: string, fn: (e?: unknown) => void) => {
          docListeners[ev] ??= [];
          docListeners[ev].push(fn);
        },
      },
    };
    sandbox.globalThis = sandbox;

    vm.runInNewContext(inlineScript, sandbox, { filename: "v15-replay-cockpit.js" });
    await new Promise((r) => setTimeout(r, 30));

    const replayUi = sandbox.__headraceReplayUi as {
      setActiveSwarm: (id: string) => void;
      setActiveArena: (id: string) => void;
      openReplay: (kind: string, id: string) => Promise<unknown>;
      closeReplayModal: () => boolean;
      clearReplayModal: () => void;
    };
    expect(replayUi).toBeDefined();

    // Initially disabled
    expect(getEl("swarm-replay-btn").disabled).toBe(true);
    expect(getEl("arena-replay-btn").disabled).toBe(true);

    // Real dashboard.ts launchSwarm() + renderSwarmRecordView() transitions:
    // dry-run -> live -> dry-run -> inspectSwarm -> failed launch
    getEl("swarm-goal").value = "Audit auth pipeline";
    getEl("swarm-topology").value = "fanout";
    getEl("swarm-preset").value = "balanced";
    getEl("swarm-parallel").value = "2";
    getEl("swarm-cross-family").checked = true;

    // 1) Dry-run launch keeps #swarm-replay-btn disabled
    getEl("swarm-dry-run").checked = true;
    for (const fn of getEl("swarm-launch-btn").listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("swarm-replay-btn").disabled).toBe(true);

    // 2) Live launch enables #swarm-replay-btn via real renderSwarmRecordView()
    getEl("swarm-dry-run").checked = false;
    for (const fn of getEl("swarm-launch-btn").listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("swarm-replay-btn").disabled).toBe(false);

    // 3) Dry-run launch after live flips #swarm-replay-btn back to disabled
    getEl("swarm-dry-run").checked = true;
    for (const fn of getEl("swarm-launch-btn").listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("swarm-replay-btn").disabled).toBe(true);

    // 4) Clicking a recent swarm chip invokes real inspectSwarm() -> renderSwarmRecordView() -> enables button
    const recentChip = getEl("swarms-recent-strip").children.find((c) => c.tag === "button");
    expect(recentChip).toBeDefined();
    for (const fn of recentChip?.listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("swarm-replay-btn").disabled).toBe(false);

    // 5) Failed launch clears #swarm-replay-btn so it never stays stuck on previous swarm
    failNextSwarmLaunch = true;
    getEl("swarm-dry-run").checked = false;
    for (const fn of getEl("swarm-launch-btn").listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("swarm-replay-btn").disabled).toBe(true);

    // Re-inspect swarm-vm-1 via recent chip and open replay modal via real button click
    const recentChipAgain = getEl("swarms-recent-strip").children.find((c) => c.tag === "button");
    for (const fn of recentChipAgain?.listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("swarm-replay-btn").disabled).toBe(false);
    for (const fn of getEl("swarm-replay-btn").listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 30));

    expect(getEl("replay-modal").style.display).toBe("flex");
    expect(getEl("replay-modal-title").textContent).toContain("swarm-vm-1");
    expect(getEl("replay-kpis").children).toHaveLength(6);
    // Title header + 2 waterfall rows
    expect(getEl("replay-waterfall").children).toHaveLength(3);
    expect(getEl("replay-md-pre").textContent).toBe(mockSwarmMd);

    // Copy Markdown button (normal resolution)
    for (const fn of getEl("replay-copy-md-btn").listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 10));
    expect(copiedTexts).toEqual([mockSwarmMd]);
    expect(getEl("replay-copy-md-btn").textContent).toBe("Copied!");

    // Copy Markdown concurrency guard: late clipboard resolve after closing/reopening modal must not clobber button label
    getEl("replay-copy-md-btn").textContent = "Copy Markdown";
    holdNextClipboard = true;
    const lateCopyPromise = (
      replayUi as unknown as { copyReplayMarkdown: () => Promise<boolean> }
    ).copyReplayMarkdown();
    expect(replayUi.closeReplayModal()).toBe(true);
    expect(pendingClipboardResolve).toBeTypeOf("function");
    (pendingClipboardResolve as (() => void) | null)?.();
    const lateCopyOk = await lateCopyPromise;
    expect(lateCopyOk).toBe(false);
    expect(getEl("replay-copy-md-btn").textContent).toBe("Copy Markdown");

    // Re-open swarm modal to verify deferred Download .md revocation (via setTimeout 1000ms)
    await replayUi.openReplay("swarm", "swarm-vm-1");
    for (const fn of getEl("replay-download-md-btn").listeners.click ?? []) fn();
    expect(createdUrls).toEqual(["blob:headrace-1"]);
    // Must be deferred (not revoked synchronously on click!)
    expect(revokedUrls).toEqual([]);
    expect(deferredRevokeTimers).toHaveLength(1);
    deferredRevokeTimers.shift()?.();
    expect(revokedUrls).toEqual(["blob:headrace-1"]);
    expect(createdLinks[0]?.download).toBe("headrace-swarm-swarm-vm-1.md");
    expect(createdLinks[0]?.clicked).toBe(true);
    expect(createdLinks[0]?.removed).toBe(true);

    // Escape closes modal via closeReplayModal() returning boolean
    for (const fn of docListeners.keydown ?? []) {
      fn({ key: "Escape", preventDefault: () => {} });
    }
    expect(getEl("replay-modal").style.display).toBe("none");
    expect(replayUi.closeReplayModal()).toBe(false);

    // Real renderArenaResult() + loadArenaById() + clearArenaView() transitions:
    // dry-run -> live -> dry-run -> loadArenaById -> clearArenaView
    const arenaUi = sandbox.__headraceArenaUi as {
      renderArenaResult: (record: Record<string, unknown>) => void;
      loadArenaById: (arenaId: string) => Promise<void>;
      clearArenaView: () => void;
    };
    arenaUi.renderArenaResult({
      arenaId: "arena-dry-1",
      dryRun: true,
      status: "dry_run",
      contestants: [],
      winners: {},
    });
    expect(getEl("arena-replay-btn").disabled).toBe(true);

    arenaUi.renderArenaResult({
      arenaId: "arena-vm-1",
      dryRun: false,
      status: "completed",
      contestants: [],
      winners: {},
    });
    expect(getEl("arena-replay-btn").disabled).toBe(false);

    // Live -> dry-run disables #arena-replay-btn
    arenaUi.renderArenaResult({
      arenaId: "arena-dry-2",
      dryRun: true,
      status: "dry_run",
      contestants: [],
      winners: {},
    });
    expect(getEl("arena-replay-btn").disabled).toBe(true);

    // dry-run -> loadArenaById re-enables #arena-replay-btn
    await arenaUi.loadArenaById("arena-vm-1");
    expect(getEl("arena-replay-btn").disabled).toBe(false);

    // Clicking #arena-replay-btn opens Arena replay modal with Blind Judge rubric
    for (const fn of getEl("arena-replay-btn").listeners.click ?? []) fn();
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("replay-modal").style.display).toBe("flex");
    expect(getEl("replay-modal-title").textContent).toContain("arena-vm-1");
    expect(getEl("replay-md-pre").textContent).toBe(mockArenaMd);
    expect(getEl("replay-details").children.length).toBeGreaterThanOrEqual(1);
    expect(replayUi.closeReplayModal()).toBe(true);

    // live -> clearArenaView disables #arena-replay-btn
    arenaUi.clearArenaView();
    expect(getEl("arena-replay-btn").disabled).toBe(true);

    // HTTP 401 on ?format=json triggers handleAuthExpired() and clears modal/triggers
    getEl("auth-banner").style.display = "none";
    getEl("auth-banner-msg").textContent = "";
    await replayUi.openReplay("swarm", "swarm-401-json");
    expect(getEl("auth-banner").style.display).toBe("block");
    expect(getEl("auth-banner-msg").textContent).toContain("401");
    expect(getEl("replay-modal").style.display).toBe("none");
    expect(getEl("swarm-replay-btn").disabled).toBe(true);
    expect(getEl("arena-replay-btn").disabled).toBe(true);

    // HTTP 401 on ?format=md (with 200 on ?format=json) also triggers handleAuthExpired()
    getEl("auth-banner").style.display = "none";
    getEl("auth-banner-msg").textContent = "";
    await replayUi.openReplay("arena", "arena-401-md");
    expect(getEl("auth-banner").style.display).toBe("block");
    expect(getEl("auth-banner-msg").textContent).toContain("401");
    expect(getEl("replay-modal").style.display).toBe("none");
    expect(getEl("swarm-replay-btn").disabled).toBe(true);
    expect(getEl("arena-replay-btn").disabled).toBe(true);

    // In-flight arena fetch aborted & triggers disabled on Lock Session (`clearReplayModal`)
    replayUi.setActiveArena("arena-slow-1");
    expect(getEl("arena-replay-btn").disabled).toBe(false);
    const pending = replayUi.openReplay("arena", "arena-slow-1");
    expect(getEl("replay-modal").style.display).toBe("flex");
    expect(capturedSlowSignals).toHaveLength(2);
    expect(capturedSlowSignals.every((s) => !s.aborted)).toBe(true);

    // Trigger Lock Session button
    for (const fn of getEl("lock-gateway-btn").listeners.click ?? []) fn();
    expect(capturedSlowSignals.every((s) => s.aborted)).toBe(true);
    expect(getEl("replay-modal").style.display).toBe("none");
    expect(getEl("swarm-replay-btn").disabled).toBe(true);
    expect(getEl("arena-replay-btn").disabled).toBe(true);

    // Even if stale promises resolve late, modal stays closed & cleared
    for (const resolveSlow of slowResolvers) {
      resolveSlow({
        ok: true,
        status: 200,
        json: async () => mockSwarmDoc,
        text: async () => mockSwarmMd,
      });
    }
    await pending;
    expect(getEl("replay-modal").style.display).toBe("none");
    expect(getEl("replay-md-pre").textContent).toBe("");
  });
});
