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

export interface VaultLockHandle {
  lockPath: string;
  ownerToken: string;
  release(): void;
}

interface LockFileRecord {
  pid: number;
  ownerToken: string;
  acquiredAtMs: number;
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
      throw new Error(`Refusing to acquire lock through symlinked path: ${targetPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

function readLockRecord(lockPath: string): LockFileRecord | null {
  try {
    assertNotSymlink(lockPath);
    const fd = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const raw = fs.readFileSync(fd, "utf8");
      const parsed = JSON.parse(raw) as Partial<LockFileRecord>;
      if (
        typeof parsed.pid === "number" &&
        typeof parsed.ownerToken === "string" &&
        typeof parsed.acquiredAtMs === "number"
      ) {
        return {
          pid: parsed.pid,
          ownerToken: parsed.ownerToken,
          acquiredAtMs: parsed.acquiredAtMs,
        };
      }
      return null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Cross-process exclusive advisory lockfile using O_CREAT | O_EXCL | O_NOFOLLOW.
 *
 * Ensures multiple Headrace CLI processes or background daemons never execute
 * concurrent OAuth refreshes against the same account credential vault.
 * Ownership is verified via a unique random token before release so a timed-out
 * holder can never accidentally unlink a successor's lock.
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
  const createFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  while (true) {
    assertNotSymlink(lockPath);
    try {
      const fd = fs.openSync(lockPath, createFlags, 0o600);
      try {
        try {
          fs.fchmodSync(fd, 0o600);
        } catch {
          // Ignore on filesystems without POSIX fchmod.
        }
        const record: LockFileRecord = {
          pid: process.pid,
          ownerToken,
          acquiredAtMs: Date.now(),
        };
        fs.writeSync(fd, `${JSON.stringify(record)}\n`, 0, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      return {
        lockPath,
        ownerToken,
        release() {
          if (released) return;
          released = true;
          const current = readLockRecord(lockPath);
          if (current && current.ownerToken === ownerToken) {
            try {
              fs.unlinkSync(lockPath);
            } catch {
              // Ignore if already removed.
            }
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }

      // Check whether the existing lock is stale (dead holder or past staleMs).
      const existing = readLockRecord(lockPath);
      const now = Date.now();
      let isStale = false;
      if (existing) {
        const ageMs = now - existing.acquiredAtMs;
        if (ageMs >= staleMs || (existing.pid !== process.pid && !isPidAlive(existing.pid))) {
          isStale = true;
        }
      } else {
        // Corrupt/unreadable lockfile older than 1s can be reclaimed.
        try {
          const stat = fs.lstatSync(lockPath);
          if (!stat.isSymbolicLink() && now - stat.mtimeMs >= 1_000) {
            isStale = true;
          }
        } catch {
          // Disappeared between check and lstat; retry immediately.
          continue;
        }
      }

      if (isStale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another contender won the reclaim race.
        }
        continue;
      }

      if (now >= deadline) {
        throw new Error(
          `Timed out waiting ${timeoutMs}ms for cross-process vault lock on account '${accountId}'.`,
        );
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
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
