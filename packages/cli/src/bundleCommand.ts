import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AccountRecord,
  type DiagnosticBundle,
  type HeadraceStore,
  buildDiagnosticBundle,
  computePoolRunwayReport,
  formatDiagnosticBundleMarkdown,
  projectSafeDiagnosticBundle,
  redactLocalPathsInTelemetryText,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
  stripAnsiAndControlChars,
} from "@headrace/core";
import { evaluateHostHeadroom, probeHostHeadroom } from "@headrace/sandboxes";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_BUNDLE_BYTES = 8 * 1024 * 1024;
const VALID_BUNDLE_FORMATS = new Set<"md" | "json">(["md", "json"]);

const HEADRACE_TOKEN_REGEX = /(?<![A-Za-z0-9_])(?:hrgw|hr)_[A-Za-z0-9._-]{8,}/gi;
const GLPAT_TOKEN_REGEX = /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{6,}/gi;
const API_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}|sk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{8,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{6,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|xai-[A-Za-z0-9]{16,}|(?:gsk|hf)_[A-Za-z0-9]{16,}|ya29\.[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9]))/gi;
const HEX_TOKEN_REGEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/gi;
const BEARER_INLINE_REGEX = /\bBearer[ \t]+\S{4,}/gi;
const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_USER_PATH_REGEX = /(?:\/Users|\/home)\/[^\s"'`<>|;:,)]+/g;
const WINDOWS_USER_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)]+/gi;
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|user|sub|cus|proj|sess|workspace)_[A-Za-z0-9_-]{4,}(?![A-Za-z0-9])/gi;
const REDACTION_PLACEHOLDER_REGEX = /\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]/g;

const RESERVED_MARKDOWN_USERNAME_WORDS = new Set([
  "headrace",
  "diagnostic",
  "bundle",
  "gateway",
  "launchagent",
  "node",
  "darwin",
  "linux",
  "win32",
  "arm64",
  "x64",
  "field",
  "value",
  "status",
  "metric",
  "summary",
  "findings",
  "runtime",
  "version",
  "severity",
  "component",
  "code",
  "remediation",
  "pool",
  "runway",
  "quota",
  "guardrails",
  "calibration",
  "alerts",
  "harness",
  "mcp",
  "vault",
  "headroom",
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
  "warn",
  "error",
  "info",
  "yes",
  "none",
]);

const BUNDLE_USAGE = [
  "Usage:",
  "  headrace bundle [--format md|json] [--out <file>] [--gateway <url>]",
  "                  [--auth-token-file <path>] [--plist-dir <dir>] [--json]",
].join("\n");

export interface BundleCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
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

function collectHomeDirs(homeDir: string): string[] {
  const dirs = new Set<string>();
  const addWithReal = (candidate: string | undefined) => {
    if (!candidate) return;
    const resolved = path.resolve(candidate);
    if (resolved && resolved !== "/") dirs.add(resolved);
    if (candidate && candidate !== "/") dirs.add(candidate);
    try {
      const real = fs.realpathSync(resolved);
      if (real && real !== "/") dirs.add(real);
    } catch {
      // Ignore unresolvable paths.
    }
  };
  addWithReal(homeDir);
  try {
    addWithReal(os.homedir());
  } catch {
    // Ignore missing home directory.
  }
  return [...dirs].sort((a, b) => b.length - a.length);
}

function redactHostUsername(text: string, osUsername: string | undefined): string {
  if (
    !osUsername ||
    osUsername.length < 3 ||
    RESERVED_MARKDOWN_USERNAME_WORDS.has(osUsername.toLowerCase())
  ) {
    return text;
  }
  const userRegex = new RegExp(escapeRegexLiteral(osUsername), "gi");
  return replaceOutsideRedactionPlaceholders(text, (segment) =>
    segment.replace(userRegex, "[redacted-user]"),
  );
}

function makeScrubber(
  tokens: Array<string | undefined>,
  homeDir: string,
): (text: string) => string {
  const active = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  const homeDirs = collectHomeDirs(homeDir);
  const osUsername = getHostOsUsername();
  return (text: string): string => {
    let out = stripAnsiAndControlChars(text);
    for (const tok of active) {
      out = out.split(tok).join("[REDACTED]");
    }
    for (const dir of homeDirs) {
      out = out.replace(
        new RegExp(`${escapeRegexLiteral(dir)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "g"),
        "[redacted-path]",
      );
    }
    out = out
      .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
      .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
      .replace(GLPAT_TOKEN_REGEX, "[REDACTED]")
      .replace(API_TOKEN_REGEX, "[REDACTED]")
      .replace(HEX_TOKEN_REGEX, "[REDACTED]");
    out = scrubSensitiveTelemetryText(
      redactPotentialSecrets(redactLocalPathsInTelemetryText(out, homeDir)),
    );
    return redactHostUsername(out, osUsername);
  };
}

/**
 * Defense-in-depth multiline Markdown scrubber for `--gateway --format md` responses:
 * strips 7-bit CSI/OSC + 8-bit C1 ANSI sequences and non-printable controls while
 * preserving `\n`, and scrubs gateway auth tokens, secret patterns, home paths, PII,
 * and host OS username.
 */
function scrubGatewayMarkdown(
  raw: string,
  tokens: Array<string | undefined>,
  homeDir: string,
): string {
  const active = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  const homeDirs = collectHomeDirs(homeDir);
  const osUsername = getHostOsUsername();

  let out = stripAnsiAndControlChars(raw).replace(/\r\n/g, "\n").replace(/\r/g, "");
  for (const tok of active) {
    out = out.split(tok).join("[REDACTED]");
  }

  out = out
    .replace(FILE_URI_REGEX, "[redacted-path]")
    .replace(WINDOWS_USER_PATH_REGEX, "[redacted-path]");
  for (const dir of homeDirs) {
    out = out.replace(
      new RegExp(`${escapeRegexLiteral(dir)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "g"),
      "[redacted-path]",
    );
  }
  out = out
    .replace(POSIX_USER_PATH_REGEX, "[redacted-path]")
    .replace(WINDOWS_USER_PATH_REGEX, "[redacted-path]")
    .replace(FILE_URI_REGEX, "[redacted-path]");

  out = redactPotentialSecrets(out)
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(GLPAT_TOKEN_REGEX, "[REDACTED]")
    .replace(API_TOKEN_REGEX, "[REDACTED]")
    .replace(HEX_TOKEN_REGEX, "[REDACTED]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]");

  return redactHostUsername(out, osUsername);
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

function assertSafeDestinationPath(resolvedOut: string): void {
  let destStat: fs.Stats | null = null;
  try {
    destStat = fs.lstatSync(resolvedOut);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  if (destStat) {
    if (destStat.isSymbolicLink()) {
      throw new Error(`Refusing to write diagnostic bundle to symlinked path: ${resolvedOut}`);
    }
    if (destStat.isDirectory()) {
      throw new Error(`Refusing to write diagnostic bundle to directory path: ${resolvedOut}`);
    }
    if (destStat.isFIFO() || !destStat.isFile()) {
      throw new Error(
        `Refusing to write diagnostic bundle to non-regular file (FIFO/device/socket): ${resolvedOut}`,
      );
    }
  }
}

/**
 * Verifies every ancestor directory component from root down to `parentDir`, strictly
 * refusing symlinks (except OS-managed macOS `/var`, `/tmp`, `/etc` -> `private/...`)
 * and non-directories, and verifying `parentDir` itself exists as a real directory.
 */
function assertSafeParentAndAncestors(parentDir: string): void {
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
        throw new Error(`Output parent directory does not exist: ${parentDir}`);
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      if (isMacOsSystemRootSymlink(cursor)) {
        let targetStat: fs.Stats;
        try {
          targetStat = fs.statSync(cursor);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            throw new Error(`Output parent directory does not exist: ${parentDir}`);
          }
          throw err;
        }
        if (!targetStat.isDirectory()) {
          throw new Error(
            isFinalParent
              ? `Output parent path is not a regular directory: ${parentDir}`
              : `Output ancestor path is not a regular directory: ${cursor}`,
          );
        }
        continue;
      }
      throw new Error(
        isFinalParent
          ? `Refusing to write inside symlinked parent directory: ${cursor}`
          : `Refusing to write under symlinked ancestor directory: ${cursor}`,
      );
    }
    if (st.isFIFO() || !st.isDirectory()) {
      throw new Error(`Output ancestor path is not a regular directory: ${cursor}`);
    }
  }

  // Final direct check on parentDir itself (covers rootDir and macOS root symlinks cleanly).
  let finalStat: fs.Stats;
  try {
    finalStat = fs.lstatSync(parentDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Output parent directory does not exist: ${parentDir}`);
    }
    throw err;
  }
  if (finalStat.isSymbolicLink()) {
    if (isMacOsSystemRootSymlink(parentDir)) {
      let resolvedParentStat: fs.Stats;
      try {
        resolvedParentStat = fs.statSync(parentDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(`Output parent directory does not exist: ${parentDir}`);
        }
        throw err;
      }
      if (!resolvedParentStat.isDirectory()) {
        throw new Error(`Output parent path is not a regular directory: ${parentDir}`);
      }
      return;
    }
    throw new Error(`Refusing to write inside symlinked parent directory: ${parentDir}`);
  }
  if (finalStat.isFIFO() || !finalStat.isDirectory()) {
    throw new Error(`Output parent path is not a regular directory: ${parentDir}`);
  }
}

/**
 * Crash-safe atomic output writer with 0600 permissions, O_EXCL|O_NOFOLLOW, fchmodSync,
 * fsyncSync, pre-rename re-verify, renameSync, and strict refusal of symlinks (target,
 * parent, and ancestor dirs), directories, and FIFOs.
 */
function writeBundleOutputAtomic(rawOutPath: string, content: string): string {
  const resolvedOut = path.resolve(rawOutPath);
  const parentDir = path.dirname(resolvedOut);
  assertSafeParentAndAncestors(parentDir);
  assertSafeDestinationPath(resolvedOut);

  const tmpPath = path.join(parentDir, `.headrace-bundle.tmp.${process.pid}.${randomUUID()}`);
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
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.byteLength) {
      const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
      if (written <= 0) break;
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    // Re-verify ancestor, parent, and destination safety right before atomic rename.
    assertSafeParentAndAncestors(parentDir);
    assertSafeDestinationPath(resolvedOut);
    fs.renameSync(tmpPath, resolvedOut);
    return resolvedOut;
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
      // Ignore cleanup error if temp file was never created.
    }
    throw err;
  }
}

function buildLocalHostHeadroom(nowMs: number): DiagnosticBundle["hostHeadroom"] {
  const snap = probeHostHeadroom(os.tmpdir(), nowMs);
  const { diskPath: _omittedHostPath, ...safeSnap } = snap;
  const evaluation = evaluateHostHeadroom(safeSnap);
  const usedMemoryPercent = Number.isFinite(safeSnap.memoryFreePercent)
    ? Math.max(0, Math.min(100, Math.round((100 - safeSnap.memoryFreePercent) * 10) / 10))
    : safeSnap.totalMemMb > 0
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round(((safeSnap.totalMemMb - safeSnap.freeMemMb) / safeSnap.totalMemMb) * 1000) /
              10,
          ),
        )
      : 0;

  return {
    platform: safeSnap.platform,
    arch: process.arch,
    cpuCount: safeSnap.cpuCount,
    loadAvg1m: safeSnap.loadAvg1m,
    totalMemoryMb: safeSnap.totalMemMb,
    freeMemoryMb: safeSnap.freeMemMb,
    usedMemoryPercent,
    ...(safeSnap.freeDiskGb !== undefined ? { freeDiskGb: safeSnap.freeDiskGb } : {}),
    ...(safeSnap.swapUsedPercent !== undefined
      ? { swapUsedPercent: safeSnap.swapUsedPercent }
      : {}),
    admitted: evaluation.admitted,
    reasons: [...evaluation.reasons],
  };
}

/**
 * Executes:
 * `headrace bundle [--format md|json] [--out <file>] [--gateway <url>] [--auth-token-file <path>] [--plist-dir <dir>] [--json]`
 */
export async function runBundleCommand(options: BundleCommandOptions): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = options;

  if (flags.help === true) {
    io.stdout(BUNDLE_USAGE);
    return 0;
  }

  if (positionals.length > 0) {
    io.stderr(`Unexpected argument '${positionals[0]}'.\n${BUNDLE_USAGE}`);
    return 1;
  }

  const asJsonFlag = flags.json === true;
  let format: "md" | "json";
  if (flags.format !== undefined) {
    if (
      typeof flags.format !== "string" ||
      !VALID_BUNDLE_FORMATS.has(flags.format as "md" | "json")
    ) {
      io.stderr("Flag '--format' must be 'md' or 'json'.");
      return 1;
    }
    format = flags.format as "md" | "json";
  } else {
    format = asJsonFlag ? "json" : "md";
  }

  let outFilePath: string | undefined;
  if (flags.out !== undefined) {
    if (typeof flags.out !== "string" || !flags.out.trim()) {
      io.stderr("Flag '--out' requires a non-empty file path.");
      return 1;
    }
    for (let i = 0; i < flags.out.length; i += 1) {
      const code = flags.out.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) {
        io.stderr("Flag '--out' path must not contain control characters.");
        return 1;
      }
    }
    outFilePath = flags.out.trim();
  }

  const userHomeDir =
    deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME ?? os.homedir();
  const plistDir =
    typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
      ? flags["plist-dir"].trim()
      : undefined;

  const emitPayload = (
    payload: string,
    meta: { source: "gateway" | "local"; overallStatus?: DiagnosticBundle["overallStatus"] },
  ): number => {
    if (outFilePath) {
      try {
        const writtenPath = writeBundleOutputAtomic(outFilePath, payload);
        if (asJsonFlag) {
          io.stdout(
            JSON.stringify(
              {
                exported: writtenPath,
                format,
                source: meta.source,
                bytes: Buffer.byteLength(payload, "utf8"),
                ...(meta.overallStatus ? { overallStatus: meta.overallStatus } : {}),
              },
              null,
              2,
            ),
          );
        } else {
          io.stdout(`Exported diagnostic bundle (${format}) to ${writtenPath}`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    io.stdout(payload.endsWith("\n") ? payload.slice(0, -1) : payload);
    return 0;
  };

  // Remote / Loopback Gateway Mode (`--gateway <url>`)
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid loopback HTTP or HTTPS URL.");
      return 1;
    }
    const rawGatewayUrl = flags.gateway.trim();
    try {
      validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--gateway' URL.");
      return 1;
    }

    let authTokenFile: string | undefined;
    if (flags["auth-token-file"] !== undefined) {
      if (typeof flags["auth-token-file"] !== "string" || !flags["auth-token-file"].trim()) {
        io.stderr("Flag '--auth-token-file' requires a non-empty file path.");
        return 1;
      }
      authTokenFile = flags["auth-token-file"].trim();
    }

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        allowAdmin: false,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env: deps?.watchEnv ?? deps?.mcpEnv,
        readTokenFile: helpers.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(
        scrubSensitiveTelemetryText(
          redactPotentialSecrets(err instanceof Error ? err.message : String(err)),
        ),
      );
      return 1;
    }

    const scrub = makeScrubber([target.authToken], userHomeDir);
    const fetchFn = deps?.fetch ?? fetch;
    const headers: Record<string, string> = {};
    if (target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }

    try {
      const res = await fetchFn(`${target.url}/api/diagnostics/bundle?format=${format}`, {
        method: "GET",
        headers,
        redirect: "error",
        signal: io.signal,
      });
      const bodyText = await readBoundedResponseText(res, MAX_GATEWAY_BUNDLE_BYTES);
      if (!res.ok) {
        let errMsg = `Gateway returned HTTP ${res.status}.`;
        try {
          const parsed = JSON.parse(bodyText) as { error?: unknown };
          if (typeof parsed.error === "string") errMsg = parsed.error;
        } catch {
          // Non-JSON error body.
        }
        io.stderr(scrub(errMsg));
        return 1;
      }

      if (format === "json") {
        let parsed: DiagnosticBundle;
        try {
          parsed = projectSafeDiagnosticBundle(
            JSON.parse(bodyText) as DiagnosticBundle,
            userHomeDir,
          );
        } catch {
          io.stderr("Gateway returned malformed JSON diagnostic bundle.");
          return 1;
        }
        return emitPayload(`${JSON.stringify(parsed, null, 2)}\n`, {
          source: "gateway",
          overallStatus: parsed.overallStatus,
        });
      }

      const scrubbedMd = scrubGatewayMarkdown(bodyText, [target.authToken], userHomeDir);
      const mdPayload = scrubbedMd.endsWith("\n") ? scrubbedMd : `${scrubbedMd}\n`;
      return emitPayload(mdPayload, { source: "gateway" });
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Local Offline Bundle Mode
  try {
    const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
    let accounts: AccountRecord[] = [];
    try {
      accounts = store.loadPool();
    } catch {
      accounts = [];
    }

    const runway = computePoolRunwayReport({ accounts, nowMs });
    const hostHeadroom = buildLocalHostHeadroom(nowMs);
    const bundle = buildDiagnosticBundle({
      store,
      accounts,
      runway,
      hostHeadroom,
      homeDir: userHomeDir,
      plistDir,
      platform: deps?.platform ?? deps?.daemon?.platform ?? process.platform,
      nowMs,
    });

    const payload =
      format === "json"
        ? `${JSON.stringify(bundle, null, 2)}\n`
        : formatDiagnosticBundleMarkdown(bundle);

    return emitPayload(payload, {
      source: "local",
      overallStatus: bundle.overallStatus,
    });
  } catch (err) {
    io.stderr(
      scrubSensitiveTelemetryText(
        redactPotentialSecrets(
          redactLocalPathsInTelemetryText(
            err instanceof Error ? err.message : String(err),
            userHomeDir,
          ),
        ),
      ),
    );
    return 1;
  }
}
