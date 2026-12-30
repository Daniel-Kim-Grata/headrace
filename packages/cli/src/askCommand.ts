import os from "node:os";
import { AdapterRegistry, validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  ASK_CONSENSUS_PARALLEL_DEFAULT,
  ASK_CONSENSUS_PARALLEL_MAX,
  ASK_CONSENSUS_PARALLEL_MIN,
  ASK_MAX_TOKENS_MAX,
  ASK_MAX_TOKENS_MIN,
  type AskUsageSummary,
  AskValidationError,
  type HeadraceStore,
  HiveMemoryStore,
  QuotaReservationBook,
  RequestPacer,
  type RoutingDecision,
  type RoutingProfile,
  type RoutingRequest,
  type SwarmEvent,
  type SwarmRunRecord,
  type SwarmWorkerResult,
  type TaskClass,
  type TaskWeight,
  assertSafeAccountId,
  assertSafeAskProfileId,
  buildAskGatewayRequest,
  buildAskMessages,
  buildConsensusSwarmRequest,
  buildSpilloverLedgerEntry,
  compileStageContext,
  extractAskUsageFromEnvelope,
  extractConsensusSummary,
  formatAskProvenanceFooter,
  formatConsensusOutput,
  isAccountUnavailable,
  lookupModelSpec,
  mergeQuotaSnapshot,
  parseVirtualModelAlias,
  redactPotentialSecrets,
  resolveMonotonicTrustTier,
  routeTask,
  scrubAskText,
} from "@headrace/core";
import { type SwarmSpecInput, executeSwarm } from "@headrace/sandboxes";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_RESPONSE_BYTES = 8 * 1024 * 1024;
const GATEWAY_CONTROL_TIMEOUT_MS = 10_000;
const GATEWAY_COMPLETION_TIMEOUT_MS = 120_000;
const SSE_POST_TERMINAL_GRACE_MS = 5_000;
const SWARM_FINALIZE_MAX_ATTEMPTS = 5;
const SWARM_FINALIZE_RETRY_DELAY_MS = 100;

const STREAM_BEARER_INLINE_REGEX = /\bBearer\s+\S{4,}/gi;
const STREAM_HEADRACE_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:hr|hrgw)_[A-Za-z0-9._-]{6,}(?![A-Za-z0-9])/gi;
const STREAM_SK_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:sk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{8,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{12,}|(?:gsk|hf)_[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_.-]{12,})(?![A-Za-z0-9])/gi;
const STREAM_GH_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})(?![A-Za-z0-9])/gi;
const STREAM_GLPAT_TOKEN_REGEX = /(?<![A-Za-z0-9])glpat-[A-Za-z0-9._-]{6,}(?![A-Za-z0-9])/gi;

const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set([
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

const VALID_WEIGHTS: ReadonlySet<TaskWeight> = new Set(["light", "medium", "heavy"]);

const ALLOWED_ASK_FLAGS = new Set([
  "class",
  "preset",
  "weight",
  "trust",
  "zero-retention",
  "model",
  "account",
  "stream",
  "with-hive",
  "workspace",
  "cwd",
  "gateway",
  "auth-token-file",
  "admin-token-file",
  "plist-dir",
  "home",
  "json",
  "help",
  "profile",
  "system",
  "max-tokens",
  "dry-run",
  "consensus",
  "parallel",
  "cross-family",
]);

const ASK_USAGE = [
  "Usage:",
  '  headrace ask "<prompt>" [--profile <id>] [--preset <p>] [--class <taskClass>] [--weight <w>]',
  "               [--trust public|private|regulated] [--zero-retention] [--model <id|alias>]",
  "               [--account <id>] [--system <text>] [--max-tokens <1..128000>] [--stream]",
  "               [--dry-run] [--consensus [--parallel <2..4>] [--cross-family[=false]]]",
  "               [--with-hive] [--workspace <id>] [--cwd <dir>]",
  "               [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>]",
  "               [--home <dir>] [--json]",
].join("\n");

export interface AskCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs: number;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
  resolveProfile?: (id: string) => RoutingProfile | null;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parsePlainJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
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
    return scrubAskText(out, homeDir);
  };
}

function scrubOptionalString(
  value: string | undefined,
  scrubFn: (text: string) => string,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = scrubFn(value);
  return cleaned || undefined;
}

function redactSecretTokensOnly(text: string, tokens: Array<string | undefined>): string {
  let out = text;
  for (const tok of tokens) {
    if (typeof tok === "string" && tok.length > 0) {
      out = out.split(tok).join("[REDACTED]");
    }
  }
  return out;
}

/**
 * Strips ANSI/C1 control sequences and inline secret/gateway tokens from a single
 * streamed delta chunk WITHOUT trimming leading/trailing spaces (which are
 * semantically significant in token streams).
 */
function sanitizeStreamDelta(raw: string, tokens: Array<string | undefined>): string {
  let out = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        i += 2;
        while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
        while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
        if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
        continue;
      }
      if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        i += 2;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c === 0x07 || c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      i += next >= 0x40 && next <= 0x7e ? 2 : 1;
      continue;
    }
    if (code === 0x9b) {
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
      if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
      continue;
    }
    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    if ((code <= 0x1f && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f)) {
      i += 1;
      continue;
    }
    out += raw[i] ?? "";
    i += 1;
  }
  const tokenScrubbed = redactSecretTokensOnly(out, tokens);
  return redactPotentialSecrets(tokenScrubbed)
    .replace(STREAM_BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(STREAM_HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(STREAM_SK_TOKEN_REGEX, "[REDACTED]")
    .replace(STREAM_GLPAT_TOKEN_REGEX, "[REDACTED]")
    .replace(STREAM_GH_TOKEN_REGEX, "[REDACTED]");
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

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function extractErrorMessage(parsed: Record<string, unknown> | null, fallback: string): string {
  if (!parsed) return fallback;
  if (typeof parsed.error === "string" && parsed.error.trim()) {
    return parsed.error.trim();
  }
  if (
    parsed.error &&
    typeof parsed.error === "object" &&
    !Array.isArray(parsed.error) &&
    typeof (parsed.error as Record<string, unknown>).message === "string"
  ) {
    const msg = String((parsed.error as Record<string, unknown>).message).trim();
    if (msg) return msg;
  }
  if (typeof parsed.message === "string" && parsed.message.trim()) {
    return parsed.message.trim();
  }
  return fallback;
}

/**
 * Scrubs full JSON error messages or raw non-JSON HTTP error bodies BEFORE
 * truncating so secret tokens/paths straddling the truncation boundary are
 * never partially leaked.
 */
function extractScrubbedHttpError(
  parsed: Record<string, unknown> | null,
  rawText: string,
  scrubFn: (text: string) => string,
  maxChars: number,
  emptyFallback: string,
): string {
  const parsedMsg = extractErrorMessage(parsed, "");
  if (parsedMsg) {
    const scrubbed = scrubFn(parsedMsg);
    return scrubbed ? scrubbed.slice(0, maxChars) : emptyFallback;
  }
  const scrubbedRaw = scrubFn(rawText);
  return scrubbedRaw ? scrubbedRaw.slice(0, maxChars) : emptyFallback;
}

function isTerminalSwarmStatus(status: unknown): status is "completed" | "failed" | "cancelled" {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function hasPopulatedConsensusOutputs(record: SwarmRunRecord): boolean {
  if (typeof record.synthesis?.output === "string" && record.synthesis.output.trim().length > 0) {
    return true;
  }
  if (typeof record.summary === "string" && record.summary.trim().length > 0) {
    return true;
  }
  if (
    Array.isArray(record.results) &&
    record.results.some((r) => typeof r.output === "string" && r.output.trim().length > 0)
  ) {
    return true;
  }
  return false;
}

function isFinalizedSwarmRecord(record: SwarmRunRecord): boolean {
  if (!isTerminalSwarmStatus(record.status)) return false;
  if (hasPopulatedConsensusOutputs(record)) return true;
  if (record.status === "failed" || record.status === "cancelled") {
    return Boolean(
      (typeof record.error === "string" && record.error.trim().length > 0) ||
        (typeof record.completedAt === "string" && record.completedAt.trim().length > 0),
    );
  }
  return false;
}

function projectFiniteNumbers(raw: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    }
  }
  return out;
}

function projectScrubbedWorkerResult(
  worker: SwarmWorkerResult,
  scrubFn: (text: string) => string,
): SwarmWorkerResult {
  const safeUsage = isPlainObject(worker.usage)
    ? (projectFiniteNumbers(worker.usage as Record<string, unknown>) as SwarmWorkerResult["usage"])
    : undefined;
  const safeModifiedFiles = Array.isArray(worker.modifiedFiles)
    ? worker.modifiedFiles.map((f) => scrubFn(String(f))).filter((f): f is string => Boolean(f))
    : undefined;
  return {
    workerId: scrubFn(String(worker.workerId ?? "worker")) || "worker",
    role: (scrubFn(String(worker.role ?? "researcher")) ||
      "researcher") as SwarmWorkerResult["role"],
    title: scrubFn(String(worker.title ?? "")),
    status: (scrubFn(String(worker.status ?? "unknown")) ||
      "unknown") as SwarmWorkerResult["status"],
    ...(typeof worker.round === "number" && Number.isFinite(worker.round)
      ? { round: worker.round }
      : {}),
    ...(typeof worker.debaterSlot === "number" && Number.isFinite(worker.debaterSlot)
      ? { debaterSlot: worker.debaterSlot }
      : {}),
    ...(typeof worker.accountId === "string" && worker.accountId
      ? { accountId: scrubFn(worker.accountId) }
      : {}),
    ...(typeof worker.accountLabel === "string" && worker.accountLabel
      ? { accountLabel: scrubFn(worker.accountLabel) }
      : {}),
    ...(typeof worker.provider === "string" && worker.provider
      ? { provider: scrubFn(worker.provider) as SwarmWorkerResult["provider"] }
      : {}),
    ...(typeof worker.modelId === "string" && worker.modelId
      ? { modelId: scrubFn(worker.modelId) }
      : {}),
    ...(typeof worker.family === "string" && worker.family
      ? { family: scrubFn(worker.family) as SwarmWorkerResult["family"] }
      : {}),
    ...(typeof worker.branchName === "string" && worker.branchName
      ? { branchName: scrubFn(worker.branchName) }
      : {}),
    ...(typeof worker.startedAt === "string" && worker.startedAt
      ? { startedAt: scrubFn(worker.startedAt) }
      : {}),
    ...(typeof worker.completedAt === "string" && worker.completedAt
      ? { completedAt: scrubFn(worker.completedAt) }
      : {}),
    ...(typeof worker.durationMs === "number" && Number.isFinite(worker.durationMs)
      ? { durationMs: worker.durationMs }
      : {}),
    attempts:
      typeof worker.attempts === "number" && Number.isFinite(worker.attempts) ? worker.attempts : 0,
    ...(typeof worker.output === "string" ? { output: scrubFn(worker.output) } : {}),
    ...(typeof worker.error === "string" ? { error: scrubFn(worker.error) } : {}),
    ...(safeUsage && Object.keys(safeUsage).length > 0 ? { usage: safeUsage } : {}),
    ...(safeModifiedFiles && safeModifiedFiles.length > 0
      ? { modifiedFiles: safeModifiedFiles }
      : {}),
  };
}

function projectScrubbedSwarmRecord(
  record: SwarmRunRecord,
  scrubFn: (text: string) => string,
): SwarmRunRecord {
  const safeResults = Array.isArray(record.results)
    ? record.results
        .filter((r): r is SwarmWorkerResult => isPlainObject(r))
        .map((r) => projectScrubbedWorkerResult(r, scrubFn))
    : [];
  const safeSynthesis = isPlainObject(record.synthesis)
    ? projectScrubbedWorkerResult(record.synthesis as SwarmWorkerResult, scrubFn)
    : undefined;
  const safeEvents: SwarmEvent[] = Array.isArray(record.events)
    ? record.events
        .filter((ev): ev is SwarmEvent => isPlainObject(ev))
        .map((ev) => ({
          timestamp: scrubFn(String(ev.timestamp ?? "")),
          swarmId: scrubFn(String(ev.swarmId ?? record.swarmId ?? "swarm")) || "swarm",
          kind: (scrubFn(String(ev.kind ?? "")) || "swarm_started") as SwarmEvent["kind"],
          ...(typeof ev.workerId === "string" && ev.workerId
            ? { workerId: scrubFn(ev.workerId) }
            : {}),
          ...(typeof ev.role === "string" && ev.role
            ? { role: scrubFn(ev.role) as SwarmEvent["role"] }
            : {}),
          ...(typeof ev.accountId === "string" && ev.accountId
            ? { accountId: scrubFn(ev.accountId) }
            : {}),
          ...(typeof ev.modelId === "string" && ev.modelId ? { modelId: scrubFn(ev.modelId) } : {}),
          message: scrubFn(String(ev.message ?? "")),
        }))
    : [];
  const safeTopology = (scrubFn(String(record.topology ?? "fanout")) ||
    "fanout") as SwarmRunRecord["topology"];
  const safePreset = (scrubFn(String(record.preset ?? "balanced")) ||
    "balanced") as SwarmRunRecord["preset"];
  const safeStatus = (scrubFn(String(record.status ?? "unknown")) ||
    "unknown") as SwarmRunRecord["status"];
  const safeGoal = scrubFn(String(record.goal ?? ""));
  return {
    schemaVersion: 1,
    swarmId: scrubFn(String(record.swarmId ?? "swarm")) || "swarm",
    goal: safeGoal,
    topology: safeTopology,
    status: safeStatus,
    ...(typeof record.workspaceId === "string" && record.workspaceId
      ? { workspaceId: scrubFn(record.workspaceId) }
      : {}),
    preset: safePreset,
    createdAt: scrubFn(String(record.createdAt ?? "")),
    updatedAt: scrubFn(String(record.updatedAt ?? "")),
    ...(typeof record.completedAt === "string" && record.completedAt
      ? { completedAt: scrubFn(record.completedAt) }
      : {}),
    spec: {
      goal: safeGoal,
      topology: safeTopology,
      preset: safePreset,
      workers: [],
    },
    results: safeResults,
    ...(safeSynthesis ? { synthesis: safeSynthesis } : {}),
    events: safeEvents,
    ...(typeof record.summary === "string" ? { summary: scrubFn(record.summary) } : {}),
    ...(typeof record.error === "string" ? { error: scrubFn(record.error) } : {}),
  };
}

function projectScrubbedCandidate(
  raw: unknown,
  scrubFn: (text: string) => string,
): Record<string, unknown> | null {
  if (!isPlainObject(raw)) return null;
  const out: Record<string, unknown> = {};
  if (typeof raw.accountId === "string") out.accountId = scrubFn(raw.accountId);
  if (typeof raw.accountLabel === "string") out.accountLabel = scrubFn(raw.accountLabel);
  if (typeof raw.provider === "string") out.provider = scrubFn(raw.provider);
  if (typeof raw.family === "string") out.family = scrubFn(raw.family);
  if (typeof raw.modelId === "string") out.modelId = scrubFn(raw.modelId);
  if (typeof raw.poolId === "string") out.poolId = scrubFn(raw.poolId);
  if (typeof raw.billingKind === "string") out.billingKind = scrubFn(raw.billingKind);
  if (typeof raw.belowQualityFloor === "boolean") {
    out.belowQualityFloor = raw.belowQualityFloor;
  }
  if (isPlainObject(raw.breakdown)) {
    out.breakdown = projectFiniteNumbers(raw.breakdown);
  }
  if (Array.isArray(raw.windowUrgencies)) {
    out.windowUrgencies = raw.windowUrgencies.filter(isPlainObject).map((u) => ({
      ...(typeof u.windowKind === "string" ? { windowKind: scrubFn(u.windowKind) } : {}),
      ...(typeof u.label === "string" ? { label: scrubFn(u.label) } : {}),
      ...projectFiniteNumbers(u),
    }));
  }
  if (Array.isArray(raw.reasons)) {
    out.reasons = raw.reasons.map((r) => scrubFn(String(r)));
  }
  return out;
}

function projectScrubbedDisqualified(
  raw: unknown,
  scrubFn: (text: string) => string,
): Record<string, unknown> | null {
  if (!isPlainObject(raw)) return null;
  const out: Record<string, unknown> = {};
  if (typeof raw.accountId === "string") out.accountId = scrubFn(raw.accountId);
  if (typeof raw.accountLabel === "string") out.accountLabel = scrubFn(raw.accountLabel);
  if (typeof raw.modelId === "string") out.modelId = scrubFn(raw.modelId);
  if (typeof raw.reasonCode === "string") out.reasonCode = scrubFn(raw.reasonCode);
  if (typeof raw.detail === "string") out.detail = scrubFn(raw.detail);
  return out;
}

function projectScrubbedRoutingDecision(
  raw: Record<string, unknown>,
  scrubFn: (text: string) => string,
): Record<string, unknown> {
  const selected = raw.selected ? projectScrubbedCandidate(raw.selected, scrubFn) : null;
  const rankedCandidates = Array.isArray(raw.rankedCandidates)
    ? raw.rankedCandidates
        .map((c) => projectScrubbedCandidate(c, scrubFn))
        .filter((c): c is Record<string, unknown> => c !== null)
    : [];
  const disqualified = Array.isArray(raw.disqualified)
    ? raw.disqualified
        .map((d) => projectScrubbedDisqualified(d, scrubFn))
        .filter((d): d is Record<string, unknown> => d !== null)
    : [];
  return {
    ...(typeof raw.decidedAt === "string" ? { decidedAt: scrubFn(raw.decidedAt) } : {}),
    ...(typeof raw.preset === "string" ? { preset: scrubFn(raw.preset) } : {}),
    ...(typeof raw.taskClass === "string" ? { taskClass: scrubFn(raw.taskClass) } : {}),
    selected,
    rankedCandidates,
    disqualified,
    ...(typeof raw.usedQualityFloorFallback === "boolean"
      ? { usedQualityFloorFallback: raw.usedQualityFloorFallback }
      : {}),
    explanation: typeof raw.explanation === "string" ? scrubFn(raw.explanation) : "",
  };
}

function projectScrubbedPlannedWorker(
  raw: unknown,
  scrubFn: (text: string) => string,
): Record<string, unknown> | null {
  if (!isPlainObject(raw)) return null;
  const out: Record<string, unknown> = {
    workerId: typeof raw.workerId === "string" ? scrubFn(raw.workerId) || "worker" : "worker",
  };
  if (typeof raw.role === "string") out.role = scrubFn(raw.role);
  if (typeof raw.title === "string") out.title = scrubFn(raw.title);
  if (typeof raw.round === "number" && Number.isFinite(raw.round)) out.round = raw.round;
  if (typeof raw.debaterSlot === "number" && Number.isFinite(raw.debaterSlot)) {
    out.debaterSlot = raw.debaterSlot;
  }
  if (typeof raw.taskClass === "string") out.taskClass = scrubFn(raw.taskClass);
  if (typeof raw.weight === "string") out.weight = scrubFn(raw.weight);
  if (typeof raw.accountId === "string") out.accountId = scrubFn(raw.accountId);
  if (typeof raw.accountLabel === "string") out.accountLabel = scrubFn(raw.accountLabel);
  if (typeof raw.provider === "string") out.provider = scrubFn(raw.provider);
  if (typeof raw.modelId === "string") out.modelId = scrubFn(raw.modelId);
  if (typeof raw.family === "string") out.family = scrubFn(raw.family);
  if (typeof raw.poolId === "string") out.poolId = scrubFn(raw.poolId);
  if (typeof raw.billingKind === "string") out.billingKind = scrubFn(raw.billingKind);
  if (typeof raw.spilloverUrgency === "number" && Number.isFinite(raw.spilloverUrgency)) {
    out.spilloverUrgency = raw.spilloverUrgency;
  }
  if (typeof raw.estimatedCostUsd === "number" && Number.isFinite(raw.estimatedCostUsd)) {
    out.estimatedCostUsd = raw.estimatedCostUsd;
  }
  if (
    typeof raw.estimatedAvoidedPaygUsd === "number" &&
    Number.isFinite(raw.estimatedAvoidedPaygUsd)
  ) {
    out.estimatedAvoidedPaygUsd = raw.estimatedAvoidedPaygUsd;
  }
  if (typeof raw.explanation === "string") out.explanation = scrubFn(raw.explanation);
  return out;
}

function projectScrubbedConsensusDryRunPlan(
  rawPlan: Record<string, unknown>,
  scrubFn: (text: string) => string,
): Record<string, unknown> {
  const workers = Array.isArray(rawPlan.workers)
    ? rawPlan.workers
        .map((w) => projectScrubbedPlannedWorker(w, scrubFn))
        .filter((w): w is Record<string, unknown> => w !== null)
    : [];
  const synthesizer = rawPlan.synthesizer
    ? projectScrubbedPlannedWorker(rawPlan.synthesizer, scrubFn)
    : undefined;
  const modelFamilies = Array.isArray(rawPlan.modelFamilies)
    ? rawPlan.modelFamilies.map((f) => scrubFn(String(f))).filter(Boolean)
    : [];
  const advisories = Array.isArray(rawPlan.advisories)
    ? rawPlan.advisories.map((a) => scrubFn(String(a))).filter(Boolean)
    : undefined;
  return {
    topology: typeof rawPlan.topology === "string" ? scrubFn(rawPlan.topology) : "fanout",
    preset: typeof rawPlan.preset === "string" ? scrubFn(rawPlan.preset) : "balanced",
    ...(typeof rawPlan.debateRounds === "number" && Number.isFinite(rawPlan.debateRounds)
      ? { debateRounds: rawPlan.debateRounds }
      : {}),
    modelFamilies,
    workers,
    ...(synthesizer ? { synthesizer } : {}),
    ...(typeof rawPlan.totalEstimatedCostUsd === "number" &&
    Number.isFinite(rawPlan.totalEstimatedCostUsd)
      ? { totalEstimatedCostUsd: rawPlan.totalEstimatedCostUsd }
      : {}),
    ...(typeof rawPlan.totalEstimatedAvoidedPaygUsd === "number" &&
    Number.isFinite(rawPlan.totalEstimatedAvoidedPaygUsd)
      ? { totalEstimatedAvoidedPaygUsd: rawPlan.totalEstimatedAvoidedPaygUsd }
      : {}),
    ...(advisories ? { advisories } : {}),
  };
}

function formatDryRunDecision(
  decision: Partial<RoutingDecision>,
  meta: {
    profile?: string;
    viaGateway?: string;
    homeDir: string;
    scrubFn?: (text: string) => string;
  },
): string {
  const scrubText = meta.scrubFn ?? ((text: string) => scrubAskText(text, meta.homeDir));
  const lines: string[] = [];
  const prefix = meta.viaGateway ? "ASK DRY-RUN (gateway)" : "ASK DRY-RUN";
  const profTag = meta.profile ? ` · profile=${scrubText(meta.profile)}` : "";
  lines.push(`${prefix}${profTag}`);
  if (decision.selected) {
    const sel = decision.selected;
    const score = sel.breakdown?.totalScore;
    const spill = sel.breakdown?.spilloverUrgency;
    lines.push(
      `  Selected: ${scrubText(sel.provider)}/${scrubText(sel.modelId)} (${scrubText(sel.accountId)})${typeof score === "number" ? ` · score=${score.toFixed(3)}` : ""}${typeof spill === "number" ? ` · spillover=${spill.toFixed(2)}` : ""}`,
    );
  } else {
    lines.push("  Selected: none (no eligible account)");
  }
  if (typeof decision.explanation === "string" && decision.explanation.trim()) {
    lines.push(`  Reason:   ${scrubText(decision.explanation)}`);
  }
  const ranked = Array.isArray(decision.rankedCandidates) ? decision.rankedCandidates : [];
  if (ranked.length > 1) {
    lines.push("  Alternatives:");
    for (const c of ranked.slice(1, 4)) {
      lines.push(
        `    - ${scrubText(c.provider)}/${scrubText(c.modelId)} (${scrubText(c.accountId)}) score=${c.breakdown.totalScore.toFixed(3)}`,
      );
    }
  }
  return lines.join("\n");
}

function formatConsensusDryRunText(
  plan: Record<string, unknown>,
  profileId: string | undefined,
  homeDir: string,
  scrubFn?: (text: string) => string,
): string {
  const scrubText = scrubFn ?? ((text: string) => scrubAskText(text, homeDir));
  const lines: string[] = [];
  const profTag = profileId ? ` · profile=${scrubText(profileId)}` : "";
  const preset = typeof plan.preset === "string" ? scrubText(plan.preset) : "balanced";
  const families = Array.isArray(plan.modelFamilies)
    ? plan.modelFamilies.map((f) => scrubText(String(f))).join(", ")
    : "";
  lines.push(
    `CONSENSUS DRY-RUN PLAN (fanout · preset=${preset}${profTag}${families ? ` · families=[${families}]` : ""})`,
  );
  const workers = Array.isArray(plan.workers) ? plan.workers : [];
  for (const rawW of workers) {
    if (!isPlainObject(rawW)) continue;
    const wid = scrubText(String(rawW.workerId ?? "worker"));
    const acc = rawW.accountId ? scrubText(String(rawW.accountId)) : "UNASSIGNED";
    const mod = rawW.modelId ? scrubText(String(rawW.modelId)) : "?";
    const fam = rawW.family ? ` [${scrubText(String(rawW.family))}]` : "";
    lines.push(`  • ${wid}: ${acc}/${mod}${fam}`);
  }
  if (isPlainObject(plan.synthesizer)) {
    const s = plan.synthesizer;
    const sacc = s.accountId ? scrubText(String(s.accountId)) : "?";
    const smod = s.modelId ? scrubText(String(s.modelId)) : "?";
    lines.push(`  ◆ synthesizer: ${sacc}/${smod}`);
  }
  return lines.join("\n");
}

function isSwarmRecordObject(value: unknown): value is SwarmRunRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Partial<SwarmRunRecord>;
  return (
    typeof obj.swarmId === "string" && typeof obj.status === "string" && Array.isArray(obj.results)
  );
}

function isValidRoutingProfile(value: unknown): value is RoutingProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Partial<RoutingProfile>;
  return typeof obj.id === "string" && typeof obj.preset === "string";
}

function isSafeSwarmEventsPath(rawPath: string): boolean {
  return (
    rawPath.startsWith("/api/swarms/") &&
    !rawPath.includes("://") &&
    !rawPath.includes("..") &&
    !/[\r\n\0]/.test(rawPath)
  );
}

/**
 * Executes `headrace ask "<prompt>"` in single-model or `--consensus` mode,
 * supporting both offline local-pool execution and `--gateway <url>` dispatch.
 */
export async function runAskCommand(opts: AskCommandOptions): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps, resolveProfile } = opts;

  const userHomeDir =
    deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME ?? os.homedir();
  const offlineScrub = (text: string): string => scrubAskText(text, userHomeDir);
  const nowFn = deps?.nowMs ?? (() => opts.nowMs);
  const fetchFn = deps?.fetch ?? fetch;
  const asJson = flags.json === true;

  if (flags.help === true) {
    io.stdout(ASK_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_ASK_FLAGS.has(key)) {
      const safeKey = offlineScrub(key) || "unknown";
      io.stderr(`Unknown or unsupported flag '--${safeKey}' for 'headrace ask'.\n${ASK_USAGE}`);
      return 1;
    }
  }

  const prompt = positionals.join(" ").trim();
  if (!prompt) {
    io.stderr('Please provide a prompt: headrace ask "<prompt>" [--preset drain_first]');
    return 1;
  }

  const explicitClass = flags.class !== undefined;
  const explicitPreset = flags.preset !== undefined;
  const explicitWeight = flags.weight !== undefined;
  const explicitTrust = flags.trust !== undefined;
  const explicitZdr = flags["zero-retention"] !== undefined;

  const taskClassRes = helpers.validateEnumFlag(
    flags.class,
    VALID_TASK_CLASSES,
    "class",
    "backend_implementation",
  );
  if (!taskClassRes.ok) {
    io.stderr(offlineScrub(taskClassRes.error));
    return 1;
  }
  const presetRes = helpers.validateEnumFlag(
    flags.preset,
    helpers.validPresets,
    "preset",
    "balanced",
  );
  if (!presetRes.ok) {
    io.stderr(offlineScrub(presetRes.error));
    return 1;
  }
  const weightRes = helpers.validateEnumFlag(flags.weight, VALID_WEIGHTS, "weight", "medium");
  if (!weightRes.ok) {
    io.stderr(offlineScrub(weightRes.error));
    return 1;
  }
  const trustRes = helpers.validateEnumFlag(
    flags.trust,
    helpers.validTrustTiers,
    "trust",
    "private",
  );
  if (!trustRes.ok) {
    io.stderr(offlineScrub(trustRes.error));
    return 1;
  }

  let parsedModel: ReturnType<typeof parseVirtualModelAlias>;
  try {
    parsedModel = parseVirtualModelAlias(typeof flags.model === "string" ? flags.model : undefined);
  } catch (err) {
    io.stderr(offlineScrub(err instanceof Error ? err.message : "Invalid '--model'."));
    return 1;
  }

  let preferredAccountId: string | undefined;
  if (flags.account !== undefined) {
    if (typeof flags.account !== "string" || !flags.account.trim()) {
      io.stderr("Flag '--account' requires a valid account ID.");
      return 1;
    }
    try {
      preferredAccountId = assertSafeAccountId(flags.account.trim());
    } catch (err) {
      io.stderr(offlineScrub(err instanceof Error ? err.message : "Invalid '--account'."));
      return 1;
    }
  }

  let systemPrompt: string | undefined;
  if (flags.system !== undefined) {
    if (typeof flags.system !== "string" || !flags.system.trim()) {
      io.stderr("Flag '--system' requires a non-empty system prompt string.");
      return 1;
    }
    systemPrompt = flags.system.trim();
  }

  let maxTokens: number | undefined;
  if (flags["max-tokens"] !== undefined) {
    const maxTokRes = helpers.parseStrictIntFlag(
      flags["max-tokens"],
      "max-tokens",
      ASK_MAX_TOKENS_MIN,
      ASK_MAX_TOKENS_MAX,
    );
    if (!maxTokRes.ok) {
      io.stderr(offlineScrub(maxTokRes.error));
      return 1;
    }
    maxTokens = maxTokRes.value;
  }

  let profileId: string | undefined;
  if (flags.profile !== undefined) {
    if (typeof flags.profile !== "string" || !flags.profile) {
      io.stderr("Flag '--profile' requires a valid routing profile ID.");
      return 1;
    }
    try {
      profileId = assertSafeAskProfileId(flags.profile, userHomeDir);
    } catch (err) {
      io.stderr(offlineScrub(err instanceof Error ? err.message : "Invalid '--profile' ID."));
      return 1;
    }
  }

  const consensus = flags.consensus === true;
  const stream = flags.stream === true;
  const dryRun = flags["dry-run"] === true;

  if (consensus && stream) {
    io.stderr("Flag '--stream' cannot be combined with '--consensus'.");
    return 1;
  }

  let consensusParallel = ASK_CONSENSUS_PARALLEL_DEFAULT;
  if (flags.parallel !== undefined) {
    if (!consensus) {
      io.stderr("Flag '--parallel' is only supported with '--consensus'.");
      return 1;
    }
    const parRes = helpers.parseStrictIntFlag(
      flags.parallel,
      "parallel",
      ASK_CONSENSUS_PARALLEL_MIN,
      ASK_CONSENSUS_PARALLEL_MAX,
    );
    if (!parRes.ok) {
      io.stderr(offlineScrub(parRes.error));
      return 1;
    }
    consensusParallel = parRes.value;
  }

  const crossFamily = flags["cross-family"] !== false;
  const hasGatewayFlag = flags.gateway !== undefined;

  if (preferredAccountId && (hasGatewayFlag || consensus)) {
    io.stderr(
      "--account is only supported in offline single-model 'headrace ask' mode (not with --gateway or --consensus).",
    );
    return 1;
  }

  let workspaceId: string | undefined;
  if (typeof flags.workspace === "string" || typeof flags.cwd === "string") {
    try {
      workspaceId = helpers.resolveCliWorkspace(flags);
    } catch (err) {
      io.stderr(offlineScrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }
  if (flags["with-hive"] === true && !workspaceId) {
    try {
      workspaceId = helpers.resolveCliWorkspace(flags);
    } catch (err) {
      io.stderr(offlineScrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  const computeEffectiveRouting = (profile: RoutingProfile | null) => ({
    taskClass: (explicitClass
      ? taskClassRes.value
      : (parsedModel.taskClass ?? profile?.taskClass ?? taskClassRes.value)) as TaskClass,
    preset: explicitPreset
      ? presetRes.value
      : (parsedModel.preset ?? profile?.preset ?? presetRes.value),
    weight: (explicitWeight ? weightRes.value : (profile?.weight ?? weightRes.value)) as TaskWeight,
    trustTier: resolveMonotonicTrustTier(
      explicitTrust ? trustRes.value : undefined,
      profile?.trustTier,
    ),
    requireZeroDataRetention:
      flags["zero-retention"] === true || profile?.requireZeroDataRetention === true,
  });

  const compileAskPromptWithHive = (routing: {
    taskClass: TaskClass;
    trustTier: "public" | "private" | "regulated";
    requireZeroDataRetention: boolean;
  }): { compiledPrompt: string; hiveContextRecordIds: string[] } => {
    if (flags["with-hive"] !== true || !workspaceId) {
      return { compiledPrompt: prompt, hiveContextRecordIds: [] };
    }
    const hiveStore = new HiveMemoryStore(store);
    const allowZdrRecords = routing.requireZeroDataRetention || routing.trustTier === "regulated";
    const hits = hiveStore.query({
      workspaceId,
      query: prompt,
      maxTrustTier: routing.trustTier,
      allowZeroDataRetention: allowZdrRecords,
      includeQuarantined: false,
      limit: 8,
    });
    if (hits.length === 0) {
      return { compiledPrompt: prompt, hiveContextRecordIds: [] };
    }
    const packet = compileStageContext({
      goal: prompt,
      stage: {
        id: "ask",
        title: "Direct CLI Prompt",
        description: prompt,
        taskClass: routing.taskClass,
      },
      trustTier: routing.trustTier,
      accountZeroDataRetention: allowZdrRecords,
      dependencies: [],
      hiveHits: hits,
    });
    return {
      compiledPrompt: packet.prompt,
      hiveContextRecordIds: packet.includedRecordIds,
    };
  };

  // =========================================================================
  // GATEWAY MODE (`--gateway <url>`)
  // =========================================================================
  if (hasGatewayFlag) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid HTTP or HTTPS URL.");
      return 1;
    }
    const scrubInit = makeScrubber([], userHomeDir);
    const rawGatewayUrl = flags.gateway.trim();
    let parsedGatewayUrl: URL;
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubInit(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }

    const authTokenFile =
      typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"].trim() : undefined;
    if (flags["auth-token-file"] !== undefined && !authTokenFile) {
      io.stderr("Flag '--auth-token-file' requires a valid file path.");
      return 1;
    }
    const adminTokenFile =
      typeof flags["admin-token-file"] === "string" ? flags["admin-token-file"].trim() : undefined;
    if (flags["admin-token-file"] !== undefined && !adminTokenFile) {
      io.stderr("Flag '--admin-token-file' requires a valid file path.");
      return 1;
    }

    // Refuse non-loopback token file attachment BEFORE reading any token file from disk.
    const isLoopbackGateway = isLoopbackUrl(parsedGatewayUrl);
    if (!isLoopbackGateway && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token to a non-loopback '--gateway' URL.");
      return 1;
    }
    if (!isLoopbackGateway && adminTokenFile) {
      io.stderr("Refusing to attach gateway admin token to a non-loopback '--gateway' URL.");
      return 1;
    }

    const plistDir =
      typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
        ? flags["plist-dir"].trim()
        : undefined;

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        adminTokenFile,
        allowAdmin: false,
        allowLiveSwarms: consensus && !dryRun,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env: deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv,
        readTokenFile: helpers.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(scrubInit(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    if (!target.isLoopback && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token to a non-loopback '--gateway' URL.");
      return 1;
    }
    if (!target.isLoopback && adminTokenFile) {
      io.stderr("Refusing to attach gateway admin token to a non-loopback '--gateway' URL.");
      return 1;
    }

    const secretTokens = [target.authToken, target.adminToken];
    const scrub = makeScrubber(secretTokens, userHomeDir);
    const bearerForLoopback = target.isLoopback ? target.authToken : undefined;
    const adminForLoopback = target.isLoopback ? target.adminToken : undefined;

    // Resolve authoritative profile from gateway (never local shadowing!) whenever
    // gateway `--consensus` OR gateway `--with-hive` needs profile constraints/trust tier.
    let gatewayProfile: RoutingProfile | null = null;
    if (profileId && (consensus || flags["with-hive"] === true)) {
      try {
        const profRes = await fetchFn(
          `${target.url}/api/profiles/${encodeURIComponent(profileId)}`,
          {
            method: "GET",
            headers: {
              accept: "application/json",
              ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
            },
            redirect: "error",
            signal: buildRequestSignal(io.signal, GATEWAY_CONTROL_TIMEOUT_MS),
          },
        );
        const profText = await readBoundedResponseText(profRes, MAX_GATEWAY_RESPONSE_BYTES);
        const profObj = parsePlainJsonObject(profText);
        if (!profRes.ok) {
          io.stderr(
            extractScrubbedHttpError(
              profObj,
              profText,
              scrub,
              400,
              `Failed to load profile '${scrub(profileId)}' from gateway (HTTP ${profRes.status}).`,
            ),
          );
          return 1;
        }
        const candidate =
          profObj && isValidRoutingProfile(profObj.profile)
            ? profObj.profile
            : isValidRoutingProfile(profObj)
              ? profObj
              : null;
        if (!candidate) {
          io.stderr("Gateway returned an invalid profile payload.");
          return 1;
        }
        gatewayProfile = candidate;
      } catch (err) {
        io.stderr(scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    if (
      consensus &&
      profileId &&
      gatewayProfile &&
      ((Array.isArray(gatewayProfile.excludedProviders) &&
        gatewayProfile.excludedProviders.length > 0) ||
        (Array.isArray(gatewayProfile.excludedFamilies) &&
          gatewayProfile.excludedFamilies.length > 0) ||
        (Array.isArray(gatewayProfile.preferredProviders) &&
          gatewayProfile.preferredProviders.length > 0))
    ) {
      io.stderr(
        scrub(
          `Profile '${profileId}' defines provider/family routing constraints that POST /api/swarms does not enforce in gateway --consensus mode; omit --gateway to run offline --consensus with full profile filtering, or choose a profile without provider/family filters.`,
        ),
      );
      return 1;
    }

    let gwEffective: ReturnType<typeof computeEffectiveRouting>;
    try {
      gwEffective = computeEffectiveRouting(gatewayProfile);
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    const { compiledPrompt, hiveContextRecordIds } = compileAskPromptWithHive(gwEffective);
    try {
      buildAskMessages(compiledPrompt, systemPrompt);
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : "Invalid prompt."));
      return 1;
    }

    // -----------------------------------------------------------------------
    // Gateway `--consensus` mode (`POST /api/swarms` -> SSE -> `GET /api/swarms/:id`)
    // -----------------------------------------------------------------------
    if (consensus) {
      let swarmBody: ReturnType<typeof buildConsensusSwarmRequest>;
      try {
        swarmBody = buildConsensusSwarmRequest({
          prompt: compiledPrompt,
          systemPrompt,
          parallel: consensusParallel,
          crossFamily,
          dryRun,
          preset: explicitPreset ? presetRes.value : parsedModel.preset,
          trustTier: explicitTrust ? trustRes.value : undefined,
          requireZeroDataRetention: explicitZdr ? flags["zero-retention"] === true : undefined,
          profile: gatewayProfile,
          workspaceId,
        });
      } catch (err) {
        io.stderr(
          scrub(
            err instanceof AskValidationError || err instanceof Error ? err.message : String(err),
          ),
        );
        return 1;
      }

      return helpers.withSigintAbort(async (signal) => {
        try {
          const res = await fetchFn(`${target.url}/api/swarms`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
              ...(!dryRun && adminForLoopback
                ? { "x-headrace-admin-token": adminForLoopback }
                : {}),
            },
            body: JSON.stringify(swarmBody),
            redirect: "error",
            signal: buildRequestSignal(signal, GATEWAY_CONTROL_TIMEOUT_MS),
          });
          const rawText = await readBoundedResponseText(res, MAX_GATEWAY_RESPONSE_BYTES);
          const body = parsePlainJsonObject(rawText);
          if (!res.ok) {
            const errDetail = extractScrubbedHttpError(
              body,
              rawText,
              scrub,
              400,
              `HTTP ${res.status}`,
            );
            io.stderr(`Gateway consensus error (HTTP ${res.status}): ${errDetail}`);
            return 1;
          }
          if (!body) {
            io.stderr("Gateway returned an invalid consensus response payload.");
            return 1;
          }

          // Dry-run (`200`)
          if (dryRun) {
            const planObj = isPlainObject(body.plan)
              ? body.plan
              : isPlainObject(body.dryRunPlan)
                ? body.dryRunPlan
                : body;
            if (asJson) {
              const safePlan = projectScrubbedConsensusDryRunPlan(planObj, scrub);
              const safeRecord = isSwarmRecordObject(body.record)
                ? projectScrubbedSwarmRecord(body.record, scrub)
                : undefined;
              io.stdout(
                JSON.stringify(
                  {
                    viaGateway: target.url,
                    consensus: true,
                    dryRun: true,
                    ...(profileId ? { profile: scrub(profileId) } : {}),
                    ...(typeof body.swarmId === "string" ? { swarmId: scrub(body.swarmId) } : {}),
                    ...(typeof body.status === "string" ? { status: scrub(body.status) } : {}),
                    ...(typeof body.summary === "string" ? { summary: scrub(body.summary) } : {}),
                    hiveContextRecordIds: hiveContextRecordIds.map((id) => scrub(id)),
                    plan: safePlan,
                    ...(safeRecord ? { record: safeRecord } : {}),
                  },
                  null,
                  2,
                ),
              );
            } else {
              io.stdout(formatConsensusDryRunText(planObj, profileId, userHomeDir, scrub));
            }
            return 0;
          }

          const inlineRecord = isSwarmRecordObject(body.record)
            ? body.record
            : isSwarmRecordObject(body)
              ? body
              : undefined;

          // Synchronous terminal record (`200`)
          if (inlineRecord && isTerminalSwarmStatus(inlineRecord.status)) {
            const safeRecord = projectScrubbedSwarmRecord(inlineRecord, scrub);
            const summary = extractConsensusSummary(safeRecord, userHomeDir);
            if (asJson) {
              io.stdout(
                JSON.stringify(
                  {
                    viaGateway: target.url,
                    consensus: true,
                    dryRun: false,
                    ...(profileId ? { profile: scrub(profileId) } : {}),
                    swarmId: summary.swarmId,
                    status: summary.status,
                    summary,
                    record: safeRecord,
                  },
                  null,
                  2,
                ),
              );
            } else {
              io.stdout(formatConsensusOutput(summary, userHomeDir));
            }
            return inlineRecord.status === "completed" ? 0 : 1;
          }

          // Async swarm (`202`): stream `/api/swarms/:id/events`, wait for finalized
          // `event: swarm_snapshot` or natural EOF (with bounded post-terminal grace),
          // then use captured finalized snapshot or retry `GET /api/swarms/:id` until finalized.
          const swarmId =
            typeof body.swarmId === "string" && body.swarmId.trim()
              ? body.swarmId.trim()
              : typeof inlineRecord?.swarmId === "string"
                ? inlineRecord.swarmId
                : "";
          if (!swarmId) {
            io.stderr("Gateway returned an async consensus response without 'swarmId'.");
            return 1;
          }

          const rawEventsPath =
            typeof body.eventsUrl === "string" && isSafeSwarmEventsPath(body.eventsUrl)
              ? body.eventsUrl
              : `/api/swarms/${encodeURIComponent(swarmId)}/events`;

          let terminalStatus: SwarmRunRecord["status"] | undefined;
          let snapshotRecord: SwarmRunRecord | undefined;
          const sseController = new AbortController();
          const sseSignal = combineAbortSignals([
            signal,
            sseController.signal,
            AbortSignal.timeout(GATEWAY_COMPLETION_TIMEOUT_MS),
          ]);

          let eventsRes: Response | null = null;
          try {
            eventsRes = await fetchFn(`${target.url}${rawEventsPath}`, {
              method: "GET",
              headers: {
                accept: "text/event-stream",
                ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
              },
              redirect: "error",
              signal: sseSignal,
            });
          } catch (err) {
            if (!signal.aborted) throw err;
          }

          if (eventsRes?.ok && eventsRes.body) {
            const reader = eventsRes.body.getReader();
            const decoder = new TextDecoder();
            let buf = "";
            let totalBytes = 0;
            let currentEvent = "";
            let sawTerminalEvent = false;
            let finalizedSnapshotCaptured = false;
            let graceExpired = false;
            let graceTimer: ReturnType<typeof setTimeout> | undefined;
            let resolveGrace: (() => void) | undefined;
            const gracePromise = new Promise<"grace_timeout">((resolve) => {
              resolveGrace = () => resolve("grace_timeout");
            });
            const armGraceTimer = () => {
              if (graceTimer) return;
              graceTimer = setTimeout(() => {
                graceExpired = true;
                sseController.abort();
                resolveGrace?.();
              }, SSE_POST_TERMINAL_GRACE_MS);
              graceTimer.unref?.();
            };

            const handleSseLine = (rawLine: string) => {
              const line = rawLine.trim();
              if (!line) {
                currentEvent = "";
                return;
              }
              if (line.startsWith(":")) return;
              if (line.startsWith("event:")) {
                currentEvent = line.slice(6).trim();
                return;
              }
              if (!line.startsWith("data:")) return;
              const payload = line.slice(5).trim();
              if (!payload || payload === "[DONE]") return;
              const evObj = parsePlainJsonObject(payload);
              if (!evObj) return;

              if (currentEvent === "swarm_snapshot") {
                const candidate = isSwarmRecordObject(evObj.record)
                  ? evObj.record
                  : isSwarmRecordObject(evObj)
                    ? evObj
                    : undefined;
                if (candidate) {
                  snapshotRecord = candidate;
                  if (isTerminalSwarmStatus(candidate.status)) {
                    terminalStatus = candidate.status;
                    sawTerminalEvent = true;
                    armGraceTimer();
                  }
                  if (isFinalizedSwarmRecord(candidate)) {
                    finalizedSnapshotCaptured = true;
                  }
                }
                return;
              }

              const ev = evObj as unknown as SwarmEvent;
              if (ev.kind === "swarm_completed") {
                terminalStatus = "completed";
                sawTerminalEvent = true;
                armGraceTimer();
              } else if (ev.kind === "swarm_failed") {
                terminalStatus = "failed";
                sawTerminalEvent = true;
                armGraceTimer();
              } else if (ev.kind === "swarm_cancelled") {
                terminalStatus = "cancelled";
                sawTerminalEvent = true;
                armGraceTimer();
              }
            };

            try {
              while (true) {
                if (signal.aborted) {
                  await reader.cancel().catch(() => {});
                  break;
                }
                const readPromise = reader.read().catch((err) => {
                  if (graceExpired || signal.aborted) {
                    return { value: undefined, done: true as const };
                  }
                  throw err;
                });
                const readResult = sawTerminalEvent
                  ? await Promise.race([readPromise, gracePromise])
                  : await readPromise;
                if (readResult === "grace_timeout") {
                  await reader.cancel().catch(() => {});
                  break;
                }
                const { value, done } = readResult;
                if (done) break;
                if (value) {
                  totalBytes += value.byteLength;
                  if (totalBytes > MAX_GATEWAY_RESPONSE_BYTES) {
                    await reader.cancel().catch(() => {});
                    throw new Error("Gateway consensus stream exceeded 8 MiB limit.");
                  }
                  buf += decoder.decode(value, { stream: true });
                  const lines = buf.split("\n");
                  buf = lines.pop() ?? "";
                  for (const line of lines) handleSseLine(line);
                }
                if (finalizedSnapshotCaptured) {
                  await reader.cancel().catch(() => {});
                  break;
                }
              }
              buf += decoder.decode();
              if (buf.trim()) handleSseLine(buf);
            } catch (err) {
              if (!signal.aborted && !graceExpired) throw err;
              await reader.cancel().catch(() => {});
            } finally {
              if (graceTimer) clearTimeout(graceTimer);
              reader.releaseLock();
            }
          }

          const cancelRemoteSwarm = async (): Promise<number> => {
            await fetchFn(`${target.url}/api/swarms/${encodeURIComponent(swarmId)}/cancel`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
                ...(adminForLoopback ? { "x-headrace-admin-token": adminForLoopback } : {}),
              },
              body: "{}",
              redirect: "error",
              signal: AbortSignal.timeout(GATEWAY_CONTROL_TIMEOUT_MS),
            }).catch(() => {});
            io.stderr(`Consensus swarm '${scrub(swarmId)}' cancelled.`);
            return 1;
          };

          if (signal.aborted) {
            return cancelRemoteSwarm();
          }

          let finalRecord: SwarmRunRecord | undefined =
            snapshotRecord && isFinalizedSwarmRecord(snapshotRecord) ? snapshotRecord : undefined;

          if (!finalRecord) {
            let lastFetchedRecord: SwarmRunRecord | undefined = snapshotRecord;
            for (let attempt = 1; attempt <= SWARM_FINALIZE_MAX_ATTEMPTS; attempt += 1) {
              if (signal.aborted) {
                return cancelRemoteSwarm();
              }
              const finalRes = await fetchFn(
                `${target.url}/api/swarms/${encodeURIComponent(swarmId)}`,
                {
                  method: "GET",
                  headers: {
                    accept: "application/json",
                    ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
                  },
                  redirect: "error",
                  signal: buildRequestSignal(signal, GATEWAY_CONTROL_TIMEOUT_MS),
                },
              );
              const finalText = await readBoundedResponseText(finalRes, MAX_GATEWAY_RESPONSE_BYTES);
              const finalObj = parsePlainJsonObject(finalText);
              if (!finalRes.ok) {
                const errDetail = extractScrubbedHttpError(
                  finalObj,
                  finalText,
                  scrub,
                  300,
                  `HTTP ${finalRes.status}`,
                );
                io.stderr(
                  `Failed to fetch consensus swarm '${scrub(swarmId)}' (HTTP ${finalRes.status}): ${errDetail}`,
                );
                return 1;
              }
              const fetchedRecord = isSwarmRecordObject(finalObj?.record)
                ? finalObj.record
                : isSwarmRecordObject(finalObj)
                  ? finalObj
                  : undefined;
              if (fetchedRecord) {
                lastFetchedRecord = fetchedRecord;
                if (isFinalizedSwarmRecord(fetchedRecord)) {
                  finalRecord = fetchedRecord;
                  break;
                }
              }
              if (attempt < SWARM_FINALIZE_MAX_ATTEMPTS) {
                await sleepWithAbort(SWARM_FINALIZE_RETRY_DELAY_MS, signal);
              }
            }
            if (signal.aborted) {
              return cancelRemoteSwarm();
            }
            finalRecord ??= lastFetchedRecord ?? inlineRecord;
          }

          if (!finalRecord) {
            io.stderr("Gateway returned an invalid consensus swarm record.");
            return 1;
          }

          const safeFinalRecord = projectScrubbedSwarmRecord(finalRecord, scrub);
          const summary = extractConsensusSummary(safeFinalRecord, userHomeDir);
          if (asJson) {
            io.stdout(
              JSON.stringify(
                {
                  viaGateway: target.url,
                  consensus: true,
                  dryRun: false,
                  ...(profileId ? { profile: scrub(profileId) } : {}),
                  swarmId: summary.swarmId,
                  status: summary.status,
                  summary,
                  record: safeFinalRecord,
                },
                null,
                2,
              ),
            );
          } else {
            io.stdout(formatConsensusOutput(summary, userHomeDir));
          }
          const finalStatus = finalRecord.status ?? terminalStatus ?? "completed";
          return finalStatus === "completed" ? 0 : 1;
        } catch (err) {
          if (signal.aborted) {
            io.stderr("Consensus swarm aborted by caller.");
            return 1;
          }
          io.stderr(scrub(err instanceof Error ? err.message : String(err)));
          return 1;
        }
      }, io.signal);
    }

    // -----------------------------------------------------------------------
    // Gateway single-model `--dry-run` (`POST /api/route/explain`)
    // -----------------------------------------------------------------------
    const explicitTaskClassHeader = explicitClass ? taskClassRes.value : parsedModel.taskClass;
    let gwReq: ReturnType<typeof buildAskGatewayRequest>;
    try {
      gwReq = buildAskGatewayRequest({
        prompt: compiledPrompt,
        systemPrompt,
        model: typeof flags.model === "string" ? flags.model : undefined,
        profile: profileId,
        preset: explicitPreset
          ? presetRes.value
          : parsedModel.preset !== undefined
            ? parsedModel.preset
            : profileId
              ? undefined
              : gwEffective.preset,
        taskClass: explicitTaskClassHeader,
        weight: explicitWeight ? weightRes.value : profileId ? undefined : weightRes.value,
        trustTier: explicitTrust ? trustRes.value : profileId ? undefined : trustRes.value,
        requireZeroDataRetention: explicitZdr
          ? flags["zero-retention"] === true
          : profileId
            ? undefined
            : false,
        stream,
        maxTokens,
        dryRun,
        bearerToken: bearerForLoopback,
        homeDir: userHomeDir,
      });
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    if (dryRun) {
      try {
        const res = await fetchFn(`${target.url}${gwReq.path}`, {
          method: gwReq.method,
          headers: gwReq.headers,
          body: JSON.stringify(gwReq.body),
          redirect: "error",
          signal: buildRequestSignal(io.signal, GATEWAY_CONTROL_TIMEOUT_MS),
        });
        const rawText = await readBoundedResponseText(res, MAX_GATEWAY_RESPONSE_BYTES);
        const parsed = parsePlainJsonObject(rawText);
        if (!res.ok) {
          const errDetail = extractScrubbedHttpError(
            parsed,
            rawText,
            scrub,
            400,
            `HTTP ${res.status}`,
          );
          io.stderr(`Gateway route explain failed (HTTP ${res.status}): ${errDetail}`);
          return 1;
        }
        if (!parsed) {
          io.stderr("Gateway returned an invalid route explanation payload.");
          return 1;
        }
        const decision = parsed as unknown as Partial<RoutingDecision>;
        if (asJson) {
          const safeDecision = projectScrubbedRoutingDecision(parsed, scrub);
          io.stdout(
            JSON.stringify(
              {
                viaGateway: target.url,
                dryRun: true,
                ...(profileId ? { profile: scrub(profileId) } : {}),
                hiveContextRecordIds: hiveContextRecordIds.map((id) => scrub(id)),
                ...safeDecision,
              },
              null,
              2,
            ),
          );
        } else {
          io.stdout(
            formatDryRunDecision(decision, {
              profile: profileId,
              viaGateway: target.url,
              homeDir: userHomeDir,
              scrubFn: scrub,
            }),
          );
        }
        return decision.selected ? 0 : 1;
      } catch (err) {
        io.stderr(scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    // -----------------------------------------------------------------------
    // Gateway single-model live completion (`POST /v1/chat/completions`)
    // -----------------------------------------------------------------------
    try {
      const gwResult = await helpers.withSigintAbort(async (signal) => {
        const res = await fetchFn(`${target.url}${gwReq.path}`, {
          method: gwReq.method,
          headers: gwReq.headers,
          body: JSON.stringify(gwReq.body),
          redirect: "error",
          signal: buildRequestSignal(signal, GATEWAY_COMPLETION_TIMEOUT_MS),
        });

        let accountId = res.headers.get("x-headrace-account") ?? undefined;
        let modelId = res.headers.get("x-headrace-model") ?? undefined;
        let provider = res.headers.get("x-headrace-provider") ?? undefined;
        const headerProfile = res.headers.get("x-headrace-profile")?.trim() || undefined;
        let responseProfile = headerProfile ?? profileId;
        const responsePreset = res.headers.get("x-headrace-preset") ?? gwEffective.preset;
        const responseTaskClass = res.headers.get("x-headrace-task-class") ?? gwEffective.taskClass;
        const score = res.headers.get("x-headrace-score") ?? undefined;
        const spilloverUrgency = res.headers.get("x-headrace-spillover-urgency") ?? undefined;

        if (!res.ok) {
          const errRaw = await readBoundedResponseText(res, 16 * 1024).catch(() => "");
          const errParsed = parsePlainJsonObject(errRaw);
          const errText = extractScrubbedHttpError(
            errParsed,
            errRaw,
            scrub,
            500,
            `HTTP ${res.status}`,
          );
          return { ok: false as const, error: `Gateway error (HTTP ${res.status}): ${errText}` };
        }

        let content = "";
        let streamedToStdout = false;
        let usage: AskUsageSummary | undefined;
        const writeStreamChunk = io.stdoutRaw;

        if (stream && res.body) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          let totalBytes = 0;
          let currentEvent = "";
          let streamError: string | undefined;
          let lastChunkEndedWithNewline = false;
          const handleLine = (rawLine: string) => {
            const line = rawLine.trim();
            if (!line) {
              currentEvent = "";
              return;
            }
            if (line.startsWith("event:")) {
              currentEvent = line.slice(6).trim();
              return;
            }
            if (!line.startsWith("data:")) return;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") return;
            const chunkObj = parsePlainJsonObject(payload);
            if (!chunkObj) {
              if (currentEvent === "error") {
                streamError = scrub(payload);
              }
              return;
            }
            const chunk = chunkObj as {
              type?: unknown;
              error?: { message?: unknown } | string;
              choices?: Array<{ delta?: { content?: unknown } }>;
            };
            if (currentEvent === "error" || chunk.type === "error" || chunk.error) {
              const errMsg =
                typeof chunk.error === "string"
                  ? chunk.error
                  : chunk.error && typeof chunk.error.message === "string"
                    ? chunk.error.message
                    : payload;
              streamError = scrub(String(errMsg || "Gateway stream interrupted."));
              return;
            }
            const chunkUsage = extractAskUsageFromEnvelope(chunkObj);
            if (chunkUsage) usage = chunkUsage;
            const delta = Array.isArray(chunk.choices)
              ? chunk.choices[0]?.delta?.content
              : undefined;
            if (typeof delta === "string" && delta) {
              const safeDelta = sanitizeStreamDelta(delta, secretTokens);
              content += safeDelta;
              if (!asJson && writeStreamChunk && safeDelta) {
                streamedToStdout = true;
                lastChunkEndedWithNewline = safeDelta.endsWith("\n");
                writeStreamChunk(safeDelta);
              }
            }
          };
          try {
            while (true) {
              if (signal.aborted) {
                await reader.cancel().catch(() => {});
                return { ok: false as const, error: "Aborted by caller." };
              }
              const { value, done } = await reader.read();
              if (done) break;
              if (value) {
                totalBytes += value.byteLength;
                if (totalBytes > MAX_GATEWAY_RESPONSE_BYTES) {
                  await reader.cancel().catch(() => {});
                  throw new Error("Gateway stream exceeded 8 MiB limit.");
                }
                buf += decoder.decode(value, { stream: true });
                const lines = buf.split("\n");
                buf = lines.pop() ?? "";
                for (const line of lines) handleLine(line);
              }
            }
            buf += decoder.decode();
            if (buf.trim()) handleLine(buf);
          } catch (err) {
            if (signal.aborted) {
              await reader.cancel().catch(() => {});
              return { ok: false as const, error: "Aborted by caller." };
            }
            throw err;
          } finally {
            reader.releaseLock();
            if (streamedToStdout && !lastChunkEndedWithNewline && writeStreamChunk) {
              writeStreamChunk("\n");
            }
          }
          if (streamError) {
            return { ok: false as const, error: `Gateway stream error: ${streamError}` };
          }
        } else {
          const rawText = await readBoundedResponseText(res, MAX_GATEWAY_RESPONSE_BYTES);
          const json = parsePlainJsonObject(rawText);
          if (!json) {
            return {
              ok: false as const,
              error: "Gateway returned an invalid completion JSON payload.",
            };
          }
          const headraceMeta = isPlainObject(json.headrace) ? json.headrace : undefined;
          if (
            !provider &&
            typeof headraceMeta?.provider === "string" &&
            headraceMeta.provider.trim()
          ) {
            provider = headraceMeta.provider.trim();
          }
          if (
            !headerProfile &&
            typeof headraceMeta?.profileId === "string" &&
            headraceMeta.profileId.trim()
          ) {
            responseProfile = headraceMeta.profileId.trim();
          }
          if (
            !accountId &&
            typeof headraceMeta?.accountId === "string" &&
            headraceMeta.accountId.trim()
          ) {
            accountId = headraceMeta.accountId.trim();
          }
          if (
            !modelId &&
            typeof headraceMeta?.modelId === "string" &&
            headraceMeta.modelId.trim()
          ) {
            modelId = headraceMeta.modelId.trim();
          }
          const choices = Array.isArray(json.choices) ? json.choices : [];
          const firstChoice = isPlainObject(choices[0]) ? choices[0] : undefined;
          const firstMessage = isPlainObject(firstChoice?.message)
            ? firstChoice.message
            : undefined;
          content =
            typeof firstMessage?.content === "string"
              ? redactSecretTokensOnly(firstMessage.content, secretTokens)
              : "";
          usage = extractAskUsageFromEnvelope(json);
        }

        return {
          ok: true as const,
          accountId,
          modelId,
          provider,
          responseProfile,
          responsePreset,
          responseTaskClass,
          score,
          spilloverUrgency,
          usage,
          content,
          streamedToStdout,
        };
      }, io.signal);

      if (!gwResult.ok) {
        io.stderr(scrub(gwResult.error));
        return 1;
      }

      const safeAccountId = scrubOptionalString(gwResult.accountId, scrub);
      const safeModelId = scrubOptionalString(gwResult.modelId, scrub);
      const safeProvider = scrubOptionalString(gwResult.provider, scrub);
      const safeProfile = scrubOptionalString(gwResult.responseProfile, scrub);
      const safePreset = scrubOptionalString(gwResult.responsePreset, scrub);
      const safeTaskClass = scrubOptionalString(gwResult.responseTaskClass, scrub);
      const safeScore = scrubOptionalString(gwResult.score, scrub);
      const safeSpillover = scrubOptionalString(gwResult.spilloverUrgency, scrub);

      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              viaGateway: target.url,
              streamed: stream,
              accountId: safeAccountId,
              modelId: safeModelId,
              ...(safeProvider ? { provider: safeProvider } : {}),
              ...(safeProfile ? { profile: safeProfile } : {}),
              preset: safePreset,
              taskClass: safeTaskClass,
              score: safeScore,
              spilloverUrgency: safeSpillover,
              ...(gwResult.usage ? { usage: gwResult.usage } : {}),
              hiveContextRecordIds: hiveContextRecordIds.map((id) => scrub(id)),
              content: scrub(gwResult.content),
            },
            null,
            2,
          ),
        );
      } else {
        if (!gwResult.streamedToStdout) {
          io.stdout(scrub(gwResult.content));
        }
        io.stdout(
          formatAskProvenanceFooter(
            {
              provider: safeProvider,
              modelId: safeModelId,
              accountId: safeAccountId,
              tokens: gwResult.usage,
              profile: safeProfile,
              preset: safePreset,
              taskClass: safeTaskClass,
              score: safeScore,
              spilloverUrgency: safeSpillover,
              viaGateway: true,
            },
            userHomeDir,
          ),
        );
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // =========================================================================
  // OFFLINE MODE — PROFILE RESOLUTION + HIVE CONTEXT COMPILATION
  // =========================================================================
  let resolvedProfile: RoutingProfile | null = null;
  if (profileId) {
    try {
      resolvedProfile = resolveProfile ? resolveProfile(profileId) : null;
    } catch (err) {
      io.stderr(offlineScrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
    if (!resolvedProfile) {
      io.stderr(`Unknown routing profile '${offlineScrub(profileId)}'.`);
      return 1;
    }
  }

  let offlineEffective: ReturnType<typeof computeEffectiveRouting>;
  try {
    offlineEffective = computeEffectiveRouting(resolvedProfile);
  } catch (err) {
    io.stderr(offlineScrub(err instanceof Error ? err.message : String(err)));
    return 1;
  }

  const effectiveTaskClass = offlineEffective.taskClass;
  const effectivePreset = offlineEffective.preset;
  const effectiveWeight = offlineEffective.weight;
  const effectiveTrustTier = offlineEffective.trustTier;
  const requireZeroDataRetention = offlineEffective.requireZeroDataRetention;

  const { compiledPrompt, hiveContextRecordIds } = compileAskPromptWithHive(offlineEffective);

  let messages: ReturnType<typeof buildAskMessages>;
  try {
    messages = buildAskMessages(compiledPrompt, systemPrompt);
  } catch (err) {
    io.stderr(offlineScrub(err instanceof Error ? err.message : "Invalid prompt."));
    return 1;
  }

  // =========================================================================
  // OFFLINE MODE — CONSENSUS (`--consensus`)
  // =========================================================================
  if (consensus) {
    let consensusBody: ReturnType<typeof buildConsensusSwarmRequest>;
    try {
      consensusBody = buildConsensusSwarmRequest({
        prompt: compiledPrompt,
        systemPrompt,
        parallel: consensusParallel,
        crossFamily,
        dryRun,
        preset: explicitPreset ? presetRes.value : parsedModel.preset,
        trustTier: explicitTrust ? trustRes.value : undefined,
        requireZeroDataRetention: explicitZdr ? flags["zero-retention"] === true : undefined,
        profile: resolvedProfile,
        workspaceId,
      });
    } catch (err) {
      io.stderr(
        scrubAskText(
          err instanceof AskValidationError || err instanceof Error ? err.message : String(err),
          userHomeDir,
        ),
      );
      return 1;
    }

    const startNow = nowFn();
    const { pool, authBroker, trajectoryTracker, customModels } = helpers.loadHydratedPoolContext(
      store,
      startNow,
    );
    const excludedProviders = new Set(resolvedProfile?.excludedProviders ?? []);
    const excludedFamilies = new Set(resolvedProfile?.excludedFamilies ?? []);
    const effectiveAccounts = pool
      .filter((a) => !excludedProviders.has(a.provider))
      .map((a) => {
        if (excludedFamilies.size === 0) return a;
        const allowedModels = a.models.filter(
          (m) => !excludedFamilies.has(lookupModelSpec(m, customModels.models).family),
        );
        return { ...a, models: allowedModels };
      })
      .filter((a) => a.models.length > 0);
    if (
      effectiveAccounts.length === 0 &&
      (excludedProviders.size > 0 || excludedFamilies.size > 0)
    ) {
      io.stderr("No eligible accounts remain after applying profile constraints.");
      return 1;
    }

    const cwd = typeof flags.cwd === "string" ? flags.cwd : undefined;
    const specInput: SwarmSpecInput = {
      goal: consensusBody.goal,
      topology: "fanout",
      preset: consensusBody.preset,
      trustTier: consensusBody.trustTier,
      requireZeroDataRetention: consensusBody.requireZeroDataRetention,
      maxConcurrency: consensusBody.maxParallel,
      ...(workspaceId ? { workspaceId } : {}),
      ...(cwd ? { workspacePath: cwd } : {}),
    };

    const adapters =
      deps?.adapters ?? new AdapterRegistry(undefined, { headraceHome: homeOverride });
    const execSwarmFn = deps?.executeSwarm ?? executeSwarm;

    try {
      const result = await helpers.withSigintAbort(
        (signal) =>
          execSwarmFn(specInput, {
            accounts: effectiveAccounts,
            adapters,
            store,
            authBroker,
            trajectoryTracker,
            cwd,
            workspaceId,
            dryRun,
            fanoutCount: consensusBody.fanoutCount,
            maxParallel: consensusBody.maxParallel,
            crossFamily: consensusBody.crossFamily,
            runSynthesizer: true,
            nowMs: deps?.nowMs,
            signal,
          }),
        io.signal,
      );

      if (!dryRun) {
        try {
          await authBroker.saveToStore(store, pool, trajectoryTracker, nowFn());
        } catch {
          // Best-effort auth-state persistence after consensus run.
        }
      }

      if (dryRun) {
        const rawPlan = isPlainObject(result.dryRunPlan)
          ? (result.dryRunPlan as unknown as Record<string, unknown>)
          : ({} as Record<string, unknown>);
        if (asJson) {
          const safePlan = projectScrubbedConsensusDryRunPlan(rawPlan, offlineScrub);
          const safeRecord = projectScrubbedSwarmRecord(result.record, offlineScrub);
          io.stdout(
            JSON.stringify(
              {
                consensus: true,
                dryRun: true,
                ...(profileId ? { profile: offlineScrub(profileId) } : {}),
                swarmId: safeRecord.swarmId,
                status: safeRecord.status,
                hiveContextRecordIds: hiveContextRecordIds.map((id) => offlineScrub(id)),
                plan: safePlan,
                dryRunPlan: safePlan,
                record: safeRecord,
              },
              null,
              2,
            ),
          );
        } else {
          const plan = (result.dryRunPlan ?? result) as unknown as Record<string, unknown>;
          io.stdout(formatConsensusDryRunText(plan, profileId, userHomeDir, offlineScrub));
        }
        return 0;
      }

      const safeRecord = projectScrubbedSwarmRecord(result.record, offlineScrub);
      const summary = extractConsensusSummary(safeRecord, userHomeDir);
      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              consensus: true,
              dryRun: false,
              ...(profileId ? { profile: offlineScrub(profileId) } : {}),
              swarmId: summary.swarmId,
              status: summary.status,
              hiveContextRecordIds: hiveContextRecordIds.map((id) => offlineScrub(id)),
              summary,
              record: safeRecord,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(formatConsensusOutput(summary, userHomeDir));
      }
      return result.record.status === "completed" ? 0 : 1;
    } catch (err) {
      io.stderr(scrubAskText(err instanceof Error ? err.message : String(err), userHomeDir));
      return 1;
    }
  }

  // =========================================================================
  // OFFLINE MODE — SINGLE MODEL (`--dry-run` or direct local pool dispatch)
  // =========================================================================
  const startNow = nowFn();
  const { pool, authBroker, trajectoryTracker, customModels } = helpers.loadHydratedPoolContext(
    store,
    startNow,
  );

  const pinnedAccountExcludeIds = preferredAccountId
    ? pool.filter((a) => a.id !== preferredAccountId).map((a) => a.id)
    : [];

  const buildLocalRoutingRequest = (excludeAccountIds: string[]): RoutingRequest => ({
    promptSummary: prompt.slice(0, 120),
    taskClass: effectiveTaskClass,
    preset: effectivePreset,
    weight: effectiveWeight,
    trustTier: effectiveTrustTier,
    requireZeroDataRetention,
    preferredModel: parsedModel.concreteModel,
    ...(preferredAccountId ? { preferredAccountId } : {}),
    ...(resolvedProfile?.excludedProviders?.length
      ? { excludedProviders: resolvedProfile.excludedProviders }
      : {}),
    ...(resolvedProfile?.excludedFamilies?.length
      ? { excludeFamilies: resolvedProfile.excludedFamilies }
      : {}),
    ...(resolvedProfile?.preferredProviders?.length
      ? { preferredProviders: resolvedProfile.preferredProviders }
      : {}),
    ...(resolvedProfile?.trafficClass ? { trafficClass: resolvedProfile.trafficClass } : {}),
    excludeAccountIds: [...new Set([...pinnedAccountExcludeIds, ...excludeAccountIds])],
  });

  if (dryRun) {
    authBroker.reconcileClock(pool, startNow);
    const decision = routeTask(pool, buildLocalRoutingRequest([]), {
      nowMs: startNow,
      observations: store.loadObservations(),
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      trajectories: trajectoryTracker.forecastPool(pool, startNow),
      providerHealthMultipliers: authBroker.getProviderHealthMultipliers(startNow),
    });

    if (asJson) {
      const safeDecision = projectScrubbedRoutingDecision(
        decision as unknown as Record<string, unknown>,
        offlineScrub,
      );
      io.stdout(
        JSON.stringify(
          {
            dryRun: true,
            ...(profileId ? { profile: offlineScrub(profileId) } : {}),
            preset: effectivePreset,
            taskClass: effectiveTaskClass,
            weight: effectiveWeight,
            trustTier: effectiveTrustTier,
            requireZeroDataRetention,
            ...(preferredAccountId ? { accountId: offlineScrub(preferredAccountId) } : {}),
            hiveContextRecordIds: hiveContextRecordIds.map((id) => offlineScrub(id)),
            selected: safeDecision.selected,
            explanation: safeDecision.explanation,
            rankedCandidates: safeDecision.rankedCandidates,
            disqualified: safeDecision.disqualified,
            decision: safeDecision,
          },
          null,
          2,
        ),
      );
    } else {
      io.stdout(
        formatDryRunDecision(decision, {
          profile: profileId,
          homeDir: userHomeDir,
          scrubFn: offlineScrub,
        }),
      );
    }
    return decision.selected ? 0 : 1;
  }

  const adapters = deps?.adapters ?? new AdapterRegistry(undefined, { headraceHome: homeOverride });
  const pacer = new RequestPacer();
  const quotaReservations = new QuotaReservationBook();
  const attemptedAccounts: string[] = [];
  const maxAttempts = Math.max(1, Math.min(pool.length + 2, 10));
  let lastError = "No eligible account available in pool.";

  try {
    const outcome = await helpers.withSigintAbort(async (signal) => {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const tickNow = Date.now();
        authBroker.reconcileClock(pool, tickNow);
        const decision = routeTask(pool, buildLocalRoutingRequest(attemptedAccounts), {
          nowMs: tickNow,
          observations: store.loadObservations(),
          customModelCatalog: customModels.models,
          customBenchmarkPriors: customModels.benchmarkPriors,
          trajectories: trajectoryTracker.forecastPool(pool, tickNow),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(tickNow),
          quotaReservations,
        });
        if (!decision.selected) {
          lastError = decision.explanation;
          return null;
        }
        const selected = decision.selected;
        const account = pool.find((a) => a.id === selected.accountId);
        if (!account) return null;

        account.activeTasks += 1;
        const reservation =
          account.quota.windows.length > 0
            ? quotaReservations.reserveForTaskWeight(account.id, effectiveWeight, 300_000, tickNow)
            : null;
        let result: Awaited<ReturnType<AdapterRegistry["complete"]>> | null = null;
        let emittedStdoutDelta = false;
        let lastStdoutEndedWithNewline = false;
        const writeStreamChunk = io.stdoutRaw;
        try {
          await pacer.waitForSlot(account, signal);
          if (isAccountUnavailable(account, pool, Date.now())) {
            attemptedAccounts.push(account.id);
            continue;
          }
          const completionReq = {
            model: selected.modelId,
            messages,
            ...(maxTokens !== undefined ? { maxTokens } : {}),
          };
          if (stream) {
            result = await adapters.completeStream(
              account,
              completionReq,
              {
                onDelta: (chunk) => {
                  if (!asJson && writeStreamChunk && chunk) {
                    const safeChunk = sanitizeStreamDelta(chunk, []);
                    if (safeChunk) {
                      emittedStdoutDelta = true;
                      lastStdoutEndedWithNewline = safeChunk.endsWith("\n");
                      writeStreamChunk(safeChunk);
                    }
                  }
                },
              },
              signal,
            );
          } else {
            result = await adapters.complete(account, completionReq, signal);
          }
        } catch (err) {
          if (signal.aborted) {
            lastError = "Aborted by caller.";
            return null;
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          const isUnsupportedAdapter = errMsg.includes("No provider adapter available");
          result = {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: selected.modelId,
              ...(isUnsupportedAdapter ? { localCode: "account_misconfigured" as const } : {}),
              message: errMsg,
            },
          };
        } finally {
          if (reservation) quotaReservations.release(reservation.id);
          account.activeTasks = Math.max(0, account.activeTasks - 1);
          if (emittedStdoutDelta && !lastStdoutEndedWithNewline && writeStreamChunk) {
            writeStreamChunk("\n");
          }
        }

        const completedNow = Date.now();
        if (result?.ok) {
          authBroker.recordSuccess(account, completedNow);
          if (result.response.updatedQuota) {
            account.quota = mergeQuotaSnapshot(account.quota, result.response.updatedQuota);
            trajectoryTracker.recordSnapshot(
              account.id,
              result.response.updatedQuota,
              completedNow,
            );
          }
          const ledgerEntry = buildSpilloverLedgerEntry({
            account,
            modelId: selected.modelId,
            taskClass: effectiveTaskClass,
            promptTokens: result.response.usage.promptTokens,
            completionTokens: result.response.usage.completionTokens,
            nowMs: completedNow,
          });
          try {
            store.appendLedgerEntry(ledgerEntry);
            store.appendAudit({
              timestamp: new Date(completedNow).toISOString(),
              kind: "route",
              summary: `CLI ask routed to ${account.id}/${selected.modelId} (attempt ${attempt})`,
              payload: {
                accountId: account.id,
                modelId: selected.modelId,
                taskClass: effectiveTaskClass,
                preset: effectivePreset,
                ...(profileId ? { profile: profileId } : {}),
                score: selected.breakdown.totalScore,
              },
            });
          } catch {
            // Telemetry failure should not mask a successful response.
          }
          return {
            account,
            selected,
            decision,
            response: result.response,
            attempts: attempt,
            ledgerEntry,
            streamedToStdout: emittedStdoutDelta,
          };
        }

        if (result && !result.ok) {
          if (result.error.aborted || signal.aborted) {
            lastError = "Aborted by caller.";
            return null;
          }
          const failover = authBroker.recordError(
            account,
            { ...result.error, modelId: result.error.modelId ?? selected.modelId },
            completedNow,
          );
          lastError = failover.summary;
          if (emittedStdoutDelta) {
            // Never silently concatenate a failover response after partial stdout chunks were printed.
            return null;
          }
          if (failover.action === "compact_or_fail_fast") {
            return null;
          }
          if (failover.action !== "reroute_capable_model") {
            attemptedAccounts.push(account.id);
          }
        }
      }
      return null;
    }, io.signal);

    if (!outcome) {
      io.stderr(`Headrace ask failed: ${scrubAskText(lastError, userHomeDir)}`);
      return 1;
    }

    if (asJson) {
      io.stdout(
        JSON.stringify(
          {
            accountId: offlineScrub(outcome.account.id),
            accountLabel: offlineScrub(outcome.account.label),
            provider: outcome.account.provider,
            modelId: offlineScrub(outcome.selected.modelId),
            ...(profileId ? { profile: offlineScrub(profileId) } : {}),
            preset: effectivePreset,
            taskClass: effectiveTaskClass,
            attempts: outcome.attempts,
            streamed: stream,
            score: outcome.selected.breakdown,
            usage: outcome.response.usage,
            rescuedSpillover: outcome.ledgerEntry.rescuedSpillover,
            estimatedAvoidedPaygUsd: outcome.ledgerEntry.estimatedAvoidedPaygUsd,
            hiveContextRecordIds: hiveContextRecordIds.map((id) => offlineScrub(id)),
            content: offlineScrub(outcome.response.content),
          },
          null,
          2,
        ),
      );
    } else {
      if (!outcome.streamedToStdout) {
        io.stdout(offlineScrub(outcome.response.content));
      }
      io.stdout(
        formatAskProvenanceFooter(
          {
            provider: outcome.account.provider,
            modelId: outcome.selected.modelId,
            accountId: outcome.account.id,
            tokens: outcome.response.usage,
            profile: profileId,
            preset: effectivePreset,
            taskClass: effectiveTaskClass,
            score: outcome.selected.breakdown.totalScore,
            spilloverUrgency: outcome.selected.breakdown.spilloverUrgency,
            attempts: outcome.attempts,
          },
          userHomeDir,
        ),
      );
    }
    return 0;
  } catch (err) {
    io.stderr(scrubAskText(err instanceof Error ? err.message : String(err), userHomeDir));
    return 1;
  } finally {
    try {
      await authBroker.saveToStore(store, pool, trajectoryTracker, Date.now());
    } catch {
      // Never mask ask exit code on best-effort auth-state persistence failure.
    }
  }
}
