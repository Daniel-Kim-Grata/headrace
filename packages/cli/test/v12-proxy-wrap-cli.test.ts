import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LAUNCH_AGENT_FILENAME, generateLaunchAgentPlist } from "../src/daemon.js";
import {
  type ProxySpawnFn,
  createDefaultProxySpawner,
  parseWrapArgv,
  runEnvCommand,
  runWrapCommand,
} from "../src/proxyWrapCommand.js";
import type { CliCommandIo } from "../src/v09Commands.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v12-proxy-cli-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestIo(): {
  io: CliCommandIo;
  stdoutLines: string[];
  stderrLines: string[];
  stdoutText: () => string;
  stderrText: () => string;
} {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  return {
    io: {
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
    },
    stdoutLines,
    stderrLines,
    stdoutText: () => stdoutLines.join("\n"),
    stderrText: () => stderrLines.join("\n"),
  };
}

function setupLoopbackDaemonFixture(opts?: { port?: number; token?: string }) {
  const tmpDir = makeTempDir();
  const home = path.join(tmpDir, "home");
  const plistDir = path.join(tmpDir, "LaunchAgents");
  fs.mkdirSync(path.join(home, "vault"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(plistDir, { recursive: true, mode: 0o700 });

  const port = opts?.port ?? 7942;
  const authToken = opts?.token ?? "vault_bearer_secret_9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d";
  const authPath = path.join(home, "vault", "gateway-auth.token");
  fs.writeFileSync(authPath, `${authToken}\n`, { mode: 0o600 });

  const plistXml = generateLaunchAgentPlist({
    nodePath: process.execPath,
    binPath: "/opt/headrace/dist/bin.js",
    headraceHome: home,
    port,
    host: "127.0.0.1",
    probeIntervalSec: 300,
    logPath: path.join(home, "logs", "gateway.log"),
    authTokenFile: authPath,
  });
  fs.writeFileSync(path.join(plistDir, LAUNCH_AGENT_FILENAME), plistXml, { mode: 0o644 });

  return { tmpDir, home, plistDir, port, authToken, authPath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.2.0 CLI — parseWrapArgv", () => {
  it("forwards all child CLI flags verbatim without requiring --", () => {
    const parsed = parseWrapArgv([
      "claude",
      "--resume",
      "sess-123",
      "-p",
      "continue fixing tests",
      "--dry-run",
      "--json",
      "--model",
      "opus",
    ]);
    expect(parsed).toEqual({
      ok: true,
      tool: "claude",
      childArgs: [
        "--resume",
        "sess-123",
        "-p",
        "continue fixing tests",
        "--dry-run",
        "--json",
        "--model",
        "opus",
      ],
      flags: {
        noHealthCheck: false,
        dryRun: false,
        json: false,
      },
    });
  });

  it("parses leading Headrace flags before the target and supports optional -- delimiter after target", () => {
    const parsed = parseWrapArgv([
      "wrap",
      "--gateway",
      "http://127.0.0.1:7842",
      "--auth-token-file=/tmp/my.token",
      "--home",
      "/tmp/hr",
      "--preset=drain_first",
      "--no-health-check",
      "--dry-run",
      "--json",
      "codex",
      "--",
      "-m",
      "gpt-5.3-codex",
      "--approval-mode",
      "full-auto",
    ]);
    expect(parsed).toEqual({
      ok: true,
      tool: "codex",
      childArgs: ["-m", "gpt-5.3-codex", "--approval-mode", "full-auto"],
      flags: {
        gateway: "http://127.0.0.1:7842",
        authTokenFile: "/tmp/my.token",
        home: "/tmp/hr",
        preset: "drain_first",
        noHealthCheck: true,
        dryRun: true,
        json: true,
      },
    });
  });

  it("handles --help before target vs forwarding --help after target, and rejects invalid leading options", () => {
    expect(parseWrapArgv(["--help"])).toEqual({ ok: false, error: "", showHelp: true });
    expect(parseWrapArgv(["claude", "--help"])).toEqual({
      ok: true,
      tool: "claude",
      childArgs: ["--help"],
      flags: { noHealthCheck: false, dryRun: false, json: false },
    });

    const missing = parseWrapArgv([]);
    expect(missing.ok).toBe(false);

    const badTarget = parseWrapArgv(["gemini", "-p", "hi"]);
    expect(badTarget.ok).toBe(false);
    if (!badTarget.ok) expect(badTarget.error).toContain("Unsupported wrap target");

    const unknownLeading = parseWrapArgv(["--unknown-flag", "claude"]);
    expect(unknownLeading.ok).toBe(false);
    if (!unknownLeading.ok) expect(unknownLeading.error).toContain("Unknown wrap option");

    const missingVal = parseWrapArgv(["--gateway", "--dry-run", "claude"]);
    expect(missingVal.ok).toBe(false);
    if (!missingVal.ok) expect(missingVal.error).toContain("requires a value");

    const badPreset = parseWrapArgv(["--preset", "turbo", "claude"]);
    expect(badPreset.ok).toBe(false);
    if (!badPreset.ok) expect(badPreset.error).toContain("Invalid '--preset'");

    const unsafeModel = parseWrapArgv(["--model", "--dangerously-skip-permissions", "claude"]);
    expect(unsafeModel.ok).toBe(false);
  });
});

describe("v1.2.0 CLI — runWrapCommand", () => {
  it("auto-discovers loopback plist + 0600 vault token, verifies /health, injects child env, unsets ANTHROPIC_API_KEY, propagates exit code, and never leaks token", async () => {
    const fixture = setupLoopbackDaemonFixture();
    const { io, stdoutText, stderrText } = createTestIo();

    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          status: "ok",
          service: "headrace-gateway",
          version: "1.2.0",
          accounts: 4,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    let capturedSpawn:
      | { binary: string; args: readonly string[]; env: NodeJS.ProcessEnv; stdio: string }
      | undefined;
    const mockSpawn: ProxySpawnFn = vi.fn(async (binary, args, options) => {
      capturedSpawn = { binary, args, env: options.env, stdio: options.stdio };
      return { exitCode: 3, signal: null };
    });

    const code = await runWrapCommand(
      [
        "--home",
        fixture.home,
        "--plist-dir",
        fixture.plistDir,
        "claude",
        "--resume",
        "conv-99",
        "-p",
        "finish pillar 3",
      ],
      io,
      {
        env: {
          PATH: "/usr/bin:/bin",
          HOME: fixture.home,
          ANTHROPIC_API_KEY: "sk-ant-stale-key-must-be-deleted",
        },
        fetch: mockFetch,
        spawnChild: mockSpawn,
      },
    );

    expect(code).toBe(3);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe(`http://127.0.0.1:${fixture.port}/health`);
    expect(fetchCalls[0]?.init?.redirect).toBe("error");
    expect((fetchCalls[0]?.init?.headers as Record<string, string>).authorization).toBe(
      `Bearer ${fixture.authToken}`,
    );

    expect(capturedSpawn).toBeDefined();
    expect(capturedSpawn?.binary).toBe("claude");
    expect(capturedSpawn?.args).toEqual(["--resume", "conv-99", "-p", "finish pillar 3"]);
    expect(capturedSpawn?.stdio).toBe("inherit");
    expect(capturedSpawn?.env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${fixture.port}`);
    expect(capturedSpawn?.env.ANTHROPIC_AUTH_TOKEN).toBe(fixture.authToken);
    expect(capturedSpawn?.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect("ANTHROPIC_API_KEY" in (capturedSpawn?.env ?? {})).toBe(false);
    expect(capturedSpawn?.env.HEADRACE_PROXY_ACTIVE).toBe("1");

    // Stdout remains 100% pure for interactive/piped child CLI output.
    expect(stdoutText()).toBe("");
    // Stderr carries status banner and NEVER leaks the bearer token!
    expect(stderrText()).toContain("[headrace wrap] Proxying claude via");
    expect(stderrText()).toContain("4 accounts");
    expect(stderrText()).not.toContain(fixture.authToken);
    expect(stdoutText()).not.toContain(fixture.authToken);
  });

  it("refuses sending local vault auth token to non-loopback URLs without fetching or spawning", async () => {
    const fixture = setupLoopbackDaemonFixture();
    const { io, stdoutText, stderrText } = createTestIo();
    const mockFetch = vi.fn();
    const mockSpawn = vi.fn();

    const code = await runWrapCommand(
      [
        "--gateway",
        "https://remote-gw.example.com",
        "--auth-token-file",
        fixture.authPath,
        "--home",
        fixture.home,
        "claude",
      ],
      io,
      {
        env: { PATH: "/usr/bin:/bin" },
        fetch: mockFetch as unknown as typeof fetch,
        spawnChild: mockSpawn as unknown as ProxySpawnFn,
      },
    );

    expect(code).toBe(1);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(stderrText()).toContain("Refusing to send local Headrace vault auth token");
    expect(stderrText()).not.toContain(fixture.authToken);
    expect(stdoutText()).toBe("");
  });

  it("fails closed on /health 401, gives actionable error when offline, and bypasses check with --no-health-check", async () => {
    const fixture = setupLoopbackDaemonFixture();

    // Case 1: 401 Unauthorized
    const io401 = createTestIo();
    const spawn401 = vi.fn();
    const code401 = await runWrapCommand(
      ["--home", fixture.home, "--plist-dir", fixture.plistDir, "codex"],
      io401.io,
      {
        env: {},
        fetch: vi.fn(async () => new Response("Unauthorized", { status: 401 })),
        spawnChild: spawn401 as unknown as ProxySpawnFn,
      },
    );
    expect(code401).toBe(1);
    expect(spawn401).not.toHaveBeenCalled();
    expect(io401.stderrText()).toContain("HTTP 401");
    expect(io401.stderrText()).not.toContain(fixture.authToken);

    // Case 2: Unreachable (ECONNREFUSED) — scrubs token even if error string contains it!
    const ioOffline = createTestIo();
    const spawnOffline = vi.fn();
    const codeOffline = await runWrapCommand(
      ["--home", fixture.home, "--plist-dir", fixture.plistDir, "claude"],
      ioOffline.io,
      {
        env: {},
        fetch: vi.fn(async () => {
          throw new Error(`connect ECONNREFUSED 127.0.0.1 token=${fixture.authToken}`);
        }),
        spawnChild: spawnOffline as unknown as ProxySpawnFn,
      },
    );
    expect(codeOffline).toBe(1);
    expect(spawnOffline).not.toHaveBeenCalled();
    expect(ioOffline.stderrText()).toContain("headrace daemon start");
    expect(ioOffline.stderrText()).toContain("--no-health-check");
    expect(ioOffline.stderrText()).toContain("[REDACTED]");
    expect(ioOffline.stderrText()).not.toContain(fixture.authToken);

    // Case 3: --no-health-check skips fetch and propagates signal exit code (SIGTERM -> 143)
    const ioSkip = createTestIo();
    const fetchSkip = vi.fn();
    const spawnSkip: ProxySpawnFn = vi.fn(async () => ({
      exitCode: null,
      signal: "SIGTERM" as NodeJS.Signals,
    }));
    const codeSkip = await runWrapCommand(
      [
        "--no-health-check",
        "--home",
        fixture.home,
        "--plist-dir",
        fixture.plistDir,
        "codex",
        "fix tests",
      ],
      ioSkip.io,
      {
        env: { HEADRACE_PROXY_ACTIVE: "1" },
        fetch: fetchSkip as unknown as typeof fetch,
        spawnChild: spawnSkip,
      },
    );
    expect(fetchSkip).not.toHaveBeenCalled();
    expect(codeSkip).toBe(143);
    expect(ioSkip.stderrText()).toContain("HEADRACE_PROXY_ACTIVE=1");
    expect(ioSkip.stderrText()).not.toContain(fixture.authToken);
  });

  it("supports --dry-run and --dry-run --json without calling fetch/spawn and without leaking tokens", async () => {
    const fixture = setupLoopbackDaemonFixture();
    const { io, stdoutText, stderrText } = createTestIo();
    const mockFetch = vi.fn();
    const mockSpawn = vi.fn();

    const code = await runWrapCommand(
      [
        "--dry-run",
        "--json",
        "--preset",
        "drain_first",
        "--home",
        fixture.home,
        "--plist-dir",
        fixture.plistDir,
        "claude",
        "-p",
        "audit",
      ],
      io,
      {
        env: { ANTHROPIC_API_KEY: "sk-ant-should-unset" },
        fetch: mockFetch as unknown as typeof fetch,
        spawnChild: mockSpawn as unknown as ProxySpawnFn,
      },
    );

    expect(code).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(stderrText()).toBe("");
    expect(stdoutText()).not.toContain(fixture.authToken);

    const parsed = JSON.parse(stdoutText()) as Record<string, unknown>;
    expect(parsed.dryRun).toBe(true);
    expect(parsed.tool).toBe("claude");
    expect(parsed.args).toEqual(["-p", "audit"]);
    expect(parsed.authMode).toBe("vault_file");
    expect(parsed.unsetKeys).toEqual(["ANTHROPIC_API_KEY"]);
    expect((parsed.env as Record<string, string>).ANTHROPIC_MODEL).toBe("headrace/drain_first");
    expect((parsed.env as Record<string, string>).ANTHROPIC_AUTH_TOKEN).toBe(
      "<redacted:plist/gateway-auth.token>",
    );

    // Human-readable --dry-run (without plist, direct vault discovery) also never leaks the token.
    const emptyPlistDir = makeTempDir("headrace-v12-no-plist-");
    const textIo = createTestIo();
    const textCode = await runWrapCommand(
      ["--dry-run", "--home", fixture.home, "--plist-dir", emptyPlistDir, "claude"],
      textIo.io,
      { env: {} },
    );
    expect(textCode).toBe(0);
    expect(textIo.stdoutText()).toContain("Dry-run wrap plan (claude):");
    expect(textIo.stdoutText()).toContain("<redacted:vault/gateway-auth.token>");
    expect(textIo.stdoutText()).not.toContain(fixture.authToken);

    // --help prints usage and returns 0.
    const helpIo = createTestIo();
    const helpCode = await runWrapCommand(["--help"], helpIo.io, { env: {} });
    expect(helpCode).toBe(0);
    expect(helpIo.stdoutText()).toContain("Usage: headrace wrap");
  });

  it("handles ENOENT spawn errors cleanly (exit 127) and propagates real child process exit codes", async () => {
    const fixture = setupLoopbackDaemonFixture();
    const { io, stderrText } = createTestIo();

    const enoentErr = Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
    const code = await runWrapCommand(
      ["--no-health-check", "--home", fixture.home, "--plist-dir", fixture.plistDir, "claude"],
      io,
      {
        env: {},
        spawnChild: vi.fn(async () => ({ exitCode: null, signal: null, error: enoentErr })),
      },
    );
    expect(code).toBe(127);
    expect(stderrText()).toContain("ENOENT");
    expect(stderrText()).toContain("Claude Code");

    // Exercise the real default spawner directly for both ENOENT and non-zero exit propagation.
    const realSpawner = createDefaultProxySpawner();
    const missingResult = await realSpawner("headrace-definitely-missing-binary-v120-xyz", [], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      stdio: "inherit",
    });
    expect(missingResult.error?.code).toBe("ENOENT");
    expect(missingResult.exitCode).toBeNull();

    const exitResult = await realSpawner(process.execPath, ["-e", "process.exit(7)"], {
      env: process.env,
      stdio: "inherit",
    });
    expect(exitResult.error).toBeUndefined();
    expect(exitResult.exitCode).toBe(7);
  });

  it("forwards SIGINT, SIGTERM, and AbortSignal cleanly to spawned child processes and cleans up listeners", async () => {
    const tmp = makeTempDir("headrace-v12-signal-");

    const waitForFile = async (filePath: string, timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fs.existsSync(filePath)) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for marker file ${filePath}`);
    };

    const runSignalCase = async (sig: "SIGINT" | "SIGTERM") => {
      const readyFile = path.join(tmp, `ready-${sig}`);
      const receivedFile = path.join(tmp, `received-${sig}`);
      const childScript = [
        'const fs = require("node:fs");',
        `process.on(${JSON.stringify(sig)}, () => {`,
        `  fs.writeFileSync(${JSON.stringify(receivedFile)}, ${JSON.stringify(sig)});`,
        `  process.removeAllListeners(${JSON.stringify(sig)});`,
        `  process.kill(process.pid, ${JSON.stringify(sig)});`,
        "});",
        `fs.writeFileSync(${JSON.stringify(readyFile)}, "ready");`,
        "setInterval(() => {}, 1000);",
      ].join("\n");

      const beforeListeners = new Set(process.listeners(sig));
      const spawner = createDefaultProxySpawner();
      const spawnPromise = spawner(process.execPath, ["-e", childScript], {
        env: process.env,
        stdio: "inherit",
      });

      const addedListeners = process.listeners(sig).filter((fn) => !beforeListeners.has(fn));
      expect(addedListeners).toHaveLength(1);

      await waitForFile(readyFile);
      (addedListeners[0] as () => void)();

      const result = await spawnPromise;
      expect(result.error).toBeUndefined();
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBe(sig);
      expect(fs.readFileSync(receivedFile, "utf8")).toBe(sig);

      // Listener must be removed once child exits.
      const remainingAdded = process.listeners(sig).filter((fn) => !beforeListeners.has(fn));
      expect(remainingAdded).toHaveLength(0);
    };

    await runSignalCase("SIGINT");
    await runSignalCase("SIGTERM");

    // Also verify AbortController abort forwards SIGTERM to child cleanly.
    const abortReady = path.join(tmp, "ready-abort");
    const abortScript = [
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(abortReady)}, "ready");`,
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const controller = new AbortController();
    const abortSpawner = createDefaultProxySpawner(controller.signal);
    const abortPromise = abortSpawner(process.execPath, ["-e", abortScript], {
      env: process.env,
      stdio: "inherit",
    });
    await waitForFile(abortReady);
    controller.abort();
    const abortResult = await abortPromise;
    expect(abortResult.error).toBeUndefined();
    expect(abortResult.exitCode).toBeNull();
    expect(abortResult.signal).toBe("SIGTERM");
  });
});

describe("v1.2.0 CLI — runEnvCommand", () => {
  it("emits safe command substitution referencing 0600 vault file and NEVER prints raw vault bearer tokens", async () => {
    const fixture = setupLoopbackDaemonFixture();
    const { io, stdoutText, stderrText } = createTestIo();

    const code = await runEnvCommand({
      flags: { shell: "zsh", "plist-dir": fixture.plistDir },
      positionals: [],
      homeOverride: fixture.home,
      io,
      deps: { env: { SHELL: "/bin/zsh" } },
    });

    expect(code).toBe(0);
    expect(stderrText()).toBe("");
    const out = stdoutText();
    expect(out).not.toContain(fixture.authToken);
    expect(out).toContain("unset ANTHROPIC_API_KEY");
    expect(out).toContain(`export ANTHROPIC_BASE_URL='http://127.0.0.1:${fixture.port}'`);
    expect(out).toContain(
      `export ANTHROPIC_AUTH_TOKEN="$(tr -d '\\r\\n' < '${fixture.authPath}')"`,
    );
    expect(out).toContain(`export OPENAI_BASE_URL='http://127.0.0.1:${fixture.port}/v1'`);
    expect(out).toContain(`export OPENAI_API_KEY="$(tr -d '\\r\\n' < '${fixture.authPath}')"`);
    expect(out).toContain("export HEADRACE_PROXY_ACTIVE='1'");
  });

  it("supports --unset, --target, --shell fish/powershell/posix, and --json with zero token leaks", async () => {
    const fixture = setupLoopbackDaemonFixture();

    const unsetIo = createTestIo();
    const unsetCode = await runEnvCommand({
      flags: { unset: true, shell: "fish", target: "all", "plist-dir": fixture.plistDir },
      positionals: [],
      homeOverride: fixture.home,
      io: unsetIo.io,
      deps: { env: {} },
    });
    expect(unsetCode).toBe(0);
    expect(unsetIo.stdoutText()).toContain("set -e ANTHROPIC_BASE_URL");
    expect(unsetIo.stdoutText()).toContain("set -e OPENAI_API_KEY");
    expect(unsetIo.stdoutText()).toContain("set -e HEADRACE_PROXY_ACTIVE");
    expect(unsetIo.stdoutText()).not.toContain(fixture.authToken);

    const jsonIo = createTestIo();
    const jsonCode = await runEnvCommand({
      flags: { json: true, shell: "posix", "plist-dir": fixture.plistDir },
      positionals: ["claude"],
      homeOverride: fixture.home,
      io: jsonIo.io,
      deps: { env: {} },
    });
    expect(jsonCode).toBe(0);
    expect(jsonIo.stdoutText()).not.toContain(fixture.authToken);
    const parsed = JSON.parse(jsonIo.stdoutText()) as Record<string, unknown>;
    expect(parsed.target).toBe("claude");
    expect(parsed.shell).toBe("sh");
    expect(parsed.unsetVars).toEqual(["ANTHROPIC_API_KEY"]);
    expect((parsed.exportsRedacted as Record<string, string>).ANTHROPIC_AUTH_TOKEN).toBe(
      "<from gateway-auth.token>",
    );
  });

  it("refuses local vault token files for non-loopback gateways and keeps remote stdout eval-safe", async () => {
    const fixture = setupLoopbackDaemonFixture();

    // Explicit vault token file + non-loopback gateway -> fail closed!
    const refusedIo = createTestIo();
    const refusedCode = await runEnvCommand({
      flags: {
        gateway: "https://remote-gw.example.com",
        "auth-token-file": fixture.authPath,
        shell: "zsh",
      },
      positionals: [],
      homeOverride: fixture.home,
      io: refusedIo.io,
      deps: { env: {} },
    });
    expect(refusedCode).toBe(1);
    expect(refusedIo.stderrText()).toContain("Refusing to send local Headrace vault auth token");
    expect(refusedIo.stderrText()).not.toContain(fixture.authToken);
    expect(refusedIo.stdoutText()).toBe("");

    // Non-loopback gateway without explicit token -> never auto-loads local vault file,
    // references ${HEADRACE_GATEWAY_TOKEN}, and sends warning to stderr (keeping stdout eval-safe).
    const remoteIo = createTestIo();
    const remoteCode = await runEnvCommand({
      flags: {
        gateway: "https://remote-gw.example.com",
        shell: "bash",
      },
      positionals: [],
      homeOverride: fixture.home,
      io: remoteIo.io,
      deps: { env: {} },
    });
    expect(remoteCode).toBe(0);
    expect(remoteIo.stdoutText()).not.toContain(fixture.authPath);
    expect(remoteIo.stdoutText()).not.toContain(fixture.authToken);
    expect(remoteIo.stdoutText()).toContain(
      'export ANTHROPIC_AUTH_TOKEN="${HEADRACE_GATEWAY_TOKEN}"',
    );
    expect(remoteIo.stderrText()).toContain("Non-loopback gateway URL");

    // Env-supplied HEADRACE_GATEWAY_TOKEN is referenced symbolically and NEVER echoed raw.
    const envSecret = "env_secret_token_never_print_to_stdout_abcdef0123456789";
    const envIo = createTestIo();
    const envCode = await runEnvCommand({
      flags: { shell: "zsh", target: "codex" },
      positionals: [],
      homeOverride: fixture.home,
      io: envIo.io,
      deps: { env: { HEADRACE_GATEWAY_TOKEN: envSecret } },
    });
    expect(envCode).toBe(0);
    expect(envIo.stdoutText()).toContain('export OPENAI_API_KEY="${HEADRACE_GATEWAY_TOKEN}"');
    expect(envIo.stdoutText()).not.toContain(envSecret);
    expect(envIo.stderrText()).not.toContain(envSecret);
  });
});
