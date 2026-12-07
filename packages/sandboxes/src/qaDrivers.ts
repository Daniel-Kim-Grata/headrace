import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnCliProcess } from "@headrace/adapters";
import type { SandboxExecutionResult } from "./container.js";
import { type VerificationVerdict, writeEvidencePack } from "./evidencePack.js";
import { resolveSandboxTimeoutMs } from "./timeouts.js";

const VALID_PLAYWRIGHT_PROJECTS = new Set(["chromium", "firefox", "webkit"]);
const PROTOCOL_PREFIX_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const MAX_COLLECTED_ARTIFACTS = 12;
const MAX_ARTIFACT_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB per artifact

function collectOutputArtifacts(
  outputDir: string,
): Array<{ relativePath: string; content: Buffer }> {
  const artifacts: Array<{ relativePath: string; content: Buffer }> = [];
  let entries: fs.Dirent[];
  try {
    const dirStat = fs.lstatSync(outputDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
    entries = fs.readdirSync(outputDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (artifacts.length >= MAX_COLLECTED_ARTIFACTS) break;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const full = path.join(outputDir, entry.name);
    try {
      const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size === 0 || st.size > MAX_ARTIFACT_FILE_BYTES) continue;
        const buf = Buffer.alloc(st.size);
        const bytesRead = fs.readSync(fd, buf, 0, st.size, 0);
        const relPath =
          entry.name === "manifest.json" || entry.name === "console.ndjson"
            ? `artifacts/${entry.name}`
            : entry.name;
        artifacts.push({ relativePath: relPath, content: buf.subarray(0, bytesRead) });
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Skip unreadable artifacts cleanly.
    }
  }
  return artifacts;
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
  const binary = options.binary ?? plan.command[0] ?? "playwright";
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
        cwd: options.cwd ? path.resolve(options.cwd) : undefined,
        env: buildIsolatedQaEnv(tempHome, plan.env),
        timeoutMs: timeoutMs300,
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
        lower.includes("executable doesn't exist") ||
        lower.includes("enoent") ||
        lower.includes("browsertype.launch")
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
  signal?: AbortSignal;
}

/**
 * Live Tier 4 Mobile QA execution driver: runs compiled zero-shell-interpolation
 * Maestro flows against an iOS Simulator UDID or Android AVD serial and writes a
 * SHA-256 verified QA Evidence Pack with JUnit report artifacts.
 */
export async function runMobileQa(options: RunMobileQaOptions): Promise<SandboxExecutionResult> {
  // Validate before any work so a bad timeout throws consistently across all runners.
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
        env: buildIsolatedQaEnv(tempHome, plan.env),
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
  // Validate before any work so a bad timeout throws consistently across all runners.
  const timeoutMs180 = resolveSandboxTimeoutMs(options.timeoutSec, 180);
  const resolvedInput = assertLocalMediaFilePath(options.inputVideoPath, "inputVideoPath");
  const inputStat = fs.lstatSync(resolvedInput);
  if (inputStat.isSymbolicLink() || !inputStat.isFile()) {
    throw new Error(`Creative input must be a regular non-symlink file: ${resolvedInput}`);
  }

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
        env: buildIsolatedQaEnv(tempHome, {}),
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
