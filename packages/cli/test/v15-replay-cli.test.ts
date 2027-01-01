import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type ArenaRunRecord,
  AuthBroker,
  HeadraceStore,
  QuotaTrajectoryTracker,
  type SwarmRunRecord,
  writeJsonAtomic,
} from "@headrace/core";
import { type RunningGateway, startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { readGatewayTokenFile, runCli, runReplayCommand } from "../src/index.js";
import type { CliCommandHelpers } from "../src/v09Commands.js";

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

function makeHelpers(): CliCommandHelpers {
  return {
    validProviders: new Set([
      "openai",
      "anthropic",
      "google",
      "antigravity",
      "openrouter",
      "local",
      "custom",
    ]),
    validPresets: new Set(["balanced", "drain_first", "quality_first", "conserve_cost"]),
    validTrustTiers: new Set(["public", "private", "regulated"]),
    parseStrictIntFlag: (_raw, _name, min) => ({ ok: true, value: min }),
    validateEnumFlag: (raw, valid, flagName, fallback) => {
      if (raw === undefined) return { ok: true, value: fallback };
      if (typeof raw !== "string" || !valid.has(raw as never)) {
        return { ok: false, error: `Invalid --${flagName}` };
      }
      return { ok: true, value: raw as never };
    },
    readGatewayTokenFile,
    withSigintAbort: async (fn, sig) => {
      const c = new AbortController();
      if (sig?.aborted) c.abort();
      return fn(c.signal);
    },
    loadHydratedPoolContext: (store, nowMs) => {
      const pool = store.loadPool();
      const authBroker = new AuthBroker();
      const trajectoryTracker = new QuotaTrajectoryTracker();
      authBroker.reconcileClock(pool, nowMs);
      return { pool, authBroker, trajectoryTracker, customModels: store.loadCustomModels() };
    },
    resolveCliWorkspace: () => "default",
  };
}

function makeSeedRuns(store: HeadraceStore): { swarm: SwarmRunRecord; arena: ArenaRunRecord } {
  const swarm: SwarmRunRecord = {
    schemaVersion: 1,
    swarmId: "swarm-cli-01",
    goal: "Review /Users/alice/secret/repo owned by alice@corp.com",
    topology: "fanout",
    status: "completed",
    workspacePath: "/Users/alice/secret/repo",
    preset: "balanced",
    createdAt: iso(NOW - 60_000),
    updatedAt: iso(NOW - 50_000),
    completedAt: iso(NOW - 50_000),
    spec: {
      swarmId: "swarm-cli-01",
      goal: "Review repo",
      topology: "fanout",
      workers: [],
    },
    results: [
      {
        workerId: "worker-1",
        role: "reviewer",
        title: "Security Review",
        status: "completed",
        provider: "anthropic",
        modelId: "claude-opus-4-6",
        family: "anthropic",
        accountLabel: "Claude Max",
        startedAt: iso(NOW - 60_000),
        completedAt: iso(NOW - 55_000),
        durationMs: 5_000,
        attempts: 1,
        output: "Verified auth checks.",
        usage: { inputTokens: 400, outputTokens: 200, totalTokens: 600, estimatedCostUsd: 0 },
      },
    ],
    events: [],
    summary: "All checks passed without exposing sk-proj-1234567890abcdef.",
  };

  // Newer than swarm by 40s so `--latest` without `--type` picks arena-cli-02!
  const arena: ArenaRunRecord = {
    schemaVersion: 1,
    arenaId: "arena-cli-02",
    createdAt: iso(NOW - 15_000),
    completedAt: iso(NOW - 10_000),
    status: "completed",
    dryRun: false,
    prompt: "Compare SQLite WAL vs DuckDB for analytics",
    promptHash: "hash-cli-2",
    taskClass: "architecture_planning",
    preset: "quality_first",
    weight: "medium",
    trustTier: "private",
    requireZeroDataRetention: false,
    plan: [],
    contestants: [
      {
        slotIndex: 0,
        accountId: "openai-pro",
        accountLabel: "OpenAI Pro",
        provider: "openai",
        family: "openai",
        modelId: "gpt-5.4",
        billingKind: "subscription",
        status: "completed",
        output: "DuckDB excels at columnar scans.",
        startedAt: iso(NOW - 15_000),
        completedAt: iso(NOW - 12_000),
        durationMs: 3_000,
        ttftMs: 410,
        queueWaitMs: 0,
        streamingNative: true,
        tokensPerSec: 55,
        usage: { promptTokens: 200, completionTokens: 300, totalTokens: 500 },
        estimatedApiEquivalentUsd: 0.0045,
        estimatedAvoidedPaygUsd: 0.0045,
        quotaImpact: {
          beforeRemainingPercent: 90,
          afterRemainingPercent: 89.9,
          deltaPercent: -0.1,
          spilloverUrgency: 0.2,
          paceRatio: 1.0,
          rescuedSpillover: false,
          billingKind: "subscription",
        },
      },
    ],
    winners: {},
    advisories: [],
    totalDurationMs: 5_000,
    totalEstimatedApiEquivalentUsd: 0.0045,
    totalEstimatedAvoidedPaygUsd: 0.0045,
  };

  store.saveSwarmRun(swarm);
  writeJsonAtomic(store.arenasPath, {
    schemaVersion: 1,
    updatedAt: iso(NOW - 10_000),
    runs: [arena],
  });
  return { swarm, arena };
}

function makeDemoAccounts(): AccountRecord[] {
  return [
    {
      id: "openai-pro",
      label: "OpenAI Pro",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["gpt-5.4"],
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

async function execReplay(
  store: HeadraceStore,
  positionals: string[],
  flags: Record<string, string | boolean>,
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runReplayCommand({
    positionals,
    flags,
    store,
    homeOverride: store.homeDir,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
    helpers: makeHelpers(),
    deps: { nowMs: () => NOW },
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("Headrace v1.5.0 CLI `headrace replay` Command", () => {
  it("auto-detects swarm and arena runs, supports text/md/json formats, and resolves --latest with --type", async () => {
    const home = makeTempDir("headrace-v15-replay-cli-");
    const store = new HeadraceStore(home);
    makeSeedRuns(store);

    // Auto-detect swarm (default text format) + zero PII
    const swText = await execReplay(store, ["swarm-cli-01"], {});
    expect(swText.code).toBe(0);
    expect(swText.stdout).toContain("HEADRACE SWARM REPLAY swarm-cli-01");
    expect(swText.stdout).not.toContain("/Users/alice/secret/repo");
    expect(swText.stdout).not.toContain("alice@corp.com");
    expect(swText.stdout).not.toContain("sk-proj-1234567890abcdef");
    expect(swText.stdout).not.toContain("\u001b");

    // Auto-detect arena with --format md
    const arMd = await execReplay(store, ["arena-cli-02"], { format: "md" });
    expect(arMd.code).toBe(0);
    expect(arMd.stdout).toContain("# Headrace Arena Replay: `arena-cli-02`");
    expect(arMd.stdout).toContain("```text");

    // --latest picks newest across both stores (arena-cli-02 is newer than swarm-cli-01)
    const latestAny = await execReplay(store, [], { latest: true, format: "json" });
    expect(latestAny.code).toBe(0);
    const latestJson = JSON.parse(latestAny.stdout) as { kind: string; id: string };
    expect(latestJson.kind).toBe("arena");
    expect(latestJson.id).toBe("arena-cli-02");

    // --latest --type swarm picks swarm-cli-01
    const latestSwarm = await execReplay(store, [], {
      latest: true,
      type: "swarm",
      format: "json",
    });
    expect(latestSwarm.code).toBe(0);
    const latestSwarmJson = JSON.parse(latestSwarm.stdout) as { kind: string; id: string };
    expect(latestSwarmJson.kind).toBe("swarm");
    expect(latestSwarmJson.id).toBe("swarm-cli-01");

    // Via top-level runCli dispatcher
    const cliOut: string[] = [];
    const cliErr: string[] = [];
    const cliCode = await runCli(
      ["replay", "--latest", "--home", home, "--json"],
      {
        stdout: (line) => cliOut.push(line),
        stderr: (line) => cliErr.push(line),
      },
      { nowMs: () => NOW },
    );
    expect(cliCode).toBe(0);
    expect(cliErr).toEqual([]);
    expect((JSON.parse(cliOut.join("\n")) as { id: string }).id).toBe("arena-cli-02");

    // Validation errors
    expect((await execReplay(store, [], {})).code).toBe(1);
    expect((await execReplay(store, ["swarm-cli-01"], { latest: true })).code).toBe(1);
    expect((await execReplay(store, ["../escape"], {})).code).toBe(1);
    expect((await execReplay(store, ["swarm-cli-01"], { type: "invalid" })).code).toBe(1);
    expect((await execReplay(store, ["swarm-cli-01"], { format: "html" })).code).toBe(1);
    expect((await execReplay(store, ["missing-run-id"], {})).code).toBe(1);
  });

  it("writes --out atomically with 0600 permissions and refuses symlinks, directories, and FIFOs", async () => {
    const home = makeTempDir("headrace-v15-replay-out-");
    const outDir = makeTempDir("headrace-v15-replay-dest-");
    const store = new HeadraceStore(home);
    makeSeedRuns(store);

    // Valid atomic write -> 0600 permissions & no leftover temp files
    const targetFile = path.join(outDir, "report.md");
    const res = await execReplay(store, ["swarm-cli-01"], { format: "md", out: targetFile });
    expect(res.code).toBe(0);
    expect(fs.existsSync(targetFile)).toBe(true);
    const stat = fs.lstatSync(targetFile);
    expect(stat.isFile()).toBe(true);
    if (process.platform !== "win32") {
      expect(stat.mode & 0o777).toBe(0o600);
    }
    const content = fs.readFileSync(targetFile, "utf8");
    expect(content).toContain("# Headrace Swarm Replay: `swarm-cli-01`");
    expect(fs.readdirSync(outDir)).toEqual(["report.md"]);

    // Refuse symlinked destination file (and keep target untouched!)
    const realTarget = path.join(outDir, "untouched.txt");
    fs.writeFileSync(realTarget, "ORIGINAL", "utf8");
    const symFile = path.join(outDir, "link.md");
    fs.symlinkSync(realTarget, symFile);
    const symRes = await execReplay(store, ["swarm-cli-01"], { format: "md", out: symFile });
    expect(symRes.code).toBe(1);
    expect(symRes.stderr).toMatch(/symlink/i);
    expect(fs.readFileSync(realTarget, "utf8")).toBe("ORIGINAL");

    // Refuse symlinked parent directory
    const symDir = path.join(outDir, "sym-dir");
    fs.symlinkSync(outDir, symDir);
    const symParentRes = await execReplay(store, ["swarm-cli-01"], {
      format: "md",
      out: path.join(symDir, "child.md"),
    });
    expect(symParentRes.code).toBe(1);
    expect(symParentRes.stderr).toMatch(/symlink/i);

    // Refuse directory destination
    const subDir = path.join(outDir, "existing-dir");
    fs.mkdirSync(subDir);
    const dirRes = await execReplay(store, ["swarm-cli-01"], { format: "md", out: subDir });
    expect(dirRes.code).toBe(1);
    expect(dirRes.stderr).toMatch(/directory/i);

    // Refuse FIFO destination (POSIX)
    if (process.platform !== "win32") {
      const fifoPath = path.join(outDir, "named.fifo");
      execFileSync("mkfifo", [fifoPath]);
      const fifoRes = await execReplay(store, ["swarm-cli-01"], { format: "md", out: fifoPath });
      expect(fifoRes.code).toBe(1);
      expect(fifoRes.stderr).toMatch(/non-regular|fifo/i);
    }
  });

  it("supports --gateway mode for explicit IDs, --latest resolution, and --out export", async () => {
    const home = makeTempDir("headrace-v15-replay-gwcli-");
    const outDir = makeTempDir("headrace-v15-replay-gwout-");
    const store = new HeadraceStore(home);
    makeSeedRuns(store);

    const authToken = "cli-replay-gw-token-987654321";
    const tokenFile = path.join(home, "auth.token");
    fs.writeFileSync(tokenFile, `${authToken}\n`, { mode: 0o600 });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makeDemoAccounts(),
      authToken,
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    // --latest via gateway picks newest (arena-cli-02)
    const gwLatest = await execReplay(store, [], {
      latest: true,
      format: "json",
      gateway: gw.url,
      "auth-token-file": tokenFile,
    });
    expect(gwLatest.code).toBe(0);
    expect((JSON.parse(gwLatest.stdout) as { id: string }).id).toBe("arena-cli-02");

    // Explicit swarm via gateway --format md --out
    const outPath = path.join(outDir, "gw-swarm.md");
    const gwSwarmOut = await execReplay(store, ["swarm-cli-01"], {
      format: "md",
      out: outPath,
      gateway: gw.url,
      "auth-token-file": tokenFile,
    });
    expect(gwSwarmOut.code).toBe(0);
    const md = fs.readFileSync(outPath, "utf8");
    expect(md).toContain("# Headrace Swarm Replay: `swarm-cli-01`");
    expect(md).not.toContain("/Users/alice/secret/repo");
    expect(md).not.toContain("alice@corp.com");

    // Explicit swarm via gateway --format text
    const gwText = await execReplay(store, ["swarm-cli-01"], {
      format: "text",
      gateway: gw.url,
      "auth-token-file": tokenFile,
    });
    expect(gwText.code).toBe(0);
    expect(gwText.stdout).toContain("HEADRACE SWARM REPLAY swarm-cli-01");

    // Unauthorized gateway call fails cleanly with exit code 1
    const badAuth = await execReplay(store, ["swarm-cli-01"], {
      gateway: gw.url,
    });
    expect(badAuth.code).toBe(1);
  });
});
