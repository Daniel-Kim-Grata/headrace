import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  type LocalTelemetrySnapshot,
  type WorkspaceHandoffDossier,
  type WorkspacesReport,
} from "@headrace/core";
import { type WorkspacesHttpHelpers, createWorkspacesService } from "@headrace/gateway";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/index.js";
import { runWorkspaceCommand } from "../src/workspaceCommand.js";

const BASE_NOW = Date.parse("2026-12-29T22:30:00.000Z");
const HOUR_MS = 3_600_000;
const TEST_HOME = "/Users/alice";

const SYNTH_AUTH_TOKEN = ["hr", "gw", "auth", "secret9876"].join("_");
const SYNTH_SK_TOKEN = ["sk", "proj", "cliLeak", "12345678"].join("-");
const SYNTH_GH_TOKEN = ["ghp", "CliFakeToken", "9876543210"].join("_");
const SYNTH_PREFIX_AIZA = `prefix${["AIza", "SyAbc", "12345"].join("")}`;
const SYNTH_PREFIX_HRGW = `prefix${["hrgw", "tok", "12345"].join("_")}`;
const SYNTH_PREFIX_GLPAT = `prefix${["glpat", "tok", "12345"].join("-")}`;
const SYNTH_PREFIX_HEX32 = `g${"ab12cd34".repeat(4)}`;
const SYNTH_SUB_ID = ["sub", "12345678"].join("_");

function hasDisallowedControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 0x0a) continue;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempDir(prefix = "headrace-v19-ws-cli-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
    out,
    err,
  };
}

function makePool(nowMs = BASE_NOW): AccountRecord[] {
  const iso = new Date(nowMs).toISOString();
  return [
    {
      id: "claude-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      models: ["claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso,
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: new Date(nowMs + 48 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
  ];
}

function makeTelemetry(nowMs = BASE_NOW): LocalTelemetrySnapshot {
  return {
    capturedAt: new Date(nowMs).toISOString(),
    providers: [],
    activeSessions: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        sessionId: "claude-cli-1",
        cwd: "/Users/alice/projects/headrace",
        model: "claude-opus-4-6",
        status: "active",
        updatedAt: new Date(nowMs - 60_000).toISOString(),
        source: "claude-code",
      },
    ],
    stalledSessions: [],
    usageByModel: [],
    usageByRepo: [
      {
        repo: "headrace",
        inputTokens: 40_000,
        outputTokens: 10_000,
        cacheReadTokens: 160_000,
        cacheCreationTokens: 0,
        totalTokens: 210_000,
        estimatedCostUsd: 1.5,
        turns: 18,
        sessions: 2,
        activeSessions: 1,
        stalledSessions: 0,
        providers: ["anthropic"],
        topModels: ["claude-opus-4-6"],
        byProvider: [],
      },
    ],
    totalEstimatedCostUsd: 1.5,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function seedStoreWithHive(homeDir: string) {
  const store = new HeadraceStore(homeDir);
  store.savePool(makePool());
  const hiveStore = new HiveMemoryStore(store);
  const coordStore = new HiveCoordinationStore(store);

  await hiveStore.post(
    {
      workspaceId: "headrace-a1b2c3d4",
      kind: "decision",
      title: "Unified cross-harness handoff brief",
      summary: "Emit zero-PII Markdown dossiers via CLI and Gateway.",
      relatedFiles: ["packages/core/src/workspaces.ts"],
      trustTier: "private",
      verificationStatus: "verified",
      provenance: { origin: "human" },
    },
    BASE_NOW - 10 * 60_000,
  );
  await hiveStore.post(
    {
      workspaceId: "headrace-a1b2c3d4",
      kind: "fact",
      title: "REGULATED_CLI_CANARY",
      summary: "Must never surface in CLI output",
      trustTier: "regulated",
      requireZeroDataRetention: true,
      provenance: { origin: "human" },
    },
    BASE_NOW - 5 * 60_000,
  );
  await coordStore.claimLease(
    {
      workspaceId: "headrace-a1b2c3d4",
      agentId: "claude-cli-agent",
      scopePaths: ["packages/cli/src/workspaceCommand.ts"],
      intent: "Wire workspace CLI command",
      trustTier: "private",
    },
    BASE_NOW - 3 * 60_000,
  );
  return { store, hiveStore, coordStore };
}

async function startMockGateway(opts: {
  store: HeadraceStore;
  hiveStore: HiveMemoryStore;
  coordStore: HiveCoordinationStore;
  authToken: string;
}): Promise<{ baseUrl: string; receivedAuthHeaders: string[] }> {
  const receivedAuthHeaders: string[] = [];
  const service = createWorkspacesService({
    store: opts.store,
    hiveStore: opts.hiveStore,
    coordStore: opts.coordStore,
    getAccounts: () => makePool(),
    getLocalTelemetry: async () => makeTelemetry(),
    homeDir: TEST_HOME,
    radarScanRoots: [],
    antigravityBrainRoots: [],
    nowMs: () => BASE_NOW,
  });

  const helpers: WorkspacesHttpHelpers = {
    sendJson(res, statusCode, body, extraHeaders) {
      if (res.headersSent || res.writableEnded) return;
      const payload = JSON.stringify(body);
      res.writeHead(statusCode, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(payload),
        ...extraHeaders,
      });
      res.end(payload);
    },
  };

  const server = http.createServer(async (req, res) => {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    receivedAuthHeaders.push(auth);
    if (auth !== `Bearer ${opts.authToken}`) {
      helpers.sendJson(res, 401, { error: "Unauthorized" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await service.handleHttpRequest(req, res, url, helpers);
    if (!handled) {
      helpers.sendJson(res, 404, { error: "Not found" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock gateway");
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}`, receivedAuthHeaders };
}

describe("v1.9.0 workspace CLI command (runCli & runWorkspaceCommand)", () => {
  it("supports end-to-end offline list, show, handoff via both 'workspace' and 'workspaces' aliases", async () => {
    const homeDir = makeTempDir();
    await seedStoreWithHive(homeDir);
    const deps = {
      nowMs: () => BASE_NOW,
      watchEnv: { HOME: TEST_HOME },
      radarScanRoots: [] as Array<{ tool: "claude" | "codex"; dir: string }>,
      antigravityBrainRoots: [] as string[],
      collectLocalTelemetry: async () => makeTelemetry(),
    };

    // 1. Direct `runWorkspaceCommand` `--help` & `runCli(["workspace", "--help"])`
    {
      const { io, out, err } = makeIo();
      const code = await runWorkspaceCommand({
        positionals: [],
        flags: { help: true },
        store: new HeadraceStore(homeDir),
        homeOverride: homeDir,
        nowMs: BASE_NOW,
        io,
        deps,
      });
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      expect(out.join("\n")).toContain("headrace workspace handoff <repo>");
    }
    {
      const { io, out, err } = makeIo();
      const code = await runCli(["workspace", "--help"], io, deps);
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      expect(out.join("\n")).toContain("headrace workspace");
    }

    // 2. `headrace workspace` (default list table)
    {
      const { io, out, err } = makeIo();
      const code = await runCli(["workspace", "--home", homeDir], io, deps);
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const table = out.join("\n");
      expect(table).toContain("headrace");
      expect(table).toContain("80.0%");
      expect(table).not.toContain("REGULATED_CLI_CANARY");
    }

    // 3. `headrace workspaces list --json --hours 48 --limit 5` (alias!)
    {
      const { io, out, err } = makeIo();
      const code = await runCli(
        ["workspaces", "list", "--home", homeDir, "--hours", "48", "--limit", "5", "--json"],
        io,
        deps,
      );
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const report = JSON.parse(out.join("\n")) as WorkspacesReport;
      expect(report.schemaVersion).toBe(1);
      expect(report.hours).toBe(48);
      expect(report.limit).toBe(5);
      expect(report.workspaces[0]?.repo).toBe("headrace");
      expect(out.join("\n")).not.toContain("REGULATED_CLI_CANARY");
    }

    // 4. `headrace workspace show headrace` (text & json)
    {
      const { io, out, err } = makeIo();
      const code = await runCli(["workspace", "show", "headrace", "--home", homeDir], io, deps);
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      expect(out.join("\n")).toContain("Workspace:       headrace");
      expect(out.join("\n")).toContain("Active Hive Claims:");
    }
    {
      const { io, out, err } = makeIo();
      const code = await runCli(
        ["workspace", "show", "headrace", "--home", homeDir, "--json"],
        io,
        deps,
      );
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const detail = JSON.parse(out.join("\n")) as {
        schemaVersion: number;
        workspace: { repo: string };
      };
      expect(detail.schemaVersion).toBe(1);
      expect(detail.workspace.repo).toBe("headrace");
    }

    // 5. `headrace workspace handoff headrace` (default markdown, --format json, --json)
    {
      const { io, out, err } = makeIo();
      const code = await runCli(["workspace", "handoff", "headrace", "--home", homeDir], io, deps);
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const md = out.join("\n");
      expect(md).toContain("# Workspace Handoff Dossier: headrace");
      expect(md).not.toContain("REGULATED_CLI_CANARY");
      expect(md).not.toContain("alice");
    }
    {
      const { io, out, err } = makeIo();
      const code = await runCli(
        ["workspace", "handoff", "headrace", "--home", homeDir, "--format", "json"],
        io,
        deps,
      );
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const dossier = JSON.parse(out.join("\n")) as WorkspaceHandoffDossier;
      expect(dossier.schemaVersion).toBe(1);
      expect(dossier.repo).toBe("headrace");
      expect(dossier.markdown).toContain("# Workspace Handoff Dossier: headrace");
    }

    // 6. Unknown repo -> exit 1
    {
      const { io, err } = makeIo();
      const code = await runCli(["workspace", "show", "missing-repo", "--home", homeDir], io, deps);
      expect(code).toBe(1);
      expect(err.join("\n")).toContain("not found");
    }
  });

  it("enforces strict flag and subcommand validation", async () => {
    const homeDir = makeTempDir();
    const store = new HeadraceStore(homeDir);
    const baseDeps = {
      nowMs: () => BASE_NOW,
      watchEnv: { HOME: TEST_HOME },
    };

    const invalidCalls: Array<{ positionals: string[]; flags: Record<string, string | boolean> }> =
      [
        { positionals: ["delete", "headrace"], flags: {} },
        { positionals: ["list", "extra"], flags: {} },
        { positionals: ["show"], flags: {} },
        { positionals: ["handoff"], flags: {} },
        { positionals: ["list"], flags: { format: "markdown" } },
        { positionals: ["show", "headrace"], flags: { format: "json" } },
        { positionals: ["show", "headrace"], flags: { limit: "5" } },
        { positionals: ["handoff", "headrace"], flags: { limit: "5" } },
        { positionals: ["handoff", "headrace"], flags: { json: true, format: "markdown" } },
        { positionals: ["handoff", "headrace"], flags: { format: "yaml" } },
        { positionals: ["list"], flags: { hours: "0" } },
        { positionals: ["list"], flags: { hours: "721" } },
        { positionals: ["list"], flags: { limit: "0" } },
        { positionals: ["list"], flags: { limit: "101" } },
        { positionals: ["show", "../escape"], flags: {} },
        { positionals: ["show", "unknown"], flags: {} },
        { positionals: ["handoff", "alice"], flags: {} },
        { positionals: ["handoff", SYNTH_SK_TOKEN], flags: {} },
        { positionals: ["show", SYNTH_PREFIX_AIZA], flags: {} },
        { positionals: ["show", SYNTH_PREFIX_HRGW], flags: {} },
        { positionals: ["show", SYNTH_PREFIX_GLPAT], flags: {} },
        { positionals: ["show", SYNTH_PREFIX_HEX32], flags: {} },
        { positionals: ["show", SYNTH_SUB_ID], flags: {} },
        { positionals: ["list"], flags: { "plist-dir": true } },
        { positionals: ["list"], flags: { "plist-dir": "" } },
        { positionals: ["list"], flags: { "plist-dir": "   " } },
        {
          positionals: ["list"],
          flags: { gateway: "http://127.0.0.1:7842", "plist-dir": true },
        },
        {
          positionals: ["list"],
          flags: { gateway: "http://127.0.0.1:7842", "plist-dir": "" },
        },
        { positionals: ["list"], flags: { bogus: "1" } },
      ];

    for (const tc of invalidCalls) {
      const { io, err } = makeIo();
      const code = await runWorkspaceCommand({
        positionals: tc.positionals,
        flags: tc.flags,
        store,
        homeOverride: homeDir,
        nowMs: BASE_NOW,
        io,
        deps: baseDeps,
      });
      expect(code, `expected exit 1 for ${JSON.stringify(tc)}`).toBe(1);
      const errOut = err.join("\n");
      expect(errOut.length).toBeGreaterThan(0);
      for (const secret of [
        SYNTH_SK_TOKEN,
        SYNTH_PREFIX_AIZA,
        SYNTH_PREFIX_HRGW,
        SYNTH_PREFIX_GLPAT,
        SYNTH_PREFIX_HEX32,
        SYNTH_SUB_ID,
      ]) {
        expect(errOut).not.toContain(secret);
      }
    }
  });

  it("works end-to-end against a mock loopback Gateway over list, show, and handoff (json & markdown)", async () => {
    const homeDir = makeTempDir();
    const { store, hiveStore, coordStore } = await seedStoreWithHive(homeDir);
    const { baseUrl, receivedAuthHeaders } = await startMockGateway({
      store,
      hiveStore,
      coordStore,
      authToken: SYNTH_AUTH_TOKEN,
    });

    const tokenFile = path.join(homeDir, "gw-token.txt");
    fs.writeFileSync(tokenFile, `${SYNTH_AUTH_TOKEN}\n`, { mode: 0o600 });

    const deps = {
      nowMs: () => BASE_NOW,
      watchEnv: { HOME: TEST_HOME },
    };

    // List via gateway
    {
      const { io, out, err } = makeIo();
      const code = await runCli(
        [
          "workspace",
          "list",
          "--gateway",
          baseUrl,
          "--auth-token-file",
          tokenFile,
          "--home",
          homeDir,
          "--json",
        ],
        io,
        deps,
      );
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const report = JSON.parse(out.join("\n")) as WorkspacesReport;
      expect(report.workspaces[0]?.repo).toBe("headrace");
    }

    // Show via gateway
    {
      const { io, out, err } = makeIo();
      const code = await runCli(
        [
          "workspace",
          "show",
          "headrace",
          "--gateway",
          baseUrl,
          "--auth-token-file",
          tokenFile,
          "--home",
          homeDir,
        ],
        io,
        deps,
      );
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      expect(out.join("\n")).toContain("Workspace:       headrace");
    }

    // Handoff Markdown via gateway
    {
      const { io, out, err } = makeIo();
      const code = await runCli(
        [
          "workspace",
          "handoff",
          "headrace",
          "--format",
          "markdown",
          "--gateway",
          baseUrl,
          "--auth-token-file",
          tokenFile,
          "--home",
          homeDir,
        ],
        io,
        deps,
      );
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      expect(out.join("\n")).toContain("# Workspace Handoff Dossier: headrace");
      expect(out.join("\n")).not.toContain(SYNTH_AUTH_TOKEN);
    }

    // Handoff JSON via gateway
    {
      const { io, out, err } = makeIo();
      const code = await runCli(
        [
          "workspace",
          "handoff",
          "headrace",
          "--json",
          "--gateway",
          baseUrl,
          "--auth-token-file",
          tokenFile,
          "--home",
          homeDir,
        ],
        io,
        deps,
      );
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const dossier = JSON.parse(out.join("\n")) as WorkspaceHandoffDossier;
      expect(dossier.repo).toBe("headrace");
    }

    expect(receivedAuthHeaders.length).toBe(4);
    for (const hdr of receivedAuthHeaders) {
      expect(hdr).toBe(`Bearer ${SYNTH_AUTH_TOKEN}`);
    }
  });

  it("refuses non-loopback --gateway + --auth-token-file BEFORE reading disk, enforces redirect:error, 8 MiB cap, and scrub-before-truncate", async () => {
    const homeDir = makeTempDir();
    const store = new HeadraceStore(homeDir);

    // 1. Pre-read non-loopback token refusal: readGatewayTokenFile and fetch MUST NOT be called!
    {
      const readSpy = vi.fn(() => SYNTH_AUTH_TOKEN);
      const fetchSpy = vi.fn(async () => new Response("{}"));
      const { io, err } = makeIo();
      const code = await runWorkspaceCommand({
        positionals: ["list"],
        flags: {
          gateway: "https://remote-gateway.example.com",
          "auth-token-file": path.join(homeDir, "nonexistent-secret.tok"),
        },
        store,
        homeOverride: homeDir,
        nowMs: BASE_NOW,
        io,
        helpers: { readGatewayTokenFile: readSpy },
        deps: { fetch: fetchSpy as unknown as typeof fetch, watchEnv: { HOME: TEST_HOME } },
      });
      expect(code).toBe(1);
      expect(readSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(err.join("\n")).toContain("non-loopback");
    }

    // 2. redirect: "error" + scrub-before-truncate on HTTP 500 error body spanning char 190..240
    {
      const seenInits: Array<RequestInit | undefined> = [];
      const longErrorBody = `${"x".repeat(188)} /Users/alice/secret ${SYNTH_SK_TOKEN} ${SYNTH_GH_TOKEN} tail`;
      const mockFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
        seenInits.push(init);
        return new Response(longErrorBody, {
          status: 500,
          headers: { "content-type": "text/plain" },
        });
      });
      const { io, err } = makeIo();
      const code = await runWorkspaceCommand({
        positionals: ["list"],
        flags: { gateway: "http://127.0.0.1:7842" },
        store,
        homeOverride: homeDir,
        nowMs: BASE_NOW,
        io,
        deps: { fetch: mockFetch as unknown as typeof fetch, watchEnv: { HOME: TEST_HOME } },
      });
      expect(code).toBe(1);
      expect(seenInits[0]?.redirect).toBe("error");
      expect(seenInits[0]?.signal).toBeDefined();
      const errText = err.join("\n");
      expect(errText).not.toContain("alice");
      expect(errText).not.toContain("/Users/");
      expect(errText).not.toContain(SYNTH_SK_TOKEN);
      expect(errText).not.toContain(SYNTH_GH_TOKEN);
    }

    // 3. 8 MiB bounded read enforcement
    {
      const oversized = "a".repeat(8 * 1024 * 1024 + 64);
      const mockFetch = vi.fn(
        async () =>
          new Response(oversized, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      const { io, err } = makeIo();
      const code = await runWorkspaceCommand({
        positionals: ["list"],
        flags: { gateway: "http://127.0.0.1:7842" },
        store,
        homeOverride: homeDir,
        nowMs: BASE_NOW,
        io,
        deps: { fetch: mockFetch as unknown as typeof fetch, watchEnv: { HOME: TEST_HOME } },
      });
      expect(code).toBe(1);
      expect(err.join("\n")).toContain("exceeded");
    }

    // 4. Full Markdown output scrubbing (multi-line PEM + ANSI + OS username + secret)
    {
      const pemBlock = [
        ["-----BEGIN ", "RSA PRIVATE KEY-----"].join(""),
        "MIIEFAKEKEYBODY1234567890",
        ["-----END ", "RSA PRIVATE KEY-----"].join(""),
      ].join("\n");
      const dirtyMd = [
        "# Workspace Handoff Dossier: headrace",
        `\x1b[31mPath /Users/alice/headrace token ${SYNTH_SK_TOKEN}\x1b[0m`,
        pemBlock,
      ].join("\n");
      const mockFetch = vi.fn(
        async () =>
          new Response(dirtyMd, {
            status: 200,
            headers: { "content-type": "text/markdown; charset=utf-8" },
          }),
      );
      const { io, out, err } = makeIo();
      const code = await runWorkspaceCommand({
        positionals: ["handoff", "headrace"],
        flags: { gateway: "http://127.0.0.1:7842", format: "markdown" },
        store,
        homeOverride: homeDir,
        nowMs: BASE_NOW,
        io,
        deps: { fetch: mockFetch as unknown as typeof fetch, watchEnv: { HOME: TEST_HOME } },
      });
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const rendered = out.join("\n");
      expect(rendered).toContain("# Workspace Handoff Dossier: headrace");
      expect(rendered).not.toContain("alice");
      expect(rendered).not.toContain("/Users/");
      expect(rendered).not.toContain(SYNTH_SK_TOKEN);
      expect(rendered).not.toContain("MIIEFAKEKEYBODY1234567890");
      expect(hasDisallowedControlChars(rendered)).toBe(false);
    }

    // 5. Clamps/validates out-of-range gateway `hours` on `show --json` (must stay within 1..720)
    for (const badHours of [0, -12, 721, 999_999]) {
      const mockFetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              schemaVersion: 1,
              capturedAt: new Date(BASE_NOW).toISOString(),
              hours: badHours,
              workspace: {
                repo: "headrace",
                harnesses: ["claude"],
                activeSessions: 0,
                stalledSessions: 0,
                idleSessions: 0,
                sessions: [],
                usage: {
                  turns: 0,
                  sessions: 0,
                  inputTokens: 0,
                  outputTokens: 0,
                  thinkingTokens: 0,
                  cacheReadTokens: 0,
                  cacheCreationTokens: 0,
                  totalTokens: 0,
                  cacheHitPct: null,
                  estimatedCostUsd: 0,
                  providers: [],
                  topModels: [],
                },
                hive: {
                  workspaceIds: [],
                  activeClaimCount: 0,
                  blackboardCount: 0,
                  memoryCount: 0,
                  verifiedCount: 0,
                  potentiallyStaleCount: 0,
                  signalCount: 0,
                  activeClaims: [],
                  blackboardHighlights: [],
                  memoryHighlights: [],
                  recentSignals: [],
                },
                recentSwarms: [],
                recentArenas: [],
                lastActivityAt: null,
                nextCommands: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      );
      const { io, out, err } = makeIo();
      const code = await runWorkspaceCommand({
        positionals: ["show", "headrace"],
        flags: { gateway: "http://127.0.0.1:7842", hours: "48", json: true },
        store,
        homeOverride: homeDir,
        nowMs: BASE_NOW,
        io,
        deps: { fetch: mockFetch as unknown as typeof fetch, watchEnv: { HOME: TEST_HOME } },
      });
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const payload = JSON.parse(out.join("\n")) as { hours: number };
      expect(payload.hours).toBe(48);
    }
  });

  it("resolves mixed-case repo 'MyApp' + Hive 'myapp-a1b2c3d4' via both 'MyApp' and 'myapp' in offline CLI", async () => {
    const homeDir = makeTempDir();
    const store = new HeadraceStore(homeDir);
    store.savePool(makePool());
    const hiveStore = new HiveMemoryStore(store);
    await hiveStore.post(
      {
        workspaceId: "myapp-a1b2c3d4",
        kind: "decision",
        title: "Case-insensitive CLI show",
        summary: "Both MyApp and myapp work offline.",
        trustTier: "private",
        verificationStatus: "verified",
        provenance: { origin: "human" },
      },
      BASE_NOW - 5 * 60_000,
    );
    const deps = {
      nowMs: () => BASE_NOW,
      watchEnv: { HOME: TEST_HOME },
      radarScanRoots: [] as Array<{ tool: "claude" | "codex"; dir: string }>,
      antigravityBrainRoots: [] as string[],
      collectLocalTelemetry: async () => ({
        ...makeTelemetry(),
        activeSessions: [
          {
            provider: "anthropic" as const,
            accountLabel: "Claude Max #1",
            sessionId: "claude-myapp-cli",
            cwd: "/Users/alice/projects/MyApp",
            model: "claude-opus-4-6",
            status: "active" as const,
            updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
            source: "claude-code",
          },
        ],
        usageByRepo: [
          {
            repo: "MyApp",
            inputTokens: 10_000,
            outputTokens: 2_000,
            cacheReadTokens: 40_000,
            cacheCreationTokens: 0,
            totalTokens: 52_000,
            estimatedCostUsd: 0.5,
            turns: 6,
            sessions: 1,
            activeSessions: 1,
            stalledSessions: 0,
            providers: ["anthropic" as const],
            topModels: ["claude-opus-4-6"],
            byProvider: [],
          },
        ],
      }),
    };

    for (const slug of ["MyApp", "myapp"]) {
      const { io, out, err } = makeIo();
      const code = await runCli(["workspace", "show", slug, "--home", homeDir, "--json"], io, deps);
      expect(code, `offline show for ${slug}`).toBe(0);
      expect(err).toHaveLength(0);
      const parsed = JSON.parse(out.join("\n")) as {
        workspace: { repo: string; hive: { workspaceIds: string[]; blackboardCount: number } };
      };
      expect(parsed.workspace.repo).toBe("MyApp");
      expect(parsed.workspace.hive.workspaceIds).toEqual(["myapp-a1b2c3d4"]);
      expect(parsed.workspace.hive.blackboardCount).toBe(1);
    }
  });
});
