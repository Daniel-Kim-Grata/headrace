import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  AuthBroker,
  BENCHMARK_ASSERTION_TYPES,
  BENCHMARK_MAX_TOKENS_MAX,
  BENCHMARK_MAX_TOKENS_MIN,
  BENCHMARK_SUITE_IDS,
  type BenchmarkAssertionType,
  type BenchmarkPlan,
  type BenchmarkPlanRequest,
  type BenchmarkRunReport,
  type BenchmarkSafeCaseSummary,
  type BenchmarkSuiteSpec,
  type BenchmarkSuiteSummary,
  BenchmarkValidationError,
  type BuiltinBenchmarkSuiteId,
  CANONICAL_TASK_CLASSES,
  BENCHMARK_TIMEOUT_SEC_MAX as CORE_BENCHMARK_TIMEOUT_SEC_MAX,
  BENCHMARK_TIMEOUT_SEC_MIN as CORE_BENCHMARK_TIMEOUT_SEC_MIN,
  DEFAULT_BENCHMARK_MAX_TOKENS,
  type GuardrailCurrentSpend,
  type GuardrailsConfig,
  type HeadraceStore,
  MAX_BENCHMARK_ASSERTIONS_PER_CASE,
  MAX_BENCHMARK_CASES,
  MAX_BENCHMARK_TARGETS,
  QuotaTrajectoryTracker,
  type TaskClass,
  type TrustTier,
  assertNotSymlink,
  computeCurrentSpendFromStore,
  formatBenchmarkListText,
  formatBenchmarkPlanText,
  formatBenchmarkRunText,
  getBuiltinBenchmarkSuite,
  listBuiltinBenchmarkSuites,
  loadGuardrailsConfig,
  parseBenchmarkTarget,
  planBenchmarkRun,
  projectSafeBenchmarkPlan,
  projectSafeBenchmarkRunReport,
  redactPotentialSecrets,
  resolveHeadraceHome,
  scrubBenchmarkText,
  validateCustomBenchmarkSuite,
} from "@headrace/core";
import { isLoopbackUrl, resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliRuntimeDeps } from "./v09Commands.js";

export const MAX_BENCHMARK_FILE_BYTES = 256 * 1024;
export const BENCHMARK_TIMEOUT_SEC_MIN = CORE_BENCHMARK_TIMEOUT_SEC_MIN;
export const BENCHMARK_TIMEOUT_SEC_MAX = CORE_BENCHMARK_TIMEOUT_SEC_MAX;

const MAX_GATEWAY_BENCHMARK_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_JSON_INSPECT_NODES = 10_000;
const GATEWAY_LIST_TIMEOUT_MS = 10_000;
const GATEWAY_PLAN_TIMEOUT_MS = 15_000;
const GATEWAY_RUN_DEFAULT_TIMEOUT_SEC = 30;
const GATEWAY_RUN_MIN_CLIENT_TIMEOUT_MS = 180_000;
const GATEWAY_RUN_TIMEOUT_BUFFER_MS = 30_000;
const GATEWAY_RUN_MAX_TIMEOUT_MS = 15 * 60_000;
const MAX_ERROR_BODY_DISPLAY_CHARS = 240;

const STRICT_INT_REGEX = /^\d+$/;
const SAFE_FLAG_NAME_REGEX = /^[a-zA-Z0-9_-]{1,40}$/;
const SAFE_SLUG_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_WORKSPACE_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_SUBCOMMANDS = new Set(["list", "plan", "run"]);
const VALID_TRUST_TIERS: ReadonlySet<TrustTier> = new Set(["public", "private", "regulated"]);
const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set(CANONICAL_TASK_CLASSES);
const VALID_ASSERTION_TYPES: ReadonlySet<BenchmarkAssertionType> = new Set(
  BENCHMARK_ASSERTION_TYPES,
);
const VALID_BUILTIN_SUITE_IDS: ReadonlySet<BuiltinBenchmarkSuiteId> = new Set(BENCHMARK_SUITE_IDS);

const BOOLEAN_ONLY_FLAGS = new Set(["dry-run", "record-calibration", "zdr", "json", "help"]);

const VALUE_ONLY_FLAGS = new Set([
  "suite",
  "file",
  "targets",
  "trust",
  "max-tokens",
  "timeout-sec",
  "gateway",
  "auth-token-file",
  "admin-token-file",
  "plist-dir",
  "home",
]);

const ALLOWED_BENCH_FLAGS = new Set([...BOOLEAN_ONLY_FLAGS, ...VALUE_ONLY_FLAGS]);

const PLAN_OR_RUN_ONLY_FLAGS = ["suite", "file", "targets", "trust", "max-tokens", "zdr"] as const;

const RUN_ONLY_FLAGS = ["dry-run", "record-calibration", "timeout-sec"] as const;

const UNREACHABLE_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const BENCHMARK_USAGE = [
  "Usage:",
  "  headrace bench [list] [--json] [--gateway <url>] [--auth-token-file <path>]",
  "                        [--admin-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
  "  headrace bench plan [--suite <id> | --file <path>] [--targets <csv>] [--trust public|private|regulated]",
  "                      [--zdr] [--max-tokens <16..32768>] [--json] [--gateway <url>]",
  "                      [--auth-token-file <path>] [--admin-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
  "  headrace bench run [--suite <id> | --file <path>] [--targets <csv>] [--dry-run]",
  "                     [--record-calibration] [--trust public|private|regulated] [--zdr]",
  "                     [--max-tokens <16..32768>] [--timeout-sec <1..120>] [--json] [--gateway <url>]",
  "                     [--auth-token-file <path>] [--admin-token-file <path>] [--plist-dir <dir>] [--home <dir>]",
].join("\n");

export interface BenchmarkCommandIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  signal?: AbortSignal;
}

export interface BenchmarkCommandHelpers extends Partial<CliCommandHelpers> {
  resolveHomeDir?: (homeOverride?: string) => string;
  [key: string]: unknown;
}

export interface RunBenchmarkCommandParams {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs?: number;
  io: BenchmarkCommandIo;
  helpers?: BenchmarkCommandHelpers;
  deps?: CliRuntimeDeps;
}

type GatewayAttemptResult = { kind: "done"; code: number } | { kind: "fallback" };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Checks for any C0 (`0x00..0x1f`), DEL (`0x7f`), or 8-bit C1 (`0x80..0x9f`) control character.
 * Strictly linear O(N).
 */
function hasAnyControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks for disallowed C0/DEL/C1 control characters in JSON suite files and strings while
 * permitting standard JSON whitespace (`\t` 0x09, `\n` 0x0a, `\r` 0x0d). Strictly linear O(N).
 */
function hasDisallowedJsonControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function resolveUserHomeDir(
  deps?: CliRuntimeDeps,
  helpers?: BenchmarkCommandHelpers,
  homeOverride?: string,
): string {
  const fromEnv = deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME;
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return fromEnv;
  }
  if (helpers && typeof helpers.resolveHomeDir === "function") {
    try {
      const resolved = helpers.resolveHomeDir(homeOverride);
      if (typeof resolved === "string" && resolved.trim()) return resolved;
    } catch {
      // Fall back to os.homedir().
    }
  }
  return os.homedir();
}

function makeScrubber(
  tokens: Array<string | undefined>,
  homeDirs: Array<string | undefined>,
): (text: string) => string {
  const activeTokens = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  const activeHomes = [
    ...new Set(homeDirs.filter((h): h is string => typeof h === "string" && h.trim().length > 0)),
  ];
  return (text: string): string => {
    let out = text;
    for (const tok of activeTokens) {
      out = out.split(tok).join("[REDACTED]");
    }
    out = redactPotentialSecrets(out);
    if (activeHomes.length === 0) {
      return scrubBenchmarkText(out);
    }
    for (const dir of activeHomes) {
      out = scrubBenchmarkText(out, dir);
    }
    return out;
  };
}

function formatSafeFlagName(rawFlag: string, scrub: (text: string) => string): string {
  const cleaned = scrub(rawFlag);
  if (!cleaned || !SAFE_FLAG_NAME_REGEX.test(cleaned) || cleaned !== rawFlag) {
    return "supplied";
  }
  return cleaned;
}

function redactExactTokensDeep<T>(value: T, tokens: readonly string[], depth = 0): T {
  if (tokens.length === 0 || depth > 32) return value;
  if (typeof value === "string") {
    let out: string = value;
    for (const tok of tokens) {
      if (tok && out.includes(tok)) {
        out = out.split(tok).join("[REDACTED]");
      }
    }
    return out as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactExactTokensDeep(item, tokens, depth + 1)) as T;
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
      copy[key] = redactExactTokensDeep(value[key], tokens, depth + 1);
    }
    return copy as T;
  }
  return value;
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
 * Splits a comma-separated `--targets` value strictly on `,` so Ollama `:` tags
 * (`ollama:qwen2.5-coder:32b`, `qwen2.5-coder:32b`) and OpenRouter `/` model IDs
 * (`openrouter:anthropic/claude-3.5-sonnet`, `openrouter:deepseek/deepseek-r1:free`)
 * remain completely intact, validating every target with `parseBenchmarkTarget`.
 */
export function parseBenchmarkTargetsCsv(rawCsv: string, homeDir?: string): string[] {
  if (typeof rawCsv !== "string" || !rawCsv.trim()) {
    throw new BenchmarkValidationError("Flag '--targets' requires at least one target.");
  }
  if (hasAnyControlChar(rawCsv)) {
    throw new BenchmarkValidationError("Flag '--targets' must not contain control characters.");
  }

  const segments = rawCsv.split(",");
  const parsedTargets: string[] = [];
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) {
      throw new BenchmarkValidationError(
        "Flag '--targets' contains an empty target entry; provide comma-separated non-empty targets.",
      );
    }
    parsedTargets.push(trimmed);
  }

  if (parsedTargets.length > MAX_BENCHMARK_TARGETS) {
    throw new BenchmarkValidationError(
      `Flag '--targets' specified ${parsedTargets.length} targets, exceeding the maximum of ${MAX_BENCHMARK_TARGETS}.`,
    );
  }

  for (const target of parsedTargets) {
    parseBenchmarkTarget(target, { homeDir });
  }

  return parsedTargets;
}

function isMacOsSystemRootSymlink(dirPath: string): boolean {
  if (process.platform !== "darwin") return false;
  if (dirPath !== "/var" && dirPath !== "/tmp" && dirPath !== "/etc") return false;
  try {
    return fs.readlinkSync(dirPath) === `private${dirPath}`;
  } catch {
    return false;
  }
}

/**
 * Walks every ancestor directory component from root down to `parentDir` with `lstatSync`,
 * refusing any symlink (except macOS OS-managed `/var`, `/tmp`, `/etc` -> `private/...`),
 * FIFO, or non-directory. Error messages never echo raw host paths.
 */
function assertSafeReadParentAndAncestors(parentDir: string): void {
  const parsed = path.parse(parentDir);
  const root = parsed.root;
  const rel = path.relative(root, parentDir);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];

  let cursor = root;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) continue;
    cursor = path.join(cursor, seg);
    const isFinalParent = i === segments.length - 1;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("Custom benchmark suite file not found.");
      }
      throw new Error("Failed to inspect custom benchmark suite parent directory.");
    }

    if (st.isSymbolicLink()) {
      if (isMacOsSystemRootSymlink(cursor)) {
        let targetStat: fs.Stats;
        try {
          targetStat = fs.statSync(cursor);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            throw new Error("Custom benchmark suite file not found.");
          }
          throw new Error("Failed to inspect custom benchmark suite parent directory.");
        }
        if (!targetStat.isDirectory()) {
          throw new Error(
            isFinalParent
              ? "Custom benchmark suite parent path is not a regular directory."
              : "Custom benchmark suite ancestor path is not a regular directory.",
          );
        }
        continue;
      }
      throw new Error(
        isFinalParent
          ? "Refusing to read benchmark suite file from symlinked parent directory."
          : "Refusing to read benchmark suite file under symlinked ancestor directory.",
      );
    }

    if (st.isFIFO() || !st.isDirectory()) {
      throw new Error(
        isFinalParent
          ? "Custom benchmark suite parent path is not a regular directory."
          : "Custom benchmark suite ancestor path is not a regular directory.",
      );
    }
  }

  // Final direct check on parentDir itself (covers direct macOS `/tmp`, `/var`, `/etc`).
  let finalStat: fs.Stats;
  try {
    finalStat = fs.lstatSync(parentDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Custom benchmark suite file not found.");
    }
    throw new Error("Failed to inspect custom benchmark suite parent directory.");
  }
  if (finalStat.isSymbolicLink()) {
    if (isMacOsSystemRootSymlink(parentDir)) {
      let resolvedParentStat: fs.Stats;
      try {
        resolvedParentStat = fs.statSync(parentDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error("Custom benchmark suite file not found.");
        }
        throw new Error("Failed to inspect custom benchmark suite parent directory.");
      }
      if (!resolvedParentStat.isDirectory()) {
        throw new Error("Custom benchmark suite parent path is not a regular directory.");
      }
      return;
    }
    throw new Error("Refusing to read benchmark suite file from symlinked parent directory.");
  }
  if (finalStat.isFIFO() || !finalStat.isDirectory()) {
    throw new Error("Custom benchmark suite parent path is not a regular directory.");
  }
}

/**
 * Iterative O(N) safety check over a parsed custom suite JSON tree rejecting own prototype keys
 * (`__proto__`, `constructor`, `prototype`), C0/DEL/C1 control characters in keys/strings,
 * and excessive node counts before handing to `validateCustomBenchmarkSuite`.
 */
function inspectParsedCustomSuiteTree(root: unknown): void {
  if (!isPlainObject(root)) {
    throw new BenchmarkValidationError("Custom benchmark suite must be a plain JSON object.");
  }

  const stack: unknown[] = [root];
  let visited = 0;

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    visited += 1;
    if (visited > MAX_JSON_INSPECT_NODES) {
      throw new BenchmarkValidationError(
        "Custom benchmark suite JSON exceeds maximum structure complexity limit.",
      );
    }

    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i += 1) {
        const item = current[i];
        if (typeof item === "string") {
          if (hasDisallowedJsonControlChar(item)) {
            throw new BenchmarkValidationError(
              "Custom benchmark suite JSON must not contain C0/C1 control characters.",
            );
          }
        } else if (item && typeof item === "object") {
          stack.push(item);
        }
      }
      continue;
    }

    for (const key of Object.getOwnPropertyNames(current)) {
      const lower = key.trim().toLowerCase();
      if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
        throw new BenchmarkValidationError(
          "Forbidden prototype key in custom benchmark suite JSON.",
          "BENCHMARK_FORBIDDEN_KEY",
        );
      }
      if (hasAnyControlChar(key)) {
        throw new BenchmarkValidationError(
          "Custom benchmark suite JSON keys must not contain control characters.",
        );
      }
      const val = (current as Record<string, unknown>)[key];
      if (typeof val === "string") {
        if (hasDisallowedJsonControlChar(val)) {
          throw new BenchmarkValidationError(
            "Custom benchmark suite JSON must not contain C0/C1 control characters.",
          );
        }
      } else if (val && typeof val === "object") {
        stack.push(val);
      }
    }
  }
}

/**
 * Strictly symlink-refused custom benchmark suite file reader:
 * 1. Rejects empty paths, trailing slashes, and C0/C1 control characters in path.
 * 2. Walks all ancestor directories with `lstatSync` (allowing macOS `/var`, `/tmp`, `/etc`).
 * 3. Rejects symlinks, directories, FIFOs, devices/sockets, and files > 256 KiB via `lstatSync`.
 * 4. Opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verifies `fstatSync` regular file & inode
 *    match, and reads bounded chunks up to 256 KiB.
 * 5. Rejects raw & JSON-escaped C0/C1 control chars, invalid JSON, prototype keys, and validates
 *    via `validateCustomBenchmarkSuite`.
 */
export function readCustomBenchmarkSuiteFile(
  rawFilePath: string,
  homeDir?: string,
): BenchmarkSuiteSpec {
  if (typeof rawFilePath !== "string" || !rawFilePath.trim()) {
    throw new Error("Flag '--file' requires a non-empty file path.");
  }
  if (hasAnyControlChar(rawFilePath)) {
    throw new Error("Flag '--file' path must not contain control characters.");
  }
  const trimmed = rawFilePath.trim();
  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) {
    throw new Error("Refusing to read directory as benchmark suite file.");
  }

  const resolved = path.resolve(trimmed);
  assertSafeReadParentAndAncestors(path.dirname(resolved));

  let targetStat: fs.Stats;
  try {
    targetStat = fs.lstatSync(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error("Custom benchmark suite file not found.");
    }
    throw new Error("Failed to inspect custom benchmark suite file.");
  }

  if (targetStat.isSymbolicLink()) {
    throw new Error("Refusing to read symlinked benchmark suite file.");
  }
  if (targetStat.isDirectory()) {
    throw new Error("Refusing to read directory as benchmark suite file.");
  }
  if (targetStat.isFIFO() || !targetStat.isFile()) {
    throw new Error("Benchmark suite path must be a regular file (refusing FIFO/device/socket).");
  }
  if (targetStat.size > MAX_BENCHMARK_FILE_BYTES) {
    throw new Error(`Benchmark suite file exceeds ${MAX_BENCHMARK_FILE_BYTES}-byte limit.`);
  }

  let fd: number;
  try {
    const openFlags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(resolved, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new Error("Refusing to read symlinked benchmark suite file.");
    }
    if (code === "EISDIR") {
      throw new Error("Refusing to read directory as benchmark suite file.");
    }
    if (code === "ENOENT") {
      throw new Error("Custom benchmark suite file not found.");
    }
    throw new Error("Failed to open custom benchmark suite file.");
  }

  let rawText: string;
  try {
    const fstat = fs.fstatSync(fd);
    if (fstat.isDirectory()) {
      throw new Error("Refusing to read directory as benchmark suite file.");
    }
    if (fstat.isFIFO() || !fstat.isFile()) {
      throw new Error("Benchmark suite path must be a regular file (refusing FIFO/device/socket).");
    }
    if (fstat.ino !== targetStat.ino || fstat.dev !== targetStat.dev) {
      throw new Error("Benchmark suite file changed concurrently while opening.");
    }
    if (fstat.size > MAX_BENCHMARK_FILE_BYTES) {
      throw new Error(`Benchmark suite file exceeds ${MAX_BENCHMARK_FILE_BYTES}-byte limit.`);
    }

    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(8192);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_BENCHMARK_FILE_BYTES) {
        throw new Error(`Benchmark suite file exceeds ${MAX_BENCHMARK_FILE_BYTES}-byte limit.`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    rawText = Buffer.concat(chunks, total).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }

  if (!rawText.trim()) {
    throw new BenchmarkValidationError("Custom benchmark suite file is empty.");
  }
  if (hasDisallowedJsonControlChar(rawText)) {
    throw new BenchmarkValidationError(
      "Custom benchmark suite file must not contain C0/C1 control characters.",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    throw new BenchmarkValidationError("Custom benchmark suite file is not valid JSON.");
  }

  inspectParsedCustomSuiteTree(parsed);
  return validateCustomBenchmarkSuite(parsed, homeDir);
}

/**
 * Serializes a validated `BenchmarkSuiteSpec` into a wire-safe `customSuite` payload
 * strictly matching `ALLOWED_CUSTOM_SUITE_KEYS` (omitting `builtin`).
 */
function toWireCustomSuite(
  suite: BenchmarkSuiteSpec,
  maxTokensOverride?: number,
): Record<string, unknown> {
  const defaultMaxTokens = maxTokensOverride ?? suite.defaultMaxTokens;
  return {
    id: suite.id,
    name: suite.name,
    description: suite.description,
    taskClass: suite.taskClass,
    defaultMaxTokens,
    cases: suite.cases.map((c) => ({
      id: c.id,
      title: c.title,
      prompt: c.prompt,
      ...(c.systemPrompt !== undefined ? { systemPrompt: c.systemPrompt } : {}),
      ...(c.taskClass !== undefined ? { taskClass: c.taskClass } : {}),
      maxTokens: maxTokensOverride ?? c.maxTokens ?? defaultMaxTokens,
      assertions: c.assertions,
    })),
  };
}

function buildRequestSignal(callerSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const forward = (sig: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(sig.reason);
    }
  };
  if (callerSignal.aborted) {
    forward(callerSignal);
    return controller.signal;
  }
  if (timeoutSignal.aborted) {
    forward(timeoutSignal);
    return controller.signal;
  }
  callerSignal.addEventListener("abort", () => forward(callerSignal), { once: true });
  timeoutSignal.addEventListener("abort", () => forward(timeoutSignal), { once: true });
  return controller.signal;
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

function parseStrictJsonObject(rawText: string): {
  parsed: Record<string, unknown> | null;
  parseFailed: boolean;
} {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { parsed: null, parseFailed: false };
  }
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (isPlainObject(raw)) {
      return { parsed: raw, parseFailed: false };
    }
    return { parsed: null, parseFailed: true };
  } catch {
    return { parsed: null, parseFailed: true };
  }
}

/**
 * Always scrubs the FULL HTTP error body BEFORE truncating so secrets or host paths
 * straddling a truncation boundary can never evade redaction.
 */
function formatGatewayErrorMessage(
  status: number,
  text: string,
  parsed: Record<string, unknown> | null,
  parseFailed: boolean,
  scrub: (text: string) => string,
): string {
  if (parsed && typeof parsed.error === "string") {
    const scrubbed = scrub(parsed.error);
    const truncated =
      scrubbed.length > MAX_ERROR_BODY_DISPLAY_CHARS
        ? scrubbed.slice(0, MAX_ERROR_BODY_DISPLAY_CHARS)
        : scrubbed;
    return truncated || `Gateway returned HTTP ${status}.`;
  }
  if (parsed && typeof parsed.message === "string") {
    const scrubbed = scrub(parsed.message);
    const truncated =
      scrubbed.length > MAX_ERROR_BODY_DISPLAY_CHARS
        ? scrubbed.slice(0, MAX_ERROR_BODY_DISPLAY_CHARS)
        : scrubbed;
    return truncated || `Gateway returned HTTP ${status}.`;
  }
  if (parseFailed && text.trim()) {
    const scrubbed = scrub(text);
    const truncated =
      scrubbed.length > MAX_ERROR_BODY_DISPLAY_CHARS
        ? scrubbed.slice(0, MAX_ERROR_BODY_DISPLAY_CHARS)
        : scrubbed;
    return truncated || `Gateway returned HTTP ${status}.`;
  }
  return `Gateway returned HTTP ${status}.`;
}

/**
 * Distinguishes local loopback connectivity failures (where offline fallback is safe for
 * `list`, `plan`, and `run --dry-run`) from fail-closed errors such as redirect rejections,
 * response-cap violations, TLS/URL errors, or explicit caller aborts.
 */
function isGatewayUnreachableError(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false;
  if (!(err instanceof Error)) return false;
  if (err.name === "AbortError") return false;

  const msg = err.message.toLowerCase();
  const cause = (err as { cause?: unknown }).cause;
  const causeMsg = cause instanceof Error ? cause.message.toLowerCase() : "";
  const combinedMsg = `${msg} ${causeMsg}`;

  if (
    combinedMsg.includes("redirect") ||
    combinedMsg.includes("exceeded") ||
    combinedMsg.includes("limit") ||
    combinedMsg.includes("certificate") ||
    combinedMsg.includes("ssl") ||
    combinedMsg.includes("tls") ||
    combinedMsg.includes("invalid url")
  ) {
    return false;
  }

  const errCode = "code" in err ? String((err as { code?: unknown }).code ?? "").toUpperCase() : "";
  const causeCode =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "").toUpperCase()
      : "";
  const code = errCode || causeCode;
  if (code.startsWith("ERR_TLS_") || code.startsWith("CERT_") || code.includes("SSL")) {
    return false;
  }
  if (UNREACHABLE_NETWORK_CODES.has(code)) {
    return true;
  }
  if (err.name === "TimeoutError") {
    return true;
  }
  return (
    combinedMsg.includes("fetch failed") ||
    combinedMsg.includes("failed to fetch") ||
    combinedMsg.includes("econnrefused") ||
    combinedMsg.includes("econnreset") ||
    combinedMsg.includes("ehostunreach") ||
    combinedMsg.includes("enotfound") ||
    combinedMsg.includes("etimedout") ||
    combinedMsg.includes("unreachable") ||
    combinedMsg.includes("socket") ||
    combinedMsg.includes("network")
  );
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  const floored = Math.floor(raw);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

function sanitizeGatewaySlugId(
  raw: unknown,
  fallback: string,
  scrub: (text: string) => string,
): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !SAFE_SLUG_ID_REGEX.test(trimmed) ||
    FORBIDDEN_PROTO_KEYS.has(trimmed) ||
    FORBIDDEN_PROTO_KEYS.has(trimmed.toLowerCase())
  ) {
    return fallback;
  }
  const scrubbed = scrub(trimmed);
  if (scrubbed !== trimmed) return fallback;
  return trimmed;
}

function sanitizeOptionalGatewayMetaId(
  raw: unknown,
  pattern: RegExp,
  activeTokens: readonly string[],
  scrub: (text: string) => string,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed !== raw ||
    !pattern.test(trimmed) ||
    FORBIDDEN_PROTO_KEYS.has(trimmed) ||
    FORBIDDEN_PROTO_KEYS.has(trimmed.toLowerCase())
  ) {
    return undefined;
  }
  const tokenScrubbed = redactExactTokensDeep(trimmed, activeTokens);
  if (tokenScrubbed !== trimmed) return undefined;
  if (scrub(trimmed) !== trimmed) return undefined;
  return trimmed;
}

function projectSafeGatewaySuites(
  raw: unknown,
  activeTokens: readonly string[],
  scrub: (text: string) => string,
): BenchmarkSuiteSummary[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const tokenScrubbed = redactExactTokensDeep(raw, activeTokens);
  const results: BenchmarkSuiteSummary[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < tokenScrubbed.length && i < 64; i += 1) {
    const entry = tokenScrubbed[i];
    if (!isPlainObject(entry)) return null;
    if (typeof entry.id !== "string" || !entry.id.trim()) return null;
    if (
      typeof entry.taskClass !== "string" ||
      !VALID_TASK_CLASSES.has(entry.taskClass as TaskClass)
    ) {
      return null;
    }
    if (!Array.isArray(entry.cases)) return null;

    const id = sanitizeGatewaySlugId(entry.id, `suite-${i + 1}`, scrub);
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const taskClass = entry.taskClass as TaskClass;
    const defaultMaxTokens = clampInt(
      entry.defaultMaxTokens,
      DEFAULT_BENCHMARK_MAX_TOKENS,
      BENCHMARK_MAX_TOKENS_MIN,
      BENCHMARK_MAX_TOKENS_MAX,
    );
    const name = scrub(typeof entry.name === "string" ? entry.name : id).slice(0, 120) || id;
    const description = scrub(typeof entry.description === "string" ? entry.description : "").slice(
      0,
      400,
    );

    const safeCases: BenchmarkSafeCaseSummary[] = [];
    let totalAssertions = 0;
    for (let j = 0; j < entry.cases.length && j < MAX_BENCHMARK_CASES; j += 1) {
      const c = entry.cases[j];
      if (!isPlainObject(c) || typeof c.id !== "string" || !c.id.trim()) return null;
      const caseId = sanitizeGatewaySlugId(c.id, `case-${j + 1}`, scrub);
      const caseTitle =
        scrub(typeof c.title === "string" ? c.title : caseId).slice(0, 120) || caseId;
      const caseTaskClass: TaskClass =
        typeof c.taskClass === "string" && VALID_TASK_CLASSES.has(c.taskClass as TaskClass)
          ? (c.taskClass as TaskClass)
          : taskClass;
      const assertionTypes = Array.isArray(c.assertionTypes)
        ? (c.assertionTypes as unknown[])
            .filter(
              (t): t is BenchmarkAssertionType =>
                typeof t === "string" && VALID_ASSERTION_TYPES.has(t as BenchmarkAssertionType),
            )
            .slice(0, MAX_BENCHMARK_ASSERTIONS_PER_CASE)
        : [];
      const rawAssertionCount = clampInt(
        c.assertionCount,
        assertionTypes.length,
        0,
        MAX_BENCHMARK_ASSERTIONS_PER_CASE,
      );
      const assertionCount = Math.max(assertionTypes.length, rawAssertionCount);
      totalAssertions += assertionCount;
      safeCases.push({
        id: caseId,
        title: caseTitle,
        taskClass: caseTaskClass,
        maxTokens: clampInt(
          c.maxTokens,
          defaultMaxTokens,
          BENCHMARK_MAX_TOKENS_MIN,
          BENCHMARK_MAX_TOKENS_MAX,
        ),
        promptChars: clampInt(c.promptChars, 0, 0, 1_000_000),
        assertionCount,
        assertionTypes,
      });
    }

    results.push({
      id,
      name,
      description,
      builtin: entry.builtin === true,
      taskClass,
      defaultMaxTokens,
      caseCount: safeCases.length,
      totalAssertions,
      cases: safeCases,
    });
  }

  return results.length > 0 ? results : null;
}

function isBenchmarkPlanPayload(value: unknown): value is BenchmarkPlan {
  if (!isPlainObject(value)) return false;
  return (
    value.schemaVersion === 1 &&
    typeof value.plannedAt === "string" &&
    isPlainObject(value.suite) &&
    typeof value.suite.id === "string" &&
    typeof value.dryRun === "boolean" &&
    Array.isArray(value.targets) &&
    Array.isArray(value.disqualified) &&
    typeof value.totalInvocations === "number" &&
    Array.isArray(value.advisories)
  );
}

function extractGatewayBenchmarkPlan(parsed: Record<string, unknown> | null): BenchmarkPlan | null {
  if (!parsed) return null;
  if (isBenchmarkPlanPayload(parsed)) return parsed;
  if (isBenchmarkPlanPayload(parsed.plan)) return parsed.plan;
  return null;
}

function isBenchmarkRunReportPayload(value: unknown): value is BenchmarkRunReport {
  if (!isPlainObject(value)) return false;
  return (
    value.schemaVersion === 1 &&
    typeof value.generatedAt === "string" &&
    isPlainObject(value.suite) &&
    typeof value.suite.id === "string" &&
    typeof value.dryRun === "boolean" &&
    typeof value.totalTargets === "number" &&
    typeof value.totalCases === "number" &&
    typeof value.totalExecutions === "number" &&
    Array.isArray(value.scoreboard) &&
    Array.isArray(value.caseResults) &&
    Array.isArray(value.calibrationObservations) &&
    Array.isArray(value.advisories)
  );
}

function extractGatewayBenchmarkRunReport(
  parsed: Record<string, unknown> | null,
): BenchmarkRunReport | null {
  if (!parsed) return null;
  if (isBenchmarkRunReportPayload(parsed)) return parsed;
  if (isBenchmarkRunReportPayload(parsed.report)) return parsed.report;
  return null;
}

function projectSafeBenchmarkPlanMultiHome(
  plan: BenchmarkPlan,
  homeDirs: Array<string | undefined>,
): BenchmarkPlan {
  const uniqueHomes = [
    ...new Set(homeDirs.filter((h): h is string => typeof h === "string" && h.trim().length > 0)),
  ];
  if (uniqueHomes.length === 0) {
    return projectSafeBenchmarkPlan(plan);
  }
  let safe = plan;
  for (const dir of uniqueHomes) {
    safe = projectSafeBenchmarkPlan(safe, dir);
  }
  return safe;
}

function projectSafeBenchmarkRunReportMultiHome(
  report: BenchmarkRunReport,
  homeDirs: Array<string | undefined>,
): BenchmarkRunReport {
  const uniqueHomes = [
    ...new Set(homeDirs.filter((h): h is string => typeof h === "string" && h.trim().length > 0)),
  ];
  if (uniqueHomes.length === 0) {
    return projectSafeBenchmarkRunReport(report);
  }
  let safe = report;
  for (const dir of uniqueHomes) {
    safe = projectSafeBenchmarkRunReport(safe, dir);
  }
  return safe;
}

/**
 * Strictly read-only offline pool hydration loading `store.loadPool()` DIRECTLY
 * (NEVER calling `helpers.loadHydratedPoolContext` or `loadOrCreatePool`), ensuring
 * zero demo account fabrication and zero files/directories created on empty `$HEADRACE_HOME`.
 */
function hydrateOfflinePoolDirect(store: HeadraceStore, nowMs: number) {
  let accounts: ReturnType<HeadraceStore["loadPool"]> = [];
  try {
    accounts = store.loadPool();
  } catch {
    accounts = [];
  }

  let trajectories: ReturnType<QuotaTrajectoryTracker["forecastPool"]> | undefined;
  if (accounts.length > 0) {
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const trajectoryTracker = new QuotaTrajectoryTracker();
    try {
      authBroker.loadFromStore(store, accounts, trajectoryTracker, nowMs);
    } catch {
      // Ignore missing or corrupt auth-state.json in offline read path.
    }
    try {
      authBroker.reconcileClock(accounts, nowMs);
    } catch {
      // Preserve loaded accounts if clock reconciliation fails.
    }
    trajectoryTracker.recordPool(accounts, nowMs);
    try {
      trajectories = trajectoryTracker.forecastPool(accounts, nowMs);
    } catch {
      trajectories = undefined;
    }
  }

  let customModels: ReturnType<HeadraceStore["loadCustomModels"]> = {};
  try {
    customModels = store.loadCustomModels();
  } catch {
    customModels = {};
  }

  let observations: ReturnType<HeadraceStore["loadObservations"]> = [];
  try {
    observations = store.loadObservations();
  } catch {
    observations = [];
  }

  let guardrailsConfig: GuardrailsConfig | undefined;
  try {
    guardrailsConfig = loadGuardrailsConfig(store);
  } catch {
    guardrailsConfig = undefined;
  }

  let currentSpend: GuardrailCurrentSpend | undefined;
  try {
    currentSpend = computeCurrentSpendFromStore(store, nowMs);
  } catch {
    currentSpend = undefined;
  }

  return {
    accounts,
    trajectories,
    customModels,
    observations,
    guardrailsConfig,
    currentSpend,
  };
}

/**
 * Executes `headrace bench`:
 * - `headrace bench [list]` — lists built-in benchmark suites (gateway-first, offline fallback).
 * - `headrace bench plan ...` — zero-burn benchmark plan (gateway-first, offline fallback).
 * - `headrace bench run --dry-run ...` — gateway `POST /api/benchmarks/run` (`dryRun: true`) with
 *   offline zero-burn `planBenchmarkRun` fallback if loopback gateway is unreachable.
 * - `headrace bench run ...` (live) — REQUIRES reachable gateway (`POST /api/benchmarks/run` with
 *   Bearer + `X-Headrace-Admin-Token`); fails closed if unreachable, unauthorized, or non-loopback
 *   with token files.
 */
export async function runBenchmarkCommand(params: RunBenchmarkCommandParams): Promise<number> {
  const { positionals, flags, store, io, helpers, deps } = params;
  const env = deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv;
  if (params.homeOverride !== undefined && hasAnyControlChar(params.homeOverride)) {
    io.stderr("Flag '--home' value must not contain control characters.");
    return 1;
  }
  const homeOverride =
    params.homeOverride ??
    (typeof flags.home === "string" && !hasAnyControlChar(flags.home) && flags.home.trim()
      ? flags.home.trim()
      : undefined);
  const userHomeDir = resolveUserHomeDir(deps, helpers, homeOverride);
  const scrubHomeDirs = [store.homeDir, homeOverride, userHomeDir];
  const envTokens = [env?.HEADRACE_GATEWAY_TOKEN?.trim(), env?.HEADRACE_ADMIN_TOKEN?.trim()];
  const scrubLocal = makeScrubber(envTokens, scrubHomeDirs);

  if (flags.help === true) {
    io.stdout(BENCHMARK_USAGE);
    return 0;
  }

  // Strict flag allowlist, value-type validation, and control-char check.
  for (const key of Object.keys(flags)) {
    if (!ALLOWED_BENCH_FLAGS.has(key)) {
      const safeFlag = formatSafeFlagName(key, scrubLocal);
      io.stderr(
        `Unknown or unsupported flag '--${safeFlag}' for 'headrace bench'.\n${BENCHMARK_USAGE}`,
      );
      return 1;
    }
    const val = flags[key];
    if (BOOLEAN_ONLY_FLAGS.has(key) && typeof val !== "boolean") {
      io.stderr(`Flag '--${key}' does not accept a value.`);
      return 1;
    }
    if (VALUE_ONLY_FLAGS.has(key)) {
      if (typeof val !== "string" || !val.trim()) {
        io.stderr(`Flag '--${key}' requires a non-empty value.`);
        return 1;
      }
      if (hasAnyControlChar(val)) {
        io.stderr(`Flag '--${key}' value must not contain control characters.`);
        return 1;
      }
    }
  }

  const rawSub = positionals[0];
  const sub = rawSub === undefined ? "list" : rawSub.trim().toLowerCase();
  if (!VALID_SUBCOMMANDS.has(sub)) {
    const safeSub = scrubLocal(rawSub ?? "") || "unknown";
    io.stderr(`Unknown subcommand '${safeSub}' for 'headrace bench'.\n${BENCHMARK_USAGE}`);
    return 1;
  }

  if (positionals.length > 1) {
    const safeArg = scrubLocal(positionals[1] ?? "") || "arg";
    io.stderr(`Unexpected argument '${safeArg}' for 'headrace bench ${sub}'.\n${BENCHMARK_USAGE}`);
    return 1;
  }

  const isList = sub === "list";
  const isPlan = sub === "plan";
  const isRun = sub === "run";

  if (isList) {
    for (const flag of [...PLAN_OR_RUN_ONLY_FLAGS, ...RUN_ONLY_FLAGS]) {
      if (flags[flag] !== undefined) {
        io.stderr(`Flag '--${flag}' is not valid with 'headrace bench list'.\n${BENCHMARK_USAGE}`);
        return 1;
      }
    }
  }

  if (isPlan) {
    for (const runFlag of RUN_ONLY_FLAGS) {
      if (flags[runFlag] !== undefined) {
        io.stderr(
          `Flag '--${runFlag}' is only valid with 'headrace bench run'.\n${BENCHMARK_USAGE}`,
        );
        return 1;
      }
    }
  }

  const asJson = flags.json === true;
  const dryRun = isRun && flags["dry-run"] === true;
  const recordCalibration = isRun && flags["record-calibration"] === true;
  const zdr = flags.zdr === true;

  // Validate --gateway URL & enforce PRE-READ non-loopback refusal BEFORE touching disk
  // (token files OR custom suite files).
  const rawGatewayUrl = typeof flags.gateway === "string" ? flags.gateway.trim() : undefined;
  const authTokenFile =
    typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"].trim() : undefined;
  const adminTokenFile =
    typeof flags["admin-token-file"] === "string" ? flags["admin-token-file"].trim() : undefined;
  const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"].trim() : undefined;

  if (rawGatewayUrl !== undefined) {
    let parsedGatewayUrl: URL;
    try {
      parsedGatewayUrl = validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }
    if (!isLoopbackUrl(parsedGatewayUrl) && (authTokenFile || adminTokenFile)) {
      io.stderr(
        "Refusing to attach gateway auth/admin token files for a non-loopback '--gateway' URL.",
      );
      return 1;
    }
  }

  // Validate plan/run parameters before gateway/offline execution.
  let effectiveSuiteId: BuiltinBenchmarkSuiteId | undefined;
  let customSuiteSpec: BenchmarkSuiteSpec | undefined;
  let parsedTargets: string[] | undefined;
  let trustTier: TrustTier | undefined;
  let maxTokens: number | undefined;
  let timeoutSec: number | undefined;

  if (isPlan || isRun) {
    if (flags.suite !== undefined && flags.file !== undefined) {
      io.stderr("Flags '--suite' and '--file' are mutually exclusive; specify only one.");
      return 1;
    }

    if (flags.suite !== undefined) {
      const candidateSuite = (flags.suite as string).trim();
      if (
        !VALID_BUILTIN_SUITE_IDS.has(candidateSuite as BuiltinBenchmarkSuiteId) ||
        !getBuiltinBenchmarkSuite(candidateSuite)
      ) {
        io.stderr(`Unknown benchmark suite. Expected one of: ${BENCHMARK_SUITE_IDS.join(", ")}.`);
        return 1;
      }
      effectiveSuiteId = candidateSuite as BuiltinBenchmarkSuiteId;
    } else if (flags.file === undefined) {
      effectiveSuiteId = "coding_correctness";
    }

    if (flags.trust !== undefined) {
      const rawTrust = (flags.trust as string).trim();
      if (!VALID_TRUST_TIERS.has(rawTrust as TrustTier)) {
        io.stderr(
          `Invalid '--trust' value. Expected one of: ${[...VALID_TRUST_TIERS].join(", ")}.`,
        );
        return 1;
      }
      trustTier = rawTrust as TrustTier;
    }

    if (flags["max-tokens"] !== undefined) {
      const res = parseStrictInt(
        flags["max-tokens"] as string,
        "max-tokens",
        BENCHMARK_MAX_TOKENS_MIN,
        BENCHMARK_MAX_TOKENS_MAX,
      );
      if (!res.ok) {
        io.stderr(scrubLocal(res.error));
        return 1;
      }
      maxTokens = res.value;
    }

    if (flags["timeout-sec"] !== undefined) {
      const res = parseStrictInt(
        flags["timeout-sec"] as string,
        "timeout-sec",
        BENCHMARK_TIMEOUT_SEC_MIN,
        BENCHMARK_TIMEOUT_SEC_MAX,
      );
      if (!res.ok) {
        io.stderr(scrubLocal(res.error));
        return 1;
      }
      timeoutSec = res.value;
    }

    if (flags.targets !== undefined) {
      try {
        parsedTargets = parseBenchmarkTargetsCsv(flags.targets as string, userHomeDir);
      } catch (err) {
        io.stderr(
          scrubLocal(
            err instanceof BenchmarkValidationError || err instanceof Error
              ? err.message
              : "Invalid '--targets' value.",
          ),
        );
        return 1;
      }
    }

    if (flags.file !== undefined) {
      try {
        customSuiteSpec = readCustomBenchmarkSuiteFile(flags.file as string, userHomeDir);
      } catch (err) {
        io.stderr(
          scrubLocal(
            err instanceof Error ? err.message : "Failed to load custom benchmark suite file.",
          ),
        );
        return 1;
      }
    }
  }

  const requireZeroDataRetention = zdr || trustTier === "regulated";
  const wireCustomSuite = customSuiteSpec
    ? toWireCustomSuite(customSuiteSpec, maxTokens)
    : undefined;

  const explicitGatewayConfig =
    rawGatewayUrl !== undefined ||
    authTokenFile !== undefined ||
    adminTokenFile !== undefined ||
    plistDir !== undefined;
  const isDefaultHome =
    homeOverride === undefined &&
    path.resolve(store.homeDir) === path.resolve(resolveHeadraceHome(env?.HEADRACE_HOME));

  // Live `run` ALWAYS requires a gateway; `list`, `plan`, and `run --dry-run` try gateway
  // first when configured, injected, or using default `$HEADRACE_HOME`.
  const isLiveRun = isRun && !dryRun;
  const shouldTryGateway =
    isLiveRun || explicitGatewayConfig || deps?.fetch !== undefined || isDefaultHome;

  // =========================================================================
  // GATEWAY EXECUTION
  // =========================================================================
  if (shouldTryGateway) {
    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        adminTokenFile: isRun ? adminTokenFile : undefined,
        allowAdmin: isRun,
        allowLiveSwarms: false,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env,
        readTokenFile:
          typeof helpers?.readGatewayTokenFile === "function"
            ? helpers.readGatewayTokenFile
            : undefined,
      });
    } catch (err) {
      io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    // Defense-in-depth fail-closed guard after bridge target resolution.
    if (!target.isLoopback && (authTokenFile || adminTokenFile)) {
      io.stderr(
        "Refusing to attach gateway auth/admin token files for a non-loopback '--gateway' URL.",
      );
      return 1;
    }

    const activeTokens = [
      ...new Set(
        [target.authToken, target.adminToken, ...envTokens].filter(
          (t): t is string => typeof t === "string" && t.length > 0,
        ),
      ),
    ];
    const scrub = makeScrubber(activeTokens, scrubHomeDirs);

    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }
    if (isRun && target.isLoopback && target.adminToken) {
      headers["x-headrace-admin-token"] = target.adminToken;
    }
    if (isPlan || isRun) {
      headers["content-type"] = "application/json";
    }

    const requestUrl = isList
      ? `${target.url}/api/benchmarks`
      : isPlan
        ? `${target.url}/api/benchmarks/plan`
        : `${target.url}/api/benchmarks/run`;

    const requestBody: Record<string, unknown> | undefined = isList
      ? undefined
      : isPlan
        ? {
            ...(wireCustomSuite ? { customSuite: wireCustomSuite } : { suiteId: effectiveSuiteId }),
            ...(parsedTargets ? { targets: parsedTargets } : {}),
            ...(trustTier ? { trustTier } : {}),
            ...(requireZeroDataRetention ? { requireZeroDataRetention: true } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            dryRun: true,
          }
        : {
            ...(wireCustomSuite ? { customSuite: wireCustomSuite } : { suiteId: effectiveSuiteId }),
            ...(parsedTargets ? { targets: parsedTargets } : {}),
            ...(trustTier ? { trustTier } : {}),
            ...(requireZeroDataRetention ? { requireZeroDataRetention: true } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            ...(timeoutSec !== undefined ? { timeoutSec } : {}),
            dryRun,
            recordCalibration,
          };

    const effectiveRunTimeoutSec = timeoutSec ?? GATEWAY_RUN_DEFAULT_TIMEOUT_SEC;
    const estimatedCaseCount =
      customSuiteSpec?.cases.length ??
      (effectiveSuiteId ? getBuiltinBenchmarkSuite(effectiveSuiteId)?.cases.length : undefined) ??
      3;
    const estimatedTargetCount = parsedTargets?.length ?? 4;
    const estimatedCasesPerWorker = Math.max(
      estimatedCaseCount,
      Math.ceil((estimatedCaseCount * estimatedTargetCount) / 2),
    );
    const requestTimeoutMs = isList
      ? GATEWAY_LIST_TIMEOUT_MS
      : isPlan
        ? GATEWAY_PLAN_TIMEOUT_MS
        : Math.min(
            GATEWAY_RUN_MAX_TIMEOUT_MS,
            Math.max(
              GATEWAY_RUN_MIN_CLIENT_TIMEOUT_MS,
              effectiveRunTimeoutSec * estimatedCasesPerWorker * 1000 +
                GATEWAY_RUN_TIMEOUT_BUFFER_MS,
            ),
          );

    const fetchFn = deps?.fetch ?? fetch;

    const execGateway = async (signal?: AbortSignal): Promise<GatewayAttemptResult> => {
      try {
        const res = await fetchFn(requestUrl, {
          method: isList ? "GET" : "POST",
          headers,
          ...(requestBody !== undefined ? { body: JSON.stringify(requestBody) } : {}),
          redirect: "error",
          signal: buildRequestSignal(signal, requestTimeoutMs),
        });
        const text = await readBoundedResponseText(res, MAX_GATEWAY_BENCHMARK_RESPONSE_BYTES);
        const { parsed, parseFailed } = parseStrictJsonObject(text);
        if (!res.ok) {
          io.stderr(formatGatewayErrorMessage(res.status, text, parsed, parseFailed, scrub));
          return { kind: "done", code: 1 };
        }

        if (isList) {
          const safeSuites = projectSafeGatewaySuites(parsed?.suites, activeTokens, scrub);
          if (!safeSuites) {
            io.stderr("Gateway returned an invalid benchmark suites payload.");
            return { kind: "done", code: 1 };
          }
          if (asJson) {
            io.stdout(JSON.stringify({ schemaVersion: 1, suites: safeSuites }, null, 2));
          } else {
            io.stdout(formatBenchmarkListText(safeSuites, userHomeDir).trimEnd());
          }
          return { kind: "done", code: 0 };
        }

        if (isPlan) {
          const rawPlan = extractGatewayBenchmarkPlan(parsed);
          if (!rawPlan) {
            io.stderr("Gateway returned an invalid benchmark plan payload.");
            return { kind: "done", code: 1 };
          }
          const tokenScrubbed = redactExactTokensDeep(rawPlan, activeTokens);
          const safePlan = projectSafeBenchmarkPlanMultiHome(tokenScrubbed, scrubHomeDirs);
          if (asJson) {
            io.stdout(JSON.stringify(safePlan, null, 2));
          } else {
            io.stdout(formatBenchmarkPlanText(safePlan, userHomeDir).trimEnd());
          }
          return { kind: "done", code: 0 };
        }

        // `run`:
        // - For `--dry-run`, prefer `parsed.plan` (matching offline fallback and gateway
        //   `BenchmarkRunHttpResponse.plan`) so operators see budget estimates, planned targets,
        //   and disqualified targets instead of an empty 0-execution report; fall back to a
        //   bare `BenchmarkRunReport` when a dry-run response omits `.plan`.
        if (dryRun) {
          const rawDryPlan = extractGatewayBenchmarkPlan(parsed);
          if (rawDryPlan) {
            const tokenScrubbed = redactExactTokensDeep(rawDryPlan, activeTokens);
            const safePlan = projectSafeBenchmarkPlanMultiHome(tokenScrubbed, scrubHomeDirs);
            if (asJson) {
              io.stdout(JSON.stringify(safePlan, null, 2));
            } else {
              io.stdout(formatBenchmarkPlanText(safePlan, userHomeDir).trimEnd());
            }
            return { kind: "done", code: 0 };
          }
          const rawDryReport = extractGatewayBenchmarkRunReport(parsed);
          if (rawDryReport) {
            const tokenScrubbed = redactExactTokensDeep(rawDryReport, activeTokens);
            const safeReport = projectSafeBenchmarkRunReportMultiHome(tokenScrubbed, scrubHomeDirs);
            if (asJson) {
              io.stdout(JSON.stringify(safeReport, null, 2));
            } else {
              io.stdout(formatBenchmarkRunText(safeReport, userHomeDir).trimEnd());
            }
            return { kind: "done", code: 0 };
          }
          io.stderr("Gateway returned an invalid benchmark dry-run payload.");
          return { kind: "done", code: 1 };
        }

        // Live `run` requires a valid `BenchmarkRunReport` and preserves scrubbed gateway
        // run-status metadata (`runId`, `plan`, `calibrationRecorded`, `observationsRecorded`,
        // `workspaceId`) in JSON mode and reflects calibration persistence failure in text/exit.
        const rawReport = extractGatewayBenchmarkRunReport(parsed);
        if (rawReport) {
          const tokenScrubbed = redactExactTokensDeep(rawReport, activeTokens);
          const safeReport = projectSafeBenchmarkRunReportMultiHome(tokenScrubbed, scrubHomeDirs);

          const safeRunId = sanitizeOptionalGatewayMetaId(
            parsed?.runId,
            SAFE_SLUG_ID_REGEX,
            activeTokens,
            scrub,
          );
          const safeWorkspaceId = sanitizeOptionalGatewayMetaId(
            parsed?.workspaceId,
            SAFE_WORKSPACE_ID_REGEX,
            activeTokens,
            scrub,
          );
          const calibrationRecorded =
            typeof parsed?.calibrationRecorded === "boolean"
              ? parsed.calibrationRecorded
              : undefined;
          const observationsRecorded =
            typeof parsed?.observationsRecorded === "number" &&
            Number.isFinite(parsed.observationsRecorded) &&
            parsed.observationsRecorded >= 0
              ? Math.floor(parsed.observationsRecorded)
              : undefined;
          const safeAttachedPlan = isBenchmarkPlanPayload(parsed?.plan)
            ? projectSafeBenchmarkPlanMultiHome(
                redactExactTokensDeep(parsed.plan, activeTokens),
                scrubHomeDirs,
              )
            : undefined;

          const calibrationPersistFailed =
            recordCalibration &&
            calibrationRecorded === false &&
            safeReport.calibrationObservations.length > 0;

          if (asJson) {
            const jsonPayload = {
              ...safeReport,
              ...(safeRunId !== undefined ? { runId: safeRunId } : {}),
              ...(safeAttachedPlan !== undefined ? { plan: safeAttachedPlan } : {}),
              ...(calibrationRecorded !== undefined ? { calibrationRecorded } : {}),
              ...(observationsRecorded !== undefined ? { observationsRecorded } : {}),
              ...(safeWorkspaceId !== undefined ? { workspaceId: safeWorkspaceId } : {}),
            };
            io.stdout(JSON.stringify(jsonPayload, null, 2));
          } else {
            let textOut = formatBenchmarkRunText(safeReport, userHomeDir).trimEnd();
            if (calibrationRecorded === true) {
              const count = observationsRecorded ?? safeReport.calibrationObservations.length;
              textOut += `\nCalibration Persisted: yes (${count} observation${count === 1 ? "" : "s"})`;
            } else if (calibrationPersistFailed) {
              textOut += `\nCalibration Persisted: FAILED (0 recorded; ${safeReport.calibrationObservations.length} pending)`;
            } else if (recordCalibration && calibrationRecorded === false) {
              textOut += "\nCalibration Persisted: no (0 observations recorded)";
            }
            io.stdout(textOut);
          }

          if (calibrationPersistFailed) {
            io.stderr(
              "Gateway failed to persist calibration observations despite '--record-calibration'.",
            );
            return { kind: "done", code: 1 };
          }
          return { kind: "done", code: 0 };
        }

        io.stderr("Gateway returned an invalid benchmark run report payload.");
        return { kind: "done", code: 1 };
      } catch (err) {
        if (isLiveRun) {
          if (isGatewayUnreachableError(err, signal)) {
            io.stderr(
              "Live benchmark execution requires a reachable Headrace gateway; gateway is unreachable. Pass '--dry-run' or use 'headrace bench plan' for zero-burn offline planning.",
            );
          } else {
            io.stderr(scrub(err instanceof Error ? err.message : String(err)));
          }
          return { kind: "done", code: 1 };
        }

        // Only fall back to offline zero-burn execution for `list`, `plan`, and `run --dry-run`
        // when a LOOPBACK gateway is unreachable. Non-loopback failures, redirects, response-cap
        // violations, TLS errors, and caller aborts fail closed.
        if (target.isLoopback && isGatewayUnreachableError(err, signal)) {
          return { kind: "fallback" };
        }

        io.stderr(scrub(err instanceof Error ? err.message : String(err)));
        return { kind: "done", code: 1 };
      }
    };

    const gatewayResult =
      typeof helpers?.withSigintAbort === "function"
        ? await helpers.withSigintAbort((sig) => execGateway(sig), io.signal)
        : await execGateway(io.signal);

    if (gatewayResult.kind === "done") {
      return gatewayResult.code;
    }
  }

  // Defense-in-depth: live `run` MUST NEVER reach offline execution.
  if (isLiveRun) {
    io.stderr(
      "Live benchmark execution requires a reachable Headrace gateway. Pass '--dry-run' or use 'headrace bench plan' for zero-burn offline planning.",
    );
    return 1;
  }

  // =========================================================================
  // OFFLINE ZERO-BURN FALLBACK (`list`, `plan`, `run --dry-run`)
  // =========================================================================
  if (isList) {
    const suites = listBuiltinBenchmarkSuites(userHomeDir);
    if (asJson) {
      io.stdout(JSON.stringify({ schemaVersion: 1, suites }, null, 2));
    } else {
      io.stdout(formatBenchmarkListText(suites, userHomeDir).trimEnd());
    }
    return 0;
  }

  try {
    if (homeOverride) {
      assertNotSymlink(homeOverride);
    }
    assertNotSymlink(store.homeDir);
  } catch {
    io.stderr("Refusing to operate on symlinked '--home' directory.");
    return 1;
  }

  const nowMs = deps?.nowMs ? deps.nowMs() : (params.nowMs ?? Date.now());

  try {
    const { accounts, trajectories, customModels, observations, guardrailsConfig, currentSpend } =
      hydrateOfflinePoolDirect(store, nowMs);

    const planRequest: BenchmarkPlanRequest = {
      ...(wireCustomSuite ? { customSuite: wireCustomSuite } : { suiteId: effectiveSuiteId }),
      ...(parsedTargets ? { targets: parsedTargets } : {}),
      ...(trustTier ? { trustTier } : {}),
      ...(requireZeroDataRetention ? { requireZeroDataRetention: true } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      dryRun: true,
      ...(recordCalibration ? { recordCalibration: true } : {}),
    };

    const rawPlan = planBenchmarkRun({
      accounts,
      request: planRequest,
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      observations,
      trajectories,
      guardrailsConfig,
      currentSpend,
      nowMs,
      homeDir: userHomeDir,
    });

    const plan = projectSafeBenchmarkPlanMultiHome(rawPlan, scrubHomeDirs);

    if (asJson) {
      io.stdout(JSON.stringify(plan, null, 2));
    } else {
      io.stdout(formatBenchmarkPlanText(plan, userHomeDir).trimEnd());
    }
    return 0;
  } catch (err) {
    io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
