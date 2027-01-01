import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ArenaRunRecord } from "./arena.js";
import type {
  AccountRecord,
  AuditEntry,
  CustomModelCatalogConfig,
  EmpiricalObservation,
  ModelSpec,
  PersistedAuthState,
  PersistedDagRun,
  SpilloverLedgerEntry,
  SwarmRunRecord,
  TaskClass,
} from "./types.js";
import { type VaultLockOptions, withVaultLock } from "./vaultLock.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_JSON_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB safety bound for JSON state files
const MAX_AUDIT_TAIL_BYTES = 512 * 1024; // 512 KiB bounded tail read
const MAX_LEDGER_TAIL_BYTES = 1024 * 1024; // 1 MiB bounded tail read
const MAX_LEDGER_LINE_CHARS = 256 * 1024; // a ledger entry is ~400 bytes
const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9._-]{1,96}$/;
const VALID_CUSTOM_PROVIDERS = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);
const VALID_CUSTOM_FAMILIES = new Set(["openai", "anthropic", "google", "open_weights"]);

const MAX_EMPIRICAL_OBSERVATIONS = 2_000;
const EVAL_OBSERVATIONS_LOCK_KEY = "eval-observations";
const VALID_OBSERVATION_TASK_CLASSES: ReadonlySet<TaskClass> = new Set<TaskClass>([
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

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function normalizeEmpiricalObservationInput(obs: EmpiricalObservation): EmpiricalObservation {
  if (!obs || typeof obs !== "object" || Array.isArray(obs)) {
    throw new Error("Invalid empirical observation: expected object.");
  }
  const modelId = typeof obs.modelId === "string" ? obs.modelId.trim() : "";
  if (
    !modelId ||
    modelId.length > 200 ||
    modelId === "__proto__" ||
    modelId === "constructor" ||
    modelId === "prototype" ||
    hasControlChars(modelId)
  ) {
    throw new Error("Invalid empirical observation modelId.");
  }
  if (!VALID_OBSERVATION_TASK_CLASSES.has(obs.taskClass)) {
    throw new Error("Invalid empirical observation taskClass.");
  }
  if (
    typeof obs.trials !== "number" ||
    !Number.isFinite(obs.trials) ||
    obs.trials <= 0 ||
    typeof obs.successes !== "number" ||
    !Number.isFinite(obs.successes) ||
    obs.successes < 0 ||
    obs.successes > obs.trials
  ) {
    throw new Error("Invalid empirical observation trials/successes counts.");
  }
  const updatedAtRaw = typeof obs.updatedAt === "string" ? obs.updatedAt.trim() : "";
  const updatedAtMs = Date.parse(updatedAtRaw);
  if (!updatedAtRaw || !Number.isFinite(updatedAtMs)) {
    throw new Error("Invalid empirical observation updatedAt timestamp.");
  }
  const normalized: EmpiricalObservation = {
    modelId,
    taskClass: obs.taskClass,
    successes: obs.successes,
    trials: obs.trials,
    updatedAt: new Date(updatedAtMs).toISOString(),
  };
  if (obs.workspaceId !== undefined) {
    const ws = typeof obs.workspaceId === "string" ? obs.workspaceId.trim() : "";
    if (
      !ws ||
      ws.length > 128 ||
      ws === "__proto__" ||
      ws === "constructor" ||
      ws === "prototype" ||
      hasControlChars(ws)
    ) {
      throw new Error("Invalid empirical observation workspaceId.");
    }
    normalized.workspaceId = ws;
  }
  if (obs.avgLatencyMs !== undefined) {
    if (
      typeof obs.avgLatencyMs !== "number" ||
      !Number.isFinite(obs.avgLatencyMs) ||
      obs.avgLatencyMs <= 0
    ) {
      throw new Error("Invalid empirical observation avgLatencyMs.");
    }
    normalized.avgLatencyMs = Math.max(1, Math.round(obs.avgLatencyMs));
  }
  if (obs.avgTokensPerTask !== undefined) {
    if (
      typeof obs.avgTokensPerTask !== "number" ||
      !Number.isFinite(obs.avgTokensPerTask) ||
      obs.avgTokensPerTask <= 0
    ) {
      throw new Error("Invalid empirical observation avgTokensPerTask.");
    }
    normalized.avgTokensPerTask = Math.max(1, Math.round(obs.avgTokensPerTask));
  }
  return normalized;
}

function mergeObservationEntry(
  prev: EmpiricalObservation,
  incoming: EmpiricalObservation,
): EmpiricalObservation {
  const prevTrials = Number.isFinite(prev.trials) && prev.trials > 0 ? prev.trials : 0;
  const prevSuccesses = Number.isFinite(prev.successes) && prev.successes >= 0 ? prev.successes : 0;
  const totalTrials = prevTrials + incoming.trials;
  const totalSuccesses = Math.min(totalTrials, prevSuccesses + incoming.successes);
  const prevMs = Date.parse(prev.updatedAt);
  const incMs = Date.parse(incoming.updatedAt);
  const updatedAt = Number.isFinite(prevMs) && prevMs > incMs ? prev.updatedAt : incoming.updatedAt;

  let avgLatencyMs: number | undefined;
  if (
    typeof prev.avgLatencyMs === "number" &&
    Number.isFinite(prev.avgLatencyMs) &&
    prev.avgLatencyMs > 0 &&
    typeof incoming.avgLatencyMs === "number"
  ) {
    avgLatencyMs = Math.round(
      (prev.avgLatencyMs * prevTrials + incoming.avgLatencyMs * incoming.trials) / totalTrials,
    );
  } else if (typeof incoming.avgLatencyMs === "number") {
    avgLatencyMs = incoming.avgLatencyMs;
  } else if (
    typeof prev.avgLatencyMs === "number" &&
    Number.isFinite(prev.avgLatencyMs) &&
    prev.avgLatencyMs > 0
  ) {
    avgLatencyMs = Math.round(prev.avgLatencyMs);
  }

  let avgTokensPerTask: number | undefined;
  if (
    typeof prev.avgTokensPerTask === "number" &&
    Number.isFinite(prev.avgTokensPerTask) &&
    prev.avgTokensPerTask > 0 &&
    typeof incoming.avgTokensPerTask === "number"
  ) {
    avgTokensPerTask = Math.round(
      (prev.avgTokensPerTask * prevTrials + incoming.avgTokensPerTask * incoming.trials) /
        totalTrials,
    );
  } else if (typeof incoming.avgTokensPerTask === "number") {
    avgTokensPerTask = incoming.avgTokensPerTask;
  } else if (
    typeof prev.avgTokensPerTask === "number" &&
    Number.isFinite(prev.avgTokensPerTask) &&
    prev.avgTokensPerTask > 0
  ) {
    avgTokensPerTask = Math.round(prev.avgTokensPerTask);
  }

  return {
    modelId: incoming.modelId,
    taskClass: incoming.taskClass,
    successes: totalSuccesses,
    trials: totalTrials,
    updatedAt,
    ...(incoming.workspaceId ? { workspaceId: incoming.workspaceId } : {}),
    ...(avgLatencyMs !== undefined ? { avgLatencyMs } : {}),
    ...(avgTokensPerTask !== undefined ? { avgTokensPerTask } : {}),
  };
}

function assertSafeRunId(runId: string): string {
  const trimmed = runId.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || !SAFE_RUN_ID_REGEX.test(trimmed)) {
    throw new Error(`Invalid DAG run identifier: '${runId}'`);
  }
  return trimmed;
}

function appendNdjsonPrivate(filePath: string, data: unknown): void {
  assertNotSymlink(filePath);
  const line = `${JSON.stringify(data)}\n`;
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, flags, 0o600);
  try {
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    fs.writeSync(fd, line, undefined, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function readBoundedNdjsonTail<T>(
  filePath: string,
  maxBytes: number,
  limit: number,
  isValid: (item: unknown) => item is T,
): T[] {
  const safeLimit = Math.max(1, Math.min(limit, 5000));
  assertNotSymlink(filePath);
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return [];
    const bytesToRead = Math.min(stat.size, maxBytes);
    const offset = stat.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
    }
    const lines = text.trim().split("\n");
    const parsed: T[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const item = JSON.parse(trimmed) as unknown;
        if (isValid(item)) {
          parsed.push(item);
        }
      } catch {
        // Ignore corrupted/partial lines gracefully.
      }
    }
    return parsed.slice(-safeLimit);
  } finally {
    fs.closeSync(fd);
  }
}

function parseLedgerLine(line: string): SpilloverLedgerEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const item = JSON.parse(trimmed) as SpilloverLedgerEntry;
    if (
      item &&
      typeof item === "object" &&
      typeof item.accountId === "string" &&
      typeof item.totalTokens === "number"
    ) {
      return item;
    }
  } catch {
    // Ignore corrupted/partial lines.
  }
  return null;
}

export function resolveHeadraceHome(override?: string): string {
  return override ?? process.env.HEADRACE_HOME ?? path.join(os.homedir(), ".headrace");
}

export function assertNotSymlink(targetPath: string): void {
  const normalized = path.resolve(targetPath);
  try {
    const stat = fs.lstatSync(normalized);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symlinked path: ${targetPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw err;
  }
}

export function ensurePrivateDir(dirPath: string): void {
  assertNotSymlink(dirPath);
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  assertNotSymlink(dirPath);
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod.
  }
}

/**
 * Crash-safe atomic JSON writer with O_EXCL, O_NOFOLLOW, strict 0600 permissions,
 * fsync, and guaranteed temp-file cleanup on failure.
 */
export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  options?: { createOnly?: boolean },
): void {
  ensurePrivateDir(path.dirname(filePath));
  assertNotSymlink(filePath);
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    fs.writeSync(fd, serialized, 0, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (options?.createOnly) {
      // Publish the completed file only if the destination is still absent.
      fs.linkSync(tmpPath, filePath);
      fs.unlinkSync(tmpPath);
    } else {
      fs.renameSync(tmpPath, filePath);
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during cleanup.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error if temp file was never created.
    }
    throw err;
  }
}

export function readJsonIfExists<T>(filePath: string, fallback: T): T {
  assertNotSymlink(filePath);
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return fallback;
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing to read non-regular JSON file: ${filePath}`);
    }
    if (st.size === 0) return fallback;
    if (st.size > MAX_JSON_FILE_BYTES) {
      throw new Error(`JSON state file exceeds ${MAX_JSON_FILE_BYTES} byte limit: ${filePath}`);
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return JSON.parse(buf.subarray(0, offset).toString("utf8")) as T;
  } finally {
    fs.closeSync(fd);
  }
}

export class HeadraceStore {
  readonly homeDir: string;
  readonly poolPath: string;
  readonly observationsPath: string;
  readonly customModelsPath: string;
  readonly authStatePath: string;
  readonly auditPath: string;
  readonly ledgerPath: string;
  readonly runsDir: string;
  readonly swarmsDir: string;
  readonly arenasPath: string;
  readonly recipesPath: string;
  readonly guardrailsPath: string;
  readonly autopilotPath: string;
  readonly profilesPath: string;
  readonly schedulesPath: string;
  readonly notificationsPath: string;
  readonly notificationsStatePath: string;
  readonly hiveDir: string;
  readonly hiveCoordDir: string;
  readonly vaultDir: string;
  readonly locksDir: string;

  constructor(headraceHome?: string) {
    this.homeDir = resolveHeadraceHome(headraceHome);
    this.poolPath = path.join(this.homeDir, "pool.json");
    this.observationsPath = path.join(this.homeDir, "eval-overrides.json");
    this.customModelsPath = path.join(this.homeDir, "models.json");
    this.authStatePath = path.join(this.homeDir, "state", "auth-state.json");
    this.auditPath = path.join(this.homeDir, "state", "audit.ndjson");
    this.ledgerPath = path.join(this.homeDir, "state", "spillover-ledger.ndjson");
    this.runsDir = path.join(this.homeDir, "state", "runs");
    this.swarmsDir = path.join(this.homeDir, "state", "swarms");
    this.arenasPath = path.join(this.homeDir, "state", "arenas.json");
    this.recipesPath = path.join(this.homeDir, "recipes.json");
    this.guardrailsPath = path.join(this.homeDir, "guardrails.json");
    this.autopilotPath = path.join(this.homeDir, "autopilot.json");
    this.profilesPath = path.join(this.homeDir, "profiles.json");
    this.schedulesPath = path.join(this.homeDir, "schedules.json");
    this.notificationsPath = path.join(this.homeDir, "notifications.json");
    this.notificationsStatePath = path.join(this.homeDir, "state", "notifications-state.json");
    this.hiveDir = path.join(this.homeDir, "state", "hive");
    this.hiveCoordDir = path.join(this.homeDir, "state", "hive-coord");
    this.vaultDir = path.join(this.homeDir, "vault", "accounts");
    this.locksDir = path.join(this.homeDir, "vault", "locks");
  }

  initDirs(): void {
    ensurePrivateDir(this.homeDir);
    ensurePrivateDir(path.join(this.homeDir, "state"));
    ensurePrivateDir(this.runsDir);
    ensurePrivateDir(this.swarmsDir);
    ensurePrivateDir(this.hiveDir);
    ensurePrivateDir(this.hiveCoordDir);
    ensurePrivateDir(path.join(this.homeDir, "run"));
    ensurePrivateDir(path.join(this.homeDir, "vault"));
    ensurePrivateDir(this.vaultDir);
    ensurePrivateDir(this.locksDir);
    ensurePrivateDir(path.join(this.homeDir, "artifacts"));
  }

  loadPool(): AccountRecord[] {
    assertNotSymlink(this.homeDir);
    return readJsonIfExists<AccountRecord[]>(this.poolPath, []);
  }

  savePool(accounts: AccountRecord[], options?: { createOnly?: boolean }): void {
    this.initDirs();
    writeJsonAtomic(this.poolPath, accounts, options);
  }

  loadObservations(): EmpiricalObservation[] {
    assertNotSymlink(this.homeDir);
    return readJsonIfExists<EmpiricalObservation[]>(this.observationsPath, []);
  }

  saveObservations(observations: EmpiricalObservation[]): void {
    this.initDirs();
    writeJsonAtomic(this.observationsPath, observations);
  }

  /**
   * Concurrency-safe, symlink-checked append/merge of one or more empirical
   * calibration observations into `eval-overrides.json` under the shared
   * `eval-observations` vault lock.
   */
  async appendObservation(
    observationOrBatch: EmpiricalObservation | readonly EmpiricalObservation[],
    options?: VaultLockOptions,
  ): Promise<EmpiricalObservation[]> {
    const incomingList = Array.isArray(observationOrBatch)
      ? observationOrBatch
      : [observationOrBatch];
    const normalized = incomingList.map((item) => normalizeEmpiricalObservationInput(item));

    // Pre-lock symlink checks (fail closed before initializing or locking)
    assertNotSymlink(this.homeDir);
    assertNotSymlink(this.locksDir);
    assertNotSymlink(this.observationsPath);

    if (normalized.length === 0) {
      return this.loadObservations();
    }

    this.initDirs();
    return withVaultLock(
      this.locksDir,
      EVAL_OBSERVATIONS_LOCK_KEY,
      async () => {
        // In-lock TOCTOU re-checks
        assertNotSymlink(this.homeDir);
        assertNotSymlink(this.observationsPath);

        let rawExisting: unknown;
        try {
          rawExisting = readJsonIfExists<unknown>(this.observationsPath, []);
        } catch (err) {
          if (err instanceof SyntaxError) {
            rawExisting = [];
          } else {
            throw err;
          }
        }
        const current: EmpiricalObservation[] = Array.isArray(rawExisting)
          ? (rawExisting as EmpiricalObservation[]).filter(
              (item): item is EmpiricalObservation =>
                Boolean(item) && typeof item === "object" && !Array.isArray(item),
            )
          : [];

        const next = current.map((o) => ({ ...o }));
        for (const inc of normalized) {
          const matchIdx = next.findIndex(
            (existing) =>
              existing.modelId === inc.modelId &&
              existing.taskClass === inc.taskClass &&
              (existing.workspaceId ?? "") === (inc.workspaceId ?? ""),
          );
          const existingEntry = matchIdx >= 0 ? next[matchIdx] : undefined;
          if (existingEntry) {
            next[matchIdx] = mergeObservationEntry(existingEntry, inc);
          } else {
            next.push(inc);
          }
        }

        const bounded =
          next.length > MAX_EMPIRICAL_OBSERVATIONS
            ? next.slice(next.length - MAX_EMPIRICAL_OBSERVATIONS)
            : next;
        writeJsonAtomic(this.observationsPath, bounded);
        return bounded;
      },
      options,
    );
  }

  loadAuthState(): PersistedAuthState | null {
    assertNotSymlink(this.homeDir);
    assertNotSymlink(path.join(this.homeDir, "state"));
    let raw: PersistedAuthState | null;
    try {
      raw = readJsonIfExists<PersistedAuthState | null>(this.authStatePath, null);
    } catch (err) {
      // Recover cleanly from truncated/corrupt JSON while still surfacing symlink/FIFO/permission faults.
      if (err instanceof SyntaxError) {
        return null;
      }
      throw err;
    }
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      raw.schemaVersion !== 1 ||
      !raw.accounts ||
      typeof raw.accounts !== "object" ||
      Array.isArray(raw.accounts)
    ) {
      return null;
    }
    return raw;
  }

  saveAuthState(state: PersistedAuthState): void {
    this.initDirs();
    assertNotSymlink(this.homeDir);
    assertNotSymlink(path.join(this.homeDir, "state"));
    writeJsonAtomic(this.authStatePath, state);
  }

  /**
   * Loads optional user-overridable model specs and benchmark priors from
   * `$HEADRACE_HOME/models.json`. Safely ignores malformed entries and prototype keys.
   */
  loadCustomModels(): CustomModelCatalogConfig {
    let raw: unknown;
    try {
      assertNotSymlink(this.homeDir);
      raw = readJsonIfExists<unknown>(this.customModelsPath, null);
    } catch {
      return {};
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {};
    }
    const obj = raw as Record<string, unknown>;
    const models: Record<string, ModelSpec> = Object.create(null);
    const benchmarkPriors: Record<string, Partial<Record<TaskClass, number>>> = Object.create(null);

    if (obj.models && typeof obj.models === "object" && !Array.isArray(obj.models)) {
      const rawModels = obj.models as Record<string, unknown>;
      for (const key of Object.keys(rawModels)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        const spec = rawModels[key];
        if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
        const s = spec as Partial<ModelSpec>;
        if (
          typeof s.id === "string" &&
          typeof s.displayName === "string" &&
          typeof s.provider === "string" &&
          VALID_CUSTOM_PROVIDERS.has(s.provider) &&
          typeof s.family === "string" &&
          VALID_CUSTOM_FAMILIES.has(s.family) &&
          typeof s.contextWindow === "number" &&
          Number.isFinite(s.contextWindow) &&
          s.contextWindow > 0 &&
          Array.isArray(s.capabilities) &&
          typeof s.paygBlendedCostPer1M === "number" &&
          Number.isFinite(s.paygBlendedCostPer1M) &&
          s.paygBlendedCostPer1M >= 0
        ) {
          const latencyTier =
            s.latencyTier === 1 ||
            s.latencyTier === 2 ||
            s.latencyTier === 3 ||
            s.latencyTier === 4 ||
            s.latencyTier === 5
              ? s.latencyTier
              : 3;
          models[key] = {
            id: s.id,
            displayName: s.displayName,
            provider: s.provider,
            family: s.family,
            contextWindow: Math.floor(s.contextWindow),
            capabilities: s.capabilities.filter(
              (c): c is ModelSpec["capabilities"][number] => typeof c === "string",
            ),
            paygBlendedCostPer1M: s.paygBlendedCostPer1M,
            latencyTier,
          };
        }
      }
    }

    if (
      obj.benchmarkPriors &&
      typeof obj.benchmarkPriors === "object" &&
      !Array.isArray(obj.benchmarkPriors)
    ) {
      const rawPriors = obj.benchmarkPriors as Record<string, unknown>;
      for (const modelKey of Object.keys(rawPriors)) {
        if (modelKey === "__proto__" || modelKey === "constructor" || modelKey === "prototype") {
          continue;
        }
        const classMap = rawPriors[modelKey];
        if (!classMap || typeof classMap !== "object" || Array.isArray(classMap)) continue;
        const cleaned: Partial<Record<TaskClass, number>> = Object.create(null);
        for (const tc of Object.keys(classMap)) {
          if (tc === "__proto__" || tc === "constructor" || tc === "prototype") continue;
          const score = (classMap as Record<string, unknown>)[tc];
          if (typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 1) {
            cleaned[tc as TaskClass] = score;
          }
        }
        if (Object.keys(cleaned).length > 0) {
          benchmarkPriors[modelKey] = cleaned;
        }
      }
    }

    return {
      ...(Object.keys(models).length > 0 ? { models } : {}),
      ...(Object.keys(benchmarkPriors).length > 0 ? { benchmarkPriors } : {}),
    };
  }

  appendAudit(entry: AuditEntry): void {
    this.initDirs();
    appendNdjsonPrivate(this.auditPath, entry);
  }

  /**
   * Reads up to the last 512 KiB of `audit.ndjson` (bounded memory) and safely
   * skips any truncated or malformed JSON lines rather than throwing.
   */
  readRecentAudit(limit = 50): AuditEntry[] {
    return readBoundedNdjsonTail<AuditEntry>(
      this.auditPath,
      MAX_AUDIT_TAIL_BYTES,
      Math.min(limit, 500),
      (item): item is AuditEntry =>
        Boolean(item && typeof item === "object" && typeof (item as AuditEntry).kind === "string"),
    );
  }

  appendLedgerEntry(entry: SpilloverLedgerEntry): void {
    this.initDirs();
    appendNdjsonPrivate(this.ledgerPath, entry);
  }

  /**
   * Streams raw NDJSON lines from the spillover ledger using `O_NOFOLLOW | O_NONBLOCK`
   * so independent auditors can detect non-regular files, oversized lines, and corrupt JSON.
   */
  *iterateRawLedgerLines(): Generator<
    | { kind: "line"; lineNumber: number; text: string }
    | { kind: "oversized"; lineNumber: number }
    | { kind: "non_regular_file" }
  > {
    assertNotSymlink(this.ledgerPath);
    let fd: number;
    try {
      fd = fs.openSync(
        this.ledgerPath,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    try {
      if (!fs.fstatSync(fd).isFile()) {
        yield { kind: "non_regular_file" };
        return;
      }
      const chunk = Buffer.alloc(64 * 1024);
      const decoder = new StringDecoder("utf8");
      let carry = "";
      let skippingOversizedLine = false;
      let position = 0;
      let lineNumber = 0;
      while (true) {
        const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, position);
        if (bytesRead <= 0) break;
        position += bytesRead;
        carry += decoder.write(chunk.subarray(0, bytesRead));
        const lines = carry.split("\n");
        carry = lines.pop() ?? "";
        for (const line of lines) {
          lineNumber += 1;
          if (skippingOversizedLine) {
            skippingOversizedLine = false;
            yield { kind: "oversized", lineNumber };
            continue;
          }
          if (line.length > MAX_LEDGER_LINE_CHARS) {
            yield { kind: "oversized", lineNumber };
            continue;
          }
          if (line.trim().length > 0) {
            yield { kind: "line", lineNumber, text: line };
          }
        }
        if (carry.length > MAX_LEDGER_LINE_CHARS) {
          carry = "";
          skippingOversizedLine = true;
        }
      }
      carry += decoder.end();
      if (skippingOversizedLine || carry.length > MAX_LEDGER_LINE_CHARS) {
        lineNumber += 1;
        yield { kind: "oversized", lineNumber };
      } else if (carry.trim().length > 0) {
        lineNumber += 1;
        yield { kind: "line", lineNumber, text: carry };
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Streams every valid ledger entry from the start of the file in bounded chunks (constant
   * memory), for whole-history aggregation such as savings totals.
   */
  *iterateLedgerEntries(): Generator<SpilloverLedgerEntry> {
    assertNotSymlink(this.ledgerPath);
    let fd: number;
    try {
      fd = fs.openSync(this.ledgerPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    try {
      if (!fs.fstatSync(fd).isFile()) return;
      const chunk = Buffer.alloc(64 * 1024);
      // StringDecoder keeps multi-byte UTF-8 sequences split across chunk boundaries intact.
      const decoder = new StringDecoder("utf8");
      let carry = "";
      let skippingOversizedLine = false;
      let position = 0;
      while (true) {
        const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, position);
        if (bytesRead <= 0) break;
        position += bytesRead;
        carry += decoder.write(chunk.subarray(0, bytesRead));
        const lines = carry.split("\n");
        carry = lines.pop() ?? "";
        for (const line of lines) {
          if (skippingOversizedLine) {
            // This newline ends a previously dropped oversized line; resume after it.
            skippingOversizedLine = false;
            continue;
          }
          const entry = parseLedgerLine(line);
          if (entry) yield entry;
        }
        if (carry.length > MAX_LEDGER_LINE_CHARS) {
          // A runaway line with no newline is corrupt; drop it rather than buffer it all.
          carry = "";
          skippingOversizedLine = true;
        }
      }
      carry += decoder.end();
      if (!skippingOversizedLine) {
        const tail = parseLedgerLine(carry);
        if (tail) yield tail;
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Current ledger size and file identity (`dev:ino`), or size 0 if it does not exist. */
  ledgerFileInfo(): { size: number; identity: string } {
    try {
      const st = fs.lstatSync(this.ledgerPath);
      return st.isFile()
        ? { size: st.size, identity: `${st.dev}:${st.ino}` }
        : { size: 0, identity: "" };
    } catch {
      return { size: 0, identity: "" };
    }
  }

  /**
   * Reads complete ledger lines starting at byte `offset`, calling `onEntry` for each valid
   * entry, and returns the byte offset just after the last complete line. A trailing partial
   * line is left for the next call; a runaway line longer than the line cap is skipped.
   */
  scanLedgerFrom(
    cursor: { offset: number; skipping?: boolean },
    onEntry: (entry: SpilloverLedgerEntry) => void,
  ): { offset: number; skipping: boolean } {
    const offset = cursor.offset;
    assertNotSymlink(this.ledgerPath);
    let fd: number;
    try {
      fd = fs.openSync(this.ledgerPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { offset, skipping: cursor.skipping === true };
      }
      throw err;
    }
    try {
      if (!fs.fstatSync(fd).isFile()) return { offset, skipping: cursor.skipping === true };
      const chunk = Buffer.alloc(64 * 1024);
      let committed = Math.max(0, offset); // byte offset after the last fully handled line
      let pending: Buffer = Buffer.alloc(0); // bytes of the current incomplete line
      let readPos = committed;
      // Carried across calls: a dropped oversized line may end in a later append.
      let skipping = cursor.skipping === true;
      while (true) {
        const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, readPos);
        if (bytesRead <= 0) break;
        readPos += bytesRead;
        let data = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
        let nl = data.indexOf(0x0a);
        while (nl >= 0) {
          const lineBytes = data.subarray(0, nl);
          if (skipping) {
            skipping = false;
          } else {
            // A complete line is valid UTF-8 on its own: "\n" never occurs inside a multi-byte sequence.
            const entry = parseLedgerLine(lineBytes.toString("utf8"));
            if (entry) onEntry(entry);
          }
          committed += nl + 1;
          data = data.subarray(nl + 1);
          nl = data.indexOf(0x0a);
        }
        if (data.length > MAX_LEDGER_LINE_CHARS) {
          committed += data.length;
          pending = Buffer.alloc(0);
          skipping = true;
        } else {
          pending = Buffer.from(data);
        }
      }
      return { offset: committed, skipping };
    } finally {
      fs.closeSync(fd);
    }
  }

  readLedgerEntries(limit = 500): SpilloverLedgerEntry[] {
    return readBoundedNdjsonTail<SpilloverLedgerEntry>(
      this.ledgerPath,
      MAX_LEDGER_TAIL_BYTES,
      limit,
      (item): item is SpilloverLedgerEntry =>
        Boolean(
          item &&
            typeof item === "object" &&
            typeof (item as SpilloverLedgerEntry).accountId === "string" &&
            typeof (item as SpilloverLedgerEntry).totalTokens === "number",
        ),
    );
  }

  saveDagRun(run: PersistedDagRun): void {
    this.initDirs();
    const safeId = assertSafeRunId(run.runId);
    const runPath = path.join(this.runsDir, `${safeId}.json`);
    writeJsonAtomic(runPath, { ...run, runId: safeId });
  }

  loadDagRun(runId: string): PersistedDagRun | null {
    const safeId = assertSafeRunId(runId);
    const runPath = path.join(this.runsDir, `${safeId}.json`);
    const loaded = readJsonIfExists<PersistedDagRun | null>(runPath, null);
    if (!loaded || loaded.schemaVersion !== 1 || typeof loaded.runId !== "string") {
      return null;
    }
    return loaded;
  }

  listDagRuns(limit = 50): PersistedDagRun[] {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    assertNotSymlink(this.runsDir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.runsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const runs: PersistedDagRun[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }
      const runId = entry.name.slice(0, -".json".length);
      try {
        const run = this.loadDagRun(runId);
        if (run) runs.push(run);
      } catch {
        // Skip invalid or symlinked run files cleanly.
      }
    }

    runs.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return runs.slice(0, safeLimit);
  }

  saveSwarmRun(run: SwarmRunRecord): void {
    this.initDirs();
    const safeId = assertSafeRunId(run.swarmId);
    const swarmPath = path.join(this.swarmsDir, `${safeId}.json`);
    writeJsonAtomic(swarmPath, { ...run, swarmId: safeId });
  }

  loadSwarmRun(swarmId: string): SwarmRunRecord | null {
    const safeId = assertSafeRunId(swarmId);
    const swarmPath = path.join(this.swarmsDir, `${safeId}.json`);
    const loaded = readJsonIfExists<SwarmRunRecord | null>(swarmPath, null);
    if (!loaded || loaded.schemaVersion !== 1 || typeof loaded.swarmId !== "string") {
      return null;
    }
    return loaded;
  }

  listSwarmRuns(limit = 50): SwarmRunRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    assertNotSymlink(this.swarmsDir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.swarmsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const runs: SwarmRunRecord[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }
      const swarmId = entry.name.slice(0, -".json".length);
      try {
        const run = this.loadSwarmRun(swarmId);
        if (run) runs.push(run);
      } catch {
        // Skip invalid or symlinked swarm run files cleanly.
      }
    }

    runs.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return runs.slice(0, safeLimit);
  }

  /**
   * Lists persisted Cross-Model Arena runs from `$HEADRACE_HOME/state/arenas.json`
   * (the canonical file written by `arenaService.ts`), newest first, bounded to 1..200.
   * Recovers cleanly from truncated/corrupt JSON while surfacing symlink/FIFO errors.
   */
  listArenaRuns(limit = 50): ArenaRunRecord[] {
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 200));
    assertNotSymlink(this.homeDir);
    assertNotSymlink(path.dirname(this.arenasPath));
    let raw: unknown;
    try {
      raw = readJsonIfExists<unknown>(this.arenasPath, null);
    } catch (err) {
      if (err instanceof SyntaxError) return [];
      throw err;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const obj = raw as { schemaVersion?: unknown; runs?: unknown };
    if (obj.schemaVersion !== 1 || !Array.isArray(obj.runs)) return [];
    const runs = obj.runs.filter((r): r is ArenaRunRecord =>
      Boolean(
        r &&
          typeof r === "object" &&
          !Array.isArray(r) &&
          (r as ArenaRunRecord).schemaVersion === 1 &&
          typeof (r as ArenaRunRecord).arenaId === "string" &&
          Array.isArray((r as ArenaRunRecord).contestants),
      ),
    );
    runs.sort(
      (a, b) => Date.parse(b.completedAt || b.createdAt) - Date.parse(a.completedAt || a.createdAt),
    );
    return runs.slice(0, safeLimit);
  }

  /**
   * Loads a single persisted Arena run by strict validated `arenaId` from `$HEADRACE_HOME/state/arenas.json`.
   */
  loadArenaRun(arenaId: string): ArenaRunRecord | null {
    const trimmed = typeof arenaId === "string" ? arenaId.trim() : "";
    if (
      !trimmed ||
      trimmed === "." ||
      trimmed === ".." ||
      trimmed === "__proto__" ||
      trimmed === "constructor" ||
      trimmed === "prototype" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(trimmed)
    ) {
      throw new Error(`Invalid arenaId '${arenaId}'.`);
    }
    const runs = this.listArenaRuns(200);
    return runs.find((r) => r.arenaId === trimmed) ?? null;
  }
}

/**
 * Generates a realistic 5-account multi-subscription reservoir pool illustrating
 * spillover urgency, conservation, an outage cooldown, and PAYG API fallback.
 */
export function createDemoPool(nowMs = Date.now()): AccountRecord[] {
  const iso = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();

  return [
    {
      id: "codex-pro-2",
      label: "Codex Pro #2 (Expiring Surplus)",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      vaultDir: "codex-pro-2",
      models: ["gpt-5.3-codex", "gpt-5.4", "gpt-5-mini"],
      maxConcurrency: 2,
      activeTasks: 0,
      minPacingMs: 1200,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(0),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 1.0,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(4.5 * HOUR_MS),
          },
          {
            kind: "weekly",
            remainingFraction: 1.0,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(2.75 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-1",
      label: "Claude Max #1 (Conserve)",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      vaultDir: "claude-max-1",
      models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
      maxConcurrency: 2,
      activeTasks: 0,
      minPacingMs: 1200,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.72,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3.2 * HOUR_MS),
          },
          {
            kind: "weekly",
            remainingFraction: 0.38,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(5.5 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "gemini-pro-1",
      label: "Gemini AI Pro #1 (Multimodal Surplus)",
      provider: "google",
      planName: "google-ai-ultra",
      billingKind: "subscription",
      vaultDir: "gemini-pro-1",
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
      maxConcurrency: 3,
      activeTasks: 0,
      minPacingMs: 800,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt: iso(0),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.95,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(4.1 * HOUR_MS),
          },
          {
            kind: "weekly",
            remainingFraction: 0.92,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(2.15 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "codex-pro-1",
      label: "Codex Pro #1 (Outage Cooldown)",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      vaultDir: "codex-pro-1",
      models: ["gpt-5.3-codex", "gpt-5.4", "gpt-5-mini"],
      maxConcurrency: 2,
      activeTasks: 0,
      minPacingMs: 1200,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      // An outage, not a limit: a spent plan would also take codex-pro-2 out of rotation.
      health: "circuit_open",
      reliabilityScore: 0.95,
      cooldownUntil: iso(0.6 * HOUR_MS),
      lastHealthMessage: "Provider timed out repeatedly; retries in 36m.",
      quota: {
        capturedAt: iso(0),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.9,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3.8 * HOUR_MS),
          },
          {
            kind: "weekly",
            remainingFraction: 0.84,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(6.65 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "enterprise-zdr-1",
      label: "Enterprise API Fallback (Zero Data Retention)",
      provider: "openai",
      planName: "enterprise-api-zdr",
      billingKind: "api_payg",
      models: ["claude-sonnet-4-6", "gpt-5.3-codex", "deepseek-r1"],
      maxConcurrency: 6,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "mock",
        windows: [],
      },
    },
  ];
}
