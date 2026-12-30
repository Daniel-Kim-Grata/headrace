import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type AutopilotCalibrationPreview,
  type AutopilotConfig,
  type AutopilotTickResult,
  HeadraceStore,
  type ResetWindowRecommendation,
  loadAutopilotDocument,
  saveAutopilotConfig,
} from "@headrace/core";
import { startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { runAutopilotCommand } from "../src/autopilotCommand.js";
import { runCli } from "../src/index.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const BASE_NOW = Date.parse("2026-12-29T20:00:00.000Z");

const tempDirs: string[] = [];
const openGateways: Array<{ close(): Promise<void> }> = [];
const openServers: http.Server[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v17-autopilot-cli-"));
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

function seedPoolAndLedger(store: HeadraceStore): AccountRecord[] {
  const accounts: AccountRecord[] = [
    {
      id: "claude-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      models: ["claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(BASE_NOW).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.94,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(BASE_NOW + 4 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "codex-1",
      label: "Codex Pro",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      models: ["gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private"],
      health: "throttled_burst",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: new Date(BASE_NOW).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.12,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(BASE_NOW + 40 * MINUTE_MS).toISOString(),
          },
        ],
      },
    },
  ];
  store.savePool(accounts);
  for (let i = 0; i < 12; i += 1) {
    store.appendLedgerEntry({
      timestamp: new Date(BASE_NOW - (12 - i) * MINUTE_MS).toISOString(),
      accountId: "claude-1",
      accountLabel: "Claude Max #1",
      provider: "anthropic",
      billingKind: "subscription",
      modelId: "claude-opus-4-6",
      taskClass: "backend_implementation",
      promptTokens: 2_000,
      completionTokens: 1_000,
      totalTokens: 3_000,
      spilloverUrgency: 0.3,
      paceRatio: 1.0,
      rescuedSpillover: false,
      estimatedAvoidedPaygUsd: 0.05,
    });
  }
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

describe("v1.7.0 Pillar 2 — CLI `headrace autopilot` Command", () => {
  it("supports offline status, set, run (--dry-run & live), reset, --json, --help, and strict flag validation", async () => {
    const store = makeTempStore();
    seedPoolAndLedger(store);

    // 1. Default status (text)
    const statusIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: [],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: statusIo.io,
      }),
    ).toBe(0);
    const statusText = statusIo.out.join("\n");
    expect(statusText).toContain("Auto-Calibrate: OFF");
    expect(statusText).toContain("Heavy swarm window open now on anthropic (Claude Max #1).");
    expect(statusText).toContain("Wait 40m for openai burst_5h reset (Codex Pro).");

    // 2. Help
    const helpIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: [],
        flags: { help: true },
        store,
        nowMs: BASE_NOW,
        io: helpIo.io,
      }),
    ).toBe(0);
    expect(helpIo.out.join("\n")).toContain("headrace autopilot");

    // 3. Set flags (--auto-calibrate on, --reset-alerts on, --min-samples 10, --cooldown-hours 12, --max-drift 20)
    const setIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["set"],
        flags: {
          "auto-calibrate": "on",
          "reset-alerts": "on",
          "min-samples": "10",
          "cooldown-hours": "12",
          "max-drift": "20",
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: setIo.io,
      }),
    ).toBe(0);
    const setJson = JSON.parse(setIo.out.join("\n")) as { config: AutopilotConfig };
    expect(setJson.config.autoCalibrateEnabled).toBe(true);
    expect(setJson.config.resetAlertsEnabled).toBe(true);
    expect(setJson.config.minNewLedgerSamples).toBe(10);
    expect(setJson.config.calibrateCooldownHours).toBe(12);
    expect(setJson.config.maxAutoDriftPct).toBe(20);

    // 4. Run with --dry-run (zero disk writes to eval-overrides.json)
    const dryIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["run"],
        flags: { "dry-run": true, json: true },
        store,
        nowMs: BASE_NOW + 1_000,
        io: dryIo.io,
      }),
    ).toBe(0);
    const dryJson = JSON.parse(dryIo.out.join("\n")) as AutopilotTickResult;
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.calibrationOutcome).toBe("dry_run_ready");
    expect(store.loadObservations()).toHaveLength(0);

    // 5. Run live (applies calibration & writes autopilot audit entry)
    const runIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["run"],
        flags: { json: true },
        store,
        nowMs: BASE_NOW + 2_000,
        io: runIo.io,
      }),
    ).toBe(0);
    const runJson = JSON.parse(runIo.out.join("\n")) as AutopilotTickResult;
    expect(runJson.dryRun).toBe(false);
    expect(runJson.calibrationOutcome).toBe("applied");
    expect(runJson.appliedCount).toBeGreaterThanOrEqual(1);
    expect(store.loadObservations().length).toBeGreaterThanOrEqual(1);

    // 6. Reset restores opt-in defaults
    const resetIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["reset"],
        flags: { json: true },
        store,
        nowMs: BASE_NOW + 3_000,
        io: resetIo.io,
      }),
    ).toBe(0);
    expect(loadAutopilotDocument(store).config.autoCalibrateEnabled).toBe(false);
    expect(loadAutopilotDocument(store).config.resetAlertsEnabled).toBe(false);

    // 7. Validation errors return exit code 1
    for (const badCase of [
      { positionals: ["unknown"], flags: {} },
      { positionals: ["status", "extra"], flags: {} },
      { positionals: ["set"], flags: {} },
      { positionals: ["set"], flags: { "auto-calibrate": "maybe" } },
      { positionals: ["set"], flags: { "min-samples": "0" } },
      { positionals: ["set"], flags: { "cooldown-hours": "999" } },
      { positionals: ["set"], flags: { "max-drift": "55" } },
      { positionals: ["status"], flags: { "dry-run": true } },
      { positionals: ["status"], flags: { "auto-calibrate": "on" } },
      { positionals: ["status"], flags: { "unknown-flag": "1" } },
    ]) {
      const badIo = makeIo();
      const rc = await runAutopilotCommand({
        positionals: badCase.positionals,
        flags: badCase.flags,
        store,
        nowMs: BASE_NOW,
        io: badIo.io,
      });
      expect(rc, JSON.stringify(badCase)).toBe(1);
      expect(badIo.err.length).toBeGreaterThan(0);
    }
  });

  it("bridges status/set/run/reset to live --gateway with loopback tokens, rejects redirects & non-loopback tokens, and scrubs errors", async () => {
    const store = makeTempStore();
    const accounts = seedPoolAndLedger(store);
    const authToken = ["hr", "cli", "ap", "auth", "33333"].join("_");
    const adminToken = ["hr", "cli", "ap", "admin", "44444"].join("_");

    const authFile = path.join(store.homeDir, "vault", "gateway-auth.token");
    const adminFile = path.join(store.homeDir, "vault", "gateway-admin.token");
    fs.writeFileSync(authFile, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(adminFile, `${adminToken}\n`, { mode: 0o600 });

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

    // 1. status via --gateway
    const stIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["status"],
        flags: { gateway: gw.url, "auth-token-file": authFile, json: true },
        store,
        nowMs: BASE_NOW,
        io: stIo.io,
      }),
    ).toBe(0);
    const stJson = JSON.parse(stIo.out.join("\n")) as { config: AutopilotConfig };
    expect(stJson.config.autoCalibrateEnabled).toBe(false);

    // 2. set via --gateway
    const setIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["set"],
        flags: {
          gateway: gw.url,
          "auth-token-file": authFile,
          "admin-token-file": adminFile,
          "auto-calibrate": "on",
          "reset-alerts": "on",
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: setIo.io,
      }),
    ).toBe(0);
    expect(
      (JSON.parse(setIo.out.join("\n")) as { config: AutopilotConfig }).config.autoCalibrateEnabled,
    ).toBe(true);

    // 3. run --dry-run via --gateway
    const dryIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["run"],
        flags: {
          gateway: gw.url,
          "auth-token-file": authFile,
          "admin-token-file": adminFile,
          "dry-run": true,
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: dryIo.io,
      }),
    ).toBe(0);
    expect((JSON.parse(dryIo.out.join("\n")) as AutopilotTickResult).calibrationOutcome).toBe(
      "dry_run_ready",
    );

    // 4. run live via --gateway
    const runIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["run"],
        flags: {
          gateway: gw.url,
          "auth-token-file": authFile,
          "admin-token-file": adminFile,
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: runIo.io,
      }),
    ).toBe(0);
    expect((JSON.parse(runIo.out.join("\n")) as AutopilotTickResult).calibrationOutcome).toBe(
      "applied",
    );

    // 5. reset via --gateway
    const resetIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["reset"],
        flags: {
          gateway: gw.url,
          "auth-token-file": authFile,
          "admin-token-file": adminFile,
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: resetIo.io,
      }),
    ).toBe(0);
    expect(
      (JSON.parse(resetIo.out.join("\n")) as { config: AutopilotConfig }).config
        .autoCalibrateEnabled,
    ).toBe(false);

    // 6. Non-loopback URL MUST NOT receive auth/admin tokens even from env
    let capturedHeaders: Record<string, string> | undefined;
    const nonLoopbackIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["status"],
        flags: { gateway: "https://remote-gateway.example.com" },
        store,
        nowMs: BASE_NOW,
        io: nonLoopbackIo.io,
        deps: {
          watchEnv: {
            HEADRACE_GATEWAY_TOKEN: authToken,
            HEADRACE_ADMIN_TOKEN: adminToken,
          },
          fetch: (async (_input, init) => {
            capturedHeaders = init?.headers as Record<string, string>;
            return new Response(
              JSON.stringify({
                config: {
                  schemaVersion: 1,
                  autoCalibrateEnabled: false,
                  resetAlertsEnabled: false,
                  minNewLedgerSamples: 10,
                  calibrateCooldownHours: 24,
                  maxAutoDriftPct: 15,
                },
                state: {
                  schemaVersion: 1,
                  lastTickAt: null,
                  lastCalibratedAt: null,
                  lastCalibratedLedgerCount: 0,
                  lastCalibrationAppliedCount: 0,
                  lastCalibrationOutcome: "never",
                  recentResetTransitions: [],
                  lastWindowSnapshot: [],
                },
                recommendations: [],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }) as typeof fetch,
        },
      }),
    ).toBe(0);
    expect(capturedHeaders?.authorization).toBeUndefined();
    expect(capturedHeaders?.["x-headrace-admin-token"]).toBeUndefined();

    // 7. Redirect & hostile error scrubbing
    const redirectSrv = http.createServer((_req, res) => {
      res.writeHead(302, { location: "http://127.0.0.1:9999/evil" });
      res.end();
    });
    await new Promise<void>((resolve) => redirectSrv.listen(0, "127.0.0.1", resolve));
    openServers.push(redirectSrv);
    const addr = redirectSrv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const redirIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["status"],
        flags: { gateway: `http://127.0.0.1:${port}`, "auth-token-file": authFile },
        store,
        nowMs: BASE_NOW,
        io: redirIo.io,
      }),
    ).toBe(1);

    const errIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["status"],
        flags: { gateway: gw.url, "auth-token-file": authFile },
        store,
        nowMs: BASE_NOW,
        io: errIo.io,
        deps: {
          fetch: (async () =>
            new Response(
              JSON.stringify({
                error: `\u001b[31mFailed for alice@corp.com token ${authToken} /Users/alice/secret`,
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            )) as typeof fetch,
        },
      }),
    ).toBe(1);
    const errOut = errIo.err.join("\n");
    expect(errOut).not.toContain(authToken);
    expect(errOut).not.toContain("alice@corp.com");
    expect(errOut).not.toContain("/Users/alice");
    expect(errOut).not.toContain("\u001b");
  });

  it("parses all autopilot value flags end-to-end through runCli + parseArgs + VALUE_FLAGS", async () => {
    const store = makeTempStore();
    seedPoolAndLedger(store);
    const cliIo = makeIo();

    const rc = await runCli(
      [
        "autopilot",
        "set",
        "--auto-calibrate",
        "on",
        "--reset-alerts",
        "on",
        "--min-samples",
        "5",
        "--cooldown-hours",
        "12",
        "--max-drift",
        "20",
        "--home",
        store.homeDir,
        "--json",
      ],
      cliIo.io,
    );

    expect(rc).toBe(0);
    expect(cliIo.err).toEqual([]);
    const parsed = JSON.parse(cliIo.out.join("\n")) as { config: AutopilotConfig };
    expect(parsed.config.autoCalibrateEnabled).toBe(true);
    expect(parsed.config.resetAlertsEnabled).toBe(true);
    expect(parsed.config.minNewLedgerSamples).toBe(5);
    expect(parsed.config.calibrateCooldownHours).toBe(12);
    expect(parsed.config.maxAutoDriftPct).toBe(20);

    const persisted = loadAutopilotDocument(store);
    expect(persisted.config).toEqual(parsed.config);
  });

  it("hydrates auth-state.json in offline autopilot status/run without recommending auth_expired accounts or firing spurious reset jumps", async () => {
    const store = makeTempStore();
    const staleCapturedAt = new Date(BASE_NOW - 10 * MINUTE_MS).toISOString();
    const freshCapturedAt = new Date(BASE_NOW).toISOString();

    // pool.json has stale healthy/high-quota entries
    store.savePool([
      {
        id: "claude-1",
        label: "Claude Max #1",
        provider: "anthropic",
        planName: "claude-max-20x",
        billingKind: "subscription",
        models: ["claude-opus-4-6"],
        maxConcurrency: 4,
        activeTasks: 0,
        zeroDataRetention: true,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: {
          capturedAt: staleCapturedAt,
          source: "local_telemetry",
          windows: [
            {
              kind: "burst_5h",
              remainingFraction: 0.95,
              windowDurationMs: 5 * HOUR_MS,
              resetsAt: new Date(BASE_NOW + 4 * HOUR_MS).toISOString(),
            },
          ],
        },
      },
      {
        id: "codex-1",
        label: "Codex Pro",
        provider: "openai",
        planName: "chatgpt-pro",
        billingKind: "subscription",
        models: ["gpt-5.4"],
        maxConcurrency: 4,
        activeTasks: 0,
        zeroDataRetention: true,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: {
          capturedAt: staleCapturedAt,
          source: "local_telemetry",
          windows: [
            {
              kind: "burst_5h",
              remainingFraction: 0.95,
              windowDurationMs: 5 * HOUR_MS,
              resetsAt: new Date(BASE_NOW + 4 * HOUR_MS).toISOString(),
            },
          ],
        },
      },
    ]);

    // Seed prior snapshot at 12% so if stale pool.json (95%) were used, a false jump would fire!
    await saveAutopilotConfig(
      store,
      { resetAlertsEnabled: true },
      { nowMs: BASE_NOW - 5 * MINUTE_MS },
    );
    const seedDoc = loadAutopilotDocument(store);
    fs.writeFileSync(
      store.autopilotPath,
      JSON.stringify(
        {
          ...seedDoc,
          state: {
            ...seedDoc.state,
            lastTickAt: new Date(BASE_NOW - 2 * MINUTE_MS).toISOString(),
            lastWindowSnapshot: [
              {
                key: "codex-1:default:burst_5h",
                accountId: "codex-1",
                label: "Codex Pro",
                provider: "openai",
                kind: "burst_5h",
                remainingFraction: 0.12,
                resetsAt: new Date(BASE_NOW + 45 * MINUTE_MS).toISOString(),
                capturedAt: new Date(BASE_NOW - 2 * MINUTE_MS).toISOString(),
              },
            ],
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    // Live auth-state.json marks claude-1 as auth_expired and codex-1 as still at 15% remaining
    store.saveAuthState({
      schemaVersion: 1,
      updatedAt: freshCapturedAt,
      accounts: {
        "claude-1": {
          health: "auth_expired",
          consecutiveFailures: 2,
          consecutiveSuccesses: 0,
          circuitHalfOpen: false,
          stateUpdatedAtMs: BASE_NOW,
        },
        "codex-1": {
          health: "throttled_burst",
          consecutiveFailures: 0,
          consecutiveSuccesses: 1,
          circuitHalfOpen: false,
          stateUpdatedAtMs: BASE_NOW,
          quota: {
            capturedAt: freshCapturedAt,
            source: "local_telemetry",
            windows: [
              {
                kind: "burst_5h",
                remainingFraction: 0.15,
                windowDurationMs: 5 * HOUR_MS,
                resetsAt: new Date(BASE_NOW + 45 * MINUTE_MS).toISOString(),
              },
            ],
          },
        },
      },
      providerOutages: {},
    });

    // Offline status MUST NOT recommend auth_expired claude-1 and MUST show codex-1 at 15% (wait_for_reset)
    const statusIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["status"],
        flags: { json: true },
        store,
        nowMs: BASE_NOW,
        io: statusIo.io,
      }),
    ).toBe(0);
    const statusJson = JSON.parse(statusIo.out.join("\n")) as {
      recommendations: ResetWindowRecommendation[];
    };
    expect(statusJson.recommendations.find((r) => r.accountId === "claude-1")).toBeUndefined();
    const codexRec = statusJson.recommendations.find((r) => r.accountId === "codex-1");
    expect(codexRec?.action).toBe("wait_for_reset");
    expect(codexRec?.remainingPct).toBe(15);

    // Offline run MUST NOT fire a spurious reset transition on codex-1
    const runIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["run"],
        flags: { json: true },
        store,
        nowMs: BASE_NOW,
        io: runIo.io,
      }),
    ).toBe(0);
    const runJson = JSON.parse(runIo.out.join("\n")) as AutopilotTickResult;
    expect(runJson.resetTransitions).toEqual([]);
    expect(runJson.recommendations.find((r) => r.accountId === "claude-1")).toBeUndefined();

    // Corrupt auth-state.json falls back cleanly without throwing
    fs.writeFileSync(store.authStatePath, "{broken-auth-state", { mode: 0o600 });
    const corruptIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["status"],
        flags: { json: true },
        store,
        nowMs: BASE_NOW,
        io: corruptIo.io,
      }),
    ).toBe(0);
  });

  it("scrubs hostile calibrationPreview from --gateway and fails closed on empty {} or null responses", async () => {
    const store = makeTempStore();
    const validConfig: AutopilotConfig = {
      schemaVersion: 1,
      autoCalibrateEnabled: true,
      resetAlertsEnabled: false,
      minNewLedgerSamples: 10,
      calibrateCooldownHours: 24,
      maxAutoDriftPct: 15,
    };
    const validState = {
      schemaVersion: 1,
      lastTickAt: null,
      lastCalibratedAt: null,
      lastCalibratedLedgerCount: 0,
      lastCalibrationAppliedCount: 0,
      lastCalibrationOutcome: "never",
      recentResetTransitions: [],
      lastWindowSnapshot: [],
    };
    const synthSecret = ["glpat", "SyntheticGatewayPreview1234"].join("-");

    // 1. Hostile calibrationPreview with unknown keys / ANSI / PII / token gets strictly whitelisted
    const scrubIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["status"],
        flags: { gateway: "http://127.0.0.1:7842", "plist-dir": store.homeDir, json: true },
        store,
        nowMs: BASE_NOW,
        io: scrubIo.io,
        deps: {
          watchEnv: {},
          fetch: (async () =>
            new Response(
              JSON.stringify({
                config: validConfig,
                state: validState,
                recommendations: [],
                calibrationPreview: {
                  totalLedgerEntries: 15,
                  newLedgerSamples: 12,
                  minNewLedgerSamples: 10,
                  eligiblePairs: 2,
                  proposedUpdates: 1,
                  maxObservedDriftPct: 4.5,
                  driftBlockedPairs: 0,
                  nextOutcome: "dry_run_ready",
                  cooldownRemainingMinutes: 0,
                  evilAnsi: "\u001b[31mPWNED",
                  evilEmail: "alice@corp.com",
                  evilPath: "/Users/alice/.headrace/vault",
                  evilToken: synthSecret,
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )) as typeof fetch,
        },
      }),
    ).toBe(0);
    const scrubRaw = scrubIo.out.join("\n");
    expect(scrubRaw).not.toContain("alice@corp.com");
    expect(scrubRaw).not.toContain("/Users/alice");
    expect(scrubRaw).not.toContain(synthSecret);
    expect(scrubRaw).not.toContain("\u001b");
    const scrubParsed = JSON.parse(scrubRaw) as {
      calibrationPreview?: AutopilotCalibrationPreview;
    };
    expect(scrubParsed.calibrationPreview).toEqual({
      totalLedgerEntries: 15,
      newLedgerSamples: 12,
      minNewLedgerSamples: 10,
      eligiblePairs: 2,
      proposedUpdates: 1,
      maxObservedDriftPct: 4.5,
      driftBlockedPairs: 0,
      nextOutcome: "dry_run_ready",
      cooldownRemainingMinutes: 0,
    });

    // 2. Hostile calibrationPreview with invalid nextOutcome is dropped completely
    const badEnumIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["status"],
        flags: { gateway: "http://127.0.0.1:7842", "plist-dir": store.homeDir },
        store,
        nowMs: BASE_NOW,
        io: badEnumIo.io,
        deps: {
          watchEnv: {},
          fetch: (async () =>
            new Response(
              JSON.stringify({
                config: validConfig,
                state: validState,
                recommendations: [],
                calibrationPreview: {
                  nextOutcome: "\u001b[31mINJECTED alice@corp.com",
                  totalLedgerEntries: 10,
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )) as typeof fetch,
        },
      }),
    ).toBe(0);
    const badEnumText = badEnumIo.out.join("\n");
    expect(badEnumText).not.toContain("INJECTED");
    expect(badEnumText).not.toContain("alice@corp.com");
    expect(badEnumText).not.toContain("\u001b");

    // 3. Fail closed (exit 1) on empty {}, null, array, or missing config/state on 200 responses
    for (const malformedBody of ["{}", "null", "[]", JSON.stringify({ config: validConfig })]) {
      const failIo = makeIo();
      const rc = await runAutopilotCommand({
        positionals: ["status"],
        flags: { gateway: "http://127.0.0.1:7842", "plist-dir": store.homeDir, json: true },
        store,
        nowMs: BASE_NOW,
        io: failIo.io,
        deps: {
          watchEnv: {},
          fetch: (async () =>
            new Response(malformedBody, {
              status: 200,
              headers: { "content-type": "application/json" },
            })) as typeof fetch,
        },
      });
      expect(rc, `200 body ${malformedBody}`).toBe(1);
      expect(failIo.out).toEqual([]);
      expect(failIo.err.length).toBeGreaterThan(0);
    }

    // 4. Non-OK response with JSON null body does not throw TypeError
    const nullErrIo = makeIo();
    expect(
      await runAutopilotCommand({
        positionals: ["status"],
        flags: { gateway: "http://127.0.0.1:7842", "plist-dir": store.homeDir },
        store,
        nowMs: BASE_NOW,
        io: nullErrIo.io,
        deps: {
          watchEnv: {},
          fetch: (async () =>
            new Response("null", {
              status: 500,
              headers: { "content-type": "application/json" },
            })) as typeof fetch,
        },
      }),
    ).toBe(1);
    expect(nullErrIo.err.length).toBeGreaterThan(0);
  });
});
