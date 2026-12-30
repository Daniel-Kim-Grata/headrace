import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, type CompletionRequest, MockProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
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
} from "@headrace/core";
import type { SwarmExecutionResult } from "@headrace/sandboxes";
import { afterEach, describe, expect, it } from "vitest";
import { type AskCommandOptions, runAskCommand } from "../src/askCommand.js";
import { readGatewayTokenFile } from "../src/daemon.js";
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
});
