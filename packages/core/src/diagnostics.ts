import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AlertsSummary, QuotaAlertEngine } from "./alerts.js";
import { type CalibrationReport, computeStoreCalibration } from "./calibration.js";
import {
  DEFAULT_GUARDRAILS_CONFIG,
  computeCurrentSpendFromStore,
  evaluateGuardrails,
  loadGuardrailsConfig,
  validateGuardrailsConfig,
} from "./guardrails.js";
import {
  type SafeHarnessAuditReport,
  auditHarnesses,
  projectSafeHarnessAudit,
} from "./harnessSetup.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import { normalizePlanGroup } from "./poolOps.js";
import { normalizePoolId } from "./quotaWindow.js";
import { stripAnsiAndControlChars } from "./replay.js";
import { computePoolRunwayReport } from "./runway.js";
import type { HeadraceStore } from "./store.js";
import type {
  AccountBillingKind,
  AccountHealthState,
  AccountRecord,
  GuardrailBreachPolicy,
  GuardrailCurrentSpend,
  GuardrailsConfig,
  PoolRunwayReport,
  ProviderKind,
  RunwayPaceStatus,
} from "./types.js";
import { HEADRACE_VERSION } from "./version.js";

const LAUNCH_AGENT_FILENAME = "com.headrace.gateway.plist";
const MAX_PLIST_BYTES = 64 * 1024; // 64 KiB cap
const MAX_GUARDRAILS_BYTES = 1024 * 1024; // 1 MiB cap

const UNSTABLE_NODE_PATH_MARKERS = [
  "/cellar/",
  "/.nvm/",
  "/.fnm/",
  "/.volta/",
  "/.asdf/",
  "/.mise/",
] as const;

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_USER_PATH_REGEX = /(?:\/Users|\/home)\/[^\s"'`<>|;:,)]+/g;
const WINDOWS_USER_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)]+/gi;
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|user|sub|cus|proj|sess|workspace)_[A-Za-z0-9_-]{4,}(?![A-Za-z0-9])/gi;
const HEADRACE_TOKEN_REGEX = /(?<![A-Za-z0-9_])hr(?:gw)?_[A-Za-z0-9_-]{8,}\b/gi;
const GLPAT_TOKEN_REGEX = /(?<![A-Za-z0-9])glpat-[A-Za-z0-9._-]+/gi;
const API_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}|sk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{8,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{6,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|xai-[A-Za-z0-9]{16,}|(?:gsk|hf)_[A-Za-z0-9]{16,}|ya29\.[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9]))/gi;
const STANDALONE_HEX_TOKEN_REGEX = /(?<![A-Za-z0-9])[a-f0-9]{32,}(?![A-Za-z0-9])/gi;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{4,}/gi;
const REDACTION_PLACEHOLDER_REGEX = /\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]/g;
const SAFE_POOL_ID_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;

const RESERVED_DIAGNOSTIC_WORDS = new Set([
  "headrace",
  "gateway",
  "launchagent",
  "node",
  "darwin",
  "linux",
  "win32",
  "arm64",
  "x64",
  "ok",
  "warn",
  "error",
  "info",
  "pool",
  "runway",
  "guardrails",
  "alerts",
  "vault",
  "headroom",
  "calibration",
  "harness",
  "mcp",
  "claude",
  "codex",
  "cursor",
  "gemini",
  "antigravity",
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "local",
  "custom",
  "stable",
  "missing",
  "valid",
  "invalid",
  "unconfigured",
  "uninstalled",
  "clean",
  "daemon",
  "doctor",
  "bundle",
  "setup",
  "admin",
  "auth",
  "token",
  "locks",
  "json",
  "toml",
  "config",
  "settings",
  "readonly",
  "account",
  "accounts",
  "subscription",
  "credits",
  "healthy",
  "degraded",
  "disabled",
  "exhausted",
  "root",
  "user",
  "home",
  "bin",
  "opt",
  "usr",
  "var",
  "tmp",
  "redacted",
]);

export type LaunchAgentNodeStatus =
  | "stable"
  | "versioned_unstable"
  | "missing_binary"
  | "unconfigured"
  | "not_installed";

export interface SafeLaunchAgentCheck {
  supportedPlatform: boolean;
  plistInstalled: boolean;
  plistReadable: boolean;
  plistSymlinkUnsafe: boolean;
  nodePathStatus: LaunchAgentNodeStatus;
  needsReinstall: boolean;
  advisory: string;
}

export interface SafeVaultPermEntry {
  label: string;
  exists: boolean;
  symlinkUnsafe: boolean;
  nonRegular: boolean;
  modeOctal?: string;
  tooPermissive: boolean;
}

export interface SafeVaultPermissionsCheck {
  ok: boolean;
  checkedCount: number;
  issueCount: number;
  entries: SafeVaultPermEntry[];
}

export interface SafeGuardrailsHealthCheck {
  status: "unconfigured" | "valid" | "symlink_unsafe" | "invalid_config";
  enabled: boolean;
  error?: string;
}

export interface DiagnosticFinding {
  code: string;
  severity: "info" | "warn" | "error";
  component:
    | "pool"
    | "runway"
    | "guardrails"
    | "alerts"
    | "harness_mcp"
    | "launch_agent"
    | "vault"
    | "headroom";
  summary: string;
  remediation?: string;
}

export interface DiagnosticBundle {
  schemaVersion: 1;
  generatedAt: string;
  headraceVersion: string;
  runtime: { platform: string; arch: string; nodeVersion: string };
  overallStatus: "ok" | "warn" | "error";
  pool: {
    totalAccounts: number;
    healthyAccounts: number;
    degradedAccounts: number;
    throttledAccounts: number;
    authExpiredAccounts: number;
    disabledAccounts: number;
    providers: ProviderKind[];
    billingKinds: AccountBillingKind[];
    planGroupCount: number;
  };
  runway: {
    windowHours: number;
    summary: PoolRunwayReport["summary"];
    entries: Array<{
      provider: ProviderKind;
      billingKind: AccountBillingKind;
      health: AccountHealthState;
      paceStatus: RunwayPaceStatus;
      remainingPercent: number | null;
      hoursUntilReset: number | null;
      poolId?: string;
    }>;
  };
  guardrails: {
    health: SafeGuardrailsHealthCheck;
    enabled: boolean;
    onBudgetExceeded: GuardrailBreachPolicy;
    hasDefaultReserveFloor: boolean;
    providerFloorCount: number;
    poolFloorCount: number;
    hasDailyCaps: boolean;
    hasMonthlyCaps: boolean;
    activeBreachCount: number;
    protectedPoolCount: number;
    currentSpend: { dailyUsd: number; monthlyUsd: number };
  };
  calibration: {
    totalPairs: number;
    eligiblePairs: number;
    proposedUpdates: number;
    appliedOverridesCount: number;
    arenaRunsScanned: number;
    swarmRunsScanned: number;
    ledgerEntriesScanned: number;
  };
  alerts: AlertsSummary;
  harnessAudit: SafeHarnessAuditReport;
  launchAgent: SafeLaunchAgentCheck;
  vault: SafeVaultPermissionsCheck;
  hostHeadroom?: {
    platform: string;
    arch: string;
    cpuCount: number;
    loadAvg1m: number;
    totalMemoryMb: number;
    freeMemoryMb: number;
    usedMemoryPercent: number;
    freeDiskGb?: number;
    swapUsedPercent?: number;
    admitted?: boolean;
    reasons?: string[];
  };
  findings: DiagnosticFinding[];
}

export interface BuildDiagnosticBundleInput {
  store: HeadraceStore;
  accounts: readonly AccountRecord[];
  runway?: PoolRunwayReport;
  guardrailsConfig?: GuardrailsConfig;
  currentSpend?: GuardrailCurrentSpend;
  calibration?: CalibrationReport;
  alertsSummary?: AlertsSummary;
  harnessAudit?: SafeHarnessAuditReport;
  launchAgent?: SafeLaunchAgentCheck;
  vault?: SafeVaultPermissionsCheck;
  hostHeadroom?: DiagnosticBundle["hostHeadroom"];
  homeDir?: string;
  plistDir?: string;
  platform?: NodeJS.Platform;
  nowMs?: number;
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getHostOsUsername(): string | undefined {
  try {
    const username = os.userInfo().username?.trim();
    if (username && username.length >= 3) {
      return username;
    }
  } catch {
    // Environments without /etc/passwd entries may throw.
  }
  return undefined;
}

function replaceOutsideRedactionPlaceholders(
  text: string,
  replacer: (segment: string) => string,
): string {
  let out = "";
  let lastIndex = 0;
  for (const match of text.matchAll(REDACTION_PLACEHOLDER_REGEX)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out += replacer(text.slice(lastIndex, idx));
    }
    out += match[0];
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) {
    out += replacer(text.slice(lastIndex));
  }
  return out;
}

function readBoundedRegularFileNoFollow(
  filePath: string,
  maxBytes: number,
):
  | { ok: true; text: string }
  | { ok: false; reason: "enoent" | "symlink" | "non_regular" | "too_large" | "io_error" } {
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "enoent" };
    if (code === "ELOOP") return { ok: false, reason: "symlink" };
    return { ok: false, reason: "io_error" };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: "non_regular" };
    }
    if (st.size > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(8192, Math.max(1, maxBytes)));
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { ok: false, reason: "too_large" };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
  } catch {
    return { ok: false, reason: "io_error" };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }
}

function isVersionedUnstableNodePath(rawProgramPath: string): boolean {
  const normalized = rawProgramPath.replace(/\\/g, "/").toLowerCase();
  for (const marker of UNSTABLE_NODE_PATH_MARKERS) {
    if (normalized.includes(marker)) {
      return true;
    }
  }
  return false;
}

function binaryExistsOnDisk(programPath: string, execPathOverride?: string): boolean {
  if (!programPath || !path.isAbsolute(programPath)) return false;
  try {
    const st = fs.statSync(programPath);
    if (st.isFile()) return true;
  } catch {
    // Fall through to explicit execPath override check below.
  }
  if (execPathOverride && path.resolve(programPath) === path.resolve(execPathOverride)) {
    return true;
  }
  return false;
}

function extractFirstProgramArgument(xml: string): string | undefined {
  const blockMatch = /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(xml);
  if (!blockMatch?.[1]) return undefined;
  const firstMatch = /<string>([\s\S]*?)<\/string>/i.exec(blockMatch[1]);
  if (firstMatch?.[1] === undefined) return undefined;
  const decoded = unescapeXml(firstMatch[1]).trim();
  return decoded.length > 0 ? decoded : undefined;
}

/**
 * Inspects the macOS LaunchAgent plist (`com.headrace.gateway.plist`) for symlink safety
 * and Node.js binary path stability without ever emitting raw host paths or OS usernames.
 */
export function inspectLaunchAgentPlist(opts?: {
  plistDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  execPath?: string;
}): SafeLaunchAgentCheck {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "darwin") {
    return {
      supportedPlatform: false,
      plistInstalled: false,
      plistReadable: false,
      plistSymlinkUnsafe: false,
      nodePathStatus: "not_installed",
      needsReinstall: false,
      advisory: "LaunchAgent daemon checks apply to macOS (darwin) only.",
    };
  }

  const resolvedHome = path.resolve(opts?.homeDir ?? os.homedir());
  const resolvedPlistDir = opts?.plistDir
    ? path.resolve(opts.plistDir)
    : path.join(resolvedHome, "Library", "LaunchAgents");
  const plistPath = path.join(resolvedPlistDir, LAUNCH_AGENT_FILENAME);

  // When using the default ~/Library/LaunchAgents path, verify ~/Library is not a symlink.
  if (!opts?.plistDir) {
    const libraryDir = path.join(resolvedHome, "Library");
    try {
      const libStat = fs.lstatSync(libraryDir);
      if (libStat.isSymbolicLink() || !libStat.isDirectory()) {
        return {
          supportedPlatform: true,
          plistInstalled: false,
          plistReadable: false,
          plistSymlinkUnsafe: true,
          nodePathStatus: "unconfigured",
          needsReinstall: true,
          advisory:
            "Library parent directory is a symlink or non-directory; refusing to read LaunchAgent plist. Reinstall with 'headrace daemon install --require-auth'.",
        };
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return {
          supportedPlatform: true,
          plistInstalled: false,
          plistReadable: false,
          plistSymlinkUnsafe: false,
          nodePathStatus: "not_installed",
          needsReinstall: false,
          advisory: "LaunchAgent plist is not installed.",
        };
      }
    }
  }

  // Verify parent plist directory via lstatSync.
  try {
    const parentStat = fs.lstatSync(resolvedPlistDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      return {
        supportedPlatform: true,
        plistInstalled: false,
        plistReadable: false,
        plistSymlinkUnsafe: true,
        nodePathStatus: "unconfigured",
        needsReinstall: true,
        advisory:
          "LaunchAgents directory is a symlink or non-directory; refusing to read plist. Reinstall with 'headrace daemon install --require-auth'.",
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        supportedPlatform: true,
        plistInstalled: false,
        plistReadable: false,
        plistSymlinkUnsafe: false,
        nodePathStatus: "not_installed",
        needsReinstall: false,
        advisory: "LaunchAgent plist is not installed.",
      };
    }
    return {
      supportedPlatform: true,
      plistInstalled: false,
      plistReadable: false,
      plistSymlinkUnsafe: false,
      nodePathStatus: "unconfigured",
      needsReinstall: true,
      advisory:
        "LaunchAgents directory could not be inspected; check permissions or run 'headrace daemon install --require-auth'.",
    };
  }

  // Verify plist file itself via lstatSync before opening.
  try {
    const plistStat = fs.lstatSync(plistPath);
    if (plistStat.isSymbolicLink()) {
      return {
        supportedPlatform: true,
        plistInstalled: true,
        plistReadable: false,
        plistSymlinkUnsafe: true,
        nodePathStatus: "unconfigured",
        needsReinstall: true,
        advisory:
          "LaunchAgent plist is a symlink; refusing to read. Remove it and run 'headrace daemon install --require-auth'.",
      };
    }
    if (!plistStat.isFile()) {
      return {
        supportedPlatform: true,
        plistInstalled: true,
        plistReadable: false,
        plistSymlinkUnsafe: true,
        nodePathStatus: "unconfigured",
        needsReinstall: true,
        advisory:
          "LaunchAgent plist is not a regular file; refusing to read. Reinstall with 'headrace daemon install --require-auth'.",
      };
    }
    if (plistStat.size > MAX_PLIST_BYTES) {
      return {
        supportedPlatform: true,
        plistInstalled: true,
        plistReadable: false,
        plistSymlinkUnsafe: false,
        nodePathStatus: "unconfigured",
        needsReinstall: true,
        advisory:
          "LaunchAgent plist exceeds 64 KiB safety limit; reinstall with 'headrace daemon install --require-auth'.",
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        supportedPlatform: true,
        plistInstalled: false,
        plistReadable: false,
        plistSymlinkUnsafe: false,
        nodePathStatus: "not_installed",
        needsReinstall: false,
        advisory: "LaunchAgent plist is not installed.",
      };
    }
    return {
      supportedPlatform: true,
      plistInstalled: true,
      plistReadable: false,
      plistSymlinkUnsafe: false,
      nodePathStatus: "unconfigured",
      needsReinstall: true,
      advisory:
        "LaunchAgent plist could not be inspected; verify permissions or reinstall with 'headrace daemon install --require-auth'.",
    };
  }

  const readRes = readBoundedRegularFileNoFollow(plistPath, MAX_PLIST_BYTES);
  if (!readRes.ok) {
    if (readRes.reason === "enoent") {
      return {
        supportedPlatform: true,
        plistInstalled: false,
        plistReadable: false,
        plistSymlinkUnsafe: false,
        nodePathStatus: "not_installed",
        needsReinstall: false,
        advisory: "LaunchAgent plist is not installed.",
      };
    }
    if (readRes.reason === "symlink" || readRes.reason === "non_regular") {
      return {
        supportedPlatform: true,
        plistInstalled: true,
        plistReadable: false,
        plistSymlinkUnsafe: true,
        nodePathStatus: "unconfigured",
        needsReinstall: true,
        advisory:
          "LaunchAgent plist is a symlink or non-regular file; refusing to read. Reinstall with 'headrace daemon install --require-auth'.",
      };
    }
    if (readRes.reason === "too_large") {
      return {
        supportedPlatform: true,
        plistInstalled: true,
        plistReadable: false,
        plistSymlinkUnsafe: false,
        nodePathStatus: "unconfigured",
        needsReinstall: true,
        advisory:
          "LaunchAgent plist exceeds 64 KiB safety limit; reinstall with 'headrace daemon install --require-auth'.",
      };
    }
    return {
      supportedPlatform: true,
      plistInstalled: true,
      plistReadable: false,
      plistSymlinkUnsafe: false,
      nodePathStatus: "unconfigured",
      needsReinstall: true,
      advisory:
        "LaunchAgent plist could not be read; verify permissions or reinstall with 'headrace daemon install --require-auth'.",
    };
  }

  const programArg0 = extractFirstProgramArgument(readRes.text);
  if (!programArg0) {
    return {
      supportedPlatform: true,
      plistInstalled: true,
      plistReadable: true,
      plistSymlinkUnsafe: false,
      nodePathStatus: "unconfigured",
      needsReinstall: true,
      advisory:
        "LaunchAgent plist is missing ProgramArguments[0]; reinstall with 'headrace daemon install --require-auth'.",
    };
  }

  if (isVersionedUnstableNodePath(programArg0)) {
    return {
      supportedPlatform: true,
      plistInstalled: true,
      plistReadable: true,
      plistSymlinkUnsafe: false,
      nodePathStatus: "versioned_unstable",
      needsReinstall: true,
      advisory:
        "LaunchAgent pins a versioned Node.js path (Homebrew Cellar or version manager) that breaks across upgrades. Run 'headrace daemon install --require-auth' to pin a stable Node symlink.",
    };
  }

  if (!binaryExistsOnDisk(programArg0, opts?.execPath)) {
    return {
      supportedPlatform: true,
      plistInstalled: true,
      plistReadable: true,
      plistSymlinkUnsafe: false,
      nodePathStatus: "missing_binary",
      needsReinstall: true,
      advisory:
        "LaunchAgent references a Node.js binary that does not exist on disk. Reinstall with 'headrace daemon install --require-auth'.",
    };
  }

  return {
    supportedPlatform: true,
    plistInstalled: true,
    plistReadable: true,
    plistSymlinkUnsafe: false,
    nodePathStatus: "stable",
    needsReinstall: false,
    advisory: "LaunchAgent Node.js binary path is stable and present on disk.",
  };
}

/**
 * Inspects permissions and symlink safety of Headrace home/vault directories and files
 * using `lstatSync` ONLY (never opens or reads secret/token file contents).
 */
export function inspectVaultPermissions(store: HeadraceStore): SafeVaultPermissionsCheck {
  const targets: ReadonlyArray<{ label: string; absPath: string; expected: "dir" | "file" }> = [
    { label: ".", absPath: store.homeDir, expected: "dir" },
    { label: "vault", absPath: path.join(store.homeDir, "vault"), expected: "dir" },
    { label: "vault/locks", absPath: store.locksDir, expected: "dir" },
    { label: "pool.json", absPath: store.poolPath, expected: "file" },
    { label: "guardrails.json", absPath: store.guardrailsPath, expected: "file" },
    {
      label: "vault/gateway-auth.token",
      absPath: path.join(store.homeDir, "vault", "gateway-auth.token"),
      expected: "file",
    },
    {
      label: "vault/gateway-admin.token",
      absPath: path.join(store.homeDir, "vault", "gateway-admin.token"),
      expected: "file",
    },
  ];

  const entries: SafeVaultPermEntry[] = [];
  let issueCount = 0;

  for (const target of targets) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(target.absPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        entries.push({
          label: target.label,
          exists: false,
          symlinkUnsafe: false,
          nonRegular: false,
          tooPermissive: false,
        });
        continue;
      }
      entries.push({
        label: target.label,
        exists: false,
        symlinkUnsafe: false,
        nonRegular: false,
        tooPermissive: false,
      });
      continue;
    }

    const symlinkUnsafe = st.isSymbolicLink();
    const nonRegular =
      !symlinkUnsafe && (target.expected === "dir" ? !st.isDirectory() : !st.isFile());
    const permBits = st.mode & 0o777;
    const modeOctal = symlinkUnsafe ? undefined : permBits.toString(8).padStart(4, "0");
    const tooPermissive =
      !symlinkUnsafe && process.platform !== "win32" && (permBits & 0o077) !== 0;

    if (symlinkUnsafe || nonRegular || tooPermissive) {
      issueCount += 1;
    }

    entries.push({
      label: target.label,
      exists: true,
      symlinkUnsafe,
      nonRegular,
      ...(modeOctal !== undefined ? { modeOctal } : {}),
      tooPermissive,
    });
  }

  return {
    ok: issueCount === 0,
    checkedCount: entries.length,
    issueCount,
    entries,
  };
}

/**
 * Inspects `$HEADRACE_HOME/guardrails.json` without echoing raw file contents or host paths.
 */
export function inspectGuardrailsHealth(store: HeadraceStore): SafeGuardrailsHealthCheck {
  try {
    const homeStat = fs.lstatSync(store.homeDir);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
      return {
        status: "symlink_unsafe",
        enabled: false,
        error: "Headrace home directory is a symlink or non-directory.",
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "unconfigured", enabled: false };
    }
    return {
      status: "invalid_config",
      enabled: false,
      error: "Headrace home directory could not be inspected.",
    };
  }

  try {
    const fileStat = fs.lstatSync(store.guardrailsPath);
    if (fileStat.isSymbolicLink()) {
      return {
        status: "symlink_unsafe",
        enabled: false,
        error: "guardrails.json is a symlink; refusing to read.",
      };
    }
    if (!fileStat.isFile()) {
      return {
        status: "symlink_unsafe",
        enabled: false,
        error: "guardrails.json is not a regular file; refusing to read.",
      };
    }
    if (fileStat.size > MAX_GUARDRAILS_BYTES) {
      return {
        status: "invalid_config",
        enabled: false,
        error: "guardrails.json exceeds 1 MiB safety limit.",
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "unconfigured", enabled: false };
    }
    return {
      status: "invalid_config",
      enabled: false,
      error: "guardrails.json could not be inspected.",
    };
  }

  const readRes = readBoundedRegularFileNoFollow(store.guardrailsPath, MAX_GUARDRAILS_BYTES);
  if (!readRes.ok) {
    if (readRes.reason === "enoent") {
      return { status: "unconfigured", enabled: false };
    }
    if (readRes.reason === "symlink" || readRes.reason === "non_regular") {
      return {
        status: "symlink_unsafe",
        enabled: false,
        error: "guardrails.json is a symlink or non-regular file; refusing to read.",
      };
    }
    if (readRes.reason === "too_large") {
      return {
        status: "invalid_config",
        enabled: false,
        error: "guardrails.json exceeds 1 MiB safety limit.",
      };
    }
    return {
      status: "invalid_config",
      enabled: false,
      error: "guardrails.json could not be read.",
    };
  }

  if (!readRes.text.trim()) {
    return {
      status: "invalid_config",
      enabled: false,
      error: "guardrails.json is empty.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.text);
  } catch {
    return {
      status: "invalid_config",
      enabled: false,
      error: "guardrails.json contains invalid JSON syntax.",
    };
  }

  try {
    const validated = validateGuardrailsConfig(parsed);
    return {
      status: "valid",
      enabled: validated.enabled,
    };
  } catch {
    return {
      status: "invalid_config",
      enabled: false,
      error: "guardrails.json failed schema validation.",
    };
  }
}

function scrubDiagnosticString(
  raw: string,
  opts: {
    homeDirs: readonly string[];
    tmpDirs: readonly string[];
    osUsername?: string;
  },
): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = stripAnsiAndControlChars(raw);

  // Redact explicit paths first so embedded usernames/paths never slip through.
  out = out
    .replace(FILE_URI_REGEX, "[redacted-path]")
    .replace(WINDOWS_USER_PATH_REGEX, "[redacted-path]");

  for (const dir of opts.homeDirs) {
    if (dir && dir !== "/" && dir.length > 1) {
      out = out.replace(
        new RegExp(`${escapeRegexLiteral(dir)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "g"),
        "[redacted-path]",
      );
    }
  }

  for (const tmpDir of opts.tmpDirs) {
    if (tmpDir && tmpDir !== "/" && tmpDir.length > 1) {
      out = out.replace(
        new RegExp(`${escapeRegexLiteral(tmpDir)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "g"),
        "[redacted-path]",
      );
    }
  }

  out = out
    .replace(POSIX_USER_PATH_REGEX, "[redacted-path]")
    .replace(WINDOWS_USER_PATH_REGEX, "[redacted-path]")
    .replace(FILE_URI_REGEX, "[redacted-path]");

  // Scrub secrets, tokens, emails, UUIDs, and opaque IDs.
  out = redactPotentialSecrets(out);
  out = scrubSensitiveTelemetryText(out);
  out = out
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(API_TOKEN_REGEX, "[REDACTED]")
    .replace(STANDALONE_HEX_TOKEN_REGEX, "[REDACTED]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]");

  // Scrub host OS username outside redaction placeholders.
  if (
    opts.osUsername &&
    opts.osUsername.length >= 3 &&
    !RESERVED_DIAGNOSTIC_WORDS.has(opts.osUsername.toLowerCase())
  ) {
    const userRegex = new RegExp(escapeRegexLiteral(opts.osUsername), "gi");
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(userRegex, "[redacted-user]"),
    );
  }

  return out.replace(/[\r\n\t]+/g, " ").trim();
}

function buildScrubOpts(homeDir?: string): {
  homeDirs: string[];
  tmpDirs: string[];
  osUsername?: string;
} {
  const dirs = new Set<string>();
  const addWithReal = (target: Set<string>, candidate: string | undefined) => {
    if (!candidate) return;
    const resolved = path.resolve(candidate);
    if (resolved && resolved !== "/") target.add(resolved);
    if (candidate && candidate !== "/") target.add(candidate);
    try {
      const real = fs.realpathSync(resolved);
      if (real && real !== "/") target.add(real);
    } catch {
      // Ignore unresolvable paths.
    }
  };

  addWithReal(dirs, homeDir);
  try {
    addWithReal(dirs, os.homedir());
  } catch {
    // Ignore missing home directory.
  }
  const tmpSet = new Set<string>();
  try {
    addWithReal(tmpSet, os.tmpdir());
  } catch {
    // Ignore missing tmpdir.
  }

  const homeDirs = [...dirs].sort((a, b) => b.length - a.length);
  const tmpDirs = [...tmpSet].sort((a, b) => b.length - a.length);
  const osUsername = getHostOsUsername();
  return { homeDirs, tmpDirs, osUsername };
}

function sanitizeSafePoolId(raw: string | undefined, osUsername?: string): string | undefined {
  const norm = normalizePoolId(raw);
  if (!norm) return undefined;
  if (!SAFE_POOL_ID_SLUG_REGEX.test(norm)) return undefined;
  if (
    norm.search(EMAIL_REGEX) >= 0 ||
    norm.search(UUID_REGEX) >= 0 ||
    norm.search(OPAQUE_ID_REGEX) >= 0 ||
    norm.search(HEADRACE_TOKEN_REGEX) >= 0 ||
    norm.search(GLPAT_TOKEN_REGEX) >= 0 ||
    norm.search(API_TOKEN_REGEX) >= 0 ||
    norm.search(STANDALONE_HEX_TOKEN_REGEX) >= 0
  ) {
    return undefined;
  }
  const hostUser = (osUsername ?? getHostOsUsername())?.trim();
  if (
    hostUser &&
    hostUser.length >= 3 &&
    !RESERVED_DIAGNOSTIC_WORDS.has(hostUser.toLowerCase()) &&
    norm.toLowerCase().includes(hostUser.toLowerCase())
  ) {
    return undefined;
  }
  return norm;
}

function buildZeroPiiTopAction(
  runwayReport: PoolRunwayReport,
  scrub: (s: string) => string,
): string | null {
  if (runwayReport.summary.topAction === null) {
    return null;
  }

  const providersFor = (status: RunwayPaceStatus): string => {
    const list = [
      ...new Set(
        runwayReport.entries.filter((e) => e.paceStatus === status).map((e) => e.provider),
      ),
    ].sort();
    return list.length > 0 ? ` (${list.join(", ")})` : "";
  };

  if (runwayReport.summary.exhaustedCount > 0) {
    return `${runwayReport.summary.exhaustedCount} quota pool(s) exhausted${providersFor("exhausted")}; shift traffic to healthy or local pools until reset.`;
  }
  if (runwayReport.summary.burningFastCount > 0) {
    return `${runwayReport.summary.burningFastCount} quota pool(s) burning fast${providersFor("burning_fast")}; shift spillover workloads to surplus or local pools.`;
  }
  if (runwayReport.summary.surplusExpiringCount > 0) {
    return `${runwayReport.summary.surplusExpiringCount} quota pool(s) have expiring surplus quota${providersFor("surplus_expiring")}; prioritize draining before reset.`;
  }

  // Strip any known account labels/IDs before scrubbing if a generic action was provided.
  let safeAction = runwayReport.summary.topAction;
  for (const entry of runwayReport.entries) {
    if (entry.label) safeAction = safeAction.split(entry.label).join("[account]");
    if (entry.accountId) safeAction = safeAction.split(entry.accountId).join("[account]");
    if (entry.poolLabel) safeAction = safeAction.split(entry.poolLabel).join("[pool]");
  }
  const scrubbed = scrub(safeAction);
  return scrubbed || null;
}

export interface CollectDiagnosticFindingsInput {
  pool?: DiagnosticBundle["pool"];
  runway?: DiagnosticBundle["runway"];
  guardrails?: {
    health: SafeGuardrailsHealthCheck;
    onBudgetExceeded?: GuardrailBreachPolicy;
    activeBreachCount?: number;
  };
  alerts?: AlertsSummary;
  harnessAudit?: SafeHarnessAuditReport;
  launchAgent?: SafeLaunchAgentCheck;
  vault?: SafeVaultPermissionsCheck;
  hostHeadroom?: DiagnosticBundle["hostHeadroom"];
}

/**
 * Generates deterministic, actionable, zero-PII diagnostic findings from inspection results.
 */
export function collectDiagnosticFindings(
  input: CollectDiagnosticFindingsInput,
): DiagnosticFinding[] {
  const findings: DiagnosticFinding[] = [];

  if (input.vault && !input.vault.ok) {
    const symlinkLabels = input.vault.entries.filter((e) => e.symlinkUnsafe).map((e) => e.label);
    if (symlinkLabels.length > 0) {
      findings.push({
        code: "VAULT_SYMLINK_UNSAFE",
        severity: "error",
        component: "vault",
        summary: `Unsafe symlink detected under Headrace store: ${symlinkLabels.join(", ")}.`,
        remediation:
          "Remove symlinked store paths and recreate directories (0700) and files (0600) cleanly.",
      });
    }

    const nonRegularLabels = input.vault.entries.filter((e) => e.nonRegular).map((e) => e.label);
    if (nonRegularLabels.length > 0) {
      findings.push({
        code: "VAULT_NON_REGULAR_FILE",
        severity: "error",
        component: "vault",
        summary: `Unexpected non-regular file or non-directory under Headrace store: ${nonRegularLabels.join(", ")}.`,
        remediation: "Inspect and replace unexpected special files under $HEADRACE_HOME.",
      });
    }

    const permissiveItems = input.vault.entries
      .filter((e) => e.tooPermissive)
      .map((e) => (e.modeOctal ? `${e.label} (${e.modeOctal})` : e.label));
    if (permissiveItems.length > 0) {
      findings.push({
        code: "VAULT_PERMISSIONS_TOO_PERMISSIVE",
        severity: "warn",
        component: "vault",
        summary: `Overly permissive group/world file mode on: ${permissiveItems.join(", ")}.`,
        remediation:
          "Tighten permissions with chmod 700 on directories and chmod 600 on state/token files.",
      });
    }
  }

  if (input.launchAgent) {
    const la = input.launchAgent;
    if (la.plistSymlinkUnsafe) {
      findings.push({
        code: "LAUNCH_AGENT_SYMLINK_UNSAFE",
        severity: "error",
        component: "launch_agent",
        summary: la.advisory,
        remediation:
          "Remove the symlinked LaunchAgent plist and run 'headrace daemon install --require-auth'.",
      });
    } else if (la.nodePathStatus === "versioned_unstable") {
      findings.push({
        code: "LAUNCH_AGENT_UNSTABLE_NODE_PATH",
        severity: "warn",
        component: "launch_agent",
        summary: la.advisory,
        remediation:
          "Run 'headrace daemon install --require-auth' to pin a stable Node.js binary symlink.",
      });
    } else if (la.nodePathStatus === "missing_binary") {
      findings.push({
        code: "LAUNCH_AGENT_MISSING_NODE_BINARY",
        severity: "error",
        component: "launch_agent",
        summary: la.advisory,
        remediation:
          "Install Node.js or run 'headrace daemon install --require-auth' to update the LaunchAgent binary path.",
      });
    } else if (la.plistInstalled && la.nodePathStatus === "unconfigured") {
      findings.push({
        code: "LAUNCH_AGENT_UNCONFIGURED",
        severity: "warn",
        component: "launch_agent",
        summary: la.advisory,
        remediation:
          "Run 'headrace daemon install --require-auth' to regenerate the LaunchAgent plist.",
      });
    }
  }

  if (input.harnessAudit) {
    const s = input.harnessAudit.summary;
    if (s.configured_with_secret_leak > 0) {
      findings.push({
        code: "HARNESS_MCP_SECRET_LEAK",
        severity: "error",
        component: "harness_mcp",
        summary: `${s.configured_with_secret_leak} harness MCP config(s) contain inline secrets or tokens.`,
        remediation:
          "Run 'headrace doctor --fix' (or 'headrace setup --apply') to rewrite zero-token stdio MCP configs with 0600 backups.",
      });
    }
    if (s.invalid_config > 0) {
      findings.push({
        code: "HARNESS_MCP_INVALID_CONFIG",
        severity: "warn",
        component: "harness_mcp",
        summary: `${s.invalid_config} harness MCP config(s) are invalid or unreadable.`,
        remediation: "Inspect the malformed harness config file(s) and re-run 'headrace setup'.",
      });
    }
    if (s.missing > 0) {
      findings.push({
        code: "HARNESS_MCP_MISSING",
        severity: "warn",
        component: "harness_mcp",
        summary: `${s.missing} installed harness(es) are missing Headrace MCP configuration.`,
        remediation:
          "Run 'headrace doctor --fix' (or 'headrace setup --apply') to configure zero-token stdio MCP.",
      });
    }
  }

  if (input.guardrails) {
    const gh = input.guardrails.health;
    if (gh.status === "symlink_unsafe") {
      findings.push({
        code: "GUARDRAILS_SYMLINK_UNSAFE",
        severity: "error",
        component: "guardrails",
        summary: gh.error ?? "guardrails.json is a symlink or non-regular file.",
        remediation:
          "Remove the symlinked guardrails.json file and reconfigure via 'headrace guardrails'.",
      });
    } else if (gh.status === "invalid_config") {
      findings.push({
        code: "GUARDRAILS_INVALID_CONFIG",
        severity: "error",
        component: "guardrails",
        summary: gh.error ?? "guardrails.json failed validation.",
        remediation: "Run 'headrace guardrails reset' and reapply your desired budget caps.",
      });
    }
    if ((input.guardrails.activeBreachCount ?? 0) > 0) {
      findings.push({
        code: "GUARDRAILS_BUDGET_BREACH",
        severity: "warn",
        component: "guardrails",
        summary: `${input.guardrails.activeBreachCount} active guardrail budget breach(es) under policy '${input.guardrails.onBudgetExceeded ?? "warn"}'.`,
        remediation: "Review spend via 'headrace costs' or adjust caps via 'headrace guardrails'.",
      });
    }
  }

  if (input.pool) {
    if (input.pool.totalAccounts === 0) {
      findings.push({
        code: "POOL_EMPTY",
        severity: "info",
        component: "pool",
        summary: "No accounts are currently registered in the pool.",
        remediation: "Run 'headrace discover --apply' or 'headrace pool add' to add accounts.",
      });
    }
    if (input.pool.authExpiredAccounts > 0) {
      findings.push({
        code: "POOL_AUTH_EXPIRED",
        severity: "warn",
        component: "pool",
        summary: `${input.pool.authExpiredAccounts} pool account(s) have expired authentication.`,
        remediation:
          "Re-authenticate the affected provider CLI and run 'headrace discover --apply'.",
      });
    }
    if (input.pool.throttledAccounts > 0) {
      findings.push({
        code: "POOL_THROTTLED",
        severity: "info",
        component: "pool",
        summary: `${input.pool.throttledAccounts} pool account(s) are currently throttled.`,
        remediation: "Shift spillover workloads to healthy or local pools until cooldown expires.",
      });
    }
  }

  if (input.runway) {
    if (input.runway.summary.exhaustedCount > 0) {
      findings.push({
        code: "RUNWAY_EXHAUSTED",
        severity: "warn",
        component: "runway",
        summary: `${input.runway.summary.exhaustedCount} quota pool(s) are exhausted.`,
        remediation: "Route spillover tasks to healthy, surplus, or local pools until reset.",
      });
    }
    if (input.runway.summary.burningFastCount > 0) {
      findings.push({
        code: "RUNWAY_BURNING_FAST",
        severity: "warn",
        component: "runway",
        summary: `${input.runway.summary.burningFastCount} quota pool(s) are burning faster than reset pace.`,
        remediation: "Enable interactive reserve floors with 'headrace guardrails' or shift load.",
      });
    }
  }

  if (input.alerts) {
    if (input.alerts.critical > 0) {
      findings.push({
        code: "ALERTS_CRITICAL_ACTIVE",
        severity: "error",
        component: "alerts",
        summary: `${input.alerts.critical} critical alert(s) active (${input.alerts.unacknowledged} unacknowledged).`,
        remediation: "Inspect active alerts with 'headrace alerts'.",
      });
    } else if (input.alerts.warning > 0) {
      findings.push({
        code: "ALERTS_WARNING_ACTIVE",
        severity: "warn",
        component: "alerts",
        summary: `${input.alerts.warning} warning alert(s) active (${input.alerts.unacknowledged} unacknowledged).`,
        remediation: "Inspect active alerts with 'headrace alerts'.",
      });
    }
  }

  if (input.hostHeadroom && input.hostHeadroom.admitted === false) {
    findings.push({
      code: "HOST_HEADROOM_CONSTRAINED",
      severity: "warn",
      component: "headroom",
      summary: "Host headroom gate is currently not admitting heavy workloads.",
      remediation: "Free system memory, swap, or disk space before launching heavy sandboxes.",
    });
  }

  return findings;
}

function sanitizeHostHeadroom(
  raw: DiagnosticBundle["hostHeadroom"] | undefined,
  scrub: (s: string) => string,
): DiagnosticBundle["hostHeadroom"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  return {
    platform: scrub(String(raw.platform ?? process.platform)) || process.platform,
    arch: scrub(String(raw.arch ?? process.arch)) || process.arch,
    cpuCount: Number.isFinite(raw.cpuCount) ? Math.max(0, Math.floor(raw.cpuCount)) : 0,
    loadAvg1m: Number.isFinite(raw.loadAvg1m) ? Math.round(raw.loadAvg1m * 100) / 100 : 0,
    totalMemoryMb: Number.isFinite(raw.totalMemoryMb)
      ? Math.max(0, Math.round(raw.totalMemoryMb))
      : 0,
    freeMemoryMb: Number.isFinite(raw.freeMemoryMb) ? Math.max(0, Math.round(raw.freeMemoryMb)) : 0,
    usedMemoryPercent: Number.isFinite(raw.usedMemoryPercent)
      ? Math.max(0, Math.min(100, Math.round(raw.usedMemoryPercent * 10) / 10))
      : 0,
    ...(typeof raw.freeDiskGb === "number" && Number.isFinite(raw.freeDiskGb)
      ? { freeDiskGb: Math.round(raw.freeDiskGb * 10) / 10 }
      : {}),
    ...(typeof raw.swapUsedPercent === "number" && Number.isFinite(raw.swapUsedPercent)
      ? { swapUsedPercent: Math.max(0, Math.min(100, Math.round(raw.swapUsedPercent * 10) / 10)) }
      : {}),
    ...(typeof raw.admitted === "boolean" ? { admitted: raw.admitted } : {}),
    ...(Array.isArray(raw.reasons)
      ? { reasons: raw.reasons.map((r) => scrub(String(r))).filter(Boolean) }
      : {}),
  };
}

/**
 * Builds a comprehensive, strictly zero-PII / zero-secret / zero-host-path diagnostic bundle
 * aggregating pool, runway, guardrails, calibration, alerts, cross-harness MCP audit,
 * LaunchAgent stability, vault permissions, host headroom, and actionable findings.
 */
export function buildDiagnosticBundle(input: BuildDiagnosticBundleInput): DiagnosticBundle {
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const effectiveHomeDir = input.homeDir ?? os.homedir();
  const scrubOpts = buildScrubOpts(effectiveHomeDir);
  if (input.store.homeDir) {
    const resolvedStoreHome = path.resolve(input.store.homeDir);
    if (!scrubOpts.homeDirs.includes(resolvedStoreHome)) {
      scrubOpts.homeDirs.push(resolvedStoreHome);
      scrubOpts.homeDirs.sort((a, b) => b.length - a.length);
    }
  }
  const scrub = (s: string) => scrubDiagnosticString(s, scrubOpts);

  // 1. Pool summary counts (ZERO account labels or IDs)
  let healthyAccounts = 0;
  let degradedAccounts = 0;
  let throttledAccounts = 0;
  let authExpiredAccounts = 0;
  let disabledAccounts = 0;
  const providerSet = new Set<ProviderKind>();
  const billingSet = new Set<AccountBillingKind>();
  const planGroups = new Set<string>();

  for (const acct of input.accounts) {
    providerSet.add(acct.provider);
    billingSet.add(acct.billingKind);
    const pg = normalizePlanGroup(acct.planGroup);
    if (pg) planGroups.add(pg);
    switch (acct.health) {
      case "healthy":
        healthyAccounts += 1;
        break;
      case "degraded":
        degradedAccounts += 1;
        break;
      case "throttled_burst":
      case "throttled_weekly":
        throttledAccounts += 1;
        break;
      case "auth_expired":
        authExpiredAccounts += 1;
        break;
      case "disabled":
        disabledAccounts += 1;
        break;
    }
  }

  const poolSummary: DiagnosticBundle["pool"] = {
    totalAccounts: input.accounts.length,
    healthyAccounts,
    degradedAccounts,
    throttledAccounts,
    authExpiredAccounts,
    disabledAccounts,
    providers: [...providerSet].sort() as ProviderKind[],
    billingKinds: [...billingSet].sort() as AccountBillingKind[],
    planGroupCount: planGroups.size,
  };

  // 2. Runway summary + scrubbed account-free entries
  const rawRunway =
    input.runway ??
    computePoolRunwayReport({
      accounts: [...input.accounts],
      nowMs,
    });
  const runwaySection: DiagnosticBundle["runway"] = {
    windowHours: rawRunway.windowHours,
    summary: {
      surplusExpiringCount: rawRunway.summary.surplusExpiringCount,
      onPaceCount: rawRunway.summary.onPaceCount,
      burningFastCount: rawRunway.summary.burningFastCount,
      exhaustedCount: rawRunway.summary.exhaustedCount,
      topAction: buildZeroPiiTopAction(rawRunway, scrub),
    },
    entries: rawRunway.entries.map((entry) => {
      const safePoolId = sanitizeSafePoolId(entry.poolId, scrubOpts.osUsername);
      return {
        provider: entry.provider,
        billingKind: entry.billingKind,
        health: entry.health,
        paceStatus: entry.paceStatus,
        remainingPercent:
          entry.remainingFraction !== null && Number.isFinite(entry.remainingFraction)
            ? Math.round(Math.max(0, Math.min(1, entry.remainingFraction)) * 1000) / 10
            : null,
        hoursUntilReset:
          entry.hoursUntilReset !== null && Number.isFinite(entry.hoursUntilReset)
            ? Math.round(Math.max(0, entry.hoursUntilReset) * 100) / 100
            : null,
        ...(safePoolId ? { poolId: safePoolId } : {}),
      };
    }),
  };

  // 3. Guardrails health + counts + current spend
  const guardrailsHealth = inspectGuardrailsHealth(input.store);
  let effectiveGuardrailsCfg: GuardrailsConfig;
  if (input.guardrailsConfig) {
    effectiveGuardrailsCfg = input.guardrailsConfig;
  } else if (guardrailsHealth.status === "valid") {
    try {
      effectiveGuardrailsCfg = loadGuardrailsConfig(input.store);
    } catch {
      effectiveGuardrailsCfg = { ...DEFAULT_GUARDRAILS_CONFIG };
    }
  } else {
    effectiveGuardrailsCfg = { ...DEFAULT_GUARDRAILS_CONFIG };
  }

  let effectiveSpend: { dailyUsd: number; monthlyUsd: number };
  if (input.currentSpend) {
    effectiveSpend = {
      dailyUsd:
        typeof input.currentSpend.dailyUsd === "number" &&
        Number.isFinite(input.currentSpend.dailyUsd) &&
        input.currentSpend.dailyUsd > 0
          ? Math.round(input.currentSpend.dailyUsd * 10_000) / 10_000
          : 0,
      monthlyUsd:
        typeof input.currentSpend.monthlyUsd === "number" &&
        Number.isFinite(input.currentSpend.monthlyUsd) &&
        input.currentSpend.monthlyUsd > 0
          ? Math.round(input.currentSpend.monthlyUsd * 10_000) / 10_000
          : 0,
    };
  } else {
    try {
      effectiveSpend = computeCurrentSpendFromStore(input.store, nowMs);
    } catch {
      effectiveSpend = { dailyUsd: 0, monthlyUsd: 0 };
    }
  }

  const guardrailsEval = evaluateGuardrails({
    accounts: input.accounts,
    config: effectiveGuardrailsCfg,
    trafficClass: "background",
    currentSpend: effectiveSpend,
    nowMs,
  });

  const guardrailsSection: DiagnosticBundle["guardrails"] = {
    health: guardrailsHealth,
    enabled: effectiveGuardrailsCfg.enabled,
    onBudgetExceeded: effectiveGuardrailsCfg.onBudgetExceeded,
    hasDefaultReserveFloor:
      typeof effectiveGuardrailsCfg.defaultReserveFloorPct === "number" &&
      effectiveGuardrailsCfg.defaultReserveFloorPct > 0,
    providerFloorCount: effectiveGuardrailsCfg.providerReserveFloors
      ? Object.keys(effectiveGuardrailsCfg.providerReserveFloors).length
      : 0,
    poolFloorCount: effectiveGuardrailsCfg.poolReserveFloors
      ? Object.keys(effectiveGuardrailsCfg.poolReserveFloors).length
      : 0,
    hasDailyCaps:
      effectiveGuardrailsCfg.softDailyUsd !== undefined ||
      effectiveGuardrailsCfg.hardDailyUsd !== undefined,
    hasMonthlyCaps:
      effectiveGuardrailsCfg.softMonthlyUsd !== undefined ||
      effectiveGuardrailsCfg.hardMonthlyUsd !== undefined,
    activeBreachCount: guardrailsEval.breaches.length,
    protectedPoolCount: guardrailsEval.protectedPools.length,
    currentSpend: {
      dailyUsd: guardrailsEval.currentSpend.dailyUsd,
      monthlyUsd: guardrailsEval.currentSpend.monthlyUsd,
    },
  };

  // 4. Calibration counts
  let calibrationSummary: DiagnosticBundle["calibration"] = {
    totalPairs: 0,
    eligiblePairs: 0,
    proposedUpdates: 0,
    appliedOverridesCount: 0,
    arenaRunsScanned: 0,
    swarmRunsScanned: 0,
    ledgerEntriesScanned: 0,
  };
  try {
    const cal = input.calibration ?? computeStoreCalibration(input.store, { nowMs });
    calibrationSummary = {
      totalPairs: cal.summary.totalPairs,
      eligiblePairs: cal.summary.eligiblePairs,
      proposedUpdates: cal.summary.proposedUpdates,
      appliedOverridesCount: cal.summary.appliedOverridesCount,
      arenaRunsScanned: cal.summary.arenaRunsScanned,
      swarmRunsScanned: cal.summary.swarmRunsScanned,
      ledgerEntriesScanned: cal.summary.ledgerEntriesScanned,
    };
  } catch {
    // Recover cleanly with zero calibration summary if store files are unsafe/corrupt.
  }

  // 5. Alerts summary
  let alertsSummary: AlertsSummary = {
    totalActive: 0,
    unacknowledged: 0,
    critical: 0,
    warning: 0,
    info: 0,
    acknowledged: 0,
    resolvedHistory: 0,
  };
  if (input.alertsSummary) {
    alertsSummary = { ...input.alertsSummary };
  } else {
    try {
      const engine = new QuotaAlertEngine({
        store: input.store,
        homeDir: input.store.homeDir,
      });
      alertsSummary = { ...engine.list({ status: "open", homeDir: input.store.homeDir }).summary };
    } catch {
      // Recover cleanly with zero alert summary.
    }
  }

  // 6. Cross-harness MCP audit (via projectSafeHarnessAudit)
  const harnessAudit: SafeHarnessAuditReport =
    input.harnessAudit ??
    projectSafeHarnessAudit(
      auditHarnesses({
        homeDir: effectiveHomeDir,
        includeClaudeProfiles: true,
        nowMs,
      }),
    );

  // 7. LaunchAgent & Vault checks
  const launchAgent =
    input.launchAgent ??
    inspectLaunchAgentPlist({
      plistDir: input.plistDir,
      homeDir: effectiveHomeDir,
      platform: input.platform,
    });
  const vault = input.vault ?? inspectVaultPermissions(input.store);

  // 8. Host headroom (strictly no diskPath)
  const hostHeadroom = sanitizeHostHeadroom(input.hostHeadroom, scrub);

  // 9. Actionable findings & overallStatus
  const findings = collectDiagnosticFindings({
    pool: poolSummary,
    runway: runwaySection,
    guardrails: {
      health: guardrailsSection.health,
      onBudgetExceeded: guardrailsSection.onBudgetExceeded,
      activeBreachCount: guardrailsSection.activeBreachCount,
    },
    alerts: alertsSummary,
    harnessAudit,
    launchAgent,
    vault,
    hostHeadroom,
  });

  const overallStatus: DiagnosticBundle["overallStatus"] = findings.some(
    (f) => f.severity === "error",
  )
    ? "error"
    : findings.some((f) => f.severity === "warn")
      ? "warn"
      : "ok";

  const bundle: DiagnosticBundle = {
    schemaVersion: 1,
    generatedAt: new Date(nowMs).toISOString(),
    headraceVersion: HEADRACE_VERSION,
    runtime: {
      platform: input.platform ?? process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    },
    overallStatus,
    pool: poolSummary,
    runway: runwaySection,
    guardrails: guardrailsSection,
    calibration: calibrationSummary,
    alerts: alertsSummary,
    harnessAudit,
    launchAgent,
    vault,
    ...(hostHeadroom ? { hostHeadroom } : {}),
    findings,
  };

  return projectSafeDiagnosticBundle(bundle, effectiveHomeDir);
}

/**
 * Defense-in-depth projection scrubbing EVERY string across a `DiagnosticBundle`
 * (stripping `file://`, `/Users/...`, `/home/...`, `C:\Users\...`, emails, tokens,
 * JWTs, 32+/64-hex, UUIDs, opaque IDs, OS username, and 7-bit/8-bit ANSI sequences)
 * and stripping any unexpected non-schema keys (e.g. `diskPath`, `absolutePath`, `command`).
 */
export function projectSafeDiagnosticBundle(
  bundle: DiagnosticBundle,
  homeDir?: string,
): DiagnosticBundle {
  const scrubOpts = buildScrubOpts(homeDir);
  const scrub = (s: string) => scrubDiagnosticString(s, scrubOpts);

  const safeEntries = bundle.harnessAudit.entries.map((entry) => ({
    harness: entry.harness,
    ...(entry.profileLabel ? { profileLabel: scrub(entry.profileLabel) } : {}),
    displayPath: scrub(entry.displayPath),
    installed: Boolean(entry.installed),
    status: entry.status,
    ...(Array.isArray(entry.args) ? { args: entry.args.map((a) => scrub(String(a))) } : {}),
    secretReasons: Array.isArray(entry.secretReasons)
      ? entry.secretReasons.map((r) => scrub(String(r)))
      : [],
    ...(entry.error ? { error: scrub(entry.error) } : {}),
    binaryConfigured: Boolean(entry.binaryConfigured),
  }));

  const safeRunwayEntries = bundle.runway.entries.map((entry) => {
    const safePoolId = sanitizeSafePoolId(entry.poolId, scrubOpts.osUsername);
    return {
      provider: entry.provider,
      billingKind: entry.billingKind,
      health: entry.health,
      paceStatus: entry.paceStatus,
      remainingPercent: entry.remainingPercent,
      hoursUntilReset: entry.hoursUntilReset,
      ...(safePoolId ? { poolId: safePoolId } : {}),
    };
  });

  const safeHeadroom = sanitizeHostHeadroom(bundle.hostHeadroom, scrub);

  return {
    schemaVersion: 1,
    generatedAt: scrub(bundle.generatedAt),
    headraceVersion: scrub(bundle.headraceVersion),
    runtime: {
      platform: scrub(bundle.runtime.platform),
      arch: scrub(bundle.runtime.arch),
      nodeVersion: scrub(bundle.runtime.nodeVersion),
    },
    overallStatus: bundle.overallStatus,
    pool: {
      totalAccounts: bundle.pool.totalAccounts,
      healthyAccounts: bundle.pool.healthyAccounts,
      degradedAccounts: bundle.pool.degradedAccounts,
      throttledAccounts: bundle.pool.throttledAccounts,
      authExpiredAccounts: bundle.pool.authExpiredAccounts,
      disabledAccounts: bundle.pool.disabledAccounts,
      providers: [...bundle.pool.providers],
      billingKinds: [...bundle.pool.billingKinds],
      planGroupCount: bundle.pool.planGroupCount,
    },
    runway: {
      windowHours: bundle.runway.windowHours,
      summary: {
        surplusExpiringCount: bundle.runway.summary.surplusExpiringCount,
        onPaceCount: bundle.runway.summary.onPaceCount,
        burningFastCount: bundle.runway.summary.burningFastCount,
        exhaustedCount: bundle.runway.summary.exhaustedCount,
        topAction:
          bundle.runway.summary.topAction !== null
            ? scrub(bundle.runway.summary.topAction) || null
            : null,
      },
      entries: safeRunwayEntries,
    },
    guardrails: {
      health: {
        status: bundle.guardrails.health.status,
        enabled: Boolean(bundle.guardrails.health.enabled),
        ...(bundle.guardrails.health.error ? { error: scrub(bundle.guardrails.health.error) } : {}),
      },
      enabled: Boolean(bundle.guardrails.enabled),
      onBudgetExceeded: bundle.guardrails.onBudgetExceeded,
      hasDefaultReserveFloor: Boolean(bundle.guardrails.hasDefaultReserveFloor),
      providerFloorCount: bundle.guardrails.providerFloorCount,
      poolFloorCount: bundle.guardrails.poolFloorCount,
      hasDailyCaps: Boolean(bundle.guardrails.hasDailyCaps),
      hasMonthlyCaps: Boolean(bundle.guardrails.hasMonthlyCaps),
      activeBreachCount: bundle.guardrails.activeBreachCount,
      protectedPoolCount: bundle.guardrails.protectedPoolCount,
      currentSpend: {
        dailyUsd: bundle.guardrails.currentSpend.dailyUsd,
        monthlyUsd: bundle.guardrails.currentSpend.monthlyUsd,
      },
    },
    calibration: {
      totalPairs: bundle.calibration.totalPairs,
      eligiblePairs: bundle.calibration.eligiblePairs,
      proposedUpdates: bundle.calibration.proposedUpdates,
      appliedOverridesCount: bundle.calibration.appliedOverridesCount,
      arenaRunsScanned: bundle.calibration.arenaRunsScanned,
      swarmRunsScanned: bundle.calibration.swarmRunsScanned,
      ledgerEntriesScanned: bundle.calibration.ledgerEntriesScanned,
    },
    alerts: {
      totalActive: bundle.alerts.totalActive,
      unacknowledged: bundle.alerts.unacknowledged,
      critical: bundle.alerts.critical,
      warning: bundle.alerts.warning,
      info: bundle.alerts.info,
      acknowledged: bundle.alerts.acknowledged,
      resolvedHistory: bundle.alerts.resolvedHistory,
    },
    harnessAudit: {
      schemaVersion: 1,
      auditedAt: scrub(bundle.harnessAudit.auditedAt),
      entries: safeEntries,
      summary: { ...bundle.harnessAudit.summary },
    },
    launchAgent: {
      supportedPlatform: Boolean(bundle.launchAgent.supportedPlatform),
      plistInstalled: Boolean(bundle.launchAgent.plistInstalled),
      plistReadable: Boolean(bundle.launchAgent.plistReadable),
      plistSymlinkUnsafe: Boolean(bundle.launchAgent.plistSymlinkUnsafe),
      nodePathStatus: bundle.launchAgent.nodePathStatus,
      needsReinstall: Boolean(bundle.launchAgent.needsReinstall),
      advisory: scrub(bundle.launchAgent.advisory),
    },
    vault: {
      ok: Boolean(bundle.vault.ok),
      checkedCount: bundle.vault.checkedCount,
      issueCount: bundle.vault.issueCount,
      entries: bundle.vault.entries.map((e) => ({
        label: scrub(e.label),
        exists: Boolean(e.exists),
        symlinkUnsafe: Boolean(e.symlinkUnsafe),
        nonRegular: Boolean(e.nonRegular),
        ...(e.modeOctal ? { modeOctal: scrub(e.modeOctal) } : {}),
        tooPermissive: Boolean(e.tooPermissive),
      })),
    },
    ...(safeHeadroom ? { hostHeadroom: safeHeadroom } : {}),
    findings: bundle.findings.map((f) => ({
      code: scrub(f.code),
      severity: f.severity,
      component: f.component,
      summary: scrub(f.summary),
      ...(f.remediation ? { remediation: scrub(f.remediation) } : {}),
    })),
  };
}

function escapeMdCell(value: string): string {
  const cleaned = stripAnsiAndControlChars(value)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .trim();
  return cleaned || "-";
}

/**
 * Formats a `DiagnosticBundle` as a clean GitHub-Flavored Markdown diagnostic report
 * with defense-in-depth scrubbing and backslash-before-pipe Markdown table escaping.
 */
export function formatDiagnosticBundleMarkdown(bundle: DiagnosticBundle): string {
  const safe = projectSafeDiagnosticBundle(bundle);
  const lines: string[] = [];

  lines.push(`# Headrace Diagnostic Bundle (v${escapeMdCell(safe.headraceVersion)})`);
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Overall Status | ${escapeMdCell(safe.overallStatus.toUpperCase())} |`);
  lines.push(`| Generated At | ${escapeMdCell(safe.generatedAt)} |`);
  lines.push(`| Headrace Version | ${escapeMdCell(safe.headraceVersion)} |`);
  lines.push(
    `| Runtime | ${escapeMdCell(`${safe.runtime.platform}/${safe.runtime.arch} (${safe.runtime.nodeVersion})`)} |`,
  );
  lines.push("");

  // Findings
  lines.push("## Findings");
  lines.push("");
  if (safe.findings.length === 0) {
    lines.push("No diagnostic findings.");
  } else {
    lines.push("| Severity | Component | Code | Summary | Remediation |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const f of safe.findings) {
      lines.push(
        `| ${escapeMdCell(f.severity.toUpperCase())} | ${escapeMdCell(f.component)} | ${escapeMdCell(f.code)} | ${escapeMdCell(f.summary)} | ${escapeMdCell(f.remediation ?? "-")} |`,
      );
    }
  }
  lines.push("");

  // Pool Summary
  lines.push("## Pool Summary");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Total Accounts | ${safe.pool.totalAccounts} |`);
  lines.push(`| Healthy | ${safe.pool.healthyAccounts} |`);
  lines.push(`| Degraded | ${safe.pool.degradedAccounts} |`);
  lines.push(`| Throttled | ${safe.pool.throttledAccounts} |`);
  lines.push(`| Auth Expired | ${safe.pool.authExpiredAccounts} |`);
  lines.push(`| Disabled | ${safe.pool.disabledAccounts} |`);
  lines.push(
    `| Providers | ${escapeMdCell(safe.pool.providers.length > 0 ? safe.pool.providers.join(", ") : "none")} |`,
  );
  lines.push(
    `| Billing Kinds | ${escapeMdCell(safe.pool.billingKinds.length > 0 ? safe.pool.billingKinds.join(", ") : "none")} |`,
  );
  lines.push(`| Plan Groups | ${safe.pool.planGroupCount} |`);
  lines.push("");

  // Runway
  lines.push("## Quota Runway");
  lines.push("");
  lines.push(
    `- Window: ${safe.runway.windowHours}h · On Pace: ${safe.runway.summary.onPaceCount} · Surplus Expiring: ${safe.runway.summary.surplusExpiringCount} · Burning Fast: ${safe.runway.summary.burningFastCount} · Exhausted: ${safe.runway.summary.exhaustedCount}`,
  );
  if (safe.runway.summary.topAction) {
    lines.push(`- Top Action: ${escapeMdCell(safe.runway.summary.topAction)}`);
  }
  lines.push("");
  if (safe.runway.entries.length > 0) {
    lines.push("| Provider | Billing | Pool | Health | Pace | Remaining | Hours to Reset |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const e of safe.runway.entries) {
      lines.push(
        `| ${escapeMdCell(e.provider)} | ${escapeMdCell(e.billingKind)} | ${escapeMdCell(e.poolId ?? "-")} | ${escapeMdCell(e.health)} | ${escapeMdCell(e.paceStatus)} | ${e.remainingPercent !== null ? `${e.remainingPercent}%` : "-"} | ${e.hoursUntilReset !== null ? `${e.hoursUntilReset}h` : "-"} |`,
      );
    }
    lines.push("");
  }

  // Guardrails
  lines.push("## Guardrails");
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Config Health | ${escapeMdCell(safe.guardrails.health.status)} |`);
  if (safe.guardrails.health.error) {
    lines.push(`| Config Error | ${escapeMdCell(safe.guardrails.health.error)} |`);
  }
  lines.push(`| Enabled | ${safe.guardrails.enabled ? "yes" : "no"} |`);
  lines.push(`| Budget Exceeded Policy | ${escapeMdCell(safe.guardrails.onBudgetExceeded)} |`);
  lines.push(
    `| Reserve Floors | default=${safe.guardrails.hasDefaultReserveFloor ? "yes" : "no"}, providers=${safe.guardrails.providerFloorCount}, pools=${safe.guardrails.poolFloorCount} |`,
  );
  lines.push(
    `| Spend Caps | daily=${safe.guardrails.hasDailyCaps ? "yes" : "no"}, monthly=${safe.guardrails.hasMonthlyCaps ? "yes" : "no"} |`,
  );
  lines.push(`| Active Breaches | ${safe.guardrails.activeBreachCount} |`);
  lines.push(`| Protected Pools | ${safe.guardrails.protectedPoolCount} |`);
  lines.push(
    `| Current Spend (UTC) | daily $${safe.guardrails.currentSpend.dailyUsd.toFixed(4)} / monthly $${safe.guardrails.currentSpend.monthlyUsd.toFixed(4)} |`,
  );
  lines.push("");

  // Calibration & Alerts
  lines.push("## Calibration & Alerts");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(
    `| Calibration Pairs | ${safe.calibration.totalPairs} total (${safe.calibration.eligiblePairs} eligible, ${safe.calibration.proposedUpdates} proposed, ${safe.calibration.appliedOverridesCount} applied) |`,
  );
  lines.push(
    `| Scanned Sources | ${safe.calibration.arenaRunsScanned} arena, ${safe.calibration.swarmRunsScanned} swarm, ${safe.calibration.ledgerEntriesScanned} ledger |`,
  );
  lines.push(
    `| Active Alerts | ${safe.alerts.totalActive} total (${safe.alerts.critical} critical, ${safe.alerts.warning} warning, ${safe.alerts.info} info, ${safe.alerts.unacknowledged} unacked, ${safe.alerts.resolvedHistory} resolved) |`,
  );
  lines.push("");

  // Cross-Harness MCP Audit
  lines.push("## Cross-Harness MCP Audit");
  lines.push("");
  const hs = safe.harnessAudit.summary;
  lines.push(
    `- Clean: ${hs.configured_clean} · Secret Leaks: ${hs.configured_with_secret_leak} · Missing: ${hs.missing} · Uninstalled: ${hs.uninstalled} · Invalid: ${hs.invalid_config}`,
  );
  lines.push("");
  if (safe.harnessAudit.entries.length > 0) {
    lines.push("| Harness | Status | Display Path | Binary Configured | Details |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const e of safe.harnessAudit.entries) {
      const details: string[] = [];
      if (e.profileLabel) details.push(`profile=${e.profileLabel}`);
      if (e.secretReasons.length > 0) details.push(`leaks=${e.secretReasons.join(",")}`);
      if (e.error) details.push(e.error);
      lines.push(
        `| ${escapeMdCell(e.harness)} | ${escapeMdCell(e.status)} | ${escapeMdCell(e.displayPath)} | ${e.binaryConfigured ? "yes" : "no"} | ${escapeMdCell(details.join("; ") || "-")} |`,
      );
    }
    lines.push("");
  }

  // LaunchAgent
  lines.push("## LaunchAgent");
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Supported Platform | ${safe.launchAgent.supportedPlatform ? "yes" : "no"} |`);
  lines.push(`| Plist Installed | ${safe.launchAgent.plistInstalled ? "yes" : "no"} |`);
  lines.push(`| Plist Readable | ${safe.launchAgent.plistReadable ? "yes" : "no"} |`);
  lines.push(`| Symlink Unsafe | ${safe.launchAgent.plistSymlinkUnsafe ? "yes" : "no"} |`);
  lines.push(`| Node Path Status | ${escapeMdCell(safe.launchAgent.nodePathStatus)} |`);
  lines.push(`| Needs Reinstall | ${safe.launchAgent.needsReinstall ? "yes" : "no"} |`);
  lines.push(`| Advisory | ${escapeMdCell(safe.launchAgent.advisory)} |`);
  lines.push("");

  // Vault Permissions
  lines.push("## Vault Permissions");
  lines.push("");
  lines.push(
    `- Status: ${safe.vault.ok ? "OK" : "ISSUES"} (${safe.vault.checkedCount} checked, ${safe.vault.issueCount} issue(s))`,
  );
  lines.push("");
  if (safe.vault.entries.length > 0) {
    lines.push("| Entry | Exists | Mode | Symlink Unsafe | Non-Regular | Too Permissive |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const v of safe.vault.entries) {
      lines.push(
        `| ${escapeMdCell(v.label)} | ${v.exists ? "yes" : "no"} | ${escapeMdCell(v.modeOctal ?? "-")} | ${v.symlinkUnsafe ? "yes" : "no"} | ${v.nonRegular ? "yes" : "no"} | ${v.tooPermissive ? "yes" : "no"} |`,
      );
    }
    lines.push("");
  }

  // Host Headroom
  if (safe.hostHeadroom) {
    const h = safe.hostHeadroom;
    lines.push("## Host Headroom");
    lines.push("");
    lines.push("| Field | Value |");
    lines.push("| --- | --- |");
    lines.push(`| Platform / Arch | ${escapeMdCell(`${h.platform}/${h.arch}`)} |`);
    lines.push(`| CPUs / 1m Load | ${h.cpuCount} CPUs / ${h.loadAvg1m} |`);
    lines.push(
      `| Memory | ${h.freeMemoryMb} MiB free / ${h.totalMemoryMb} MiB total (${h.usedMemoryPercent}% used) |`,
    );
    if (h.freeDiskGb !== undefined) {
      lines.push(`| Free Disk | ${h.freeDiskGb} GiB |`);
    }
    if (h.swapUsedPercent !== undefined) {
      lines.push(`| Swap Used | ${h.swapUsedPercent}% |`);
    }
    if (h.admitted !== undefined) {
      lines.push(`| Admitted | ${h.admitted ? "yes" : "no"} |`);
    }
    if (h.reasons && h.reasons.length > 0) {
      lines.push(`| Reasons | ${escapeMdCell(h.reasons.join("; "))} |`);
    }
    lines.push("");
  }

  return `${stripAnsiAndControlChars(lines.join("\n").trimEnd())}\n`;
}
