import type { ArenaRunRecord } from "./arena.js";
import { computeEvalScore } from "./benchmarks.js";
import { assertSafeWorkspaceId, redactPotentialSecrets } from "./hiveMemory.js";
import { type HeadraceStore, assertNotSymlink } from "./store.js";
import type {
  EmpiricalObservation,
  SpilloverLedgerEntry,
  SwarmAgentRole,
  SwarmRunRecord,
  TaskClass,
} from "./types.js";
import { withVaultLock } from "./vaultLock.js";

export const DEFAULT_CALIBRATION_MIN_SAMPLES = 3;
export const MAX_CALIBRATION_MIN_SAMPLES = 100;
export const DEFAULT_CALIBRATION_WINDOW_DAYS = 30;
export const MAX_CALIBRATION_WINDOW_DAYS = 365;
export const MAX_CALIBRATION_LEDGER_SCAN = 10_000;
export const LEDGER_SAMPLE_WEIGHT = 0.25;
export const MAX_LEDGER_EFFECTIVE_TRIALS_PER_PAIR = 10;

const DAY_MS = 86_400_000;
const DEDUP_WINDOW_MS = 2_500;
const EVAL_OBSERVATIONS_LOCK_KEY = "eval-observations";
const MAX_RUN_SCAN = 200;

const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set<TaskClass>([
  "architecture_planning",
  "backend_implementation",
  "frontend_ui_design",
  "bug_triage_debugging",
  "adversarial_code_review",
  "browser_e2e_qa",
  "mobile_qa",
  "multimodal_creative_review",
  "copy_and_scriptwriting",
  "quant_math_modeling",
  "fast_indexing_grep",
]);

const DEFAULT_TASK_CLASS_BY_ROLE: Record<SwarmAgentRole, TaskClass> = {
  architect: "architecture_planning",
  implementer: "backend_implementation",
  reviewer: "adversarial_code_review",
  qa: "browser_e2e_qa",
  researcher: "architecture_planning",
  verifier: "bug_triage_debugging",
  synthesizer: "architecture_planning",
};

const FORBIDDEN_KEYS = new Set([".", "..", "__proto__", "constructor", "prototype"]);
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const STRICT_INT_RE = /^\d+$/;
const EMAIL_SUBSTR_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH_RE = /^[0-9a-f]{32,}$/i;
const HOST_PATH_PREFIX_RE =
  /^(?:[a-zA-Z]:[\\/]|(?:Users|home|private|var|tmp|etc|opt|usr|root|Volumes|System|Library)\/)/i;
const SECRET_ID_RE =
  /^(?:sk-[A-Za-z0-9._-]{6,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|AIza[0-9A-Za-z_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{6,}|glpat-[A-Za-z0-9_-]{6,}|ya29\.[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9]{10,}|(?:gsk|hf)_[A-Za-z0-9]{10,}|eyJ[A-Za-z0-9_-]{10,}\.)/;

export class CalibrationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CalibrationValidationError";
  }
}

export interface CalibrationSourceBreakdown {
  arenaTrials: number;
  arenaJudgedTrials: number;
  arenaWins: number;
  arenaAvgJudgeScore: number | null;
  swarmTrials: number;
  swarmSuccesses: number;
  swarmFailures: number;
  ledgerCompletions: number;
}

export interface CalibrationPairStats {
  modelId: string;
  taskClass: TaskClass;
  totalSamples: number;
  effectiveTrials: number;
  effectiveSuccesses: number;
  empiricalSuccessRate: number;
  arenaWinRate: number | null;
  failureRate: number;
  latencySamples: number;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  avgTokensPerTask: number | null;
  priorScore: number;
  currentScore: number;
  calibratedScore: number;
  qualityDelta: number;
  deltaFromCurrent: number;
  eligible: boolean;
  alreadyApplied: boolean;
  lastObservedAt: string;
  sources: CalibrationSourceBreakdown;
}

export interface CalibrationReportSummary {
  totalPairs: number;
  eligiblePairs: number;
  proposedUpdates: number;
  appliedOverridesCount: number;
  arenaRunsScanned: number;
  swarmRunsScanned: number;
  ledgerEntriesScanned: number;
  largestPositiveDelta: { modelId: string; taskClass: TaskClass; qualityDelta: number } | null;
  largestNegativeDelta: { modelId: string; taskClass: TaskClass; qualityDelta: number } | null;
}

export interface CalibrationReport {
  schemaVersion: 1;
  generatedAt: string;
  minSamples: number;
  windowDays: number;
  entries: CalibrationPairStats[];
  proposedObservations: EmpiricalObservation[];
  summary: CalibrationReportSummary;
}

export interface ComputeCalibrationOptions {
  minSamples?: number;
  windowDays?: number;
  modelId?: string;
  taskClass?: TaskClass;
  customBenchmarkPriors?: Record<string, Partial<Record<TaskClass, number>>>;
  nowMs?: number;
  maxArenaRuns?: number;
  maxSwarmRuns?: number;
  maxLedgerEntries?: number;
}

export interface ApplyCalibrationOptions extends ComputeCalibrationOptions {
  mode?: "merge" | "replace";
  dryRun?: boolean;
  maxAutoDriftPct?: number;
}

export interface ApplyCalibrationResult {
  applied: boolean;
  dryRun: boolean;
  mode: "merge" | "replace";
  appliedCount: number;
  totalObservationsCount: number;
  report: CalibrationReport;
  blockedByDriftGuard?: boolean;
  driftBlockedPairs?: number;
  maxObservedDriftPct?: number;
}

export interface ResetCalibrationOptions {
  modelId?: string;
  taskClass?: TaskClass;
  nowMs?: number;
}

export interface ResetCalibrationResult {
  removedCount: number;
  remainingCount: number;
  resetAt: string;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function isValidTaskClass(raw: unknown): raw is TaskClass {
  return typeof raw === "string" && VALID_TASK_CLASSES.has(raw as TaskClass);
}

function isSafeCalibrationModelId(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || trimmed.length > 128) return false;
  if (FORBIDDEN_KEYS.has(trimmed) || FORBIDDEN_KEYS.has(trimmed.toLowerCase())) return false;
  if (!SAFE_MODEL_ID_RE.test(trimmed)) return false;
  if (trimmed.includes("..") || trimmed.includes("//") || trimmed.includes("://")) return false;
  if (HOST_PATH_PREFIX_RE.test(trimmed)) return false;
  let slashCount = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "/") slashCount += 1;
  }
  if (slashCount > 3) return false;
  if (EMAIL_SUBSTR_RE.test(trimmed)) return false;
  if (UUID_EXACT_RE.test(trimmed) || HEX_HASH_RE.test(trimmed)) return false;
  if (SECRET_ID_RE.test(trimmed)) return false;
  if (redactPotentialSecrets(trimmed) !== trimmed) return false;
  return true;
}

function parseBoundedIntParam(
  raw: unknown,
  fieldName: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  let parsed: number;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) {
      throw new CalibrationValidationError(
        `Invalid '${fieldName}': expected an integer between ${min} and ${max}.`,
      );
    }
    parsed = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!STRICT_INT_RE.test(trimmed)) {
      throw new CalibrationValidationError(
        `Invalid '${fieldName}': expected an integer between ${min} and ${max}.`,
      );
    }
    parsed = Number(trimmed);
  } else {
    throw new CalibrationValidationError(
      `Invalid '${fieldName}': expected an integer between ${min} and ${max}.`,
    );
  }
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new CalibrationValidationError(
      `Invalid '${fieldName}': must be between ${min} and ${max}.`,
    );
  }
  return parsed;
}

export function validateCalibrationFilter(input: {
  minSamples?: unknown;
  windowDays?: unknown;
  modelId?: unknown;
  taskClass?: unknown;
}): {
  minSamples: number;
  windowDays: number;
  modelId?: string;
  taskClass?: TaskClass;
} {
  const minSamples = parseBoundedIntParam(
    input.minSamples,
    "minSamples",
    1,
    MAX_CALIBRATION_MIN_SAMPLES,
    DEFAULT_CALIBRATION_MIN_SAMPLES,
  );
  const windowDays = parseBoundedIntParam(
    input.windowDays,
    "windowDays",
    1,
    MAX_CALIBRATION_WINDOW_DAYS,
    DEFAULT_CALIBRATION_WINDOW_DAYS,
  );

  let modelId: string | undefined;
  if (input.modelId !== undefined) {
    if (typeof input.modelId !== "string") {
      throw new CalibrationValidationError("Invalid 'modelId': must be a valid model identifier.");
    }
    const trimmed = input.modelId.trim();
    if (!isSafeCalibrationModelId(trimmed)) {
      throw new CalibrationValidationError(
        "Invalid 'modelId': must be a safe model identifier (no emails, host paths, secrets, or unsafe characters).",
      );
    }
    modelId = trimmed;
  }

  let taskClass: TaskClass | undefined;
  if (input.taskClass !== undefined) {
    if (typeof input.taskClass !== "string") {
      throw new CalibrationValidationError(
        `Invalid 'taskClass': expected one of ${[...VALID_TASK_CLASSES].join(", ")}.`,
      );
    }
    const trimmed = input.taskClass.trim();
    if (!isValidTaskClass(trimmed)) {
      throw new CalibrationValidationError(
        `Invalid 'taskClass' '${trimmed.slice(0, 64)}': expected one of ${[...VALID_TASK_CLASSES].join(", ")}.`,
      );
    }
    taskClass = trimmed;
  }

  return {
    minSamples,
    windowDays,
    ...(modelId !== undefined ? { modelId } : {}),
    ...(taskClass !== undefined ? { taskClass } : {}),
  };
}

/**
 * Deterministic linear-interpolated percentile rounded to nearest integer.
 * Expects `sortedAsc` sorted in ascending order.
 */
export function computePercentile(sortedAsc: readonly number[], p: number): number | null {
  if (!Array.isArray(sortedAsc) || sortedAsc.length === 0 || !Number.isFinite(p)) {
    return null;
  }
  const finiteValues: number[] = [];
  for (const value of sortedAsc) {
    if (typeof value === "number" && Number.isFinite(value)) {
      finiteValues.push(value);
    }
  }
  if (finiteValues.length === 0) return null;
  const clampedP = clamp(p, 0, 100);
  if (finiteValues.length === 1) {
    return Math.round(finiteValues[0] ?? 0);
  }
  const idx = (clampedP / 100) * (finiteValues.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const loVal = finiteValues[lo] ?? 0;
  const hiVal = finiteValues[hi] ?? loVal;
  if (lo === hi) return Math.round(loVal);
  const frac = idx - lo;
  return Math.round(loVal + frac * (hiVal - loVal));
}

interface DedupFingerprint {
  timestampMs: number;
  used: boolean;
}

interface PairAccumulator {
  modelId: string;
  taskClass: TaskClass;
  totalSamples: number;
  effectiveTrials: number;
  effectiveSuccesses: number;
  arenaTrials: number;
  arenaJudgedTrials: number;
  arenaWins: number;
  arenaJudgeScoreSum: number;
  arenaFailures: number;
  swarmTrials: number;
  swarmSuccesses: number;
  swarmFailures: number;
  ledgerCompletions: number;
  latencies: number[];
  tokenSum: number;
  tokenCount: number;
  maxTimestampMs: number | null;
}

function defaultTaskClassForRole(role: SwarmAgentRole | string | undefined): TaskClass {
  if (typeof role === "string" && Object.hasOwn(DEFAULT_TASK_CLASS_BY_ROLE, role)) {
    return DEFAULT_TASK_CLASS_BY_ROLE[role as SwarmAgentRole];
  }
  return "backend_implementation";
}

function dedupKey(modelId: string, taskClass: TaskClass, totalTokens: number): string {
  return `${modelId}\0${taskClass}\0${Math.max(0, Math.floor(totalTokens))}`;
}

function pairKey(modelId: string, taskClass: TaskClass): string {
  return `${modelId}\0${taskClass}`;
}

function sanitizeExistingObservations(
  observations: readonly EmpiricalObservation[] | undefined,
): EmpiricalObservation[] {
  if (!Array.isArray(observations)) return [];
  const safe: EmpiricalObservation[] = [];
  for (const obs of observations) {
    if (!obs || typeof obs !== "object") continue;
    if (!isSafeCalibrationModelId(obs.modelId)) continue;
    if (!isValidTaskClass(obs.taskClass)) continue;
    if (typeof obs.trials !== "number" || !Number.isFinite(obs.trials) || obs.trials <= 0) continue;
    if (typeof obs.successes !== "number" || !Number.isFinite(obs.successes) || obs.successes < 0) {
      continue;
    }
    let safeWorkspaceId: string | undefined;
    if (typeof obs.workspaceId === "string" && obs.workspaceId.trim()) {
      try {
        safeWorkspaceId = assertSafeWorkspaceId(obs.workspaceId);
      } catch {
        // Drop unsafe/host-path workspaceId values instead of re-persisting them.
      }
    }
    const updatedTs = parseTimestampMs(obs.updatedAt);
    safe.push({
      modelId: obs.modelId,
      taskClass: obs.taskClass,
      trials: obs.trials,
      successes: Math.min(obs.trials, obs.successes),
      updatedAt: updatedTs !== null ? new Date(updatedTs).toISOString() : new Date(0).toISOString(),
      ...(safeWorkspaceId !== undefined ? { workspaceId: safeWorkspaceId } : {}),
      ...(typeof obs.avgLatencyMs === "number" &&
      Number.isFinite(obs.avgLatencyMs) &&
      obs.avgLatencyMs > 0
        ? { avgLatencyMs: Math.round(obs.avgLatencyMs) }
        : {}),
      ...(typeof obs.avgTokensPerTask === "number" &&
      Number.isFinite(obs.avgTokensPerTask) &&
      obs.avgTokensPerTask > 0
        ? { avgTokensPerTask: Math.round(obs.avgTokensPerTask) }
        : {}),
    });
  }
  return safe;
}

function loadSafeExistingObservations(store: HeadraceStore): EmpiricalObservation[] {
  const rawExisting: unknown = store.loadObservations();
  return Array.isArray(rawExisting) ? sanitizeExistingObservations(rawExisting) : [];
}

function observationsMatchExactly(
  existing: EmpiricalObservation | undefined,
  proposed: EmpiricalObservation,
): boolean {
  if (!existing) return false;
  if (existing.workspaceId !== undefined) return false;
  if (existing.modelId !== proposed.modelId || existing.taskClass !== proposed.taskClass) {
    return false;
  }
  if (Math.abs(existing.trials - proposed.trials) >= 1e-4) return false;
  if (Math.abs(existing.successes - proposed.successes) >= 1e-4) return false;
  if (existing.updatedAt !== proposed.updatedAt) return false;
  if ((existing.avgLatencyMs ?? null) !== (proposed.avgLatencyMs ?? null)) return false;
  if ((existing.avgTokensPerTask ?? null) !== (proposed.avgTokensPerTask ?? null)) return false;
  return true;
}

function compareDeltaTieBreak(a: CalibrationPairStats, b: CalibrationPairStats): number {
  if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
  if (b.totalSamples !== a.totalSamples) return b.totalSamples - a.totalSamples;
  const modelCmp = a.modelId.localeCompare(b.modelId);
  if (modelCmp !== 0) return modelCmp;
  return a.taskClass.localeCompare(b.taskClass);
}

/**
 * Pure deterministic aggregator operating on supplied records (ideal for unit testing).
 */
export function computeCalibrationFromRecords(params: {
  arenaRuns: readonly ArenaRunRecord[];
  swarmRuns: readonly SwarmRunRecord[];
  ledgerEntries: readonly SpilloverLedgerEntry[];
  existingObservations?: readonly EmpiricalObservation[];
  options?: ComputeCalibrationOptions;
}): CalibrationReport {
  const opts = params.options ?? {};
  const validated = validateCalibrationFilter({
    minSamples: opts.minSamples,
    windowDays: opts.windowDays,
    modelId: opts.modelId,
    taskClass: opts.taskClass,
  });
  const nowMs =
    typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const cutoffMs = nowMs - validated.windowDays * DAY_MS;
  const generatedAt = new Date(nowMs).toISOString();

  const maxArenaRuns = clamp(Math.floor(opts.maxArenaRuns ?? MAX_RUN_SCAN), 1, MAX_RUN_SCAN);
  const maxSwarmRuns = clamp(Math.floor(opts.maxSwarmRuns ?? MAX_RUN_SCAN), 1, MAX_RUN_SCAN);
  const maxLedgerEntries = clamp(
    Math.floor(opts.maxLedgerEntries ?? MAX_CALIBRATION_LEDGER_SCAN),
    1,
    MAX_CALIBRATION_LEDGER_SCAN,
  );

  const existingObservations = sanitizeExistingObservations(params.existingObservations);
  const pairs = new Map<string, PairAccumulator>();
  const dedupIndex = new Map<string, DedupFingerprint[]>();

  const getOrCreatePair = (modelId: string, taskClass: TaskClass): PairAccumulator => {
    const key = pairKey(modelId, taskClass);
    let acc = pairs.get(key);
    if (!acc) {
      acc = {
        modelId,
        taskClass,
        totalSamples: 0,
        effectiveTrials: 0,
        effectiveSuccesses: 0,
        arenaTrials: 0,
        arenaJudgedTrials: 0,
        arenaWins: 0,
        arenaJudgeScoreSum: 0,
        arenaFailures: 0,
        swarmTrials: 0,
        swarmSuccesses: 0,
        swarmFailures: 0,
        ledgerCompletions: 0,
        latencies: [],
        tokenSum: 0,
        tokenCount: 0,
        maxTimestampMs: null,
      };
      pairs.set(key, acc);
    }
    return acc;
  };

  const recordTimestamp = (acc: PairAccumulator, tsMs: number | null): void => {
    if (tsMs !== null && (acc.maxTimestampMs === null || tsMs > acc.maxTimestampMs)) {
      acc.maxTimestampMs = tsMs;
    }
  };

  const recordDedupFingerprint = (
    modelId: string,
    taskClass: TaskClass,
    totalTokens: number,
    timestampMs: number | null,
  ): void => {
    if (timestampMs === null) return;
    const key = dedupKey(modelId, taskClass, totalTokens);
    let list = dedupIndex.get(key);
    if (!list) {
      list = [];
      dedupIndex.set(key, list);
    }
    list.push({ timestampMs, used: false });
  };

  const consumeDedupMatch = (
    modelId: string,
    taskClass: TaskClass,
    totalTokens: number,
    timestampMs: number,
  ): boolean => {
    const key = dedupKey(modelId, taskClass, totalTokens);
    const list = dedupIndex.get(key);
    if (!list || list.length === 0) return false;
    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < list.length; i += 1) {
      const fp = list[i];
      if (!fp || fp.used) continue;
      const delta = Math.abs(fp.timestampMs - timestampMs);
      if (delta <= DEDUP_WINDOW_MS && delta < bestDelta) {
        bestDelta = delta;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      const matched = list[bestIdx];
      if (matched) matched.used = true;
      return true;
    }
    return false;
  };

  // 1. Arena runs
  let arenaRunsScanned = 0;
  const arenaSlice = params.arenaRuns.slice(0, maxArenaRuns);
  for (const run of arenaSlice) {
    if (!run || typeof run !== "object") continue;
    if (run.dryRun === true || run.status === "dry_run") continue;
    const runTsMs = parseTimestampMs(run.completedAt) ?? parseTimestampMs(run.createdAt);
    if (runTsMs !== null && runTsMs < cutoffMs) continue;
    if (!isValidTaskClass(run.taskClass)) continue;
    arenaRunsScanned += 1;

    if (validated.taskClass && run.taskClass !== validated.taskClass) continue;
    const taskClass = run.taskClass;

    const judgeCompleted = run.judge?.status === "completed" && Array.isArray(run.judge.scores);
    const judgeScores = judgeCompleted && run.judge ? run.judge.scores : [];
    const judgeScoreBySlot = new Map<number, number>();
    let maxJudgeScore = Number.NEGATIVE_INFINITY;
    for (const s of judgeScores) {
      if (
        s &&
        typeof s.contestantIndex === "number" &&
        typeof s.overallScore === "number" &&
        Number.isFinite(s.overallScore)
      ) {
        const clampedScore = clamp(s.overallScore, 0, 10);
        judgeScoreBySlot.set(s.contestantIndex, clampedScore);
        if (clampedScore > maxJudgeScore) maxJudgeScore = clampedScore;
      }
    }
    const explicitWinnerSlot =
      judgeCompleted && typeof run.judge?.winnerContestantIndex === "number"
        ? run.judge.winnerContestantIndex
        : undefined;
    const explicitWinnerScore =
      explicitWinnerSlot !== undefined ? judgeScoreBySlot.get(explicitWinnerSlot) : undefined;

    for (const c of run.contestants ?? []) {
      if (!c || typeof c !== "object") continue;
      if (c.status === "dry_run") continue;
      const rawModelId = typeof c.modelId === "string" ? c.modelId.trim() : "";
      if (!isSafeCalibrationModelId(rawModelId)) continue;
      if (validated.modelId && rawModelId !== validated.modelId) continue;

      const contestantTsMs = parseTimestampMs(c.completedAt) ?? runTsMs;
      if (contestantTsMs !== null && contestantTsMs < cutoffMs) continue;

      const acc = getOrCreatePair(rawModelId, taskClass);
      const failed = c.status === "failed" || c.status === "timed_out";
      acc.arenaTrials += 1;
      acc.totalSamples += 1;
      if (failed) acc.arenaFailures += 1;

      const slotScore = judgeScoreBySlot.get(c.slotIndex);
      if (slotScore !== undefined) {
        acc.arenaJudgedTrials += 1;
        acc.arenaJudgeScoreSum += slotScore;
        const isWinner =
          explicitWinnerSlot !== undefined
            ? c.slotIndex === explicitWinnerSlot ||
              (explicitWinnerScore !== undefined && slotScore === explicitWinnerScore)
            : Number.isFinite(maxJudgeScore) && maxJudgeScore > 0 && slotScore === maxJudgeScore;
        if (isWinner) {
          acc.arenaWins += 1;
        }
        acc.effectiveTrials += 1.0;
        acc.effectiveSuccesses += failed ? 0 : clamp01(slotScore / 10);
      } else {
        acc.effectiveTrials += 0.75;
        acc.effectiveSuccesses += failed ? 0 : 0.75;
      }

      if (
        c.status === "completed" &&
        typeof c.durationMs === "number" &&
        Number.isFinite(c.durationMs) &&
        c.durationMs > 0
      ) {
        acc.latencies.push(c.durationMs);
      }

      const totalTokens =
        typeof c.usage?.totalTokens === "number" &&
        Number.isFinite(c.usage.totalTokens) &&
        c.usage.totalTokens > 0
          ? c.usage.totalTokens
          : 0;
      if (totalTokens > 0) {
        acc.tokenSum += totalTokens;
        acc.tokenCount += 1;
      }

      recordTimestamp(acc, contestantTsMs);
      if (c.status === "completed") {
        recordDedupFingerprint(rawModelId, taskClass, totalTokens, contestantTsMs);
      }
    }
  }

  // 2. Swarm runs
  let swarmRunsScanned = 0;
  const swarmSlice = params.swarmRuns.slice(0, maxSwarmRuns);
  for (const run of swarmSlice) {
    if (!run || typeof run !== "object") continue;
    if (run.spec?.metadata?.dryRun === "true") continue;
    const runTsMs =
      parseTimestampMs(run.completedAt) ??
      parseTimestampMs(run.updatedAt) ??
      parseTimestampMs(run.createdAt);
    if (runTsMs !== null && runTsMs < cutoffMs) continue;
    swarmRunsScanned += 1;

    const workerSpecById = new Map((run.spec?.workers ?? []).map((w) => [w.id, w]));
    const allResults = [
      ...(Array.isArray(run.results) ? run.results : []),
      ...(run.synthesis ? [run.synthesis] : []),
    ];

    for (const r of allResults) {
      if (!r || typeof r !== "object") continue;
      if (r.status !== "completed" && r.status !== "failed") continue;
      const rawModelId = typeof r.modelId === "string" ? r.modelId.trim() : "";
      if (!isSafeCalibrationModelId(rawModelId)) continue;

      const workerSpec = workerSpecById.get(r.workerId);
      const specTaskClass =
        workerSpec?.taskClass ??
        (r === run.synthesis ? run.spec?.synthesizer?.taskClass : undefined);
      const taskClass: TaskClass = isValidTaskClass(specTaskClass)
        ? specTaskClass
        : defaultTaskClassForRole(r.role);

      if (validated.modelId && rawModelId !== validated.modelId) continue;
      if (validated.taskClass && taskClass !== validated.taskClass) continue;

      const workerTsMs = parseTimestampMs(r.completedAt) ?? runTsMs;
      if (workerTsMs !== null && workerTsMs < cutoffMs) continue;

      const acc = getOrCreatePair(rawModelId, taskClass);
      const completed = r.status === "completed";
      acc.swarmTrials += 1;
      acc.totalSamples += 1;
      if (completed) {
        acc.swarmSuccesses += 1;
      } else {
        acc.swarmFailures += 1;
      }
      acc.effectiveTrials += 1.0;
      acc.effectiveSuccesses += completed ? 1.0 : 0.0;

      if (
        completed &&
        typeof r.durationMs === "number" &&
        Number.isFinite(r.durationMs) &&
        r.durationMs > 0
      ) {
        acc.latencies.push(r.durationMs);
      }

      const rawTotalTokens =
        typeof r.usage?.totalTokens === "number" && Number.isFinite(r.usage.totalTokens)
          ? r.usage.totalTokens
          : (typeof r.usage?.inputTokens === "number" && Number.isFinite(r.usage.inputTokens)
              ? r.usage.inputTokens
              : 0) +
            (typeof r.usage?.outputTokens === "number" && Number.isFinite(r.usage.outputTokens)
              ? r.usage.outputTokens
              : 0);
      const totalTokens = rawTotalTokens > 0 ? rawTotalTokens : 0;
      if (totalTokens > 0) {
        acc.tokenSum += totalTokens;
        acc.tokenCount += 1;
      }

      recordTimestamp(acc, workerTsMs);
      if (completed || totalTokens > 0) {
        recordDedupFingerprint(rawModelId, taskClass, totalTokens, workerTsMs);
      }
    }
  }

  // 3. Bounded Spillover Ledger entries with anti-double-counting dedup
  let ledgerEntriesScanned = 0;
  const boundedLedger =
    params.ledgerEntries.length > maxLedgerEntries
      ? params.ledgerEntries.slice(-maxLedgerEntries)
      : params.ledgerEntries;

  for (const entry of boundedLedger) {
    if (!entry || typeof entry !== "object") continue;
    const tsMs = parseTimestampMs(entry.timestamp);
    if (tsMs === null || tsMs < cutoffMs || tsMs > nowMs) continue;
    ledgerEntriesScanned += 1;

    const rawModelId = typeof entry.modelId === "string" ? entry.modelId.trim() : "";
    if (!isSafeCalibrationModelId(rawModelId)) continue;
    if (!isValidTaskClass(entry.taskClass)) continue;
    if (validated.modelId && rawModelId !== validated.modelId) continue;
    if (validated.taskClass && entry.taskClass !== validated.taskClass) continue;

    const totalTokens =
      typeof entry.totalTokens === "number" &&
      Number.isFinite(entry.totalTokens) &&
      entry.totalTokens > 0
        ? Math.floor(entry.totalTokens)
        : 0;

    if (consumeDedupMatch(rawModelId, entry.taskClass, totalTokens, tsMs)) {
      continue;
    }

    const acc = getOrCreatePair(rawModelId, entry.taskClass);
    acc.ledgerCompletions += 1;
    acc.totalSamples += 1;
    if (totalTokens > 0) {
      acc.tokenSum += totalTokens;
      acc.tokenCount += 1;
    }
    recordTimestamp(acc, tsMs);
  }

  // 4. Finalize per-pair metrics and compute routeTask-identical scores
  const entries: CalibrationPairStats[] = [];
  const candidateObsByKey = new Map<string, EmpiricalObservation>();

  for (const acc of pairs.values()) {
    const ledgerEffective = Math.min(
      MAX_LEDGER_EFFECTIVE_TRIALS_PER_PAIR,
      acc.ledgerCompletions * LEDGER_SAMPLE_WEIGHT,
    );
    const totalEffectiveTrials = round4(acc.effectiveTrials + ledgerEffective);
    const totalEffectiveSuccesses = round4(
      Math.min(totalEffectiveTrials, acc.effectiveSuccesses + ledgerEffective),
    );
    const empiricalSuccessRate =
      totalEffectiveTrials > 0
        ? round4(clamp01(totalEffectiveSuccesses / totalEffectiveTrials))
        : 0;

    const arenaWinRate =
      acc.arenaJudgedTrials > 0 ? round4(clamp01(acc.arenaWins / acc.arenaJudgedTrials)) : null;
    const arenaAvgJudgeScore =
      acc.arenaJudgedTrials > 0
        ? round4(clamp(acc.arenaJudgeScoreSum / acc.arenaJudgedTrials, 0, 10))
        : null;

    const executionTrials = acc.arenaTrials + acc.swarmTrials;
    const executionFailures = acc.arenaFailures + acc.swarmFailures;
    const failureRate =
      executionTrials > 0 ? round4(clamp01(executionFailures / executionTrials)) : 0;

    const sortedLatencies = [...acc.latencies].sort((a, b) => a - b);
    const latencySamples = sortedLatencies.length;
    const avgLatencyMs =
      latencySamples > 0
        ? Math.round(sortedLatencies.reduce((sum, v) => sum + v, 0) / latencySamples)
        : null;
    const p50LatencyMs = computePercentile(sortedLatencies, 50);
    const p95LatencyMs = computePercentile(sortedLatencies, 95);

    const avgTokensPerTask = acc.tokenCount > 0 ? Math.round(acc.tokenSum / acc.tokenCount) : null;
    const lastObservedAt =
      acc.maxTimestampMs !== null ? new Date(acc.maxTimestampMs).toISOString() : generatedAt;
    const eligible = acc.totalSamples >= validated.minSamples;

    const candidateObs: EmpiricalObservation = {
      modelId: acc.modelId,
      taskClass: acc.taskClass,
      trials: totalEffectiveTrials,
      successes: totalEffectiveSuccesses,
      updatedAt: lastObservedAt,
      ...(avgLatencyMs !== null ? { avgLatencyMs } : {}),
      ...(avgTokensPerTask !== null ? { avgTokensPerTask } : {}),
    };

    const priorScore = round4(
      computeEvalScore(acc.modelId, acc.taskClass, [], {
        customBenchmarkPriors: opts.customBenchmarkPriors,
        nowMs,
      }),
    );
    const currentScore = round4(
      computeEvalScore(acc.modelId, acc.taskClass, existingObservations, {
        customBenchmarkPriors: opts.customBenchmarkPriors,
        nowMs,
      }),
    );
    const workspaceScopedExisting = existingObservations.filter(
      (o) =>
        o.modelId === acc.modelId && o.taskClass === acc.taskClass && o.workspaceId !== undefined,
    );
    const calibratedScore = round4(
      computeEvalScore(acc.modelId, acc.taskClass, [...workspaceScopedExisting, candidateObs], {
        customBenchmarkPriors: opts.customBenchmarkPriors,
        nowMs,
      }),
    );

    const qualityDelta = round4(calibratedScore - priorScore);
    const deltaFromCurrent = round4(calibratedScore - currentScore);

    const existingGlobal = existingObservations.find(
      (o) =>
        o.modelId === acc.modelId && o.taskClass === acc.taskClass && o.workspaceId === undefined,
    );
    const alreadyApplied = eligible && observationsMatchExactly(existingGlobal, candidateObs);

    if (eligible) {
      candidateObsByKey.set(pairKey(acc.modelId, acc.taskClass), candidateObs);
    }

    entries.push({
      modelId: acc.modelId,
      taskClass: acc.taskClass,
      totalSamples: acc.totalSamples,
      effectiveTrials: totalEffectiveTrials,
      effectiveSuccesses: totalEffectiveSuccesses,
      empiricalSuccessRate,
      arenaWinRate,
      failureRate,
      latencySamples,
      avgLatencyMs,
      p50LatencyMs,
      p95LatencyMs,
      avgTokensPerTask,
      priorScore,
      currentScore,
      calibratedScore,
      qualityDelta,
      deltaFromCurrent,
      eligible,
      alreadyApplied,
      lastObservedAt,
      sources: {
        arenaTrials: acc.arenaTrials,
        arenaJudgedTrials: acc.arenaJudgedTrials,
        arenaWins: acc.arenaWins,
        arenaAvgJudgeScore,
        swarmTrials: acc.swarmTrials,
        swarmSuccesses: acc.swarmSuccesses,
        swarmFailures: acc.swarmFailures,
        ledgerCompletions: acc.ledgerCompletions,
      },
    });
  }

  entries.sort((a, b) => {
    const absDiff = Math.abs(b.qualityDelta) - Math.abs(a.qualityDelta);
    if (absDiff !== 0) return absDiff;
    if (b.totalSamples !== a.totalSamples) return b.totalSamples - a.totalSamples;
    const modelCmp = a.modelId.localeCompare(b.modelId);
    if (modelCmp !== 0) return modelCmp;
    return a.taskClass.localeCompare(b.taskClass);
  });

  const proposedObservations: EmpiricalObservation[] = [];
  for (const entry of entries) {
    if (!entry.eligible) continue;
    const obs = candidateObsByKey.get(pairKey(entry.modelId, entry.taskClass));
    if (obs) proposedObservations.push(obs);
  }

  let largestPositive: CalibrationPairStats | null = null;
  let largestNegative: CalibrationPairStats | null = null;
  for (const entry of entries) {
    if (entry.qualityDelta > 0) {
      if (
        !largestPositive ||
        entry.qualityDelta > largestPositive.qualityDelta ||
        (entry.qualityDelta === largestPositive.qualityDelta &&
          compareDeltaTieBreak(entry, largestPositive) < 0)
      ) {
        largestPositive = entry;
      }
    }
    if (entry.qualityDelta < 0) {
      if (
        !largestNegative ||
        entry.qualityDelta < largestNegative.qualityDelta ||
        (entry.qualityDelta === largestNegative.qualityDelta &&
          compareDeltaTieBreak(entry, largestNegative) < 0)
      ) {
        largestNegative = entry;
      }
    }
  }

  const matchingExistingOverrides = existingObservations.filter(
    (o) =>
      (!validated.modelId || o.modelId === validated.modelId) &&
      (!validated.taskClass || o.taskClass === validated.taskClass),
  );

  const eligiblePairs = entries.filter((e) => e.eligible).length;
  const proposedUpdates = entries.filter((e) => e.eligible && !e.alreadyApplied).length;

  return projectSafeCalibrationReport({
    schemaVersion: 1,
    generatedAt,
    minSamples: validated.minSamples,
    windowDays: validated.windowDays,
    entries,
    proposedObservations,
    summary: {
      totalPairs: entries.length,
      eligiblePairs,
      proposedUpdates,
      appliedOverridesCount: matchingExistingOverrides.length,
      arenaRunsScanned,
      swarmRunsScanned,
      ledgerEntriesScanned,
      largestPositiveDelta: largestPositive
        ? {
            modelId: largestPositive.modelId,
            taskClass: largestPositive.taskClass,
            qualityDelta: largestPositive.qualityDelta,
          }
        : null,
      largestNegativeDelta: largestNegative
        ? {
            modelId: largestNegative.modelId,
            taskClass: largestNegative.taskClass,
            qualityDelta: largestNegative.qualityDelta,
          }
        : null,
    },
  });
}

function readBoundedRecentLedgerEntries(
  store: HeadraceStore,
  cutoffMs: number,
  nowMs: number,
  maxEntries: number,
): SpilloverLedgerEntry[] {
  const cap = clamp(Math.floor(maxEntries), 1, MAX_CALIBRATION_LEDGER_SCAN);
  const ring = new Array<SpilloverLedgerEntry>(cap);
  let writeCount = 0;
  for (const entry of store.iterateLedgerEntries()) {
    const tsMs = parseTimestampMs(entry.timestamp);
    if (tsMs === null || tsMs < cutoffMs || tsMs > nowMs) continue;
    ring[writeCount % cap] = entry;
    writeCount += 1;
  }
  if (writeCount <= cap) {
    return ring.slice(0, writeCount);
  }
  const start = writeCount % cap;
  return [...ring.slice(start), ...ring.slice(0, start)];
}

/**
 * Reads `store.listArenaRuns()`, `store.listSwarmRuns()`, `store.iterateLedgerEntries()`,
 * `store.loadObservations()`, and `store.loadCustomModels()` to build a safe CalibrationReport.
 */
export function computeStoreCalibration(
  store: HeadraceStore,
  options?: ComputeCalibrationOptions,
): CalibrationReport {
  const opts = options ?? {};
  const validated = validateCalibrationFilter({
    minSamples: opts.minSamples,
    windowDays: opts.windowDays,
    modelId: opts.modelId,
    taskClass: opts.taskClass,
  });
  const nowMs =
    typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const cutoffMs = nowMs - validated.windowDays * DAY_MS;

  const maxArenaRuns = clamp(Math.floor(opts.maxArenaRuns ?? MAX_RUN_SCAN), 1, MAX_RUN_SCAN);
  const maxSwarmRuns = clamp(Math.floor(opts.maxSwarmRuns ?? MAX_RUN_SCAN), 1, MAX_RUN_SCAN);
  const maxLedgerEntries = clamp(
    Math.floor(opts.maxLedgerEntries ?? MAX_CALIBRATION_LEDGER_SCAN),
    1,
    MAX_CALIBRATION_LEDGER_SCAN,
  );

  const arenaRuns = store.listArenaRuns(maxArenaRuns);
  const swarmRuns = store.listSwarmRuns(maxSwarmRuns);
  const ledgerEntries = readBoundedRecentLedgerEntries(store, cutoffMs, nowMs, maxLedgerEntries);
  const existingObservations = loadSafeExistingObservations(store);
  const customBenchmarkPriors =
    opts.customBenchmarkPriors ?? store.loadCustomModels().benchmarkPriors;

  return computeCalibrationFromRecords({
    arenaRuns,
    swarmRuns,
    ledgerEntries,
    existingObservations,
    options: {
      ...opts,
      minSamples: validated.minSamples,
      windowDays: validated.windowDays,
      ...(validated.modelId ? { modelId: validated.modelId } : {}),
      ...(validated.taskClass ? { taskClass: validated.taskClass } : {}),
      customBenchmarkPriors,
      nowMs,
      maxArenaRuns,
      maxSwarmRuns,
      maxLedgerEntries,
    },
  });
}

/**
 * Strips any unexpected fields and enforces zero-PII invariants on a CalibrationReport.
 */
export function projectSafeCalibrationReport(report: CalibrationReport): CalibrationReport {
  const safeEntries: CalibrationPairStats[] = [];
  for (const raw of report.entries ?? []) {
    if (!raw || typeof raw !== "object") continue;
    if (!isSafeCalibrationModelId(raw.modelId)) continue;
    if (!isValidTaskClass(raw.taskClass)) continue;

    const lastTs = parseTimestampMs(raw.lastObservedAt);
    const safeLastObservedAt =
      lastTs !== null ? new Date(lastTs).toISOString() : new Date(0).toISOString();
    const src = raw.sources ?? ({} as Partial<CalibrationSourceBreakdown>);

    safeEntries.push({
      modelId: raw.modelId,
      taskClass: raw.taskClass,
      totalSamples: nonNegInt(raw.totalSamples),
      effectiveTrials: round4(Math.max(0, Number(raw.effectiveTrials) || 0)),
      effectiveSuccesses: round4(
        clamp(
          Number(raw.effectiveSuccesses) || 0,
          0,
          Math.max(0, Number(raw.effectiveTrials) || 0),
        ),
      ),
      empiricalSuccessRate: round4(clamp01(Number(raw.empiricalSuccessRate) || 0)),
      arenaWinRate:
        raw.arenaWinRate === null || raw.arenaWinRate === undefined
          ? null
          : round4(clamp01(Number(raw.arenaWinRate))),
      failureRate: round4(clamp01(Number(raw.failureRate) || 0)),
      latencySamples: nonNegInt(raw.latencySamples),
      avgLatencyMs:
        typeof raw.avgLatencyMs === "number" &&
        Number.isFinite(raw.avgLatencyMs) &&
        raw.avgLatencyMs > 0
          ? Math.round(raw.avgLatencyMs)
          : null,
      p50LatencyMs:
        typeof raw.p50LatencyMs === "number" &&
        Number.isFinite(raw.p50LatencyMs) &&
        raw.p50LatencyMs > 0
          ? Math.round(raw.p50LatencyMs)
          : null,
      p95LatencyMs:
        typeof raw.p95LatencyMs === "number" &&
        Number.isFinite(raw.p95LatencyMs) &&
        raw.p95LatencyMs > 0
          ? Math.round(raw.p95LatencyMs)
          : null,
      avgTokensPerTask:
        typeof raw.avgTokensPerTask === "number" &&
        Number.isFinite(raw.avgTokensPerTask) &&
        raw.avgTokensPerTask > 0
          ? Math.round(raw.avgTokensPerTask)
          : null,
      priorScore: round4(clamp01(Number(raw.priorScore) || 0)),
      currentScore: round4(clamp01(Number(raw.currentScore) || 0)),
      calibratedScore: round4(clamp01(Number(raw.calibratedScore) || 0)),
      qualityDelta: round4(clamp(Number(raw.qualityDelta) || 0, -1, 1)),
      deltaFromCurrent: round4(clamp(Number(raw.deltaFromCurrent) || 0, -1, 1)),
      eligible: raw.eligible === true,
      alreadyApplied: raw.alreadyApplied === true,
      lastObservedAt: safeLastObservedAt,
      sources: {
        arenaTrials: nonNegInt(src.arenaTrials),
        arenaJudgedTrials: nonNegInt(src.arenaJudgedTrials),
        arenaWins: nonNegInt(src.arenaWins),
        arenaAvgJudgeScore:
          src.arenaAvgJudgeScore === null || src.arenaAvgJudgeScore === undefined
            ? null
            : round4(clamp(Number(src.arenaAvgJudgeScore), 0, 10)),
        swarmTrials: nonNegInt(src.swarmTrials),
        swarmSuccesses: nonNegInt(src.swarmSuccesses),
        swarmFailures: nonNegInt(src.swarmFailures),
        ledgerCompletions: nonNegInt(src.ledgerCompletions),
      },
    });
  }

  const safeProposed: EmpiricalObservation[] = [];
  for (const obs of report.proposedObservations ?? []) {
    if (!obs || typeof obs !== "object") continue;
    if (!isSafeCalibrationModelId(obs.modelId)) continue;
    if (!isValidTaskClass(obs.taskClass)) continue;
    const trials = round4(Math.max(0, Number(obs.trials) || 0));
    if (trials <= 0) continue;
    const successes = round4(clamp(Number(obs.successes) || 0, 0, trials));
    const ts = parseTimestampMs(obs.updatedAt);
    safeProposed.push({
      modelId: obs.modelId,
      taskClass: obs.taskClass,
      trials,
      successes,
      updatedAt: ts !== null ? new Date(ts).toISOString() : new Date(0).toISOString(),
      ...(typeof obs.avgLatencyMs === "number" &&
      Number.isFinite(obs.avgLatencyMs) &&
      obs.avgLatencyMs > 0
        ? { avgLatencyMs: Math.round(obs.avgLatencyMs) }
        : {}),
      ...(typeof obs.avgTokensPerTask === "number" &&
      Number.isFinite(obs.avgTokensPerTask) &&
      obs.avgTokensPerTask > 0
        ? { avgTokensPerTask: Math.round(obs.avgTokensPerTask) }
        : {}),
    });
  }

  const sanitizeDeltaBadge = (
    badge: { modelId: string; taskClass: TaskClass; qualityDelta: number } | null | undefined,
  ): { modelId: string; taskClass: TaskClass; qualityDelta: number } | null => {
    if (!badge || typeof badge !== "object") return null;
    if (!isSafeCalibrationModelId(badge.modelId)) return null;
    if (!isValidTaskClass(badge.taskClass)) return null;
    if (typeof badge.qualityDelta !== "number" || !Number.isFinite(badge.qualityDelta)) return null;
    return {
      modelId: badge.modelId,
      taskClass: badge.taskClass,
      qualityDelta: round4(clamp(badge.qualityDelta, -1, 1)),
    };
  };

  const genTs = parseTimestampMs(report.generatedAt);
  const rawSummary = report.summary ?? ({} as Partial<CalibrationReportSummary>);

  return {
    schemaVersion: 1,
    generatedAt: genTs !== null ? new Date(genTs).toISOString() : new Date(0).toISOString(),
    minSamples: clamp(
      Math.floor(report.minSamples ?? DEFAULT_CALIBRATION_MIN_SAMPLES),
      1,
      MAX_CALIBRATION_MIN_SAMPLES,
    ),
    windowDays: clamp(
      Math.floor(report.windowDays ?? DEFAULT_CALIBRATION_WINDOW_DAYS),
      1,
      MAX_CALIBRATION_WINDOW_DAYS,
    ),
    entries: safeEntries,
    proposedObservations: safeProposed,
    summary: {
      totalPairs: safeEntries.length,
      eligiblePairs: safeEntries.filter((e) => e.eligible).length,
      proposedUpdates: safeEntries.filter((e) => e.eligible && !e.alreadyApplied).length,
      appliedOverridesCount: nonNegInt(rawSummary.appliedOverridesCount),
      arenaRunsScanned: nonNegInt(rawSummary.arenaRunsScanned),
      swarmRunsScanned: nonNegInt(rawSummary.swarmRunsScanned),
      ledgerEntriesScanned: nonNegInt(rawSummary.ledgerEntriesScanned),
      largestPositiveDelta: sanitizeDeltaBadge(rawSummary.largestPositiveDelta),
      largestNegativeDelta: sanitizeDeltaBadge(rawSummary.largestNegativeDelta),
    },
  };
}

function isWorkspaceScopedObservation(obs: EmpiricalObservation): boolean {
  return typeof obs.workspaceId === "string" && obs.workspaceId.trim().length > 0;
}

function buildMergedObservations(
  existing: readonly EmpiricalObservation[],
  proposed: readonly EmpiricalObservation[],
  mode: "merge" | "replace",
): EmpiricalObservation[] {
  const workspaceScoped = existing.filter((o) => isWorkspaceScopedObservation(o));
  if (mode === "replace") {
    return [...workspaceScoped, ...proposed.map((o) => ({ ...o }))];
  }
  const proposedKeys = new Set(proposed.map((o) => pairKey(o.modelId, o.taskClass)));
  const preservedGlobal = existing.filter(
    (o) => !isWorkspaceScopedObservation(o) && !proposedKeys.has(pairKey(o.modelId, o.taskClass)),
  );
  return [...preservedGlobal, ...workspaceScoped, ...proposed.map((o) => ({ ...o }))];
}

function evaluateCalibrationReportDrift(
  report: CalibrationReport,
  maxAutoDriftPct: number,
): { maxObservedDriftPct: number; driftBlockedPairs: number } {
  let maxObservedDriftPct = 0;
  let driftBlockedPairs = 0;
  for (const entry of report.entries) {
    if (!entry.eligible) continue;
    const driftPct = round2(Math.abs(entry.deltaFromCurrent) * 100);
    if (driftPct > maxObservedDriftPct) maxObservedDriftPct = driftPct;
    if (driftPct > maxAutoDriftPct) driftBlockedPairs += 1;
  }
  return {
    maxObservedDriftPct: round2(maxObservedDriftPct),
    driftBlockedPairs,
  };
}

/**
 * Applies proposed EmpiricalObservation[] updates atomically to `$HEADRACE_HOME/eval-overrides.json`
 * under `withVaultLock(store.locksDir, "eval-observations", ...)` (same lock as swarmRunner/dagRunner).
 */
export async function applyStoreCalibration(
  store: HeadraceStore,
  options?: ApplyCalibrationOptions,
): Promise<ApplyCalibrationResult> {
  const opts = options ?? {};
  const validated = validateCalibrationFilter({
    minSamples: opts.minSamples,
    windowDays: opts.windowDays,
    modelId: opts.modelId,
    taskClass: opts.taskClass,
  });
  const mode = opts.mode ?? "merge";
  if (mode !== "merge" && mode !== "replace") {
    throw new CalibrationValidationError(
      `Invalid calibration mode '${String(mode)}': expected 'merge' or 'replace'.`,
    );
  }
  let maxAutoDriftPct: number | undefined;
  if (opts.maxAutoDriftPct !== undefined) {
    if (
      typeof opts.maxAutoDriftPct !== "number" ||
      !Number.isFinite(opts.maxAutoDriftPct) ||
      opts.maxAutoDriftPct < 0 ||
      opts.maxAutoDriftPct > 100
    ) {
      throw new CalibrationValidationError(
        `Invalid 'maxAutoDriftPct': expected a finite number between 0 and 100.`,
      );
    }
    maxAutoDriftPct = round2(opts.maxAutoDriftPct);
  }
  const dryRun = opts.dryRun === true;
  const nowMs =
    typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  const computeOpts: ComputeCalibrationOptions = {
    ...opts,
    minSamples: validated.minSamples,
    windowDays: validated.windowDays,
    ...(validated.modelId ? { modelId: validated.modelId } : {}),
    ...(validated.taskClass ? { taskClass: validated.taskClass } : {}),
    nowMs,
  };

  if (dryRun) {
    const report = computeStoreCalibration(store, computeOpts);
    const existing = loadSafeExistingObservations(store);
    const projected = buildMergedObservations(existing, report.proposedObservations, mode);
    const drift =
      maxAutoDriftPct !== undefined
        ? evaluateCalibrationReportDrift(report, maxAutoDriftPct)
        : undefined;
    const blocked = drift !== undefined && drift.driftBlockedPairs > 0;
    return {
      applied: false,
      dryRun: true,
      mode,
      appliedCount: blocked ? 0 : report.proposedObservations.length,
      totalObservationsCount: blocked ? existing.length : projected.length,
      ...(drift !== undefined
        ? {
            blockedByDriftGuard: blocked,
            driftBlockedPairs: drift.driftBlockedPairs,
            maxObservedDriftPct: drift.maxObservedDriftPct,
          }
        : {}),
      report,
    };
  }

  store.initDirs();
  assertNotSymlink(store.observationsPath);

  return withVaultLock(store.locksDir, EVAL_OBSERVATIONS_LOCK_KEY, async () => {
    store.initDirs();
    assertNotSymlink(store.observationsPath);

    const preReport = computeStoreCalibration(store, computeOpts);
    const existing = loadSafeExistingObservations(store);

    const drift =
      maxAutoDriftPct !== undefined
        ? evaluateCalibrationReportDrift(preReport, maxAutoDriftPct)
        : undefined;
    if (drift !== undefined && drift.driftBlockedPairs > 0) {
      return {
        applied: false,
        dryRun: false,
        mode,
        appliedCount: 0,
        totalObservationsCount: existing.length,
        blockedByDriftGuard: true,
        driftBlockedPairs: drift.driftBlockedPairs,
        maxObservedDriftPct: drift.maxObservedDriftPct,
        report: preReport,
      };
    }

    const nextObservations = buildMergedObservations(
      existing,
      preReport.proposedObservations,
      mode,
    );

    store.saveObservations(nextObservations);
    store.appendAudit({
      timestamp: new Date(nowMs).toISOString(),
      kind: "calibrate",
      summary: `Applied empirical model calibration (${mode}): ${preReport.proposedObservations.length} pair(s) updated (${nextObservations.length} total observations).`,
      payload: {
        action: "apply",
        mode,
        minSamples: preReport.minSamples,
        windowDays: preReport.windowDays,
        appliedCount: preReport.proposedObservations.length,
        totalObservationsCount: nextObservations.length,
        ...(validated.modelId ? { modelId: validated.modelId } : {}),
        ...(validated.taskClass ? { taskClass: validated.taskClass } : {}),
      },
    });

    const refreshedReport = computeStoreCalibration(store, computeOpts);
    return {
      applied: true,
      dryRun: false,
      mode,
      appliedCount: preReport.proposedObservations.length,
      totalObservationsCount: nextObservations.length,
      ...(drift !== undefined
        ? {
            blockedByDriftGuard: false,
            driftBlockedPairs: 0,
            maxObservedDriftPct: drift.maxObservedDriftPct,
          }
        : {}),
      report: refreshedReport,
    };
  });
}

/**
 * Resets all or filtered (modelId/taskClass) calibrated observations under `"eval-observations"` lock.
 */
export async function resetStoreCalibration(
  store: HeadraceStore,
  options?: ResetCalibrationOptions,
): Promise<ResetCalibrationResult> {
  const opts = options ?? {};
  const validated = validateCalibrationFilter({
    modelId: opts.modelId,
    taskClass: opts.taskClass,
  });
  const nowMs =
    typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const resetAt = new Date(nowMs).toISOString();

  store.initDirs();
  assertNotSymlink(store.observationsPath);

  return withVaultLock(store.locksDir, EVAL_OBSERVATIONS_LOCK_KEY, async () => {
    store.initDirs();
    assertNotSymlink(store.observationsPath);

    const existing = loadSafeExistingObservations(store);
    const hasFilter = validated.modelId !== undefined || validated.taskClass !== undefined;
    const remaining = hasFilter
      ? existing.filter((o) => {
          const modelMatches = !validated.modelId || o.modelId === validated.modelId;
          const classMatches = !validated.taskClass || o.taskClass === validated.taskClass;
          return !(modelMatches && classMatches);
        })
      : [];
    const removedCount = existing.length - remaining.length;

    store.saveObservations(remaining);
    store.appendAudit({
      timestamp: resetAt,
      kind: "calibrate",
      summary: `Reset empirical model calibration: removed ${removedCount} observation(s) (${remaining.length} remaining).`,
      payload: {
        action: "reset",
        removedCount,
        remainingCount: remaining.length,
        ...(validated.modelId ? { modelId: validated.modelId } : {}),
        ...(validated.taskClass ? { taskClass: validated.taskClass } : {}),
      },
    });

    return {
      removedCount,
      remainingCount: remaining.length,
      resetAt,
    };
  });
}

function formatSignedDelta(delta: number): string {
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta.toFixed(4)}`;
}

/**
 * Clean zero-dependency ASCII table formatter for `headrace calibrate show`.
 */
function formatCalibrationLatencyPair(p50Ms: number | null, p95Ms: number | null): string {
  if (p50Ms === null || p95Ms === null) return "-";
  const maxMs = Math.max(p50Ms, p95Ms);
  if (maxMs >= 100_000) {
    return `${Math.round(p50Ms / 1000)}/${Math.round(p95Ms / 1000)}s`;
  }
  if (maxMs >= 10_000) {
    return `${(p50Ms / 1000).toFixed(1)}/${(p95Ms / 1000).toFixed(1)}s`;
  }
  return `${Math.round(p50Ms)}/${Math.round(p95Ms)}ms`;
}

export function formatCalibrationTable(report: CalibrationReport): string {
  const safe = projectSafeCalibrationReport(report);
  const s = safe.summary;
  const lines: string[] = [
    `HEADRACE EMPIRICAL MODEL CALIBRATION (window=${safe.windowDays}d, minSamples=${safe.minSamples})`,
    `Scanned: ${s.arenaRunsScanned} arena run(s), ${s.swarmRunsScanned} swarm run(s), ${s.ledgerEntriesScanned} ledger entry(ies) | Pairs: ${s.eligiblePairs}/${s.totalPairs} eligible | Active overrides: ${s.appliedOverridesCount}`,
  ];

  if (safe.entries.length === 0) {
    lines.push(
      `No calibration outcomes recorded in the last ${safe.windowDays}d window. Run Arenas, Swarms, or routed completions to gather empirical signal.`,
    );
    return lines.join("\n");
  }

  const rule = "-".repeat(122);
  lines.push(rule);
  lines.push(
    `${"MODEL".padEnd(24)} ${"TASK CLASS".padEnd(24)} ${"SAMPLES".padStart(7)} ${"WIN/PASS".padStart(11)} ${"FAIL%".padStart(6)} ${"P50/P95".padStart(12)} ${"PRIOR->CAL".padStart(15)} ${"DELTA".padStart(8)} ${"STATUS".padStart(8)}`,
  );
  lines.push(rule);

  for (const e of safe.entries) {
    const modelCol = e.modelId.slice(0, 23).padEnd(24);
    const classCol = e.taskClass.slice(0, 23).padEnd(24);
    const samplesCol = String(e.totalSamples).padStart(7);
    const winPassStr =
      e.arenaWinRate !== null
        ? `${Math.round(e.arenaWinRate * 100)}%w/${Math.round(e.empiricalSuccessRate * 100)}%`
        : `${Math.round(e.empiricalSuccessRate * 100)}%`;
    const winPassCol = winPassStr.padStart(11);
    const failCol = `${Math.round(e.failureRate * 100)}%`.padStart(6);
    const latencyStr = formatCalibrationLatencyPair(e.p50LatencyMs, e.p95LatencyMs);
    const latencyCol = latencyStr.slice(0, 12).padStart(12);
    const scoreCol = `${e.priorScore.toFixed(3)}->${e.calibratedScore.toFixed(3)}`.padStart(15);
    const deltaCol = formatSignedDelta(e.qualityDelta).padStart(8);
    const statusStr = e.alreadyApplied
      ? "applied"
      : e.eligible
        ? "ready"
        : `<min(${safe.minSamples})`;
    const statusCol = statusStr.slice(0, 8).padStart(8);

    lines.push(
      `${modelCol} ${classCol} ${samplesCol} ${winPassCol} ${failCol} ${latencyCol} ${scoreCol} ${deltaCol} ${statusCol}`,
    );
  }

  lines.push(rule);
  const footerParts: string[] = [];
  if (s.largestPositiveDelta) {
    footerParts.push(
      `Best lift: ${s.largestPositiveDelta.modelId} (${s.largestPositiveDelta.taskClass}) ${formatSignedDelta(s.largestPositiveDelta.qualityDelta)}`,
    );
  }
  if (s.largestNegativeDelta) {
    footerParts.push(
      `Largest drop: ${s.largestNegativeDelta.modelId} (${s.largestNegativeDelta.taskClass}) ${formatSignedDelta(s.largestNegativeDelta.qualityDelta)}`,
    );
  }
  if (footerParts.length > 0) {
    lines.push(footerParts.join(" | "));
  }
  if (s.proposedUpdates > 0) {
    lines.push(
      `${s.proposedUpdates} eligible update(s) ready. Run 'headrace calibrate apply' to persist into eval-overrides.json.`,
    );
  } else if (s.eligiblePairs > 0) {
    lines.push("All eligible empirical calibration overrides are already applied.");
  }

  return lines.join("\n");
}
