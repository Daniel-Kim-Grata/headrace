import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface VaultLockOptions {
  /** Max time to wait while contending for an active lock (default 10s). */
  timeoutMs?: number;
  /** Initial retry poll interval in ms (default 25ms). */
  pollIntervalMs?: number;
  /** Lock age after which a lock from a dead or wedged holder may be reclaimed (default 60s). */
  staleMs?: number;
}

/** Thrown when another live holder keeps the account lock past `timeoutMs`. Retryable. */
export class VaultLockTimeoutError extends Error {
  readonly accountId: string;
  readonly timeoutMs: number;
  /** Why the lock could not be taken, when that is known beyond "someone holds it". */
  readonly detail?: string;

  constructor(accountId: string, timeoutMs: number, detail?: string) {
    super(
      `Timed out waiting ${timeoutMs}ms for cross-process vault lock on account '${accountId}'.${detail ? ` ${detail}` : ""}`,
    );
    this.name = "VaultLockTimeoutError";
    this.accountId = accountId;
    this.timeoutMs = timeoutMs;
    if (detail) this.detail = detail;
  }
}

export interface VaultLockHandle {
  lockPath: string;
  ownerToken: string;
  release(): void;
}

/** The contents of a held lock file. */
export interface VaultLockRecord {
  pid: number;
  ownerToken: string;
  acquiredAtMs: number;
}

type LockFileRecord = VaultLockRecord;

const RECLAIM_GUARD_STALE_MS = 5_000;
/** Lock records are one short JSON line; anything larger is not a lock record. */
const MAX_LOCK_FILE_BYTES = 4_096;
/** Safety margin below `staleMs` within which release may bypass a contended guard. */
const RELEASE_FALLBACK_MARGIN_MS = 5_000;
const SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(SYNC_SLEEP_BUF, 0, 0, ms);
  } catch {
    // Fallback if Atomics.wait is disallowed on this thread.
  }
}

function sanitizeAccountId(accountId: string): string {
  const safe = accountId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  if (!safe || safe === "." || safe === "..") {
    throw new Error(`Invalid lock account identifier: '${accountId}'`);
  }
  return safe;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function assertNotSymlink(targetPath: string): void {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Refusing to acquire lock through symlinked path: ${targetPath}; remove the symlink and retry.`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

function readLockRecord(lockPath: string): {
  record: LockFileRecord | null;
  ino?: number;
  mtimeMs?: number;
  /** Set when a regular lock file could not be opened and is therefore never reclaimed. */
  openError?: string;
} {
  try {
    assertNotSymlink(lockPath);
    // O_NONBLOCK so a FIFO planted at the lock path cannot hang the caller; anything that is
    // not a small regular file has no readable record and is left to stale reclamation.
    const fd = fs.openSync(
      lockPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_LOCK_FILE_BYTES) {
        return { record: null, ino: stat.ino, mtimeMs: stat.mtimeMs };
      }
      const raw = fs.readFileSync(fd, "utf8");
      const parsed = JSON.parse(raw) as Partial<LockFileRecord>;
      if (
        typeof parsed.pid === "number" &&
        typeof parsed.ownerToken === "string" &&
        typeof parsed.acquiredAtMs === "number"
      ) {
        return {
          record: {
            pid: parsed.pid,
            ownerToken: parsed.ownerToken,
            acquiredAtMs: parsed.acquiredAtMs,
          },
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
        };
      }
      return { record: null, ino: stat.ino, mtimeMs: stat.mtimeMs };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { record: null };
    }
    try {
      const stat = fs.lstatSync(lockPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to inspect symlinked lock path: ${lockPath}`);
      }
      if (stat.isFile() && typeof code === "string" && code !== "ELOOP") {
        // A regular lock file that cannot be opened or read (EAGAIN from the non-blocking open
        // while another process holds a lease on it, fd exhaustion, a lock owned by another
        // user, a stale NFS handle, ...) says nothing about whether its holder is alive:
        // report it without mtime so it is never reclaimed. Only unparseable content (no errno)
        // and non-regular files count as unreadable records.
        return { record: null, ino: stat.ino, openError: code };
      }
      return { record: null, ino: stat.ino, mtimeMs: stat.mtimeMs };
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException).code === "ENOENT") {
        return { record: null };
      }
      throw statErr;
    }
  }
}

/**
 * Acquires a short-lived exclusive 0-byte guard lock around lockfile deletion so two
 * processes cannot race on stale reclamation or release and unlink a successor's lock.
 * Tracks the created guard inode so a slow holder can never unlink a successor's guard.
 */
function withReclaimGuard<T>(
  lockPath: string,
  fn: () => T,
): { acquired: true; value: T } | { acquired: false; enospc?: boolean } {
  const guardPath = `${lockPath}.guard`;
  assertNotSymlink(guardPath);
  const createFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let guardIno: number | undefined;
  try {
    const fd = fs.openSync(guardPath, createFlags, 0o600);
    try {
      guardIno = fs.fstatSync(fd).ino;
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOSPC" || code === "EROFS") {
      return { acquired: false, enospc: true };
    }
    if (code !== "EEXIST") {
      throw err;
    }
    // Reclaim an abandoned guard lock only if its observed inode is older than RECLAIM_GUARD_STALE_MS
    try {
      const stat = fs.lstatSync(guardPath);
      if (!stat.isSymbolicLink() && Date.now() - stat.mtimeMs >= RECLAIM_GUARD_STALE_MS) {
        const recheck = fs.lstatSync(guardPath);
        if (recheck.isDirectory()) {
          throw new Error(
            `Lock guard path ${guardPath} is a directory, not a guard file; remove it and retry.`,
          );
        }
        if (
          !recheck.isSymbolicLink() &&
          recheck.ino === stat.ino &&
          recheck.mtimeMs === stat.mtimeMs
        ) {
          fs.unlinkSync(guardPath);
        }
      }
    } catch (unlinkErr) {
      if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") {
        throw unlinkErr;
      }
    }
    return { acquired: false };
  }

  try {
    return { acquired: true, value: fn() };
  } finally {
    if (guardIno !== undefined) {
      try {
        const current = fs.lstatSync(guardPath);
        if (!current.isSymbolicLink() && current.ino === guardIno) {
          fs.unlinkSync(guardPath);
        }
      } catch {
        // Ignore if guard already removed.
      }
    }
  }
}

/**
 * Writes a lock record atomically via tmpfile + fsync + hard-link (`linkSync`)
 * so readers never see a partially written or empty lockfile and ENOSPC leaves no orphan.
 */
function tryCreateAtomicLockFile(lockPath: string, record: LockFileRecord): boolean {
  const tmpPath = `${lockPath}.tmp.${process.pid}.${randomUUID()}`;
  const createFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, createFlags, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    fs.writeSync(fd, `${JSON.stringify(record)}\n`, 0, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    fs.linkSync(tmpPath, lockPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return false;
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error.
    }
  }
}

/**
 * Cross-process exclusive advisory lockfile using atomic link creation, O_NOFOLLOW,
 * owner-token verification, and guarded stale-lock reclamation.
 */
export async function acquireVaultLock(
  lockDir: string,
  accountId: string,
  options: VaultLockOptions = {},
): Promise<VaultLockHandle> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const pollIntervalMs = Math.max(5, options.pollIntervalMs ?? 25);
  const staleMs = options.staleMs ?? 60_000;

  assertNotSymlink(lockDir);
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  assertNotSymlink(lockDir);

  const safeId = sanitizeAccountId(accountId);
  const lockPath = path.join(lockDir, `${safeId}.lock`);
  const ownerToken = randomUUID();
  const deadline = Date.now() + timeoutMs;
  // Consecutive polls that found the lock file present but impossible to open; a single
  // transient failure on the last poll must not be reported as a permanent condition.
  let openErrorStreak = 0;
  let reclaimRetries = 0;

  while (true) {
    assertNotSymlink(lockPath);
    const acquiredAtMs = Date.now();
    const created = tryCreateAtomicLockFile(lockPath, {
      pid: process.pid,
      ownerToken,
      acquiredAtMs,
    });

    if (created) {
      let released = false;
      return {
        lockPath,
        ownerToken,
        release() {
          if (released) return;
          released = true;
          const tryReleaseOnce = () => {
            const inspected = readLockRecord(lockPath);
            if (inspected.record && inspected.record.ownerToken === ownerToken) {
              try {
                fs.unlinkSync(lockPath);
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                  throw err;
                }
              }
            }
          };
          // Serialize unlink behind reclaim guard with brief contention retries so a slow
          // holder never races a reclaimer and unlinks a successor's lock.
          for (let attempt = 0; attempt < 15; attempt += 1) {
            const guarded = withReclaimGuard(lockPath, () => {
              tryReleaseOnce();
              return true;
            });
            if (guarded.acquired) {
              return;
            }
            if (guarded.enospc) {
              // Disk full / read-only FS: fall back to direct owner-verified unlink so lock isn't leaked.
              tryReleaseOnce();
              return;
            }
            // If our lock is already gone or replaced, stop retrying.
            const check = readLockRecord(lockPath);
            if (!check.record || check.record.ownerToken !== ownerToken) {
              return;
            }
            sleepSyncMs(5);
          }
          // The guard stayed contended (orphaned by a crashed process, or held across an
          // I/O stall). Reclaimers only target locks that are older than `staleMs` or whose
          // holder PID is dead; we are alive, so while our lock is still comfortably inside
          // `staleMs` no reclaimer can be replacing it and an owner-verified unlink cannot
          // remove a successor's lock. Past that window, leave it for stale reclamation
          // rather than risk racing a reclaimer.
          const fallbackWindowMs = staleMs - Math.min(RELEASE_FALLBACK_MARGIN_MS, staleMs / 2);
          if (Date.now() - acquiredAtMs < fallbackWindowMs) {
            tryReleaseOnce();
          }
        },
      };
    }

    const inspected = readLockRecord(lockPath);
    openErrorStreak = inspected.openError ? openErrorStreak + 1 : 0;
    const now = Date.now();
    let isStale = false;
    if (inspected.record) {
      const ageMs = now - inspected.record.acquiredAtMs;
      if (
        ageMs >= staleMs ||
        (inspected.record.pid !== process.pid && !isPidAlive(inspected.record.pid))
      ) {
        isStale = true;
      }
    } else if (inspected.mtimeMs !== undefined && now - inspected.mtimeMs >= 1_000) {
      isStale = true;
    }

    if (isStale) {
      const targetToken = inspected.record?.ownerToken;
      const targetIno = inspected.ino;
      let unlinkedStale = false;
      withReclaimGuard(lockPath, () => {
        const recheck = readLockRecord(lockPath);
        const matchesObserved =
          targetToken !== undefined
            ? recheck.record?.ownerToken === targetToken
            : recheck.record === null &&
              targetIno !== undefined &&
              recheck.ino === targetIno &&
              recheck.mtimeMs !== undefined &&
              recheck.mtimeMs === inspected.mtimeMs;
        if (matchesObserved) {
          try {
            fs.unlinkSync(lockPath);
            unlinkedStale = true;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === "ENOENT") return;
            if (code === "EPERM" || code === "EISDIR") {
              let isDir = false;
              try {
                isDir = fs.lstatSync(lockPath).isDirectory();
              } catch {
                // Fall through to the original error.
              }
              if (isDir) {
                throw new Error(
                  `Lock path ${lockPath} is a directory, not a lock file; remove it and retry.`,
                );
              }
            }
            throw err;
          }
        }
      });
      if (unlinkedStale && reclaimRetries < 2) {
        reclaimRetries += 1;
        continue;
      }
    }

    if (Date.now() >= deadline) {
      throw new VaultLockTimeoutError(
        accountId,
        timeoutMs,
        inspected.openError && openErrorStreak >= 3
          ? `The lock file ${lockPath} exists but cannot be opened (${inspected.openError}); if no process holds it (for example it belongs to another OS user or a removed mount), remove it by hand.`
          : undefined,
      );
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
}

export async function withVaultLock<T>(
  lockDir: string,
  accountId: string,
  fn: () => Promise<T>,
  options?: VaultLockOptions,
): Promise<T> {
  const handle = await acquireVaultLock(lockDir, accountId, options);
  try {
    return await fn();
  } finally {
    handle.release();
  }
}

/**
 * Reads the record of an existing lock without taking or changing it (no symlink following,
 * never blocks on special files, only small regular files). Undefined if absent or unreadable.
 */
export function peekVaultLockRecord(
  lockDir: string,
  accountId: string,
): VaultLockRecord | undefined {
  try {
    const lockPath = path.join(lockDir, `${sanitizeAccountId(accountId)}.lock`);
    return readLockRecord(lockPath).record ?? undefined;
  } catch {
    return undefined;
  }
}

/** Outcome of {@link reclaimVaultLockIf}. */
export type VaultLockReclaimResult = "absent" | "unreadable" | "kept" | "reclaimed" | "replaced";

/**
 * Removes an existing lock only if `shouldReclaim` approves its current record, for callers that
 * can prove the holder is gone by means vaultLock does not know about. `shouldReclaim` runs
 * outside the reclaim guard (it may be slow); the unlink itself happens under the same guard
 * that stale reclamation and release use, and only if the lock still carries the exact owner
 * token that was approved, so a successor's lock is not removed (as with stale reclamation,
 * this assumes no guard holder stalls past the guard's 5s staleness).
 *
 * - `absent`: there was no lock.
 * - `unreadable`: the lock file has no parseable record. It is left to {@link acquireVaultLock},
 *   which removes unparseable or non-regular files once they are 1s old but never a regular
 *   file it cannot open or read (that may be a live holder's).
 * - `kept`: `shouldReclaim` declined; the lock is untouched.
 * - `reclaimed`: the approved lock was removed.
 * - `replaced`: the approved lock was already gone or replaced by another holder; untouched.
 *
 * Throws if the lock path is a symlink or the guard stays contended.
 */
export function reclaimVaultLockIf(
  lockDir: string,
  accountId: string,
  shouldReclaim: (record: VaultLockRecord) => boolean,
): VaultLockReclaimResult {
  const lockPath = path.join(lockDir, `${sanitizeAccountId(accountId)}.lock`);
  assertNotSymlink(lockDir);
  const inspected = readLockRecord(lockPath);
  if (!inspected.record) {
    return inspected.ino === undefined ? "absent" : "unreadable";
  }
  const approved = inspected.record;
  if (!shouldReclaim(approved)) return "kept";

  // Wait out a guard abandoned by a crashed process: guards older than RECLAIM_GUARD_STALE_MS
  // are reclaimed by withReclaimGuard itself.
  const deadline = Date.now() + RECLAIM_GUARD_STALE_MS + 2_000;
  while (Date.now() < deadline) {
    const guarded = withReclaimGuard(lockPath, (): VaultLockReclaimResult => {
      const recheck = readLockRecord(lockPath);
      if (recheck.record?.ownerToken !== approved.ownerToken || recheck.ino !== inspected.ino) {
        return "replaced";
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return "replaced";
        throw err;
      }
      return "reclaimed";
    });
    if (guarded.acquired) return guarded.value;
    if (guarded.enospc) {
      throw new Error(`Cannot take the reclaim guard for ${lockPath} (disk full or read-only).`);
    }
    sleepSyncMs(10);
  }
  throw new Error(`The reclaim guard for ${lockPath} stayed contended; try again.`);
}
