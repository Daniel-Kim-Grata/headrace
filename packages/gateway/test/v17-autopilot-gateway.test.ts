import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type AutopilotConfig,
  type AutopilotTickResult,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  loadAutopilotDocument,
  saveAutopilotConfig,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { createAutopilotService } from "../src/autopilotService.js";
import { type RunningGateway, startGateway } from "../src/server.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const BASE_NOW = Date.parse("2026-12-29T19:00:00.000Z");

const tempDirs: string[] = [];
const gateways: RunningGateway[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v17-autopilot-gw-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (gateways.length > 0) {
    const gw = gateways.pop();
    if (gw) await gw.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makePool(nowMs = BASE_NOW, remainingFraction = 0.92): AccountRecord[] {
  return [
    {
      id: "claude-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(nowMs + 4 * HOUR_MS).toISOString(),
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
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.1,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(nowMs + 45 * MINUTE_MS).toISOString(),
          },
        ],
      },
    },
  ];
}

function seedLedgerSamples(homeDir: string, count: number, nowMs = BASE_NOW): void {
  const store = new HeadraceStore(homeDir);
  store.initDirs();
  for (let i = 0; i < count; i += 1) {
    store.appendLedgerEntry({
      timestamp: new Date(nowMs - (count - i) * MINUTE_MS).toISOString(),
      accountId: "claude-1",
      accountLabel: "Claude Max #1",
      provider: "anthropic",
      billingKind: "subscription",
      modelId: "claude-opus-4-6",
      taskClass: "backend_implementation",
      promptTokens: 2_000,
      completionTokens: 1_000,
      totalTokens: 3_000,
      spilloverUrgency: 0.2,
      paceRatio: 1.0,
      rescuedSpillover: false,
      estimatedAvoidedPaygUsd: 0.05,
    });
  }
}

describe("v1.7.0 Pillar 2 — Gateway /api/autopilot & Auto-Sync Integration", () => {
  it("enforces auth, fail-closed 403 admin checks, 405+Allow, strict 400 query/body validation, security headers, and full GET/PUT/POST lifecycle", async () => {
    const authToken = ["hr", "v17", "autopilot", "auth", "11111"].join("_");
    const adminToken = ["hr", "v17", "autopilot", "admin", "22222"].join("_");

    // 1. cli_only gateway (no adminToken): GET succeeds with Bearer, PUT & POST /run fail closed 403
    const cliHome = makeTempHome();
    const cliGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: cliHome,
      accounts: makePool(),
      authToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(cliGw);

    expect((await fetch(`${cliGw.url}/api/autopilot`)).status).toBe(401);
    expect((await fetch(`${cliGw.url}/api/autopilot/run`, { method: "POST" })).status).toBe(401);

    const cliGet = await fetch(`${cliGw.url}/api/autopilot`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(cliGet.status).toBe(200);
    expect(cliGet.headers.get("cache-control")).toBe("no-store");
    expect(cliGet.headers.get("x-content-type-options")).toBe("nosniff");
    const cliGetBody = (await cliGet.json()) as {
      config: AutopilotConfig;
      recommendations: Array<{ action: string }>;
      calibrationPreview: { nextOutcome: string };
    };
    expect(cliGetBody.config.autoCalibrateEnabled).toBe(false);
    expect(cliGetBody.recommendations[0]?.action).toBe("heavy_swarm_open");
    expect(cliGetBody.calibrationPreview.nextOutcome).toBe("skipped_disabled");

    const cliPutBlocked = await fetch(`${cliGw.url}/api/autopilot`, {
      method: "PUT",
      headers: { authorization: `Bearer ${authToken}`, "content-type": "application/json" },
      body: JSON.stringify({ autoCalibrateEnabled: true }),
    });
    expect(cliPutBlocked.status).toBe(403);

    const cliRunBlocked = await fetch(`${cliGw.url}/api/autopilot/run`, {
      method: "POST",
      headers: { authorization: `Bearer ${authToken}`, "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(cliRunBlocked.status).toBe(403);

    // 2. admin_token gateway
    const adminHome = makeTempHome();
    seedLedgerSamples(adminHome, 12, BASE_NOW);
    const adminGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: adminHome,
      accounts: makePool(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(adminGw);

    // Fail-closed 403 BEFORE body/query parsing
    const noAdminPlain = await fetch(`${adminGw.url}/api/autopilot`, {
      method: "PUT",
      headers: { authorization: `Bearer ${authToken}`, "content-type": "text/plain" },
      body: "NOT_JSON",
    });
    expect(noAdminPlain.status).toBe(403);

    const wrongAdminRun = await fetch(`${adminGw.url}/api/autopilot/run`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": "wrong-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(wrongAdminRun.status).toBe(403);

    // 405 + Allow + no-store + nosniff
    const delBase = await fetch(`${adminGw.url}/api/autopilot`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(delBase.status).toBe(405);
    expect(delBase.headers.get("allow")).toContain("GET");
    expect(delBase.headers.get("allow")).toContain("PUT");
    expect(delBase.headers.get("cache-control")).toBe("no-store");
    expect(delBase.headers.get("x-content-type-options")).toBe("nosniff");

    const getRun = await fetch(`${adminGw.url}/api/autopilot/run`, {
      method: "GET",
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(getRun.status).toBe(405);
    expect(getRun.headers.get("allow")).toBe("POST");
    expect(getRun.headers.get("cache-control")).toBe("no-store");
    expect(getRun.headers.get("x-content-type-options")).toBe("nosniff");

    // 400 on hostile/unknown/duplicate/malformed query strings across GET, PUT, POST
    for (const qs of [
      "?",
      "?foo=1",
      "?foo=1&FOO=2",
      "?__proto__=1",
      "?constructor=1",
      "?cwd=/tmp",
      "?homeDir=/Users/alice",
      "?%E0%A4%A=1",
      "?foo=1&&bar=2",
    ]) {
      const badGet = await fetch(`${adminGw.url}/api/autopilot${qs}`, {
        headers: { authorization: `Bearer ${authToken}` },
      });
      expect(badGet.status, `GET /api/autopilot${qs}`).toBe(400);
      expect(badGet.headers.get("cache-control")).toBe("no-store");
      expect(badGet.headers.get("x-content-type-options")).toBe("nosniff");

      const badPut = await fetch(`${adminGw.url}/api/autopilot${qs}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ autoCalibrateEnabled: true }),
      });
      expect(badPut.status, `PUT /api/autopilot${qs}`).toBe(400);

      const badRun = await fetch(`${adminGw.url}/api/autopilot/run${qs}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dryRun: true }),
      });
      expect(badRun.status, `POST /api/autopilot/run${qs}`).toBe(400);
    }

    // 400 on invalid PUT and POST bodies
    for (const badBody of [
      '{"__proto__":{"x":1}}',
      '{"unknown":true}',
      '{"cwd":"/tmp"}',
      '{"mode":"wipe"}',
      '{"minNewLedgerSamples":0}',
      '{"calibrateCooldownHours":900}',
      '{"maxAutoDriftPct":99}',
      '{"autoCalibrateEnabled":"true"}',
    ]) {
      const r = await fetch(`${adminGw.url}/api/autopilot`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
          "content-type": "application/json",
        },
        body: badBody,
      });
      expect(r.status, `PUT body ${badBody}`).toBe(400);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    }

    for (const badRunBody of [
      '{"dryRun":"yes"}',
      '{"extra":1}',
      '{"__proto__":{"x":1}}',
      '{"homeDir":"/Users/alice"}',
    ]) {
      const r = await fetch(`${adminGw.url}/api/autopilot/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
          "content-type": "application/json",
        },
        body: badRunBody,
      });
      expect(r.status, `POST /run body ${badRunBody}`).toBe(400);
    }

    // Valid PUT enables auto-calibration
    const putOk = await fetch(`${adminGw.url}/api/autopilot`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        autoCalibrateEnabled: true,
        resetAlertsEnabled: true,
        minNewLedgerSamples: 10,
        calibrateCooldownHours: 24,
        maxAutoDriftPct: 15,
      }),
    });
    expect(putOk.status).toBe(200);
    expect(putOk.headers.get("cache-control")).toBe("no-store");
    expect(putOk.headers.get("x-content-type-options")).toBe("nosniff");

    // POST /api/autopilot/run dryRun: true does NOT mutate eval-overrides.json
    const dryRes = await fetch(`${adminGw.url}/api/autopilot/run`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as AutopilotTickResult;
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.calibrationOutcome).toBe("dry_run_ready");
    expect(new HeadraceStore(adminHome).loadObservations()).toHaveLength(0);

    // POST /api/autopilot/run with empty body applies calibration
    const liveRes = await fetch(`${adminGw.url}/api/autopilot/run`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
      },
    });
    expect(liveRes.status).toBe(200);
    const liveBody = (await liveRes.json()) as AutopilotTickResult;
    expect(liveBody.dryRun).toBe(false);
    expect(liveBody.calibrationOutcome).toBe("applied");
    expect(liveBody.appliedCount).toBeGreaterThanOrEqual(1);
    expect(new HeadraceStore(adminHome).loadObservations().length).toBeGreaterThanOrEqual(1);

    // PUT mode: "reset" restores safe defaults while preserving state
    const resetRes = await fetch(`${adminGw.url}/api/autopilot`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ mode: "reset" }),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {
      config: AutopilotConfig;
      state: { lastCalibrationOutcome: string };
    };
    expect(resetBody.config.autoCalibrateEnabled).toBe(false);
    expect(resetBody.config.resetAlertsEnabled).toBe(false);
    expect(resetBody.state.lastCalibrationOutcome).toBe("applied");
  });

  it("fires autopilot hook during autoSyncNow without mutating eval weights when disabled, and enforces single-flight concurrency", async () => {
    const homeDir = makeTempHome();
    seedLedgerSamples(homeDir, 15, BASE_NOW);
    let syncStep = 0;

    const collectLocalTelemetryFn = async (): Promise<LocalTelemetrySnapshot> => {
      syncStep += 1;
      const frac = syncStep === 1 ? 0.12 : 0.96;
      const nowMs = BASE_NOW + syncStep * 5 * MINUTE_MS;
      return {
        capturedAt: new Date(nowMs).toISOString(),
        providers: [
          {
            accountId: "claude-local",
            label: "Claude Local",
            provider: "anthropic",
            adapterKind: "claude_cli",
            installed: true,
            authenticated: true,
            planTier: "claude-max",
            useHostHome: true,
            models: ["claude-opus-4-6"],
            windows: [
              {
                kind: "burst_5h",
                remainingFraction: frac,
                windowDurationMs: 5 * HOUR_MS,
                resetsAt: new Date(nowMs + 5 * HOUR_MS).toISOString(),
              },
            ],
            activeSessions: [],
            usage: [],
            advisories: [],
          },
        ],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [],
        totalEstimatedCostUsd: 0,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      };
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: homeDir,
      accounts: [],
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      collectLocalTelemetryFn,
      nowMs: () => BASE_NOW + syncStep * 5 * MINUTE_MS,
    });
    gateways.push(gw);

    await gw.autoSyncNow();
    await gw.autoSyncNow();

    const store = new HeadraceStore(homeDir);
    const doc = loadAutopilotDocument(store);
    // Disabled by default -> eval-overrides.json untouched, but snapshot baseline updated!
    expect(store.loadObservations()).toHaveLength(0);
    expect(doc.config.autoCalibrateEnabled).toBe(false);
    expect(doc.state.lastCalibrationOutcome).toBe("skipped_disabled");
    expect(doc.state.lastWindowSnapshot.length).toBeGreaterThanOrEqual(1);
    expect(doc.state.lastWindowSnapshot[0]?.remainingFraction).toBeCloseTo(0.96, 2);

    // Single-flight concurrency test on createAutopilotService
    const concHome = makeTempHome();
    const concStore = new HeadraceStore(concHome);
    concStore.initDirs();
    seedLedgerSamples(concHome, 12, BASE_NOW);
    const svc = createAutopilotService({
      store: concStore,
      getAccounts: () => makePool(BASE_NOW, 0.9),
      homeDir: concHome,
      nowMs: () => BASE_NOW,
    });

    const accounts = makePool(BASE_NOW, 0.9);
    const [r1, r2, r3] = await Promise.all([
      svc.onAutoSyncTick(accounts, BASE_NOW),
      svc.onAutoSyncTick(accounts, BASE_NOW),
      svc.onAutoSyncTick(accounts, BASE_NOW),
    ]);
    // Concurrent autoSync ticks coalesce onto the exact same single-flight tick result
    expect(r1).toEqual(r2);
    expect(r2).toEqual(r3);
    expect(r1.calibrationOutcome).toBe("skipped_disabled");
    expect(concStore.loadObservations()).toHaveLength(0);
  });

  it("rejects mode 'reset' with extra config fields (400), supports mode 'replace' round-trip, and executes opted-in autoSyncNow() ticks", async () => {
    const authToken = ["hr", "v17", "ap", "auth", "55555"].join("_");
    const adminToken = ["hr", "v17", "ap", "admin", "66666"].join("_");
    const homeDir = makeTempHome();
    seedLedgerSamples(homeDir, 12, BASE_NOW);

    let syncStep = 0;
    const collectLocalTelemetryFn = async (): Promise<LocalTelemetrySnapshot> => {
      syncStep += 1;
      const frac = syncStep === 1 ? 0.12 : 0.96;
      const nowMs = BASE_NOW + syncStep * 5 * MINUTE_MS;
      return {
        capturedAt: new Date(nowMs).toISOString(),
        providers: [
          {
            accountId: "claude-local",
            label: "Claude Local",
            provider: "anthropic",
            adapterKind: "claude_cli",
            installed: true,
            authenticated: true,
            planTier: "claude-max",
            useHostHome: true,
            models: ["claude-opus-4-6"],
            windows: [
              {
                kind: "burst_5h",
                remainingFraction: frac,
                windowDurationMs: 5 * HOUR_MS,
                resetsAt: new Date(nowMs + 5 * HOUR_MS).toISOString(),
              },
            ],
            activeSessions: [],
            usage: [],
            advisories: [],
          },
        ],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [],
        totalEstimatedCostUsd: 0,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      };
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: homeDir,
      accounts: [],
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      collectLocalTelemetryFn,
      nowMs: () => BASE_NOW + syncStep * 5 * MINUTE_MS,
    });
    gateways.push(gw);

    // 1. Reject mode: "reset" combined with extra config fields with 400
    const badReset = await fetch(`${gw.url}/api/autopilot`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ mode: "reset", autoCalibrateEnabled: true }),
    });
    expect(badReset.status).toBe(400);
    expect(badReset.headers.get("cache-control")).toBe("no-store");
    expect(badReset.headers.get("x-content-type-options")).toBe("nosniff");

    // 2. mode: "replace" round-trip resets unspecified fields back to safe defaults
    const mergePut = await fetch(`${gw.url}/api/autopilot`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mode: "merge",
        autoCalibrateEnabled: true,
        resetAlertsEnabled: true,
        minNewLedgerSamples: 25,
        calibrateCooldownHours: 12,
        maxAutoDriftPct: 20,
      }),
    });
    expect(mergePut.status).toBe(200);

    const replacePut = await fetch(`${gw.url}/api/autopilot`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mode: "replace",
        autoCalibrateEnabled: true,
        minNewLedgerSamples: 8,
      }),
    });
    expect(replacePut.status).toBe(200);
    const replaceBody = (await replacePut.json()) as { config: AutopilotConfig };
    expect(replaceBody.config.autoCalibrateEnabled).toBe(true);
    expect(replaceBody.config.minNewLedgerSamples).toBe(8);
    expect(replaceBody.config.resetAlertsEnabled).toBe(false);
    expect(replaceBody.config.calibrateCooldownHours).toBe(24);
    expect(replaceBody.config.maxAutoDriftPct).toBe(15);

    const verifyGet = await fetch(`${gw.url}/api/autopilot`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(verifyGet.status).toBe(200);
    const verifyBody = (await verifyGet.json()) as { config: AutopilotConfig };
    expect(verifyBody.config).toEqual(replaceBody.config);

    // 3. Opted-in autoSyncNow() tick applies calibration on tick 1 and records reset alert + cooldown on tick 2
    const store = new HeadraceStore(homeDir);
    await saveAutopilotConfig(
      store,
      {
        autoCalibrateEnabled: true,
        resetAlertsEnabled: true,
        minNewLedgerSamples: 10,
        calibrateCooldownHours: 24,
        maxAutoDriftPct: 15,
      },
      { nowMs: BASE_NOW },
    );

    await gw.autoSyncNow();
    const afterTick1 = loadAutopilotDocument(store);
    expect(afterTick1.state.lastCalibrationOutcome).toBe("applied");
    expect(afterTick1.state.lastCalibrationAppliedCount).toBeGreaterThanOrEqual(1);
    expect(store.loadObservations().length).toBeGreaterThanOrEqual(1);

    await gw.autoSyncNow();
    const afterTick2 = loadAutopilotDocument(store);
    expect(afterTick2.state.lastCalibrationOutcome).toBe("skipped_cooldown");
    expect(afterTick2.state.recentResetTransitions).toHaveLength(1);
    expect(afterTick2.state.recentResetTransitions[0]?.reason).toBe("threshold_recovery_jump");
  });
});
