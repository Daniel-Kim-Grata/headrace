import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  HeadraceStore,
  type HostInfraHealthSnapshot,
  type LocalTelemetrySnapshot,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CliRuntimeDeps,
  LAUNCH_AGENT_FILENAME,
  WATCH_CORE_TASK_CLASSES,
  type WatchSnapshot,
  generateLaunchAgentPlist,
  parseArgs,
  renderWatchFrame,
  runCli,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v10-watch-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function execCli(
  argv: string[],
  options?: {
    signal?: AbortSignal;
    deps?: CliRuntimeDeps;
    onRaw?: (chunk: string) => void;
  },
): Promise<{ code: number; out: string; err: string; outLines: string[]; rawOut: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const rawChunks: string[] = [];
  const code = await runCli(
    argv,
    {
      stdout: (line) => outLines.push(line),
      stderr: (line) => errLines.push(line),
      stdoutRaw: (chunk) => {
        rawChunks.push(chunk);
        options?.onRaw?.(chunk);
      },
      signal: options?.signal,
    },
    options?.deps,
  );
  return {
    code,
    out: outLines.join("\n"),
    err: errLines.join("\n"),
    outLines,
    rawOut: rawChunks.join(""),
  };
}

function makeRichV10Telemetry(nowMs: number): LocalTelemetrySnapshot {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  return {
    capturedAt: new Date(nowMs).toISOString(),
    providers: [
      {
        provider: "antigravity",
        adapterKind: "agy_cli",
        accountId: "antigravity-host",
        label: "Antigravity (Host)",
        installed: true,
        authenticated: true,
        planTier: "ultra",
        planGroup: "agy:ultra-main",
        models: ["gemini-2.5-pro", "claude-sonnet-4-6", "gpt-5.4"],
        quotaPools: {
          gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
          "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
        },
        windows: [
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.92,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(90 * 60_000),
          },
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.86,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(20 * 3_600_000),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.14,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(3.5 * 3_600_000),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.22,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(5.5 * 86_400_000),
          },
        ],
        activeSessions: [],
        usage: [
          {
            provider: "antigravity",
            accountLabel: "Antigravity (Host)",
            model: "gemini-2.5-pro",
            inputTokens: 30_000,
            outputTokens: 6_000,
            estimatedCostUsd: 0.19,
            turns: 6,
            windowHours: 24,
          },
        ],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-code-account1",
        label: "Claude Max #1",
        installed: true,
        authenticated: true,
        planTier: "max_20x",
        planGroup: "anthropic:sub-111111",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.0,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(50 * 60_000),
          },
          {
            kind: "weekly",
            remainingFraction: 0.55,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(3 * 86_400_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-code-account2",
        label: "Claude Max #2",
        installed: true,
        authenticated: true,
        planTier: "max_20x",
        planGroup: "anthropic:sub-222222",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.94,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(4 * 3_600_000),
          },
          {
            kind: "weekly",
            remainingFraction: 0.88,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(22 * 3_600_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: false,
        advisories: [],
      },
      {
        provider: "openai",
        adapterKind: "codex_cli",
        accountId: "codex-promax",
        label: "Codex ProMax",
        installed: true,
        authenticated: true,
        planTier: "pro",
        models: ["gpt-5.4", "gpt-5.3-codex"],
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.72,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(3 * 3_600_000),
          },
          {
            kind: "weekly",
            remainingFraction: 0.68,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(4.5 * 86_400_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "local",
        adapterKind: "ollama",
        accountId: "ollama-local",
        label: "Ollama (Local)",
        installed: true,
        authenticated: true,
        planTier: "local-free",
        models: ["qwen2.5-coder:32b", "llama3.3:70b"],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
    ],
    activeSessions: [
      {
        provider: "openai",
        accountLabel: "Codex ProMax",
        sessionId: "codex-1",
        model: "gpt-5.4",
        status: "active",
        updatedAt: iso(-10_000),
        source: "codex_rollout",
      },
    ],
    stalledSessions: [],
    usageByModel: [
      {
        provider: "antigravity",
        accountLabel: "Antigravity (Host)",
        model: "gemini-2.5-pro",
        inputTokens: 30_000,
        outputTokens: 6_000,
        estimatedCostUsd: 0.19,
        turns: 6,
        windowHours: 24,
      },
    ],
    totalEstimatedCostUsd: 0.19,
    ollamaModels: [
      { name: "qwen2.5-coder:32b", sizeBytes: 19 * 1024 ** 3 },
      { name: "llama3.3:70b", sizeBytes: 42 * 1024 ** 3 },
    ],
    ollamaLoadedModels: [
      {
        name: "qwen2.5-coder:32b",
        sizeBytes: 19 * 1024 ** 3,
        sizeVramBytes: 18.4 * 1024 ** 3,
        expiresAt: iso(10 * 60_000),
      },
    ],
    advisories: [],
  };
}

function makeRichInfra(nowMs: number): HostInfraHealthSnapshot {
  return {
    capturedAt: new Date(nowMs).toISOString(),
    overallStatus: "ok",
    checks: [
      { name: "cli:agy", category: "cli", status: "ok", summary: "agy available" },
      { name: "cli:claude", category: "cli", status: "ok", summary: "claude available" },
      { name: "cli:codex", category: "cli", status: "ok", summary: "codex available" },
      { name: "cli:ollama", category: "cli", status: "ok", summary: "ollama available" },
      { name: "agswitch", category: "account_switch", status: "ok", summary: "profile: work" },
      { name: "work-radar", category: "worktrees", status: "ok", summary: "0 dirty worktrees" },
      { name: "agent-sync", category: "sync", status: "ok", summary: "6 OK, 0 warn" },
      {
        name: "launchd:com.headrace.gateway",
        category: "daemon",
        status: "ok",
        summary: "running (PID 5123)",
      },
    ],
    hostHeadroom: {
      platform: "darwin",
      arch: "arm64",
      cpuCount: 12,
      loadAvg1m: 1.8,
      totalMemoryMb: 36864,
      freeMemoryMb: 20480,
      usedMemoryPercent: 44,
      diskTotalGb: 500,
      diskAvailableGb: 180.2,
      diskUsedPercent: 64,
      swapUsedMb: 128,
      swapTotalMb: 2048,
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.0.0 CLI flags, help, watch/top renderer, interactive TTY lifecycle, open, and usage runway", () => {
  it("parses all v1.0 flags and documents mcp, watch/top, open, and autosync in help", async () => {
    const parsed = parseArgs([
      "watch",
      "--once",
      "--interval",
      "10",
      "--standalone",
      "--allow-live-swarms",
      "--allow-admin",
      "--print-only",
      "--autosync-interval",
      "180",
      "--admin-token-file",
      "/tmp/admin.tok",
    ]);
    expect(parsed.error).toBeUndefined();
    expect(parsed.flags).toMatchObject({
      once: true,
      interval: "10",
      standalone: true,
      "allow-live-swarms": true,
      "allow-admin": true,
      "print-only": true,
      "autosync-interval": "180",
      "admin-token-file": "/tmp/admin.tok",
    });

    const help = await execCli(["help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("headrace watch");
    expect(help.out).toContain("headrace top");
    expect(help.out).toContain("headrace mcp");
    expect(help.out).toContain("headrace open");
    expect(help.out).toContain("mcp-stdio");
    expect(help.out).toContain("--autosync-interval");
  });

  it("renders all 6 watch panels via --once and top alias, respects NO_COLOR, and outputs --json", async () => {
    const home = makeTempDir();
    const plistDir = makeTempDir("headrace-v10-plist-");
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.appendAudit({
      timestamp: new Date(nowMs - 30_000).toISOString(),
      kind: "route",
      summary: "Routed backend_implementation -> codex-promax/gpt-5.4",
      payload: {},
    });

    const deps: CliRuntimeDeps = {
      nowMs: () => nowMs,
      collectLocalTelemetry: async () => makeRichV10Telemetry(nowMs),
      collectHostInfraHealth: async () => makeRichInfra(nowMs),
      watchEnv: { NO_COLOR: "1" },
      daemon: {
        platform: "linux",
        execFile: async () => ({ stdout: "", stderr: "" }),
        fetch: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              service: "headrace-gateway",
              status: "ok",
              version: "1.0.0",
              autoSync: {
                enabled: true,
                intervalMs: 300_000,
                running: false,
                lastRunAt: "2026-12-29T17:58:00.000Z",
                lastSuccessAt: "2026-12-29T17:58:00.000Z",
                lastError: null,
                runsTotal: 12,
              },
            }),
        }),
      },
    };

    // `headrace watch --once` with NO_COLOR=1 -> zero ANSI escapes, all 6 panels rendered!
    const escSeq = `${String.fromCharCode(0x1b)}[`;
    const res = await execCli(
      ["watch", "--once", "--interval", "7", "--home", home, "--plist-dir", plistDir],
      { deps },
    );
    expect(res.code).toBe(0);
    expect(res.out).not.toContain(escSeq);
    // Panel 1: Header + Daemon & AutoSync + controls
    expect(res.out).toContain("HEADRACE LIVE MONITOR");
    expect(res.out).toContain("AutoSync:");
    expect(res.out).toContain("12 runs");
    expect(res.out).toContain("Refresh: 7s");
    expect(res.out).toContain("[r] refresh  [q] quit");
    // Panel 2: Subscriptions + Antigravity dual-pool + short planGroup + Claude #1/#2 + Ollama VRAM
    expect(res.out).toContain("1. SUBSCRIPTIONS, DUAL-POOL QUOTAS & OLLAMA VRAM");
    expect(res.out).toContain("Antigravity (Host) · Gemini");
    expect(res.out).toContain("Antigravity (Host) · 3P");
    expect(res.out).toContain("[ultra-main]");
    expect(res.out).toContain("Claude Max #1");
    expect(res.out).toContain("Claude Max #2");
    expect(res.out).toContain("[sub-111111]");
    expect(res.out).toContain("[sub-222222]");
    expect(res.out).toContain("qwen2.5-coder:32b (18.4G)");
    // Panel 3: Quota Runway & Action Advisories
    expect(res.out).toContain("2. QUOTA RUNWAY & ACTION ADVISORIES");
    expect(res.out).toMatch(/\[(SURPLUS|BURN FAST|EXHAUSTED|ON PACE)/);
    // Panel 4: Best Model by Task Class
    expect(res.out).toContain("3. BEST MODEL BY TASK CLASS");
    expect(res.out).toContain("Backend Impl");
    expect(res.out).toContain("Architecture");
    expect(res.out).toContain("Frontend UI");
    expect(res.out).toContain("Code Review");
    expect(res.out).toContain("Bug Triage");
    expect(res.out).toContain("Fast Indexing");
    // Panel 5: Daemon & Host Infra Health
    expect(res.out).toContain("4. DAEMON & HOST INFRA HEALTH");
    expect(res.out).toContain("agswitch");
    expect(res.out).toContain("work-radar");
    expect(res.out).toContain("agent-sync");
    expect(res.out).toContain("RAM 20480/36864 MB free");
    // Panel 6: Recent Routing & Swarm Events
    expect(res.out).toContain("5. RECENT ROUTING & SWARM EVENTS");
    expect(res.out).toContain("Routed backend_implementation -> codex-promax/gpt-5.4");

    // Alias `headrace top --once --json` emits structured WatchSnapshot
    const topJsonRes = await execCli(
      ["top", "--once", "--home", home, "--plist-dir", plistDir, "--json"],
      { deps },
    );
    expect(topJsonRes.code).toBe(0);
    const snap = JSON.parse(topJsonRes.out) as WatchSnapshot;
    expect(snap.source).toBe("local");
    expect(snap.bestModels.map((b) => b.taskClass)).toEqual([...WATCH_CORE_TASK_CLASSES]);
    expect(snap.runway.entries.length).toBeGreaterThanOrEqual(4);
    expect(snap.recentEvents.length).toBeGreaterThanOrEqual(1);

    // Direct renderWatchFrame with color: true emits ANSI codes, color: false emits none
    const colorFrame = renderWatchFrame(snap, { color: true, width: 100, tick: 2, intervalSec: 5 });
    expect(colorFrame).toContain(escSeq);
    const plainFrame = renderWatchFrame(snap, {
      color: false,
      width: 100,
      tick: 2,
      intervalSec: 5,
    });
    expect(plainFrame).not.toContain(escSeq);
  });

  it("supports --gateway parallel fetch with loopback vault token auto-discovery", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });
    const vaultSecret = "w".repeat(64);
    fs.writeFileSync(path.join(home, "vault", "gateway-auth.token"), `${vaultSecret}\n`, {
      mode: 0o600,
    });

    const hitPaths = new Set<string>();
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${vaultSecret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      hitPaths.add(pathname);
      res.writeHead(200, { "content-type": "application/json" });

      if (pathname === "/health") {
        res.end(
          JSON.stringify({
            service: "headrace-gateway",
            status: "ok",
            version: "1.0.0",
            autoSync: {
              enabled: true,
              intervalMs: 180_000,
              running: false,
              lastRunAt: "2026-12-29T18:00:00.000Z",
              lastSuccessAt: "2026-12-29T18:00:00.000Z",
              lastError: null,
              runsTotal: 4,
            },
          }),
        );
        return;
      }
      if (pathname === "/api/pool/status") {
        res.end(
          JSON.stringify({
            accounts: [
              {
                account: {
                  id: "codex-gw",
                  label: "Codex Gateway",
                  provider: "openai",
                  planName: "pro",
                  billingKind: "subscription",
                  adapterKind: "codex_cli",
                  models: ["gpt-5.4"],
                  health: "healthy",
                  reliabilityScore: 0.99,
                  quota: {
                    capturedAt: "2026-12-29T18:00:00.000Z",
                    source: "local_telemetry",
                    windows: [
                      {
                        kind: "weekly",
                        remainingFraction: 0.85,
                        windowDurationMs: 7 * 86_400_000,
                        resetsAt: "2026-12-30T12:00:00.000Z",
                      },
                    ],
                  },
                },
              },
            ],
          }),
        );
        return;
      }
      if (pathname === "/api/usage") {
        res.end(
          JSON.stringify({
            totals: {
              localEstimatedCostUsd: 1.25,
              estimatedRescuedSpilloverUsd: 0.45,
              estimatedAvoidedPaygUsd: 0.9,
            },
            liveQuotas: [],
            activeSessions: [],
            stalledSessions: [],
            ollamaLoadedModels: [],
          }),
        );
        return;
      }
      if (pathname === "/api/infra") {
        res.end(JSON.stringify(makeRichInfra(Date.parse("2026-12-29T18:00:00.000Z"))));
        return;
      }
      if (pathname === "/api/swarms") {
        res.end(
          JSON.stringify({
            swarms: [
              {
                swarmId: "swarm-gw-42",
                goal: "Cross-family security review",
                topology: "fanout",
                status: "completed",
                updatedAt: "2026-12-29T17:59:00.000Z",
              },
            ],
          }),
        );
        return;
      }
      if (pathname === "/api/audit") {
        res.end(
          JSON.stringify({
            entries: [
              {
                timestamp: "2026-12-29T17:59:30.000Z",
                kind: "route",
                summary: "Gateway routed architecture_planning -> codex-gw/gpt-5.4",
                payload: {},
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp address");
    const gwUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const res = await execCli(["watch", "--once", "--gateway", gwUrl, "--home", home, "--json"], {
        deps: { nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"), watchEnv: {} },
      });
      expect(res.code).toBe(0);
      expect(hitPaths).toEqual(
        new Set([
          "/health",
          "/api/pool/status",
          "/api/usage",
          "/api/infra",
          "/api/swarms",
          "/api/audit",
        ]),
      );
      const snap = JSON.parse(res.out) as WatchSnapshot;
      expect(snap.source).toBe("gateway");
      expect(snap.daemon.healthReachable).toBe(true);
      expect(snap.daemon.autoSync?.runsTotal).toBe(4);
      expect(snap.pools.some((p) => p.accountId === "codex-gw")).toBe(true);
      expect(snap.recentEvents.some((e) => e.summary.includes("swarm-gw-42"))).toBe(true);
      expect(res.out).not.toContain(vaultSecret);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("handles continuous TTY loop (cursor hide/restore, r refresh, q quit, abort) and NDJSON --json ticks", async () => {
    const home = makeTempDir();
    const plistDir = makeTempDir("headrace-v10-tty-plist-");
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");

    const baseDeps: CliRuntimeDeps = {
      nowMs: () => nowMs,
      collectLocalTelemetry: async () => makeRichV10Telemetry(nowMs),
      collectHostInfraHealth: async () => makeRichInfra(nowMs),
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

    // 1. Interactive TTY: hides cursor, accepts 'r' to refresh immediately, 'q' to quit, and ALWAYS restores cursor + raw mode!
    const rawModeHistory: boolean[] = [];
    const fakeStdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode(mode: boolean) {
        rawModeHistory.push(mode);
      },
    });
    let sleepCount = 0;
    const ttyRes = await execCli(
      ["watch", "--interval", "30", "--home", home, "--plist-dir", plistDir],
      {
        deps: {
          ...baseDeps,
          watchStdin: fakeStdin,
          watchStdoutIsTty: true,
          watchEnv: { NO_COLOR: "1" },
          sleep: async (_ms, sig) => {
            sleepCount += 1;
            await new Promise<void>((resolve) => {
              sig?.addEventListener("abort", () => resolve(), { once: true });
              if (sleepCount === 1) {
                setImmediate(() => fakeStdin.write("r"));
              } else {
                setImmediate(() => fakeStdin.write("q"));
              }
            });
          },
        },
      },
    );
    expect(ttyRes.code).toBe(0);
    expect(sleepCount).toBe(2);
    expect(ttyRes.rawOut.startsWith("\x1b[?25l")).toBe(true);
    expect(ttyRes.rawOut.endsWith("\x1b[?25h")).toBe(true);
    expect(ttyRes.rawOut).toContain("\x1b[2J\x1b[H");
    expect(ttyRes.rawOut).toContain("tick #1");
    expect(ttyRes.rawOut).toContain("tick #2");
    expect(rawModeHistory).toEqual([true, false]);

    // 2. AbortSignal cancels continuous TTY loop and still restores cursor!
    const abort = new AbortController();
    const abortRes = await execCli(
      ["watch", "--interval", "5", "--home", home, "--plist-dir", plistDir],
      {
        signal: abort.signal,
        deps: {
          ...baseDeps,
          watchStdoutIsTty: true,
          watchEnv: { NO_COLOR: "1" },
          sleep: async () => {
            abort.abort();
          },
        },
      },
    );
    expect(abortRes.code).toBe(0);
    expect(abortRes.rawOut).toContain("\x1b[?25l");
    expect(abortRes.rawOut.endsWith("\x1b[?25h")).toBe(true);

    // 3. Continuous `--json` emits compact 1-line NDJSON per tick
    const ndjsonAbort = new AbortController();
    let ticks = 0;
    const ndjsonRes = await execCli(
      ["watch", "--interval", "2", "--home", home, "--plist-dir", plistDir, "--json"],
      {
        signal: ndjsonAbort.signal,
        deps: {
          ...baseDeps,
          sleep: async (ms) => {
            expect(ms).toBe(2_000);
            ticks += 1;
            if (ticks >= 2) ndjsonAbort.abort();
          },
        },
      },
    );
    expect(ndjsonRes.code).toBe(0);
    expect(ndjsonRes.outLines).toHaveLength(2);
    expect(() => JSON.parse(ndjsonRes.outLines[0] ?? "")).not.toThrow();
    expect(() => JSON.parse(ndjsonRes.outLines[1] ?? "")).not.toThrow();
  });

  it("runs `headrace open --print-only`, plist discovery, browser spawn, and never prints raw tokens", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    const plistDir = path.join(tmpDir, "LaunchAgents");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });
    fs.mkdirSync(plistDir, { recursive: true });

    const authSecret = "z".repeat(64);
    const authFile = path.join(home, "vault", "gateway-auth.token");
    fs.writeFileSync(authFile, `${authSecret}\n`, { mode: 0o600 });

    const plistXml = generateLaunchAgentPlist({
      nodePath: process.execPath,
      binPath: "/opt/headrace/dist/bin.js",
      headraceHome: home,
      port: 7855,
      host: "127.0.0.1",
      probeIntervalSec: 300,
      logPath: path.join(home, "logs", "gateway.log"),
      authTokenFile: authFile,
    });
    fs.writeFileSync(path.join(plistDir, LAUNCH_AGENT_FILENAME), plistXml, { mode: 0o644 });

    // --print-only prints Cockpit URL & auth requirement without spawning browser or leaking raw token
    let spawned: { cmd: string; args: readonly string[] } | undefined;
    const printOnly = await execCli(
      ["open", "--print-only", "--home", home, "--plist-dir", plistDir],
      {
        deps: {
          platform: "darwin",
          spawnOpen: (cmd, args) => {
            spawned = { cmd, args };
          },
        },
      },
    );
    expect(printOnly.code).toBe(0);
    expect(printOnly.out).toContain("http://127.0.0.1:7855/");
    expect(printOnly.out).toContain("token required");
    expect(printOnly.out).toContain(authFile);
    expect(printOnly.out).not.toContain(authSecret);
    expect(spawned).toBeUndefined();

    // Without --print-only spawns `open <url>` on macOS and `xdg-open <url>` on Linux
    const macOpen = await execCli(["open", "--home", home, "--plist-dir", plistDir, "--json"], {
      deps: {
        platform: "darwin",
        spawnOpen: (cmd, args) => {
          spawned = { cmd, args };
        },
      },
    });
    expect(macOpen.code).toBe(0);
    expect(spawned).toEqual({ cmd: "open", args: ["http://127.0.0.1:7855/"] });
    const macJson = JSON.parse(macOpen.out) as {
      url: string;
      opened: boolean;
      authRequired: boolean;
      source: string;
    };
    expect(macJson).toMatchObject({
      url: "http://127.0.0.1:7855/",
      opened: true,
      authRequired: true,
      source: "plist",
    });

    // Rejects insecure non-loopback HTTP --gateway
    const badOpen = await execCli([
      "open",
      "--gateway",
      "http://remote.example.com:7842",
      "--print-only",
    ]);
    expect(badOpen.code).toBe(1);

    // Real spawn ENOENT path (no mocked spawnOpen): must NOT crash with unhandled 'error' event!
    const missingBinJson = await execCli(
      ["open", "--home", home, "--plist-dir", plistDir, "--json"],
      {
        deps: {
          openCommand: "headrace-definitely-missing-opener-binary-xyz",
        },
      },
    );
    expect(missingBinJson.code).toBe(0);
    const missingParsed = JSON.parse(missingBinJson.out) as {
      url: string;
      opened: boolean;
      note?: string;
    };
    expect(missingParsed.url).toBe("http://127.0.0.1:7855/");
    expect(missingParsed.opened).toBe(false);
    expect(missingParsed.note).toContain("Could not launch");
    expect(missingParsed.note).toContain("ENOENT");

    const missingBinHuman = await execCli(["open", "--home", home, "--plist-dir", plistDir], {
      deps: {
        openCommand: "headrace-definitely-missing-opener-binary-xyz",
      },
    });
    expect(missingBinHuman.code).toBe(0);
    expect(missingBinHuman.out).not.toContain("Browser: launched");
    expect(missingBinHuman.out).toContain("Note: Could not launch");
  });

  it("never slices ANSI escape codes in Panel 5 at narrow widths and cleans up stdin even if setRawMode fails", async () => {
    const home = makeTempDir();
    const plistDir = makeTempDir("headrace-v10-ansi-plist-");
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");

    const longToolsInfra: HostInfraHealthSnapshot = {
      ...makeRichInfra(nowMs),
      checks: [
        { name: "cli:agy", category: "cli", status: "ok", summary: "agy available" },
        { name: "cli:claude", category: "cli", status: "ok", summary: "claude available" },
        {
          name: "agswitch",
          category: "account_switch",
          status: "ok",
          summary: "Active profile: work-account-primary-long-name",
        },
        {
          name: "work-radar",
          category: "worktrees",
          status: "warn",
          summary: "3 dirty worktrees needing cleanup soon",
        },
        {
          name: "agent-sync",
          category: "sync",
          status: "error",
          summary: "2 checks failed on sync verification",
        },
        {
          name: "launchd:com.headrace.gateway",
          category: "daemon",
          status: "missing",
          summary: "not installed on host",
        },
      ],
    };

    const jsonRes = await execCli(
      ["watch", "--once", "--home", home, "--plist-dir", plistDir, "--json"],
      {
        deps: {
          nowMs: () => nowMs,
          collectLocalTelemetry: async () => makeRichV10Telemetry(nowMs),
          collectHostInfraHealth: async () => longToolsInfra,
          daemon: {
            platform: "linux",
            execFile: async () => ({ stdout: "", stderr: "" }),
            fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
          },
        },
      },
    );
    expect(jsonRes.code).toBe(0);
    const snap = JSON.parse(jsonRes.out) as WatchSnapshot;

    const esc = String.fromCharCode(0x1b);
    for (const width of [60, 72, 80]) {
      const colored = renderWatchFrame(snap, { color: true, width, tick: 1, intervalSec: 5 });
      const toolsLine = colored.split("\n").find((l) => l.startsWith("  Tools:"));
      expect(toolsLine).toBeDefined();
      expect(toolsLine).toContain("…");

      // Every ESC byte in the entire frame MUST belong to a complete SGR sequence (\x1b[...m),
      // and every styled sequence on each line must be closed by \x1b[0m before end of line.
      for (const line of colored.split("\n")) {
        let openStyle = false;
        let idx = 0;
        while (idx < line.length) {
          if (line[idx] === esc) {
            expect(line[idx + 1]).toBe("[");
            let j = idx + 2;
            while (j < line.length) {
              const ch = line[j];
              if (ch === undefined || !((ch >= "0" && ch <= "9") || ch === ";")) break;
              j += 1;
            }
            expect(line[j]).toBe("m");
            const seq = line.slice(idx, j + 1);
            openStyle = seq !== `${esc}[0m` && seq !== `${esc}[m`;
            idx = j + 1;
            continue;
          }
          idx += 1;
        }
        expect(openStyle).toBe(false);
      }
    }

    // Lifecycle polish: pause() runs even if setRawMode throws, and quitting mid-collect skips extra frame
    let resumeCalls = 0;
    let pauseCalls = 0;
    const brokenRawStdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode() {
        throw new Error("ENOTTY");
      },
    });
    const origResume = brokenRawStdin.resume.bind(brokenRawStdin);
    const origPause = brokenRawStdin.pause.bind(brokenRawStdin);
    brokenRawStdin.resume = () => {
      resumeCalls += 1;
      return origResume();
    };
    brokenRawStdin.pause = () => {
      pauseCalls += 1;
      return origPause();
    };

    const midCollectRes = await execCli(
      ["watch", "--interval", "30", "--home", home, "--plist-dir", plistDir],
      {
        deps: {
          nowMs: () => nowMs,
          watchStdin: brokenRawStdin,
          watchStdoutIsTty: true,
          watchEnv: { NO_COLOR: "1" },
          collectLocalTelemetry: async () => {
            // Simulate user pressing 'q' while collectOnce is awaiting
            brokenRawStdin.write("q");
            await new Promise((r) => setImmediate(r));
            return makeRichV10Telemetry(nowMs);
          },
          collectHostInfraHealth: async () => longToolsInfra,
          daemon: {
            platform: "linux",
            execFile: async () => ({ stdout: "", stderr: "" }),
            fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
          },
        },
      },
    );
    expect(midCollectRes.code).toBe(0);
    expect(resumeCalls).toBeGreaterThanOrEqual(1);
    expect(pauseCalls).toBeGreaterThanOrEqual(1);
    // Should NOT emit a screen clear + frame after 'q' stopped the loop mid-collect!
    expect(midCollectRes.rawOut).not.toContain("\x1b[2J\x1b[H");
    expect(midCollectRes.rawOut.startsWith("\x1b[?25l")).toBe(true);
    expect(midCollectRes.rawOut.endsWith("\x1b[?25h")).toBe(true);
  });

  it("renders quota runway pace badges, recommendations, and filtered runway JSON in `headrace usage`", async () => {
    const home = makeTempDir();
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const deps: CliRuntimeDeps = {
      nowMs: () => nowMs,
      collectLocalTelemetry: async () => makeRichV10Telemetry(nowMs),
    };

    const human = await execCli(["usage", "--home", home], { deps });
    expect(human.code).toBe(0);
    expect(human.out).toContain("[SURPLUS]");
    expect(human.out).toContain("[EXHAUSTED]");
    expect(human.out).toMatch(/\[BURN FAST/);
    expect(human.out).toContain("Runway Forecast:");

    const jsonAll = await execCli(["usage", "--home", home, "--json"], { deps });
    expect(jsonAll.code).toBe(0);
    const parsedAll = JSON.parse(jsonAll.out) as {
      runway: {
        entries: Array<{ accountId: string; provider: string; paceStatus: string }>;
        summary: {
          surplusExpiringCount: number;
          exhaustedCount: number;
          burningFastCount: number;
          topAction: string | null;
        };
      };
    };
    expect(parsedAll.runway.entries.length).toBeGreaterThanOrEqual(5);
    expect(parsedAll.runway.summary.exhaustedCount).toBeGreaterThanOrEqual(1);
    expect(parsedAll.runway.summary.surplusExpiringCount).toBeGreaterThanOrEqual(1);
    expect(parsedAll.runway.summary.topAction).toBeTruthy();

    // --provider filters runway entries cleanly too
    const jsonFiltered = await execCli(
      ["usage", "--provider", "antigravity", "--home", home, "--json"],
      { deps },
    );
    expect(jsonFiltered.code).toBe(0);
    const parsedFiltered = JSON.parse(jsonFiltered.out) as {
      runway: { entries: Array<{ provider: string; poolId?: string }> };
    };
    expect(parsedFiltered.runway.entries.length).toBe(2);
    expect(parsedFiltered.runway.entries.every((e) => e.provider === "antigravity")).toBe(true);
  });
});
