import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BlindEvalCase,
  BlindEvalLeakError,
  BlindEvalValidationError,
  HEADRACE_HEADROOM_HELD_ENV,
  HeadroomDeferredError,
  type HostHeadroomSnapshot,
  blindEvalScorecardToObservation,
  buildBlindEvalPacket,
  evaluateHostHeadroom,
  gradeBlindEval,
  parseDarwinMemoryPressure,
  parseDarwinSwapUsage,
  parseLinuxMeminfo,
  probeHostHeadroom,
  runContainerVerification,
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

  it("evaluates headroom thresholds, defers retryably under pressure, serializes via VaultLock, and allows nested calls without deadlocking", async () => {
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

    // Invalid bounds fail fast
    expect(() => evaluateHostHeadroom(healthySnap, { maxSwapUsedPercent: 150 })).toThrow(/<= 100/);

    const lockDir = makeTempDir("headrace-headroom-lock-");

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

    // Lock must be released after deferral -> next healthy call succeeds immediately!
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
        serializeLock: { lockDir, lockKey: "test-heavy", waitTimeoutMs: 0 },
        ignoreNestedEnv: true,
      },
      async (ctx) => {
        expect(ctx.nested).toBe(false);
        expect(ctx.envOverlay[HEADRACE_HEADROOM_HELD_ENV]).toBe("1");

        // Nested call in the same async context MUST NOT deadlock on the same lock
        const nestedRes = await withHostHeadroomGate(
          {
            serializeLock: { lockDir, lockKey: "test-heavy", waitTimeoutMs: 0 },
            ignoreNestedEnv: true,
          },
          async (innerCtx) => {
            expect(innerCtx.nested).toBe(true);
            return "nested-ok";
          },
          { probe: () => healthySnap },
        );
        expect(nestedRes).toBe("nested-ok");

        releaseOuter();
        await outerHold;
        return "outer-ok";
      },
      { probe: () => healthySnap },
    );

    await outerEntered;

    // Sibling concurrent caller (outside nested AsyncLocalStorage) MUST defer with HeadroomDeferredError
    await expect(
      withHostHeadroomGate(
        {
          serializeLock: { lockDir, lockKey: "test-heavy", waitTimeoutMs: 0 },
          ignoreNestedEnv: true,
        },
        async () => "sibling-should-defer",
        { probe: () => healthySnap },
      ),
    ).rejects.toBeInstanceOf(HeadroomDeferredError);

    finishOuter();
    expect(await outerPromise).toBe("outer-ok");

    // Live host probe returns sane finite values
    const live = probeHostHeadroom(os.tmpdir());
    expect(live.cpuCount).toBeGreaterThanOrEqual(1);
    expect(live.totalMemMb).toBeGreaterThan(0);
    expect(live.memoryFreePercent).toBeGreaterThanOrEqual(0);
    expect(live.memoryFreePercent).toBeLessThanOrEqual(100);
  });

  it("defers runContainerVerification before spawning runtime when headroomGate rejects", async () => {
    const tmp = makeTempDir("headrace-container-gate-");
    const checkoutDir = path.join(tmp, "repo");
    fs.mkdirSync(checkoutDir, { recursive: true });
    // Impossible free disk threshold (1000 TiB) guarantees immediate HeadroomDeferredError without spawning docker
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
  });
});

describe("v0.6.0 Blind-Control QA Evaluator Harness", () => {
  const sampleCases: BlindEvalCase[] = [
    {
      id: "deckline-bug-1",
      groundTruth: "defect",
      expectedDefectSummary: "Card layout teaches wrong count",
      originalFilename: "deckline_broken_before.png",
      sourceLabel: "bug-screen-1",
      chronology: "2026-12-10-before",
      productFacts: "Hi-Lo counter displays +1 for 2-6 and -1 for 10-A.",
      artifactContent: "Header shows card 10 labeled +1 in green badge.",
    },
    {
      id: "deckline-clean-1",
      groundTruth: "clean_control",
      originalFilename: "deckline_fixed_after.png",
      sourceLabel: "clean-screen-1",
      chronology: "2026-12-12-after",
      productFacts: "Hi-Lo counter displays +1 for 2-6 and -1 for 10-A.",
      artifactContent: "Header shows card 10 labeled -1 in red badge.",
    },
    {
      id: "smallproofs-bug-2",
      groundTruth: "defect",
      expectedDefectSummary: "Spoken latch vs visible CATCH mismatch",
      originalFilename: "toaster_v1_err.mp4",
      productFacts: "On-screen callout labels must match spoken narration terminology.",
      artifactContent: "Narration says 'spring latch releases' while diagram points to 'CATCH'.",
    },
  ];

  it("shuffles deterministically, strips hidden metadata, rejects answer leaks, and grades recall/FP strictly", () => {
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
    expect(serialized).not.toContain("deckline-bug-1");
    expect(serialized).not.toContain("deckline_broken_before.png");
    expect(serialized).not.toContain("groundTruth");
    expect(serialized).not.toContain("2026-12-10-before");

    // Fail-closed leak detection catches filename or groundTruth token leakage
    const firstCase = sampleCases[0];
    if (!firstCase) throw new Error("Missing first sample case");
    expect(() =>
      buildBlindEvalPacket(
        [
          {
            ...firstCase,
            artifactContent: "Screenshot from deckline_broken_before.png shows badge.",
          },
        ],
        { seed: "s", taskPrompt: "Review" },
      ),
    ).toThrow(BlindEvalLeakError);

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

    // One false positive on clean control fails strict gate and drops calibrated observation successes
    const fpVerdicts = p1.blindItems.map((item) => ({
      blindId: item.blindId,
      predicted: "defect" as const,
    }));
    const fpCard = gradeBlindEval(p1, fpVerdicts);
    expect(fpCard.passedGate).toBe(false);
    expect(fpCard.falsePositiveRate).toBe(1);
    expect(fpCard.falsePositiveIds).toEqual(["deckline-clean-1"]);
    const fpObs = blindEvalScorecardToObservation(fpCard, {
      modelId: "sloppy-model",
      taskClass: "multimodal_creative_review",
    });
    expect(fpObs.trials).toBe(3);
    expect(fpObs.successes).toBe(0);

    // Missing verdict fails closed; unknown/duplicate blindId throws validation error
    const partialCard = gradeBlindEval(p1, perfectVerdicts.slice(0, 2));
    expect(partialCard.passedGate).toBe(false);
    expect(partialCard.ungradedBlindIds).toHaveLength(1);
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
