import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireVaultLock, computeEvalScore } from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BlindEvalCase,
  BlindEvalLeakError,
  BlindEvalValidationError,
  HEADRACE_HEADROOM_HELD_ENV,
  HeadroomDeferredError,
  type HostHeadroomSnapshot,
  blindEvalScorecardToObservation,
  buildBlindEvalPacket,
  buildHeadroomLockKey,
  evaluateHostHeadroom,
  gradeBlindEval,
  parseDarwinMemoryPressure,
  parseDarwinSwapUsage,
  parseLinuxMeminfo,
  probeHostHeadroom,
  runContainerVerification,
  runCreativeSensoryCheck,
  withHostHeadroomGate,
} from "../src/index.js";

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

describe("v0.6.0 Host Headroom Admission Gate", () => {
  it("parses macOS swap/memory_pressure and Linux /proc/meminfo outputs accurately", () => {
    expect(
      parseDarwinSwapUsage("total = 17408.00M  used = 16146.38M  free = 1261.62M  (encrypted)"),
    ).toEqual({
      swapTotalMb: 17408,
      swapUsedMb: 16146.38,
      swapUsedPercent: 92.75,
    });
    expect(parseDarwinSwapUsage("total = 16.00G  used = 4.00G  free = 12.00G")).toEqual({
      swapTotalMb: 16384,
      swapUsedMb: 4096,
      swapUsedPercent: 25,
    });
    expect(parseDarwinSwapUsage("garbage")).toBeNull();

    expect(
      parseDarwinMemoryPressure(
        "The system has 51539607552.\nSystem-wide memory free percentage: 41%",
      ),
    ).toBe(41);
    expect(parseDarwinMemoryPressure("no match")).toBeNull();

    expect(
      parseLinuxMeminfo(
        [
          "MemTotal:       32768000 kB",
          "MemFree:         2048000 kB",
          "MemAvailable:   16384000 kB",
          "SwapTotal:       8192000 kB",
          "SwapFree:        6144000 kB",
        ].join("\n"),
      ),
    ).toEqual({
      totalMemMb: 32000,
      freeMemMb: 16000,
      swapTotalMb: 8000,
      swapUsedMb: 2000,
      swapUsedPercent: 25,
    });
  });

  it("enforces headroom thresholds, disjoint lock namespaces, per-lock re-entrancy, dead-PID reclaim on waitTimeoutMs=0, and strict bound validation", async () => {
    const healthySnap: HostHeadroomSnapshot = {
      capturedAt: "2026-12-18T18:00:00.000Z",
      platform: "darwin",
      cpuCount: 12,
      loadAvg1m: 6,
      totalMemMb: 49152,
      freeMemMb: 24576,
      memoryFreePercent: 50,
      swapTotalMb: 10240,
      swapUsedMb: 2048,
      swapUsedPercent: 20,
      diskPath: "/tmp",
      freeDiskGb: 80,
    };

    expect(evaluateHostHeadroom(healthySnap).admitted).toBe(true);

    // Disjoint hashed namespace prevents colliding with auth-state/pool-state or punctuation twins
    expect(buildHeadroomLockKey("auth-state")).toMatch(/^headroom-auth-state-[0-9a-f]{16}$/);
    expect(buildHeadroomLockKey("gpu:0")).not.toBe(buildHeadroomLockKey("gpu/0"));

    const pressuredSnap: HostHeadroomSnapshot = {
      ...healthySnap,
      memoryFreePercent: 10,
      freeMemMb: 4096,
      swapUsedPercent: 93,
      swapUsedMb: 9523,
      freeDiskGb: 1.2,
      loadAvg1m: 48,
    };
    const evalBad = evaluateHostHeadroom(pressuredSnap, {
      minFreeDiskGb: 2,
      minFreeMemPercent: 15,
      minFreeMemMb: 8192,
      maxSwapUsedPercent: 85,
      maxLoadPerCpu: 3,
    });
    expect(evalBad.admitted).toBe(false);
    expect(evalBad.reasons).toHaveLength(5);

    const lockDir = makeTempDir("headrace-headroom-lock-");

    // Invalid policy or lock bounds fail immediately BEFORE lock acquisition
    expect(() => evaluateHostHeadroom(healthySnap, { maxSwapUsedPercent: 150 })).toThrow(/<= 100/);
    await expect(
      withHostHeadroomGate(
        {
          serializeLock: { lockDir, lockKey: "test-heavy", waitTimeoutMs: Number.NaN },
          ignoreNestedEnv: true,
        },
        async () => "nope",
        { probe: () => healthySnap },
      ),
    ).rejects.toThrow(/waitTimeoutMs/);
    await expect(
      withHostHeadroomGate(
        {
          serializeLock: { lockDir, lockKey: "test-heavy", staleMs: 0 },
          ignoreNestedEnv: true,
        },
        async () => "nope",
        { probe: () => healthySnap },
      ),
    ).rejects.toThrow(/staleMs/);

    // 1. Pressure deferral throws HeadroomDeferredError and releases lock cleanly
    await expect(
      withHostHeadroomGate(
        {
          minFreeDiskGb: 2,
          maxSwapUsedPercent: 85,
          serializeLock: { lockDir, lockKey: "test-heavy", waitTimeoutMs: 0 },
          ignoreNestedEnv: true,
        },
        async () => "should-not-run",
        { probe: () => pressuredSnap },
      ),
    ).rejects.toMatchObject({
      code: "host_headroom_deferred",
      retryable: true,
    });

    // 2. Dead-PID stale lock is reclaimed immediately even when waitTimeoutMs === 0
    const deadKey = buildHeadroomLockKey("dead-holder-test");
    const deadLockPath = path.join(lockDir, `${deadKey}.lock`);
    fs.writeFileSync(
      deadLockPath,
      JSON.stringify({ pid: 999_999_999, ownerToken: "crashed-owner", acquiredAtMs: Date.now() }),
      { mode: 0o600 },
    );
    const afterDeadReclaim = await withHostHeadroomGate(
      {
        serializeLock: { lockDir, lockKey: "dead-holder-test", waitTimeoutMs: 0 },
        ignoreNestedEnv: true,
      },
      async () => "reclaimed-immediately",
      { probe: () => healthySnap },
    );
    expect(afterDeadReclaim).toBe("reclaimed-immediately");

    // 3. Threshold-only (lockless) outer gate MUST NOT emit HEADRACE_HEADROOM_HELD or bypass inner locks,
    // and distinct lock keys MUST NOT bypass each other!
    let releaseOuter!: () => void;
    const outerEntered = new Promise<void>((resolve) => {
      releaseOuter = resolve;
    });
    let finishOuter!: () => void;
    const outerHold = new Promise<void>((resolve) => {
      finishOuter = resolve;
    });

    const outerPromise = withHostHeadroomGate(
      {
        serializeLock: { lockDir, lockKey: "lock-a", waitTimeoutMs: 0 },
        ignoreNestedEnv: true,
      },
      async (ctx) => {
        expect(ctx.nested).toBe(false);
        expect(ctx.envOverlay[HEADRACE_HEADROOM_HELD_ENV]).toMatch(
          /^[0-9a-f]{24}:[a-zA-Z0-9-]{8,64}$/,
        );

        // Same lock key nested in same async context -> nested=true, no deadlock
        const sameKeyRes = await withHostHeadroomGate(
          {
            serializeLock: { lockDir, lockKey: "lock-a", waitTimeoutMs: 0 },
            ignoreNestedEnv: true,
          },
          async (innerCtx) => {
            expect(innerCtx.nested).toBe(true);
            return "same-key-nested-ok";
          },
          { probe: () => healthySnap },
        );
        expect(sameKeyRes).toBe("same-key-nested-ok");

        releaseOuter();
        await outerHold;
        return "outer-ok";
      },
      { probe: () => healthySnap },
    );

    await outerEntered;

    // A lockless outer gate wrapping lock-a MUST still contend on lock-a (no bypass!)
    await expect(
      withHostHeadroomGate(
        { minFreeDiskGb: 2, ignoreNestedEnv: true },
        async (locklessCtx) => {
          expect(locklessCtx.envOverlay).toEqual({});
          return withHostHeadroomGate(
            {
              serializeLock: { lockDir, lockKey: "lock-a", waitTimeoutMs: 0 },
              ignoreNestedEnv: true,
            },
            async () => "should-not-bypass",
            { probe: () => healthySnap },
          );
        },
        { probe: () => healthySnap },
      ),
    ).rejects.toBeInstanceOf(HeadroomDeferredError);

    // An outer gate holding distinct key lock-b wrapping lock-a MUST ALSO contend on lock-a!
    await expect(
      withHostHeadroomGate(
        {
          serializeLock: { lockDir, lockKey: "lock-b", waitTimeoutMs: 0 },
          ignoreNestedEnv: true,
        },
        async () =>
          withHostHeadroomGate(
            {
              serializeLock: { lockDir, lockKey: "lock-a", waitTimeoutMs: 0 },
              ignoreNestedEnv: true,
            },
            async () => "distinct-key-should-not-bypass",
            { probe: () => healthySnap },
          ),
        { probe: () => healthySnap },
      ),
    ).rejects.toBeInstanceOf(HeadroomDeferredError);

    finishOuter();
    expect(await outerPromise).toBe("outer-ok");

    // 4. Fresh nonexistent lockDir under os.tmpdir() (symlinked parent /var -> /private/var on macOS)
    // must still match nested re-entrancy after acquireVaultLock creates the directory!
    const freshLockDir = path.join(makeTempDir("headrace-fresh-parent-"), "nested-locks");
    const freshRes = await withHostHeadroomGate(
      {
        serializeLock: { lockDir: freshLockDir, lockKey: "fresh-dir-lock", waitTimeoutMs: 0 },
        ignoreNestedEnv: true,
      },
      async (outerCtx) => {
        expect(outerCtx.nested).toBe(false);
        return withHostHeadroomGate(
          {
            serializeLock: { lockDir: freshLockDir, lockKey: "fresh-dir-lock", waitTimeoutMs: 0 },
            ignoreNestedEnv: true,
          },
          async (innerCtx) => {
            expect(innerCtx.nested).toBe(true);
            return "fresh-nested-ok";
          },
          { probe: () => healthySnap },
        );
      },
      { probe: () => healthySnap },
    );
    expect(freshRes).toBe("fresh-nested-ok");

    // 5. Escaped timer scheduled inside withHostHeadroomGate MUST NOT reuse released lock after finally
    let escapedTimerPromise!: Promise<boolean>;
    await withHostHeadroomGate(
      {
        serializeLock: { lockDir, lockKey: "escaped-timer-lock", waitTimeoutMs: 0 },
        ignoreNestedEnv: true,
      },
      async () => {
        escapedTimerPromise = new Promise<boolean>((resolve, reject) => {
          setTimeout(() => {
            void withHostHeadroomGate(
              {
                serializeLock: { lockDir, lockKey: "escaped-timer-lock", waitTimeoutMs: 0 },
                ignoreNestedEnv: true,
              },
              async (laterCtx) => laterCtx.nested,
              { probe: () => healthySnap },
            ).then(resolve, reject);
          }, 20);
        });
      },
      { probe: () => healthySnap },
    );
    expect(await escapedTimerPromise).toBe(false);

    // 6. Cross-process HEADRACE_HEADROOM_HELD env re-entrancy requires matching live ownerToken on disk
    // (forged/wrong ownerToken or legacy "1" cannot bypass an active lock held outside AsyncLocalStorage)
    const prevHeldEnv = process.env[HEADRACE_HEADROOM_HELD_ENV];
    let capturedValidEnv = "";
    await withHostHeadroomGate(
      {
        serializeLock: { lockDir, lockKey: "env-verify-lock", waitTimeoutMs: 0 },
        ignoreNestedEnv: true,
      },
      async (ctx) => {
        capturedValidEnv = ctx.envOverlay[HEADRACE_HEADROOM_HELD_ENV] ?? "";
      },
      { probe: () => healthySnap },
    );
    const lockTokenPrefix = capturedValidEnv.split(":")[0] ?? "";
    expect(lockTokenPrefix).toMatch(/^[0-9a-f]{24}$/);

    const externalLock = await acquireVaultLock(lockDir, buildHeadroomLockKey("env-verify-lock"), {
      timeoutMs: 0,
      staleMs: 60_000,
    });
    const lstat = vi.spyOn(fs, "lstatSync");
    try {
      // Legacy "1" MUST NOT bypass
      process.env[HEADRACE_HEADROOM_HELD_ENV] = "1";
      await expect(
        withHostHeadroomGate(
          { serializeLock: { lockDir, lockKey: "env-verify-lock", waitTimeoutMs: 0 } },
          async () => "legacy-should-not-bypass",
          { probe: () => healthySnap },
        ),
      ).rejects.toBeInstanceOf(HeadroomDeferredError);

      // Wrong/stale ownerToken MUST NOT bypass
      process.env[HEADRACE_HEADROOM_HELD_ENV] = `${lockTokenPrefix}:stale-wrong-owner-token`;
      await expect(
        withHostHeadroomGate(
          { serializeLock: { lockDir, lockKey: "env-verify-lock", waitTimeoutMs: 0 } },
          async () => "wrong-owner-should-not-bypass",
          { probe: () => healthySnap },
        ),
      ).rejects.toBeInstanceOf(HeadroomDeferredError);

      // Matching live <token>:<ownerToken> from disk admits cleanly with nested=true
      process.env[HEADRACE_HEADROOM_HELD_ENV] = `${lockTokenPrefix}:${externalLock.ownerToken}`;
      const childAdmitted = await withHostHeadroomGate(
        { serializeLock: { lockDir, lockKey: "env-verify-lock", waitTimeoutMs: 0 } },
        async (ctx) => ({
          nested: ctx.nested,
          overlay: ctx.envOverlay[HEADRACE_HEADROOM_HELD_ENV],
        }),
        { probe: () => healthySnap },
      );
      expect(childAdmitted.nested).toBe(true);
      expect(childAdmitted.overlay).toBe(`${lockTokenPrefix}:${externalLock.ownerToken}`);

      lstat.mockClear();
      lstat.mockImplementationOnce(() => {
        throw new Error("Unable to inspect lock directory");
      });
      const runChild = vi.fn(async () => undefined);
      await expect(
        withHostHeadroomGate(
          { serializeLock: { lockDir: `${lockDir}${path.sep}`, lockKey: "env-verify-lock" } },
          runChild,
          { probe: () => healthySnap },
        ),
      ).rejects.toBeInstanceOf(HeadroomDeferredError);
      expect(lstat).toHaveBeenNthCalledWith(1, lockDir);
      expect(runChild).not.toHaveBeenCalled();
    } finally {
      lstat.mockRestore();
      externalLock.release();
      if (prevHeldEnv === undefined) {
        delete process.env[HEADRACE_HEADROOM_HELD_ENV];
      } else {
        process.env[HEADRACE_HEADROOM_HELD_ENV] = prevHeldEnv;
      }
    }

    // Live host probe returns sane finite values
    const live = probeHostHeadroom(os.tmpdir());
    expect(live.cpuCount).toBeGreaterThanOrEqual(1);
    expect(live.totalMemMb).toBeGreaterThan(0);
    expect(live.memoryFreePercent).toBeGreaterThanOrEqual(0);
    expect(live.memoryFreePercent).toBeLessThanOrEqual(100);
  });

  it("defers container and creative runners before spawning binaries when headroomGate rejects", async () => {
    const tmp = makeTempDir("headrace-runner-gate-");
    const checkoutDir = path.join(tmp, "repo");
    fs.mkdirSync(checkoutDir, { recursive: true });
    await expect(
      runContainerVerification({
        runtimeBinary: "/nonexistent/docker-must-not-run",
        image: "node:22-alpine",
        checkoutDir,
        command: ["echo", "hi"],
        headroomGate: {
          minFreeDiskGb: 1_000_000,
          ignoreNestedEnv: true,
        },
      }),
    ).rejects.toMatchObject({
      code: "host_headroom_deferred",
      retryable: true,
    });

    const dummyVideo = path.join(tmp, "clip.mp4");
    fs.writeFileSync(dummyVideo, "fake-mp4");
    await expect(
      runCreativeSensoryCheck({
        binary: "/nonexistent/ffmpeg-must-not-run",
        inputVideoPath: dummyVideo,
        headroomGate: {
          minFreeDiskGb: 1_000_000,
          ignoreNestedEnv: true,
        },
      }),
    ).rejects.toMatchObject({
      code: "host_headroom_deferred",
      retryable: true,
    });
  });
});

describe("v0.6.0 Blind-Control QA Evaluator Harness", () => {
  const sampleCases: BlindEvalCase[] = [
    {
      id: "counter-bug-1",
      groundTruth: "defect",
      expectedDefectSummary: "Card layout teaches wrong count",
      originalFilename: "fixtures/counter_before.png",
      sourceLabel: "bug-screen-1",
      chronology: "2026-12-10-before",
      productFacts: "Score badge displays +1 for low values and -1 for high values.",
      artifactContent: "Header shows high card labeled +1 in green badge.",
    },
    {
      id: "counter-clean-1",
      groundTruth: "clean_control",
      originalFilename: "fixtures/counter_after.png",
      sourceLabel: "clean-screen-1",
      chronology: "2026-12-12-after",
      productFacts: "Score badge displays +1 for low values and -1 for high values.",
      artifactContent: "Header shows high card labeled -1 in red badge.",
    },
    {
      id: "video-caption-bug-2",
      groundTruth: "defect",
      expectedDefectSummary: "Spoken latch vs visible CATCH mismatch",
      originalFilename: "media/clip_v1_err.mp4",
      productFacts: "On-screen callout labels must match spoken narration terminology.",
      artifactContent: "Narration says 'spring latch releases' while diagram points to 'CATCH'.",
    },
  ];

  it("grades the gate using unrounded rates at the displayed precision boundary", () => {
    const cases: BlindEvalCase[] = Array.from({ length: 6 }, (_, index) => ({
      id: `fixture-${index}`,
      groundTruth: index < 3 ? "defect" : "clean_control",
      productFacts: "The counter should increment once per click.",
      artifactContent: `Screenshot ${index}`,
    }));
    const packet = buildBlindEvalPacket(cases, { seed: "boundary", taskPrompt: "Review" });
    const predictedDefects = new Set(["fixture-0", "fixture-1", "fixture-3"]);
    const verdicts = packet.blindItems.map((item) => ({
      blindId: item.blindId,
      predicted: predictedDefects.has(packet.answerKey[item.blindId]?.id ?? "")
        ? ("defect" as const)
        : ("clean_control" as const),
    }));

    const roundedThresholds = gradeBlindEval(packet, verdicts, {
      minRecall: 0.6667,
      maxFalsePositiveRate: 0.3333,
    });
    expect(roundedThresholds.recall).toBe(0.6667);
    expect(roundedThresholds.falsePositiveRate).toBe(0.3333);
    expect(roundedThresholds.passedGate).toBe(false);
    expect(roundedThresholds.gateFailures).toEqual([
      `recall ${2 / 3} < minRecall 0.6667`,
      `falsePositiveRate ${1 / 3} > maxFalsePositiveRate 0.3333`,
    ]);
    expect(
      gradeBlindEval(packet, verdicts, { minRecall: 2 / 3, maxFalsePositiveRate: 1 / 3 })
        .passedGate,
    ).toBe(true);
  });

  it("shuffles deterministically, strips metadata, rejects runtime type/leak errors, and penalizes ungraded controls in observations", () => {
    const p1 = buildBlindEvalPacket(sampleCases, {
      seed: "seed-alpha",
      taskPrompt: "Report defect or clean_control strictly from productFacts.",
    });
    const p2 = buildBlindEvalPacket(sampleCases, {
      seed: "seed-alpha",
      taskPrompt: "Report defect or clean_control strictly from productFacts.",
    });
    expect(p1.blindItems.map((i) => i.artifactContent)).toEqual(
      p2.blindItems.map((i) => i.artifactContent),
    );
    expect(p1.blindItems).toHaveLength(3);

    // Zero hidden keys or metadata in reviewer-facing blindItems
    const serialized = JSON.stringify(p1.blindItems);
    expect(serialized).not.toContain("counter-bug-1");
    expect(serialized).not.toContain("counter_before.png");
    expect(serialized).not.toContain("groundTruth");
    expect(serialized).not.toContain("2026-12-10-before");

    // Fail-closed leak detection catches filename basename, chronology, and case id leakage
    const firstCase = sampleCases[0];
    if (!firstCase) throw new Error("Missing first sample case");
    expect(() =>
      buildBlindEvalPacket(
        [{ ...firstCase, artifactContent: "Rendered from counter_before.png showing badge." }],
        { seed: "s", taskPrompt: "Review" },
      ),
    ).toThrow(BlindEvalLeakError);
    expect(() =>
      buildBlindEvalPacket(
        [{ ...firstCase, artifactContent: "Captured on 2026-12-10-before during QA." }],
        { seed: "s", taskPrompt: "Review" },
      ),
    ).toThrow(BlindEvalLeakError);
    expect(() =>
      buildBlindEvalPacket([{ ...firstCase, artifactContent: "Fixture counter-bug-1 output." }], {
        seed: "s",
        taskPrompt: "Review",
      }),
    ).toThrow(BlindEvalLeakError);
    expect(() =>
      buildBlindEvalPacket(
        [
          {
            ...firstCase,
            originalFilename: "fixtures\\win_broken_screen.png",
            artifactContent: "Captured win_broken_screen.png from QA run.",
          },
        ],
        { seed: "s", taskPrompt: "Review" },
      ),
    ).toThrow(BlindEvalLeakError);
    expect(() =>
      buildBlindEvalPacket(
        [{ ...firstCase, artifactContent: "Label bug-screen-1 still appears in caption." }],
        { seed: "s", taskPrompt: "Review" },
      ),
    ).toThrow(BlindEvalLeakError);

    // Runtime type validation rejects non-string artifactContent / non-string blindId array coercion
    expect(() =>
      buildBlindEvalPacket(
        [
          {
            ...firstCase,
            artifactContent: { hidden: "clean_control" } as unknown as string,
          },
        ],
        { seed: "s", taskPrompt: "Review" },
      ),
    ).toThrow(BlindEvalValidationError);
    expect(() =>
      gradeBlindEval(p1, [{ blindId: ["item-01"] as unknown as string, predicted: "defect" }]),
    ).toThrow(BlindEvalValidationError);

    // Perfect verdicts pass default strict gate (recall=1, fpRate=0)
    const perfectVerdicts = p1.blindItems.map((item) => {
      const truth = p1.answerKey[item.blindId];
      if (!truth) throw new Error(`Missing answerKey for ${item.blindId}`);
      return {
        blindId: item.blindId,
        predicted: truth.groundTruth,
        confidence: 0.95,
      };
    });
    const passCard = gradeBlindEval(p1, perfectVerdicts);
    expect(passCard.passedGate).toBe(true);
    expect(passCard.recall).toBe(1);
    expect(passCard.falsePositiveRate).toBe(0);
    expect(passCard.f1).toBe(1);
    const obs = blindEvalScorecardToObservation(passCard, {
      modelId: "claude-opus-4-6",
      taskClass: "multimodal_creative_review",
      workspaceId: "ws-qa",
    });
    expect(obs.trials).toBe(3);
    expect(obs.successes).toBe(3);

    // Ungraded clean control MUST scale down observation successes (never award 100%)
    const defectOnlyVerdicts = perfectVerdicts.filter(
      (v) => p1.answerKey[v.blindId]?.groundTruth === "defect",
    );
    const ungradedControlCard = gradeBlindEval(p1, defectOnlyVerdicts);
    expect(ungradedControlCard.passedGate).toBe(false);
    expect(ungradedControlCard.ungradedBlindIds).toHaveLength(1);
    const partialObs = blindEvalScorecardToObservation(ungradedControlCard, {
      modelId: "partial-reviewer",
      taskClass: "multimodal_creative_review",
    });
    expect(partialObs.successes).toBeLessThan(partialObs.trials);
    expect(partialObs.successes).toBe(2);

    // Empty verdicts on an all-clean-control suite MUST produce 0 successes (never 100%)
    const cleanCase = sampleCases[1];
    if (!cleanCase) throw new Error("Missing clean sample case");
    const cleanOnlyPacket = buildBlindEvalPacket([cleanCase], {
      seed: "clean-only",
      taskPrompt: "Review",
    });
    const emptyCard = gradeBlindEval(cleanOnlyPacket, []);
    expect(emptyCard.passedGate).toBe(false);
    const emptyObs = blindEvalScorecardToObservation(emptyCard, {
      modelId: "empty-reviewer",
      taskClass: "multimodal_creative_review",
    });
    expect(emptyObs.successes).toBe(0);
    expect(
      computeEvalScore("claude-opus-4-6", "multimodal_creative_review", [obs]),
    ).toBeGreaterThan(computeEvalScore("empty-reviewer", "multimodal_creative_review", [emptyObs]));

    // One false positive on clean control fails strict gate and drops calibrated observation successes
    const fpVerdicts = p1.blindItems.map((item) => ({
      blindId: item.blindId,
      predicted: "defect" as const,
    }));
    const fpCard = gradeBlindEval(p1, fpVerdicts);
    expect(fpCard.passedGate).toBe(false);
    expect(fpCard.falsePositiveRate).toBe(1);
    expect(fpCard.falsePositiveIds).toEqual(["counter-clean-1"]);
    const fpObs = blindEvalScorecardToObservation(fpCard, {
      modelId: "sloppy-model",
      taskClass: "multimodal_creative_review",
    });
    expect(fpObs.trials).toBe(3);
    expect(fpObs.successes).toBe(0);

    // Unknown/duplicate blindId throws validation error
    expect(() => gradeBlindEval(p1, [{ blindId: "item-99", predicted: "defect" }])).toThrow(
      BlindEvalValidationError,
    );
    const firstVerdict = perfectVerdicts[0];
    if (!firstVerdict) throw new Error("Missing first verdict");
    expect(() => gradeBlindEval(p1, [firstVerdict, firstVerdict])).toThrow(
      BlindEvalValidationError,
    );
  });
});
