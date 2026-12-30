import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  AuthBroker,
  BATCH_MAX_TOKENS_MAX,
  BATCH_MAX_TOKENS_MIN,
  BUILTIN_ROUTING_PROFILES,
  type BatchHeadroomSignal,
  type BatchItemDefaults,
  type BatchItemResult,
  type BatchPlanReport,
  type BatchRequest,
  type BatchRunResponse,
  type BatchRunSummary,
  type BatchTrafficClass,
  BatchValidationError,
  CANONICAL_TASK_CLASSES,
  DEFAULT_BATCH_CONCURRENCY,
  DEFAULT_ITEM_TIMEOUT_SEC,
  type HeadraceStore,
  MAX_BATCH_BYTES,
  MAX_BATCH_CONCURRENCY,
  MAX_ITEM_TIMEOUT_SEC,
  QuotaTrajectoryTracker,
  type RoutingPreset,
  type RoutingProfile,
  type TaskClass,
  type TaskWeight,
  type TrustTier,
  VALID_BATCH_TRAFFIC_CLASSES,
  assertSafeProfileId,
  buildBatchRunSummary,
  buildDryRunBatchResults,
  computeCurrentSpendFromStore,
  evaluateGuardrails,
  formatBatchPlanTable,
  formatBatchResultJsonlLine,
  loadGuardrailsConfig,
  parseBatchInputDocument,
  planBatchExecution,
  projectSafeBatchItemResult,
  projectSafeBatchPlan,
  projectSafeBatchSummary,
  resolveRoutingProfile,
  scrubBatchText,
  validateBatchRequest,
} from "@headrace/core";
import { evaluateHostHeadroom, probeHostHeadroom } from "@headrace/sandboxes";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliRuntimeDeps } from "./v09Commands.js";

export interface BatchCommandIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdin?: () => Promise<string>;
  signal?: AbortSignal;
}

export interface BatchCommandHelpers extends Partial<CliCommandHelpers> {
  resolveHomeDir?: (homeOverride?: string) => string;
  [key: string]: unknown;
}

export interface RunBatchCommandParams {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs: number;
  io: BatchCommandIo;
  helpers?: BatchCommandHelpers;
  deps?: CliRuntimeDeps & {
    probeHostHeadroom?: (targetPath?: string, nowMs?: number) => BatchHeadroomSignal;
  };
}

const MAX_GATEWAY_RESPONSE_BYTES = 16 * 1024 * 1024;
const GATEWAY_PLAN_TIMEOUT_MS = 15_000;
const GATEWAY_RUN_TIMEOUT_BUFFER_MS = 30_000;
const GATEWAY_RUN_MAX_TIMEOUT_MS = 600_000;
const STRICT_INT_REGEX = /^\d+$/;

const TRUST_TIER_RANK: Record<TrustTier, number> = {
  public: 0,
  private: 1,
  regulated: 2,
};

function maxTrustTier(a?: TrustTier, b?: TrustTier): TrustTier | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return TRUST_TIER_RANK[a] >= TRUST_TIER_RANK[b] ? a : b;
}

function profileEnforcesZdr(profile: RoutingProfile | null | undefined): boolean {
  return profile?.requireZeroDataRetention === true || profile?.trustTier === "regulated";
}

function mergeBatchDefaultsMonotonic(
  fileDefaults: BatchItemDefaults | undefined,
  cliDefaults: BatchItemDefaults,
  resolveProfileFn: (id: string) => RoutingProfile | null,
): BatchItemDefaults | undefined {
  const fileDef = fileDefaults ?? {};
  if (fileDef.trustTier === "regulated" && fileDef.requireZeroDataRetention === false) {
    throw new BatchValidationError(
      "Batch input file defaults cannot disable requireZeroDataRetention when trustTier is 'regulated'.",
    );
  }

  const fileProfile = fileDef.profile ? resolveProfileFn(fileDef.profile) : null;
  if (fileProfile) {
    if (
      fileProfile.trustTier !== undefined &&
      fileDef.trustTier !== undefined &&
      TRUST_TIER_RANK[fileDef.trustTier] < TRUST_TIER_RANK[fileProfile.trustTier]
    ) {
      throw new BatchValidationError(
        `Batch input file defaults cannot downgrade trustTier from profile '${fileProfile.id}' ('${fileProfile.trustTier}') to '${fileDef.trustTier}'.`,
      );
    }
    if (profileEnforcesZdr(fileProfile) && fileDef.requireZeroDataRetention === false) {
      throw new BatchValidationError(
        `Batch input file defaults cannot disable requireZeroDataRetention enforced by profile '${fileProfile.id}'.`,
      );
    }
  }

  const fileFloorTrust = maxTrustTier(fileDef.trustTier, fileProfile?.trustTier);
  const fileFloorZdr =
    fileDef.requireZeroDataRetention === true ||
    profileEnforcesZdr(fileProfile) ||
    fileFloorTrust === "regulated";

  if (
    cliDefaults.trustTier !== undefined &&
    fileFloorTrust !== undefined &&
    TRUST_TIER_RANK[cliDefaults.trustTier] < TRUST_TIER_RANK[fileFloorTrust]
  ) {
    throw new BatchValidationError(
      `CLI '--trust ${cliDefaults.trustTier}' cannot weaken batch input file trustTier ('${fileFloorTrust}').`,
    );
  }

  const cliProfile = cliDefaults.profile ? resolveProfileFn(cliDefaults.profile) : null;
  if (cliDefaults.profile) {
    if (fileDef.profile && cliDefaults.profile !== fileDef.profile) {
      if (!fileProfile) {
        throw new BatchValidationError(
          `CLI '--profile ${cliDefaults.profile}' cannot override unverified file profile '${fileDef.profile}'.`,
        );
      }
      if (!cliProfile) {
        throw new BatchValidationError(
          `CLI '--profile ${cliDefaults.profile}' cannot override file profile '${fileDef.profile}' because '${cliDefaults.profile}' could not be verified locally.`,
        );
      }
      const effectiveCliProfileTrust: TrustTier = cliProfile.trustTier ?? "private";
      if (
        fileFloorTrust !== undefined &&
        TRUST_TIER_RANK[effectiveCliProfileTrust] < TRUST_TIER_RANK[fileFloorTrust]
      ) {
        throw new BatchValidationError(
          `CLI '--profile ${cliProfile.id}' cannot weaken batch input file trustTier ('${fileFloorTrust}').`,
        );
      }
      if (fileFloorZdr && cliProfile.requireZeroDataRetention === false) {
        throw new BatchValidationError(
          `CLI '--profile ${cliProfile.id}' cannot disable requireZeroDataRetention enforced by batch input file.`,
        );
      }
      if (profileEnforcesZdr(fileProfile) && !profileEnforcesZdr(cliProfile)) {
        throw new BatchValidationError(
          `CLI '--profile ${cliProfile.id}' cannot replace ZDR file profile '${fileProfile.id}'.`,
        );
      }
      const cliExclProviders = new Set(cliProfile.excludedProviders ?? []);
      if ((fileProfile.excludedProviders ?? []).some((p) => !cliExclProviders.has(p))) {
        throw new BatchValidationError(
          `CLI '--profile ${cliProfile.id}' cannot drop excludedProviders enforced by file profile '${fileProfile.id}'.`,
        );
      }
      const cliExclFamilies = new Set(cliProfile.excludedFamilies ?? []);
      if ((fileProfile.excludedFamilies ?? []).some((f) => !cliExclFamilies.has(f))) {
        throw new BatchValidationError(
          `CLI '--profile ${cliProfile.id}' cannot drop excludedFamilies enforced by file profile '${fileProfile.id}'.`,
        );
      }
    } else if (!fileDef.profile && cliProfile) {
      const effectiveCliProfileTrust: TrustTier = cliProfile.trustTier ?? "private";
      if (
        fileFloorTrust !== undefined &&
        TRUST_TIER_RANK[effectiveCliProfileTrust] < TRUST_TIER_RANK[fileFloorTrust]
      ) {
        throw new BatchValidationError(
          `CLI '--profile ${cliProfile.id}' cannot weaken batch input file trustTier ('${fileFloorTrust}').`,
        );
      }
      if (fileFloorZdr && cliProfile.requireZeroDataRetention === false) {
        throw new BatchValidationError(
          `CLI '--profile ${cliProfile.id}' cannot disable requireZeroDataRetention enforced by batch input file.`,
        );
      }
    }
    if (
      cliProfile?.trustTier !== undefined &&
      cliDefaults.trustTier !== undefined &&
      TRUST_TIER_RANK[cliDefaults.trustTier] < TRUST_TIER_RANK[cliProfile.trustTier]
    ) {
      throw new BatchValidationError(
        `CLI '--trust ${cliDefaults.trustTier}' cannot downgrade profile '${cliProfile.id}' ('${cliProfile.trustTier}').`,
      );
    }
  }

  const explicitTrust = maxTrustTier(fileDef.trustTier, cliDefaults.trustTier);
  const mergedTrustTier =
    explicitTrust !== undefined ? maxTrustTier(explicitTrust, cliProfile?.trustTier) : undefined;
  const mergedZdr =
    cliDefaults.requireZeroDataRetention === true ||
    fileDef.requireZeroDataRetention === true ||
    (fileDef.requireZeroDataRetention !== undefined && profileEnforcesZdr(cliProfile)) ||
    mergedTrustTier === "regulated"
      ? true
      : fileDef.requireZeroDataRetention;

  const merged: BatchItemDefaults = {
    ...((cliDefaults.taskClass ?? fileDef.taskClass)
      ? { taskClass: cliDefaults.taskClass ?? fileDef.taskClass }
      : {}),
    ...((cliDefaults.preset ?? fileDef.preset)
      ? { preset: cliDefaults.preset ?? fileDef.preset }
      : {}),
    ...((cliDefaults.weight ?? fileDef.weight)
      ? { weight: cliDefaults.weight ?? fileDef.weight }
      : {}),
    ...((cliDefaults.profile ?? fileDef.profile)
      ? { profile: cliDefaults.profile ?? fileDef.profile }
      : {}),
    ...((cliDefaults.model ?? fileDef.model) ? { model: cliDefaults.model ?? fileDef.model } : {}),
    ...(mergedTrustTier !== undefined ? { trustTier: mergedTrustTier } : {}),
    ...(mergedZdr !== undefined ? { requireZeroDataRetention: mergedZdr } : {}),
    ...(cliDefaults.maxTokens !== undefined || fileDef.maxTokens !== undefined
      ? { maxTokens: cliDefaults.maxTokens ?? fileDef.maxTokens }
      : {}),
    ...((cliDefaults.systemPrompt ?? fileDef.systemPrompt)
      ? { systemPrompt: cliDefaults.systemPrompt ?? fileDef.systemPrompt }
      : {}),
  };

  return Object.keys(merged).length > 0 ? merged : undefined;
}

const VALID_SUBCOMMANDS = new Set(["plan", "run"]);

const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set(CANONICAL_TASK_CLASSES);
const VALID_PRESETS: ReadonlySet<RoutingPreset> = new Set([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);
const VALID_WEIGHTS: ReadonlySet<TaskWeight> = new Set(["light", "medium", "heavy"]);
const VALID_TRUST_TIERS: ReadonlySet<TrustTier> = new Set(["public", "private", "regulated"]);

const BOOLEAN_ONLY_FLAGS = new Set([
  "zdr",
  "zero-retention",
  "fail-fast",
  "dry-run",
  "stream",
  "json",
  "help",
]);

const VALUE_ONLY_FLAGS = new Set([
  "input",
  "concurrency",
  "profile",
  "preset",
  "class",
  "weight",
  "trust",
  "traffic",
  "timeout",
  "out",
  "gateway",
  "auth-token-file",
  "admin-token-file",
  "plist-dir",
  "home",
  "model",
  "system",
  "max-tokens",
]);

const ALLOWED_BATCH_FLAGS = new Set([...BOOLEAN_ONLY_FLAGS, ...VALUE_ONLY_FLAGS]);

const BATCH_USAGE = [
  "Usage:",
  "  headrace batch [plan|run] --input <file.jsonl|file.json|-> [--concurrency 1..16]",
  "                 [--profile <id>] [--preset <p>] [--class <c>] [--weight <w>]",
  "                 [--trust public|private|regulated] [--zdr] [--traffic background|swarm]",
  "                 [--timeout <1..600>] [--fail-fast] [--dry-run] [--stream]",
  "                 [--out <file.jsonl>] [--json] [--gateway <url>]",
  "                 [--auth-token-file <path>] [--admin-token-file <path>]",
  "                 [--plist-dir <dir>] [--home <dir>] [--help]",
].join("\n");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function makeScrubber(
  tokens: Array<string | undefined>,
  homeDir: string,
): (text: string) => string {
  const active = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  return (text: string): string => {
    let out = text;
    for (const tok of active) {
      out = out.split(tok).join("[REDACTED]");
    }
    return scrubBatchText(out, homeDir);
  };
}

function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  if (signals.length === 1 && signals[0]) return signals[0];
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(signals);
  }
  const controller = new AbortController();
  for (const sig of signals) {
    if (sig.aborted) {
      controller.abort(sig.reason);
      return controller.signal;
    }
    sig.addEventListener("abort", () => controller.abort(sig.reason), { once: true });
  }
  return controller.signal;
}

function buildRequestSignal(callerSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  return combineAbortSignals([callerSignal, timeoutSignal]);
}

function parseStrictInt(
  raw: string,
  flagName: string,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!STRICT_INT_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value: expected an integer between ${min} and ${max}.`,
    };
  }
  const val = Number(trimmed);
  if (!Number.isSafeInteger(val) || val < min || val > max) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value: expected an integer between ${min} and ${max}.`,
    };
  }
  return { ok: true, value: val };
}

/**
 * Reads a bounded UTF-8 file with strict symlink refusal (`lstatSync` + `O_RDONLY | O_NOFOLLOW`
 * + `fstatSync` regular file check) up to `MAX_BATCH_BYTES` (512 KiB).
 */
function readBoundedSymlinkSafeFile(filePath: string, maxBytes: number): string {
  const resolved = path.resolve(filePath);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error("Batch input file not found.");
    }
    throw new Error("Failed to inspect batch input file.");
  }
  if (lstat.isSymbolicLink()) {
    throw new Error("Refusing to read symlinked batch input file.");
  }
  if (!lstat.isFile()) {
    throw new Error("Batch input path must be a regular file.");
  }

  let fd: number;
  try {
    const openFlags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(resolved, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new Error("Refusing to read symlinked batch input file.");
    }
    throw new Error("Failed to open batch input file.");
  }

  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new Error("Batch input path must be a regular file.");
    }
    if (fstat.size > maxBytes) {
      throw new Error(`Batch input file exceeds ${maxBytes}-byte limit.`);
    }

    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(8192);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`Batch input file exceeds ${maxBytes}-byte limit.`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

async function readBoundedStdin(io: BatchCommandIo, maxBytes: number): Promise<string> {
  if (io.stdin) {
    const text = await io.stdin();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Batch stdin input exceeds ${maxBytes}-byte limit.`);
    }
    return text;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error(`Batch stdin input exceeds ${maxBytes}-byte limit.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Validates that an `--out` path and its parent directory are safe non-symlink targets.
 */
function assertSafeOutputTarget(outPath: string): string {
  const trimmed = outPath.trim();
  if (!trimmed || trimmed.endsWith("/") || trimmed.endsWith("\\")) {
    throw new Error("Flag '--out' must be a valid file path.");
  }
  const resolved = path.resolve(trimmed);
  const parentDir = path.dirname(resolved);
  let parentStat: fs.Stats;
  try {
    parentStat = fs.lstatSync(parentDir);
  } catch {
    throw new Error("Parent directory for '--out' does not exist.");
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error("Refusing to write '--out' into a symlinked or non-directory parent.");
  }

  try {
    const targetStat = fs.lstatSync(resolved);
    if (targetStat.isSymbolicLink()) {
      throw new Error("Refusing to write '--out' to a symlinked target.");
    }
    if (!targetStat.isFile()) {
      throw new Error("Refusing to overwrite non-regular '--out' target.");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  return resolved;
}

/**
 * Atomically writes UTF-8 content to `outPath` with mode `0600`, refusing symlinks
 * both before writing and immediately before atomic rename.
 */
function writeSymlinkSafeAtomicFile(outPath: string, content: string): void {
  const resolved = assertSafeOutputTarget(outPath);
  const parentDir = path.dirname(resolved);
  const tmpPath = path.join(
    parentDir,
    `.headrace-batch-${process.pid}-${randomUUID().slice(0, 8)}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
  } catch {
    throw new Error("Failed to create temporary file for '--out'.");
  }

  try {
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    fs.writeSync(fd, content, undefined, "utf8");
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
  fs.closeSync(fd);

  // Re-verify target is not a symlink right before atomic rename.
  try {
    const targetStat = fs.lstatSync(resolved);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      fs.unlinkSync(tmpPath);
      throw new Error("Refusing to write '--out' to a symlinked or non-regular target.");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error.
      }
      throw err;
    }
  }

  try {
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response body exceeded ${maxBytes}-byte limit.`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response body exceeded ${maxBytes}-byte limit.`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function extractScrubbedHttpError(
  rawText: string,
  scrubFn: (text: string) => string,
  maxChars: number,
  fallback: string,
): string {
  const trimmed = rawText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainObject(parsed)) {
        const msg =
          typeof parsed.error === "string"
            ? parsed.error
            : typeof parsed.message === "string"
              ? parsed.message
              : "";
        if (msg.trim()) {
          const scrubbed = scrubFn(msg);
          return scrubbed ? scrubbed.slice(0, maxChars) : fallback;
        }
      }
    } catch {
      // Fall through to scrub raw text before truncating.
    }
  }
  const scrubbedRaw = scrubFn(rawText);
  return scrubbedRaw ? scrubbedRaw.slice(0, maxChars) : fallback;
}

function formatBatchRunHuman(
  response: BatchRunResponse,
  homeDir: string,
  scrubFn: (text: string) => string,
): string {
  const summary = projectSafeBatchSummary(response.summary, homeDir);
  const lines: string[] = [];
  lines.push(
    `BATCH ${summary.dryRun ? "DRY-RUN" : "RUN"} · id=${scrubFn(summary.batchId)} · status=${summary.status} · completed=${summary.completedCount}/${summary.totalItems} · concurrency=${summary.effectiveConcurrency}/${summary.requestedConcurrency}`,
  );
  lines.push(
    `  Tokens: ${summary.totalTokens} (${summary.totalPromptTokens} in / ${summary.totalCompletionTokens} out) · Est. PAYG: $${summary.totalEstimatedUsd.toFixed(4)} · Avoided: $${summary.totalEstimatedAvoidedPaygUsd.toFixed(4)} · Duration: ${summary.durationMs}ms`,
  );
  lines.push("");
  lines.push(
    "  IDX  ID                STATUS             ACCOUNT            MODEL                     LATENCY",
  );
  for (const rawItem of response.results) {
    const item = projectSafeBatchItemResult(rawItem, homeDir);
    const idx = String(item.index + 1).padStart(3, " ");
    const id = scrubFn(item.id).slice(0, 16).padEnd(16, " ");
    const status = item.status.padEnd(18, " ");
    const acc = scrubFn(item.accountId ?? "-")
      .slice(0, 18)
      .padEnd(18, " ");
    const model = scrubFn(item.modelId ?? "-")
      .slice(0, 25)
      .padEnd(25, " ");
    const lat = `${item.latencyMs}ms`;
    lines.push(`  ${idx}  ${id}  ${status} ${acc} ${model} ${lat}`);
  }
  if (summary.advisories.length > 0) {
    lines.push("");
    lines.push("  Advisories:");
    for (const adv of summary.advisories) {
      lines.push(`    - ${scrubFn(adv)}`);
    }
  }
  return lines.join("\n");
}

function serializePlanJsonl(plan: BatchPlanReport, homeDir: string): string {
  const safe = projectSafeBatchPlan(plan, homeDir);
  const lines: string[] = [];
  for (const item of safe.planItems) {
    lines.push(JSON.stringify({ type: "plan_item", ...item }));
  }
  lines.push(
    JSON.stringify({
      type: "plan_summary",
      schemaVersion: 1,
      plannedAt: safe.plannedAt,
      totalItems: safe.totalItems,
      plannedCount: safe.plannedCount,
      unroutableCount: safe.unroutableCount,
      blockedGuardrailCount: safe.blockedGuardrailCount,
      blockedHeadroomCount: safe.blockedHeadroomCount,
      requestedConcurrency: safe.requestedConcurrency,
      effectiveConcurrency: safe.effectiveConcurrency,
      trafficClass: safe.trafficClass,
      headroomBlocked: safe.headroomBlocked,
      headroomThrottled: safe.headroomThrottled,
      guardrailBlocked: safe.guardrailBlocked,
      totalEstimatedUsd: safe.totalEstimatedUsd,
      totalEstimatedAvoidedPaygUsd: safe.totalEstimatedAvoidedPaygUsd,
    }),
  );
  return `${lines.join("\n")}\n`;
}

function serializeRunJsonl(
  results: readonly BatchItemResult[],
  summary: BatchRunSummary,
  homeDir: string,
): string {
  const lines: string[] = [];
  for (const item of results) {
    lines.push(formatBatchResultJsonlLine(item, homeDir));
  }
  lines.push(formatBatchResultJsonlLine(summary, homeDir));
  return `${lines.join("\n")}\n`;
}

/**
 * Executes `headrace batch [plan|run] --input <file.jsonl|file.json|-> ...`.
 */
export async function runBatchCommand(params: RunBatchCommandParams): Promise<number> {
  const { positionals, flags, store, homeOverride, nowMs, io, helpers, deps } = params;
  const userHomeDir =
    deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME ?? os.homedir();
  const offlineScrub = makeScrubber([], userHomeDir);
  const fetchFn = deps?.fetch ?? fetch;

  if (flags.help === true) {
    io.stdout(BATCH_USAGE);
    return 0;
  }

  // Strict flag allowlist & type validation (reject unknown flags and boolean-assigned/value-assigned mismatches).
  for (const key of Object.keys(flags)) {
    if (!ALLOWED_BATCH_FLAGS.has(key)) {
      const safeKey = offlineScrub(key) || "unknown";
      io.stderr(`Unknown or unsupported flag '--${safeKey}' for 'headrace batch'.\n${BATCH_USAGE}`);
      return 1;
    }
    const val = flags[key];
    if (BOOLEAN_ONLY_FLAGS.has(key) && typeof val !== "boolean") {
      io.stderr(`Flag '--${key}' is a boolean flag and does not accept a string value.`);
      return 1;
    }
    if (VALUE_ONLY_FLAGS.has(key) && (typeof val !== "string" || !val.trim())) {
      io.stderr(`Flag '--${key}' requires a non-empty value.`);
      return 1;
    }
  }

  const subcommand = positionals[0] ?? "plan";
  if (!VALID_SUBCOMMANDS.has(subcommand) || positionals.length > 1) {
    io.stderr(
      `Invalid batch subcommand '${offlineScrub(positionals.join(" "))}'. Expected 'plan' or 'run'.\n${BATCH_USAGE}`,
    );
    return 1;
  }

  const asJson = flags.json === true;
  const cliDryRun = flags["dry-run"] !== undefined ? flags["dry-run"] === true : undefined;
  const cliFailFast = flags["fail-fast"] !== undefined ? flags["fail-fast"] === true : undefined;
  const cliStream = flags.stream !== undefined ? flags.stream === true : undefined;
  const zdr = flags.zdr === true || flags["zero-retention"] === true;

  if (flags.input === undefined) {
    io.stderr(`Missing required flag '--input <file.jsonl|file.json|->'.\n${BATCH_USAGE}`);
    return 1;
  }
  const inputSpec = (flags.input as string).trim();

  // Validate --out symlink safety UP FRONT before any network/computation work.
  let outPath: string | undefined;
  if (flags.out !== undefined) {
    try {
      outPath = assertSafeOutputTarget(flags.out as string);
    } catch (err) {
      io.stderr(offlineScrub(err instanceof Error ? err.message : "Invalid '--out' path."));
      return 1;
    }
  }

  // Parse and validate optional flags.
  let cliMaxConcurrency: number | undefined;
  if (flags.concurrency !== undefined) {
    const res = parseStrictInt(
      flags.concurrency as string,
      "concurrency",
      1,
      MAX_BATCH_CONCURRENCY,
    );
    if (!res.ok) {
      io.stderr(offlineScrub(res.error));
      return 1;
    }
    cliMaxConcurrency = res.value;
  }

  let cliTimeoutSec: number | undefined;
  if (flags.timeout !== undefined) {
    const res = parseStrictInt(flags.timeout as string, "timeout", 1, MAX_ITEM_TIMEOUT_SEC);
    if (!res.ok) {
      io.stderr(offlineScrub(res.error));
      return 1;
    }
    cliTimeoutSec = res.value;
  }

  let cliTrafficClass: BatchTrafficClass | undefined;
  if (flags.traffic !== undefined) {
    const rawTraffic = (flags.traffic as string).trim();
    if (!VALID_BATCH_TRAFFIC_CLASSES.has(rawTraffic as BatchTrafficClass)) {
      io.stderr(
        `Invalid '--traffic' value. Allowed: ${[...VALID_BATCH_TRAFFIC_CLASSES].join(", ")}.`,
      );
      return 1;
    }
    cliTrafficClass = rawTraffic as BatchTrafficClass;
  }

  const cliDefaults: BatchItemDefaults = {};
  if (flags.class !== undefined) {
    const val = (flags.class as string).trim();
    if (!VALID_TASK_CLASSES.has(val as TaskClass)) {
      io.stderr(`Invalid '--class' value. Allowed: ${CANONICAL_TASK_CLASSES.join(", ")}.`);
      return 1;
    }
    cliDefaults.taskClass = val as TaskClass;
  }
  if (flags.preset !== undefined) {
    const val = (flags.preset as string).trim();
    if (!VALID_PRESETS.has(val as RoutingPreset)) {
      io.stderr(`Invalid '--preset' value. Allowed: ${[...VALID_PRESETS].join(", ")}.`);
      return 1;
    }
    cliDefaults.preset = val as RoutingPreset;
  }
  if (flags.weight !== undefined) {
    const val = (flags.weight as string).trim();
    if (!VALID_WEIGHTS.has(val as TaskWeight)) {
      io.stderr(`Invalid '--weight' value. Allowed: ${[...VALID_WEIGHTS].join(", ")}.`);
      return 1;
    }
    cliDefaults.weight = val as TaskWeight;
  }
  if (flags.trust !== undefined) {
    const val = (flags.trust as string).trim();
    if (!VALID_TRUST_TIERS.has(val as TrustTier)) {
      io.stderr(`Invalid '--trust' value. Allowed: ${[...VALID_TRUST_TIERS].join(", ")}.`);
      return 1;
    }
    cliDefaults.trustTier = val as TrustTier;
  }
  if (zdr) {
    cliDefaults.requireZeroDataRetention = true;
  }
  if (flags.profile !== undefined) {
    try {
      cliDefaults.profile = assertSafeProfileId((flags.profile as string).trim(), userHomeDir);
    } catch (err) {
      io.stderr(offlineScrub(err instanceof Error ? err.message : "Invalid '--profile' ID."));
      return 1;
    }
  }
  if (flags.model !== undefined) {
    cliDefaults.model = (flags.model as string).trim();
  }
  if (flags.system !== undefined) {
    cliDefaults.systemPrompt = (flags.system as string).trim();
  }
  if (flags["max-tokens"] !== undefined) {
    const res = parseStrictInt(
      flags["max-tokens"] as string,
      "max-tokens",
      BATCH_MAX_TOKENS_MIN,
      BATCH_MAX_TOKENS_MAX,
    );
    if (!res.ok) {
      io.stderr(offlineScrub(res.error));
      return 1;
    }
    cliDefaults.maxTokens = res.value;
  }

  // Read & parse batch input (bounded <= 512 KiB, symlink-safe for file paths).
  let inputText: string;
  try {
    if (inputSpec === "-") {
      inputText = await readBoundedStdin(io, MAX_BATCH_BYTES);
    } else {
      inputText = readBoundedSymlinkSafeFile(inputSpec, MAX_BATCH_BYTES);
    }
  } catch (err) {
    io.stderr(offlineScrub(err instanceof Error ? err.message : "Failed to read batch input."));
    return 1;
  }

  const resolveLocalProfile = (id: string): RoutingProfile | null => {
    const builtin = BUILTIN_ROUTING_PROFILES.find((p) => p.id === id);
    if (builtin) return builtin;
    try {
      return resolveRoutingProfile(store, id, userHomeDir);
    } catch {
      return null;
    }
  };

  let validatedRequest: BatchRequest;
  let dryRun = false;
  try {
    const parsedDoc = parseBatchInputDocument(inputText, userHomeDir);
    const mergedDefaults = mergeBatchDefaultsMonotonic(
      parsedDoc.defaults,
      cliDefaults,
      resolveLocalProfile,
    );
    const maxConcurrency =
      cliMaxConcurrency ?? parsedDoc.maxConcurrency ?? DEFAULT_BATCH_CONCURRENCY;
    const timeoutSec = cliTimeoutSec ?? parsedDoc.timeoutSec ?? DEFAULT_ITEM_TIMEOUT_SEC;
    const trafficClass = cliTrafficClass ?? parsedDoc.trafficClass ?? "background";
    const failFast = cliFailFast ?? parsedDoc.failFast ?? false;
    dryRun = cliDryRun ?? parsedDoc.dryRun ?? false;
    const stream = cliStream ?? parsedDoc.stream ?? false;

    const rawItems = parsedDoc.items.map(({ index: _idx, ...rest }) => rest);
    validatedRequest = validateBatchRequest(
      {
        items: rawItems,
        ...(mergedDefaults ? { defaults: mergedDefaults } : {}),
        maxConcurrency,
        trafficClass,
        timeoutSec,
        failFast,
        dryRun,
        stream,
      },
      userHomeDir,
    );
  } catch (err) {
    io.stderr(
      offlineScrub(
        err instanceof BatchValidationError || err instanceof Error
          ? err.message
          : "Invalid batch input.",
      ),
    );
    return 1;
  }

  // =========================================================================
  // GATEWAY MODE (`--gateway <url>`)
  // =========================================================================
  if (flags.gateway !== undefined) {
    const rawGatewayUrl = (flags.gateway as string).trim();
    let parsedGatewayUrl: URL;
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(offlineScrub(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }

    const authTokenFile =
      typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"].trim() : undefined;
    const adminTokenFile =
      typeof flags["admin-token-file"] === "string" ? flags["admin-token-file"].trim() : undefined;

    // Pre-read refusal: NEVER read token files from disk for non-loopback gateway URLs!
    if (!isLoopbackUrl(parsedGatewayUrl) && (authTokenFile || adminTokenFile)) {
      io.stderr(
        "Refusing to attach gateway auth/admin token files to a non-loopback '--gateway' URL.",
      );
      return 1;
    }

    const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"].trim() : undefined;

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        adminTokenFile,
        allowAdmin: subcommand === "run",
        allowLiveSwarms: false,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env: deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv,
        readTokenFile: helpers?.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(offlineScrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    // Defense-in-depth post-resolution loopback guard.
    if (!target.isLoopback && (authTokenFile || adminTokenFile)) {
      io.stderr(
        "Refusing to attach gateway auth/admin token files to a non-loopback '--gateway' URL.",
      );
      return 1;
    }

    const scrub = makeScrubber([target.authToken, target.adminToken], userHomeDir);
    const bearerForLoopback = target.isLoopback ? target.authToken : undefined;
    const adminForLoopback =
      subcommand === "run" && target.isLoopback ? target.adminToken : undefined;

    const payloadBody = {
      items: validatedRequest.items.map(({ index: _idx, ...rest }) => rest),
      ...(validatedRequest.defaults ? { defaults: validatedRequest.defaults } : {}),
      maxConcurrency: validatedRequest.maxConcurrency,
      trafficClass: validatedRequest.trafficClass,
      timeoutSec: validatedRequest.timeoutSec,
      failFast: validatedRequest.failFast,
      dryRun: validatedRequest.dryRun,
      stream: subcommand === "run" ? validatedRequest.stream : false,
    };

    const endpoint =
      subcommand === "plan" ? `${target.url}/api/batch/plan` : `${target.url}/api/batch/run`;
    const timeoutMs =
      subcommand === "plan"
        ? GATEWAY_PLAN_TIMEOUT_MS
        : Math.min(
            GATEWAY_RUN_MAX_TIMEOUT_MS,
            Math.max(
              GATEWAY_RUN_TIMEOUT_BUFFER_MS,
              Math.ceil(
                validatedRequest.items.length / Math.max(1, validatedRequest.maxConcurrency),
              ) *
                validatedRequest.timeoutSec *
                1000 +
                GATEWAY_RUN_TIMEOUT_BUFFER_MS,
            ),
          );

    const execGateway = async (signal?: AbortSignal): Promise<number> => {
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept:
              subcommand === "run" && validatedRequest.stream
                ? "application/x-ndjson, application/json"
                : "application/json",
            ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
            ...(adminForLoopback ? { "x-headrace-admin-token": adminForLoopback } : {}),
          },
          body: JSON.stringify(payloadBody),
          redirect: "error",
          signal: buildRequestSignal(signal, timeoutMs),
        });

        if (!res.ok) {
          const errRaw = await readBoundedResponseText(res, MAX_GATEWAY_RESPONSE_BYTES);
          const detail = extractScrubbedHttpError(errRaw, scrub, 400, `HTTP ${res.status}`);
          io.stderr(`Gateway batch error (HTTP ${res.status}): ${detail}`);
          return 1;
        }

        const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
        const rawText = await readBoundedResponseText(res, MAX_GATEWAY_RESPONSE_BYTES);

        if (subcommand === "plan") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            io.stderr("Gateway returned an invalid batch plan payload.");
            return 1;
          }
          if (!isPlainObject(parsed) || !Array.isArray(parsed.planItems)) {
            io.stderr("Gateway returned an invalid batch plan payload.");
            return 1;
          }
          const safePlan = projectSafeBatchPlan(parsed as unknown as BatchPlanReport, userHomeDir);
          if (outPath) {
            writeSymlinkSafeAtomicFile(outPath, serializePlanJsonl(safePlan, userHomeDir));
          }
          if (asJson) {
            io.stdout(JSON.stringify(safePlan, null, 2));
          } else {
            io.stdout(formatBatchPlanTable(safePlan, userHomeDir));
          }
          return 0;
        }

        // subcommand === "run": handle NDJSON or JSON response.
        if (contentType.includes("application/x-ndjson")) {
          const items: BatchItemResult[] = [];
          let summary: BatchRunSummary | undefined;
          for (const rawLine of rawText.split(/\r?\n/)) {
            const trimmed = rawLine.trim();
            if (!trimmed) continue;
            let parsedLine: unknown;
            try {
              parsedLine = JSON.parse(trimmed);
            } catch {
              continue;
            }
            if (!isPlainObject(parsedLine)) continue;
            if (parsedLine.type === "item") {
              items.push(
                projectSafeBatchItemResult(parsedLine as unknown as BatchItemResult, userHomeDir),
              );
            } else if (parsedLine.type === "summary") {
              summary = projectSafeBatchSummary(
                parsedLine as unknown as BatchRunSummary,
                userHomeDir,
              );
            }
          }
          if (!summary) {
            io.stderr("Gateway NDJSON stream ended without a final batch summary.");
            return 1;
          }
          items.sort((a, b) => a.index - b.index);
          if (outPath) {
            writeSymlinkSafeAtomicFile(outPath, serializeRunJsonl(items, summary, userHomeDir));
          }
          const responseObj: BatchRunResponse = {
            schemaVersion: 1,
            batchId: summary.batchId,
            plan: {
              schemaVersion: 1,
              plannedAt: summary.startedAt,
              totalItems: summary.totalItems,
              plannedCount: summary.completedCount + summary.dryRunCount,
              unroutableCount: summary.unroutableCount,
              blockedGuardrailCount: summary.skippedGuardrailCount,
              blockedHeadroomCount: summary.skippedHeadroomCount,
              requestedConcurrency: summary.requestedConcurrency,
              effectiveConcurrency: summary.effectiveConcurrency,
              trafficClass: summary.trafficClass,
              headroomBlocked: summary.status === "blocked_headroom",
              headroomThrottled: summary.effectiveConcurrency < summary.requestedConcurrency,
              headroomReasons: [],
              guardrailBlocked: summary.skippedGuardrailCount > 0,
              totalEstimatedUsd: summary.totalEstimatedUsd,
              totalEstimatedAvoidedPaygUsd: summary.totalEstimatedAvoidedPaygUsd,
              planGroups: [],
              planItems: [],
              advisories: summary.advisories,
            },
            results: items,
            summary,
          };
          if (asJson) {
            io.stdout(
              JSON.stringify({ batchId: summary.batchId, results: items, summary }, null, 2),
            );
          } else {
            io.stdout(formatBatchRunHuman(responseObj, userHomeDir, scrub));
          }
          return summary.status === "failed" ||
            summary.status === "blocked_headroom" ||
            summary.status === "blocked_guardrail" ||
            summary.status === "cancelled"
            ? 1
            : 0;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          io.stderr("Gateway returned an invalid batch run response.");
          return 1;
        }
        if (
          !isPlainObject(parsed) ||
          !Array.isArray(parsed.results) ||
          !isPlainObject(parsed.summary)
        ) {
          io.stderr("Gateway returned an invalid batch run response.");
          return 1;
        }
        const safeResults = (parsed.results as BatchItemResult[]).map((r) =>
          projectSafeBatchItemResult(r, userHomeDir),
        );
        const safeSummary = projectSafeBatchSummary(
          parsed.summary as unknown as BatchRunSummary,
          userHomeDir,
        );
        const safePlan = isPlainObject(parsed.plan)
          ? projectSafeBatchPlan(parsed.plan as unknown as BatchPlanReport, userHomeDir)
          : undefined;
        const safeResponse: BatchRunResponse = {
          schemaVersion: 1,
          batchId: safeSummary.batchId,
          plan: safePlan ?? {
            schemaVersion: 1,
            plannedAt: safeSummary.startedAt,
            totalItems: safeSummary.totalItems,
            plannedCount: safeSummary.completedCount + safeSummary.dryRunCount,
            unroutableCount: safeSummary.unroutableCount,
            blockedGuardrailCount: safeSummary.skippedGuardrailCount,
            blockedHeadroomCount: safeSummary.skippedHeadroomCount,
            requestedConcurrency: safeSummary.requestedConcurrency,
            effectiveConcurrency: safeSummary.effectiveConcurrency,
            trafficClass: safeSummary.trafficClass,
            headroomBlocked: safeSummary.status === "blocked_headroom",
            headroomThrottled: safeSummary.effectiveConcurrency < safeSummary.requestedConcurrency,
            headroomReasons: [],
            guardrailBlocked: safeSummary.skippedGuardrailCount > 0,
            totalEstimatedUsd: safeSummary.totalEstimatedUsd,
            totalEstimatedAvoidedPaygUsd: safeSummary.totalEstimatedAvoidedPaygUsd,
            planGroups: [],
            planItems: [],
            advisories: safeSummary.advisories,
          },
          results: safeResults,
          summary: safeSummary,
        };
        if (outPath) {
          writeSymlinkSafeAtomicFile(
            outPath,
            serializeRunJsonl(safeResults, safeSummary, userHomeDir),
          );
        }
        if (asJson) {
          io.stdout(JSON.stringify(safeResponse, null, 2));
        } else {
          io.stdout(formatBatchRunHuman(safeResponse, userHomeDir, scrub));
        }
        return safeSummary.status === "failed" ||
          safeSummary.status === "blocked_headroom" ||
          safeSummary.status === "blocked_guardrail" ||
          safeSummary.status === "cancelled"
          ? 1
          : 0;
      } catch (err) {
        io.stderr(scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    };

    if (helpers?.withSigintAbort) {
      return helpers.withSigintAbort((sig) => execGateway(sig), io.signal);
    }
    return execGateway(io.signal);
  }

  // =========================================================================
  // OFFLINE MODE (no `--gateway`)
  // =========================================================================
  if (subcommand === "run" && !dryRun) {
    io.stderr(
      "Live batch execution requires a running gateway ('--gateway <url>'); pass '--dry-run' or use 'headrace batch plan' to simulate offline.",
    );
    return 1;
  }

  try {
    const accounts = store.loadPool();
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const trajectoryTracker = new QuotaTrajectoryTracker();
    if (accounts.length > 0) {
      try {
        authBroker.loadFromStore(store, accounts, trajectoryTracker, nowMs);
      } catch {
        // Ignore missing/corrupt auth-state.json in offline planning mode.
      }
      try {
        authBroker.reconcileClock(accounts, nowMs);
      } catch {
        // Preserve loaded accounts if clock reconciliation fails.
      }
      trajectoryTracker.recordPool(accounts, nowMs);
    }

    let headroom: BatchHeadroomSignal;
    try {
      if (deps?.probeHostHeadroom) {
        headroom = deps.probeHostHeadroom(os.tmpdir(), nowMs);
      } else {
        const snap = probeHostHeadroom(os.tmpdir(), nowMs);
        const { diskPath: _omitted, ...safeSnap } = snap;
        const evaluation = evaluateHostHeadroom(safeSnap);
        headroom = {
          admitted: evaluation.admitted,
          reasons: evaluation.reasons,
          snapshot: {
            cpuCount: safeSnap.cpuCount,
            loadAvg1m: safeSnap.loadAvg1m,
            memoryFreePercent: safeSnap.memoryFreePercent,
            swapUsedPercent: safeSnap.swapUsedPercent,
            freeMemMb: safeSnap.freeMemMb,
            freeDiskGb: safeSnap.freeDiskGb,
          },
        };
      }
    } catch {
      headroom = { admitted: false, reasons: ["Local host headroom probe failed."] };
    }

    const guardrailsConfig = loadGuardrailsConfig(store);
    const currentSpend = computeCurrentSpendFromStore(store, nowMs);
    const guardrailEvaluation = guardrailsConfig.enabled
      ? evaluateGuardrails({
          accounts,
          config: guardrailsConfig,
          trafficClass: validatedRequest.trafficClass,
          currentSpend,
          nowMs,
        })
      : undefined;
    const customModels = store.loadCustomModels();

    const plan = planBatchExecution({
      accounts,
      request: validatedRequest,
      nowMs,
      homeDir: userHomeDir,
      headroom,
      guardrailsConfig,
      currentSpend,
      guardrailEvaluation,
      resolveProfile: (id) => resolveRoutingProfile(store, id, userHomeDir),
      trajectories: trajectoryTracker.forecastPool(accounts, nowMs),
      observations: store.loadObservations(),
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
    });

    if (subcommand === "plan") {
      if (outPath) {
        writeSymlinkSafeAtomicFile(outPath, serializePlanJsonl(plan, userHomeDir));
      }
      if (asJson) {
        io.stdout(JSON.stringify(plan, null, 2));
      } else {
        io.stdout(formatBatchPlanTable(plan, userHomeDir));
      }
      return 0;
    }

    // Offline `run --dry-run`
    const batchId = `batch_dry_${randomUUID().slice(0, 8)}`;
    const results = buildDryRunBatchResults(plan, userHomeDir);
    const summary = buildBatchRunSummary({
      batchId,
      plan,
      results,
      dryRun: true,
      startedAtMs: nowMs,
      completedAtMs: nowMs,
      homeDir: userHomeDir,
    });
    const response: BatchRunResponse = {
      schemaVersion: 1,
      batchId,
      plan,
      results,
      summary,
    };
    if (outPath) {
      writeSymlinkSafeAtomicFile(outPath, serializeRunJsonl(results, summary, userHomeDir));
    }
    if (asJson) {
      io.stdout(JSON.stringify(response, null, 2));
    } else {
      io.stdout(formatBatchRunHuman(response, userHomeDir, offlineScrub));
    }
    return plan.headroomBlocked || plan.guardrailBlocked ? 1 : 0;
  } catch (err) {
    io.stderr(offlineScrub(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
