import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AccountRecord,
  AutopilotValidationError,
  type AutopilotWindowSnapshotEntry,
  DEFAULT_AUTOPILOT_CONFIG,
  HeadraceStore,
  type SpilloverLedgerEntry,
  type SwarmRunRecord,
  applyStoreCalibration,
  buildResetWindowRecommendations,
  captureQuotaWindowSnapshot,
  computeStoreCalibration,
  detectQuotaResetTransitions,
  evaluateAutopilotTick,
  formatAutopilotStatus,
  loadAutopilotDocument,
  projectSafeAutopilotCalibrationPreview,
  projectSafeAutopilotResult,
  resetAutopilotConfig,
  saveAutopilotConfig,
  scrubAutopilotText,
  validateAutopilotConfig,
  withVaultLock,
} from "../src/index.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const BASE_NOW = Date.parse("2026-12-29T18:00:00.000Z");

const tempDirs: string[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v17-autopilot-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSubscriptionAccount(opts: {
  id: string;
  label: string;
  provider?: AccountRecord["provider"];
  health?: AccountRecord["health"];
  billingKind?: AccountRecord["billingKind"];
  windows: AccountRecord["quota"]["windows"];
}): AccountRecord {
  return {
    id: opts.id,
    label: opts.label,
    provider: opts.provider ?? "anthropic",
    planName: "claude-max-20x",
    billingKind: opts.billingKind ?? "subscription",
    models: ["claude-opus-4-6", "claude-sonnet-4-6"],
    maxConcurrency: 4,
    activeTasks: 0,
    zeroDataRetention: true,
    allowedTrustTiers: ["public", "private"],
    health: opts.health ?? "healthy",
    reliabilityScore: 0.99,
    quota: {
      capturedAt: new Date(BASE_NOW).toISOString(),
      source: "local_telemetry",
      windows: opts.windows,
    },
  };
}

function appendSyntheticLedgerSamples(
  store: HeadraceStore,
  count: number,
  opts?: {
    modelId?: string;
    taskClass?: SpilloverLedgerEntry["taskClass"];
    nowMs?: number;
  },
): void {
  const nowMs = opts?.nowMs ?? BASE_NOW;
  const modelId = opts?.modelId ?? "claude-opus-4-6";
  const taskClass = opts?.taskClass ?? "backend_implementation";
  for (let i = 0; i < count; i += 1) {
    store.appendLedgerEntry({
      timestamp: new Date(nowMs - (count - i) * MINUTE_MS).toISOString(),
      accountId: "claude-1",
      accountLabel: "Claude Max #1",
      provider: "anthropic",
      billingKind: "subscription",
      modelId,
      taskClass,
      promptTokens: 2_000,
      completionTokens: 1_000,
      totalTokens: 3_000,
      spilloverUrgency: 0.3,
      paceRatio: 1.0,
      rescuedSpillover: false,
      estimatedAvoidedPaygUsd: 0.05,
    });
  }
}

function seedFailingSwarmRuns(store: HeadraceStore, count: number, nowMs = BASE_NOW): void {
  for (let i = 0; i < count; i += 1) {
    const ts = new Date(nowMs - (count - i) * 2 * MINUTE_MS).toISOString();
    const run: SwarmRunRecord = {
      schemaVersion: 1,
      swarmId: `swarm-drift-${i}`,
      goal: "synthetic drift test",
      topology: "fanout",
      status: "failed",
      preset: "balanced",
      createdAt: ts,
      updatedAt: ts,
      completedAt: ts,
      spec: {
        goal: "synthetic drift test",
        topology: "fanout",
        preset: "balanced",
        workers: [
          {
            id: "w1",
            role: "implementer",
            title: "Synthetic worker",
            taskClass: "backend_implementation",
            prompt: "test",
          },
        ],
      },
      results: [
        {
          workerId: "w1",
          role: "implementer",
          title: "Synthetic worker",
          status: "failed",
          attempts: 1,
          modelId: "claude-opus-4-6",
          accountId: "claude-1",
          provider: "anthropic",
          durationMs: 1_200,
          completedAt: ts,
          error: "synthetic failure",
        },
      ],
      events: [],
    };
    store.saveSwarmRun(run);
  }
}

describe("v1.7.0 Pillar 2 — Core Quota-Reset Autopilot & Auto-Calibration", () => {
  it("enforces safe opt-in defaults and strict schema validation", () => {
    expect(DEFAULT_AUTOPILOT_CONFIG).toEqual({
      schemaVersion: 1,
      autoCalibrateEnabled: false,
      resetAlertsEnabled: false,
      minNewLedgerSamples: 10,
      calibrateCooldownHours: 24,
      maxAutoDriftPct: 15,
    });

    const merged = validateAutopilotConfig(
      {
        autoCalibrateEnabled: true,
        resetAlertsEnabled: true,
        minNewLedgerSamples: 25,
        calibrateCooldownHours: 12,
        maxAutoDriftPct: 12.5,
      },
      { mode: "merge", nowMs: BASE_NOW },
    );
    expect(merged).toEqual({
      schemaVersion: 1,
      autoCalibrateEnabled: true,
      resetAlertsEnabled: true,
      minNewLedgerSamples: 25,
      calibrateCooldownHours: 12,
      maxAutoDriftPct: 12.5,
      updatedAt: new Date(BASE_NOW).toISOString(),
    });

    // Reject non-plain objects, unknown keys, prototype keys, host-path keys, and bad ranges
    for (const invalid of [
      null,
      [],
      "bad",
      { extraField: true },
      JSON.parse('{"__proto__":{"polluted":true}}'),
      { constructor: {} },
      { prototype: {} },
      { cwd: "/tmp" },
      { homeDir: "/Users/alice" },
      { schemaVersion: 2 },
      { autoCalibrateEnabled: "yes" },
      { resetAlertsEnabled: 1 },
      { minNewLedgerSamples: 0 },
      { minNewLedgerSamples: 1001 },
      { minNewLedgerSamples: 10.5 },
      { calibrateCooldownHours: 0 },
      { calibrateCooldownHours: 721 },
      { calibrateCooldownHours: 1.5 },
      { maxAutoDriftPct: 0.9 },
      { maxAutoDriftPct: 50.1 },
      { maxAutoDriftPct: Number.NaN },
      { maxAutoDriftPct: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => validateAutopilotConfig(invalid)).toThrow(AutopilotValidationError);
    }
  });

  it("persists autopilot.json atomically at 0600, recovers from corrupt JSON, and refuses symlinks before locking", async () => {
    const store = makeTempStore();
    expect(loadAutopilotDocument(store).config).toEqual(DEFAULT_AUTOPILOT_CONFIG);

    const saved = await saveAutopilotConfig(
      store,
      { autoCalibrateEnabled: true, minNewLedgerSamples: 15, maxAutoDriftPct: 20 },
      { mode: "merge", nowMs: BASE_NOW },
    );
    expect(saved.config.autoCalibrateEnabled).toBe(true);
    expect(saved.config.minNewLedgerSamples).toBe(15);
    expect(saved.config.maxAutoDriftPct).toBe(20);
    expect(saved.config.calibrateCooldownHours).toBe(24);

    const stat = fs.lstatSync(store.autopilotPath);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(store.homeDir).filter((f) => f.includes(".tmp."))).toHaveLength(0);

    // Corrupt JSON recovers safely to opt-in defaults
    fs.writeFileSync(store.autopilotPath, "{corrupt json", { mode: 0o600 });
    const recovered = loadAutopilotDocument(store);
    expect(recovered.config).toEqual(DEFAULT_AUTOPILOT_CONFIG);
    expect(recovered.state.lastCalibrationOutcome).toBe("never");

    // Reset persists defaults atomically
    await saveAutopilotConfig(
      store,
      { autoCalibrateEnabled: true, resetAlertsEnabled: true },
      { nowMs: BASE_NOW },
    );
    const resetDoc = await resetAutopilotConfig(store, BASE_NOW + 1_000);
    expect(resetDoc.config.autoCalibrateEnabled).toBe(false);
    expect(resetDoc.config.resetAlertsEnabled).toBe(false);
    expect(loadAutopilotDocument(store).config.autoCalibrateEnabled).toBe(false);

    // Symlinked autopilot.json MUST throw BEFORE acquiring lock
    const outside = path.join(store.homeDir, "outside.json");
    fs.writeFileSync(outside, "{}", { mode: 0o600 });
    fs.unlinkSync(store.autopilotPath);
    fs.symlinkSync(outside, store.autopilotPath);
    expect(() => loadAutopilotDocument(store)).toThrow(/symlink/i);
    await expect(saveAutopilotConfig(store, { autoCalibrateEnabled: true })).rejects.toThrow(
      /symlink/i,
    );
    expect(fs.existsSync(path.join(store.locksDir, "autopilot.lock"))).toBe(false);

    // Symlinked homeDir MUST throw BEFORE acquiring lock
    const realHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v17-real-"));
    tempDirs.push(realHome);
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v17-link-"));
    tempDirs.push(linkParent);
    const linkedHome = path.join(linkParent, "linked-home");
    fs.symlinkSync(realHome, linkedHome);
    const symlinkStore = new HeadraceStore(linkedHome);
    expect(() => loadAutopilotDocument(symlinkStore)).toThrow(/symlink/i);
    await expect(saveAutopilotConfig(symlinkStore, { autoCalibrateEnabled: true })).rejects.toThrow(
      /symlink/i,
    );
  });

  it("detects both quota-reset transition rules (threshold_recovery_jump and reset_window_advanced) and builds prioritized recommendations", () => {
    const prevAccounts = [
      makeSubscriptionAccount({
        id: "claude-1",
        label: "Claude Max #1",
        provider: "anthropic",
        health: "throttled_burst",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.12,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(BASE_NOW + 45 * MINUTE_MS).toISOString(),
          },
        ],
      }),
      makeSubscriptionAccount({
        id: "antigravity-1",
        label: "Antigravity Dual",
        provider: "antigravity",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.48,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(BASE_NOW + 1 * HOUR_MS).toISOString(),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.55,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(BASE_NOW + 1 * HOUR_MS).toISOString(),
          },
        ],
      }),
    ];

    const prevSnap = captureQuotaWindowSnapshot(prevAccounts, BASE_NOW);
    expect(prevSnap).toHaveLength(3);

    const nextNow = BASE_NOW + 50 * MINUTE_MS;
    const nextAccounts = [
      // Rule 1: <30% -> >=85% (threshold_recovery_jump)
      makeSubscriptionAccount({
        id: "claude-1",
        label: "Claude Max #1",
        provider: "anthropic",
        health: "healthy",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.96,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(nextNow + 5 * HOUR_MS).toISOString(),
          },
        ],
      }),
      // Rule 2 on gemini: resetsAt +7d (>=30m) AND +0.27 (>=+0.20) AND 0.75 (>=0.70)
      // Non-trigger on 3p: +0.10 (<0.20)
      makeSubscriptionAccount({
        id: "antigravity-1",
        label: "Antigravity Dual",
        provider: "antigravity",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.75,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(BASE_NOW + 7 * DAY_MS + HOUR_MS).toISOString(),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(BASE_NOW + 7 * DAY_MS + HOUR_MS).toISOString(),
          },
        ],
      }),
      // Low remaining with reset in 35m -> wait_for_reset
      makeSubscriptionAccount({
        id: "codex-1",
        label: "Codex Pro",
        provider: "openai",
        health: "throttled_burst",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.08,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(nextNow + 35 * MINUTE_MS).toISOString(),
          },
        ],
      }),
    ];

    const nextSnap = captureQuotaWindowSnapshot(nextAccounts, nextNow);
    const transitions = detectQuotaResetTransitions(prevSnap, nextSnap, { nowMs: nextNow });
    expect(transitions).toHaveLength(2);

    const claudeTransition = transitions.find((t) => t.accountId === "claude-1");
    expect(claudeTransition?.reason).toBe("threshold_recovery_jump");
    expect(claudeTransition?.previousRemainingPct).toBe(12);
    expect(claudeTransition?.currentRemainingPct).toBe(96);
    expect(claudeTransition?.recommendation).toBe(
      "Heavy swarm window open now on anthropic (Claude Max #1).",
    );

    const geminiTransition = transitions.find(
      (t) => t.accountId === "antigravity-1" && t.poolId === "gemini",
    );
    expect(geminiTransition?.reason).toBe("reset_window_advanced");
    expect(geminiTransition?.recommendation).toContain("Heavy swarm window open now");

    const recs = buildResetWindowRecommendations(nextAccounts, transitions, nextNow);
    expect(recs[0]?.action).toBe("heavy_swarm_open");
    expect(recs[0]?.message).toBe("Heavy swarm window open now on anthropic (Claude Max #1).");
    const geminiRec = recs.find((r) => r.accountId === "antigravity-1" && r.poolId === "gemini");
    expect(geminiRec?.action).toBe("heavy_swarm_open");

    const waitRec = recs.find((r) => r.accountId === "codex-1");
    expect(waitRec?.action).toBe("wait_for_reset");
    expect(waitRec?.waitMinutes).toBe(35);
    expect(waitRec?.message).toBe("Wait 35m for openai burst_5h reset (Codex Pro).");

    const normalRec = recs.find((r) => r.accountId === "antigravity-1" && r.poolId === "3p");
    expect(normalRec?.action).toBe("normal");
    // Priority ordering: heavy_swarm_open before wait_for_reset before normal
    const actions = recs.map((r) => r.action);
    expect(actions.indexOf("heavy_swarm_open")).toBeLessThan(actions.indexOf("wait_for_reset"));
    expect(actions.indexOf("wait_for_reset")).toBeLessThan(actions.indexOf("normal"));
  });

  it("enforces all 7 evaluateAutopilotTick calibration outcomes including fail-closed drift guard, dry-run zero writes, applied audit trail, and cooldown", async () => {
    const store = makeTempStore();
    const lowAccounts = [
      makeSubscriptionAccount({
        id: "claude-1",
        label: "Claude Max #1",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.1,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(BASE_NOW + 30 * MINUTE_MS).toISOString(),
          },
        ],
      }),
    ];

    // 1. skipped_disabled (opt-in default): still updates lastWindowSnapshot, does not append alerts
    const t1 = await evaluateAutopilotTick(store, lowAccounts, { nowMs: BASE_NOW });
    expect(t1.calibrationOutcome).toBe("skipped_disabled");
    expect(t1.appliedCount).toBe(0);
    expect(t1.state.lastWindowSnapshot).toHaveLength(1);
    expect(store.loadObservations()).toHaveLength(0);

    // Enable autoCalibrate & resetAlerts
    await saveAutopilotConfig(
      store,
      {
        autoCalibrateEnabled: true,
        resetAlertsEnabled: true,
        minNewLedgerSamples: 10,
        calibrateCooldownHours: 24,
        maxAutoDriftPct: 15,
      },
      { nowMs: BASE_NOW + 1_000 },
    );

    // 2. skipped_insufficient_samples (only 4 ledger entries < 10)
    appendSyntheticLedgerSamples(store, 4, { nowMs: BASE_NOW + 2_000 });
    const highAccounts = [
      makeSubscriptionAccount({
        id: "claude-1",
        label: "Claude Max #1",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.95,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(BASE_NOW + 5 * HOUR_MS).toISOString(),
          },
        ],
      }),
    ];
    const t2 = await evaluateAutopilotTick(store, highAccounts, { nowMs: BASE_NOW + 3_000 });
    expect(t2.calibrationOutcome).toBe("skipped_insufficient_samples");
    expect(t2.newLedgerSamples).toBe(4);
    expect(t2.resetTransitions).toHaveLength(1);
    expect(t2.state.recentResetTransitions).toHaveLength(1);

    // 3. skipped_no_updates: 10 ledger entries spread across unique models (<3 samples each -> 0 eligible pairs)
    const noUpdatesStore = makeTempStore();
    await saveAutopilotConfig(
      noUpdatesStore,
      { autoCalibrateEnabled: true, minNewLedgerSamples: 5 },
      { nowMs: BASE_NOW },
    );
    for (let i = 0; i < 6; i += 1) {
      appendSyntheticLedgerSamples(noUpdatesStore, 1, {
        modelId: `unique-model-${i}`,
        nowMs: BASE_NOW + i * 1_000,
      });
    }
    const tNoUpdates = await evaluateAutopilotTick(noUpdatesStore, highAccounts, {
      nowMs: BASE_NOW + 10_000,
    });
    expect(tNoUpdates.calibrationOutcome).toBe("skipped_no_updates");
    expect(noUpdatesStore.loadObservations()).toHaveLength(0);

    // 4. skipped_drift_guard (fail-closed): 10 failed swarm runs push claude-opus-4-6 drift >> 15%
    const driftStore = makeTempStore();
    await saveAutopilotConfig(
      driftStore,
      {
        autoCalibrateEnabled: true,
        minNewLedgerSamples: 5,
        maxAutoDriftPct: 15,
      },
      { nowMs: BASE_NOW },
    );
    appendSyntheticLedgerSamples(driftStore, 5, {
      modelId: "gpt-5.4",
      nowMs: BASE_NOW + 1_000,
    });
    seedFailingSwarmRuns(driftStore, 12, BASE_NOW + 2_000);
    const tDrift = await evaluateAutopilotTick(driftStore, highAccounts, {
      nowMs: BASE_NOW + 5_000,
    });
    expect(tDrift.calibrationOutcome).toBe("skipped_drift_guard");
    expect(tDrift.appliedCount).toBe(0);
    expect(tDrift.state.lastDriftBlockedPairs).toBeGreaterThanOrEqual(1);
    expect(tDrift.maxObservedDriftPct).toBeGreaterThan(15);
    expect(driftStore.loadObservations()).toHaveLength(0);
    expect(driftStore.readRecentAudit(20).filter((a) => a.kind === "autopilot")).toHaveLength(0);

    // 5. dry_run_ready: ZERO writes to autopilot.json, eval-overrides.json, or audit.ndjson
    appendSyntheticLedgerSamples(store, 8, { nowMs: BASE_NOW + 5_000 }); // total 12 >= 10
    const beforeAutopilotRaw = fs.readFileSync(store.autopilotPath, "utf8");
    const tDry = await evaluateAutopilotTick(store, highAccounts, {
      dryRun: true,
      nowMs: BASE_NOW + 10_000,
    });
    expect(tDry.dryRun).toBe(true);
    expect(tDry.calibrationOutcome).toBe("dry_run_ready");
    expect(tDry.appliedCount).toBe(0);
    expect(fs.readFileSync(store.autopilotPath, "utf8")).toBe(beforeAutopilotRaw);
    expect(store.loadObservations()).toHaveLength(0);
    expect(store.readRecentAudit(20).filter((a) => a.kind === "autopilot")).toHaveLength(0);

    // 6. applied: updates eval-overrides.json, writes "autopilot" audit entry, updates state
    const tApplied = await evaluateAutopilotTick(store, highAccounts, {
      dryRun: false,
      nowMs: BASE_NOW + 15_000,
    });
    expect(tApplied.calibrationOutcome).toBe("applied");
    expect(tApplied.appliedCount).toBeGreaterThanOrEqual(1);
    expect(tApplied.state.lastCalibratedAt).toBe(new Date(BASE_NOW + 15_000).toISOString());
    expect(tApplied.state.lastCalibratedLedgerCount).toBe(12);
    expect(store.loadObservations().length).toBeGreaterThanOrEqual(1);
    const autopilotAudits = store.readRecentAudit(20).filter((a) => a.kind === "autopilot");
    expect(autopilotAudits).toHaveLength(1);
    expect(autopilotAudits[0]?.payload.outcome).toBe("applied");

    // 7. skipped_cooldown: within 24h cooldown window even if more ledger samples arrive
    appendSyntheticLedgerSamples(store, 15, { nowMs: BASE_NOW + 2 * HOUR_MS });
    const tCooldown = await evaluateAutopilotTick(store, highAccounts, {
      nowMs: BASE_NOW + 2 * HOUR_MS + 1_000,
    });
    expect(tCooldown.calibrationOutcome).toBe("skipped_cooldown");
    expect(tCooldown.appliedCount).toBe(0);
  });

  it("scrubs secrets, emails, host paths, OS username, and 7-bit + 8-bit C1 ANSI sequences across outputs and formatter", async () => {
    const store = makeTempStore();
    const synthGlpat = ["glpat", "SyntheticTest12345678"].join("-");
    const synthGhp = ["ghp", "SyntheticTest123456789012"].join("_");
    const synthSk = ["sk", "ant", "SyntheticTest123456789012"].join("-");
    const synthHr = ["hr", "SyntheticGatewayToken123456"].join("_");
    const hostUser = (() => {
      try {
        return os.userInfo().username;
      } catch {
        return "alicehost";
      }
    })();

    const hostileLabel = [
      "\u001b[31m\u009b31m\u001b]0;evil-title\u0007\u009d0;c1-osc\u009c\u001bPdcs-payload\u001b\\\u0090c1-dcs\u009c",
      `Claude alice@corp.com ${synthGlpat} ${synthGhp} ${synthSk} ${synthHr} `,
      "/Users/alice/secret C:\\Users\\alice\\tok file:///Users/alice/k ",
      `acct_99887766 550e8400-e29b-41d4-a716-446655440000 ${hostUser}`,
    ].join("");

    const hostileAccount = makeSubscriptionAccount({
      id: `claude-${synthSk}`,
      label: hostileLabel,
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.92,
          windowDurationMs: 5 * HOUR_MS,
          resetsAt: new Date(BASE_NOW + 4 * HOUR_MS).toISOString(),
        },
      ],
    });

    const tick = await evaluateAutopilotTick(store, [hostileAccount], {
      dryRun: true,
      nowMs: BASE_NOW,
      homeDir: "/Users/alice",
    });
    const projected = projectSafeAutopilotResult(tick, "/Users/alice");
    const formatted = formatAutopilotStatus(projected, "/Users/alice");
    const combined = `${JSON.stringify(projected)}\n${formatted}`;

    expect(combined).not.toContain("alice@corp.com");
    expect(combined).not.toContain(synthGlpat);
    expect(combined).not.toContain(synthGhp);
    expect(combined).not.toContain(synthSk);
    expect(combined).not.toContain(synthHr);
    expect(combined).not.toContain("/Users/alice");
    expect(combined).not.toContain("C:\\Users\\alice");
    expect(combined).not.toContain("acct_99887766");
    expect(combined).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(combined).not.toContain("evil-title");
    expect(combined).not.toContain("c1-osc");
    expect(combined).not.toContain("dcs-payload");
    expect(combined).not.toContain("c1-dcs");
    // Zero 7-bit ESC or 8-bit C1 control chars
    for (let i = 0; i < formatted.length; i += 1) {
      const code = formatted.charCodeAt(i);
      expect(code).not.toBe(0x1b);
      expect(code < 0x80 || code > 0x9f).toBe(true);
    }

    const customUserScrub = scrubAutopilotText(
      `Account owned by ${hostUser} in /Users/alice/work`,
      "/Users/alice",
    );
    expect(customUserScrub).not.toContain("/Users/alice");
    if (hostUser.length >= 3 && hostUser.toLowerCase() !== "root") {
      expect(customUserScrub.toLowerCase()).not.toContain(hostUser.toLowerCase());
    }

    // Verify 128-entry snapshot cap
    const manyWindows: AutopilotWindowSnapshotEntry[] = captureQuotaWindowSnapshot(
      Array.from({ length: 150 }, (_, idx) =>
        makeSubscriptionAccount({
          id: `acc-${idx}`,
          label: `Acc ${idx}`,
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.5,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
            },
          ],
        }),
      ),
      BASE_NOW,
    );
    expect(manyWindows).toHaveLength(128);
  });

  it("closes TOCTOU drift-guard bypass inside the eval-observations lock for applyStoreCalibration and evaluateAutopilotTick", async () => {
    // 1. Direct concurrent applyStoreCalibration TOCTOU test
    const directStore = makeTempStore();
    appendSyntheticLedgerSamples(directStore, 12, {
      modelId: "claude-opus-4-6",
      taskClass: "backend_implementation",
      nowMs: BASE_NOW,
    });

    // Before the race, drift from prior is tiny (< 10%).
    const preRaceReport = computeStoreCalibration(directStore, { nowMs: BASE_NOW });
    const preEntry = preRaceReport.entries.find(
      (e) => e.modelId === "claude-opus-4-6" && e.taskClass === "backend_implementation",
    );
    expect(preEntry?.eligible).toBe(true);
    expect(Math.abs(preEntry?.deltaFromCurrent ?? 0) * 100).toBeLessThan(10);

    const conflictingOverrides = [
      {
        modelId: "claude-opus-4-6",
        taskClass: "backend_implementation" as const,
        trials: 40,
        successes: 0,
        updatedAt: new Date(BASE_NOW).toISOString(),
      },
    ];

    let pendingApply: ReturnType<typeof applyStoreCalibration> | undefined;
    await withVaultLock(directStore.locksDir, "eval-observations", async () => {
      // Kick off applyStoreCalibration while the lock is held; it waits on "eval-observations".
      pendingApply = applyStoreCalibration(directStore, {
        mode: "merge",
        dryRun: false,
        nowMs: BASE_NOW,
        maxAutoDriftPct: 10,
      });
      // Concurrent writer mutates eval-overrides.json before releasing the lock.
      directStore.saveObservations(conflictingOverrides);
    });

    const lockedRes = await pendingApply;
    expect(lockedRes).toBeDefined();
    expect(lockedRes?.applied).toBe(false);
    expect(lockedRes?.blockedByDriftGuard).toBe(true);
    expect(lockedRes?.appliedCount).toBe(0);
    expect(lockedRes?.driftBlockedPairs).toBe(1);
    expect(lockedRes?.maxObservedDriftPct).toBeGreaterThan(50);
    // eval-overrides.json MUST NOT be overwritten and NO calibrate audit written.
    expect(directStore.loadObservations()).toEqual(conflictingOverrides);
    expect(directStore.readRecentAudit(10).filter((a) => a.kind === "calibrate")).toHaveLength(0);

    // 2. End-to-end evaluateAutopilotTick TOCTOU test:
    // Gate check sees empty eval-overrides.json and decides to apply, then concurrent writer
    // mutates eval-overrides.json under "eval-observations" before applyStoreCalibration acquires it.
    const tickStore = makeTempStore();
    await saveAutopilotConfig(
      tickStore,
      {
        autoCalibrateEnabled: true,
        minNewLedgerSamples: 5,
        maxAutoDriftPct: 10,
      },
      { nowMs: BASE_NOW },
    );
    appendSyntheticLedgerSamples(tickStore, 12, {
      modelId: "claude-opus-4-6",
      taskClass: "backend_implementation",
      nowMs: BASE_NOW,
    });

    const origLoadObservations = tickStore.loadObservations.bind(tickStore);
    let gateReadCalls = 0;
    let resolveGateRead: (() => void) | undefined;
    const gateReadDone = new Promise<void>((resolve) => {
      resolveGateRead = resolve;
    });
    tickStore.loadObservations = () => {
      const obs = origLoadObservations();
      gateReadCalls += 1;
      if (gateReadCalls === 1) {
        tickStore.loadObservations = origLoadObservations;
        resolveGateRead?.();
      }
      return obs;
    };

    const accounts = [
      makeSubscriptionAccount({
        id: "claude-1",
        label: "Claude Max #1",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.9,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(BASE_NOW + 4 * HOUR_MS).toISOString(),
          },
        ],
      }),
    ];

    let pendingTick: ReturnType<typeof evaluateAutopilotTick> | undefined;
    await withVaultLock(tickStore.locksDir, "eval-observations", async () => {
      pendingTick = evaluateAutopilotTick(tickStore, accounts, { nowMs: BASE_NOW + 1_000 });
      await gateReadDone;
      // Inject high-drift overrides after gate passed, before applyStoreCalibration gets lock.
      tickStore.saveObservations(conflictingOverrides);
    });

    const tickRes = await pendingTick;
    expect(tickRes).toBeDefined();
    expect(tickRes?.calibrationOutcome).toBe("skipped_drift_guard");
    expect(tickRes?.appliedCount).toBe(0);
    expect(tickRes?.driftBlockedPairs).toBe(1);
    expect(tickRes?.maxObservedDriftPct).toBeGreaterThan(50);
    expect(tickRes?.state.lastCalibrationOutcome).toBe("skipped_drift_guard");
    expect(tickRes?.state.lastDriftBlockedPairs).toBe(1);
    expect(tickRes?.state.lastCalibratedAt).toBeNull();
    expect(tickRes?.state.lastCalibratedLedgerCount).toBe(0);
    expect(tickStore.loadObservations()).toEqual(conflictingOverrides);
    expect(tickStore.readRecentAudit(20).filter((a) => a.kind === "autopilot")).toHaveLength(0);
    expect(tickStore.readRecentAudit(20).filter((a) => a.kind === "calibrate")).toHaveLength(0);
  });

  it("guards detectQuotaResetTransitions against NaN fractions, invalid resetsAt, and backward clock skew, and aligns HEADRACE_TOKEN_REGEX", () => {
    const validPrevReset = new Date(BASE_NOW + 30 * MINUTE_MS).toISOString();
    const validNextReset = new Date(BASE_NOW + 5 * HOUR_MS).toISOString();
    const baseEntry: AutopilotWindowSnapshotEntry = {
      key: "claude-1:default:burst_5h",
      accountId: "claude-1",
      label: "Claude Max #1",
      provider: "anthropic",
      kind: "burst_5h",
      remainingFraction: 0.1,
      resetsAt: validPrevReset,
      capturedAt: new Date(BASE_NOW).toISOString(),
    };

    // 1. NaN / non-finite remainingFraction MUST be skipped (never clamped NaN -> 0)
    expect(
      detectQuotaResetTransitions(
        [{ ...baseEntry, remainingFraction: Number.NaN }],
        [
          {
            ...baseEntry,
            remainingFraction: 0.95,
            resetsAt: validNextReset,
            capturedAt: new Date(BASE_NOW + 5 * MINUTE_MS).toISOString(),
          },
        ],
        { nowMs: BASE_NOW + 5 * MINUTE_MS },
      ),
    ).toEqual([]);

    expect(
      detectQuotaResetTransitions(
        [baseEntry],
        [
          {
            ...baseEntry,
            remainingFraction: Number.POSITIVE_INFINITY,
            resetsAt: validNextReset,
            capturedAt: new Date(BASE_NOW + 5 * MINUTE_MS).toISOString(),
          },
        ],
        { nowMs: BASE_NOW + 5 * MINUTE_MS },
      ),
    ).toEqual([]);

    // 2. Backward capturedAt clock skew MUST be skipped
    expect(
      detectQuotaResetTransitions(
        [{ ...baseEntry, capturedAt: new Date(BASE_NOW + 30 * MINUTE_MS).toISOString() }],
        [
          {
            ...baseEntry,
            remainingFraction: 0.96,
            resetsAt: validNextReset,
            capturedAt: new Date(BASE_NOW).toISOString(),
          },
        ],
        { nowMs: BASE_NOW + 35 * MINUTE_MS },
      ),
    ).toEqual([]);

    // 3. Invalid / hostile resetsAt MUST be omitted instead of leaking raw strings
    expect(
      detectQuotaResetTransitions(
        [{ ...baseEntry, resetsAt: "\u001b[31malice@corp.com /Users/alice/secret" }],
        [
          {
            ...baseEntry,
            remainingFraction: 0.96,
            resetsAt: validNextReset,
            capturedAt: new Date(BASE_NOW + 5 * MINUTE_MS).toISOString(),
          },
        ],
        { nowMs: BASE_NOW + 5 * MINUTE_MS },
      ),
    ).toEqual([]);

    // 4. Short 6-char dotted Headrace gateway tokens match aligned HEADRACE_TOKEN_REGEX
    const shortHr = ["hr", "ab.123"].join("_");
    const shortHrgw = ["hrgw", "xy.987"].join("_");
    const scrubbed = scrubAutopilotText(`Auth failed with ${shortHr} and ${shortHrgw}`);
    expect(scrubbed).not.toContain(shortHr);
    expect(scrubbed).not.toContain(shortHrgw);
  });

  it("whitelists and scrubs calibrationPreview via projectSafeAutopilotCalibrationPreview", () => {
    expect(projectSafeAutopilotCalibrationPreview(null)).toBeUndefined();
    expect(projectSafeAutopilotCalibrationPreview(undefined)).toBeUndefined();
    expect(projectSafeAutopilotCalibrationPreview([])).toBeUndefined();
    expect(projectSafeAutopilotCalibrationPreview("raw-string")).toBeUndefined();
    expect(
      projectSafeAutopilotCalibrationPreview({
        nextOutcome: "\u001b[31malice@corp.com",
        totalLedgerEntries: 10,
      }),
    ).toBeUndefined();

    const synthToken = ["sk", "ant", "SyntheticPreviewTest123456"].join("-");
    const hostile = JSON.parse(
      JSON.stringify({
        totalLedgerEntries: 18,
        newLedgerSamples: 12,
        minNewLedgerSamples: 10,
        eligiblePairs: 3,
        proposedUpdates: 2,
        maxObservedDriftPct: 7.456,
        driftBlockedPairs: 0,
        nextOutcome: "dry_run_ready",
        cooldownRemainingMinutes: 0,
        injectedAnsi: "\u001b[31mPWNED",
        injectedEmail: "alice@corp.com",
        injectedPath: "/Users/alice/.headrace/vault",
        injectedToken: synthToken,
      }),
    );
    hostile.negativeField = -99;
    hostile.extraNested = { secret: synthToken };

    const safe = projectSafeAutopilotCalibrationPreview(hostile);
    expect(safe).toEqual({
      totalLedgerEntries: 18,
      newLedgerSamples: 12,
      minNewLedgerSamples: 10,
      eligiblePairs: 3,
      proposedUpdates: 2,
      maxObservedDriftPct: 7.46,
      driftBlockedPairs: 0,
      nextOutcome: "dry_run_ready",
      cooldownRemainingMinutes: 0,
    });
    expect(Object.keys(safe ?? {}).sort()).toEqual([
      "cooldownRemainingMinutes",
      "driftBlockedPairs",
      "eligiblePairs",
      "maxObservedDriftPct",
      "minNewLedgerSamples",
      "newLedgerSamples",
      "nextOutcome",
      "proposedUpdates",
      "totalLedgerEntries",
    ]);
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain("alice@corp.com");
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain(synthToken);
    expect(serialized).not.toContain("\u001b");

    // Non-finite / negative numeric fields sanitize safely to finite non-negative numbers
    const sanitizedBadNums = projectSafeAutopilotCalibrationPreview({
      totalLedgerEntries: -5,
      newLedgerSamples: Number.NaN,
      minNewLedgerSamples: 0,
      eligiblePairs: Number.POSITIVE_INFINITY,
      proposedUpdates: "bad",
      maxObservedDriftPct: Number.POSITIVE_INFINITY,
      driftBlockedPairs: -3,
      nextOutcome: "skipped_disabled",
      cooldownRemainingMinutes: -12,
    });
    expect(sanitizedBadNums).toEqual({
      totalLedgerEntries: 0,
      newLedgerSamples: 0,
      minNewLedgerSamples: DEFAULT_AUTOPILOT_CONFIG.minNewLedgerSamples,
      eligiblePairs: 0,
      proposedUpdates: 0,
      maxObservedDriftPct: 0,
      driftBlockedPairs: 0,
      nextOutcome: "skipped_disabled",
      cooldownRemainingMinutes: 0,
    });
  });
});
