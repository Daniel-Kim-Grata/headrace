import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@headrace/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@headrace/core")>();
  const arena = await import("../../core/src/arena.js");
  return { ...actual, ...arena };
});

vi.mock("@headrace/gateway", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@headrace/gateway")>();
  const arenaService = await import("../../gateway/src/arenaService.js");
  return { ...actual, ...arenaService };
});

import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  type ProviderKind,
  QuotaTrajectoryTracker,
  type RoutingPreset,
  type TrustTier,
} from "@headrace/core";
import { runArenaCommand } from "../src/arenaCommand.js";
import type { CliCommandHelpers, CliCommandIo } from "../src/v09Commands.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (deltaMs: number) => new Date(NOW + deltaMs).toISOString();

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-arena-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makePool(): AccountRecord[] {
  return [
    {
      id: "antigravity-host",
      label: "Antigravity Host",
      provider: "antigravity",
      planName: "antigravity-ultra",
      planGroup: "antigravity:sub-aaaa1111",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      models: ["gemini-4-neon-high", "claude-opus-5-5-high"],
      quotaPools: {
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
      },
      maxConcurrency: 3,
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
            poolId: "gemini",
            remainingFraction: 0.92,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(20 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.75,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(4 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-111111",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 2,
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
            kind: "burst_5h",
            remainingFraction: 0.85,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "codex-pro-1",
      label: "Codex Pro #1",
      provider: "openai",
      planName: "chatgpt-pro",
      planGroup: "openai:sub-222222",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.95,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(2 * DAY_MS),
          },
        ],
      },
    },
  ];
}

function makeHelpers(): CliCommandHelpers {
  const validProviders = new Set<ProviderKind>([
    "openai",
    "anthropic",
    "google",
    "antigravity",
    "openrouter",
    "local",
    "custom",
  ]);
  const validPresets = new Set<RoutingPreset>([
    "balanced",
    "drain_first",
    "quality_first",
    "conserve_cost",
  ]);
  const validTrustTiers = new Set<TrustTier>(["public", "private", "regulated"]);

  return {
    validProviders,
    validPresets,
    validTrustTiers,
    parseStrictIntFlag(raw, flagName, min, max) {
      if (typeof raw !== "string" || !/^-?\d+$/.test(raw.trim())) {
        return {
          ok: false,
          error: `Flag '--${flagName}' must be an integer between ${min} and ${max}.`,
        };
      }
      const n = Number.parseInt(raw.trim(), 10);
      if (n < min || n > max) {
        return {
          ok: false,
          error: `Flag '--${flagName}' must be an integer between ${min} and ${max}.`,
        };
      }
      return { ok: true, value: n };
    },
    validateEnumFlag(raw, valid, flagName, fallback) {
      if (raw === undefined) return { ok: true, value: fallback };
      if (typeof raw !== "string" || !valid.has(raw as never)) {
        return { ok: false, error: `Invalid '--${flagName}' value '${String(raw)}'.` };
      }
      return { ok: true, value: raw as never };
    },
    readGatewayTokenFile(filePath) {
      return fs.readFileSync(filePath, "utf8").trim();
    },
    async withSigintAbort(fn, callerSignal) {
      const ctrl = new AbortController();
      if (callerSignal?.aborted) ctrl.abort();
      return fn(ctrl.signal);
    },
    loadHydratedPoolContext(store, nowMs) {
      const pool = store.loadPool();
      const authBroker = new AuthBroker({ lockDir: store.locksDir });
      const trajectoryTracker = new QuotaTrajectoryTracker();
      authBroker.loadFromStore(store, pool, trajectoryTracker, nowMs);
      return {
        pool,
        authBroker,
        trajectoryTracker,
        customModels: store.loadCustomModels(),
      };
    },
    resolveCliWorkspace: () => "test-ws",
  };
}

function makeIo(): { io: CliCommandIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  };
}

describe("v1.1.0 Arena CLI Command", () => {
  it("runs direct --dry-run in both ASCII table and --json modes", async () => {
    const homeDir = makeTempHome();
    const store = new HeadraceStore(homeDir);
    store.savePool(makePool());

    const helpers = makeHelpers();
    const tableCapture = makeIo();
    const code1 = await runArenaCommand({
      positionals: ["Compare", "actor", "models"],
      flags: { "dry-run": true, count: "3", preset: "drain_first" },
      store,
      homeOverride: homeDir,
      io: tableCapture.io,
      helpers,
      deps: { nowMs: () => NOW },
    });
    expect(code1).toBe(0);
    expect(tableCapture.err).toEqual([]);
    const rendered = tableCapture.out.join("\n");
    expect(rendered).toContain("[DRY RUN]");
    expect(rendered).toContain("+---");
    expect(rendered).toContain("antigravity-host / gemini-4-neon-high");

    const jsonCapture = makeIo();
    const code2 = await runArenaCommand({
      positionals: ["Compare actor models"],
      flags: { "dry-run": true, count: "3", json: true },
      store,
      homeOverride: homeDir,
      io: jsonCapture.io,
      helpers,
      deps: { nowMs: () => NOW },
    });
    expect(code2).toBe(0);
    const parsed = JSON.parse(jsonCapture.out.join("\n")) as {
      dryRun: boolean;
      contestants: unknown[];
    };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.contestants).toHaveLength(3);
  });

  it("runs direct live mode with --no-judge, --accounts, and supports list/show subcommands", async () => {
    const homeDir = makeTempHome();
    const store = new HeadraceStore(homeDir);
    store.savePool(makePool());
    const helpers = makeHelpers();

    const liveCapture = makeIo();
    const code = await runArenaCommand({
      positionals: ["Explain Raft leader election"],
      flags: {
        accounts: "antigravity-host:gemini,antigravity-host:3p",
        "no-judge": true,
        full: true,
        json: true,
      },
      store,
      homeOverride: homeDir,
      io: liveCapture.io,
      helpers,
      deps: {
        nowMs: () => NOW,
        executeCompletion: async ({ request, callbacks }) => {
          callbacks.onDelta(`Detailed Raft answer from ${request.model}`);
          return {
            ok: true,
            streamingNative: true,
            response: {
              id: `r-${request.model}`,
              model: request.model,
              content: `Detailed Raft answer from ${request.model}`,
              finishReason: "stop",
              usage: { promptTokens: 40, completionTokens: 30, totalTokens: 70 },
            },
          };
        },
      },
    });
    expect(code).toBe(0);
    const rec = JSON.parse(liveCapture.out.join("\n")) as {
      arenaId: string;
      status: string;
      judge?: unknown;
      contestants: Array<{ poolId?: string }>;
    };
    expect(rec.status).toBe("completed");
    expect(rec.judge).toBeUndefined();
    expect(rec.contestants.map((c) => c.poolId)).toEqual(["gemini", "3p"]);

    // `headrace arena list`
    const listCap = makeIo();
    expect(
      await runArenaCommand({
        positionals: ["list"],
        flags: {},
        store,
        homeOverride: homeDir,
        io: listCap.io,
        helpers,
      }),
    ).toBe(0);
    expect(listCap.out.join("\n")).toContain(rec.arenaId);

    // `headrace arena show <id>`
    const showCap = makeIo();
    expect(
      await runArenaCommand({
        positionals: ["show", rec.arenaId],
        flags: { full: true },
        store,
        homeOverride: homeDir,
        io: showCap.io,
        helpers,
      }),
    ).toBe(0);
    expect(showCap.out.join("\n")).toContain("Detailed Raft answer from gemini-4-neon-high");
  });

  it("auto-discovers vault tokens on loopback --gateway, blocks non-loopback vault tokens, and scrubs tokens from errors", async () => {
    const homeDir = makeTempHome();
    const store = new HeadraceStore(homeDir);
    store.initDirs();
    const vaultDir = path.join(homeDir, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const authTokenPath = path.join(vaultDir, "gateway-auth.token");
    const adminTokenPath = path.join(vaultDir, "gateway-admin.token");
    const SECRET_AUTH = "tok-auth-supersecret-999999";
    const SECRET_ADMIN = "tok-admin-supersecret-888888";
    fs.writeFileSync(authTokenPath, `${SECRET_AUTH}\n`, { mode: 0o600 });
    fs.writeFileSync(adminTokenPath, `${SECRET_ADMIN}\n`, { mode: 0o600 });

    const helpers = makeHelpers();
    const seenHeaders: Array<Record<string, string>> = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push({ ...hdrs });
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          arenaId: "arena_gw_01",
          createdAt: iso(0),
          completedAt: iso(100),
          status: "completed",
          dryRun: false,
          prompt: "Hi",
          promptHash: "1234",
          taskClass: "backend_implementation",
          preset: "balanced",
          weight: "medium",
          trustTier: "private",
          requireZeroDataRetention: false,
          plan: [],
          contestants: [],
          winners: {},
          advisories: [],
          totalDurationMs: 100,
          totalEstimatedApiEquivalentUsd: 0,
          totalEstimatedAvoidedPaygUsd: 0,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    // 1. Live loopback auto-discovers BOTH Bearer and Admin tokens
    const liveCap = makeIo();
    const liveCode = await runArenaCommand({
      positionals: ["Hello gateway"],
      flags: { gateway: "http://127.0.0.1:7842", "plist-dir": path.join(homeDir, "no-plist") },
      store,
      homeOverride: homeDir,
      io: liveCap.io,
      helpers,
      deps: { fetch: mockFetch, watchEnv: {} },
    });
    expect(liveCode).toBe(0);
    expect(seenHeaders[0]?.authorization).toBe(`Bearer ${SECRET_AUTH}`);
    expect(seenHeaders[0]?.["x-headrace-admin-token"]).toBe(SECRET_ADMIN);

    // 2. Dry-run loopback omits Admin token
    const dryCap = makeIo();
    await runArenaCommand({
      positionals: ["Dry gateway"],
      flags: {
        gateway: "http://127.0.0.1:7842",
        "dry-run": true,
        "plist-dir": path.join(homeDir, "no-plist"),
      },
      store,
      homeOverride: homeDir,
      io: dryCap.io,
      helpers,
      deps: { fetch: mockFetch, watchEnv: {} },
    });
    expect(seenHeaders[1]?.authorization).toBe(`Bearer ${SECRET_AUTH}`);
    expect(seenHeaders[1]?.["x-headrace-admin-token"]).toBeUndefined();

    // 3. Non-loopback HTTPS URL MUST refuse vault token file
    const nonLoopbackCap = makeIo();
    const nonLoopbackCode = await runArenaCommand({
      positionals: ["Remote test"],
      flags: {
        gateway: "https://remote.example.com",
        "auth-token-file": authTokenPath,
        "plist-dir": path.join(homeDir, "no-plist"),
      },
      store,
      homeOverride: homeDir,
      io: nonLoopbackCap.io,
      helpers,
      deps: { fetch: mockFetch, watchEnv: {} },
    });
    expect(nonLoopbackCode).toBe(1);
    expect(nonLoopbackCap.err.join("\n")).toContain("non-loopback");

    // 4. Error responses echoing tokens are strictly scrubbed from stderr
    const errCap = makeIo();
    const errCode = await runArenaCommand({
      positionals: ["Error echo test"],
      flags: { gateway: "http://127.0.0.1:7842", "plist-dir": path.join(homeDir, "no-plist") },
      store,
      homeOverride: homeDir,
      io: errCap.io,
      helpers,
      deps: {
        watchEnv: {},
        fetch: async () =>
          new Response(
            JSON.stringify({ error: `Failed auth ${SECRET_AUTH} and admin ${SECRET_ADMIN}` }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
      },
    });
    expect(errCode).toBe(1);
    const errOut = errCap.err.join("\n");
    expect(errOut).not.toContain(SECRET_AUTH);
    expect(errOut).not.toContain(SECRET_ADMIN);
    expect(errOut).toContain("[REDACTED]");
  });

  it("rejects invalid CLI flags cleanly with non-zero exit code", async () => {
    const homeDir = makeTempHome();
    const store = new HeadraceStore(homeDir);
    const helpers = makeHelpers();

    // Missing prompt
    const cap1 = makeIo();
    expect(await runArenaCommand({ positionals: [], flags: {}, store, io: cap1.io, helpers })).toBe(
      1,
    );
    expect(cap1.err.join("\n")).toContain("Usage: headrace arena");

    // Conflicting --judge and --no-judge
    const cap2 = makeIo();
    expect(
      await runArenaCommand({
        positionals: ["hi"],
        flags: { judge: true, "no-judge": true },
        store,
        io: cap2.io,
        helpers,
      }),
    ).toBe(1);
    expect(cap2.err.join("\n")).toContain("cannot be combined");

    // Out-of-range --count
    const cap3 = makeIo();
    expect(
      await runArenaCommand({
        positionals: ["hi"],
        flags: { count: "5" },
        store,
        io: cap3.io,
        helpers,
      }),
    ).toBe(1);

    // Fewer than 2 models in --models
    const cap4 = makeIo();
    expect(
      await runArenaCommand({
        positionals: ["hi"],
        flags: { models: "gemini-4-neon-high" },
        store,
        io: cap4.io,
        helpers,
      }),
    ).toBe(1);

    // Invalid --preset
    const cap5 = makeIo();
    expect(
      await runArenaCommand({
        positionals: ["hi"],
        flags: { preset: "turbo_invalid" },
        store,
        io: cap5.io,
        helpers,
      }),
    ).toBe(1);
  });
});
