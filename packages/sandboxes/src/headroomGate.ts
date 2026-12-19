import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type VaultLockHandle, VaultLockTimeoutError, acquireVaultLock } from "@headrace/core";

export const HEADRACE_HEADROOM_HELD_ENV = "HEADRACE_HEADROOM_HELD";

export interface HostHeadroomSnapshot {
  capturedAt: string;
  platform: NodeJS.Platform;
  cpuCount: number;
  loadAvg1m: number;
  totalMemMb: number;
  freeMemMb: number;
  memoryFreePercent: number;
  swapTotalMb?: number;
  swapUsedMb?: number;
  swapUsedPercent?: number;
  diskPath?: string;
  freeDiskGb?: number;
}

export interface HostHeadroomLockOptions {
  /** Directory under `$HEADRACE_HOME/vault/locks` for cross-process heavy-job serialization. */
  lockDir: string;
  /** Logical lock key (hashed into a disjoint `headroom-*` namespace; default `"host-heavy-job"`). */
  lockKey?: string;
  /** Max milliseconds to wait for an active heavy job before deferring (default `0` = non-blocking). */
  waitTimeoutMs?: number;
  /** Stale lock age threshold in ms (default `3_600_000` = 1h; must be >= 1000; dead PIDs reclaim immediately). */
  staleMs?: number;
}

export interface HostHeadroomPolicy {
  /** Minimum free disk space in GiB on `targetPath` volume (default `2`). */
  minFreeDiskGb?: number;
  /** Minimum system-wide free/available memory percentage in [0, 100] (default `15`). */
  minFreeMemPercent?: number;
  /** Optional minimum available memory floor in MiB. */
  minFreeMemMb?: number;
  /** Maximum allowed swap utilization percentage in [0, 100] when swap is present (default `85`). */
  maxSwapUsedPercent?: number;
  /** Optional maximum 1-minute load average per logical CPU core. */
  maxLoadPerCpu?: number;
  /** Directory or file path whose volume free disk space is checked (defaults to `os.tmpdir()`). */
  targetPath?: string;
  /** Optional cross-process serialization lock so heavy sandboxes/renders run one at a time. */
  serializeLock?: HostHeadroomLockOptions;
  /** Ignore inherited `HEADRACE_HEADROOM_HELD` lock-token env var (primarily for isolated tests). */
  ignoreNestedEnv?: boolean;
}

export interface HeadroomEvaluation {
  admitted: boolean;
  reasons: string[];
  snapshot: HostHeadroomSnapshot;
}

export interface HostHeadroomGateContext {
  snapshot: HostHeadroomSnapshot;
  nested: boolean;
  envOverlay: Record<string, string>;
}

export interface HostHeadroomProbeDeps {
  probe?: (targetPath?: string) => HostHeadroomSnapshot;
  nowMs?: () => number;
}

/**
 * Structured, retryable admission deferral thrown when host RAM, swap, disk,
 * CPU load, or the heavy-job serialization lock cannot safely admit a sandbox run.
 */
export class HeadroomDeferredError extends Error {
  readonly code = "host_headroom_deferred" as const;
  readonly retryable = true as const;
  readonly snapshot: HostHeadroomSnapshot;
  readonly reasons: string[];

  constructor(reasons: string[], snapshot: HostHeadroomSnapshot) {
    super(`Host headroom admission deferred: ${reasons.join("; ")}`);
    this.name = "HeadroomDeferredError";
    this.reasons = [...reasons];
    this.snapshot = snapshot;
  }
}

const heldLocksStorage = new AsyncLocalStorage<
  ReadonlyMap<string, { active: boolean; ownerToken: string }>
>();
const LOCK_ENV_ENTRY_REGEX = /^([0-9a-f]{24}):([a-zA-Z0-9-]{8,64})$/;

/**
 * Maps a logical heavy-job key into a disjoint `headroom-*` VaultLock namespace
 * so headroom locks can never collide with auth/pool/hive/dag locks in a shared `locksDir`.
 */
export function buildHeadroomLockKey(rawKey?: string): string {
  const normalized = rawKey?.trim() || "host-heavy-job";
  const safePrefix = normalized.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40) || "default";
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return `headroom-${safePrefix}-${digest}`;
}

function canonicalLockDir(rawDir: string): string {
  const resolved = path.resolve(rawDir);
  const trailing: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      const joined = trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
      return process.platform === "darwin" || process.platform === "win32"
        ? joined.toLowerCase()
        : joined;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return process.platform === "darwin" || process.platform === "win32"
          ? resolved.toLowerCase()
          : resolved;
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

function buildHeadroomLockToken(lockDir: string, namespacedKey: string): string {
  return createHash("sha256")
    .update(`${canonicalLockDir(lockDir)}::${namespacedKey}`)
    .digest("hex")
    .slice(0, 24);
}

function parseHeldEnvEntries(raw: string | undefined): Map<string, string> {
  const entries = new Map<string, string>();
  if (!raw) return entries;
  for (const part of raw.split(",")) {
    const m = LOCK_ENV_ENTRY_REGEX.exec(part.trim());
    if (m?.[1] && m[2]) {
      entries.set(m[1].toLowerCase(), m[2]);
    }
  }
  return entries;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function isLiveLockOwnerOnDisk(
  lockDir: string,
  namespacedKey: string,
  expectedOwnerToken: string,
): boolean {
  const lockPath = path.join(lockDir, `${namespacedKey}.lock`);
  let fd: number;
  try {
    if (!fs.lstatSync(lockDir).isDirectory()) return false;
    fd = fs.openSync(
      lockPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return false;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 4096) return false;
    const buf = Buffer.alloc(st.size);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const parsed = JSON.parse(buf.subarray(0, n).toString("utf8")) as {
      pid?: unknown;
      ownerToken?: unknown;
    };
    return (
      typeof parsed.pid === "number" &&
      typeof parsed.ownerToken === "string" &&
      parsed.ownerToken === expectedOwnerToken &&
      isPidAlive(parsed.pid)
    );
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseUnitToMb(amount: number, unit: string): number {
  switch (unit.toUpperCase()) {
    case "K":
      return amount / 1024;
    case "M":
      return amount;
    case "G":
      return amount * 1024;
    case "T":
      return amount * 1024 * 1024;
    default:
      return amount;
  }
}

/** Parses macOS `sysctl -n vm.swapusage` output into MiB. */
export function parseDarwinSwapUsage(raw: string): {
  swapTotalMb: number;
  swapUsedMb: number;
  swapUsedPercent: number;
} | null {
  const totalMatch = /total\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([KMGT])/i.exec(raw);
  const usedMatch = /used\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([KMGT])/i.exec(raw);
  if (!totalMatch || !usedMatch) return null;
  const totalVal = Number(totalMatch[1]);
  const usedVal = Number(usedMatch[1]);
  if (!Number.isFinite(totalVal) || !Number.isFinite(usedVal) || totalVal < 0 || usedVal < 0) {
    return null;
  }
  const swapTotalMb = round2(parseUnitToMb(totalVal, totalMatch[2] ?? "M"));
  const swapUsedMb = round2(parseUnitToMb(usedVal, usedMatch[2] ?? "M"));
  const swapUsedPercent = swapTotalMb > 0 ? round2((swapUsedMb / swapTotalMb) * 100) : 0;
  return { swapTotalMb, swapUsedMb, swapUsedPercent };
}

/** Parses macOS `memory_pressure -Q` output for system-wide free percentage. */
export function parseDarwinMemoryPressure(raw: string): number | null {
  const m = /System-wide memory free percentage:\s*([0-9]+(?:\.[0-9]+)?)%/i.exec(raw);
  if (!m) return null;
  const pct = Number(m[1]);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  return round2(pct);
}

/** Parses Linux `/proc/meminfo` for available RAM and swap utilization. */
export function parseLinuxMeminfo(raw: string): {
  totalMemMb?: number;
  freeMemMb?: number;
  swapTotalMb?: number;
  swapUsedMb?: number;
  swapUsedPercent?: number;
} {
  const kb = new Map<string, number>();
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_()]+):\s+([0-9]+)\s*kB/i.exec(line);
    if (m?.[1] && m[2]) {
      const n = Number(m[2]);
      if (Number.isFinite(n) && n >= 0) kb.set(m[1], n);
    }
  }
  const totalKb = kb.get("MemTotal");
  const availKb = kb.get("MemAvailable") ?? kb.get("MemFree");
  const swapTotalKb = kb.get("SwapTotal");
  const swapFreeKb = kb.get("SwapFree");
  const out: {
    totalMemMb?: number;
    freeMemMb?: number;
    swapTotalMb?: number;
    swapUsedMb?: number;
    swapUsedPercent?: number;
  } = {};
  if (totalKb !== undefined && totalKb > 0) {
    out.totalMemMb = round2(totalKb / 1024);
  }
  if (availKb !== undefined) {
    out.freeMemMb = round2(availKb / 1024);
  }
  if (swapTotalKb !== undefined && swapFreeKb !== undefined) {
    const usedKb = Math.max(0, swapTotalKb - swapFreeKb);
    out.swapTotalMb = round2(swapTotalKb / 1024);
    out.swapUsedMb = round2(usedKb / 1024);
    out.swapUsedPercent = swapTotalKb > 0 ? round2((usedKb / swapTotalKb) * 100) : 0;
  }
  return out;
}

function resolveExistingAncestor(rawPath: string): string {
  let current = path.resolve(rawPath);
  for (let i = 0; i < 16; i += 1) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return os.tmpdir();
}

function probeFreeDiskGb(targetPath: string): { diskPath: string; freeDiskGb?: number } {
  const existing = resolveExistingAncestor(targetPath);
  try {
    const st = fs.statfsSync(existing);
    const bytes = Number(st.bavail) * Number(st.bsize);
    if (Number.isFinite(bytes) && bytes >= 0) {
      return { diskPath: existing, freeDiskGb: round2(bytes / 1024 ** 3) };
    }
  } catch {
    // Platform or filesystem may not support statfs; leave undefined.
  }
  return { diskPath: existing };
}

/**
 * Probes live host CPU load, memory availability, swap pressure, and free disk
 * space on `targetPath` without mutating host state.
 */
export function probeHostHeadroom(
  targetPath: string = os.tmpdir(),
  nowMs = Date.now(),
): HostHeadroomSnapshot {
  const platform = process.platform;
  const cpuCount = Math.max(1, os.cpus().length);
  const loadAvg1m = round2(os.loadavg()[0] ?? 0);
  let totalMemMb = round2(os.totalmem() / (1024 * 1024));
  let freeMemMb = round2(os.freemem() / (1024 * 1024));
  let memoryFreePercent = totalMemMb > 0 ? round2((freeMemMb / totalMemMb) * 100) : 0;
  let swapTotalMb: number | undefined;
  let swapUsedMb: number | undefined;
  let swapUsedPercent: number | undefined;

  if (platform === "darwin") {
    try {
      const mpRaw = execFileSync("memory_pressure", ["-Q"], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const pct = parseDarwinMemoryPressure(mpRaw);
      if (pct !== null) {
        memoryFreePercent = pct;
        freeMemMb = round2((totalMemMb * pct) / 100);
      }
    } catch {
      // Fall back to os.freemem().
    }
    try {
      const swapRaw = execFileSync("sysctl", ["-n", "vm.swapusage"], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const parsedSwap = parseDarwinSwapUsage(swapRaw);
      if (parsedSwap) {
        swapTotalMb = parsedSwap.swapTotalMb;
        swapUsedMb = parsedSwap.swapUsedMb;
        swapUsedPercent = parsedSwap.swapUsedPercent;
      }
    } catch {
      // Leave swap fields undefined when sysctl is unavailable.
    }
  } else if (platform === "linux") {
    try {
      const raw = fs.readFileSync("/proc/meminfo", "utf8");
      const info = parseLinuxMeminfo(raw);
      if (info.totalMemMb !== undefined) totalMemMb = info.totalMemMb;
      if (info.freeMemMb !== undefined) freeMemMb = info.freeMemMb;
      if (totalMemMb > 0) {
        memoryFreePercent = round2((freeMemMb / totalMemMb) * 100);
      }
      swapTotalMb = info.swapTotalMb;
      swapUsedMb = info.swapUsedMb;
      swapUsedPercent = info.swapUsedPercent;
    } catch {
      // Fall back to os.freemem().
    }
  }

  const disk = probeFreeDiskGb(targetPath);

  return {
    capturedAt: new Date(nowMs).toISOString(),
    platform,
    cpuCount,
    loadAvg1m,
    totalMemMb,
    freeMemMb,
    memoryFreePercent,
    ...(swapTotalMb !== undefined ? { swapTotalMb } : {}),
    ...(swapUsedMb !== undefined ? { swapUsedMb } : {}),
    ...(swapUsedPercent !== undefined ? { swapUsedPercent } : {}),
    diskPath: disk.diskPath,
    ...(disk.freeDiskGb !== undefined ? { freeDiskGb: disk.freeDiskGb } : {}),
  };
}

function validateNonNegativeBound(name: string, value: number | undefined, max?: number): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid HostHeadroomPolicy.${name}: must be a finite non-negative number.`);
  }
  if (max !== undefined && value > max) {
    throw new Error(`Invalid HostHeadroomPolicy.${name}: must be <= ${max}.`);
  }
}

function validateHeadroomPolicyBounds(policy: HostHeadroomPolicy): {
  minFreeDiskGb: number;
  minFreeMemPercent: number;
  maxSwapUsedPercent: number;
  waitTimeoutMs: number;
  staleMs: number;
} {
  const minFreeDiskGb = policy.minFreeDiskGb ?? 2;
  const minFreeMemPercent = policy.minFreeMemPercent ?? 15;
  const maxSwapUsedPercent = policy.maxSwapUsedPercent ?? 85;
  validateNonNegativeBound("minFreeDiskGb", minFreeDiskGb);
  validateNonNegativeBound("minFreeMemPercent", minFreeMemPercent, 100);
  validateNonNegativeBound("minFreeMemMb", policy.minFreeMemMb);
  validateNonNegativeBound("maxSwapUsedPercent", maxSwapUsedPercent, 100);
  validateNonNegativeBound("maxLoadPerCpu", policy.maxLoadPerCpu);

  const waitTimeoutMs = policy.serializeLock?.waitTimeoutMs ?? 0;
  const staleMs = policy.serializeLock?.staleMs ?? 3_600_000;
  if (policy.serializeLock) {
    if (typeof policy.serializeLock.lockDir !== "string" || !policy.serializeLock.lockDir.trim()) {
      throw new Error(
        "Invalid HostHeadroomPolicy.serializeLock.lockDir: must be a non-empty string.",
      );
    }
    if (
      policy.serializeLock.lockKey !== undefined &&
      typeof policy.serializeLock.lockKey !== "string"
    ) {
      throw new Error("Invalid HostHeadroomPolicy.serializeLock.lockKey: must be a string.");
    }
    validateNonNegativeBound("serializeLock.waitTimeoutMs", waitTimeoutMs);
    if (typeof staleMs !== "number" || !Number.isFinite(staleMs) || staleMs < 1_000) {
      throw new Error(
        "Invalid HostHeadroomPolicy.serializeLock.staleMs: must be a finite number >= 1000.",
      );
    }
  }
  return { minFreeDiskGb, minFreeMemPercent, maxSwapUsedPercent, waitTimeoutMs, staleMs };
}

/**
 * Evaluates a `HostHeadroomSnapshot` against policy thresholds and returns an
 * explicit list of violations (empty when admitted).
 */
export function evaluateHostHeadroom(
  snapshot: HostHeadroomSnapshot,
  policy: HostHeadroomPolicy = {},
): HeadroomEvaluation {
  const { minFreeDiskGb, minFreeMemPercent, maxSwapUsedPercent } =
    validateHeadroomPolicyBounds(policy);

  const reasons: string[] = [];

  if (snapshot.freeDiskGb !== undefined && snapshot.freeDiskGb < minFreeDiskGb) {
    reasons.push(
      `freeDiskGb ${snapshot.freeDiskGb.toFixed(2)} GB < min ${minFreeDiskGb} GB (${snapshot.diskPath ?? "volume"})`,
    );
  }
  if (snapshot.memoryFreePercent < minFreeMemPercent) {
    reasons.push(
      `memoryFreePercent ${snapshot.memoryFreePercent.toFixed(1)}% < min ${minFreeMemPercent}%`,
    );
  }
  if (policy.minFreeMemMb !== undefined && snapshot.freeMemMb < policy.minFreeMemMb) {
    reasons.push(`freeMemMb ${snapshot.freeMemMb.toFixed(0)} MiB < min ${policy.minFreeMemMb} MiB`);
  }
  if (
    snapshot.swapTotalMb !== undefined &&
    snapshot.swapTotalMb > 0 &&
    snapshot.swapUsedPercent !== undefined &&
    snapshot.swapUsedPercent > maxSwapUsedPercent
  ) {
    reasons.push(
      `swapUsedPercent ${snapshot.swapUsedPercent.toFixed(1)}% > max ${maxSwapUsedPercent}% (${snapshot.swapUsedMb?.toFixed(0) ?? "?"}/${snapshot.swapTotalMb.toFixed(0)} MiB)`,
    );
  }
  if (policy.maxLoadPerCpu !== undefined) {
    const loadPerCpu = snapshot.loadAvg1m / Math.max(1, snapshot.cpuCount);
    if (loadPerCpu > policy.maxLoadPerCpu) {
      reasons.push(
        `loadPerCpu ${loadPerCpu.toFixed(2)} > max ${policy.maxLoadPerCpu} (1m load ${snapshot.loadAvg1m} across ${snapshot.cpuCount} CPUs)`,
      );
    }
  }

  return {
    admitted: reasons.length === 0,
    reasons,
    snapshot,
  };
}

/**
 * Runs a heavy sandbox or QA workload behind a machine-wide headroom admission
 * gate and optional cross-process serialization lock.
 *
 * Nested invocations inside the same active async context (or child process
 * inheriting a live `HEADRACE_HEADROOM_HELD` `<token>:<ownerToken>` whose lock
 * file on disk still matches `ownerToken`) skip re-acquiring the exact same
 * serialization lock so wrapped commands cannot deadlock, while still enforcing
 * headroom checks and isolating distinct lock keys.
 */
export async function withHostHeadroomGate<T>(
  policy: HostHeadroomPolicy,
  fn: (context: HostHeadroomGateContext) => Promise<T>,
  deps: HostHeadroomProbeDeps = {},
): Promise<T> {
  // Validate all policy and lock bounds before touching locks or host probes.
  const { waitTimeoutMs, staleMs } = validateHeadroomPolicyBounds(policy);
  const probeFn =
    deps.probe ?? ((p?: string) => probeHostHeadroom(p, deps.nowMs?.() ?? Date.now()));

  const inheritedActive = new Map<string, { active: boolean; ownerToken: string }>();
  const storedMap = heldLocksStorage.getStore();
  if (storedMap) {
    for (const [tok, entry] of storedMap.entries()) {
      if (entry.active) {
        inheritedActive.set(tok, entry);
      }
    }
  }
  const inheritedEnv = policy.ignoreNestedEnv
    ? new Map<string, string>()
    : parseHeldEnvEntries(process.env[HEADRACE_HEADROOM_HELD_ENV]);

  let lockHandle: VaultLockHandle | null = null;
  let ownedEntry: { active: boolean; ownerToken: string } | null = null;
  let nested = false;
  const nextHeld = new Map<string, { active: boolean; ownerToken: string }>(inheritedActive);

  if (policy.serializeLock) {
    const lockDir = path.resolve(policy.serializeLock.lockDir);
    const rawKey = policy.serializeLock.lockKey?.trim() || "host-heavy-job";
    const namespacedKey = buildHeadroomLockKey(rawKey);
    const preToken = buildHeadroomLockToken(lockDir, namespacedKey);
    const envOwner = inheritedEnv.get(preToken);

    if (
      inheritedActive.get(preToken)?.active === true ||
      (envOwner !== undefined && isLiveLockOwnerOnDisk(lockDir, namespacedKey, envOwner))
    ) {
      nested = true;
    } else {
      try {
        lockHandle = await acquireVaultLock(lockDir, namespacedKey, {
          timeoutMs: waitTimeoutMs,
          staleMs,
        });
      } catch (err) {
        if (err instanceof VaultLockTimeoutError) {
          const snap = probeFn(policy.targetPath);
          throw new HeadroomDeferredError(
            [`heavy-job serialization lock '${rawKey}' is held by another active workload`],
            snap,
          );
        }
        throw err;
      }
      // Recompute token after acquireVaultLock() ensures lockDir exists canonically on disk.
      const heldToken = buildHeadroomLockToken(lockDir, namespacedKey);
      ownedEntry = { active: true, ownerToken: lockHandle.ownerToken };
      nextHeld.set(heldToken, ownedEntry);
    }
  }

  try {
    const snapshot = probeFn(policy.targetPath);
    const evaluation = evaluateHostHeadroom(snapshot, policy);
    if (!evaluation.admitted) {
      throw new HeadroomDeferredError(evaluation.reasons, snapshot);
    }
    const envEntries: string[] = [];
    for (const [tok, entry] of nextHeld.entries()) {
      if (entry.active) envEntries.push(`${tok}:${entry.ownerToken}`);
    }
    for (const [tok, owner] of inheritedEnv.entries()) {
      if (!nextHeld.has(tok)) envEntries.push(`${tok}:${owner}`);
    }
    const envOverlay: Record<string, string> =
      envEntries.length > 0 ? { [HEADRACE_HEADROOM_HELD_ENV]: envEntries.join(",") } : {};
    const context: HostHeadroomGateContext = {
      snapshot,
      nested,
      envOverlay,
    };
    return await heldLocksStorage.run(nextHeld, () => fn(context));
  } finally {
    if (ownedEntry) {
      ownedEntry.active = false;
    }
    if (lockHandle) {
      try {
        lockHandle.release();
      } catch {
        // Stale PID reclamation cleans up if lock file already vanished.
      }
    }
  }
}
