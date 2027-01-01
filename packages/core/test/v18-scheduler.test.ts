import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type GuardrailEvaluationResult,
  HeadraceStore,
  MAX_INTERVAL_MINUTES,
  MAX_RECENT_RUNS,
  MAX_SCHEDULES,
  MIN_INTERVAL_MINUTES,
  ScheduleConflictError,
  ScheduleNotFoundError,
  ScheduleValidationError,
  type ScheduledTaskKind,
  type ScheduledTaskRecord,
  assertSafeScheduleId,
  computeNextRunMs,
  createSchedule,
  deleteSchedule,
  evaluateScheduleAdmission,
  formatScheduleDetail,
  formatSchedulesTable,
  getSchedule,
  isScheduleDue,
  listSchedules,
  parseDailyUtcSpec,
  projectSafeScheduleRecord,
  recordScheduleRun,
  scrubSchedulerText,
  setScheduleEnabled,
  updateSchedule,
  upsertSchedule,
  validateScheduleInput,
} from "../src/index.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const BASE_NOW = Date.parse("2026-12-29T09:00:00.000Z");

const tempDirs: string[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v18-scheduler-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

function makeGuardrailResult(
  overrides: Partial<GuardrailEvaluationResult> = {},
): GuardrailEvaluationResult {
  return {
    evaluatedAt: new Date(BASE_NOW).toISOString(),
    enabled: true,
    trafficClass: "swarm",
    policy: "warn",
    currentSpend: { dailyUsd: 0, monthlyUsd: 0 },
    breaches: [],
    protectedPools: [],
    hardBudgetExceeded: false,
    action: "allow",
    recommendedActions: [],
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.8.0 Pillar 2 — Core Scheduler", () => {
  it("validates schedule IDs and strict HH:MM daily UTC specs", () => {
    expect(assertSafeScheduleId("daily-alerts")).toBe("daily-alerts");
    expect(assertSafeScheduleId("job_01")).toBe("job_01");
    expect(assertSafeScheduleId("ab")).toBe("ab");

    for (const badId of [
      "",
      "a",
      "Upper-Case",
      "../escape",
      "has space",
      "-leading-dash",
      "__proto__",
      "constructor",
      "prototype",
      "a".repeat(65),
    ]) {
      expect(() => assertSafeScheduleId(badId), `badId=${badId}`).toThrow(ScheduleValidationError);
    }

    expect(parseDailyUtcSpec("00:00")).toEqual({ utcHour: 0, utcMinute: 0 });
    expect(parseDailyUtcSpec("09:30")).toEqual({ utcHour: 9, utcMinute: 30 });
    expect(parseDailyUtcSpec("23:59")).toEqual({ utcHour: 23, utcMinute: 59 });

    for (const badSpec of ["9:00", "09:5", "24:00", "12:60", "09:00:00", "-01:00", "abc", ""]) {
      expect(() => parseDailyUtcSpec(badSpec), `badSpec=${badSpec}`).toThrow(
        ScheduleValidationError,
      );
    }
  });

  it("enforces cadence bounds, mutual exclusivity, kind constraints, and rejects shell/path/proto keys", () => {
    // Valid interval schedule defaults to disabled
    const interval = validateScheduleInput({
      id: "alerts-30m",
      kind: "alerts_evaluate",
      intervalMinutes: 30,
    });
    expect(interval.enabled).toBe(false);
    expect(interval.intervalMinutes).toBe(30);
    expect(interval.utcHour).toBeUndefined();

    // Valid daily UTC schedule defaults utcMinute to 0
    const daily = validateScheduleInput({
      id: "diag-daily",
      kind: "diagnostic_snapshot",
      utcHour: 8,
    });
    expect(daily.utcHour).toBe(8);
    expect(daily.utcMinute).toBe(0);

    // Mutually exclusive cadence & bounds
    expect(() =>
      validateScheduleInput({
        id: "both-cadence",
        kind: "alerts_evaluate",
        intervalMinutes: 30,
        utcHour: 9,
      }),
    ).toThrow(ScheduleValidationError);

    expect(() =>
      validateScheduleInput({
        id: "no-cadence",
        kind: "alerts_evaluate",
      }),
    ).toThrow(ScheduleValidationError);

    expect(() =>
      validateScheduleInput({
        id: "minute-only",
        kind: "alerts_evaluate",
        utcMinute: 15,
      }),
    ).toThrow(ScheduleValidationError);

    expect(() =>
      validateScheduleInput({
        id: "too-fast",
        kind: "alerts_evaluate",
        intervalMinutes: MIN_INTERVAL_MINUTES - 1,
      }),
    ).toThrow(ScheduleValidationError);

    expect(() =>
      validateScheduleInput({
        id: "too-slow",
        kind: "alerts_evaluate",
        intervalMinutes: MAX_INTERVAL_MINUTES + 1,
      }),
    ).toThrow(ScheduleValidationError);

    expect(() =>
      validateScheduleInput({
        id: "non-int",
        kind: "alerts_evaluate",
        intervalMinutes: 15.5,
      }),
    ).toThrow(ScheduleValidationError);

    // Forbidden shell/exec, host-path, and prototype keys
    for (const forbiddenKey of [
      "command",
      "shell",
      "script",
      "exec",
      "args",
      "env",
      "cwd",
      "repoDir",
      "workspacePath",
      "path",
      "home",
      "__proto__",
      "constructor",
      "prototype",
      "unknownExtra",
    ]) {
      const payload = JSON.parse(
        `{"id":"bad-key","kind":"alerts_evaluate","intervalMinutes":30,${JSON.stringify(forbiddenKey)}:"bad"}`,
      ) as Record<string, unknown>;
      expect(() => validateScheduleInput(payload), `key=${forbiddenKey}`).toThrow(
        ScheduleValidationError,
      );
    }

    // Recipe kind constraints
    expect(() =>
      validateScheduleInput({
        id: "dry-no-recipe",
        kind: "recipe_dry_run",
        intervalMinutes: 60,
      }),
    ).toThrow(ScheduleValidationError);

    expect(() =>
      validateScheduleInput({
        id: "dry-with-live",
        kind: "recipe_dry_run",
        intervalMinutes: 60,
        recipeId: "security-audit",
        allowLiveExecution: true,
      }),
    ).toThrow(ScheduleValidationError);

    expect(() =>
      validateScheduleInput({
        id: "live-no-flag",
        kind: "recipe_live",
        intervalMinutes: 60,
        recipeId: "security-audit",
      }),
    ).toThrow(ScheduleValidationError);

    expect(() =>
      validateScheduleInput({
        id: "live-false-flag",
        kind: "recipe_live",
        intervalMinutes: 60,
        recipeId: "security-audit",
        allowLiveExecution: false,
      }),
    ).toThrow(ScheduleValidationError);

    const validLive = validateScheduleInput({
      id: "live-ok",
      kind: "recipe_live",
      intervalMinutes: 60,
      recipeId: "security-audit",
      goal: "Nightly audit",
      allowLiveExecution: true,
    });
    expect(validLive.allowLiveExecution).toBe(true);
    expect(validLive.recipeId).toBe("security-audit");

    // Non-recipe kinds forbid recipeId, goal, and allowLiveExecution: true
    for (const nonRecipe of [
      "alerts_evaluate",
      "autopilot_tick",
      "diagnostic_snapshot",
    ] as ScheduledTaskKind[]) {
      expect(() =>
        validateScheduleInput({
          id: "nr-recipe",
          kind: nonRecipe,
          intervalMinutes: 30,
          recipeId: "security-audit",
        }),
      ).toThrow(ScheduleValidationError);
      expect(() =>
        validateScheduleInput({
          id: "nr-goal",
          kind: nonRecipe,
          intervalMinutes: 30,
          goal: "should fail",
        }),
      ).toThrow(ScheduleValidationError);
      expect(() =>
        validateScheduleInput({
          id: "nr-live",
          kind: nonRecipe,
          intervalMinutes: 30,
          allowLiveExecution: true,
        }),
      ).toThrow(ScheduleValidationError);
    }
  });

  it("computes nextRunMs & due status accurately for interval and daily UTC without double-firing", () => {
    // Disabled schedule never runs
    expect(
      computeNextRunMs(
        {
          enabled: false,
          intervalMinutes: 30,
          lastRunAt: null,
          createdAt: new Date(BASE_NOW).toISOString(),
        },
        BASE_NOW + HOUR_MS,
      ),
    ).toBeNull();
    expect(
      isScheduleDue(
        {
          enabled: false,
          intervalMinutes: 30,
          lastRunAt: null,
          createdAt: new Date(BASE_NOW).toISOString(),
        },
        BASE_NOW + HOUR_MS,
      ),
    ).toBe(false);

    // Interval schedule: never run -> createdAt + interval
    const intervalSched = {
      enabled: true,
      intervalMinutes: 30,
      lastRunAt: null as string | null,
      createdAt: new Date(BASE_NOW).toISOString(),
    };
    expect(computeNextRunMs(intervalSched, BASE_NOW)).toBe(BASE_NOW + 30 * MINUTE_MS);
    expect(isScheduleDue(intervalSched, BASE_NOW + 29 * MINUTE_MS)).toBe(false);
    expect(isScheduleDue(intervalSched, BASE_NOW + 30 * MINUTE_MS)).toBe(true);

    // Interval schedule: previously run -> lastRunAt + interval
    const ranInterval = {
      ...intervalSched,
      lastRunAt: new Date(BASE_NOW + 30 * MINUTE_MS).toISOString(),
    };
    expect(computeNextRunMs(ranInterval, BASE_NOW + 31 * MINUTE_MS)).toBe(
      BASE_NOW + 60 * MINUTE_MS,
    );
    expect(isScheduleDue(ranInterval, BASE_NOW + 59 * MINUTE_MS)).toBe(false);
    expect(isScheduleDue(ranInterval, BASE_NOW + 60 * MINUTE_MS)).toBe(true);

    // Daily UTC 09:30 schedule created at 08:00 UTC
    const createdMorning = Date.parse("2026-12-29T08:00:00.000Z");
    const slotToday = Date.parse("2026-12-29T09:30:00.000Z");
    const slotTomorrow = Date.parse("2026-12-30T09:30:00.000Z");
    const dailySched = {
      enabled: true,
      utcHour: 9,
      utcMinute: 30,
      lastRunAt: null as string | null,
      createdAt: new Date(createdMorning).toISOString(),
    };

    // Before slot -> waits for today's slot
    expect(computeNextRunMs(dailySched, Date.parse("2026-12-29T09:00:00.000Z"))).toBe(slotToday);
    expect(isScheduleDue(dailySched, Date.parse("2026-12-29T09:29:59.000Z"))).toBe(false);

    // Exact slot & 45s after slot -> due!
    expect(computeNextRunMs(dailySched, slotToday)).toBe(slotToday);
    expect(isScheduleDue(dailySched, slotToday)).toBe(true);
    expect(isScheduleDue(dailySched, slotToday + 45_000)).toBe(true);

    // After running at 09:30:45 UTC -> NO double-fire on same UTC day!
    const ranToday = {
      ...dailySched,
      lastRunAt: new Date(slotToday + 45_000).toISOString(),
    };
    expect(computeNextRunMs(ranToday, slotToday + 46_000)).toBe(slotTomorrow);
    expect(isScheduleDue(ranToday, slotToday + 46_000)).toBe(false);
    expect(isScheduleDue(ranToday, Date.parse("2026-12-29T23:59:59.000Z"))).toBe(false);
    expect(isScheduleDue(ranToday, slotTomorrow)).toBe(true);

    // Ran at exact millisecond of today's slot -> NO double-fire!
    const ranExact = {
      ...dailySched,
      lastRunAt: new Date(slotToday).toISOString(),
    };
    expect(computeNextRunMs(ranExact, slotToday)).toBe(slotTomorrow);
    expect(isScheduleDue(ranExact, slotToday)).toBe(false);

    // Manual run BEFORE today's slot (06:00 UTC) does NOT suppress today's 09:30 UTC slot
    const manualEarly = {
      ...dailySched,
      lastRunAt: "2026-12-29T06:00:00.000Z",
    };
    expect(computeNextRunMs(manualEarly, Date.parse("2026-12-29T08:00:00.000Z"))).toBe(slotToday);
    expect(isScheduleDue(manualEarly, slotToday + 5_000)).toBe(true);

    // Created AFTER today's slot (14:00 UTC) -> schedules tomorrow, does NOT fire immediately
    const createdAfternoon = {
      enabled: true,
      utcHour: 9,
      utcMinute: 30,
      lastRunAt: null,
      createdAt: "2026-12-29T14:00:00.000Z",
    };
    expect(computeNextRunMs(createdAfternoon, Date.parse("2026-12-29T14:00:00.000Z"))).toBe(
      slotTomorrow,
    );
    expect(isScheduleDue(createdAfternoon, Date.parse("2026-12-29T14:00:00.000Z"))).toBe(false);

    // Year rollover (Dec 31 -> Jan 1)
    const yearEnd = {
      enabled: true,
      utcHour: 9,
      utcMinute: 30,
      lastRunAt: "2026-12-31T09:30:10.000Z",
      createdAt: "2026-12-30T08:00:00.000Z",
    };
    expect(computeNextRunMs(yearEnd, Date.parse("2026-12-31T10:00:00.000Z"))).toBe(
      Date.parse("2027-01-01T09:30:00.000Z"),
    );
  });

  it("gates admission on headroom for all kinds and on allowLiveExecution + guardrails for recipe_live", () => {
    const lowHeadroom = {
      evaluation: {
        admitted: false,
        reasons: ["memoryFreePercent 6.2% < min 15%"],
      },
    };
    const okHeadroom = { admitted: true, reasons: [] };

    // Headroom denial blocks EVERY kind
    for (const kind of [
      "alerts_evaluate",
      "autopilot_tick",
      "diagnostic_snapshot",
      "recipe_dry_run",
      "recipe_live",
    ] as ScheduledTaskKind[]) {
      const res = evaluateScheduleAdmission(
        { kind, allowLiveExecution: kind === "recipe_live" },
        lowHeadroom,
        makeGuardrailResult(),
      );
      expect(res.admitted).toBe(false);
      expect(res.status).toBe("skipped_headroom");
      expect(res.reason).toContain("memoryFreePercent");
    }

    // Non-recipe_live kinds pass when headroom is OK even if guardrails block non-free
    const hardBlockGuardrail = makeGuardrailResult({
      hardBudgetExceeded: true,
      action: "block_non_free",
      breaches: [
        {
          kind: "hard_daily_usd",
          severity: "hard",
          currentUsd: 50,
          limitUsd: 25,
          policy: "block_non_free",
          message: "Daily UTC spend ($50.00) reached hard cap ($25.00).",
        },
      ],
    });
    expect(
      evaluateScheduleAdmission({ kind: "alerts_evaluate" }, okHeadroom, hardBlockGuardrail),
    ).toEqual({ admitted: true });
    expect(
      evaluateScheduleAdmission({ kind: "recipe_dry_run" }, okHeadroom, hardBlockGuardrail),
    ).toEqual({ admitted: true });

    // recipe_live checks allowLiveExecution + hard budget / block_non_free / downgrade_local
    const missingOptIn = evaluateScheduleAdmission(
      { kind: "recipe_live", allowLiveExecution: false },
      okHeadroom,
      makeGuardrailResult(),
    );
    expect(missingOptIn.admitted).toBe(false);
    expect(missingOptIn.status).toBe("skipped_guardrail");

    const blockedHard = evaluateScheduleAdmission(
      { kind: "recipe_live", allowLiveExecution: true },
      okHeadroom,
      hardBlockGuardrail,
    );
    expect(blockedHard.admitted).toBe(false);
    expect(blockedHard.status).toBe("skipped_guardrail");
    expect(blockedHard.reason).toContain("hard cap");

    const blockedDowngrade = evaluateScheduleAdmission(
      { kind: "recipe_live", allowLiveExecution: true },
      okHeadroom,
      makeGuardrailResult({ hardBudgetExceeded: false, action: "downgrade_local" }),
    );
    expect(blockedDowngrade.admitted).toBe(false);
    expect(blockedDowngrade.status).toBe("skipped_guardrail");

    // Soft warn only -> admitted
    const softWarn = evaluateScheduleAdmission(
      { kind: "recipe_live", allowLiveExecution: true },
      okHeadroom,
      makeGuardrailResult({ hardBudgetExceeded: false, action: "warn" }),
    );
    expect(softWarn).toEqual({ admitted: true });

    // Guardrails disabled -> admitted
    const disabledGuardrails = evaluateScheduleAdmission(
      { kind: "recipe_live", allowLiveExecution: true },
      okHeadroom,
      makeGuardrailResult({ enabled: false, hardBudgetExceeded: true, action: "block_non_free" }),
    );
    expect(disabledGuardrails).toEqual({ admitted: true });
  });

  it("enforces atomic 0600 storage, symlink refusal, duplicate 409, MAX_SCHEDULES cap, and CRUD", async () => {
    const store = makeTempStore();

    const created = await createSchedule(
      store,
      {
        id: "hourly-alerts",
        kind: "alerts_evaluate",
        intervalMinutes: 60,
        description: "Hourly quota check",
      },
      { nowMs: BASE_NOW },
    );
    expect(created.enabled).toBe(false);
    expect(created.nextRunAt).toBeNull();
    expect(created.runCount).toBe(0);

    if (process.platform !== "win32") {
      const mode = fs.statSync(store.schedulesPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Duplicate throws ScheduleConflictError
    await expect(
      createSchedule(
        store,
        { id: "hourly-alerts", kind: "alerts_evaluate", intervalMinutes: 60 },
        { nowMs: BASE_NOW },
      ),
    ).rejects.toThrow(ScheduleConflictError);

    // Enable computes nextRunAt
    const enabled = await setScheduleEnabled(store, "hourly-alerts", true, { nowMs: BASE_NOW });
    expect(enabled.enabled).toBe(true);
    expect(enabled.nextRunAt).toBe(new Date(BASE_NOW + HOUR_MS).toISOString());

    // Partial update switches cadence to daily UTC
    const switched = await updateSchedule(
      store,
      "hourly-alerts",
      { utcHour: 11, utcMinute: 15 },
      { nowMs: BASE_NOW },
    );
    expect(switched.intervalMinutes).toBeUndefined();
    expect(switched.utcHour).toBe(11);
    expect(switched.utcMinute).toBe(15);
    expect(switched.nextRunAt).toBe("2026-12-29T11:15:00.000Z");

    // Upsert preserves createdAt and updates description
    const upserted = await upsertSchedule(
      store,
      {
        id: "hourly-alerts",
        kind: "autopilot_tick",
        intervalMinutes: 45,
        description: "Updated autopilot tick",
      },
      { nowMs: BASE_NOW + 5_000 },
    );
    expect(upserted.createdAt).toBe(created.createdAt);
    expect(upserted.kind).toBe("autopilot_tick");
    expect(upserted.enabled).toBe(true);

    // Missing schedule throws ScheduleNotFoundError on enable/update
    await expect(setScheduleEnabled(store, "does-not-exist", true)).rejects.toThrow(
      ScheduleNotFoundError,
    );
    await expect(updateSchedule(store, "does-not-exist", { enabled: true })).rejects.toThrow(
      ScheduleNotFoundError,
    );

    // Delete works & second delete returns deleted: false
    expect(await deleteSchedule(store, "hourly-alerts", { nowMs: BASE_NOW })).toEqual({
      deleted: true,
      id: "hourly-alerts",
    });
    expect(await deleteSchedule(store, "hourly-alerts", { nowMs: BASE_NOW })).toEqual({
      deleted: false,
      id: "hourly-alerts",
    });
    expect(getSchedule(store, "hourly-alerts")).toBeNull();

    // Enforce MAX_SCHEDULES = 32
    for (let i = 0; i < MAX_SCHEDULES; i += 1) {
      await createSchedule(
        store,
        {
          id: `sched-${String(i).padStart(2, "0")}`,
          kind: "alerts_evaluate",
          intervalMinutes: 30,
        },
        { nowMs: BASE_NOW + i },
      );
    }
    expect(listSchedules(store)).toHaveLength(MAX_SCHEDULES);
    await expect(
      createSchedule(
        store,
        { id: "sched-overflow", kind: "alerts_evaluate", intervalMinutes: 30 },
        { nowMs: BASE_NOW + 100 },
      ),
    ).rejects.toThrow(ScheduleValidationError);

    // Symlink refusal on schedules.json (read + write)
    const symStore = makeTempStore();
    const externalTarget = path.join(symStore.homeDir, "outside-target.json");
    fs.writeFileSync(externalTarget, '{"untouched":true}\n', { mode: 0o600 });
    fs.symlinkSync(externalTarget, symStore.schedulesPath);

    expect(() => listSchedules(symStore)).toThrow(/symlink/i);
    await expect(
      createSchedule(symStore, {
        id: "blocked-sym",
        kind: "alerts_evaluate",
        intervalMinutes: 30,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(fs.readFileSync(externalTarget, "utf8")).toBe('{"untouched":true}\n');
  });

  it("caps recentRuns at 10 and scrubs ANSI, secrets, host paths, emails, UUIDs, and OS username", async () => {
    const store = makeTempStore();
    await createSchedule(
      store,
      {
        id: "audit-job",
        kind: "alerts_evaluate",
        enabled: true,
        intervalMinutes: 30,
      },
      { nowMs: BASE_NOW },
    );

    const syntheticGlpat = ["glpat", "SyntheticTest12345678"].join("-");
    const syntheticGhp = ["ghp", "SyntheticToken123456789012"].join("_");
    const syntheticSkAnt = ["sk", "ant", "SyntheticSecret1234567890"].join("-");
    const syntheticHrgw = ["hrgw", "SyntheticGatewayToken99"].join("_");
    const syntheticHex = "abcdef0123456789".repeat(2);
    const osUser = os.userInfo().username;
    const esc = String.fromCharCode(0x1b);
    const c1Csi = String.fromCharCode(0x9b);
    const c1Osc = String.fromCharCode(0x9d);
    const c1St = String.fromCharCode(0x9c);
    const tmpSample = path.join(os.tmpdir(), "secret-sub", "dump.log");

    // Record 14 runs -> recentRuns must stay capped at MAX_RECENT_RUNS (10)
    for (let i = 0; i < 14; i += 1) {
      const runAtMs = BASE_NOW + (i + 1) * MINUTE_MS;
      const isLast = i === 13;
      const isPenultimate = i === 12;
      await recordScheduleRun(
        store,
        "audit-job",
        {
          runAt: new Date(runAtMs).toISOString(),
          status: isPenultimate ? "skipped_headroom" : "ok",
          durationMs: 42 + i,
          summary: isLast
            ? `${esc}[31mAlert${esc}[0m ${c1Csi}1m${c1Osc}0;evil${c1St} user=${osUser} email=alice@example.com path=${tmpSample} home=${store.homeDir}/schedules.json win=C:\\Users\\alice\\file.txt uri=file:///etc/passwd tokens=${syntheticGlpat} ${syntheticGhp} ${syntheticSkAnt} ${syntheticHrgw} ${syntheticHex} uuid=123e4567-e89b-12d3-a456-426614174000 acct=acct_secret1234`
            : `Run #${i + 1} completed`,
          ...(isPenultimate ? { skipReason: `Low RAM at /Users/${osUser}/private` } : {}),
        },
        { nowMs: runAtMs },
      );
    }

    const loaded = getSchedule(store, "audit-job") as ScheduledTaskRecord;
    expect(loaded.runCount).toBe(14);
    expect(loaded.recentRuns).toHaveLength(MAX_RECENT_RUNS);
    expect(loaded.lastStatus).toBe("ok");
    // Cleared once a subsequent ok run succeeded
    expect(loaded.lastSkipReason).toBeNull();

    const latestSummary = loaded.recentRuns[0]?.summary ?? "";
    expect(latestSummary).not.toContain(esc);
    expect(latestSummary).not.toContain(c1Csi);
    expect(latestSummary).not.toContain(c1Osc);
    expect(latestSummary).not.toContain(syntheticGlpat);
    expect(latestSummary).not.toContain(syntheticGhp);
    expect(latestSummary).not.toContain(syntheticSkAnt);
    expect(latestSummary).not.toContain(syntheticHrgw);
    expect(latestSummary).not.toContain(syntheticHex);
    expect(latestSummary).not.toContain("alice@example.com");
    expect(latestSummary).not.toContain("123e4567-e89b-12d3-a456-426614174000");
    expect(latestSummary).not.toContain("acct_secret1234");
    expect(latestSummary).not.toContain("secret-sub");
    expect(latestSummary).not.toContain(store.homeDir);
    expect(latestSummary).not.toContain("file:///etc/passwd");
    expect(latestSummary).not.toContain("C:\\Users\\alice");
    if (
      osUser &&
      osUser.length >= 3 &&
      !["root", "user", "admin", "home"].includes(osUser.toLowerCase())
    ) {
      expect(latestSummary.toLowerCase()).not.toContain(osUser.toLowerCase());
    }

    // Also verify projectSafeScheduleRecord & formatters produce clean output
    const projected = projectSafeScheduleRecord(loaded, store.homeDir);
    const table = formatSchedulesTable([projected], store.homeDir);
    const detail = formatScheduleDetail(projected, store.homeDir);
    expect(table).toContain("audit-job");
    expect(table).toContain("every 30m");
    expect(detail).toContain("Schedule: audit-job");
    expect(detail).toContain("Run Count:   14");
    expect(scrubSchedulerText(`ok ${syntheticGlpat}`)).not.toContain(syntheticGlpat);
  });

  it("screens assertSafeScheduleId & projectSafeScheduleRecord against secrets, UUIDs, 32-hex, opaque IDs, OS usernames, and untrimmed input", () => {
    const aliceHome = "/Users/alicedev";
    const dynHr = ["hr", "token123456"].join("_");
    const dynHrgw = ["hrgw", "secret123456"].join("_");
    const dynSk = ["sk", "proj", "1234567890"].join("-");
    const dynSkLive = ["sk", "live", "abc1234567"].join("_");
    const dynSkTest = ["sk", "test", "abc1234567"].join("_");
    const dynRk = ["rk", "live", "abc1234567"].join("_");
    const dynPk = ["pk", "live", "abc1234567"].join("_");
    const dynGhp = ["ghp", "synthetictoken12345678"].join("_");
    const dynGithubPat = ["github", "pat", "synthetic12345678"].join("_");
    const dynGlpat = ["glpat", "synthetictest123456"].join("-");
    const dynAiza = ["aiza", "synthetic12345678"].join("");
    const dynAkia = ["akia", "1234567890abcdef"].join("");
    const dynAsia = ["asia", "1234567890abcdef"].join("");
    const dynXoxb = ["xoxb", "1234567890"].join("-");
    const dynXai = ["xai", "synthetic123456"].join("-");
    const dynGsk = ["gsk", "synthetic123456"].join("_");
    const dynHf = ["hf", "synthetic123456"].join("_");
    const dynEyj = ["eyj", "hbgcioijiuzi1nij9"].join("");
    const hex32 = "0123456789abcdef".repeat(2);
    const uuid = "123e4567-e89b-12d3-a456-426614174000";

    const unsafeIds = [
      // Untrimmed
      " daily-alerts",
      "daily-alerts ",
      " daily-alerts ",
      // Anchored and unanchored secrets
      dynHr,
      `job-${dynHr}`,
      dynHrgw,
      `prefix_${dynHrgw}`,
      dynSk,
      `job-${dynSk}`,
      dynSkLive,
      dynSkTest,
      dynRk,
      dynPk,
      dynGhp,
      `job-${dynGhp}`,
      dynGithubPat,
      dynGlpat,
      `job-${dynGlpat}`,
      dynAiza,
      dynAkia,
      dynAsia,
      dynXoxb,
      dynXai,
      dynGsk,
      dynHf,
      dynEyj,
      // UUID & unanchored 32+-hex
      uuid,
      `job-${uuid}`,
      hex32,
      `job-${hex32}`,
      // Opaque IDs
      "acct_123456",
      "job-acct_123456",
      "account_123456",
      "org_123456",
      "usr_123456",
      "user_123456",
      "sub_123456",
      "cus_123456",
      "proj_123456",
      "sess_123456",
      "workspace_prod123",
      "job-workspace_prod123",
      // Host OS username from homeDir
      "alicedev",
      "job-alicedev",
      "alicedev_nightly",
    ];

    const baseRecord: ScheduledTaskRecord = {
      schemaVersion: 1,
      id: "safe-job",
      kind: "alerts_evaluate",
      enabled: false,
      intervalMinutes: 30,
      createdAt: new Date(BASE_NOW).toISOString(),
      updatedAt: new Date(BASE_NOW).toISOString(),
      lastRunAt: null,
      lastStatus: null,
      lastSkipReason: null,
      nextRunAt: null,
      runCount: 0,
      recentRuns: [],
    };

    for (const badId of unsafeIds) {
      expect(() => assertSafeScheduleId(badId, aliceHome), `assert badId=${badId}`).toThrow(
        ScheduleValidationError,
      );
      const projected = projectSafeScheduleRecord({ ...baseRecord, id: badId }, aliceHome);
      expect(projected.id, `project badId=${badId}`).toBe("redacted-schedule");
    }

    // Valid safe IDs still pass
    expect(assertSafeScheduleId("task-alerts", aliceHome)).toBe("task-alerts");
    expect(assertSafeScheduleId("work_01", aliceHome)).toBe("work_01");
    expect(projectSafeScheduleRecord({ ...baseRecord, id: "task-alerts" }, aliceHome).id).toBe(
      "task-alerts",
    );
  });

  it("fully redacts POSIX/home/private/case-insensitive paths, bare dir punctuation, and aligned secret tokens in scrubSchedulerText", () => {
    const aliceHome = "/Users/alicedev";
    const dynHrgw = ["hrgw", "secret123456"].join("_");
    const dynXai = ["xai", "alpha_beta-123456"].join("-");
    const dynGsk = ["gsk", "alpha-beta_123456"].join("_");
    const dynHf = ["hf", "alpha-beta_123456"].join("_");
    const dynYa29 = ["ya29", "abc.def_123-456"].join(".");

    const cases: Array<[string, string[]]> = [
      [
        "Failed reading /Users/alice/private-client/billing.ts",
        ["alice", "private-client", "billing.ts"],
      ],
      ["Loaded /home/alice/secret/keys.json", ["alice", "secret", "keys.json"]],
      ["Read /private/Users/alice/secret/a.ts", ["alice", "secret", "a.ts"]],
      ["Read /users/alice/secret/a.ts", ["alice", "secret", "a.ts"]],
      ["Bare home /Users/alicedev.", ["alicedev"]],
      ["Bracket [/Users/alicedev]!", ["alicedev"]],
      ["Brace {/Users/alicedev}?", ["alicedev"]],
      [`Leak prefix_${dynHrgw}`, [dynHrgw]],
      [`Tokens ${dynXai} ${dynGsk} ${dynHf} ${dynYa29}`, [dynXai, dynGsk, dynHf, dynYa29]],
    ];

    for (const [input, forbidden] of cases) {
      const scrubbed = scrubSchedulerText(input, aliceHome);
      for (const piece of forbidden) {
        expect(scrubbed, `input=${input}`).not.toContain(piece);
      }
    }

    expect(scrubSchedulerText("Failed reading /Users/alice/private-client/billing.ts")).toBe(
      "Failed reading <redacted-path>",
    );
    expect(scrubSchedulerText("Loaded /home/alice/secret/keys.json")).toBe(
      "Loaded <redacted-path>",
    );
    expect(scrubSchedulerText("Read /private/Users/alice/secret/a.ts")).toBe(
      "Read <redacted-path>",
    );
    expect(scrubSchedulerText("Read /users/alice/secret/a.ts")).toBe("Read <redacted-path>");
    expect(scrubSchedulerText("Bare /Users/alicedev.", aliceHome)).toBe("Bare <redacted-path>.");
    expect(scrubSchedulerText("In [/Users/alicedev]!", aliceHome)).toBe("In [<redacted-path>]!");
    expect(scrubSchedulerText("In {/Users/alicedev}?", aliceHome)).toBe("In {<redacted-path>}?");
    expect(scrubSchedulerText(`prefix_${dynHrgw}`)).toBe("prefix_[REDACTED]");
  });

  it("masks ANSI, secret, and path object keys in assertCleanObjectKeys validation errors", () => {
    const esc = String.fromCharCode(0x1b);
    const ansiKey = `${esc}[31mredKey${esc}[0m`;
    const pathKey = "/Users/alice/private-client/billing.ts";
    const secretKey = ["hrgw", "KeySecret123456"].join("_");

    for (const badKey of [ansiKey, pathKey, secretKey]) {
      const payload = {
        id: "safe-job",
        kind: "alerts_evaluate",
        intervalMinutes: 30,
        [badKey]: "bad",
      };
      let thrown: Error | undefined;
      try {
        validateScheduleInput(payload);
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown).toBeInstanceOf(ScheduleValidationError);
      expect(thrown?.message).not.toContain(badKey);
      expect(thrown?.message).not.toContain(esc);
      expect(thrown?.message).not.toContain("private-client");
      expect(thrown?.message).not.toContain(secretKey);
      expect(thrown?.message).toContain("supplied");
    }
  });
});
