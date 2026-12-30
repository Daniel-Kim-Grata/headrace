import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HeadraceStore,
  type LocalTelemetrySnapshot,
  type TelemetryHistoryReport,
  readTelemetryHistoryPoints,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CliRuntimeDeps,
  LAUNCH_AGENT_FILENAME,
  type ProxySpawnFn,
  generateLaunchAgentPlist,
  runCli,
  shouldAttachAdminHeader,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function execCli(argv: string[], deps?: CliRuntimeDeps) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(
    argv,
    {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
    deps,
  );
  return { code, out: stdout.join("\n"), err: stderr.join("\n") };
}

describe("v1.2.0 CLI Phase 2 Integration Wiring", () => {
  it("dispatches `headrace wrap` early before parseArgs (verbatim child flag forwarding) and `headrace env` with zero token leaks", async () => {
    const tmp = makeTempDir("headrace-v12-cli-wrap-");
    const home = path.join(tmp, "home");
    const plistDir = path.join(tmp, "LaunchAgents");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(plistDir, { recursive: true, mode: 0o700 });

    const vaultToken = "v12_secret_vault_token_99887766554433221100";
    const authPath = path.join(home, "vault", "gateway-auth.token");
    fs.writeFileSync(authPath, `${vaultToken}\n`, { mode: 0o600 });
    fs.writeFileSync(
      path.join(plistDir, LAUNCH_AGENT_FILENAME),
      generateLaunchAgentPlist({
        nodePath: process.execPath,
        binPath: "/opt/headrace/dist/bin.js",
        headraceHome: home,
        port: 7945,
        host: "127.0.0.1",
        probeIntervalSec: 300,
        logPath: path.join(home, "logs", "gateway.log"),
        authTokenFile: authPath,
      }),
    );

    let spawned: { binary: string; args: readonly string[]; env: NodeJS.ProcessEnv } | undefined;
    const spawnWrap: ProxySpawnFn = vi.fn(async (binary, args, opts) => {
      spawned = { binary, args, env: opts.env };
      return { exitCode: 0, signal: null };
    });

    // 1. `headrace wrap` forwards --resume, -p, --model verbatim without requiring `--`!
    const wrapRes = await execCli(
      [
        "wrap",
        "--home",
        home,
        "--plist-dir",
        plistDir,
        "--no-health-check",
        "claude",
        "--resume",
        "abc-123",
        "-p",
        "continue the refactor",
        "--unknown-claude-flag",
      ],
      {
        spawnWrap,
        wrapEnv: {
          PATH: "/usr/bin:/bin",
          ANTHROPIC_API_KEY: "sk-ant-stale-ambient",
        },
      },
    );
    expect(wrapRes.code).toBe(0);
    expect(spawned?.binary).toBe("claude");
    expect(spawned?.args).toEqual([
      "--resume",
      "abc-123",
      "-p",
      "continue the refactor",
      "--unknown-claude-flag",
    ]);
    expect(spawned?.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:7945");
    expect(spawned?.env.ANTHROPIC_AUTH_TOKEN).toBe(vaultToken);
    expect("ANTHROPIC_API_KEY" in (spawned?.env ?? {})).toBe(false);
    expect(wrapRes.out).toBe("");
    expect(wrapRes.out).not.toContain(vaultToken);
    expect(wrapRes.err).not.toContain(vaultToken);

    // 2. `headrace env` emits eval-safe shell exports reading the 0600 file, never raw token bytes
    const envRes = await execCli(
      ["env", "--target", "all", "--shell", "zsh", "--home", home, "--plist-dir", plistDir],
      { wrapEnv: {} },
    );
    expect(envRes.code).toBe(0);
    expect(envRes.out).toContain("unset ANTHROPIC_API_KEY");
    expect(envRes.out).toContain("ANTHROPIC_BASE_URL='http://127.0.0.1:7945'");
    expect(envRes.out).toContain("gateway-auth.token");
    expect(envRes.out).not.toContain(vaultToken);

    const unsetRes = await execCli(["env", "--unset", "--shell", "zsh", "--home", home], {
      wrapEnv: {},
    });
    expect(unsetRes.code).toBe(0);
    expect(unsetRes.out).toContain("unset ANTHROPIC_BASE_URL");
    expect(unsetRes.out).toContain("unset HEADRACE_PROXY_ACTIVE");
  });

  it("dispatches `discover --apply` -> `cli_sync` history point -> `headrace history`, `headrace handoff`, scoped `shouldAttachAdminHeader`, and 26-tool help", async () => {
    const tmp = makeTempDir("headrace-v12-cli-wire-");
    const home = path.join(tmp, "home");
    const store = new HeadraceStore(home);
    store.initDirs();

    const mockTelemetry: LocalTelemetrySnapshot = {
      capturedAt: iso(NOW),
      providers: [
        {
          accountId: "claude-max-cli",
          label: "Claude Max CLI",
          provider: "anthropic",
          adapterKind: "claude_cli",
          installed: true,
          authenticated: true,
          planTier: "claude-max-20x",
          planGroup: "anthropic:sub-cli1",
          models: ["claude-opus-4-6"],
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.75,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(NOW + 3 * DAY_MS),
            },
          ],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
      ],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [
        {
          provider: "anthropic",
          accountLabel: "Claude Max CLI",
          model: "claude-opus-4-6",
          inputTokens: 50_000,
          outputTokens: 15_000,
          estimatedCostUsd: 18.5,
          turns: 6,
        },
      ],
      totalEstimatedCostUsd: 18.5,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    };

    // 1. `discover --apply` records a "cli_sync" point into telemetry-history.jsonl!
    const discRes = await execCli(["discover", "--apply", "--home", home, "--json"], {
      collectLocalTelemetry: async () => mockTelemetry,
      nowMs: () => NOW,
    });
    expect(discRes.code).toBe(0);
    const stored = readTelemetryHistoryPoints(store, { days: 7, nowMs: NOW });
    expect(stored.points).toHaveLength(1);
    expect(stored.points[0]?.source).toBe("cli_sync");

    // 2. `headrace history --days 7 --json` reads that persisted snapshot cleanly
    const histRes = await execCli(["history", "--days", "7", "--home", home, "--json"], {
      nowMs: () => NOW,
    });
    expect(histRes.code).toBe(0);
    const report = JSON.parse(histRes.out) as TelemetryHistoryReport;
    expect(report.sampleCount).toBe(1);
    expect(report.roi.estimatedApiValueUsd).toBe(18.5);

    // 3. `headrace handoff --list --json` discovers stalled Antigravity session cleanly via runCli
    const agyBrain = path.join(tmp, "brain");
    const transcript = path.join(
      agyBrain,
      "conv-cli-wire",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({ type: "ERROR", status: 429, code: "RESOURCE_EXHAUSTED" })}\n`,
    );
    const dt = new Date(NOW - 30_000);
    fs.utimesSync(transcript, dt, dt);

    const handoffList = await execCli(["handoff", "--list", "--home", home, "--json"], {
      radarScanRoots: [],
      antigravityBrainRoots: [agyBrain],
      nowMs: () => NOW,
    });
    expect(handoffList.code).toBe(0);
    const listed = JSON.parse(handoffList.out) as {
      stalledSessions: Array<{ sessionId: string; tool: string }>;
    };
    expect(listed.stalledSessions).toHaveLength(1);
    expect(listed.stalledSessions[0]?.sessionId).toBe("conv-cli-wire");
    expect(listed.stalledSessions[0]?.tool).toBe("antigravity");

    // 4. `shouldAttachAdminHeader` scopes `--allow-live-swarms` strictly to live execute
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "headrace_session_handoff",
          arguments: { action: "execute", sessionId: "conv-cli-wire" },
        },
      }),
    ).toBe(true);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "headrace_session_handoff",
          arguments: { action: "plan", sessionId: "conv-cli-wire" },
        },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "headrace_session_handoff", arguments: { action: "list" } },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "headrace_history", arguments: { days: 7 } },
      }),
    ).toBe(false);

    // 5. `headrace help` documents wrap, env, handoff, history, and 26-tool MCP
    const helpRes = await execCli(["help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.out).toContain("headrace wrap");
    expect(helpRes.out).toContain("headrace env");
    expect(helpRes.out).toContain("headrace handoff");
    expect(helpRes.out).toContain("headrace history");
    expect(helpRes.out).toContain("26 tools");
    expect(helpRes.out).toContain("26-tool MCP");
  });
});
