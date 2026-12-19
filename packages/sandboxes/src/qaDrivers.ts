import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnCliProcess } from "@headrace/adapters";
import type { SandboxExecutionResult } from "./container.js";
import { type VerificationVerdict, writeEvidencePack } from "./evidencePack.js";
import { type HostHeadroomPolicy, withHostHeadroomGate } from "./headroomGate.js";
import { resolveSandboxTimeoutMs } from "./timeouts.js";

const VALID_PLAYWRIGHT_PROJECTS = new Set(["chromium", "firefox", "webkit"]);
const PROTOCOL_PREFIX_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const MAX_COLLECTED_ARTIFACTS = 16;
const MAX_ARTIFACT_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB per artifact
const MAX_TOTAL_ARTIFACT_BYTES = 32 * 1024 * 1024; // 32 MiB total per Evidence Pack
const MAX_ARTIFACT_DEPTH = 4;
const MAX_VISITED_DIRS = 64;
const MAX_SCANNED_ENTRIES_PER_DIR = 512;

export interface ResolvedPlaywrightInvocation {
  binary: string;
  prefixArgs: string[];
}

function normalizePathForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" || platform === "win32" ? p.toLowerCase() : p;
}

function isStrictChildPath(
  parentDir: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normParent = normalizePathForCompare(parentDir, platform);
  const normTarget = normalizePathForCompare(targetPath, platform);
  if (normParent.endsWith("/") || normParent.endsWith("\\")) {
    return normTarget.startsWith(normParent);
  }
  if (platform === "win32") {
    return normTarget.startsWith(`${normParent}\\`) || normTarget.startsWith(`${normParent}/`);
  }
  return normTarget.startsWith(`${normParent}/`);
}

function realpathOrResolved(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function isOwnedNotWorldWritable(st: fs.Stats, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return true;
  if ((st.mode & 0o002) !== 0) return false;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
  return true;
}

/**
 * Resolves a project-local Playwright invocation by walking up from canonicalized `cwd`
 * (bounded to 16 levels). Never traverses into world-writable/foreign-owned directories,
 * `os.tmpdir()`, filesystem root, or above `$HOME`; requires `node_modules` (and `.bin`
 * on POSIX) to be real non-symlink directories owned by the current user; and verifies
 * the resolved target stays strictly inside that directory's `node_modules` tree.
 * On Windows, returns `{ binary: process.execPath, prefixArgs: [cliJs] }` instead of a
 * `.cmd` wrapper so Node >= 22 `shell: false` spawns never fail with `EINVAL`.
 */
export function resolveLocalPlaywrightInvocation(
  cwd?: string,
  platform: NodeJS.Platform = process.platform,
): ResolvedPlaywrightInvocation | undefined {
  let startDir: string;
  try {
    startDir = fs.realpathSync.native(path.resolve(cwd ?? process.cwd()));
  } catch {
    return undefined;
  }

  const homeDir = realpathOrResolved(os.homedir());
  const tmpDir = realpathOrResolved(os.tmpdir());
  const normStart = normalizePathForCompare(startDir, platform);
  const normHome = normalizePathForCompare(homeDir, platform);
  const normTmp = normalizePathForCompare(tmpDir, platform);

  let current = startDir;
  for (let depth = 0; depth < 16; depth += 1) {
    const root = path.parse(current).root;
    if (current === root) break;
    const normCurrent = normalizePathForCompare(current, platform);
    if (normCurrent === normTmp) break;
    if (normCurrent === normHome && normCurrent !== normStart) break;

    try {
      const curStat = fs.lstatSync(current);
      if (
        curStat.isSymbolicLink() ||
        !curStat.isDirectory() ||
        !isOwnedNotWorldWritable(curStat, platform)
      ) {
        break;
      }
    } catch {
      break;
    }

    const nodeModulesDir = path.join(current, "node_modules");
    try {
      const nmStat = fs.lstatSync(nodeModulesDir);
      if (
        !nmStat.isSymbolicLink() &&
        nmStat.isDirectory() &&
        isOwnedNotWorldWritable(nmStat, platform)
      ) {
        const realNodeModules = fs.realpathSync.native(nodeModulesDir);
        if (
          normalizePathForCompare(realNodeModules, platform) ===
          normalizePathForCompare(nodeModulesDir, platform)
        ) {
          if (platform === "win32") {
            const winCandidates = [
              path.join(nodeModulesDir, "@playwright", "test", "cli.js"),
              path.join(nodeModulesDir, "playwright", "cli.js"),
            ];
            for (const cliJs of winCandidates) {
              try {
                const realCli = fs.realpathSync.native(cliJs);
                const cliStat = fs.lstatSync(realCli);
                if (
                  !cliStat.isSymbolicLink() &&
                  cliStat.isFile() &&
                  isStrictChildPath(realNodeModules, realCli, platform)
                ) {
                  return { binary: process.execPath, prefixArgs: [realCli] };
                }
              } catch {
                // Continue checking fallback package path.
              }
            }
          } else {
            const binDir = path.join(nodeModulesDir, ".bin");
            const binDirStat = fs.lstatSync(binDir);
            if (
              !binDirStat.isSymbolicLink() &&
              binDirStat.isDirectory() &&
              isOwnedNotWorldWritable(binDirStat, platform)
            ) {
              const candidate = path.join(binDir, "playwright");
              const realCandidate = fs.realpathSync.native(candidate);
              const targetStat = fs.lstatSync(realCandidate);
              if (
                !targetStat.isSymbolicLink() &&
                targetStat.isFile() &&
                (targetStat.mode & 0o111) !== 0 &&
                isOwnedNotWorldWritable(targetStat, platform) &&
                isStrictChildPath(realNodeModules, realCandidate, platform)
              ) {
                return { binary: realCandidate, prefixArgs: [] };
              }
            }
          }
        }
      }
    } catch {
      // Missing or inaccessible node_modules; continue walking up.
    }

    if (normCurrent === normHome) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return undefined;
}

/**
 * Convenience wrapper returning a directly spawnable local Playwright binary path on POSIX.
 * On Windows, use `resolveLocalPlaywrightInvocation` which executes the JS CLI via `node`.
 */
export function resolveLocalPlaywrightBinary(
  cwd?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const resolved = resolveLocalPlaywrightInvocation(cwd, platform);
  return resolved && resolved.prefixArgs.length === 0 ? resolved.binary : undefined;
}

function isSafeArtifactSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0")
  );
}

function entryPriority(entry: fs.Dirent, depth: number): number {
  const hidden = entry.name.startsWith(".");
  if (hidden) return 3;
  if (entry.isFile()) {
    const lower = entry.name.toLowerCase();
    if (depth === 0 && (lower === "manifest.json" || lower === "console.ndjson")) {
      return 2;
    }
    return 0;
  }
  if (entry.isDirectory()) return 1;
  return 3;
}

function tryRegisterArtifactPath(
  relPath: string,
  seenFileKeys: Set<string>,
  seenDirKeys: Set<string>,
): boolean {
  const normKey = relPath.toLowerCase();
  if (seenFileKeys.has(normKey) || seenDirKeys.has(normKey)) return false;
  const parts = normKey.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    if (seenFileKeys.has(parts.slice(0, i).join("/"))) {
      return false;
    }
  }
  seenFileKeys.add(normKey);
  for (let i = 1; i < parts.length; i += 1) {
    seenDirKeys.add(parts.slice(0, i).join("/"));
  }
  return true;
}

function collectOutputArtifacts(
  outputDir: string,
): Array<{ relativePath: string; content: Buffer }> {
  let realOutputDir: string;
  try {
    const rootStat = fs.lstatSync(outputDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
    realOutputDir = fs.realpathSync.native(outputDir);
  } catch {
    return [];
  }

  const artifacts: Array<{ relativePath: string; content: Buffer }> = [];
  const seenFileKeys = new Set<string>(["console.ndjson", "manifest.json"]);
  const seenDirKeys = new Set<string>();
  let totalBytes = 0;
  let visitedDirs = 0;

  const visitDir = (dirPath: string, relSegments: string[], depth: number): void => {
    if (
      artifacts.length >= MAX_COLLECTED_ARTIFACTS ||
      depth > MAX_ARTIFACT_DEPTH ||
      visitedDirs >= MAX_VISITED_DIRS
    ) {
      return;
    }

    let entries: fs.Dirent[];
    try {
      const dirStat = fs.lstatSync(dirPath);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
      if (depth > 0) {
        const realDir = fs.realpathSync.native(dirPath);
        if (!isStrictChildPath(realOutputDir, realDir)) return;
      }
      visitedDirs += 1;
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => {
      const pDiff = entryPriority(a, depth) - entryPriority(b, depth);
      if (pDiff !== 0) return pDiff;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });

    const scanLimit = Math.min(entries.length, MAX_SCANNED_ENTRIES_PER_DIR);
    for (let idx = 0; idx < scanLimit; idx += 1) {
      const entry = entries[idx];
      if (!entry || artifacts.length >= MAX_COLLECTED_ARTIFACTS) break;
      if (entry.isSymbolicLink() || !isSafeArtifactSegment(entry.name)) continue;

      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        visitDir(full, [...relSegments, entry.name], depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      try {
        const fd = fs.openSync(
          full,
          fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
        );
        try {
          const st = fs.fstatSync(fd);
          if (
            !st.isFile() ||
            st.size === 0 ||
            st.size > MAX_ARTIFACT_FILE_BYTES ||
            totalBytes + st.size > MAX_TOTAL_ARTIFACT_BYTES
          ) {
            continue;
          }

          // Re-verify canonical containment and inode match after open to close intermediate-dir TOCTOU.
          const realFile = fs.realpathSync.native(full);
          const postLstat = fs.lstatSync(full);
          if (
            !isStrictChildPath(realOutputDir, realFile) ||
            postLstat.isSymbolicLink() ||
            !postLstat.isFile() ||
            postLstat.dev !== st.dev ||
            postLstat.ino !== st.ino
          ) {
            continue;
          }

          const buf = Buffer.alloc(st.size);
          let bytesRead = 0;
          while (bytesRead < st.size) {
            const n = fs.readSync(fd, buf, bytesRead, st.size - bytesRead, bytesRead);
            if (n <= 0) break;
            bytesRead += n;
          }
          if (bytesRead <= 0) continue;

          const lowerName = entry.name.toLowerCase();
          const isReservedRoot =
            relSegments.length === 0 &&
            (lowerName === "manifest.json" || lowerName === "console.ndjson");

          let relPath = isReservedRoot
            ? `artifacts/${entry.name}`
            : [...relSegments, entry.name].join("/");

          if (!tryRegisterArtifactPath(relPath, seenFileKeys, seenDirKeys)) {
            if (isReservedRoot) {
              const fallbackRel = `reserved-artifacts/${entry.name}`;
              if (!tryRegisterArtifactPath(fallbackRel, seenFileKeys, seenDirKeys)) {
                continue;
              }
              relPath = fallbackRel;
            } else {
              continue;
            }
          }

          totalBytes += bytesRead;
          artifacts.push({ relativePath: relPath, content: buf.subarray(0, bytesRead) });
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // Skip unreadable artifacts cleanly.
      }
    }
  };

  visitDir(outputDir, [], 0);
  return artifacts;
}

const PLAYWRIGHT_INFRA_PATTERNS = [
  "executable doesn't exist",
  "browsertype.launch",
  "unknown command 'test'",
  "cannot find package '@playwright/test'",
  "cannot find module '@playwright/test'",
  "cannot find package 'playwright/test'",
  "cannot find module 'playwright/test'",
];

function matchesPlaywrightInfraPattern(text: string): boolean {
  const lower = text.toLowerCase();
  return PLAYWRIGHT_INFRA_PATTERNS.some((pattern) => lower.includes(pattern));
}

function parsePlaywrightJsonReport(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const obj = JSON.parse(candidate);
      if (
        obj &&
        typeof obj === "object" &&
        !Array.isArray(obj) &&
        (Array.isArray((obj as Record<string, unknown>).suites) ||
          Array.isArray((obj as Record<string, unknown>).errors))
      ) {
        return obj as Record<string, unknown>;
      }
    } catch {
      // Not valid JSON.
    }
    return null;
  };

  if (trimmed.startsWith("{")) {
    const direct = tryParse(trimmed);
    if (direct) return direct;
  }

  // Fallback for configs/dotenv emitting leading or trailing log lines around the JSON report.
  const endIdx = trimmed.lastIndexOf("}");
  if (endIdx < 0) return null;
  let searchFrom = 0;
  for (let attempts = 0; attempts < 32 && searchFrom <= endIdx; attempts += 1) {
    const braceIdx =
      searchFrom === 0 && trimmed.startsWith("{") ? 0 : trimmed.indexOf("\n{", searchFrom);
    if (braceIdx < 0 || braceIdx > endIdx) break;
    const startIdx = braceIdx === 0 ? 0 : braceIdx + 1;
    const parsed = tryParse(trimmed.slice(startIdx, endIdx + 1));
    if (parsed) return parsed;
    searchFrom = startIdx + 1;
  }
  return null;
}

function jsonReportHasInfraError(root: Record<string, unknown>): boolean {
  if (Array.isArray(root.errors)) {
    for (const err of root.errors) {
      if (
        err &&
        typeof err === "object" &&
        typeof (err as { message?: unknown }).message === "string" &&
        matchesPlaywrightInfraPattern((err as { message: string }).message)
      ) {
        return true;
      }
    }
  }

  let visitedNodes = 0;
  const maxNodes = 10_000;

  const visitSuites = (suites: unknown, depth: number): boolean => {
    if (!Array.isArray(suites) || depth > 16 || visitedNodes >= maxNodes) return false;
    for (const suite of suites) {
      if (visitedNodes >= maxNodes) return false;
      visitedNodes += 1;
      if (!suite || typeof suite !== "object") continue;
      const s = suite as Record<string, unknown>;
      if (Array.isArray(s.specs)) {
        for (const spec of s.specs) {
          if (visitedNodes >= maxNodes) return false;
          visitedNodes += 1;
          if (!spec || typeof spec !== "object") continue;
          const tests = (spec as Record<string, unknown>).tests;
          if (!Array.isArray(tests)) continue;
          for (const test of tests) {
            if (visitedNodes >= maxNodes) return false;
            visitedNodes += 1;
            if (!test || typeof test !== "object") continue;
            const results = (test as Record<string, unknown>).results;
            if (!Array.isArray(results)) continue;
            for (const res of results) {
              if (visitedNodes >= maxNodes) return false;
              visitedNodes += 1;
              if (!res || typeof res !== "object") continue;
              const r = res as Record<string, unknown>;
              const err = r.error as { message?: unknown } | undefined;
              if (
                err &&
                typeof err.message === "string" &&
                matchesPlaywrightInfraPattern(err.message)
              ) {
                return true;
              }
              if (Array.isArray(r.errors)) {
                for (const item of r.errors) {
                  if (
                    item &&
                    typeof item === "object" &&
                    typeof (item as { message?: unknown }).message === "string" &&
                    matchesPlaywrightInfraPattern((item as { message: string }).message)
                  ) {
                    return true;
                  }
                }
              }
            }
          }
        }
      }
      if (Array.isArray(s.suites) && visitSuites(s.suites, depth + 1)) {
        return true;
      }
    }
    return false;
  };

  return visitSuites(root.suites, 0);
}

export function isPlaywrightInfraError(stderr: string, stdout: string): boolean {
  const lowerStderr = stderr.toLowerCase();
  if (lowerStderr.includes("enoent") || matchesPlaywrightInfraPattern(lowerStderr)) {
    return true;
  }
  const report = parsePlaywrightJsonReport(stdout);
  return report ? jsonReportHasInfraError(report) : false;
}

/**
 * Playwright's installed-browser cache for the real user. The QA env swaps `HOME` for a temp
 * dir, which would otherwise hide the cache and make every run fail "Executable doesn't exist".
 */
export function defaultPlaywrightBrowsersPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (env.PLAYWRIGHT_BROWSERS_PATH) return env.PLAYWRIGHT_BROWSERS_PATH;
  if (platform === "darwin") return path.join(homeDir, "Library", "Caches", "ms-playwright");
  if (platform === "win32") {
    return path.join(env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local"), "ms-playwright");
  }
  return path.join(env.XDG_CACHE_HOME ?? path.join(homeDir, ".cache"), "ms-playwright");
}

function buildIsolatedQaEnv(tempHome: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: process.env.LANG ?? "en_US.UTF-8",
    TERM: "dumb",
    HOME: tempHome,
    TMPDIR: tempHome,
    CI: "true",
    PLAYWRIGHT_BROWSERS_PATH: defaultPlaywrightBrowsersPath(),
    ...extra,
  };
}

function assertSafeArg(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("\0")) {
    throw new Error(`Unsafe ${label} argument: '${value}'`);
  }
  return trimmed;
}

function assertLocalMediaFilePath(value: string, label: string): string {
  const safe = assertSafeArg(value, label);
  if (PROTOCOL_PREFIX_REGEX.test(safe)) {
    throw new Error(`Refusing protocol-prefixed media path for ${label}: '${value}'`);
  }
  return path.resolve(safe);
}

export interface PlaywrightQaPlan {
  command: string[];
  env: Record<string, string>;
  expectedArtifacts: string[];
}

/**
 * Compiles a zero-shell-interpolation Tier 3 Playwright QA command capturing
 * video, trace, HAR, and JSON test output for QA Evidence Packs.
 */
export function buildPlaywrightQaCommand(options: {
  testFile?: string;
  baseUrl: string;
  outputDir: string;
  persona?: string;
  project?: "chromium" | "firefox" | "webkit";
}): PlaywrightQaPlan {
  const parsedUrl = new URL(options.baseUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Invalid Playwright baseUrl protocol: ${parsedUrl.protocol}`);
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error("Playwright baseUrl must not embed credentials.");
  }
  if (options.project !== undefined && !VALID_PLAYWRIGHT_PROJECTS.has(options.project)) {
    throw new Error(`Invalid Playwright project: '${String(options.project)}'`);
  }

  const outDir = path.resolve(options.outputDir);
  const args = ["playwright", "test", "--reporter=json", `--output=${outDir}`, "--trace=on"];
  if (options.project) {
    args.push(`--project=${options.project}`);
  }
  if (options.testFile) {
    args.push(assertSafeArg(options.testFile, "testFile"));
  }

  return {
    command: args,
    env: {
      HEADRACE_QA_BASE_URL: parsedUrl.toString(),
      HEADRACE_QA_PERSONA: options.persona ?? "member",
      HEADRACE_QA_HAR_PATH: path.join(outDir, "network.har"),
    },
    expectedArtifacts: ["console.ndjson", "network.har", "trace.zip"],
  };
}

export interface MobileQaPlan {
  platform: "ios" | "android";
  command: string[];
  env: Record<string, string>;
  expectedArtifacts: string[];
}

/**
 * Compiles a zero-shell-interpolation Tier 4 mobile QA flow command using
 * Maestro against a cloned iOS Simulator UDID or Android AVD serial.
 */
export function buildMobileQaCommand(options: {
  platform: "ios" | "android";
  deviceId: string;
  flowPath: string;
  outputDir: string;
  dynamicType?: "standard" | "large-ax3";
}): MobileQaPlan {
  const safeDevice = assertSafeArg(options.deviceId, "deviceId");
  const safeFlow = assertSafeArg(options.flowPath, "flowPath");
  const outDir = path.resolve(options.outputDir);

  return {
    platform: options.platform,
    command: [
      "maestro",
      "--device",
      safeDevice,
      "test",
      "--format",
      "junit",
      "--output",
      path.join(outDir, "maestro-report.xml"),
      safeFlow,
    ],
    env: {
      HEADRACE_MOBILE_PLATFORM: options.platform,
      HEADRACE_DYNAMIC_TYPE: options.dynamicType ?? "standard",
    },
    expectedArtifacts: ["console.ndjson", "maestro-report.xml"],
  };
}

/**
 * Compiles a Tier 5 creative media keyframe storyboard extraction command
 * restricted to local files (`-protocol_whitelist file`), which blocks network URLs (SSRF).
 * A local HLS/concat playlist can still reference other local media files.
 */
export function buildCreativeSensoryCommand(options: {
  inputVideoPath: string;
  storyboardOutputPath: string;
  fps?: number;
}): string[] {
  const fps = options.fps ?? 0.5;
  if (!Number.isFinite(fps) || fps <= 0 || fps > 10) {
    throw new Error(`Invalid storyboard fps: ${fps}`);
  }
  const safeInput = assertLocalMediaFilePath(options.inputVideoPath, "inputVideoPath");
  const safeOutput = assertLocalMediaFilePath(options.storyboardOutputPath, "storyboardOutputPath");

  return [
    "ffmpeg",
    "-hide_banner",
    "-nostdin",
    "-protocol_whitelist",
    "file",
    "-i",
    safeInput,
    "-vf",
    `fps=${fps},scale=640:-1,tile=4x3`,
    "-frames:v",
    "1",
    "-y",
    safeOutput,
  ];
}

export interface RunPlaywrightQaOptions {
  testFile?: string;
  baseUrl: string;
  cwd?: string;
  persona?: string;
  project?: "chromium" | "firefox" | "webkit";
  /** Override Playwright binary (default "playwright"). */
  binary?: string;
  commitSha?: string;
  headraceHome?: string;
  timeoutSec?: number;
  /** Optional host headroom admission policy & cross-process heavy-job lock. */
  headroomGate?: HostHeadroomPolicy;
  signal?: AbortSignal;
}

/**
 * Live Tier 3 Browser QA execution driver: runs compiled zero-shell-interpolation
 * Playwright tests with an isolated temporary $HOME, collects non-symlink output
 * artifacts (HAR, trace, report), and writes a SHA-256 verified QA Evidence Pack.
 */
export async function runPlaywrightQa(
  options: RunPlaywrightQaOptions,
): Promise<SandboxExecutionResult> {
  // Validate before any work so a bad timeout throws consistently across all runners.
  resolveSandboxTimeoutMs(options.timeoutSec, 300);
  if (options.headroomGate) {
    return withHostHeadroomGate(
      { targetPath: options.cwd ?? os.tmpdir(), ...options.headroomGate },
      (ctx) => runPlaywrightQaInner(options, ctx.envOverlay),
    );
  }
  return runPlaywrightQaInner(options, {});
}

async function runPlaywrightQaInner(
  options: RunPlaywrightQaOptions,
  envOverlay: Record<string, string>,
): Promise<SandboxExecutionResult> {
  const timeoutMs300 = resolveSandboxTimeoutMs(options.timeoutSec, 300);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-t3-playwright-"));
  const tempHome = path.join(tmpRoot, "home");
  const outDir = path.join(tmpRoot, "out");
  fs.mkdirSync(tempHome, { mode: 0o700 });
  fs.mkdirSync(outDir, { mode: 0o700 });

  const plan = buildPlaywrightQaCommand({
    testFile: options.testFile,
    baseUrl: options.baseUrl,
    outputDir: outDir,
    persona: options.persona,
    project: options.project,
  });
  const localInvocation = options.binary
    ? undefined
    : resolveLocalPlaywrightInvocation(options.cwd);
  const binary = options.binary ?? localInvocation?.binary ?? plan.command[0] ?? "playwright";
  const args = [...(localInvocation?.prefixArgs ?? []), ...plan.command.slice(1)];
  const startedAt = Date.now();
  let exitCode: number | null = null;
  let stdout = "";
  let stderr = "";
  let verdict: VerificationVerdict = "infra_error";

  try {
    try {
      const proc = await spawnCliProcess({
        binary,
        args,
        cwd: options.cwd ? path.resolve(options.cwd) : undefined,
        env: buildIsolatedQaEnv(tempHome, { ...plan.env, ...envOverlay }),
        timeoutMs: timeoutMs300,
        signal: options.signal,
      });
      exitCode = proc.exitCode;
      stdout = proc.stdout;
      stderr = proc.stderr;
      if (proc.timedOut) verdict = "timed_out";
      else if (proc.aborted) verdict = "infra_error";
      else if (proc.exitCode === 0) verdict = "passed";
      else if (isPlaywrightInfraError(stderr, stdout)) {
        verdict = "infra_error";
      } else {
        verdict = "failed";
      }
    } catch (err) {
      stderr = err instanceof Error ? err.message : String(err);
      verdict = "infra_error";
    }

    const durationMs = Date.now() - startedAt;
    const extraFiles = collectOutputArtifacts(outDir);
    const pack = writeEvidencePack({
      headraceHome: options.headraceHome,
      commitSha: options.commitSha,
      sandboxTier: "tier3_browser_vm",
      driver: "browser_qa_vm",
      verdict,
      exitCode,
      durationMs,
      command: [binary, ...args],
      stdout,
      stderr,
      extraFiles,
    });
    return { verdict, exitCode, durationMs, stdout, stderr, ...pack };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export interface RunMobileQaOptions {
  platform: "ios" | "android";
  deviceId: string;
  flowPath: string;
  dynamicType?: "standard" | "large-ax3";
  /** Override Maestro binary (default "maestro"). */
  binary?: string;
  commitSha?: string;
  headraceHome?: string;
  timeoutSec?: number;
  /** Optional host headroom admission policy & cross-process heavy-job lock. */
  headroomGate?: HostHeadroomPolicy;
  signal?: AbortSignal;
}

/**
 * Live Tier 4 Mobile QA execution driver: runs compiled zero-shell-interpolation
 * Maestro flows against an iOS Simulator UDID or Android AVD serial and writes a
 * SHA-256 verified QA Evidence Pack with JUnit report artifacts.
 */
export async function runMobileQa(options: RunMobileQaOptions): Promise<SandboxExecutionResult> {
  // Validate before any work so a bad timeout throws consistently across all runners.
  resolveSandboxTimeoutMs(options.timeoutSec, 600);
  if (options.headroomGate) {
    return withHostHeadroomGate(
      { targetPath: path.dirname(path.resolve(options.flowPath)), ...options.headroomGate },
      (ctx) => runMobileQaInner(options, ctx.envOverlay),
    );
  }
  return runMobileQaInner(options, {});
}

async function runMobileQaInner(
  options: RunMobileQaOptions,
  envOverlay: Record<string, string>,
): Promise<SandboxExecutionResult> {
  const timeoutMs600 = resolveSandboxTimeoutMs(options.timeoutSec, 600);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-t4-mobile-"));
  const tempHome = path.join(tmpRoot, "home");
  const outDir = path.join(tmpRoot, "out");
  fs.mkdirSync(tempHome, { mode: 0o700 });
  fs.mkdirSync(outDir, { mode: 0o700 });

  const plan = buildMobileQaCommand({
    platform: options.platform,
    deviceId: options.deviceId,
    flowPath: options.flowPath,
    outputDir: outDir,
    dynamicType: options.dynamicType,
  });
  const binary = options.binary ?? plan.command[0] ?? "maestro";
  const args = plan.command.slice(1);
  const startedAt = Date.now();
  let exitCode: number | null = null;
  let stdout = "";
  let stderr = "";
  let verdict: VerificationVerdict = "infra_error";

  try {
    try {
      const proc = await spawnCliProcess({
        binary,
        args,
        env: buildIsolatedQaEnv(tempHome, { ...plan.env, ...envOverlay }),
        timeoutMs: timeoutMs600,
        signal: options.signal,
      });
      exitCode = proc.exitCode;
      stdout = proc.stdout;
      stderr = proc.stderr;
      const lower = stderr.toLowerCase();
      if (proc.timedOut) verdict = "timed_out";
      else if (proc.aborted) verdict = "infra_error";
      else if (proc.exitCode === 0) verdict = "passed";
      else if (
        lower.includes("device not found") ||
        lower.includes("no devices") ||
        lower.includes("enoent")
      ) {
        verdict = "infra_error";
      } else {
        verdict = "failed";
      }
    } catch (err) {
      stderr = err instanceof Error ? err.message : String(err);
      verdict = "infra_error";
    }

    const durationMs = Date.now() - startedAt;
    const extraFiles = collectOutputArtifacts(outDir);
    const pack = writeEvidencePack({
      headraceHome: options.headraceHome,
      commitSha: options.commitSha,
      sandboxTier: "tier4_mobile_pool",
      driver: "mobile_device_pool",
      verdict,
      exitCode,
      durationMs,
      command: [binary, ...args],
      stdout,
      stderr,
      extraFiles,
    });
    return { verdict, exitCode, durationMs, stdout, stderr, ...pack };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export interface RunCreativeSensoryOptions {
  inputVideoPath: string;
  fps?: number;
  /** Override FFmpeg binary (default "ffmpeg"). */
  binary?: string;
  commitSha?: string;
  headraceHome?: string;
  timeoutSec?: number;
  /** Optional host headroom admission policy & cross-process heavy-job lock. */
  headroomGate?: HostHeadroomPolicy;
  signal?: AbortSignal;
}

/**
 * Live Tier 5 Creative Sensory QA driver: extracts a keyframe storyboard using
 * FFmpeg restricted strictly to `-protocol_whitelist file` and embeds the hashed
 * storyboard image into a SHA-256 verified QA Evidence Pack.
 */
export async function runCreativeSensoryCheck(
  options: RunCreativeSensoryOptions,
): Promise<SandboxExecutionResult> {
  // Validate timeout and local media file before acquiring headroom locks so bad inputs fail fast.
  resolveSandboxTimeoutMs(options.timeoutSec, 180);
  const resolvedInput = assertLocalMediaFilePath(options.inputVideoPath, "inputVideoPath");
  const inputStat = fs.lstatSync(resolvedInput);
  if (inputStat.isSymbolicLink() || !inputStat.isFile()) {
    throw new Error(`Creative input must be a regular non-symlink file: ${resolvedInput}`);
  }
  if (options.headroomGate) {
    return withHostHeadroomGate(
      {
        targetPath: path.dirname(resolvedInput),
        ...options.headroomGate,
      },
      (ctx) => runCreativeSensoryCheckInner(options, resolvedInput, ctx.envOverlay),
    );
  }
  return runCreativeSensoryCheckInner(options, resolvedInput, {});
}

async function runCreativeSensoryCheckInner(
  options: RunCreativeSensoryOptions,
  resolvedInput: string,
  envOverlay: Record<string, string>,
): Promise<SandboxExecutionResult> {
  const timeoutMs180 = resolveSandboxTimeoutMs(options.timeoutSec, 180);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-t5-creative-"));
  const tempHome = path.join(tmpRoot, "home");
  const outDir = path.join(tmpRoot, "out");
  fs.mkdirSync(tempHome, { mode: 0o700 });
  fs.mkdirSync(outDir, { mode: 0o700 });

  const storyboardPath = path.join(outDir, "storyboard.png");
  const compiled = buildCreativeSensoryCommand({
    inputVideoPath: resolvedInput,
    storyboardOutputPath: storyboardPath,
    fps: options.fps,
  });
  const binary = options.binary ?? compiled[0] ?? "ffmpeg";
  const args = compiled.slice(1);
  const startedAt = Date.now();
  let exitCode: number | null = null;
  let stdout = "";
  let stderr = "";
  let verdict: VerificationVerdict = "infra_error";

  try {
    try {
      const proc = await spawnCliProcess({
        binary,
        args,
        env: buildIsolatedQaEnv(tempHome, envOverlay),
        timeoutMs: timeoutMs180,
        signal: options.signal,
      });
      exitCode = proc.exitCode;
      stdout = proc.stdout;
      stderr = proc.stderr;
      if (proc.timedOut) verdict = "timed_out";
      else if (proc.aborted) verdict = "infra_error";
      else if (proc.exitCode === 0) verdict = "passed";
      else verdict = "failed";
    } catch (err) {
      stderr = err instanceof Error ? err.message : String(err);
      verdict = "infra_error";
    }

    const durationMs = Date.now() - startedAt;
    const extraFiles = collectOutputArtifacts(outDir);
    const pack = writeEvidencePack({
      headraceHome: options.headraceHome,
      commitSha: options.commitSha,
      sandboxTier: "tier5_creative_gpu",
      driver: "creative_gpu_worker",
      verdict,
      exitCode,
      durationMs,
      command: [binary, ...args],
      stdout,
      stderr,
      extraFiles,
    });
    return { verdict, exitCode, durationMs, stdout, stderr, ...pack };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
