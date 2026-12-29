import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  type ProviderKind,
  QuotaTrajectoryTracker,
  type RoutingPreset,
  type TrustTier,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runHandoffCommand } from "../src/handoffCommand.js";
import type { CliCommandHelpers, CliCommandIo } from "../src/v09Commands.js";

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

function makeHelpers(): CliCommandHelpers {
  return {
    validProviders: new Set<ProviderKind>([
      "openai",
      "anthropic",
      "google",
      "antigravity",
      "openrouter",
      "local",
      "custom",
    ]),
    validPresets: new Set<RoutingPreset>([
      "balanced",
      "drain_first",
      "quality_first",
      "conserve_cost",
    ]),
    validTrustTiers: new Set<TrustTier>(["public", "private", "regulated"]),
    parseStrictIntFlag: (raw, flagName, min, max) => {
      if (typeof raw !== "string" || !/^-?\d+$/.test(raw.trim())) {
        return {
          ok: false,
          error: `Flag '--${flagName}' must be an integer between ${min} and ${max}.`,
        };
      }
      const val = Number(raw.trim());
      if (!Number.isInteger(val) || val < min || val > max) {
        return {
          ok: false,
          error: `Flag '--${flagName}' must be an integer between ${min} and ${max}.`,
        };
      }
      return { ok: true, value: val };
    },
    validateEnumFlag: (raw, valid, flagName, fallback) => {
      if (raw === undefined) return { ok: true, value: fallback };
      if (typeof raw !== "string" || !valid.has(raw as never)) {
        return { ok: false, error: `Invalid '--${flagName}' value.` };
      }
      return { ok: true, value: raw as never };
    },
    readGatewayTokenFile: (filePath: string) => fs.readFileSync(filePath, "utf8").trim(),
    withSigintAbort: async (fn, callerSignal) => {
      const ctrl = new AbortController();
      if (callerSignal?.aborted) ctrl.abort();
      else callerSignal?.addEventListener("abort", () => ctrl.abort(), { once: true });
      return fn(ctrl.signal);
    },
    loadHydratedPoolContext: (store, nowMs) => {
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
    resolveCliWorkspace: () => "default-workspace",
  };
}

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  const rawChunks: string[] = [];
  const io: CliCommandIo = {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    stdoutRaw: (chunk) => rawChunks.push(chunk),
  };
  return { io, out, err, rawChunks };
}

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
            remainingFraction: 0.8,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(12 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-1-sib",
      label: "Claude Max #1 Sibling",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max1",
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
            remainingFraction: 0.92,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(11 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            remainingFraction: 0.9,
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
            remainingFraction: 0.88,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(15 * HOUR_MS),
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

function seedSessions(userHome: string): { claudeDir: string; scanRoot: string; agyBrain: string } {
  const claudeDir = path.join(userHome, ".claude");
  const scanRoot = path.join(claudeDir, "projects");
  const claudePath = path.join(scanRoot, "myrepo", "sess-cli-latest.jsonl");
  fs.mkdirSync(path.dirname(claudePath), { recursive: true });
  fs.writeFileSync(
    claudePath,
    `${[
      JSON.stringify({
        type: "user",
        cwd: path.join(userHome, "code", "myrepo"),
        message: {
          role: "user",
          content:
            "Finish session handoff CLI for bob@example.com with sk-ant-api03-secretsecretsecretsecretsecret",
        },
      }),
      JSON.stringify({
        type: "error",
        status: 429,
        error: { message: "rate_limit_error: 5h burst exceeded" },
      }),
    ].join("\n")}\n`,
    "utf8",
  );
  const dt1 = new Date(NOW - 30_000);
  fs.utimesSync(claudePath, dt1, dt1);

  const agyBrain = path.join(userHome, ".gemini", "antigravity", "brain");
  const agyPath = path.join(
    agyBrain,
    "sess-cli-agy",
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(agyPath), { recursive: true });
  fs.writeFileSync(
    agyPath,
    `${JSON.stringify({
      type: "ERROR",
      status: 429,
      code: "RESOURCE_EXHAUSTED",
      created_at: iso(-10 * 60_000),
    })}\n`,
    "utf8",
  );
  const dt2 = new Date(NOW - 10 * 60_000);
  fs.utimesSync(agyPath, dt2, dt2);

  return { claudeDir, scanRoot, agyBrain };
}

describe("v1.2 Pillar 1 — CLI `headrace handoff` Command", () => {
  it("lists stalled sessions, builds explicit & auto-picked redacted plans, and runs local live failover + streaming", async () => {
    const userHome = makeTempDir("headrace-cli-userhome-");
    const storeHome = makeTempDir("headrace-cli-store-");
    const { claudeDir, scanRoot, agyBrain } = seedSessions(userHome);

    const store = new HeadraceStore(storeHome);
    store.initDirs();
    store.savePool(makePool(claudeDir));

    const helpers = makeHelpers();
    const sharedDeps = {
      radarScanRoots: [{ tool: "claude" as const, dir: scanRoot }],
      antigravityBrainRoots: [agyBrain],
      watchEnv: { HOME: userHome },
      nowMs: () => NOW,
    };

    // 1. `headrace handoff --list --json`
    const listIo = makeIo();
    const listCode = await runHandoffCommand({
      positionals: [],
      flags: { list: true, json: true },
      store,
      homeOverride: storeHome,
      io: listIo.io,
      helpers,
      deps: sharedDeps,
    });
    expect(listCode).toBe(0);
    const listJson = JSON.parse(listIo.out.join("\n")) as {
      stalledSessions: Array<{ sessionId: string; tool: string; cwd?: string }>;
    };
    expect(listJson.stalledSessions.map((s) => s.sessionId)).toEqual([
      "sess-cli-latest",
      "sess-cli-agy",
    ]);
    const firstCliStalled = listJson.stalledSessions[0];
    expect(firstCliStalled ? "cwd" in firstCliStalled : true).toBe(false);

    // 2. `headrace handoff` (no sessionId -> auto-picks newest stalled session!)
    const autoIo = makeIo();
    const autoCode = await runHandoffCommand({
      positionals: [],
      flags: { json: true },
      store,
      homeOverride: storeHome,
      io: autoIo.io,
      helpers,
      deps: sharedDeps,
    });
    expect(autoCode).toBe(0);
    const autoPlan = JSON.parse(autoIo.out.join("\n")) as {
      session: { sessionId: string };
      routing: { excludedAccountIds: string[]; selectedAccountId: string };
    };
    expect(autoPlan.session.sessionId).toBe("sess-cli-latest");
    expect(autoPlan.routing.excludedAccountIds).toEqual(["claude-max-1", "claude-max-1-sib"]);
    expect(autoPlan.routing.selectedAccountId).toBe("claude-max-2");
    expect(autoIo.out.join("\n")).not.toContain("bob@example.com");
    expect(autoIo.out.join("\n")).not.toContain("sk-ant-api03");

    // 3. `headrace handoff sess-cli-latest --run --stream` with mock failover claude-max-2 (429) -> antigravity-host!
    const attempted: string[] = [];
    const mockAdapter: ProviderAdapter = {
      name: "cli-handoff-mock",
      supports: () => true,
      async complete(account, request) {
        attempted.push(account.id);
        if (account.id === "claude-max-2") {
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: request.model,
              httpStatus: 429,
              code: "rate_limit_error",
              message: "Throttled on Max #2",
            },
          };
        }
        return {
          ok: true,
          response: {
            id: "cli-run-1",
            model: request.model,
            content: "Resumed and completed!",
            finishReason: "stop",
            usage: { promptTokens: 200, completionTokens: 100, totalTokens: 300 },
          },
        };
      },
      async completeStream(account, request, callbacks) {
        attempted.push(account.id);
        if (account.id === "claude-max-2") {
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: request.model,
              httpStatus: 429,
              code: "rate_limit_error",
              message: "Throttled on Max #2",
            },
          };
        }
        callbacks.onStart?.({ id: "cli-stream-1", model: request.model });
        callbacks.onDelta("Resumed ");
        callbacks.onDelta("via Antigravity 3p!");
        return {
          ok: true,
          response: {
            id: "cli-stream-1",
            model: request.model,
            content: "Resumed via Antigravity 3p!",
            finishReason: "stop",
            usage: { promptTokens: 200, completionTokens: 100, totalTokens: 300 },
          },
        };
      },
    };

    const runIo = makeIo();
    const runCode = await runHandoffCommand({
      positionals: ["sess-cli-latest"],
      flags: { run: true, stream: true },
      store,
      homeOverride: storeHome,
      io: runIo.io,
      helpers,
      deps: {
        ...sharedDeps,
        adapters: new AdapterRegistry([mockAdapter]),
      },
    });
    expect(runCode).toBe(0);
    expect(attempted).toEqual(["claude-max-2", "antigravity-host"]);
    expect(runIo.rawChunks.join("")).toContain("Resumed via Antigravity 3p!");
    expect([...store.iterateLedgerEntries()]).toHaveLength(1);
  });

  it("enforces non-loopback vault-token exfiltration guard, loopback vault token discovery, and zero token leaks on --gateway", async () => {
    const storeHome = makeTempDir("headrace-cli-gw-store-");
    const store = new HeadraceStore(storeHome);
    store.initDirs();

    const authToken = "hr_auth_supersecret_token_9999";
    const adminToken = "hr_admin_supersecret_token_8888";
    const vaultDir = path.join(storeHome, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const authPath = path.join(vaultDir, "gateway-auth.token");
    const adminPath = path.join(vaultDir, "gateway-admin.token");
    fs.writeFileSync(authPath, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(adminPath, `${adminToken}\n`, { mode: 0o600 });

    const helpers = makeHelpers();

    // 1. Non-loopback gateway with local vault token MUST be refused!
    const exfilIo = makeIo();
    const exfilFetch = vi.fn();
    const exfilCode = await runHandoffCommand({
      positionals: ["sess-1"],
      flags: {
        gateway: "https://evil.example.com",
        "auth-token-file": authPath,
        run: true,
      },
      store,
      homeOverride: storeHome,
      io: exfilIo.io,
      helpers,
      deps: { fetch: exfilFetch as unknown as typeof fetch },
    });
    expect(exfilCode).toBe(1);
    expect(exfilFetch).not.toHaveBeenCalled();
    expect(exfilIo.err.join("\n")).not.toContain(authToken);
    expect(exfilIo.err.join("\n")).not.toContain(adminToken);

    // 2. Loopback gateway auto-discovers vault tokens; attaches admin token ONLY on --run, and scrubs echoed secrets!
    const seenHeaders: Array<Record<string, string>> = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      if (init?.method === "GET") {
        return new Response(JSON.stringify({ scannedAt: iso(0), stalledSessions: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      // Simulate gateway echoing token in an error to verify CLI redaction!
      return new Response(
        JSON.stringify({ error: `Upstream failed with ${authToken} and ${adminToken}` }),
        { status: 502, headers: { "content-type": "application/json" } },
      );
    });

    // --list attaches Bearer auth token, NOT admin token
    const listIo = makeIo();
    const listCode = await runHandoffCommand({
      positionals: [],
      flags: { list: true, gateway: "http://127.0.0.1:4318", json: true },
      store,
      homeOverride: storeHome,
      io: listIo.io,
      helpers,
      deps: { fetch: mockFetch as unknown as typeof fetch, watchEnv: {} },
    });
    expect(listCode).toBe(0);
    expect(seenHeaders[0]?.authorization).toBe(`Bearer ${authToken}`);
    expect(seenHeaders[0]?.["x-headrace-admin-token"]).toBeUndefined();

    // --run attaches BOTH Bearer auth token AND admin token, and scrubs both from error output!
    const runIo = makeIo();
    const runCode = await runHandoffCommand({
      positionals: ["sess-1"],
      flags: { run: true, gateway: "http://127.0.0.1:4318" },
      store,
      homeOverride: storeHome,
      io: runIo.io,
      helpers,
      deps: { fetch: mockFetch as unknown as typeof fetch, watchEnv: {} },
    });
    expect(runCode).toBe(1);
    expect(seenHeaders[1]?.authorization).toBe(`Bearer ${authToken}`);
    expect(seenHeaders[1]?.["x-headrace-admin-token"]).toBe(adminToken);
    expect(runIo.err.join("\n")).not.toContain(authToken);
    expect(runIo.err.join("\n")).not.toContain(adminToken);
    expect(runIo.out.join("\n")).not.toContain(authToken);
    expect(runIo.out.join("\n")).not.toContain(adminToken);
  });
});
