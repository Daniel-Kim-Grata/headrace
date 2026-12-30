import { execFile as nodeExecFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  type AutoSyncStatus,
  assertNotSymlink,
  ensurePrivateDir,
  redactPotentialSecrets,
  resolveHeadraceHome,
  scrubSensitiveTelemetryText,
  withVaultLock,
} from "@headrace/core";

const nodeExecFileAsync = promisify(nodeExecFile);

export const LAUNCH_AGENT_LABEL = "com.headrace.gateway";
export const LAUNCH_AGENT_FILENAME = `${LAUNCH_AGENT_LABEL}.plist`;
export const DEFAULT_DAEMON_PORT = 7842;
export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PROBE_INTERVAL_SEC = 300;
export const DEFAULT_DAEMON_AUTOSYNC_INTERVAL_SEC = 300;
export const DEFAULT_DAEMON_AUTOSYNC_INTERVAL_MS = 300_000;
const MAX_TOKEN_FILE_BYTES = 4096;
const MAX_LOG_TAIL_BYTES = 512 * 1024;
const MAX_HEALTH_RESPONSE_BYTES = 64 * 1024;
const MAX_PLIST_FILE_BYTES = 64 * 1024;

export type DaemonExecFileFn = (
  command: string,
  args: readonly string[],
  options?: { timeout?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface DaemonFetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type DaemonFetchFn = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    redirect?: "error" | "follow" | "manual";
    signal?: AbortSignal;
  },
) => Promise<DaemonFetchResponseLike>;

export interface DaemonDeps {
  execFile?: DaemonExecFileFn;
  fetch?: DaemonFetchFn;
  platform?: NodeJS.Platform;
  uid?: number;
  nodePath?: string;
  binPath?: string;
  launchPath?: string;
  sleepMs?: (ms: number) => Promise<void>;
}

export interface LaunchAgentPlistOptions {
  label?: string;
  nodePath: string;
  binPath: string;
  headraceHome: string;
  port: number;
  host: string;
  probeIntervalSec: number;
  autoSyncIntervalMs?: number;
  logPath: string;
  launchPath?: string;
  authTokenFile?: string;
  adminTokenFile?: string;
  notifyMacOs?: boolean;
}

export interface DaemonPlistConfig {
  exists: boolean;
  host?: string;
  port?: number;
  authTokenFile?: string;
  adminTokenFile?: string;
  logPath?: string;
  notifyMacOs?: boolean;
}

export interface DaemonTokenFilesResult {
  authTokenPath: string;
  adminTokenPath: string;
  authTokenCreated: boolean;
  adminTokenCreated: boolean;
}

export interface DaemonLifecycleOptions {
  headraceHome?: string;
  plistDir?: string;
  port?: number;
  host?: string;
  requireAuth?: boolean;
  probeIntervalSec?: number;
  autoSyncIntervalMs?: number;
  notifyMacOs?: boolean;
  explicitPort?: boolean;
  explicitHost?: boolean;
}

export interface DaemonStatusResult {
  label: string;
  platform: NodeJS.Platform;
  plistPath: string;
  plistInstalled: boolean;
  loaded: boolean;
  running: boolean;
  pid?: number;
  lastExitCode?: number;
  serviceState?: string;
  host: string;
  port: number;
  cockpitUrl: string;
  healthUrl: string;
  healthReachable: boolean;
  healthStatus?: number;
  healthLatencyMs?: number;
  gatewayVersion?: string;
  gatewayAccounts?: number;
  autoSync?: AutoSyncStatus;
  healthError?: string;
  logPath: string;
  requireAuth: boolean;
  authTokenPath?: string;
  adminTokenPath?: string;
}

export interface DaemonInstallResult {
  label: string;
  platform: NodeJS.Platform;
  plistPath: string;
  logPath: string;
  host: string;
  port: number;
  probeIntervalSec: number;
  autoSyncIntervalMs: number;
  notifyMacOs?: boolean;
  requireAuth: boolean;
  authTokenPath?: string;
  adminTokenPath?: string;
  authTokenCreated?: boolean;
  adminTokenCreated?: boolean;
  validatedWithPlutil: boolean;
  loaded: boolean;
  note?: string;
}

export interface DaemonActionResult {
  action: "uninstall" | "start" | "stop" | "restart";
  label: string;
  platform: NodeJS.Platform;
  plistPath: string;
  ok: boolean;
  plistRemoved?: boolean;
  unloaded?: boolean;
  loaded?: boolean;
  message: string;
}

export interface DaemonLogsResult {
  logPath: string;
  exists: boolean;
  linesRequested: number;
  lines: string[];
}

const defaultExecFile: DaemonExecFileFn = async (command, args, options) => {
  const res = await nodeExecFileAsync(command, [...args], {
    timeout: options?.timeout ?? 8_000,
    env: options?.env,
    maxBuffer: 2 * 1024 * 1024,
    encoding: "utf8",
  });
  return {
    stdout: typeof res.stdout === "string" ? res.stdout : String(res.stdout ?? ""),
    stderr: typeof res.stderr === "string" ? res.stderr : String(res.stderr ?? ""),
  };
};

const defaultFetch: DaemonFetchFn = async (url, init) => {
  const res = await globalThis.fetch(url, init);
  return {
    ok: res.ok,
    status: res.status,
    text: () => res.text(),
  };
};

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function assertNoControlChars(value: string, label: string): string {
  if (hasControlChars(value)) {
    throw new Error(`Invalid ${label}: control characters are not allowed.`);
  }
  return value;
}

function escapeXml(value: string): string {
  return assertNoControlChars(value, "plist value")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

/**
 * Resolves the absolute path to `@headrace/cli`'s compiled `dist/bin.js` entrypoint.
 */
export function resolveCliBinPath(moduleUrl: string = import.meta.url): string {
  const dir = path.dirname(fileURLToPath(moduleUrl));
  if (path.basename(dir) === "src") {
    return path.resolve(dir, "..", "dist", "bin.js");
  }
  return path.resolve(dir, "bin.js");
}

export function resolveDefaultLaunchPath(): string {
  const localBin = path.join(os.homedir(), ".local", "bin");
  const segments = [localBin, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  return [...new Set(segments)].join(":");
}

export function resolvePlistPath(plistDir?: string): string {
  const dir = plistDir
    ? path.resolve(plistDir)
    : path.join(os.homedir(), "Library", "LaunchAgents");
  return path.join(dir, LAUNCH_AGENT_FILENAME);
}

export function resolveDaemonLogPath(headraceHome?: string): string {
  return path.join(path.resolve(resolveHeadraceHome(headraceHome)), "logs", "gateway.log");
}

function resolveUid(deps?: DaemonDeps): number {
  if (typeof deps?.uid === "number" && Number.isInteger(deps.uid) && deps.uid >= 0) {
    return deps.uid;
  }
  if (typeof process.getuid === "function") {
    return process.getuid();
  }
  return 501;
}

const RFC1123_HOSTNAME_REGEX =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function isLoopbackDaemonHost(host: string): boolean {
  const unbracketed =
    host.startsWith("[") && host.endsWith("]")
      ? host.slice(1, -1).toLowerCase()
      : host.toLowerCase();
  return unbracketed === "127.0.0.1" || unbracketed === "localhost" || unbracketed === "::1";
}

function resolveSafeHost(rawHost: string | undefined): string {
  const host = (rawHost ?? DEFAULT_DAEMON_HOST).trim();
  if (
    !host ||
    host.length > 253 ||
    /\s/.test(host) ||
    hasControlChars(host) ||
    host.startsWith("-") ||
    /[/?#@\\]/.test(host)
  ) {
    throw new Error(`Invalid daemon host '${String(rawHost)}'.`);
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    const inner = host.slice(1, -1);
    if (isIP(inner) === 6) {
      return inner;
    }
    throw new Error(`Invalid daemon IPv6 host '${String(rawHost)}'.`);
  }
  if (isIP(host) !== 0) {
    return host;
  }
  if (RFC1123_HOSTNAME_REGEX.test(host)) {
    return host;
  }
  throw new Error(
    `Invalid daemon host '${String(rawHost)}': must be a valid hostname or IP literal without URL metacharacters or port.`,
  );
}

function resolveProbeHost(host: string): string {
  if (host === "0.0.0.0" || host === "::" || host === "[::]") {
    return "127.0.0.1";
  }
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

function isTokenPathInsideVault(candidatePath: string, headraceHome: string): boolean {
  try {
    const st = fs.lstatSync(candidatePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const vaultRoot = path.join(headraceHome, "vault");
    const realVault = fs.realpathSync(vaultRoot);
    const realCand = fs.realpathSync(candidatePath);
    const rel = path.relative(realVault, realCand);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function readBoundedUtf8FromFd(fd: number, maxBytes: number, filePath: string): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.allocUnsafe(Math.min(8192, Math.max(1, maxBytes)));
  let total = 0;
  while (true) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) {
      throw new Error(`File '${filePath}' exceeds ${maxBytes}-byte limit.`);
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Reads a gateway token from a file (first line, trimmed). Refuses symlinks, non-regular
 * files, empty tokens, oversized files, and files readable by group/other on POSIX systems.
 */
export function readGatewayTokenFile(filePath: string): string {
  // O_NONBLOCK: a FIFO (or other special file) must not hang `headrace serve` at startup;
  // it is rejected below as not a regular file.
  const fd = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Gateway token file '${filePath}' is not a regular file.`);
    }
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw new Error(
        `Gateway token file '${filePath}' must not be readable by group or others (chmod 600).`,
      );
    }
    if (st.size > MAX_TOKEN_FILE_BYTES) {
      throw new Error(`Gateway token file '${filePath}' is too large.`);
    }
    const token =
      readBoundedUtf8FromFd(fd, MAX_TOKEN_FILE_BYTES, filePath).split(/\r?\n/)[0]?.trim() ?? "";
    if (!token) {
      throw new Error(`Gateway token file '${filePath}' is empty.`);
    }
    return token;
  } finally {
    fs.closeSync(fd);
  }
}

export function parseAutoSyncStatus(
  raw: unknown,
  scrubSecret?: string,
): AutoSyncStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.enabled !== "boolean" ||
    typeof obj.intervalMs !== "number" ||
    !Number.isFinite(obj.intervalMs) ||
    obj.intervalMs < 0 ||
    typeof obj.running !== "boolean" ||
    typeof obj.runsTotal !== "number" ||
    !Number.isFinite(obj.runsTotal) ||
    obj.runsTotal < 0
  ) {
    return undefined;
  }
  if (obj.lastRunAt !== null && typeof obj.lastRunAt !== "string") {
    return undefined;
  }
  if (obj.lastSuccessAt !== null && typeof obj.lastSuccessAt !== "string") {
    return undefined;
  }
  if (obj.lastError !== null && typeof obj.lastError !== "string") {
    return undefined;
  }
  const scrubError = (value: string): string => {
    const stripped = scrubSecret ? value.split(scrubSecret).join("[REDACTED]") : value;
    return scrubSensitiveTelemetryText(redactPotentialSecrets(stripped));
  };
  return {
    enabled: obj.enabled,
    intervalMs: Math.round(obj.intervalMs),
    running: obj.running,
    lastRunAt: obj.lastRunAt,
    lastSuccessAt: obj.lastSuccessAt,
    lastError: obj.lastError !== null ? scrubError(obj.lastError) : null,
    runsTotal: Math.floor(obj.runsTotal),
    ...(typeof obj.lastAddedCount === "number" &&
    Number.isInteger(obj.lastAddedCount) &&
    obj.lastAddedCount >= 0
      ? { lastAddedCount: obj.lastAddedCount }
      : {}),
    ...(typeof obj.lastUpdatedCount === "number" &&
    Number.isInteger(obj.lastUpdatedCount) &&
    obj.lastUpdatedCount >= 0
      ? { lastUpdatedCount: obj.lastUpdatedCount }
      : {}),
  };
}

function readPrivateTokenFileIfExists(filePath: string): string | null {
  assertNotSymlink(filePath);
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Token file '${filePath}' is not a regular file.`);
    }
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw new Error(`Token file '${filePath}' must have 0600 permissions.`);
    }
    if (st.size > MAX_TOKEN_FILE_BYTES) {
      throw new Error(`Token file '${filePath}' exceeds ${MAX_TOKEN_FILE_BYTES}-byte limit.`);
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const token = buf.subarray(0, offset).toString("utf8").split(/\r?\n/)[0]?.trim() ?? "";
    if (!/^[\x21-\x7e]{32,}$/.test(token)) {
      throw new Error(
        `Token file '${filePath}' must contain a single-line printable ASCII token (>= 32 chars).`,
      );
    }
    return token;
  } finally {
    fs.closeSync(fd);
  }
}

function writeExclusivePrivateToken(targetPath: string, token: string): boolean {
  const dir = path.dirname(targetPath);
  ensurePrivateDir(dir);
  assertNotSymlink(targetPath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${randomUUID()}`,
  );
  let fd: number | undefined;
  let tmpCreated = false;
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    tmpCreated = true;
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    fs.writeSync(fd, `${token}\n`, undefined, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try {
      fs.linkSync(tmpPath, targetPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw err;
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    if (tmpCreated) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore temp cleanup race.
      }
    }
  }
}

/**
 * Ensures separate `0600` 256-bit hex auth & admin token files exist under
 * `$HEADRACE_HOME/vault/` without ever returning or logging raw token values.
 */
export async function ensureDaemonTokenFiles(
  headraceHome?: string,
): Promise<DaemonTokenFilesResult> {
  const resolvedHome = path.resolve(resolveHeadraceHome(headraceHome));
  const vaultDir = path.join(resolvedHome, "vault");
  const locksDir = path.join(vaultDir, "locks");
  ensurePrivateDir(resolvedHome);
  ensurePrivateDir(vaultDir);
  ensurePrivateDir(locksDir);

  const authTokenPath = path.join(vaultDir, "gateway-auth.token");
  const adminTokenPath = path.join(vaultDir, "gateway-admin.token");

  return withVaultLock(
    locksDir,
    "daemon-gateway-tokens",
    async () => {
      let authToken = readPrivateTokenFileIfExists(authTokenPath);
      let authTokenCreated = false;
      if (authToken === null) {
        const fresh = randomBytes(32).toString("hex");
        authTokenCreated = writeExclusivePrivateToken(authTokenPath, fresh);
        authToken = readPrivateTokenFileIfExists(authTokenPath);
        if (authToken === null) {
          throw new Error(`Failed to persist gateway auth token at ${authTokenPath}.`);
        }
      }

      let adminToken = readPrivateTokenFileIfExists(adminTokenPath);
      let adminTokenCreated = false;
      if (adminToken === null) {
        let freshAdmin = randomBytes(32).toString("hex");
        while (freshAdmin === authToken) {
          freshAdmin = randomBytes(32).toString("hex");
        }
        adminTokenCreated = writeExclusivePrivateToken(adminTokenPath, freshAdmin);
        adminToken = readPrivateTokenFileIfExists(adminTokenPath);
        if (adminToken === null) {
          throw new Error(`Failed to persist gateway admin token at ${adminTokenPath}.`);
        }
      }

      if (adminToken === authToken) {
        throw new Error(
          `Gateway auth token (${authTokenPath}) and admin token (${adminTokenPath}) must be distinct.`,
        );
      }

      return {
        authTokenPath,
        adminTokenPath,
        authTokenCreated,
        adminTokenCreated,
      };
    },
    { timeoutMs: 10_000 },
  );
}

/**
 * Generates a valid macOS LaunchAgent XML plist for `com.headrace.gateway`.
 * Never embeds secrets; passes `--auth-token-file` and `--admin-token-file` paths only.
 */
export function generateLaunchAgentPlist(options: LaunchAgentPlistOptions): string {
  const label = options.label ?? LAUNCH_AGENT_LABEL;
  const nodePath = path.resolve(assertNoControlChars(options.nodePath, "nodePath"));
  const binPath = path.resolve(assertNoControlChars(options.binPath, "binPath"));
  const headraceHome = path.resolve(assertNoControlChars(options.headraceHome, "headraceHome"));
  const logPath = path.resolve(assertNoControlChars(options.logPath, "logPath"));
  const host = resolveSafeHost(options.host);
  const launchPath = assertNoControlChars(
    options.launchPath ?? resolveDefaultLaunchPath(),
    "launchPath",
  );

  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`Invalid daemon port '${String(options.port)}': expected integer in 1..65535.`);
  }
  if (
    !Number.isInteger(options.probeIntervalSec) ||
    options.probeIntervalSec < 0 ||
    options.probeIntervalSec > 86_400
  ) {
    throw new Error(
      `Invalid daemon probe interval '${String(options.probeIntervalSec)}': expected integer in 0..86400.`,
    );
  }
  const autoSyncIntervalMs =
    options.autoSyncIntervalMs !== undefined
      ? options.autoSyncIntervalMs
      : DEFAULT_DAEMON_AUTOSYNC_INTERVAL_MS;
  if (
    !Number.isInteger(autoSyncIntervalMs) ||
    autoSyncIntervalMs < 0 ||
    autoSyncIntervalMs > 86_400_000
  ) {
    throw new Error(
      `Invalid daemon autoSyncIntervalMs '${String(options.autoSyncIntervalMs)}': expected integer in 0..86400000.`,
    );
  }

  const programArgs: string[] = [
    nodePath,
    binPath,
    "serve",
    "--port",
    String(options.port),
    "--host",
    host,
    "--probe-interval",
    String(options.probeIntervalSec),
    "--home",
    headraceHome,
  ];

  if (options.authTokenFile) {
    programArgs.push(
      "--auth-token-file",
      path.resolve(assertNoControlChars(options.authTokenFile, "authTokenFile")),
    );
  }
  if (options.adminTokenFile) {
    programArgs.push(
      "--admin-token-file",
      path.resolve(assertNoControlChars(options.adminTokenFile, "adminTokenFile")),
    );
  }

  const argsXml = programArgs.map((arg) => `      <string>${escapeXml(arg)}</string>`).join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "  <dict>",
    "    <key>Label</key>",
    `    <string>${escapeXml(label)}</string>`,
    "    <key>ProgramArguments</key>",
    "    <array>",
    argsXml,
    "    </array>",
    "    <key>EnvironmentVariables</key>",
    "    <dict>",
    "      <key>PATH</key>",
    `      <string>${escapeXml(launchPath)}</string>`,
    "      <key>HEADRACE_HOME</key>",
    `      <string>${escapeXml(headraceHome)}</string>`,
    "      <key>HEADRACE_AUTOSYNC_INTERVAL_MS</key>",
    `      <string>${autoSyncIntervalMs}</string>`,
    ...(options.notifyMacOs === true
      ? ["      <key>HEADRACE_NOTIFY_MACOS</key>", "      <string>1</string>"]
      : []),
    "    </dict>",
    "    <key>WorkingDirectory</key>",
    `    <string>${escapeXml(headraceHome)}</string>`,
    "    <key>StandardOutPath</key>",
    `    <string>${escapeXml(logPath)}</string>`,
    "    <key>StandardErrorPath</key>",
    `    <string>${escapeXml(logPath)}</string>`,
    "    <key>RunAtLoad</key>",
    "    <true/>",
    "    <key>KeepAlive</key>",
    "    <dict>",
    "      <key>SuccessfulExit</key>",
    "      <false/>",
    "    </dict>",
    "    <key>ProcessType</key>",
    "    <string>Interactive</string>",
    "    <key>LimitLoadToSessionType</key>",
    "    <string>Aqua</string>",
    "    <key>ThrottleInterval</key>",
    "    <integer>5</integer>",
    "  </dict>",
    "</plist>",
    "",
  ].join("\n");
}

function writeFileAtomic(targetPath: string, content: string, mode = 0o644): void {
  const dir = path.dirname(targetPath);
  assertNotSymlink(dir);
  fs.mkdirSync(dir, { recursive: true });
  assertNotSymlink(targetPath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${randomUUID()}`,
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      mode,
    );
    try {
      fs.fchmodSync(fd, mode);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    fs.writeSync(fd, content, undefined, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup failure.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup race.
    }
    throw err;
  }
}

interface ParsedPlistMeta {
  host?: string;
  port?: number;
  authTokenFile?: string;
  adminTokenFile?: string;
  logPath?: string;
  notifyMacOs?: boolean;
}

function readPlistMetaIfExists(plistPath: string): { exists: boolean; meta: ParsedPlistMeta } {
  let fd: number;
  try {
    fd = fs.openSync(
      plistPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return { exists: false, meta: {} };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_PLIST_FILE_BYTES) {
      return { exists: false, meta: {} };
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const xml = buf.subarray(0, offset).toString("utf8");
    const strings: string[] = [];
    const argBlock = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(xml);
    if (argBlock?.[1]) {
      for (const m of argBlock[1].matchAll(/<string>([\s\S]*?)<\/string>/gi)) {
        if (m[1] !== undefined) strings.push(unescapeXml(m[1]));
      }
    }
    const meta: ParsedPlistMeta = {};
    for (let i = 0; i < strings.length; i += 1) {
      const tok = strings[i];
      const next = strings[i + 1];
      if (tok === "--port" && next && /^\d+$/.test(next)) {
        meta.port = Number(next);
      } else if (tok === "--host" && next) {
        meta.host = next;
      } else if (tok === "--auth-token-file" && next) {
        meta.authTokenFile = next;
      } else if (tok === "--admin-token-file" && next) {
        meta.adminTokenFile = next;
      }
    }
    const logMatch = /<key>StandardOutPath<\/key>\s*<string>([\s\S]*?)<\/string>/i.exec(xml);
    if (logMatch?.[1]) {
      meta.logPath = unescapeXml(logMatch[1]);
    }
    if (/<key>HEADRACE_NOTIFY_MACOS<\/key>\s*<string>1<\/string>/i.test(xml)) {
      meta.notifyMacOs = true;
    }
    return { exists: true, meta };
  } catch {
    return { exists: false, meta: {} };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }
}

export function readDaemonPlistConfig(plistDir?: string): DaemonPlistConfig {
  const plistPath = resolvePlistPath(plistDir);
  const { exists, meta } = readPlistMetaIfExists(plistPath);
  return {
    exists,
    ...(meta.host !== undefined ? { host: meta.host } : {}),
    ...(meta.port !== undefined ? { port: meta.port } : {}),
    ...(meta.authTokenFile !== undefined ? { authTokenFile: meta.authTokenFile } : {}),
    ...(meta.adminTokenFile !== undefined ? { adminTokenFile: meta.adminTokenFile } : {}),
    ...(meta.logPath !== undefined ? { logPath: meta.logPath } : {}),
    ...(meta.notifyMacOs === true ? { notifyMacOs: true } : {}),
  };
}

function parseLaunchctlPrint(stdout: string): {
  loaded: boolean;
  running: boolean;
  pid?: number;
  lastExitCode?: number;
  serviceState?: string;
} {
  const pidMatch = /\bpid\s*=\s*(\d+)/i.exec(stdout);
  const stateMatch = /\bstate\s*=\s*([^\n]+)/i.exec(stdout);
  const exitMatch = /\blast exit code\s*=\s*(-?\d+)/i.exec(stdout);
  const pid = pidMatch?.[1] ? Number(pidMatch[1]) : undefined;
  const serviceState = stateMatch?.[1]?.trim();
  const lastExitCode = exitMatch?.[1] ? Number(exitMatch[1]) : undefined;
  const running =
    (pid !== undefined && Number.isFinite(pid) && pid > 0) ||
    serviceState?.toLowerCase() === "running";
  return {
    loaded: true,
    running,
    ...(pid !== undefined && Number.isFinite(pid) && pid > 0 ? { pid } : {}),
    ...(lastExitCode !== undefined && Number.isFinite(lastExitCode) ? { lastExitCode } : {}),
    ...(serviceState ? { serviceState } : {}),
  };
}

const BOOTSTRAP_MAX_ATTEMPTS = 3;
const BOOTSTRAP_RETRY_BASE_DELAY_MS = 350;

const defaultSleepMs = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isTransientLaunchctlBootstrapError(err: unknown): boolean {
  const parts: string[] = [];
  if (err instanceof Error && typeof err.message === "string") {
    parts.push(err.message);
  } else if (typeof err === "string") {
    parts.push(err);
  }
  if (err && typeof err === "object") {
    const rec = err as { stderr?: unknown; stdout?: unknown };
    if (typeof rec.stderr === "string") {
      parts.push(rec.stderr);
    } else if (Buffer.isBuffer(rec.stderr)) {
      parts.push(rec.stderr.toString("utf8"));
    }
    if (typeof rec.stdout === "string") {
      parts.push(rec.stdout);
    } else if (Buffer.isBuffer(rec.stdout)) {
      parts.push(rec.stdout.toString("utf8"));
    }
  }
  return /Bootstrap failed:\s*5\b|Input\/output error/i.test(parts.join("\n"));
}

async function bootstrapLaunchAgentWithRetry(
  execFile: DaemonExecFileFn,
  domain: string,
  plistPath: string,
  sleepMs: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; attempt <= BOOTSTRAP_MAX_ATTEMPTS; attempt += 1) {
    try {
      await execFile("launchctl", ["bootstrap", domain, plistPath], { timeout: 8_000 });
      return;
    } catch (err) {
      if (attempt >= BOOTSTRAP_MAX_ATTEMPTS || !isTransientLaunchctlBootstrapError(err)) {
        throw err;
      }
      await sleepMs(BOOTSTRAP_RETRY_BASE_DELAY_MS * attempt);
    }
  }
}

export function resolveStableNodeExecPath(execPath = process.execPath): string {
  const candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node"];
  try {
    const resolvedExec = fs.realpathSync(execPath);
    for (const candidate of candidates) {
      try {
        if (fs.realpathSync(candidate) === resolvedExec) {
          return candidate;
        }
      } catch {
        // Ignore missing candidate symlink
      }
    }
  } catch {
    // Fall back to execPath if realpath fails
  }
  return execPath;
}

export async function installDaemon(
  options: DaemonLifecycleOptions = {},
  deps: DaemonDeps = {},
): Promise<DaemonInstallResult> {
  const execFile = deps.execFile ?? defaultExecFile;
  const sleepMs = deps.sleepMs ?? defaultSleepMs;
  const platform = deps.platform ?? os.platform();
  const headraceHome = path.resolve(resolveHeadraceHome(options.headraceHome));
  const plistPath = resolvePlistPath(options.plistDir);
  const logDir = path.join(headraceHome, "logs");
  const logPath = path.join(logDir, "gateway.log");
  const port = options.port ?? DEFAULT_DAEMON_PORT;
  const host = resolveSafeHost(options.host);
  const probeIntervalSec = options.probeIntervalSec ?? DEFAULT_DAEMON_PROBE_INTERVAL_SEC;
  const autoSyncIntervalMs = options.autoSyncIntervalMs ?? DEFAULT_DAEMON_AUTOSYNC_INTERVAL_MS;
  const notifyMacOs = options.notifyMacOs === true;
  const requireAuth = options.requireAuth === true;

  if (!isLoopbackDaemonHost(host) && !requireAuth) {
    throw new Error(
      `Refusing non-loopback daemon bind '${host}' without '--require-auth' (startGateway requires auth tokens for non-loopback hosts).`,
    );
  }

  ensurePrivateDir(headraceHome);
  ensurePrivateDir(logDir);

  let tokens: DaemonTokenFilesResult | undefined;
  if (requireAuth) {
    tokens = await ensureDaemonTokenFiles(headraceHome);
  }

  const xml = generateLaunchAgentPlist({
    label: LAUNCH_AGENT_LABEL,
    nodePath: deps.nodePath ?? resolveStableNodeExecPath(),
    binPath: deps.binPath ?? resolveCliBinPath(),
    headraceHome,
    port,
    host,
    probeIntervalSec,
    autoSyncIntervalMs,
    logPath,
    launchPath: deps.launchPath,
    authTokenFile: tokens?.authTokenPath,
    adminTokenFile: tokens?.adminTokenPath,
    notifyMacOs,
  });

  writeFileAtomic(plistPath, xml, 0o644);

  let validatedWithPlutil = false;
  let loaded = false;
  let note: string | undefined;

  if (platform === "darwin") {
    try {
      await execFile("plutil", ["-lint", "-s", plistPath], { timeout: 5_000 });
      validatedWithPlutil = true;
    } catch (err) {
      const msg = scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err));
      throw new Error(`Generated LaunchAgent plist failed plutil validation: ${msg}`);
    }

    const uid = resolveUid(deps);
    const domain = `gui/${uid}`;
    const serviceTarget = `${domain}/${LAUNCH_AGENT_LABEL}`;

    // Ignore bootout errors if the LaunchAgent is not currently loaded.
    await execFile("launchctl", ["bootout", serviceTarget], { timeout: 8_000 }).catch(() => {});
    await bootstrapLaunchAgentWithRetry(execFile, domain, plistPath, sleepMs);
    loaded = true;
  } else {
    note = `LaunchAgent plist written, but launchctl load was skipped on non-macOS platform '${platform}'.`;
  }

  return {
    label: LAUNCH_AGENT_LABEL,
    platform,
    plistPath,
    logPath,
    host,
    port,
    probeIntervalSec,
    autoSyncIntervalMs,
    ...(notifyMacOs ? { notifyMacOs: true } : {}),
    requireAuth,
    ...(tokens
      ? {
          authTokenPath: tokens.authTokenPath,
          adminTokenPath: tokens.adminTokenPath,
          authTokenCreated: tokens.authTokenCreated,
          adminTokenCreated: tokens.adminTokenCreated,
        }
      : {}),
    validatedWithPlutil,
    loaded,
    ...(note ? { note } : {}),
  };
}

export async function uninstallDaemon(
  options: DaemonLifecycleOptions = {},
  deps: DaemonDeps = {},
): Promise<DaemonActionResult> {
  const execFile = deps.execFile ?? defaultExecFile;
  const platform = deps.platform ?? os.platform();
  const plistPath = resolvePlistPath(options.plistDir);

  let unloaded = false;
  if (platform === "darwin") {
    const uid = resolveUid(deps);
    try {
      await execFile("launchctl", ["bootout", `gui/${uid}/${LAUNCH_AGENT_LABEL}`], {
        timeout: 8_000,
      });
      unloaded = true;
    } catch {
      unloaded = false;
    }
  }

  let plistRemoved = false;
  assertNotSymlink(plistPath);
  try {
    fs.unlinkSync(plistPath);
    plistRemoved = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  return {
    action: "uninstall",
    label: LAUNCH_AGENT_LABEL,
    platform,
    plistPath,
    ok: true,
    plistRemoved,
    unloaded,
    message: plistRemoved
      ? `Uninstalled LaunchAgent ${LAUNCH_AGENT_LABEL} (${plistPath}).`
      : `LaunchAgent ${LAUNCH_AGENT_LABEL} was not installed (${plistPath}).`,
  };
}

export async function startDaemon(
  options: DaemonLifecycleOptions = {},
  deps: DaemonDeps = {},
): Promise<DaemonActionResult> {
  const execFile = deps.execFile ?? defaultExecFile;
  const platform = deps.platform ?? os.platform();
  const plistPath = resolvePlistPath(options.plistDir);
  const { exists } = readPlistMetaIfExists(plistPath);
  if (!exists) {
    return {
      action: "start",
      label: LAUNCH_AGENT_LABEL,
      platform,
      plistPath,
      ok: false,
      loaded: false,
      message: `LaunchAgent plist not found at ${plistPath}. Run 'headrace daemon install' first.`,
    };
  }
  if (platform !== "darwin") {
    return {
      action: "start",
      label: LAUNCH_AGENT_LABEL,
      platform,
      plistPath,
      ok: false,
      loaded: false,
      message: `LaunchAgent start is only supported on macOS (current platform: ${platform}).`,
    };
  }

  const uid = resolveUid(deps);
  const domain = `gui/${uid}`;
  const serviceTarget = `${domain}/${LAUNCH_AGENT_LABEL}`;

  const isLoaded = await execFile("launchctl", ["print", serviceTarget], { timeout: 5_000 })
    .then(() => true)
    .catch(() => false);

  if (!isLoaded) {
    await execFile("launchctl", ["bootstrap", domain, plistPath], { timeout: 8_000 });
  } else {
    await execFile("launchctl", ["kickstart", serviceTarget], { timeout: 8_000 });
  }

  return {
    action: "start",
    label: LAUNCH_AGENT_LABEL,
    platform,
    plistPath,
    ok: true,
    loaded: true,
    message: `Started LaunchAgent ${LAUNCH_AGENT_LABEL}.`,
  };
}

export async function stopDaemon(
  options: DaemonLifecycleOptions = {},
  deps: DaemonDeps = {},
): Promise<DaemonActionResult> {
  const execFile = deps.execFile ?? defaultExecFile;
  const platform = deps.platform ?? os.platform();
  const plistPath = resolvePlistPath(options.plistDir);

  if (platform !== "darwin") {
    return {
      action: "stop",
      label: LAUNCH_AGENT_LABEL,
      platform,
      plistPath,
      ok: false,
      unloaded: false,
      message: `LaunchAgent stop is only supported on macOS (current platform: ${platform}).`,
    };
  }

  const uid = resolveUid(deps);
  const serviceTarget = `gui/${uid}/${LAUNCH_AGENT_LABEL}`;
  let unloaded = false;
  try {
    await execFile("launchctl", ["bootout", serviceTarget], { timeout: 8_000 });
    unloaded = true;
  } catch {
    unloaded = false;
  }

  return {
    action: "stop",
    label: LAUNCH_AGENT_LABEL,
    platform,
    plistPath,
    ok: true,
    unloaded,
    message: unloaded
      ? `Stopped LaunchAgent ${LAUNCH_AGENT_LABEL}.`
      : `LaunchAgent ${LAUNCH_AGENT_LABEL} was not running.`,
  };
}

export async function restartDaemon(
  options: DaemonLifecycleOptions = {},
  deps: DaemonDeps = {},
): Promise<DaemonActionResult> {
  const execFile = deps.execFile ?? defaultExecFile;
  const sleepMs = deps.sleepMs ?? defaultSleepMs;
  const platform = deps.platform ?? os.platform();
  const plistPath = resolvePlistPath(options.plistDir);
  const { exists } = readPlistMetaIfExists(plistPath);

  if (!exists) {
    return {
      action: "restart",
      label: LAUNCH_AGENT_LABEL,
      platform,
      plistPath,
      ok: false,
      loaded: false,
      message: `LaunchAgent plist not found at ${plistPath}. Run 'headrace daemon install' first.`,
    };
  }
  if (platform !== "darwin") {
    return {
      action: "restart",
      label: LAUNCH_AGENT_LABEL,
      platform,
      plistPath,
      ok: false,
      loaded: false,
      message: `LaunchAgent restart is only supported on macOS (current platform: ${platform}).`,
    };
  }

  const uid = resolveUid(deps);
  const domain = `gui/${uid}`;
  const serviceTarget = `${domain}/${LAUNCH_AGENT_LABEL}`;

  try {
    await execFile("launchctl", ["kickstart", "-k", serviceTarget], { timeout: 8_000 });
  } catch {
    await execFile("launchctl", ["bootout", serviceTarget], { timeout: 8_000 }).catch(() => {});
    await bootstrapLaunchAgentWithRetry(execFile, domain, plistPath, sleepMs);
  }

  return {
    action: "restart",
    label: LAUNCH_AGENT_LABEL,
    platform,
    plistPath,
    ok: true,
    loaded: true,
    message: `Restarted LaunchAgent ${LAUNCH_AGENT_LABEL}.`,
  };
}

export async function getDaemonStatus(
  options: DaemonLifecycleOptions = {},
  deps: DaemonDeps = {},
): Promise<DaemonStatusResult> {
  const execFile = deps.execFile ?? defaultExecFile;
  const fetchFn = deps.fetch ?? defaultFetch;
  const platform = deps.platform ?? os.platform();
  const headraceHome = path.resolve(resolveHeadraceHome(options.headraceHome));
  const plistPath = resolvePlistPath(options.plistDir);
  const { exists: plistInstalled, meta } = readPlistMetaIfExists(plistPath);

  const host = resolveSafeHost(
    options.explicitHost ? options.host : (meta.host ?? options.host ?? DEFAULT_DAEMON_HOST),
  );
  const port = options.explicitPort
    ? (options.port ?? DEFAULT_DAEMON_PORT)
    : (meta.port ?? options.port ?? DEFAULT_DAEMON_PORT);
  const logPath = meta.logPath ?? resolveDaemonLogPath(headraceHome);
  const requireAuth = Boolean(meta.authTokenFile) || options.requireAuth === true;

  let loaded = false;
  let running = false;
  let pid: number | undefined;
  let lastExitCode: number | undefined;
  let serviceState: string | undefined;

  if (platform === "darwin") {
    const uid = resolveUid(deps);
    const serviceTarget = `gui/${uid}/${LAUNCH_AGENT_LABEL}`;
    try {
      const res = await execFile("launchctl", ["print", serviceTarget], { timeout: 4_000 });
      const parsed = parseLaunchctlPrint(res.stdout);
      loaded = parsed.loaded;
      running = parsed.running;
      pid = parsed.pid;
      lastExitCode = parsed.lastExitCode;
      serviceState = parsed.serviceState;
    } catch {
      loaded = false;
      running = false;
    }
  }

  const probeHost = resolveProbeHost(host);
  const probeIsLoopback = isLoopbackDaemonHost(probeHost);

  let healthUrl: string;
  try {
    const parsedHealthUrl = new URL(`http://${probeHost}:${port}/health`);
    if (
      parsedHealthUrl.protocol !== "http:" ||
      parsedHealthUrl.pathname !== "/health" ||
      parsedHealthUrl.username !== "" ||
      parsedHealthUrl.password !== ""
    ) {
      throw new Error("Unexpected health URL structure.");
    }
    healthUrl = parsedHealthUrl.toString();
  } catch (err) {
    throw new Error(
      `Invalid daemon health probe URL for host '${host}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const cockpitUrl = healthUrl.replace(/\/health$/, "/");

  const safePlistAuthTokenFile =
    meta.authTokenFile && isTokenPathInsideVault(meta.authTokenFile, headraceHome)
      ? meta.authTokenFile
      : undefined;
  const safePlistAdminTokenFile =
    meta.adminTokenFile && isTokenPathInsideVault(meta.adminTokenFile, headraceHome)
      ? meta.adminTokenFile
      : undefined;

  const defaultAuthTokenPath = path.join(headraceHome, "vault", "gateway-auth.token");
  const legacyGatewayTokenPath = path.join(headraceHome, "vault", "gateway.token");
  const defaultAdminTokenPath = path.join(headraceHome, "vault", "gateway-admin.token");

  const useDefaultVaultFallback = requireAuth;
  const authTokenPath =
    safePlistAuthTokenFile ??
    (useDefaultVaultFallback
      ? isTokenPathInsideVault(defaultAuthTokenPath, headraceHome)
        ? defaultAuthTokenPath
        : isTokenPathInsideVault(legacyGatewayTokenPath, headraceHome)
          ? legacyGatewayTokenPath
          : undefined
      : undefined);
  const adminTokenPath =
    safePlistAdminTokenFile ??
    (useDefaultVaultFallback && isTokenPathInsideVault(defaultAdminTokenPath, headraceHome)
      ? defaultAdminTokenPath
      : undefined);

  let bearerToken: string | undefined;
  // NEVER send private Bearer tokens over plaintext HTTP to non-loopback hosts, and restrict
  // plist-supplied authTokenFile auto-reads strictly to `$HEADRACE_HOME/vault/`.
  if (probeIsLoopback) {
    const tokenCandidates = [
      safePlistAuthTokenFile,
      defaultAuthTokenPath,
      legacyGatewayTokenPath,
    ].filter((p): p is string => Boolean(p));

    for (const candidate of tokenCandidates) {
      try {
        const tok = readPrivateTokenFileIfExists(candidate);
        if (tok) {
          bearerToken = tok;
          break;
        }
      } catch {
        // Ignore unreadable candidate token files during status check.
      }
    }
  }

  let healthReachable = false;
  let healthStatus: number | undefined;
  let healthLatencyMs: number | undefined;
  let gatewayVersion: string | undefined;
  let gatewayAccounts: number | undefined;
  let autoSync: AutoSyncStatus | undefined;
  let healthError: string | undefined;

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  try {
    const res = await fetchFn(healthUrl, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
      },
      redirect: "error",
      signal: controller.signal,
    });
    healthStatus = res.status;
    healthLatencyMs = Math.max(0, Date.now() - started);
    const raw = (await res.text()).slice(0, MAX_HEALTH_RESPONSE_BYTES);
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }
    if (res.ok && body?.service === "headrace-gateway" && body?.status === "ok") {
      healthReachable = true;
      if (typeof body.version === "string") gatewayVersion = body.version;
      if (typeof body.accounts === "number") gatewayAccounts = body.accounts;
      autoSync = parseAutoSyncStatus(body.autoSync, bearerToken);
    } else {
      healthError = `HTTP ${res.status}`;
    }
  } catch (err) {
    const rawErr = err instanceof Error ? err.message : String(err);
    const scrubbed = bearerToken ? rawErr.split(bearerToken).join("[REDACTED]") : rawErr;
    healthError = scrubSensitiveTelemetryText(scrubbed);
  } finally {
    clearTimeout(timer);
  }

  return {
    label: LAUNCH_AGENT_LABEL,
    platform,
    plistPath,
    plistInstalled,
    loaded,
    running,
    ...(pid !== undefined ? { pid } : {}),
    ...(lastExitCode !== undefined ? { lastExitCode } : {}),
    ...(serviceState ? { serviceState } : {}),
    host,
    port,
    cockpitUrl,
    healthUrl,
    healthReachable,
    ...(healthStatus !== undefined ? { healthStatus } : {}),
    ...(healthLatencyMs !== undefined ? { healthLatencyMs } : {}),
    ...(gatewayVersion ? { gatewayVersion } : {}),
    ...(gatewayAccounts !== undefined ? { gatewayAccounts } : {}),
    ...(autoSync ? { autoSync } : {}),
    ...(healthError ? { healthError } : {}),
    logPath,
    requireAuth,
    ...(authTokenPath ? { authTokenPath } : {}),
    ...(adminTokenPath ? { adminTokenPath } : {}),
  };
}

export function readDaemonLogs(headraceHome?: string, lines = 50): DaemonLogsResult {
  const safeLines = Math.max(1, Math.min(5_000, Math.floor(lines)));
  const logPath = resolveDaemonLogPath(headraceHome);
  assertNotSymlink(logPath);

  let fd: number;
  try {
    fd = fs.openSync(
      logPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { logPath, exists: false, linesRequested: safeLines, lines: [] };
    }
    throw err;
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Daemon log path '${logPath}' is not a regular file.`);
    }
    if (st.size === 0) {
      return { logPath, exists: true, linesRequested: safeLines, lines: [] };
    }
    const bytesToRead = Math.min(st.size, MAX_LOG_TAIL_BYTES);
    const offset = st.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const firstNl = text.indexOf("\n");
      text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
    }
    const allLines = text
      .split(/\r?\n/)
      .filter((line, idx, arr) => !(idx === arr.length - 1 && line === ""))
      .map((line) => redactPotentialSecrets(line));
    return {
      logPath,
      exists: true,
      linesRequested: safeLines,
      lines: allLines.slice(-safeLines),
    };
  } finally {
    fs.closeSync(fd);
  }
}
