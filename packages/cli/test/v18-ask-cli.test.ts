import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, type CompletionRequest, MockProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  HiveMemoryStore,
  type ProviderKind,
  QuotaTrajectoryTracker,
  type RoutingPreset,
  type RoutingProfile,
  type SwarmRunRecord,
  type TrustTier,
  assertSafeWorkspaceId,
  createDemoPool,
  ensureGatewayTokenFile,
  resolveWorkspaceId,
  saveUserRoutingProfile,
} from "@headrace/core";
import type { SwarmExecutionResult } from "@headrace/sandboxes";
import { afterEach, describe, expect, it } from "vitest";
import { type AskCommandOptions, runAskCommand } from "../src/askCommand.js";
import { readGatewayTokenFile } from "../src/daemon.js";
import { runCli } from "../src/index.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "../src/v09Commands.js";

const NOW = Date.parse("2026-12-29T20:00:00.000Z");
const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v18-ask-cli-"));
  tempDirs.push(dir);
  return dir;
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

const VALID_PROVIDERS = new Set<ProviderKind>([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);
const VALID_PRESETS = new Set<RoutingPreset>([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);
const VALID_TRUST_TIERS = new Set<TrustTier>(["public", "private", "regulated"]);

function makeHelpers(): CliCommandHelpers {
  return {
    validProviders: VALID_PROVIDERS,
    validPresets: VALID_PRESETS,
    validTrustTiers: VALID_TRUST_TIERS,
    parseStrictIntFlag(raw, flagName, min, max) {
      if (typeof raw !== "string" || !/^-?\d+$/.test(raw.trim())) {
        return {
          ok: false,
          error: `Flag '--${flagName}' must be an integer between ${min} and ${max}.`,
        };
      }
      const n = Number(raw.trim());
      if (!Number.isInteger(n) || n < min || n > max) {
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
    readGatewayTokenFile,
    async withSigintAbort(fn, callerSignal) {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (callerSignal?.aborted) controller.abort();
      else callerSignal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await fn(controller.signal);
      } finally {
        callerSignal?.removeEventListener("abort", onAbort);
      }
    },
    loadHydratedPoolContext(store, nowMs) {
      const pool = store.loadPool();
      const authBroker = new AuthBroker({ lockDir: store.locksDir });
      const trajectoryTracker = new QuotaTrajectoryTracker();
      authBroker.loadFromStore(store, pool, trajectoryTracker, nowMs);
      trajectoryTracker.recordPool(pool, nowMs);
      const customModels = store.loadCustomModels();
      return { pool, authBroker, trajectoryTracker, customModels };
    },
    resolveCliWorkspace(flags) {
      if (typeof flags.workspace === "string") {
        return assertSafeWorkspaceId(flags.workspace);
      }
      const dir = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
      return resolveWorkspaceId(dir);
    },
  };
}

async function execAsk(params: {
  positionals: string[];
  flags?: Record<string, string | boolean>;
  home: string;
  deps?: CliRuntimeDeps;
  resolveProfile?: AskCommandOptions["resolveProfile"];
  signal?: AbortSignal;
  onRawChunk?: (chunk: string) => void;
}): Promise<{ code: number; out: string; raw: string; err: string }> {
  const out: string[] = [];
  const raw: string[] = [];
  const err: string[] = [];
  const io: CliCommandIo = {
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    stdoutRaw: (c) => {
      raw.push(c);
      params.onRawChunk?.(c);
    },
    signal: params.signal,
  };
  const store = new HeadraceStore(params.home);
  const code = await runAskCommand({
    positionals: params.positionals,
    flags: params.flags ?? {},
    store,
    homeOverride: params.home,
    nowMs: NOW,
    io,
    helpers: makeHelpers(),
    deps: params.deps,
    resolveProfile: params.resolveProfile,
  });
  return { code, out: out.join("\n"), raw: raw.join(""), err: err.join("\n") };
}

async function startMockHttpServer(
  handler: http.RequestListener,
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  return { url: `http://127.0.0.1:${addr.port}`, server };
}

const PROFILES: Record<string, RoutingProfile> = {
  "surplus-drain": {
    schemaVersion: 1,
    id: "surplus-drain",
    source: "builtin",
    preset: "drain_first",
    taskClass: "backend_implementation",
  },
  "regulated-zdr": {
    schemaVersion: 1,
    id: "regulated-zdr",
    source: "builtin",
    preset: "quality_first",
    trustTier: "regulated",
    requireZeroDataRetention: true,
    excludedProviders: ["google"],
  },
};

describe("v1.8.0 Pillar 3 CLI: askCommand.ts", () => {
  it("runs offline single-model --dry-run with zero adapter execution, applies --profile monotonically, and rejects unknown profiles", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    const demo = createDemoPool(NOW);
    // Ensure at least one account satisfies regulated + ZDR
    const regulatedPool: AccountRecord[] = demo.map((a, idx) =>
      idx === 0
        ? {
            ...a,
            id: "zdr-primary",
            provider: "anthropic",
            zeroDataRetention: true,
            allowedTrustTiers: ["public", "private", "regulated"],
          }
        : a,
    );
    store.savePool(regulatedPool);

    let adapterInvoked = false;
    const spyAdapter = new MockProviderAdapter();
    const origComplete = spyAdapter.complete.bind(spyAdapter);
    spyAdapter.complete = async (acc, req, sig) => {
      adapterInvoked = true;
      return origComplete(acc, req, sig);
    };

    // Dry-run with regulated-zdr attempting --trust public downgrade -> stays regulated + ZDR, zero adapter calls!
    const dryRes = await execAsk({
      positionals: ["Audit regulated payment flow"],
      flags: {
        profile: "regulated-zdr",
        trust: "public",
        "dry-run": true,
        json: true,
      },
      home,
      deps: { adapters: new AdapterRegistry([spyAdapter]) },
      resolveProfile: (id) => PROFILES[id] ?? null,
    });
    expect(dryRes.code).toBe(0);
    expect(adapterInvoked).toBe(false);
    const dryJson = JSON.parse(dryRes.out) as {
      dryRun: boolean;
      profile: string;
      preset: string;
      trustTier: string;
      requireZeroDataRetention: boolean;
      selected: { accountId: string } | null;
    };
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.profile).toBe("regulated-zdr");
    expect(dryJson.preset).toBe("quality_first");
    expect(dryJson.trustTier).toBe("regulated");
    expect(dryJson.requireZeroDataRetention).toBe(true);
    expect(dryJson.selected?.accountId).toBe("zdr-primary");

    // Unknown profile exits 1 cleanly
    const unknownProf = await execAsk({
      positionals: ["Hello"],
      flags: { profile: "does-not-exist" },
      home,
      resolveProfile: (id) => PROFILES[id] ?? null,
    });
    expect(unknownProf.code).toBe(1);
    expect(unknownProf.err).toMatch(/Unknown routing profile/i);
  });

  it("forwards --system and --max-tokens in offline execution, preserves backward-compat JSON fields, and emits provenance footer", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(NOW));

    const seenRequests: CompletionRequest[] = [];
    const spyAdapter = new MockProviderAdapter();
    const origComplete = spyAdapter.complete.bind(spyAdapter);
    spyAdapter.complete = async (acc, req, sig) => {
      seenRequests.push(req);
      return origComplete(acc, req, sig);
    };

    const jsonRes = await execAsk({
      positionals: ["Implement retry backoff"],
      flags: {
        profile: "surplus-drain",
        system: "Return TypeScript only.",
        "max-tokens": "512",
        json: true,
      },
      home,
      deps: { adapters: new AdapterRegistry([spyAdapter]) },
      resolveProfile: (id) => PROFILES[id] ?? null,
    });
    expect(jsonRes.code).toBe(0);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.messages).toEqual([
      { role: "system", content: "Return TypeScript only." },
      { role: "user", content: "Implement retry backoff" },
    ]);
    expect(seenRequests[0]?.maxTokens).toBe(512);

    const parsed = JSON.parse(jsonRes.out) as Record<string, unknown>;
    for (const key of [
      "accountId",
      "accountLabel",
      "provider",
      "modelId",
      "profile",
      "preset",
      "taskClass",
      "attempts",
      "streamed",
      "score",
      "usage",
      "rescuedSpillover",
      "estimatedAvoidedPaygUsd",
      "hiveContextRecordIds",
      "content",
    ]) {
      expect(parsed, `expected backward-compat JSON field '${key}'`).toHaveProperty(key);
    }
    expect(parsed.profile).toBe("surplus-drain");
    expect(parsed.preset).toBe("drain_first");

    // Non-JSON single-model response emits provenance footer
    const textRes = await execAsk({
      positionals: ["Short answer please"],
      flags: { profile: "surplus-drain" },
      home,
      deps: { adapters: new AdapterRegistry([spyAdapter]) },
      resolveProfile: (id) => PROFILES[id] ?? null,
    });
    expect(textRes.code).toBe(0);
    expect(textRes.out).toMatch(
      /\[.+\/.+ · .+ · \d+ tok · profile=surplus-drain · preset=drain_first/,
    );

    // Invalid --max-tokens rejected with exit 1
    const badMax = await execAsk({
      positionals: ["Hi"],
      flags: { "max-tokens": "200000" },
      home,
    });
    expect(badMax.code).toBe(1);
    expect(badMax.err).toMatch(/max-tokens/i);
  });

  it("dispatches gateway single-model --dry-run, live completion, SSE stream, and rejects non-loopback token attachment", async () => {
    const home = makeTempHome();
    const tokenInfo = await ensureGatewayTokenFile(home);
    const seenCalls: Array<{
      method: string;
      url: string;
      headers: http.IncomingHttpHeaders;
      body: Record<string, unknown>;
    }> = [];

    const { url: gwUrl } = await startMockHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        seenCalls.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body,
        });

        if (req.url === "/api/route/explain") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              selected: {
                accountId: "gw-acc-1",
                provider: "anthropic",
                modelId: "claude-opus-4-6",
                breakdown: { totalScore: 0.94, spilloverUrgency: 0.72 },
              },
              rankedCandidates: [],
              disqualified: [],
              explanation: "Selected gw-acc-1 via profile regulated-zdr",
            }),
          );
          return;
        }

        if (req.url === "/v1/chat/completions" && body.stream === true) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "x-headrace-account": "gw-acc-stream",
            "x-headrace-provider": "openai",
            "x-headrace-model": "gpt-5.3-codex",
            "x-headrace-preset": "drain_first",
            "x-headrace-task-class": "backend_implementation",
            "x-headrace-score": "0.880",
          });
          res.write('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n');
          res.write(
            'data: {"choices":[{"delta":{"content":"streamed!"}}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n\n',
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (req.url === "/v1/chat/completions") {
          res.writeHead(200, {
            "content-type": "application/json",
            "x-headrace-account": "gw-acc-1",
            "x-headrace-provider": "anthropic",
            "x-headrace-model": "claude-opus-4-6",
            "x-headrace-preset": "quality_first",
            "x-headrace-task-class": "adversarial_code_review",
          });
          res.end(
            JSON.stringify({
              choices: [{ message: { content: "Gateway non-stream answer." } }],
              usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 },
            }),
          );
          return;
        }

        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      });
    });

    // 1. Gateway --dry-run hits /api/route/explain with body.profile
    const gwDry = await execAsk({
      positionals: ["Simulate route"],
      flags: {
        gateway: gwUrl,
        "auth-token-file": tokenInfo.tokenPath,
        profile: "regulated-zdr",
        "dry-run": true,
        json: true,
      },
      home,
    });
    expect(gwDry.code).toBe(0);
    expect(seenCalls[0]?.url).toBe("/api/route/explain");
    expect(seenCalls[0]?.body.profile).toBe("regulated-zdr");
    expect(seenCalls[0]?.headers.authorization).toBe(`Bearer ${tokenInfo.token}`);

    // 2. Gateway live non-stream sends X-Headrace-Profile, system, max_tokens & returns additive JSON fields
    const gwLive = await execAsk({
      positionals: ["Review PR diff"],
      flags: {
        gateway: gwUrl,
        "auth-token-file": tokenInfo.tokenPath,
        profile: "regulated-zdr",
        system: "Strict security review",
        "max-tokens": "1024",
        json: true,
      },
      home,
    });
    expect(gwLive.code).toBe(0);
    const liveCall = seenCalls[1];
    expect(liveCall?.url).toBe("/v1/chat/completions");
    expect(liveCall?.headers["x-headrace-profile"]).toBe("regulated-zdr");
    expect(liveCall?.body.max_tokens).toBe(1024);
    expect(liveCall?.body.messages).toEqual([
      { role: "system", content: "Strict security review" },
      { role: "user", content: "Review PR diff" },
    ]);
    const gwLiveJson = JSON.parse(gwLive.out) as {
      viaGateway: string;
      profile: string;
      provider: string;
      usage: { totalTokens: number };
      content: string;
    };
    expect(gwLiveJson.viaGateway).toBe(gwUrl);
    expect(gwLiveJson.profile).toBe("regulated-zdr");
    expect(gwLiveJson.provider).toBe("anthropic");
    expect(gwLiveJson.usage.totalTokens).toBe(80);
    expect(gwLiveJson.content).toBe("Gateway non-stream answer.");

    // 3. Gateway live --stream streams deltas to stdoutRaw and emits provenance footer with usage
    const gwStream = await execAsk({
      positionals: ["Stream it"],
      flags: {
        gateway: gwUrl,
        "auth-token-file": tokenInfo.tokenPath,
        stream: true,
      },
      home,
    });
    expect(gwStream.code).toBe(0);
    expect(gwStream.raw).toBe("Hello streamed!\n");
    expect(gwStream.out).toContain("[openai/gpt-5.3-codex · gw-acc-stream · 20 tok");

    // 4. Non-loopback gateway refuses --auth-token-file (fail-closed)
    const nonLoopback = await execAsk({
      positionals: ["Leak test"],
      flags: {
        gateway: "https://remote.example.test",
        "auth-token-file": tokenInfo.tokenPath,
      },
      home,
    });
    expect(nonLoopback.code).toBe(1);
    expect(nonLoopback.err).toMatch(/non-loopback|vault/i);
  });

  it("handles --consensus validation, --dry-run, and live gateway 202 SSE + GET /api/swarms/:id synthesis", async () => {
    const home = makeTempHome();
    const tokenInfo = await ensureGatewayTokenFile(home);
    const adminPath = path.join(home, "vault", "gateway-admin.token");
    const syntheticAdminToken = ["hrgw", "SyntheticAdminToken445566"].join("_");
    fs.writeFileSync(adminPath, `${syntheticAdminToken}\n`, { mode: 0o600 });

    // Rejects --consensus --stream
    const badStream = await execAsk({
      positionals: ["Compare A vs B"],
      flags: { consensus: true, stream: true },
      home,
    });
    expect(badStream.code).toBe(1);
    expect(badStream.err).toMatch(/--stream.*--consensus|--consensus.*--stream/i);

    // Rejects invalid --parallel bounds
    const badPar = await execAsk({
      positionals: ["Compare A vs B"],
      flags: { consensus: true, parallel: "5" },
      home,
    });
    expect(badPar.code).toBe(1);
    expect(badPar.err).toMatch(/parallel/i);

    const swarmCalls: Array<{
      method: string;
      url: string;
      adminHeader?: string;
      body?: Record<string, unknown>;
    }> = [];

    const completedRecord: SwarmRunRecord = {
      schemaVersion: 1,
      swarmId: "swm-v18-cons",
      goal: "Compare SQLite vs Postgres",
      topology: "fanout",
      status: "completed",
      preset: "balanced",
      createdAt: "2026-12-29T20:00:00.000Z",
      updatedAt: "2026-12-29T20:00:03.000Z",
      completedAt: "2026-12-29T20:00:03.000Z",
      spec: { goal: "Compare SQLite vs Postgres", topology: "fanout", workers: [] },
      results: [
        {
          workerId: "w-1",
          role: "researcher",
          title: "OpenAI",
          status: "completed",
          provider: "openai",
          modelId: "gpt-5.3-codex",
          accountId: "acc-oa",
          durationMs: 1100,
          attempts: 1,
          output: "SQLite excels for local single-writer embedded workloads.",
          usage: { totalTokens: 120 },
        },
        {
          workerId: "w-2",
          role: "researcher",
          title: "Anthropic",
          status: "completed",
          provider: "anthropic",
          modelId: "claude-opus-4-6",
          accountId: "acc-an",
          durationMs: 1300,
          attempts: 1,
          output: "Postgres excels for concurrent multi-node network workloads.",
          usage: { totalTokens: 150 },
        },
      ],
      synthesis: {
        workerId: "synth",
        role: "synthesizer",
        title: "Judge",
        status: "completed",
        provider: "google",
        modelId: "gemini-3-pro",
        accountId: "acc-gg",
        durationMs: 600,
        attempts: 1,
        output: "Use SQLite for embedded local state and Postgres for multi-writer services.",
        usage: { totalTokens: 90 },
      },
      events: [],
    };

    const { url: gwUrl } = await startMockHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
        swarmCalls.push({
          method: req.method ?? "",
          url: req.url ?? "",
          adminHeader:
            typeof req.headers["x-headrace-admin-token"] === "string"
              ? req.headers["x-headrace-admin-token"]
              : undefined,
          body,
        });

        if (req.method === "POST" && req.url === "/api/swarms" && body?.dryRun === true) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              dryRun: true,
              dryRunPlan: {
                topology: "fanout",
                preset: body.preset,
                modelFamilies: ["openai", "anthropic", "google"],
                workers: [
                  {
                    workerId: "w-1",
                    accountId: "acc-oa",
                    modelId: "gpt-5.3-codex",
                    family: "openai",
                  },
                  {
                    workerId: "w-2",
                    accountId: "acc-an",
                    modelId: "claude-opus-4-6",
                    family: "anthropic",
                  },
                ],
                synthesizer: { workerId: "synth", accountId: "acc-gg", modelId: "gemini-3-pro" },
              },
            }),
          );
          return;
        }

        if (req.method === "POST" && req.url === "/api/swarms") {
          res.writeHead(202, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              swarmId: "swm-v18-cons",
              status: "running",
              eventsUrl: "/api/swarms/swm-v18-cons/events",
            }),
          );
          return;
        }

        if (req.method === "GET" && req.url === "/api/swarms/swm-v18-cons/events") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({ timestamp: "2026-12-29T20:00:01Z", swarmId: "swm-v18-cons", kind: "worker_completed", workerId: "w-1", message: "done" })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ timestamp: "2026-12-29T20:00:03Z", swarmId: "swm-v18-cons", kind: "swarm_completed", message: "completed" })}\n\n`,
          );
          res.end();
          return;
        }

        if (req.method === "GET" && req.url === "/api/swarms/swm-v18-cons") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(completedRecord));
          return;
        }

        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      });
    });

    // 1. Gateway --consensus --dry-run (HTTP 200)
    const dryCons = await execAsk({
      positionals: ["Compare SQLite vs Postgres"],
      flags: {
        consensus: true,
        "dry-run": true,
        parallel: "2",
        gateway: gwUrl,
        "auth-token-file": tokenInfo.tokenPath,
      },
      home,
    });
    expect(dryCons.code).toBe(0);
    expect(dryCons.out).toContain("CONSENSUS DRY-RUN PLAN");
    expect(swarmCalls[0]?.body?.fanoutCount).toBe(2);
    expect(swarmCalls[0]?.body?.crossFamily).toBe(true);
    expect(swarmCalls[0]?.body?.runSynthesizer).toBe(true);

    // 2. Gateway --consensus live (HTTP 202 -> SSE -> GET /api/swarms/:id)
    const liveCons = await execAsk({
      positionals: ["Compare SQLite vs Postgres"],
      flags: {
        consensus: true,
        parallel: "3",
        gateway: gwUrl,
        "auth-token-file": tokenInfo.tokenPath,
        "admin-token-file": adminPath,
      },
      home,
    });
    expect(liveCons.code).toBe(0);
    expect(liveCons.out).toContain(
      "Use SQLite for embedded local state and Postgres for multi-writer services.",
    );
    expect(liveCons.out).toContain("2/2 models · 360 tok");
    expect(liveCons.out).toContain("synthesizer=gemini-3-pro");

    // Verify admin token was attached on live POST /api/swarms
    const postLive = swarmCalls.find(
      (c) => c.method === "POST" && c.url === "/api/swarms" && c.body?.dryRun === false,
    );
    expect(postLive?.adminHeader).toBe(syntheticAdminToken);

    // 3. Offline --consensus via injected executeSwarm with --cross-family=false
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(NOW));

    let observedOpts: Record<string, unknown> | undefined;
    const offlineCons = await execAsk({
      positionals: ["Compare caching tiers"],
      flags: {
        consensus: true,
        parallel: "2",
        "cross-family": false,
        json: true,
      },
      home,
      deps: {
        executeSwarm: async (_spec, options) => {
          observedOpts = {
            fanoutCount: options.fanoutCount,
            maxParallel: options.maxParallel,
            crossFamily: options.crossFamily,
            runSynthesizer: options.runSynthesizer,
          };
          return {
            dryRun: false,
            record: completedRecord,
            updatedObservations: [],
          } satisfies SwarmExecutionResult;
        },
      },
    });
    expect(offlineCons.code).toBe(0);
    expect(observedOpts).toEqual({
      fanoutCount: 2,
      maxParallel: 2,
      crossFamily: false,
      runSynthesizer: true,
    });
    const offlineJson = JSON.parse(offlineCons.out) as {
      consensus: boolean;
      swarmId: string;
      summary: { totalTokens: number; consensusText: string };
    };
    expect(offlineJson.consensus).toBe(true);
    expect(offlineJson.swarmId).toBe("swm-v18-cons");
    expect(offlineJson.summary.totalTokens).toBe(360);
  });

  it("handles null JSON gateway responses safely without TypeError", async () => {
    const home = makeTempHome();
    const { url: gwUrl } = await startMockHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("null");
    });

    const res = await execAsk({
      positionals: ["Null response check"],
      flags: { gateway: gwUrl },
      home,
    });
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/invalid completion JSON/i);
  });

  it("cancels in-flight gateway --consensus swarm on caller abort and honors --account offline", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    const demo = createDemoPool(NOW);
    store.savePool(demo);
    const chosenAcc = demo[1];
    if (!chosenAcc) throw new Error("expected demo account");

    // 1. Offline --account selects requested account when eligible
    const accRes = await execAsk({
      positionals: ["Honor account flag"],
      flags: {
        account: chosenAcc.id,
        model: chosenAcc.models[0] ?? "gpt-5.3-codex",
        "dry-run": true,
        json: true,
      },
      home,
    });
    expect(accRes.code).toBe(0);
    const accJson = JSON.parse(accRes.out) as { selected: { accountId: string } | null };
    expect(accJson.selected?.accountId).toBe(chosenAcc.id);

    // 2. Gateway --consensus abort triggers POST /api/swarms/:id/cancel
    let cancelCalled = false;
    const abortCtrl = new AbortController();
    const { url: gwUrl } = await startMockHttpServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/swarms") {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            swarmId: "swm-abort-1",
            status: "running",
            eventsUrl: "/api/swarms/swm-abort-1/events",
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/api/swarms/swm-abort-1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ timestamp: "2026-12-29T20:00:01Z", swarmId: "swm-abort-1", kind: "swarm_started", message: "started" })}\n\n`,
        );
        setTimeout(() => abortCtrl.abort(), 30);
        req.on("close", () => res.end());
        return;
      }
      if (req.method === "POST" && req.url === "/api/swarms/swm-abort-1/cancel") {
        cancelCalled = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ swarmId: "swm-abort-1", cancelled: true }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    const cancelRes = await execAsk({
      positionals: ["Abortable consensus"],
      flags: { consensus: true, gateway: gwUrl },
      home,
      signal: abortCtrl.signal,
    });
    expect(cancelRes.code).toBe(1);
    expect(cancelRes.err).toMatch(/cancelled|aborted/i);
    expect(cancelCalled).toBe(true);
  });

  it("runCli rejects invalid --profile IDs cleanly (no unhandled throw) and catches throwing resolveProfile", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(NOW));

    const synHrgw = ["hrgw", "secret123456"].join("_");
    const runViaCli = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, {
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };

    for (const badProfile of ["UpperCase", "a", "my.profile", synHrgw]) {
      const res = await runViaCli([
        "ask",
        "hello",
        "--profile",
        badProfile,
        "--dry-run",
        "--home",
        home,
      ]);
      expect(res.code, `expected exit 1 for --profile ${badProfile}`).toBe(1);
      expect(res.err).toMatch(/invalid profile id/i);
      expect(res.err).not.toContain(synHrgw);
    }

    // Throwing resolveProfile is caught and scrubbed cleanly
    const synSk = ["sk", "ant", "SyntheticThrowSecret99"].join("-");
    const throwRes = await execAsk({
      positionals: ["hello"],
      flags: { profile: "surplus-drain", "dry-run": true },
      home,
      resolveProfile: () => {
        throw new Error(`profile store exploded with ${synSk} at /Users/zaphodtest/profiles.json`);
      },
    });
    expect(throwRes.code).toBe(1);
    expect(throwRes.err).toContain("profile store exploded");
    expect(throwRes.err).not.toContain(synSk);
    expect(throwRes.err).not.toContain("/Users/zaphodtest");
  });

  it("renders real gateway --consensus --dry-run body.plan (not dryRunPlan) via runCli", async () => {
    const home = makeTempHome();
    const { url: gwUrl } = await startMockHttpServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/swarms") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            swarmId: "swm-real-plan",
            dryRun: true,
            status: "completed",
            topology: "fanout",
            preset: "drain_first",
            plan: {
              topology: "fanout",
              preset: "drain_first",
              modelFamilies: ["openai", "anthropic", "google"],
              workers: [
                {
                  workerId: "worker-1",
                  accountId: "acc-oa",
                  modelId: "gpt-5.3-codex",
                  family: "openai",
                },
                {
                  workerId: "worker-2",
                  accountId: "acc-an",
                  modelId: "claude-opus-4-6",
                  family: "anthropic",
                },
              ],
              synthesizer: {
                workerId: "synthesizer",
                accountId: "acc-gg",
                modelId: "gemini-3-pro",
              },
            },
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["ask", "Compare DBs", "--consensus", "--dry-run", "--gateway", gwUrl, "--home", home],
      { stdout: (l) => out.push(l), stderr: (l) => err.push(l) },
    );
    expect(code).toBe(0);
    const rendered = out.join("\n");
    expect(rendered).toContain("CONSENSUS DRY-RUN PLAN");
    expect(rendered).toContain("families=[openai, anthropic, google]");
    expect(rendered).toContain("worker-1: acc-oa/gpt-5.3-codex [openai]");
    expect(rendered).toContain("worker-2: acc-an/claude-opus-4-6 [anthropic]");
    expect(rendered).toContain("synthesizer: acc-gg/gemini-3-pro");
  });

  it("waits for finalized swarm_snapshot after swarm_completed (and retries unfinalized GET /api/swarms/:id) in live gateway --consensus", async () => {
    const home = makeTempHome();
    const finalizedRecord: SwarmRunRecord = {
      schemaVersion: 1,
      swarmId: "swm-race-1",
      goal: "Verify SSE snapshot race",
      topology: "fanout",
      status: "completed",
      preset: "balanced",
      createdAt: "2026-12-29T20:00:00.000Z",
      updatedAt: "2026-12-29T20:00:02.000Z",
      completedAt: "2026-12-29T20:00:02.000Z",
      spec: { goal: "Verify SSE snapshot race", topology: "fanout", workers: [] },
      results: [
        {
          workerId: "w-1",
          role: "researcher",
          title: "OpenAI",
          status: "completed",
          provider: "openai",
          modelId: "gpt-5.3-codex",
          accountId: "acc-oa",
          durationMs: 800,
          attempts: 1,
          output: "Worker 1 detailed analysis.",
          usage: { totalTokens: 150 },
        },
        {
          workerId: "w-2",
          role: "researcher",
          title: "Anthropic",
          status: "completed",
          provider: "anthropic",
          modelId: "claude-opus-4-6",
          accountId: "acc-an",
          durationMs: 900,
          attempts: 1,
          output: "Worker 2 detailed analysis.",
          usage: { totalTokens: 170 },
        },
      ],
      synthesis: {
        workerId: "synthesizer",
        role: "synthesizer",
        title: "Judge",
        status: "completed",
        provider: "google",
        modelId: "gemini-3-pro",
        accountId: "acc-gg",
        durationMs: 400,
        attempts: 1,
        output: "Final synthesized consensus captured from swarm_snapshot.",
        usage: { totalTokens: 90 },
      },
      events: [],
    };

    // 1. SSE sends swarm_completed FIRST, then sends swarm_snapshot 60ms later; GET would still be empty!
    let getPollsSnapshot = 0;
    const { url: snapshotGwUrl } = await startMockHttpServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/swarms") {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            swarmId: "swm-race-1",
            status: "running",
            eventsUrl: "/api/swarms/swm-race-1/events",
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/api/swarms/swm-race-1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `event: swarm_completed\ndata: ${JSON.stringify({ timestamp: "2026-12-29T20:00:02Z", swarmId: "swm-race-1", kind: "swarm_completed", message: "done" })}\n\n`,
        );
        setTimeout(() => {
          res.write(`event: swarm_snapshot\ndata: ${JSON.stringify(finalizedRecord)}\n\n`);
          res.end();
        }, 60);
        return;
      }
      if (req.method === "GET" && req.url === "/api/swarms/swm-race-1") {
        getPollsSnapshot += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ...finalizedRecord,
            results: [],
            synthesis: undefined,
            summary: undefined,
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    const snapOut: string[] = [];
    const snapErr: string[] = [];
    const snapCode = await runCli(
      [
        "ask",
        "Verify SSE snapshot race",
        "--consensus",
        "--gateway",
        snapshotGwUrl,
        "--home",
        home,
      ],
      { stdout: (l) => snapOut.push(l), stderr: (l) => snapErr.push(l) },
    );
    expect(snapCode).toBe(0);
    expect(snapOut.join("\n")).toContain(
      "Final synthesized consensus captured from swarm_snapshot.",
    );
    expect(snapOut.join("\n")).toContain("2/2 models · 410 tok");
    expect(snapOut.join("\n")).toContain("synthesizer=gemini-3-pro");
    expect(getPollsSnapshot).toBe(0);

    // 2. When SSE ends without swarm_snapshot and GET initially returns running/unfinalized, retries until finalized
    let getAttempts = 0;
    const { url: retryGwUrl } = await startMockHttpServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/swarms") {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            swarmId: "swm-race-2",
            status: "running",
            eventsUrl: "/api/swarms/swm-race-2/events",
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/api/swarms/swm-race-2/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `event: swarm_completed\ndata: ${JSON.stringify({ timestamp: "2026-12-29T20:00:02Z", swarmId: "swm-race-2", kind: "swarm_completed", message: "done" })}\n\n`,
        );
        res.end();
        return;
      }
      if (req.method === "GET" && req.url === "/api/swarms/swm-race-2") {
        getAttempts += 1;
        res.writeHead(200, { "content-type": "application/json" });
        if (getAttempts === 1) {
          res.end(
            JSON.stringify({
              ...finalizedRecord,
              swarmId: "swm-race-2",
              status: "running",
              results: [],
              synthesis: undefined,
            }),
          );
          return;
        }
        if (getAttempts === 2) {
          res.end(
            JSON.stringify({
              ...finalizedRecord,
              swarmId: "swm-race-2",
              status: "completed",
              results: [],
              synthesis: undefined,
            }),
          );
          return;
        }
        res.end(JSON.stringify({ ...finalizedRecord, swarmId: "swm-race-2" }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    const retryOut: string[] = [];
    const retryCode = await runCli(
      ["ask", "Verify GET retry", "--consensus", "--gateway", retryGwUrl, "--home", home],
      { stdout: (l) => retryOut.push(l), stderr: () => {} },
    );
    expect(retryCode).toBe(0);
    expect(getAttempts).toBe(3);
    expect(retryOut.join("\n")).toContain(
      "Final synthesized consensus captured from swarm_snapshot.",
    );
  });

  it("skips local profile shadowing in gateway mode, fails closed on gateway --consensus provider/family filters, and caps --with-hive trustTier from gateway profile", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(NOW));

    // Seed LOCAL user profiles with the same IDs as gateway profiles (local says public/no filters,
    // gateway says excludedProviders: ["google"] or regulated ZDR) to prove zero local shadowing.
    await saveUserRoutingProfile(
      store,
      {
        id: "shared-gw-prof",
        preset: "balanced",
        trustTier: "public",
      },
      NOW,
      home,
    );
    await saveUserRoutingProfile(
      store,
      {
        id: "shared-gw-clean",
        preset: "balanced",
        trustTier: "public",
      },
      NOW,
      home,
    );

    // Seed local Hive workspace with both public and private records
    const hive = new HiveMemoryStore(store);
    await hive.post({
      workspaceId: "ws-trust-cap",
      kind: "fact",
      title: "Public architecture invariant",
      summary: "PUBLIC_HIVE_NOTE: use idempotent retries.",
      trustTier: "public",
      verificationStatus: "verified",
      provenance: { origin: "human", agentId: "test" },
    });
    await hive.post({
      workspaceId: "ws-trust-cap",
      kind: "fact",
      title: "Private architecture invariant",
      summary: "PRIVATE_HIVE_SECRET: internal billing shard key.",
      trustTier: "private",
      verificationStatus: "verified",
      provenance: { origin: "human", agentId: "test" },
    });

    let swarmPostCalls = 0;
    let lastSwarmPostBody: Record<string, unknown> | undefined;
    const callOrder: string[] = [];
    let capturedChatPrompt = "";

    const { url: gwUrl } = await startMockHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        callOrder.push(`${req.method} ${req.url}`);

        if (req.method === "GET" && req.url === "/api/profiles/shared-gw-prof") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              profile: {
                schemaVersion: 1,
                id: "shared-gw-prof",
                source: "user",
                preset: "quality_first",
                trustTier: "regulated",
                requireZeroDataRetention: true,
                excludedProviders: ["google"],
              },
            }),
          );
          return;
        }
        if (req.method === "GET" && req.url === "/api/profiles/fam-filtered") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              profile: {
                schemaVersion: 1,
                id: "fam-filtered",
                source: "user",
                preset: "balanced",
                excludedFamilies: ["openai"],
              },
            }),
          );
          return;
        }
        if (req.method === "GET" && req.url === "/api/profiles/public-only") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              profile: {
                schemaVersion: 1,
                id: "public-only",
                source: "user",
                preset: "balanced",
                trustTier: "public",
                requireZeroDataRetention: false,
              },
            }),
          );
          return;
        }
        if (req.method === "GET" && req.url === "/api/profiles/shared-gw-clean") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              profile: {
                schemaVersion: 1,
                id: "shared-gw-clean",
                source: "user",
                preset: "quality_first",
                trustTier: "regulated",
                requireZeroDataRetention: true,
              },
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/api/swarms") {
          swarmPostCalls += 1;
          lastSwarmPostBody = body;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              dryRun: true,
              plan: { topology: "fanout", preset: "balanced", workers: [], modelFamilies: [] },
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          const msgs = Array.isArray(body.messages)
            ? (body.messages as Array<{ content?: string }>)
            : [];
          capturedChatPrompt = msgs.map((m) => String(m.content ?? "")).join("\n");
          res.writeHead(200, {
            "content-type": "application/json",
            "x-headrace-account": "gw-pub-acc",
            "x-headrace-model": "gpt-5.3-codex",
            "x-headrace-profile": "public-only",
          });
          res.end(
            JSON.stringify({
              choices: [{ message: { content: "Gateway answer." } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              headrace: { provider: "openai", profileId: "public-only" },
            }),
          );
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      });
    });

    // 1. Gateway --consensus --profile skips local resolveProfile AND fails closed on excludedProviders
    let localResolverCalled = false;
    const filteredRes = await execAsk({
      positionals: ["Run consensus"],
      flags: { consensus: true, gateway: gwUrl, profile: "shared-gw-prof" },
      home,
      resolveProfile: () => {
        localResolverCalled = true;
        return PROFILES["surplus-drain"] ?? null;
      },
    });
    expect(localResolverCalled).toBe(false);
    expect(filteredRes.code).toBe(1);
    expect(filteredRes.err).toContain(
      "POST /api/swarms does not enforce in gateway --consensus mode",
    );
    expect(filteredRes.err).toContain("omit --gateway");
    expect(swarmPostCalls).toBe(0);

    // 2. Also fails closed via runCli when gateway profile defines excludedFamilies
    const famErr: string[] = [];
    const famCode = await runCli(
      [
        "ask",
        "Run consensus",
        "--consensus",
        "--gateway",
        gwUrl,
        "--profile",
        "fam-filtered",
        "--home",
        home,
      ],
      { stdout: () => {}, stderr: (l) => famErr.push(l) },
    );
    expect(famCode).toBe(1);
    expect(famErr.join("\n")).toContain(
      "POST /api/swarms does not enforce in gateway --consensus mode",
    );
    expect(swarmPostCalls).toBe(0);

    // 2b. Clean gateway profile overrides conflicting local store profile (zero local shadowing!)
    const cleanOut: string[] = [];
    const cleanCode = await runCli(
      [
        "ask",
        "Run clean consensus",
        "--consensus",
        "--dry-run",
        "--gateway",
        gwUrl,
        "--profile",
        "shared-gw-clean",
        "--home",
        home,
      ],
      { stdout: (l) => cleanOut.push(l), stderr: () => {} },
    );
    expect(cleanCode).toBe(0);
    expect(swarmPostCalls).toBe(1);
    expect(lastSwarmPostBody?.trustTier).toBe("regulated");
    expect(lastSwarmPostBody?.requireZeroDataRetention).toBe(true);
    expect(lastSwarmPostBody?.preset).toBe("quality_first");

    // 3. Gateway single-model --profile public-only --with-hive fetches gateway profile BEFORE querying Hive
    //    and excludes private Hive records from the gateway prompt!
    callOrder.length = 0;
    const hiveOut: string[] = [];
    const hiveCode = await runCli(
      [
        "ask",
        "architecture invariant",
        "--gateway",
        gwUrl,
        "--profile",
        "public-only",
        "--with-hive",
        "--workspace",
        "ws-trust-cap",
        "--home",
        home,
      ],
      { stdout: (l) => hiveOut.push(l), stderr: () => {} },
    );
    expect(hiveCode).toBe(0);
    expect(callOrder).toEqual(["GET /api/profiles/public-only", "POST /v1/chat/completions"]);
    expect(capturedChatPrompt).toContain("PUBLIC_HIVE_NOTE");
    expect(capturedChatPrompt).not.toContain("PRIVATE_HIVE_SECRET");
    // Provenance footer falls back to json.headrace.provider and x-headrace-profile
    expect(hiveOut.join("\n")).toContain(
      "[openai/gpt-5.3-codex · gw-pub-acc · 15 tok · profile=public-only",
    );
  });

  it("fails fast on --account in --gateway and --consensus modes, and refuses non-loopback token files BEFORE reading disk", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(NOW));

    // 1. --account + --gateway fails fast
    const accGwErr: string[] = [];
    const accGwCode = await runCli(
      [
        "ask",
        "hello",
        "--account",
        "codex-pro-2",
        "--gateway",
        "http://127.0.0.1:7842",
        "--home",
        home,
      ],
      { stdout: () => {}, stderr: (l) => accGwErr.push(l) },
    );
    expect(accGwCode).toBe(1);
    expect(accGwErr.join("\n")).toBe(
      "--account is only supported in offline single-model 'headrace ask' mode (not with --gateway or --consensus).",
    );

    // 2. --account + --consensus fails fast
    const accConsErr: string[] = [];
    const accConsCode = await runCli(
      ["ask", "hello", "--account", "codex-pro-2", "--consensus", "--home", home],
      { stdout: () => {}, stderr: (l) => accConsErr.push(l) },
    );
    expect(accConsCode).toBe(1);
    expect(accConsErr.join("\n")).toBe(
      "--account is only supported in offline single-model 'headrace ask' mode (not with --gateway or --consensus).",
    );

    // 3. Pre-read non-loopback refusal: non-vault token file is NEVER opened/read from disk!
    const nonVaultDir = makeTempHome();
    const nonVaultToken = path.join(nonVaultDir, "outside-vault.token");
    fs.writeFileSync(nonVaultToken, "custom-non-vault-secret-token\n", { mode: 0o600 });

    let readTokenFileCalls = 0;
    const baseHelpers = makeHelpers();
    const spyHelpers: CliCommandHelpers = {
      ...baseHelpers,
      readGatewayTokenFile: (fp) => {
        readTokenFileCalls += 1;
        return baseHelpers.readGatewayTokenFile(fp);
      },
    };
    const authErr: string[] = [];
    const authCode = await runAskCommand({
      positionals: ["Leak test"],
      flags: { gateway: "https://remote.example.test", "auth-token-file": nonVaultToken },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: { stdout: () => {}, stderr: (l) => authErr.push(l) },
      helpers: spyHelpers,
    });
    expect(authCode).toBe(1);
    expect(authErr.join("\n")).toMatch(/non-loopback/i);
    expect(readTokenFileCalls).toBe(0);

    const adminErr: string[] = [];
    const adminCode = await runAskCommand({
      positionals: ["Leak test"],
      flags: { gateway: "https://remote.example.test", "admin-token-file": nonVaultToken },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: { stdout: () => {}, stderr: (l) => adminErr.push(l) },
      helpers: spyHelpers,
    });
    expect(adminCode).toBe(1);
    expect(adminErr.join("\n")).toMatch(/non-loopback/i);
    expect(readTokenFileCalls).toBe(0);
  });

  it("scrubs ANSI/C1, secrets, and paths across --json (--dry-run, single-model, --consensus), HTTP error truncation, and offline streaming", async () => {
    const home = makeTempHome();
    const fakeHome = "/Users/zaphodleak";
    const synSk = ["sk", "ant", "SyntheticLeak99887766"].join("-");
    const synHrgw = ["hrgw", "SyntheticLeak112233"].join("_");
    const synGlpat = ["glpat", "SyntheticLeak445566"].join("-");
    const dirtyEnv = { HOME: fakeHome };

    const { url: gwUrl } = await startMockHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

        if (req.url === "/api/route/explain") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              selected: {
                accountId: `acc-${synHrgw}`,
                accountLabel: `\x1b[31mLabel ${fakeHome}/creds\x1b[0m`,
                provider: "openai",
                modelId: "\u009b32mgpt-5.3-codex\u009b0m",
                breakdown: { totalScore: 0.9 },
                reasons: [`Reason leaking ${synSk}`],
              },
              rankedCandidates: [
                {
                  accountId: `acc-${synHrgw}`,
                  accountLabel: `Alt ${synGlpat}`,
                  provider: "openai",
                  modelId: "gpt-5.3-codex",
                  breakdown: { totalScore: 0.9 },
                  reasons: [`Ranked ${fakeHome}/dir`],
                },
              ],
              disqualified: [
                {
                  accountId: "acc-disq",
                  accountLabel: `Bad ${synSk}`,
                  reasonCode: "health_unavailable",
                  detail: `Failed at ${fakeHome}/key.pem`,
                },
              ],
              explanation: `\x1b]0;evil\x07Picked for ${synSk} in ${fakeHome}`,
              leakedExtraField: `SHOULD_BE_DROPPED ${synGlpat}`,
            }),
          );
          return;
        }

        if (req.url === "/v1/chat/completions") {
          const msgs = Array.isArray(body.messages)
            ? (body.messages as Array<{ content?: string }>)
            : [];
          if (msgs.some((m) => String(m.content ?? "").includes("TRIGGER_LONG_ERR"))) {
            res.writeHead(502, { "content-type": "text/plain" });
            res.end(`${"x".repeat(487)} ${synSk} trailing`);
            return;
          }
          res.writeHead(200, {
            "content-type": "application/json",
            "x-headrace-account": `acc-${synHrgw}`,
            "x-headrace-model": `gpt-5.3-codex ${fakeHome}/model.bin`,
            "x-headrace-score": `0.900 ${synGlpat}`,
          });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: `\x1b[32mAnswer\x1b[0m \u009b31mC1\u009b0m ${synSk} ${fakeHome}/secret.txt`,
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
              headrace: { provider: "openai", profileId: "surplus-drain" },
            }),
          );
          return;
        }

        if (req.method === "POST" && req.url === "/api/swarms" && body.dryRun === true) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              swarmId: "swm-dry-scrub",
              dryRun: true,
              status: "completed",
              plan: {
                topology: "fanout",
                preset: "balanced",
                modelFamilies: ["\x1b[31mopenai\x1b[0m"],
                workers: [
                  {
                    workerId: "w-1",
                    accountId: `acc-${synHrgw}`,
                    modelId: "gpt-5.3-codex",
                    explanation: `Secret ${synSk} at ${fakeHome}`,
                  },
                ],
                synthesizer: {
                  workerId: "synth",
                  accountId: `acc-${synGlpat}`,
                  modelId: "gemini-3-pro",
                },
              },
              untrustedExtra: `DROP_ME ${synSk}`,
            }),
          );
          return;
        }

        if (req.method === "POST" && req.url === "/api/swarms") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              record: {
                schemaVersion: 1,
                swarmId: "swm-dirty-1",
                goal: `Goal ${synSk} at ${fakeHome}`,
                topology: "fanout",
                status: "completed",
                workspacePath: `${fakeHome}/repo`,
                preset: "balanced",
                createdAt: "2026-12-29T20:00:00.000Z",
                updatedAt: "2026-12-29T20:00:01.000Z",
                completedAt: "2026-12-29T20:00:01.000Z",
                summary: `Summary \x1b[31m${synGlpat}\x1b[0m`,
                spec: {
                  goal: `Goal ${synSk}`,
                  topology: "fanout",
                  workspacePath: `${fakeHome}/repo`,
                  workers: [],
                },
                results: [
                  {
                    workerId: "w-1",
                    role: "researcher",
                    title: "W1",
                    status: "completed",
                    provider: "openai",
                    accountId: `acc-${synHrgw}`,
                    modelId: "\x1b[32mgpt-5.3-codex\x1b[0m",
                    worktreePath: `${fakeHome}/wt-1`,
                    attempts: 1,
                    output: `Worker output ${synSk} ${fakeHome}/a.ts`,
                    error: `Worker err ${synGlpat}`,
                    usage: { totalTokens: 50 },
                  },
                ],
                synthesis: {
                  workerId: "synth",
                  role: "synthesizer",
                  title: "Judge",
                  status: "completed",
                  provider: "google",
                  accountId: "acc-gg",
                  modelId: "gemini-3-pro",
                  attempts: 1,
                  output: `\u009b32mSynth\u009b0m ${synSk} ${fakeHome}/b.ts`,
                  usage: { totalTokens: 25 },
                },
                events: [],
              },
            }),
          );
          return;
        }

        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      });
    });

    const assertZeroLeaks = (text: string, label: string) => {
      expect(text, `${label}: raw ESC`).not.toContain("\x1b");
      expect(text, `${label}: raw C1`).not.toMatch(/[\u0080-\u009f]/);
      expect(text, `${label}: sk secret`).not.toContain(synSk);
      expect(text, `${label}: hrgw secret`).not.toContain(synHrgw);
      expect(text, `${label}: glpat secret`).not.toContain(synGlpat);
      expect(text, `${label}: fake home path`).not.toContain(fakeHome);
    };

    // 1. Gateway single-model --dry-run --json
    const gwDryRes = await execAsk({
      positionals: ["Dry run scrub"],
      flags: { gateway: gwUrl, "dry-run": true, json: true },
      home,
      deps: { watchEnv: dirtyEnv },
    });
    expect(gwDryRes.code).toBe(0);
    assertZeroLeaks(gwDryRes.out, "gw dry-run json");
    expect(gwDryRes.out).not.toContain("SHOULD_BE_DROPPED");

    // 2. Gateway single-model --json (reads json.headrace.provider & profileId + scrubs everything)
    const gwLiveRes = await execAsk({
      positionals: ["Live scrub"],
      flags: { gateway: gwUrl, json: true },
      home,
      deps: { watchEnv: dirtyEnv },
    });
    expect(gwLiveRes.code).toBe(0);
    assertZeroLeaks(gwLiveRes.out, "gw live json");
    const gwLiveJson = JSON.parse(gwLiveRes.out) as {
      provider: string;
      profile: string;
      content: string;
    };
    expect(gwLiveJson.provider).toBe("openai");
    expect(gwLiveJson.profile).toBe("surplus-drain");
    expect(gwLiveJson.content).toContain("Answer");

    // 3. Gateway non-JSON HTTP error scrubs BEFORE slicing across truncation boundary
    const gwErrRes = await execAsk({
      positionals: ["TRIGGER_LONG_ERR"],
      flags: { gateway: gwUrl },
      home,
      deps: { watchEnv: dirtyEnv },
    });
    expect(gwErrRes.code).toBe(1);
    expect(gwErrRes.err).not.toContain(["sk", "ant", ""].join("-"));
    expect(gwErrRes.err).not.toContain("SyntheticLeak");
    expect(gwErrRes.err).toContain("[REDACTED]");

    // 4. Gateway --consensus --dry-run --json
    const gwConsDry = await execAsk({
      positionals: ["Dry consensus scrub"],
      flags: { gateway: gwUrl, consensus: true, "dry-run": true, json: true },
      home,
      deps: { watchEnv: dirtyEnv },
    });
    expect(gwConsDry.code).toBe(0);
    assertZeroLeaks(gwConsDry.out, "gw consensus dry-run json");
    expect(gwConsDry.out).not.toContain("DROP_ME");

    // 5. Gateway --consensus live --json (record & summary both scrubbed, workspacePath/worktreePath omitted)
    const gwConsLive = await execAsk({
      positionals: ["Live consensus scrub"],
      flags: { gateway: gwUrl, consensus: true, json: true },
      home,
      deps: { watchEnv: dirtyEnv },
    });
    expect(gwConsLive.code).toBe(0);
    assertZeroLeaks(gwConsLive.out, "gw consensus live json");
    expect(gwConsLive.out).not.toContain("workspacePath");
    expect(gwConsLive.out).not.toContain("worktreePath");

    // 6. Offline single-model streaming & non-streaming scrubbing
    const store = new HeadraceStore(home);
    store.initDirs();
    const demoAcc = createDemoPool(NOW)[0];
    if (!demoAcc) throw new Error("expected demo account");
    store.savePool([
      {
        ...structuredClone(demoAcc),
        label: `\x1b[31mDirtyLabel ${fakeHome}\x1b[0m`,
      },
    ]);

    const dirtyAdapter = new MockProviderAdapter();
    dirtyAdapter.completeStream = async (_acc, req, callbacks) => {
      callbacks.onDelta(`\x1b[31mHello \x1b[0m${synHrgw} `);
      callbacks.onDelta(`\u009b32mworld ${synSk}\u009b0m`);
      return {
        ok: true,
        response: {
          id: "chatcmpl_stream1",
          model: req.model,
          content: `\x1b[31mHello \x1b[0m${synHrgw} \u009b32mworld ${synSk}\u009b0m ${fakeHome}/f.ts`,
          finishReason: "stop",
          usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
        },
      };
    };
    dirtyAdapter.complete = async (_acc, req) => ({
      ok: true,
      response: {
        id: "chatcmpl_sync1",
        model: req.model,
        content: `\x1b[31mOffline\x1b[0m ${synSk} ${fakeHome}/secret.txt`,
        finishReason: "stop",
        usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
      },
    });

    const offStream = await execAsk({
      positionals: ["Stream scrub"],
      flags: { stream: true },
      home,
      deps: { adapters: new AdapterRegistry([dirtyAdapter]), watchEnv: dirtyEnv },
    });
    expect(offStream.code).toBe(0);
    expect(offStream.raw).not.toContain("\x1b");
    expect(offStream.raw).not.toMatch(/[\u0080-\u009f]/);
    expect(offStream.raw).not.toContain(synHrgw);
    expect(offStream.raw).not.toContain(synSk);
    expect(offStream.raw).toContain("Hello [REDACTED] world [REDACTED]");

    const offJson = await execAsk({
      positionals: ["Offline json scrub"],
      flags: { json: true },
      home,
      deps: { adapters: new AdapterRegistry([dirtyAdapter]), watchEnv: dirtyEnv },
    });
    expect(offJson.code).toBe(0);
    assertZeroLeaks(offJson.out, "offline single-model json");

    const offText = await execAsk({
      positionals: ["Offline text scrub"],
      flags: {},
      home,
      deps: { adapters: new AdapterRegistry([dirtyAdapter]), watchEnv: dirtyEnv },
    });
    expect(offText.code).toBe(0);
    assertZeroLeaks(offText.out, "offline single-model stdout");

    // 7. Offline single-model --dry-run --json scrubs accountLabel / rankedCandidates / disqualified / explanation
    const offDryJson = await execAsk({
      positionals: ["Offline dry-run scrub"],
      flags: { "dry-run": true, json: true },
      home,
      deps: { watchEnv: dirtyEnv },
    });
    expect(offDryJson.code).toBe(0);
    assertZeroLeaks(offDryJson.out, "offline single-model dry-run json");

    // 8. Offline --consensus --json scrubs record (goal, summary, synthesis, results) and omits host paths
    const offConsJson = await execAsk({
      positionals: ["Offline consensus scrub"],
      flags: { consensus: true, json: true },
      home,
      deps: {
        watchEnv: dirtyEnv,
        executeSwarm: async () => ({
          dryRun: false,
          updatedObservations: [],
          record: {
            schemaVersion: 1,
            swarmId: "swm-off-dirty",
            goal: `Offline goal ${synSk} at ${fakeHome}`,
            topology: "fanout",
            status: "completed",
            workspacePath: `${fakeHome}/repo`,
            preset: "balanced",
            createdAt: "2026-12-29T20:00:00.000Z",
            updatedAt: "2026-12-29T20:00:01.000Z",
            completedAt: "2026-12-29T20:00:01.000Z",
            summary: `Summary \x1b[31m${synGlpat}\x1b[0m`,
            spec: {
              goal: `Offline goal ${synSk}`,
              topology: "fanout",
              workspacePath: `${fakeHome}/repo`,
              workers: [],
            },
            results: [
              {
                workerId: "w-off-1",
                role: "researcher",
                title: "W1",
                status: "completed",
                provider: "openai",
                accountId: `acc-${synHrgw}`,
                modelId: "\x1b[32mgpt-5.3-codex\x1b[0m",
                worktreePath: `${fakeHome}/wt-off`,
                attempts: 1,
                output: `Output ${synSk} ${fakeHome}/a.ts`,
                error: `Err ${synGlpat}`,
                usage: { totalTokens: 42 },
              },
            ],
            synthesis: {
              workerId: "synth",
              role: "synthesizer",
              title: "Judge",
              status: "completed",
              provider: "google",
              accountId: "acc-gg",
              modelId: "gemini-3-pro",
              attempts: 1,
              output: `\u009b32mOffline synth\u009b0m ${synSk} ${fakeHome}/b.ts`,
              usage: { totalTokens: 18 },
            },
            events: [],
          },
        }),
      },
    });
    expect(offConsJson.code).toBe(0);
    assertZeroLeaks(offConsJson.out, "offline consensus live json");
    expect(offConsJson.out).not.toContain("workspacePath");
    expect(offConsJson.out).not.toContain("worktreePath");
  });
});
