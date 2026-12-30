import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type ApplyCalibrationResult,
  type ArenaRunRecord,
  type CalibrationReport,
  HeadraceStore,
  routeTask,
} from "@headrace/core";
import { createCalibrationService, startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { runCalibrateCommand } from "../src/calibrateCommand.js";
import { runCli } from "../src/index.js";

const BASE_NOW = Date.parse("2026-12-29T20:15:00.000Z");
const DAY_MS = 86_400_000;

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openGateways: Array<{ close(): Promise<void> }> = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v14-cal-cli-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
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

function seedPoolAndArenas(store: HeadraceStore): AccountRecord[] {
  const resetsAt = new Date(BASE_NOW + 4 * DAY_MS).toISOString();
  const capturedAt = new Date(BASE_NOW).toISOString();
  const accounts: AccountRecord[] = [
    {
      id: "openai-1",
      label: "OpenAI Pro",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      models: ["gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          { kind: "weekly", remainingFraction: 0.75, windowDurationMs: 7 * DAY_MS, resetsAt },
        ],
      },
    },
    {
      id: "google-1",
      label: "Gemini Ultra",
      provider: "google",
      planName: "gemini-ultra",
      billingKind: "subscription",
      models: ["gemini-2.5-pro"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          { kind: "weekly", remainingFraction: 0.75, windowDurationMs: 7 * DAY_MS, resetsAt },
        ],
      },
    },
  ];
  store.savePool(accounts);

  const runs: ArenaRunRecord[] = Array.from({ length: 6 }, (_, i) => {
    const iso = new Date(BASE_NOW - (6 - i) * 10_000).toISOString();
    return {
      schemaVersion: 1,
      arenaId: `cli-arena-${i}`,
      createdAt: iso,
      completedAt: iso,
      status: "completed",
      dryRun: false,
      prompt: "SECRET_PROMPT alice@example.com /Users/alice/secret",
      promptHash: `h-${i}`,
      taskClass: "backend_implementation",
      preset: "balanced",
      weight: "medium",
      trustTier: "private",
      requireZeroDataRetention: false,
      plan: [],
      contestants: [
        {
          slotIndex: 0,
          accountId: "openai-1",
          accountLabel: "OpenAI Pro",
          provider: "openai",
          family: "openai",
          modelId: "gpt-5.4",
          billingKind: "subscription",
          status: "failed",
          startedAt: iso,
          completedAt: iso,
          durationMs: 2500,
          ttftMs: 200,
          queueWaitMs: 0,
          streamingNative: true,
          tokensPerSec: 20,
          usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 },
          estimatedApiEquivalentUsd: 0.01,
          estimatedAvoidedPaygUsd: 0.01,
          quotaImpact: {
            beforeRemainingPercent: 76,
            afterRemainingPercent: 75,
            deltaPercent: -1,
            spilloverUrgency: 0.5,
            paceRatio: 1,
            rescuedSpillover: false,
            billingKind: "subscription",
          },
        },
        {
          slotIndex: 1,
          accountId: "google-1",
          accountLabel: "Gemini Ultra",
          provider: "google",
          family: "google",
          modelId: "gemini-2.5-pro",
          billingKind: "subscription",
          status: "completed",
          startedAt: iso,
          completedAt: iso,
          durationMs: 1100,
          ttftMs: 100,
          queueWaitMs: 0,
          streamingNative: true,
          tokensPerSec: 70,
          usage: { promptTokens: 400, completionTokens: 400, totalTokens: 800 },
          estimatedApiEquivalentUsd: 0.01,
          estimatedAvoidedPaygUsd: 0.01,
          quotaImpact: {
            beforeRemainingPercent: 76,
            afterRemainingPercent: 75,
            deltaPercent: -1,
            spilloverUrgency: 0.5,
            paceRatio: 1,
            rescuedSpillover: false,
            billingKind: "subscription",
          },
        },
      ],
      judge: {
        status: "completed",
        judgeCrossFamily: true,
        blindOrder: [],
        scores: [
          {
            label: "A",
            contestantIndex: 0,
            accountId: "openai-1",
            modelId: "gpt-5.4",
            accuracy: 0,
            completeness: 0,
            clarity: 0,
            conciseness: 0,
            overallScore: 0,
            rationale: "fail",
          },
          {
            label: "B",
            contestantIndex: 1,
            accountId: "google-1",
            modelId: "gemini-2.5-pro",
            accuracy: 10,
            completeness: 10,
            clarity: 10,
            conciseness: 9,
            overallScore: 9.8,
            rationale: "great",
          },
        ],
        winnerContestantIndex: 1,
        verdictSummary: "winner B",
      },
      winners: {},
      advisories: [],
      totalDurationMs: 2500,
      totalEstimatedApiEquivalentUsd: 0.02,
      totalEstimatedAvoidedPaygUsd: 0.02,
    };
  });
  fs.writeFileSync(
    store.arenasPath,
    JSON.stringify(
      { schemaVersion: 1, updatedAt: new Date(BASE_NOW).toISOString(), runs },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  return accounts;
}

afterEach(async () => {
  while (openGateways.length > 0) {
    const gw = openGateways.pop();
    if (gw) await gw.close();
  }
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

describe("v1.4.0 Pillar 2 — CLI `headrace calibrate` Command", () => {
  it("supports show, apply (--dry-run / --mode merge|replace), reset, filters, --json, ASCII table, and strict validation in local mode", async () => {
    const store = makeTempStore();
    const accounts = seedPoolAndArenas(store);

    // 1. Default show (ASCII table)
    const showIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: [],
        flags: {},
        store,
        io: showIo.io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    const tableOut = showIo.out.join("\n");
    expect(tableOut).toContain("HEADRACE EMPIRICAL MODEL CALIBRATION");
    expect(tableOut).toContain("gemini-2.5-pro");
    expect(tableOut).toContain("gpt-5.4");
    expect(tableOut).not.toContain("alice@example.com");
    expect(tableOut).not.toContain("/Users/alice");

    // 2. Filtered show --json
    const filtIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["show"],
        flags: {
          "min-samples": "3",
          days: "14",
          model: "gemini-2.5-pro",
          class: "backend_implementation",
          json: true,
        },
        store,
        io: filtIo.io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    const filtReport = JSON.parse(filtIo.out.join("\n")) as CalibrationReport;
    expect(filtReport.entries).toHaveLength(1);
    expect(filtReport.entries[0]?.modelId).toBe("gemini-2.5-pro");

    // 3. Apply --dry-run does not persist overrides
    const dryIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["apply"],
        flags: { "dry-run": true, json: true },
        store,
        io: dryIo.io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    const dryResult = JSON.parse(dryIo.out.join("\n")) as ApplyCalibrationResult;
    expect(dryResult.applied).toBe(false);
    expect(dryResult.dryRun).toBe(true);
    expect(store.loadObservations()).toHaveLength(0);

    // 4. Apply --mode merge persists overrides and shifts routeTask() winner
    const applyIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["apply"],
        flags: { mode: "merge" },
        store,
        io: applyIo.io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    expect(applyIo.out.join("\n")).toContain("Applied empirical calibration (merge): 2 pair(s)");
    expect(store.loadObservations()).toHaveLength(2);

    const routedAfterApply = routeTask(
      accounts,
      { promptSummary: "Build API", taskClass: "backend_implementation", preset: "quality_first" },
      { nowMs: BASE_NOW, observations: store.loadObservations() },
    );
    expect(routedAfterApply.selected?.modelId).toBe("gemini-2.5-pro");

    // 5. Reset restores baseline
    const resetIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["reset"],
        flags: { json: true },
        store,
        io: resetIo.io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    const resetPayload = JSON.parse(resetIo.out.join("\n")) as {
      removedCount: number;
      remainingCount: number;
    };
    expect(resetPayload.removedCount).toBe(2);
    expect(resetPayload.remainingCount).toBe(0);
    expect(store.loadObservations()).toHaveLength(0);

    // 6. Invalid flags / subcommands fail with exit code 1
    const badCases: Array<{ pos: string[]; flags?: Record<string, string | boolean> }> = [
      { pos: ["bogus"] },
      { pos: ["show", "extra"] },
      { pos: ["show"], flags: { mode: "merge" } },
      { pos: ["reset"], flags: { mode: "replace" } },
      { pos: ["reset"], flags: { "dry-run": true } },
      { pos: ["apply"], flags: { mode: "invalid" } },
      { pos: ["show"], flags: { "min-samples": "0" } },
      { pos: ["show"], flags: { days: "999" } },
      { pos: ["show"], flags: { class: "not_valid" } },
      { pos: ["show"], flags: { model: "alice@example.com" } },
      { pos: ["show"], flags: { model: "/Users/alice/secret" } },
    ];
    for (const tc of badCases) {
      const badIo = makeIo();
      const code = await runCalibrateCommand({
        positionals: tc.pos,
        flags: tc.flags ?? {},
        store,
        io: badIo.io,
        deps: { nowMs: () => BASE_NOW },
      });
      expect(code, `expected exit 1 for ${JSON.stringify(tc)}`).toBe(1);
      expect(badIo.err.length).toBeGreaterThan(0);
    }
  });

  it("bridges --gateway via resolveLocalGatewayBridgeTarget (loopback auth/admin, scrubbed errors, and remote vault-token refusal)", async () => {
    const store = makeTempStore();
    const accounts = seedPoolAndArenas(store);

    const authToken = "hr_v14_cli_auth_vault_secret_111111";
    const adminToken = "hr_v14_cli_admin_vault_secret_222222";
    const vaultAuthPath = path.join(store.homeDir, "vault", "gateway-auth.token");
    const vaultAdminPath = path.join(store.homeDir, "vault", "gateway-admin.token");
    fs.writeFileSync(vaultAuthPath, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(vaultAdminPath, `${adminToken}\n`, { mode: 0o600 });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: store.homeDir,
      accounts,
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    openGateways.push(gw);

    // 1. Live loopback show / apply / reset
    const showIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["show"],
        flags: { gateway: gw.url, json: true },
        store,
        io: showIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    const showReport = JSON.parse(showIo.out.join("\n")) as CalibrationReport;
    expect(showReport.entries).toHaveLength(2);
    expect(showIo.out.join("\n")).not.toContain(authToken);
    expect(showIo.out.join("\n")).not.toContain(adminToken);

    const applyIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["apply"],
        flags: { gateway: gw.url, mode: "merge", json: true },
        store,
        io: applyIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    const applyPayload = JSON.parse(applyIo.out.join("\n")) as ApplyCalibrationResult;
    expect(applyPayload.applied).toBe(true);
    expect(applyPayload.appliedCount).toBe(2);
    expect(store.loadObservations()).toHaveLength(2);

    const resetIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["reset"],
        flags: { gateway: gw.url, json: true },
        store,
        io: resetIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    expect(store.loadObservations()).toHaveLength(0);

    // 2. Verify show NEVER attaches X-Headrace-Admin-Token and errors scrub secrets
    const seenAdminOnShow: Array<string | undefined> = [];
    const spySrv = http.createServer((req, res) => {
      if (req.method === "GET") {
        seenAdminOnShow.push(
          typeof req.headers["x-headrace-admin-token"] === "string"
            ? req.headers["x-headrace-admin-token"]
            : undefined,
        );
        const svc = createCalibrationService({ store, nowMs: () => BASE_NOW });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(svc.getCalibration()));
        return;
      }
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: `Denied auth=${authToken} admin=${adminToken} /Users/alice/secret`,
        }),
      );
    });
    await new Promise<void>((resolve) => spySrv.listen(0, "127.0.0.1", () => resolve()));
    openServers.push(spySrv);
    const addr = spySrv.address();
    const spyPort = typeof addr === "object" && addr ? addr.port : 0;
    const spyUrl = `http://127.0.0.1:${spyPort}`;

    const spyShowIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["show"],
        flags: { gateway: spyUrl, json: true },
        store,
        io: spyShowIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    expect(seenAdminOnShow[0]).toBeUndefined();

    const errIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["apply"],
        flags: { gateway: spyUrl },
        store,
        io: errIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(1);
    expect(errIo.err.join("\n")).not.toContain(authToken);
    expect(errIo.err.join("\n")).not.toContain(adminToken);
    expect(errIo.err.join("\n")).not.toContain("/Users/alice");

    // 3. Remote non-loopback host MUST refuse local vault auth & admin tokens!
    let remoteCalled = false;
    const remoteAuthIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["show"],
        flags: {
          gateway: "https://remote.headrace.example.com",
          "auth-token-file": vaultAuthPath,
        },
        store,
        io: remoteAuthIo.io,
        deps: {
          nowMs: () => BASE_NOW,
          watchEnv: {},
          fetch: (async () => {
            remoteCalled = true;
            return new Response("{}", { status: 200 });
          }) as typeof fetch,
        },
      }),
    ).toBe(1);
    expect(remoteCalled).toBe(false);
    expect(remoteAuthIo.err.join("\n")).toMatch(/non-loopback/i);

    const remoteAdminIo = makeIo();
    expect(
      await runCalibrateCommand({
        positionals: ["apply"],
        flags: {
          gateway: "https://remote.headrace.example.com",
          "admin-token-file": vaultAdminPath,
        },
        store,
        io: remoteAdminIo.io,
        deps: {
          nowMs: () => BASE_NOW,
          watchEnv: {},
          fetch: (async () => {
            remoteCalled = true;
            return new Response("{}", { status: 200 });
          }) as typeof fetch,
        },
      }),
    ).toBe(1);
    expect(remoteCalled).toBe(false);
    expect(remoteAdminIo.err.join("\n")).toMatch(/non-loopback/i);

    // 4. Remote non-loopback without explicit token flags MUST NOT auto-attach vault tokens!
    const capturedHeaders: Array<Record<string, string>> = [];
    for (const sub of ["show", "apply", "reset"] as const) {
      const io = makeIo();
      const code = await runCalibrateCommand({
        positionals: [sub],
        flags: { gateway: "https://remote.headrace.example.com", json: true },
        store,
        io: io.io,
        deps: {
          nowMs: () => BASE_NOW,
          watchEnv: {},
          fetch: (async (_url, init) => {
            capturedHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
            return new Response(
              JSON.stringify({
                schemaVersion: 1,
                generatedAt: new Date(BASE_NOW).toISOString(),
                minSamples: 3,
                windowDays: 30,
                entries: [],
                proposedObservations: [],
                summary: {
                  totalPairs: 0,
                  eligiblePairs: 0,
                  proposedUpdates: 0,
                  appliedOverridesCount: 0,
                  arenaRunsScanned: 0,
                  swarmRunsScanned: 0,
                  ledgerEntriesScanned: 0,
                  largestPositiveDelta: null,
                  largestNegativeDelta: null,
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }) as typeof fetch,
        },
      });
      expect(code).toBe(0);
    }
    expect(capturedHeaders).toHaveLength(3);
    for (const hdrs of capturedHeaders) {
      expect(hdrs.authorization).toBeUndefined();
      expect(hdrs["x-headrace-admin-token"]).toBeUndefined();
    }
  });

  it("wires `headrace calibrate` through top-level runCli() with --min-samples, --days, --model, --class, --mode, --dry-run, and --json", async () => {
    const store = makeTempStore();
    seedPoolAndArenas(store);

    const cliShowIo = makeIo();
    const showExit = await runCli(
      [
        "calibrate",
        "show",
        "--home",
        store.homeDir,
        "--min-samples",
        "3",
        "--days",
        "30",
        "--model",
        "gemini-2.5-pro",
        "--class",
        "backend_implementation",
        "--json",
      ],
      cliShowIo.io,
      { nowMs: () => BASE_NOW },
    );
    expect(showExit).toBe(0);
    const parsedShow = JSON.parse(cliShowIo.out.join("\n")) as CalibrationReport;
    expect(parsedShow.entries).toHaveLength(1);
    expect(parsedShow.entries[0]?.modelId).toBe("gemini-2.5-pro");

    const cliApplyIo = makeIo();
    const applyExit = await runCli(
      ["calibrate", "apply", "--home", store.homeDir, "--mode", "merge", "--dry-run", "--json"],
      cliApplyIo.io,
      { nowMs: () => BASE_NOW },
    );
    expect(applyExit).toBe(0);
    const parsedApply = JSON.parse(cliApplyIo.out.join("\n")) as ApplyCalibrationResult;
    expect(parsedApply.dryRun).toBe(true);
    expect(parsedApply.appliedCount).toBe(2);
  });
});
