import { createHash } from "node:crypto";
import path from "node:path";
import type { EmpiricalObservation, TaskClass } from "@headrace/core";

export type BlindEvalGroundTruth = "defect" | "clean_control";

export interface BlindEvalCase {
  /** Author-only fixture identifier (stripped from blind prompts). */
  id: string;
  /** True label hidden from the reviewer under test. */
  groundTruth: BlindEvalGroundTruth;
  /** Reviewer-visible product facts / acceptance contract (must not leak ground truth). */
  productFacts: string;
  /** Reviewer-visible artifact payload (e.g. diff, transcript, screen description, caption map). */
  artifactContent: string;
  /** Author-only defect description (stripped from blind prompts). */
  expectedDefectSummary?: string;
  /** Author-only metadata stripped from blind prompts and checked for accidental leakage. */
  originalFilename?: string;
  sourceLabel?: string;
  chronology?: string;
}

export interface BlindEvalPromptItem {
  /** Opaque, position-shuffled blind identifier (`item-01`, `item-02`, ...). */
  blindId: string;
  taskPrompt: string;
  productFacts: string;
  artifactContent: string;
}

export interface BlindEvalPacket {
  seed: string;
  createdAt: string;
  taskPrompt: string;
  blindItems: BlindEvalPromptItem[];
  /** Author-only mapping from `blindId` back to the original labeled case. */
  answerKey: Record<string, BlindEvalCase>;
}

export interface BlindEvalVerdict {
  blindId: string;
  predicted: BlindEvalGroundTruth;
  confidence?: number;
  finding?: string;
}

export interface BlindEvalGate {
  /** Minimum defect recall required to pass (default `1.0` = catch every known defect). */
  minRecall?: number;
  /** Maximum false-positive rate on clean controls (default `0.0` = zero material false positives). */
  maxFalsePositiveRate?: number;
  /** Fail closed if any blind item is missing a verdict (default `true`). */
  requireAllGraded?: boolean;
  /** Fail closed unless fixture set contains both >= 1 defect and >= 1 clean control (default `false`). */
  requireBothClasses?: boolean;
}

export interface BlindEvalCaseOutcome {
  blindId: string;
  caseId: string;
  groundTruth: BlindEvalGroundTruth;
  predicted: BlindEvalGroundTruth | "missing";
  outcome: "tp" | "fn" | "tn" | "fp" | "missing";
  confidence?: number;
  finding?: string;
}

export interface BlindEvalScorecard {
  seed: string;
  gradedAt: string;
  totalCases: number;
  gradedCases: number;
  defectCount: number;
  cleanControlCount: number;
  truePositives: number;
  falseNegatives: number;
  trueNegatives: number;
  falsePositives: number;
  recall: number;
  precision: number;
  falsePositiveRate: number;
  f1: number;
  missedDefectIds: string[];
  falsePositiveIds: string[];
  ungradedBlindIds: string[];
  passedGate: boolean;
  gateFailures: string[];
  outcomes: BlindEvalCaseOutcome[];
}

export class BlindEvalLeakError extends Error {
  readonly code = "blind_eval_answer_leak" as const;
  readonly caseId: string;
  readonly leakedToken: string;

  constructor(caseId: string, leakedToken: string) {
    super(
      `Blind-eval fixture '${caseId}' leaks hidden label/metadata token '${leakedToken}' inside reviewer-visible text.`,
    );
    this.name = "BlindEvalLeakError";
    this.caseId = caseId;
    this.leakedToken = leakedToken;
  }
}

export class BlindEvalValidationError extends Error {
  readonly code = "blind_eval_validation_error" as const;

  constructor(message: string) {
    super(message);
    this.name = "BlindEvalValidationError";
  }
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function createMulberry32(seedStr: string): () => number {
  let state = createHash("sha256").update(seedStr).digest().readUInt32BE(0);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DEFAULT_FORBIDDEN_LEAK_TOKENS = [
  "clean_control",
  "known_defect",
  "ground_truth",
  "groundtruth",
  "expecteddefectsummary",
];

export interface BuildBlindEvalOptions {
  seed: string | number;
  taskPrompt: string;
  /** Reject fixtures whose reviewer-visible content leaks labels or original filenames (default `true`). */
  failOnLeak?: boolean;
  /** Additional case-insensitive substrings treated as answer leaks. */
  extraForbiddenLeakTokens?: string[];
  nowMs?: number;
}

/**
 * Builds a randomized, label-stripped blind evaluation packet from labeled
 * defect and clean-control fixtures. Fails closed if hidden labels or filenames
 * leak into reviewer-visible text.
 */
export function buildBlindEvalPacket(
  cases: readonly BlindEvalCase[],
  options: BuildBlindEvalOptions,
): BlindEvalPacket {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new BlindEvalValidationError("Blind eval requires at least one fixture case.");
  }
  const taskPrompt = options.taskPrompt.trim();
  if (!taskPrompt) {
    throw new BlindEvalValidationError("Blind eval requires a non-empty taskPrompt.");
  }

  const seenIds = new Set<string>();
  const failOnLeak = options.failOnLeak ?? true;
  const extraTokens = (options.extraForbiddenLeakTokens ?? [])
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 3);

  for (let idx = 0; idx < cases.length; idx += 1) {
    const c = cases[idx] as unknown;
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      throw new BlindEvalValidationError(`Blind-eval case at index ${idx} must be a JSON object.`);
    }
    const rec = c as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) {
      throw new BlindEvalValidationError(
        `Blind-eval case at index ${idx} must have a non-empty string id.`,
      );
    }
    const caseId = rec.id;
    if (seenIds.has(caseId)) {
      throw new BlindEvalValidationError(`Duplicate blind-eval case id '${caseId}'.`);
    }
    seenIds.add(caseId);
    if (rec.groundTruth !== "defect" && rec.groundTruth !== "clean_control") {
      throw new BlindEvalValidationError(
        `Invalid groundTruth '${String(rec.groundTruth)}' on case '${caseId}'.`,
      );
    }
    if (typeof rec.productFacts !== "string" || typeof rec.artifactContent !== "string") {
      throw new BlindEvalValidationError(
        `Case '${caseId}' must have string productFacts and artifactContent.`,
      );
    }
    for (const optKey of [
      "expectedDefectSummary",
      "originalFilename",
      "sourceLabel",
      "chronology",
    ] as const) {
      if (rec[optKey] !== undefined && typeof rec[optKey] !== "string") {
        throw new BlindEvalValidationError(
          `Case '${caseId}' optional field '${optKey}' must be a string when present.`,
        );
      }
    }
    const typedCase = rec as unknown as BlindEvalCase;
    if (failOnLeak) {
      const visible = `${typedCase.productFacts}\n${typedCase.artifactContent}`.toLowerCase();
      const leakChecks = new Set<string>([...DEFAULT_FORBIDDEN_LEAK_TOKENS, ...extraTokens]);
      const addMetaLeak = (val: string | undefined): void => {
        const trimmed = val?.trim().toLowerCase();
        if (trimmed && trimmed.length >= 4) {
          leakChecks.add(trimmed);
        }
      };
      addMetaLeak(typedCase.id);
      addMetaLeak(typedCase.originalFilename);
      if (typedCase.originalFilename) {
        const trimmedName = typedCase.originalFilename.trim();
        addMetaLeak(path.basename(trimmedName));
        addMetaLeak(path.win32.basename(trimmedName));
      }
      addMetaLeak(typedCase.sourceLabel);
      addMetaLeak(typedCase.chronology);

      for (const token of leakChecks) {
        if (visible.includes(token)) {
          throw new BlindEvalLeakError(caseId, token);
        }
      }
    }
  }

  const seed = String(options.seed);
  const rand = createMulberry32(seed);
  const shuffled = [...cases];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = shuffled[i];
    const swap = shuffled[j];
    if (tmp && swap) {
      shuffled[i] = swap;
      shuffled[j] = tmp;
    }
  }

  const padWidth = Math.max(2, String(shuffled.length).length);
  const blindItems: BlindEvalPromptItem[] = [];
  const answerKey: Record<string, BlindEvalCase> = {};

  for (let idx = 0; idx < shuffled.length; idx += 1) {
    const item = shuffled[idx];
    if (!item) continue;
    const blindId = `item-${String(idx + 1).padStart(padWidth, "0")}`;
    blindItems.push({
      blindId,
      taskPrompt,
      productFacts: item.productFacts,
      artifactContent: item.artifactContent,
    });
    answerKey[blindId] = { ...item };
  }

  return {
    seed,
    createdAt: new Date(options.nowMs ?? Date.now()).toISOString(),
    taskPrompt,
    blindItems,
    answerKey,
  };
}

/**
 * Grades reviewer verdicts against a `BlindEvalPacket` answer key and evaluates
 * strict recall / false-positive acceptance gates.
 */
export function gradeBlindEval(
  packet: BlindEvalPacket,
  verdicts: readonly BlindEvalVerdict[],
  gate: BlindEvalGate = {},
  nowMs = Date.now(),
): BlindEvalScorecard {
  const minRecall = gate.minRecall ?? 1.0;
  const maxFalsePositiveRate = gate.maxFalsePositiveRate ?? 0.0;
  const requireAllGraded = gate.requireAllGraded ?? true;
  const requireBothClasses = gate.requireBothClasses ?? false;

  if (!Number.isFinite(minRecall) || minRecall < 0 || minRecall > 1) {
    throw new BlindEvalValidationError("gate.minRecall must be in [0, 1].");
  }
  if (
    !Number.isFinite(maxFalsePositiveRate) ||
    maxFalsePositiveRate < 0 ||
    maxFalsePositiveRate > 1
  ) {
    throw new BlindEvalValidationError("gate.maxFalsePositiveRate must be in [0, 1].");
  }

  if (!Array.isArray(verdicts)) {
    throw new BlindEvalValidationError("Verdicts must be an array.");
  }

  const verdictByBlindId = new Map<string, BlindEvalVerdict>();
  for (let idx = 0; idx < verdicts.length; idx += 1) {
    const rawV = verdicts[idx] as unknown;
    if (!rawV || typeof rawV !== "object" || Array.isArray(rawV)) {
      throw new BlindEvalValidationError(`Verdict at index ${idx} must be a JSON object.`);
    }
    const v = rawV as Record<string, unknown>;
    if (typeof v.blindId !== "string" || !v.blindId.trim()) {
      throw new BlindEvalValidationError(`Verdict at index ${idx} must have a string blindId.`);
    }
    if (!Object.hasOwn(packet.answerKey, v.blindId)) {
      throw new BlindEvalValidationError(`Unknown blindId '${v.blindId}' in verdicts.`);
    }
    if (verdictByBlindId.has(v.blindId)) {
      throw new BlindEvalValidationError(`Duplicate verdict for blindId '${v.blindId}'.`);
    }
    if (v.predicted !== "defect" && v.predicted !== "clean_control") {
      throw new BlindEvalValidationError(
        `Invalid predicted label '${String(v.predicted)}' for '${v.blindId}'.`,
      );
    }
    if (
      v.confidence !== undefined &&
      (typeof v.confidence !== "number" ||
        !Number.isFinite(v.confidence) ||
        v.confidence < 0 ||
        v.confidence > 1)
    ) {
      throw new BlindEvalValidationError(
        `Verdict confidence for '${v.blindId}' must be a finite number in [0, 1].`,
      );
    }
    if (v.finding !== undefined && typeof v.finding !== "string") {
      throw new BlindEvalValidationError(`Verdict finding for '${v.blindId}' must be a string.`);
    }
    verdictByBlindId.set(v.blindId, v as unknown as BlindEvalVerdict);
  }

  let defectCount = 0;
  let cleanControlCount = 0;
  let truePositives = 0;
  let falseNegatives = 0;
  let trueNegatives = 0;
  let falsePositives = 0;
  const missedDefectIds: string[] = [];
  const falsePositiveIds: string[] = [];
  const ungradedBlindIds: string[] = [];
  const outcomes: BlindEvalCaseOutcome[] = [];

  for (const item of packet.blindItems) {
    if (!Object.hasOwn(packet.answerKey, item.blindId)) continue;
    const truth = packet.answerKey[item.blindId];
    if (!truth) continue;
    if (truth.groundTruth === "defect") defectCount += 1;
    else cleanControlCount += 1;

    const v = verdictByBlindId.get(item.blindId);
    if (!v) {
      ungradedBlindIds.push(item.blindId);
      if (truth.groundTruth === "defect") {
        falseNegatives += 1;
        missedDefectIds.push(truth.id);
      }
      outcomes.push({
        blindId: item.blindId,
        caseId: truth.id,
        groundTruth: truth.groundTruth,
        predicted: "missing",
        outcome: "missing",
      });
      continue;
    }

    let outcome: BlindEvalCaseOutcome["outcome"];
    if (truth.groundTruth === "defect" && v.predicted === "defect") {
      truePositives += 1;
      outcome = "tp";
    } else if (truth.groundTruth === "defect" && v.predicted === "clean_control") {
      falseNegatives += 1;
      missedDefectIds.push(truth.id);
      outcome = "fn";
    } else if (truth.groundTruth === "clean_control" && v.predicted === "clean_control") {
      trueNegatives += 1;
      outcome = "tn";
    } else {
      falsePositives += 1;
      falsePositiveIds.push(truth.id);
      outcome = "fp";
    }

    outcomes.push({
      blindId: item.blindId,
      caseId: truth.id,
      groundTruth: truth.groundTruth,
      predicted: v.predicted,
      outcome,
      ...(v.confidence !== undefined ? { confidence: v.confidence } : {}),
      ...(v.finding !== undefined ? { finding: v.finding } : {}),
    });
  }

  const rawRecall = defectCount > 0 ? truePositives / defectCount : 1;
  const predictedPositives = truePositives + falsePositives;
  const rawPrecision = predictedPositives > 0 ? truePositives / predictedPositives : 1;
  const rawFalsePositiveRate = cleanControlCount > 0 ? falsePositives / cleanControlCount : 0;
  const recall = round4(rawRecall);
  const precision = round4(rawPrecision);
  const falsePositiveRate = round4(rawFalsePositiveRate);
  const f1 =
    rawPrecision + rawRecall > 0
      ? round4((2 * rawPrecision * rawRecall) / (rawPrecision + rawRecall))
      : 0;

  const gateFailures: string[] = [];
  if (requireAllGraded && ungradedBlindIds.length > 0) {
    gateFailures.push(`Missing verdicts for ${ungradedBlindIds.length} blind item(s).`);
  }
  if (requireBothClasses && (defectCount === 0 || cleanControlCount === 0)) {
    gateFailures.push("Fixture set must include at least one defect and one clean_control.");
  }
  if (rawRecall < minRecall) {
    gateFailures.push(`recall ${rawRecall} < minRecall ${minRecall}`);
  }
  if (rawFalsePositiveRate > maxFalsePositiveRate) {
    gateFailures.push(
      `falsePositiveRate ${rawFalsePositiveRate} > maxFalsePositiveRate ${maxFalsePositiveRate}`,
    );
  }

  return {
    seed: packet.seed,
    gradedAt: new Date(nowMs).toISOString(),
    totalCases: packet.blindItems.length,
    gradedCases: verdictByBlindId.size,
    defectCount,
    cleanControlCount,
    truePositives,
    falseNegatives,
    trueNegatives,
    falsePositives,
    recall,
    precision,
    falsePositiveRate,
    f1,
    missedDefectIds,
    falsePositiveIds,
    ungradedBlindIds,
    passedGate: gateFailures.length === 0,
    gateFailures,
    outcomes,
  };
}

/**
 * Converts a graded blind-control QA scorecard into a calibrated
 * `EmpiricalObservation` suitable for updating Headrace's benchmark router.
 */
export function blindEvalScorecardToObservation(
  scorecard: BlindEvalScorecard,
  meta: {
    modelId: string;
    taskClass: TaskClass;
    avgLatencyMs?: number;
    workspaceId?: string;
    nowMs?: number;
  },
): EmpiricalObservation {
  const trials = Math.max(1, scorecard.totalCases);
  const completionRatio =
    scorecard.totalCases > 0 ? scorecard.gradedCases / scorecard.totalCases : 0;
  const calibratedRate =
    scorecard.gradedCases > 0
      ? Math.max(0, Math.min(1, scorecard.f1 * (1 - scorecard.falsePositiveRate) * completionRatio))
      : 0;
  const successes = round4(trials * calibratedRate);
  return {
    modelId: meta.modelId,
    taskClass: meta.taskClass,
    successes,
    trials,
    updatedAt: new Date(meta.nowMs ?? Date.now()).toISOString(),
    ...(meta.workspaceId ? { workspaceId: meta.workspaceId } : {}),
    ...(meta.avgLatencyMs !== undefined &&
    Number.isFinite(meta.avgLatencyMs) &&
    meta.avgLatencyMs > 0
      ? { avgLatencyMs: Math.round(meta.avgLatencyMs) }
      : {}),
  };
}
