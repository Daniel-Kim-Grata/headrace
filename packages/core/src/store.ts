import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountRecord, AuditEntry, EmpiricalObservation } from "./types.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_AUDIT_TAIL_BYTES = 512 * 1024; // 512 KiB bounded tail read

export function resolveHeadraceHome(override?: string): string {
  return override ?? process.env.HEADRACE_HOME ?? path.join(os.homedir(), ".headrace");
}

function assertNotSymlink(targetPath: string): void {
  try {
    const stat = fs.lstatSync(targetPath);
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

function ensurePrivateDir(dirPath: string): void {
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
export function writeJsonAtomic(filePath: string, data: unknown): void {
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
    fs.renameSync(tmpPath, filePath);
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
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return fallback;
    }
    throw err;
  }
}

export class HeadraceStore {
  readonly homeDir: string;
  readonly poolPath: string;
  readonly observationsPath: string;
  readonly auditPath: string;
  readonly vaultDir: string;
  readonly locksDir: string;

  constructor(headraceHome?: string) {
    this.homeDir = resolveHeadraceHome(headraceHome);
    this.poolPath = path.join(this.homeDir, "pool.json");
    this.observationsPath = path.join(this.homeDir, "eval-overrides.json");
    this.auditPath = path.join(this.homeDir, "state", "audit.ndjson");
    this.vaultDir = path.join(this.homeDir, "vault", "accounts");
    this.locksDir = path.join(this.homeDir, "vault", "locks");
  }

  initDirs(): void {
    ensurePrivateDir(this.homeDir);
    ensurePrivateDir(path.join(this.homeDir, "state"));
    ensurePrivateDir(path.join(this.homeDir, "run"));
    ensurePrivateDir(path.join(this.homeDir, "vault"));
    ensurePrivateDir(this.vaultDir);
    ensurePrivateDir(this.locksDir);
    ensurePrivateDir(path.join(this.homeDir, "artifacts"));
  }

  loadPool(): AccountRecord[] {
    return readJsonIfExists<AccountRecord[]>(this.poolPath, []);
  }

  savePool(accounts: AccountRecord[]): void {
    this.initDirs();
    writeJsonAtomic(this.poolPath, accounts);
  }

  loadObservations(): EmpiricalObservation[] {
    return readJsonIfExists<EmpiricalObservation[]>(this.observationsPath, []);
  }

  saveObservations(observations: EmpiricalObservation[]): void {
    this.initDirs();
    writeJsonAtomic(this.observationsPath, observations);
  }

  appendAudit(entry: AuditEntry): void {
    this.initDirs();
    assertNotSymlink(this.auditPath);
    const line = `${JSON.stringify(entry)}\n`;
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(this.auditPath, flags, 0o600);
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

  /**
   * Reads up to the last 512 KiB of `audit.ndjson` (bounded memory) and safely
   * skips any truncated or malformed JSON lines rather than throwing.
   */
  readRecentAudit(limit = 50): AuditEntry[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    assertNotSymlink(this.auditPath);
    let fd: number;
    try {
      fd = fs.openSync(this.auditPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }

    try {
      const stat = fs.fstatSync(fd);
      if (stat.size === 0) return [];
      const bytesToRead = Math.min(stat.size, MAX_AUDIT_TAIL_BYTES);
      const offset = stat.size - bytesToRead;
      const buf = Buffer.alloc(bytesToRead);
      fs.readSync(fd, buf, 0, bytesToRead, offset);
      let text = buf.toString("utf8");
      // If we started mid-line due to tail slicing, discard the partial leading line.
      if (offset > 0) {
        const firstNewline = text.indexOf("\n");
        text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
      }
      const lines = text.trim().split("\n");
      const parsed: AuditEntry[] = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const item = JSON.parse(trimmed) as AuditEntry;
          if (item && typeof item === "object" && typeof item.kind === "string") {
            parsed.push(item);
          }
        } catch {
          // Ignore corrupted/partial audit lines gracefully.
        }
      }
      return parsed.slice(-safeLimit);
    } finally {
      fs.closeSync(fd);
    }
  }
}

/**
 * Generates a realistic 5-account multi-subscription reservoir pool illustrating
 * spillover urgency, conservation, burst-window recovery, and PAYG API fallback.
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
      label: "Codex Pro #1 (Burst Cooldown)",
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
      health: "throttled_burst",
      reliabilityScore: 0.95,
      cooldownUntil: iso(0.6 * HOUR_MS),
      lastHealthMessage: "5h rolling window exhausted; auto-recovers in 36m.",
      quota: {
        capturedAt: iso(0),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.0,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(0.6 * HOUR_MS),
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
