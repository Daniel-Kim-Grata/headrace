import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HeadraceStore,
  type HostInfraHealthSnapshot,
  type LocalTelemetrySnapshot,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CliRuntimeDeps,
  generateLaunchAgentPlist,
  readDaemonPlistConfig,
  renderWatchFrame,
  runCli,
  shouldAttachAdminHeader,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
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

describe("v1.1.0 CLI Phase 2 Integration Wiring", () => {
  it("dispatches `headrace arena` and `headrace alerts` through runCli and registers `--adapter anthropic_compat` in `pool add`", async () => {
    const home = makeTempDir("headrace-v11-cli-wire-");
    const store = new HeadraceStore(home);
    store.initDirs();

    // 1. Register an anthropic_compat account via CLI `pool add` (defaults baseUrl to https://api.anthropic.com)
    const addRes = await execCli([
      "pool",
      "add",
      "--id",
      "anthropic-direct-1",
      "--provider",
      "anthropic",
      "--adapter",
      "anthropic_compat",
      "--models",
      "claude-opus-4-6,claude-sonnet-4-6",
      "--api-key-env",
      "ANTHROPIC_API_KEY",
      "--home",
      home,
      "--json",
    ]);
    expect(addRes.code).toBe(0);
    const added = JSON.parse(addRes.out) as {
      added: { id: string; adapterKind: string; baseUrl: string; apiKeyEnvVar: string };
    };
    expect(added.added.id).toBe("anthropic-direct-1");
    expect(added.added.adapterKind).toBe("anthropic_compat");
    expect(added.added.baseUrl).toBe("https://api.anthropic.com");
    expect(added.added.apiKeyEnvVar).toBe("ANTHROPIC_API_KEY");

    // 2. Seed a demo pool for dry-run arena + alerts evaluation
    const demoRes = await execCli(["pool", "demo", "--force", "--home", home, "--json"]);
    expect(demoRes.code).toBe(0);

    const arenaRes = await execCli([
      "arena",
      "Compare SQLite WAL vs DuckDB",
      "--count",
      "2",
      "--dry-run",
      "--no-judge",
      "--home",
      home,
      "--json",
    ]);
    expect(arenaRes.code).toBe(0);
    const arenaBody = JSON.parse(arenaRes.out) as {
      status: string;
      dryRun: boolean;
      contestants: unknown[];
    };
    expect(arenaBody.status).toBe("dry_run");
    expect(arenaBody.dryRun).toBe(true);
    expect(arenaBody.contestants).toHaveLength(2);

    // 3. Evaluate and list alerts via `headrace alerts --evaluate --warn 95 --critical 50 --json`
    const alertsRes = await execCli([
      "alerts",
      "--evaluate",
      "--warn",
      "95",
      "--critical",
      "50",
      "--surplus-hours",
      "24",
      "--home",
      home,
      "--json",
    ]);
    expect(alertsRes.code).toBe(0);
    const alertsBody = JSON.parse(alertsRes.out) as {
      thresholds: { warnRemainingPercent: number; criticalRemainingPercent: number };
      alerts: unknown[];
    };
    expect(alertsBody.thresholds.warnRemainingPercent).toBe(95);
    expect(alertsBody.thresholds.criticalRemainingPercent).toBe(50);

    // 4. Help output documents arena, alerts, --no-color, --notify-macos, anthropic_compat, and 24-tool MCP
    const helpRes = await execCli(["help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.out).toContain("headrace arena");
    expect(helpRes.out).toContain("headrace alerts");
    expect(helpRes.out).toContain("--no-color");
    expect(helpRes.out).toContain("--notify-macos");
    expect(helpRes.out).toContain("anthropic_compat");
    expect(helpRes.out).toContain("26-tool MCP");
  });

  it("supports `--no-color` on `headrace watch` and formats Panel 4 RAM % (.toFixed(1)) & Load (.toFixed(2))", async () => {
    const home = makeTempDir("headrace-v11-watch-polish-");
    const plistDir = makeTempDir("headrace-v11-watch-plist-");

    const telemetry: LocalTelemetrySnapshot = {
      capturedAt: new Date(NOW).toISOString(),
      providers: [],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [],
      totalEstimatedCostUsd: 0,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    };
    const infra: HostInfraHealthSnapshot = {
      capturedAt: new Date(NOW).toISOString(),
      overallStatus: "ok",
      checks: [],
      hostHeadroom: {
        platform: "darwin",
        arch: "arm64",
        cpuCount: 16,
        loadAvg1m: 13.9761,
        totalMemoryMb: 36864,
        freeMemoryMb: 8540,
        usedMemoryPercent: 76.8331,
      },
    };

    const deps: CliRuntimeDeps = {
      nowMs: () => NOW,
      collectLocalTelemetry: async () => telemetry,
      collectHostInfraHealth: async () => infra,
      watchEnv: {}, // NO_COLOR is NOT set; --no-color CLI flag alone must disable ANSI
      daemon: {
        platform: "linux",
        execFile: async () => ({ stdout: "", stderr: "" }),
        fetch: async () => ({
          ok: false,
          status: 503,
          text: async () => "",
        }),
      },
    };

    const escSeq = `${String.fromCharCode(0x1b)}[`;
    const res = await execCli(
      ["watch", "--once", "--no-color", "--home", home, "--plist-dir", plistDir],
      deps,
    );
    expect(res.code).toBe(0);
    expect(res.out).not.toContain(escSeq);
    expect(res.out).toContain("76.8% used");
    expect(res.out).not.toContain("76.8331%");
    expect(res.out).toContain("Load 13.98/16 CPUs");
    expect(res.out).not.toContain("13.9761");

    // Verify renderWatchFrame directly too
    const frame = renderWatchFrame(
      {
        capturedAt: new Date(NOW).toISOString(),
        source: "local",
        preset: "balanced",
        windowHours: 24,
        daemon: {
          label: "com.headrace.gateway",
          installed: false,
          running: false,
          healthReachable: false,
          cockpitUrl: "http://127.0.0.1:7842/",
        },
        pools: [],
        runway: {
          capturedAt: new Date(NOW).toISOString(),
          windowHours: 24,
          entries: [],
          summary: {
            surplusExpiringCount: 0,
            onPaceCount: 0,
            burningFastCount: 0,
            exhaustedCount: 0,
            topAction: null,
          },
        },
        bestModels: [],
        infra,
        recentEvents: [],
        usageSummary: {
          totalEstimatedCostUsd: 0,
          activeSessionsCount: 0,
          stalledSessionsCount: 0,
          rescuedSpilloverUsd: 0,
          avoidedPaygUsd: 0,
        },
        warnings: [],
      },
      { color: false },
    );
    expect(frame).toContain("(76.8% used)");
    expect(frame).toContain("Load 13.98/16 CPUs");
  });

  it("wires `--notify-macos` on `headrace daemon install` (off by default) and scopes `shouldAttachAdminHeader` for live arena", async () => {
    const home = makeTempDir("headrace-v11-daemon-notify-");
    const plistDirDefault = makeTempDir("headrace-v11-plist-off-");
    const plistDirNotify = makeTempDir("headrace-v11-plist-on-");

    // Default plist omits HEADRACE_NOTIFY_MACOS
    const defaultXml = generateLaunchAgentPlist({
      nodePath: "/usr/local/bin/node",
      binPath: "/usr/local/bin/headrace",
      headraceHome: home,
      port: 7842,
      host: "127.0.0.1",
      probeIntervalSec: 300,
      logPath: path.join(home, "logs", "gateway.log"),
    });
    expect(defaultXml).not.toContain("HEADRACE_NOTIFY_MACOS");

    // CLI daemon install without --notify-macos -> off
    const offRes = await execCli(
      ["daemon", "install", "--home", home, "--plist-dir", plistDirDefault, "--json"],
      {
        daemon: {
          platform: "linux",
          execFile: async () => ({ stdout: "", stderr: "" }),
        },
      },
    );
    expect(offRes.code).toBe(0);
    expect(readDaemonPlistConfig(plistDirDefault).notifyMacOs).toBeUndefined();

    // CLI daemon install WITH --notify-macos -> sets HEADRACE_NOTIFY_MACOS=1 in plist
    const onRes = await execCli(
      [
        "daemon",
        "install",
        "--notify-macos",
        "--home",
        home,
        "--plist-dir",
        plistDirNotify,
        "--json",
      ],
      {
        daemon: {
          platform: "linux",
          execFile: async () => ({ stdout: "", stderr: "" }),
        },
      },
    );
    expect(onRes.code).toBe(0);
    const onJson = JSON.parse(onRes.out) as { notifyMacOs?: boolean; plistPath: string };
    expect(onJson.notifyMacOs).toBe(true);
    const writtenXml = fs.readFileSync(onJson.plistPath, "utf8");
    expect(writtenXml).toContain("<key>HEADRACE_NOTIFY_MACOS</key>");
    expect(writtenXml).toContain("<string>1</string>");
    expect(readDaemonPlistConfig(plistDirNotify).notifyMacOs).toBe(true);

    // Least-privilege admin scope: --allow-live-swarms allows live headrace_arena, blocks dryRun & alerts
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "headrace_arena", arguments: { prompt: "Compare models" } },
      }),
    ).toBe(true);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "headrace_arena", arguments: { prompt: "Compare models", dryRun: false } },
      }),
    ).toBe(true);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "headrace_arena", arguments: { prompt: "Compare models", dryRun: true } },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "headrace_alerts", arguments: { action: "ack_all" } },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("all", {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "headrace_alerts", arguments: { action: "ack_all" } },
      }),
    ).toBe(true);
  });
});
