import path from "node:path";

const VALID_PLAYWRIGHT_PROJECTS = new Set(["chromium", "firefox", "webkit"]);
const PROTOCOL_PREFIX_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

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
 * restricted strictly to local files (`-protocol_whitelist file`) to prevent
 * FFmpeg URL/concat/subfile SSRF or playlist file reads.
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
