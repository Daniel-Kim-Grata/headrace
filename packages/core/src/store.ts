import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountRecord, AuditEntry, EmpiricalObservation } from "./types.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function resolveHeadraceHome(override?: string): string {
  return override ?? process.env.HEADRACE_HOME ?? path.join(os.homedir(), ".headrace");
}

function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod.
  }
}

/**
 * Crash-safe atomic JSON writer with strict 0600 file permissions and fsync.
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  ensurePrivateDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeSync(fd, serialized, 0, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

export function readJsonIfExists<T>(filePath: string, fallback: T): T {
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

  constructor(headraceHome?: string) {
    this.homeDir = resolveHeadraceHome(headraceHome);
    this.poolPath = path.join(this.homeDir, "pool.json");
    this.observationsPath = path.join(this.homeDir, "eval-overrides.json");
    this.auditPath = path.join(this.homeDir, "state", "audit.ndjson");
    this.vaultDir = path.join(this.homeDir, "vault", "accounts");
  }

  initDirs(): void {
    ensurePrivateDir(this.homeDir);
    ensurePrivateDir(path.join(this.homeDir, "state"));
    ensurePrivateDir(path.join(this.homeDir, "run"));
    ensurePrivateDir(this.vaultDir);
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
    const line = `${JSON.stringify(entry)}\n`;
    fs.appendFileSync(this.auditPath, line, { encoding: "utf8", mode: 0o600 });
  }

  readRecentAudit(limit = 50): AuditEntry[] {
    try {
      const raw = fs.readFileSync(this.auditPath, "utf8").trim();
      if (!raw) return [];
      const lines = raw.split("\n");
      return lines.slice(-Math.max(1, limit)).map((line) => JSON.parse(line) as AuditEntry);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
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
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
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
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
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
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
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
      id: "openrouter-payg",
      label: "OpenRouter API Fallback",
      provider: "openrouter",
      planName: "api-payg",
      billingKind: "api_payg",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKeyEnvVar: "OPENROUTER_API_KEY",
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
