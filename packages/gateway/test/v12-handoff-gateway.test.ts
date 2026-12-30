import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  HiveMemoryStore,
  type LocalTelemetrySnapshot,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  RequestPacer,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  renderHandoffModalHtml,
  renderHandoffScriptJs,
  renderHandoffStylesCss,
} from "../src/dashboardHandoff.js";
import {
  HEADRACE_SESSION_HANDOFF_MCP_TOOL,
  SessionHandoffMcpParamError,
  createHandoffService,
  handleSessionHandoffMcpCall,
} from "../src/handoffService.js";
import { httpError } from "../src/httpError.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (deltaMs: number) => new Date(NOW + deltaMs).toISOString();

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makePool(claude1ConfigDir: string): AccountRecord[] {
  return [
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max1",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: claude1ConfigDir,
      models: ["claude-opus-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(12 * HOUR_MS),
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
      models: ["claude-opus-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.95,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(10 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            remainingFraction: 0.92,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "antigravity-host",
      label: "Antigravity Host",
      provider: "antigravity",
      planName: "antigravity-ultra",
      planGroup: "antigravity:sub-agy1",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      models: ["claude-opus-4-6", "gemini-4-neon-high"],
      quotaPools: {
        "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
      },
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.9,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(14 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.85,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
        ],
      },
    },
  ];
}

function makeEmptyTelemetry(): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(0),
    providers: [],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [],
    totalEstimatedCostUsd: 0,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

function seedStalledClaudeSession(tmpHome: string): { claudeDir: string; scanRoot: string } {
  const claudeDir = path.join(tmpHome, ".claude");
  const scanRoot = path.join(claudeDir, "projects");
  const filePath = path.join(scanRoot, "app", "sess-gw-1.jsonl");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = [
    JSON.stringify({
      type: "user",
      cwd: path.join(tmpHome, "repos", "app"),
      message: {
        role: "user",
        content:
          "Implement webhook verification in src/webhook.ts for secret@example.com with sk-ant-api03-11112222333344445555666677778888",
      },
    }),
    JSON.stringify({
      type: "error",
      status: 429,
      error: { type: "rate_limit_error", message: "Hit rolling 5h limit" },
      resets_at: iso(2 * HOUR_MS),
    }),
  ];
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  const dt = new Date(NOW - 60_000);
  fs.utimesSync(filePath, dt, dt);
  return { claudeDir, scanRoot };
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function startTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind test server");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("v1.2 Pillar 1 — Gateway Handoff Service, HTTP Routes, MCP #25 & Cockpit Modal", () => {
  it("serves GET/POST /api/sessions/handoff, rejects host-path fields with 400, admin-gates execute, runs failover + ledger write, and propagates close aborts", async () => {
    const tmpHome = makeTempDir("headrace-gw-handoff-home-");
    const storeHome = makeTempDir("headrace-gw-handoff-store-");
    const { claudeDir, scanRoot } = seedStalledClaudeSession(tmpHome);

    const store = new HeadraceStore(storeHome);
    store.initDirs();
    const hiveStore = new HiveMemoryStore(store);
    const accounts = makePool(claudeDir);
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const pacer = new RequestPacer();
    const quotaReservations = new QuotaReservationBook();
    const trajectoryTracker = new QuotaTrajectoryTracker();
    const onStateMutated = vi.fn();

    const calledAccounts: string[] = [];
    let abortObserved = false;
    let holdAbortResolve: (() => void) | null = null;
    let holdMode = false;

    const fakeAdapter: ProviderAdapter = {
      name: "fake-handoff-adapter",
      supports: () => true,
      async complete(account, request, signal) {
        calledAccounts.push(account.id);
        if (holdMode) {
          return new Promise((resolve) => {
            signal?.addEventListener(
              "abort",
              () => {
                abortObserved = true;
                holdAbortResolve?.();
                resolve({
                  ok: false,
                  error: {
                    accountId: account.id,
                    provider: account.provider,
                    modelId: request.model,
                    message: "Aborted by client disconnect",
                    aborted: true,
                  },
                });
              },
              { once: true },
            );
          });
        }
        // Fail first attempt on claude-max-2 with 429 burst -> forces live failover to antigravity-host!
        if (account.id === "claude-max-2") {
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: request.model,
              httpStatus: 429,
              code: "rate_limit_error",
              message: "Burst limit hit on Claude Max #2",
            },
          };
        }
        return {
          ok: true,
          response: {
            id: "resp-handoff-1",
            model: request.model,
            content: "Continued webhook verification in src/webhook.ts and tests pass.",
            finishReason: "stop",
            usage: { promptTokens: 420, completionTokens: 180, totalTokens: 600 },
          },
        };
      },
    };

    const service = createHandoffService({
      getAccounts: () => accounts,
      store,
      hiveStore,
      authBroker,
      adapters: new AdapterRegistry([fakeAdapter]),
      pacer,
      quotaReservations,
      trajectoryTracker,
      getLocalTelemetry: async () => makeEmptyTelemetry(),
      radarScanRoots: [{ tool: "claude", dir: scanRoot }],
      antigravityBrainRoots: [],
      homeDir: tmpHome,
      nowMs: () => NOW,
      onStateMutated,
    });

    let lastServerHandlerDone: Promise<void> = Promise.resolve();
    const srv = await startTestServer(async (req, res) => {
      const p = (async () => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const handled = await service.handleHttpRequest(req, res, url, {
          sendJson,
          assertAdminAuthorized: (incoming) => {
            if (incoming.headers["x-headrace-admin-token"] !== "admin-secret-ok") {
              throw httpError(403, "Admin token required for live handoff execution.");
            }
          },
        });
        if (!handled) sendJson(res, 404, { error: "Not found" });
      })();
      lastServerHandlerDone = p;
      await p;
    });

    try {
      // 1. GET /api/sessions/handoff -> redacted stalled sessions list
      const listRes = await fetch(`${srv.url}/api/sessions/handoff?preset=drain_first`);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        scannedAt: string;
        stalledSessions: Array<Record<string, unknown>>;
      };
      expect(listBody.stalledSessions).toHaveLength(1);
      const firstListed = listBody.stalledSessions[0];
      expect(firstListed?.sessionId).toBe("sess-gw-1");
      expect(firstListed ? "cwd" in firstListed : true).toBe(false);
      expect(JSON.stringify(listBody)).not.toContain(tmpHome);

      // 2. Host-path fields MUST be rejected with HTTP 400
      for (const badField of ["cwd", "repoDir", "workspacePath", "configDir"]) {
        const badRes = await fetch(`${srv.url}/api/sessions/handoff`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "sess-gw-1", [badField]: "/etc/passwd" }),
        });
        expect(badRes.status).toBe(400);
      }

      // 3. POST plan (no execute) succeeds without admin header & redacts secrets/emails/paths
      const planRes = await fetch(`${srv.url}/api/sessions/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-gw-1" }),
      });
      expect(planRes.status).toBe(200);
      const planBody = (await planRes.json()) as Record<string, unknown>;
      const planStr = JSON.stringify(planBody);
      expect(planStr).not.toContain("secret@example.com");
      expect(planStr).not.toContain("sk-ant-api03");
      expect(planStr).not.toContain(tmpHome);

      // 4. POST execute: true WITHOUT admin header -> HTTP 403, zero adapter calls!
      const unauthExecRes = await fetch(`${srv.url}/api/sessions/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-gw-1", execute: true }),
      });
      expect(unauthExecRes.status).toBe(403);
      expect(calledAccounts).toHaveLength(0);

      // 5. POST execute: true WITH admin header -> live failover claude-max-2 (429) -> antigravity-host (200) + ledger write!
      const execRes = await fetch(`${srv.url}/api/sessions/handoff`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-admin-token": "admin-secret-ok",
        },
        body: JSON.stringify({
          sessionId: "sess-gw-1",
          preferredAccountId: "claude-max-2",
          execute: true,
        }),
      });
      expect(execRes.status).toBe(200);
      const execBody = (await execRes.json()) as {
        execution: {
          ok: boolean;
          accountId: string;
          attempts: number;
          content: string;
          usage: { totalTokens: number; avoidedPaygUsd: number };
        };
      };
      expect(execBody.execution.ok).toBe(true);
      expect(calledAccounts).toEqual(["claude-max-2", "antigravity-host"]);
      expect(execBody.execution.accountId).toBe("antigravity-host");
      expect(execBody.execution.attempts).toBe(2);
      expect(execBody.execution.usage.totalTokens).toBe(600);
      expect(execBody.execution.usage.avoidedPaygUsd).toBeGreaterThan(0);
      expect(onStateMutated).toHaveBeenCalled();

      // Verify spillover ledger entry persisted & activeTasks + reservations released cleanly
      const ledgerEntries = [...store.iterateLedgerEntries()];
      expect(ledgerEntries).toHaveLength(1);
      expect(ledgerEntries[0]?.accountId).toBe("antigravity-host");
      expect(accounts.every((a) => a.activeTasks === 0)).toBe(true);
      expect(
        quotaReservations.getReservedFraction("antigravity-host", "burst_5h", NOW, undefined, "3p"),
      ).toBe(0);

      // 6. Client disconnect abort propagation via res.once("close")
      holdMode = true;
      const abortedDone = new Promise<void>((resolve) => {
        holdAbortResolve = resolve;
      });
      const clientAbort = new AbortController();
      const pendingFetch = fetch(`${srv.url}/api/sessions/handoff`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-admin-token": "admin-secret-ok",
        },
        body: JSON.stringify({ sessionId: "sess-gw-1", execute: true }),
        signal: clientAbort.signal,
      }).catch(() => {});

      // Wait briefly for server to enter adapter.complete, then sever TCP connection
      await new Promise((r) => setTimeout(r, 40));
      clientAbort.abort();
      await abortedDone;
      await pendingFetch;
      await lastServerHandlerDone;
      expect(abortObserved).toBe(true);
      expect(accounts.every((a) => a.activeTasks === 0)).toBe(true);
    } finally {
      service.close();
      await srv.close();
    }
  });

  it("handles MCP headrace_session_handoff in live gateway & offline direct modes and strictly rejects host paths / unknown fields", async () => {
    const tmpHome = makeTempDir("headrace-mcp-handoff-home-");
    const storeHome = makeTempDir("headrace-mcp-handoff-store-");
    const { claudeDir, scanRoot } = seedStalledClaudeSession(tmpHome);

    const store = new HeadraceStore(storeHome);
    store.initDirs();
    const hiveStore = new HiveMemoryStore(store);
    const accounts = makePool(claudeDir);
    const authBroker = new AuthBroker({ lockDir: store.locksDir });

    expect(HEADRACE_SESSION_HANDOFF_MCP_TOOL.name).toBe("headrace_session_handoff");
    expect(HEADRACE_SESSION_HANDOFF_MCP_TOOL.inputSchema.additionalProperties).toBe(false);

    // Rejects host path fields and unknown fields
    await expect(
      handleSessionHandoffMcpCall(
        { action: "plan", cwd: "/Users/alice/repo" },
        { accounts, store },
      ),
    ).rejects.toBeInstanceOf(SessionHandoffMcpParamError);

    await expect(
      handleSessionHandoffMcpCall({ action: "plan", workspacePath: "/tmp/x" }, { accounts, store }),
    ).rejects.toBeInstanceOf(SessionHandoffMcpParamError);

    await expect(
      handleSessionHandoffMcpCall({ action: "plan", bogusField: true }, { accounts, store }),
    ).rejects.toBeInstanceOf(SessionHandoffMcpParamError);

    // Offline direct mode: list & plan work with zero gateway service
    const offlineList = (await handleSessionHandoffMcpCall(
      { action: "list" },
      {
        accounts,
        store,
        hiveStore,
        authBroker,
        radarScanRoots: [{ tool: "claude", dir: scanRoot }],
        antigravityBrainRoots: [],
        homeDir: tmpHome,
        nowMs: NOW,
      },
    )) as { stalledSessions: Array<{ sessionId: string; cwd?: string }> };
    expect(offlineList.stalledSessions).toHaveLength(1);
    const firstOffline = offlineList.stalledSessions[0];
    expect(firstOffline?.sessionId).toBe("sess-gw-1");
    expect(firstOffline ? "cwd" in firstOffline : true).toBe(false);

    const offlinePlan = (await handleSessionHandoffMcpCall(
      { action: "plan", sessionId: "sess-gw-1" },
      {
        accounts,
        store,
        hiveStore,
        authBroker,
        radarScanRoots: [{ tool: "claude", dir: scanRoot }],
        antigravityBrainRoots: [],
        homeDir: tmpHome,
        nowMs: NOW,
      },
    )) as { session: { sessionId: string }; routing: { excludedAccountIds: string[] } };
    expect(offlinePlan.session.sessionId).toBe("sess-gw-1");
    expect(offlinePlan.routing.excludedAccountIds).toContain("claude-max-1");

    // Offline direct mode rejects execute
    await expect(
      handleSessionHandoffMcpCall(
        { action: "execute", sessionId: "sess-gw-1" },
        { accounts, store, homeDir: tmpHome, nowMs: NOW },
      ),
    ).rejects.toThrow(/requires a running Headrace gateway/i);

    // Live mode delegates execute and enforces assertAdminAuthorized
    const adminSpy = vi.fn(() => {
      throw new Error("Admin required");
    });
    const liveService = createHandoffService({
      getAccounts: () => accounts,
      store,
      hiveStore,
      authBroker,
      adapters: new AdapterRegistry([]),
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getLocalTelemetry: async () => makeEmptyTelemetry(),
      radarScanRoots: [{ tool: "claude", dir: scanRoot }],
      antigravityBrainRoots: [],
      homeDir: tmpHome,
      nowMs: () => NOW,
    });
    await expect(
      handleSessionHandoffMcpCall(
        { action: "execute", sessionId: "sess-gw-1" },
        { handoffService: liveService, assertAdminAuthorized: adminSpy },
      ),
    ).rejects.toThrow("Admin required");
    expect(adminSpy).toHaveBeenCalledTimes(1);
    liveService.close();
  });

  it("enforces dashboardHandoff.ts static security invariants and node:vm DOM + Lock Session cleanup", async () => {
    const js = renderHandoffScriptJs();
    const html = renderHandoffModalHtml();
    const css = renderHandoffStylesCss();

    expect(html).toContain("handoff-modal");
    expect(css).toContain(".handoff-modal-backdrop");

    // Strictly zero unsafe DOM/storage/eval APIs
    for (const forbidden of [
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
    ]) {
      expect(js).not.toContain(forbidden);
    }

    // Minimal node:vm DOM harness
    interface MockEl {
      tag: string;
      id: string;
      className: string;
      textContent: string;
      style: Record<string, string>;
      children: MockEl[];
      listeners: Record<string, Array<(ev?: unknown) => void>>;
      append: (...nodes: MockEl[]) => void;
      replaceChildren: (...nodes: MockEl[]) => void;
      addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
    }

    const byId = new Map<string, MockEl>();
    const makeEl = (tag: string, id = ""): MockEl => {
      const node: MockEl = {
        tag,
        id,
        className: "",
        textContent: "",
        style: { display: "none" },
        children: [],
        listeners: {},
        append(...nodes: MockEl[]) {
          for (const n of nodes) {
            this.children.push(n);
            if (n.id) byId.set(n.id, n);
          }
        },
        replaceChildren(...nodes: MockEl[]) {
          this.children = [];
          this.append(...nodes);
        },
        addEventListener(ev: string, fn: (e?: unknown) => void) {
          const list = this.listeners[ev] ?? [];
          list.push(fn);
          this.listeners[ev] = list;
        },
      };
      if (id) byId.set(id, node);
      return node;
    };

    const bodyEl = makeEl("body");
    const fetchSignals: Array<AbortSignal | undefined> = [];
    const fetchCalls: Array<{ url: string; body: Record<string, unknown>; includeAdmin: boolean }> =
      [];

    const deferred: { resolve: ((v: unknown) => void) | null } = { resolve: null };
    let holdNextFetch = false;

    const sandbox: Record<string, unknown> = {
      AbortController,
      document: {
        body: bodyEl,
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => makeEl(tag),
        addEventListener: () => {},
      },
      canMutateAdmin: () => true,
      fetchJsonSafe: async (
        url: string,
        init: { body?: string; signal?: AbortSignal },
        includeAdmin: boolean,
      ) => {
        fetchSignals.push(init?.signal);
        const parsed = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        fetchCalls.push({ url, body: parsed, includeAdmin });
        if (holdNextFetch) {
          return new Promise((resolve) => {
            deferred.resolve = resolve;
          });
        }
        if (parsed.execute === true) {
          return {
            ok: true,
            status: 200,
            data: {
              plan: {
                session: {
                  sessionId: "sess-vm-1",
                  tool: "claude",
                  stopReason: "rate_limit_burst",
                  workspaceId: "ws",
                },
                routing: {
                  selectedAccountId: "claude-max-2",
                  selectedModelId: "claude-opus-4-6",
                  explanation: "Switched",
                },
                continuation: {
                  prompt: "Redacted prompt",
                  cliRunCommand: "headrace handoff 'sess-vm-1' --run",
                },
              },
              execution: {
                ok: true,
                accountId: "claude-max-2",
                modelId: "claude-opus-4-6",
                attempts: 1,
                durationMs: 42,
                content: "Done!",
                usage: { totalTokens: 120, avoidedPaygUsd: 0.012 },
              },
            },
          };
        }
        return {
          ok: true,
          status: 200,
          data: {
            session: {
              sessionId: "sess-vm-1",
              tool: "claude",
              stopReason: "rate_limit_burst",
              workspaceId: "ws",
            },
            routing: {
              selectedAccountId: "claude-max-2",
              selectedModelId: "claude-opus-4-6",
              explanation: "Excluded Max #1",
            },
            continuation: {
              prompt: "Redacted prompt",
              cliRunCommand: "headrace handoff 'sess-vm-1' --run",
            },
          },
        };
      },
    };
    sandbox.globalThis = sandbox;

    vm.runInNewContext(js, sandbox);
    const ui = sandbox.__headraceHandoffUi as {
      inspectSessionHandoff: (id: string) => Promise<unknown>;
      runSessionHandoff: (id: string) => Promise<unknown>;
      clearHandoffModal: () => void;
      getLatestPlan: () => unknown;
    };
    expect(ui).toBeDefined();

    // Inspect builds and opens modal
    await ui.inspectSessionHandoff("sess-vm-1");
    expect(fetchCalls[0]?.includeAdmin).toBe(false);
    expect(byId.get("handoff-modal")?.style.display).toBe("flex");
    expect(byId.get("handoff-modal-title")?.textContent).toBe(
      "Session Handoff · claude (rate_limit_burst)",
    );
    expect(byId.get("handoff-meta")?.textContent).toContain("sess-vm-1");
    expect(byId.get("handoff-body")?.children.length).toBeGreaterThan(0);
    expect(ui.getLatestPlan()).not.toBeNull();

    // Run Continuation sends execute: true with admin header
    await ui.runSessionHandoff("sess-vm-1");
    expect(fetchCalls[1]?.includeAdmin).toBe(true);
    expect(fetchCalls[1]?.body.execute).toBe(true);
    expect(byId.get("handoff-exec-out")?.textContent).toContain("Done!");

    // Failed second inspect clears previous session's plan, title, meta & body so stale buttons/prompts never remain
    const origFetchJsonSafe = sandbox.fetchJsonSafe;
    sandbox.fetchJsonSafe = async (
      url: string,
      init: { body?: string; signal?: AbortSignal },
      includeAdmin: boolean,
    ) => {
      fetchSignals.push(init?.signal);
      const parsed = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      fetchCalls.push({ url, body: parsed, includeAdmin });
      return {
        ok: false,
        status: 404,
        data: { error: "Session not found" },
        error: "Session not found",
      };
    };
    await ui.inspectSessionHandoff("sess-missing-404");
    expect(ui.getLatestPlan()).toBeNull();
    expect(byId.get("handoff-modal-title")?.textContent).toBe("Stalled Session Handoff");
    expect(byId.get("handoff-meta")?.textContent).toBe("");
    expect(byId.get("handoff-body")?.children).toHaveLength(0);
    expect(byId.get("handoff-status-pill")?.textContent).toBe("error");
    expect(byId.get("handoff-status-out")?.textContent).toBe("Session not found");
    sandbox.fetchJsonSafe = origFetchJsonSafe;

    // Re-inspect succeeds and repopulates title before Lock Session cleanup
    await ui.inspectSessionHandoff("sess-vm-1");
    expect(byId.get("handoff-modal-title")?.textContent).toBe(
      "Session Handoff · claude (rate_limit_burst)",
    );

    // Lock Session cleanup aborts in-flight request & clears modal state cleanly (including #handoff-modal-title)
    holdNextFetch = true;
    const inflight = ui.inspectSessionHandoff("sess-vm-2");
    const lastSignal = fetchSignals[fetchSignals.length - 1];
    expect(lastSignal?.aborted).toBe(false);
    ui.clearHandoffModal();
    expect(lastSignal?.aborted).toBe(true);
    expect(byId.get("handoff-modal")?.style.display).toBe("none");
    expect(byId.get("handoff-modal-title")?.textContent).toBe("Stalled Session Handoff");
    expect(byId.get("handoff-body")?.children).toHaveLength(0);
    expect(byId.get("handoff-exec-out")?.textContent).toBe("");
    expect(ui.getLatestPlan()).toBeNull();

    // Late resolution after Lock Session is discarded cleanly
    deferred.resolve?.({
      ok: true,
      status: 200,
      data: { session: { sessionId: "stale" }, routing: {}, continuation: {} },
    });
    await inflight;
    expect(ui.getLatestPlan()).toBeNull();
    expect(byId.get("handoff-modal")?.style.display).toBe("none");
    expect(byId.get("handoff-modal-title")?.textContent).toBe("Stalled Session Handoff");

    // Static pre-existing DOM nodes path (dynamicNodes === null) also resets #handoff-modal-title on clearHandoffModal()
    const staticById = new Map<string, MockEl>();
    const makeStaticEl = (tag: string, id = ""): MockEl => {
      const node: MockEl = {
        tag,
        id,
        className: "",
        textContent: "",
        style: { display: "none" },
        children: [],
        listeners: {},
        append(...nodes: MockEl[]) {
          for (const n of nodes) {
            this.children.push(n);
            if (n.id) staticById.set(n.id, n);
          }
        },
        replaceChildren(...nodes: MockEl[]) {
          this.children = [];
          this.append(...nodes);
        },
        addEventListener(ev: string, fn: (e?: unknown) => void) {
          const list = this.listeners[ev] ?? [];
          list.push(fn);
          this.listeners[ev] = list;
        },
      };
      if (id) staticById.set(id, node);
      return node;
    };
    makeStaticEl("div", "handoff-modal");
    const staticTitle = makeStaticEl("strong", "handoff-modal-title");
    staticTitle.textContent = "Stalled Session Handoff";
    makeStaticEl("span", "handoff-status-pill");
    makeStaticEl("div", "handoff-meta");
    makeStaticEl("div", "handoff-status-out");
    makeStaticEl("div", "handoff-body");
    makeStaticEl("div", "handoff-exec-out");
    makeStaticEl("button", "handoff-close-btn");

    const staticSandbox: Record<string, unknown> = {
      AbortController,
      document: {
        body: makeStaticEl("body"),
        getElementById: (id: string) => staticById.get(id) ?? null,
        createElement: (tag: string) => makeStaticEl(tag),
        addEventListener: () => {},
      },
      canMutateAdmin: () => true,
      fetchJsonSafe: async () => ({
        ok: true,
        status: 200,
        data: {
          session: {
            sessionId: "sess-static-1",
            tool: "codex",
            stopReason: "rate_limit_weekly",
            workspaceId: "ws",
          },
          routing: {
            selectedAccountId: "claude-max-2",
            selectedModelId: "claude-opus-4-6",
            explanation: "Switched",
          },
          continuation: { prompt: "Static prompt" },
        },
      }),
    };
    staticSandbox.globalThis = staticSandbox;
    vm.runInNewContext(js, staticSandbox);
    const staticUi = staticSandbox.__headraceHandoffUi as {
      inspectSessionHandoff: (id: string) => Promise<unknown>;
      clearHandoffModal: () => void;
    };
    await staticUi.inspectSessionHandoff("sess-static-1");
    expect(staticById.get("handoff-modal-title")?.textContent).toBe(
      "Session Handoff · codex (rate_limit_weekly)",
    );
    staticUi.clearHandoffModal();
    expect(staticById.get("handoff-modal-title")?.textContent).toBe("Stalled Session Handoff");
    expect(staticById.get("handoff-modal")?.style.display).toBe("none");
  });

  it("supports single-account dual-pool (3p -> gemini) failover and model_unsupported retry in executeHandoff", async () => {
    const tmpHome = makeTempDir("headrace-gw-dualpool-home-");
    const storeHome = makeTempDir("headrace-gw-dualpool-store-");
    const { scanRoot } = seedStalledClaudeSession(tmpHome);

    // Case 1: Single dual-pool Antigravity account (initialPool.length === 1) fails 3p pool with 429 -> retries gemini pool!
    {
      const store = new HeadraceStore(path.join(storeHome, "dual-pool"));
      store.initDirs();
      const hiveStore = new HiveMemoryStore(store);
      const authBroker = new AuthBroker({ lockDir: store.locksDir });

      const dualPoolAccount: AccountRecord = {
        id: "antigravity-solo",
        label: "Antigravity Solo",
        provider: "antigravity",
        planName: "antigravity-ultra",
        planGroup: "antigravity:sub-solo",
        billingKind: "subscription",
        adapterKind: "agy_cli",
        models: ["claude-opus-4-6", "gemini-4-neon-high"],
        quotaPools: {
          "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
          gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        },
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: {
          capturedAt: iso(0),
          source: "local_telemetry",
          windows: [
            {
              kind: "weekly",
              poolId: "3p",
              remainingFraction: 0.9,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(12 * HOUR_MS),
            },
            {
              kind: "burst_5h",
              poolId: "3p",
              remainingFraction: 0.85,
              windowDurationMs: 5 * HOUR_MS,
              resetsAt: iso(3 * HOUR_MS),
            },
            {
              kind: "weekly",
              poolId: "gemini",
              remainingFraction: 0.92,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(14 * HOUR_MS),
            },
            {
              kind: "burst_5h",
              poolId: "gemini",
              remainingFraction: 0.9,
              windowDurationMs: 5 * HOUR_MS,
              resetsAt: iso(4 * HOUR_MS),
            },
          ],
        },
      };

      const attemptedModels: string[] = [];
      const dualPoolAdapter: ProviderAdapter = {
        name: "dual-pool-failover-adapter",
        supports: () => true,
        async complete(account, request) {
          attemptedModels.push(request.model);
          if (request.model === "claude-opus-4-6") {
            return {
              ok: false,
              error: {
                accountId: account.id,
                provider: account.provider,
                modelId: request.model,
                httpStatus: 429,
                code: "rate_limit_error",
                message: "3p pool burst limit hit",
              },
            };
          }
          return {
            ok: true,
            response: {
              id: "resp-dualpool-gemini",
              model: request.model,
              content: "Continued on Antigravity Gemini pool.",
              finishReason: "stop",
              usage: { promptTokens: 200, completionTokens: 100, totalTokens: 300 },
            },
          };
        },
      };

      const service = createHandoffService({
        getAccounts: () => [dualPoolAccount],
        store,
        hiveStore,
        authBroker,
        adapters: new AdapterRegistry([dualPoolAdapter]),
        pacer: new RequestPacer(),
        quotaReservations: new QuotaReservationBook(),
        trajectoryTracker: new QuotaTrajectoryTracker(),
        getLocalTelemetry: async () => makeEmptyTelemetry(),
        radarScanRoots: [{ tool: "claude", dir: scanRoot }],
        antigravityBrainRoots: [],
        homeDir: tmpHome,
        nowMs: () => NOW,
      });

      try {
        const res = await service.executeHandoff({
          sessionId: "sess-gw-1",
          preferredModel: "claude-opus-4-6",
          execute: true,
        });
        expect(attemptedModels).toEqual(["claude-opus-4-6", "gemini-4-neon-high"]);
        expect(res.execution.ok).toBe(true);
        expect(res.execution.accountId).toBe("antigravity-solo");
        expect(res.execution.modelId).toBe("gemini-4-neon-high");
        expect(res.execution.poolId).toBe("gemini");
        expect(res.execution.attempts).toBe(2);
        expect(dualPoolAccount.health).toBe("healthy");
        expect(dualPoolAccount.activeTasks).toBe(0);
      } finally {
        service.close();
      }
    }

    // Case 2: Single account (initialPool.length === 1) returns model_unsupported -> retries alternate model!
    {
      const store = new HeadraceStore(path.join(storeHome, "model-unsupported"));
      store.initDirs();
      const hiveStore = new HiveMemoryStore(store);
      const authBroker = new AuthBroker({ lockDir: store.locksDir });

      const multiModelAccount: AccountRecord = {
        id: "openai-solo",
        label: "OpenAI Solo",
        provider: "openai",
        planName: "chatgpt-pro",
        planGroup: "openai:sub-solo",
        billingKind: "subscription",
        adapterKind: "codex_cli",
        models: ["gpt-5.4", "gpt-5.3-codex"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: {
          capturedAt: iso(0),
          source: "local_telemetry",
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.9,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(12 * HOUR_MS),
            },
          ],
        },
      };

      const attemptedModels: string[] = [];
      const unsupportedAdapter: ProviderAdapter = {
        name: "model-unsupported-adapter",
        supports: () => true,
        async complete(account, request) {
          attemptedModels.push(request.model);
          if (request.model === "gpt-5.4") {
            return {
              ok: false,
              error: {
                accountId: account.id,
                provider: account.provider,
                modelId: request.model,
                httpStatus: 404,
                code: "model_not_found",
                message: "Model 'gpt-5.4' is not supported on this account",
              },
            };
          }
          return {
            ok: true,
            response: {
              id: "resp-model-fallback",
              model: request.model,
              content: "Continued on fallback model gpt-5.3-codex.",
              finishReason: "stop",
              usage: { promptTokens: 180, completionTokens: 90, totalTokens: 270 },
            },
          };
        },
      };

      const service = createHandoffService({
        getAccounts: () => [multiModelAccount],
        store,
        hiveStore,
        authBroker,
        adapters: new AdapterRegistry([unsupportedAdapter]),
        pacer: new RequestPacer(),
        quotaReservations: new QuotaReservationBook(),
        trajectoryTracker: new QuotaTrajectoryTracker(),
        getLocalTelemetry: async () => makeEmptyTelemetry(),
        radarScanRoots: [{ tool: "claude", dir: scanRoot }],
        antigravityBrainRoots: [],
        homeDir: tmpHome,
        nowMs: () => NOW,
      });

      try {
        const res = await service.executeHandoff({
          sessionId: "sess-gw-1",
          preferredModel: "gpt-5.4",
          execute: true,
        });
        expect(attemptedModels).toEqual(["gpt-5.4", "gpt-5.3-codex"]);
        expect(res.execution.ok).toBe(true);
        expect(res.execution.accountId).toBe("openai-solo");
        expect(res.execution.modelId).toBe("gpt-5.3-codex");
        expect(res.execution.attempts).toBe(2);
        expect(multiModelAccount.unsupportedModels).toContain("gpt-5.4");
        expect(multiModelAccount.activeTasks).toBe(0);
      } finally {
        service.close();
      }
    }
  });

  it("filters stalled sessions by tool across HTTP GET /api/sessions/handoff and MCP live & offline list modes, rejecting invalid tool with 400", async () => {
    const tmpHome = makeTempDir("headrace-gw-toolfilter-home-");
    const storeHome = makeTempDir("headrace-gw-toolfilter-store-");
    const { claudeDir, scanRoot: claudeScanRoot } = seedStalledClaudeSession(tmpHome);

    // Seed a stalled Codex session
    const codexScanRoot = path.join(tmpHome, ".codex", "sessions");
    const codexFile = path.join(codexScanRoot, "2026", "12", "29", "sess-gw-codex-1.jsonl");
    fs.mkdirSync(path.dirname(codexFile), { recursive: true });
    fs.writeFileSync(
      codexFile,
      `${[
        JSON.stringify({
          type: "session_meta",
          payload: { cwd: path.join(tmpHome, "repos", "worker") },
        }),
        JSON.stringify({
          type: "user_message",
          content: "Fix retry jitter in src/retry.ts",
        }),
        JSON.stringify({
          type: "error",
          status: 429,
          error: { type: "rate_limit_error", message: "Hit Codex 5h rate limit" },
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    const codexDt = new Date(NOW - 30_000);
    fs.utimesSync(codexFile, codexDt, codexDt);

    // Seed a stalled Antigravity session
    const agyBrainRoot = path.join(tmpHome, ".gemini", "antigravity", "brain");
    const agyFile = path.join(
      agyBrainRoot,
      "conv-gw-agy-1",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(agyFile), { recursive: true });
    fs.writeFileSync(
      agyFile,
      `${[
        JSON.stringify({
          type: "USER_INPUT",
          cwd: path.join(tmpHome, "repos", "worker"),
          content: "Inspect queue lag",
        }),
        JSON.stringify({
          type: "ERROR",
          status: 429,
          code: "RESOURCE_EXHAUSTED",
          message: "Quota exhausted",
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    const agyDt = new Date(NOW - 90_000);
    fs.utimesSync(agyFile, agyDt, agyDt);

    const store = new HeadraceStore(storeHome);
    store.initDirs();
    const hiveStore = new HiveMemoryStore(store);
    const accounts = makePool(claudeDir);
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const scanRoots: Array<{ tool: "claude" | "codex"; dir: string }> = [
      { tool: "claude", dir: claudeScanRoot },
      { tool: "codex", dir: codexScanRoot },
    ];

    const service = createHandoffService({
      getAccounts: () => accounts,
      store,
      hiveStore,
      authBroker,
      adapters: new AdapterRegistry([]),
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getLocalTelemetry: async () => makeEmptyTelemetry(),
      radarScanRoots: scanRoots,
      antigravityBrainRoots: [agyBrainRoot],
      homeDir: tmpHome,
      nowMs: () => NOW,
    });

    const srv = await startTestServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await service.handleHttpRequest(req, res, url, {
        sendJson,
        assertAdminAuthorized: () => {},
      });
      if (!handled) sendJson(res, 404, { error: "Not found" });
    });

    try {
      // Unfiltered HTTP GET returns all 3 sessions
      const allRes = await fetch(`${srv.url}/api/sessions/handoff`);
      expect(allRes.status).toBe(200);
      const allBody = (await allRes.json()) as {
        stalledSessions: Array<{ sessionId: string; tool: string }>;
      };
      expect(allBody.stalledSessions).toHaveLength(3);

      // Filtered HTTP GET ?tool=claude returns only Claude session
      const claudeRes = await fetch(`${srv.url}/api/sessions/handoff?tool=claude`);
      expect(claudeRes.status).toBe(200);
      const claudeBody = (await claudeRes.json()) as {
        stalledSessions: Array<{ sessionId: string; tool: string }>;
      };
      expect(claudeBody.stalledSessions.map((s) => `${s.tool}:${s.sessionId}`)).toEqual([
        "claude:sess-gw-1",
      ]);

      // Filtered HTTP GET ?tool=codex returns only Codex session
      const codexRes = await fetch(`${srv.url}/api/sessions/handoff?tool=codex`);
      expect(codexRes.status).toBe(200);
      const codexBody = (await codexRes.json()) as {
        stalledSessions: Array<{ sessionId: string; tool: string }>;
      };
      expect(codexBody.stalledSessions.map((s) => `${s.tool}:${s.sessionId}`)).toEqual([
        "codex:sess-gw-codex-1",
      ]);

      // Invalid ?tool=bogus returns HTTP 400
      const bogusRes = await fetch(`${srv.url}/api/sessions/handoff?tool=bogus`);
      expect(bogusRes.status).toBe(400);
      const bogusBody = (await bogusRes.json()) as { error: string };
      expect(bogusBody.error).toContain("tool");

      // MCP live mode: { action: "list", tool: "codex" } filters cleanly
      const mcpLiveCodex = (await handleSessionHandoffMcpCall(
        { action: "list", tool: "codex" },
        { handoffService: service },
      )) as { stalledSessions: Array<{ sessionId: string; tool: string }> };
      expect(mcpLiveCodex.stalledSessions.map((s) => `${s.tool}:${s.sessionId}`)).toEqual([
        "codex:sess-gw-codex-1",
      ]);

      // MCP offline direct mode: { action: "list", tool: "codex" } filters cleanly
      const mcpOfflineCodex = (await handleSessionHandoffMcpCall(
        { action: "list", tool: "codex" },
        {
          accounts,
          store,
          hiveStore,
          authBroker,
          radarScanRoots: scanRoots,
          antigravityBrainRoots: [agyBrainRoot],
          homeDir: tmpHome,
          nowMs: NOW,
        },
      )) as { stalledSessions: Array<{ sessionId: string; tool: string }> };
      expect(mcpOfflineCodex.stalledSessions.map((s) => `${s.tool}:${s.sessionId}`)).toEqual([
        "codex:sess-gw-codex-1",
      ]);

      // MCP offline direct mode: { action: "list", tool: "antigravity" } filters cleanly
      const mcpOfflineAgy = (await handleSessionHandoffMcpCall(
        { action: "list", tool: "antigravity" },
        {
          accounts,
          store,
          hiveStore,
          authBroker,
          radarScanRoots: scanRoots,
          antigravityBrainRoots: [agyBrainRoot],
          homeDir: tmpHome,
          nowMs: NOW,
        },
      )) as { stalledSessions: Array<{ sessionId: string; tool: string }> };
      expect(mcpOfflineAgy.stalledSessions.map((s) => `${s.tool}:${s.sessionId}`)).toEqual([
        "antigravity:conv-gw-agy-1",
      ]);
    } finally {
      service.close();
      await srv.close();
    }
  });

  it("returns generic HTTP 500 error body hiding internal temp and system paths", async () => {
    const tmpHome = makeTempDir("headrace-gw-500-home-");
    const storeHome = makeTempDir("headrace-gw-500-store-");
    const store = new HeadraceStore(storeHome);
    store.initDirs();
    const hiveStore = new HiveMemoryStore(store);
    const authBroker = new AuthBroker({ lockDir: store.locksDir });

    const service = createHandoffService({
      getAccounts: () => [],
      store,
      hiveStore,
      authBroker,
      adapters: new AdapterRegistry([]),
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getLocalTelemetry: async () => {
        throw new Error(
          "ENOENT: failed reading /tmp/headrace-secret-42/cache.json and /var/folders/ab/cdef1234/T/vault.db",
        );
      },
      radarScanRoots: [],
      antigravityBrainRoots: [],
      homeDir: tmpHome,
      nowMs: () => NOW,
    });

    const srv = await startTestServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await service.handleHttpRequest(req, res, url, {
        sendJson,
        assertAdminAuthorized: () => {},
      });
      if (!handled) sendJson(res, 404, { error: "Not found" });
    });

    try {
      const getRes = await fetch(`${srv.url}/api/sessions/handoff`);
      expect(getRes.status).toBe(500);
      const getBody = (await getRes.json()) as { error: string };
      expect(getBody).toEqual({ error: "Session handoff request failed." });
      const getSerialized = JSON.stringify(getBody);
      expect(getSerialized).not.toContain("/tmp/");
      expect(getSerialized).not.toContain("/var/folders/");
      expect(getSerialized).not.toContain("vault.db");

      const postRes = await fetch(`${srv.url}/api/sessions/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(postRes.status).toBe(500);
      const postBody = (await postRes.json()) as { error: string };
      expect(postBody).toEqual({ error: "Session handoff request failed." });
    } finally {
      service.close();
      await srv.close();
    }
  });
});
