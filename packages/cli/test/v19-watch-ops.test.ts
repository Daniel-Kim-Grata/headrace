import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  HeadraceStore,
  type HostInfraHealthSnapshot,
  type LocalTelemetrySnapshot,
  createSchedule,
  saveAutopilotConfig,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CliRuntimeDeps,
  WATCH_VIEW_TABS,
  type WatchSnapshot,
  renderWatchFrame,
  runCli,
} from "../src/index.js";
import type { CliCommandHelpers } from "../src/v09Commands.js";
import { collectWatchSnapshot, runWatchCommand } from "../src/watchCommand.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v19-watch-ops-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function assertStrictSgrClosure(rendered: string): void {
  const esc = String.fromCharCode(0x1b);
  for (const line of rendered.split("\n")) {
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

async function execCli(
  argv: string[],
  deps?: CliRuntimeDeps,
): Promise<{ code: number; out: string; err: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = await runCli(
    argv,
    {
      stdout: (line) => outLines.push(line),
      stderr: (line) => errLines.push(line),
    },
    deps,
  );
  return { code, out: outLines.join("\n"), err: errLines.join("\n") };
}

function makeTelemetry(nowMs: number): LocalTelemetrySnapshot {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  return {
    capturedAt: new Date(nowMs).toISOString(),
    providers: [
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-1",
        label: "Claude Max #1",
        installed: true,
        authenticated: true,
        planTier: "max_20x",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.92,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(4 * 3_600_000),
          },
        ],
        activeSessions: [],
        usage: [
          {
            provider: "anthropic",
            accountLabel: "Claude Max #1",
            model: "claude-opus-4-6",
            inputTokens: 100_000,
            outputTokens: 15_000,
            cacheReadTokens: 320_000,
            cacheCreationTokens: 10_000,
            estimatedCostUsd: 1.45,
            turns: 12,
            windowHours: 24,
          },
        ],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "openai",
        adapterKind: "codex_cli",
        accountId: "codex-expired",
        label: "Codex Expired",
        installed: true,
        authenticated: false,
        planTier: "pro",
        models: ["gpt-5.4"],
        windows: [],
        activeSessions: [],
        usage: [],
        useHostHome: true,
        advisories: [],
      },
    ],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        model: "claude-opus-4-6",
        inputTokens: 100_000,
        outputTokens: 15_000,
        cacheReadTokens: 320_000,
        cacheCreationTokens: 10_000,
        estimatedCostUsd: 1.45,
        turns: 12,
        windowHours: 24,
      },
    ],
    usageByRepo: [],
    totalEstimatedCostUsd: 1.45,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

function makeInfra(nowMs: number): HostInfraHealthSnapshot {
  return {
    capturedAt: new Date(nowMs).toISOString(),
    overallStatus: "ok",
    checks: [{ name: "cli:claude", category: "cli", status: "ok", summary: "claude available" }],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.9.0 Pillar 2 CLI: watchCommand.ts Operations Readiness & Prompt-Cache Strip", () => {
  it("preserves WATCH_VIEW_TABS and renders OPERATIONS READINESS (Tab 5) + 24h Prompt-Cache Efficiency (Tab 3) in local direct mode", async () => {
    expect(WATCH_VIEW_TABS.map((t) => t.id)).toEqual([
      "all",
      "quotas",
      "burn",
      "alerts",
      "sessions",
    ]);

    const home = makeTempDir();
    const plistDir = makeTempDir("headrace-v19-plist-");
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const store = new HeadraceStore(home);
    store.initDirs();

    await saveAutopilotConfig(
      store,
      { autoCalibrateEnabled: true, resetAlertsEnabled: true },
      { nowMs, homeDir: home },
    );
    await createSchedule(
      store,
      {
        id: "alerts-30m",
        kind: "alerts_evaluate",
        enabled: true,
        intervalMinutes: 30,
      },
      { nowMs, homeDir: home },
    );

    const deps: CliRuntimeDeps = {
      nowMs: () => nowMs,
      collectLocalTelemetry: async () => makeTelemetry(nowMs),
      collectHostInfraHealth: async () => makeInfra(nowMs),
      watchEnv: { NO_COLOR: "1" },
      daemon: {
        platform: "linux",
        execFile: async () => ({ stdout: "", stderr: "" }),
        fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
      },
    };

    // 1. Tab 5 (`sessions`) renders OPERATIONS READINESS with Auth, Autopilot, and Schedules
    const sessionsRes = await execCli(
      ["watch", "--once", "--tab", "sessions", "--home", home, "--plist-dir", plistDir],
      deps,
    );
    expect(sessionsRes.code).toBe(0);
    expect(sessionsRes.out).not.toContain("\x1b");
    expect(sessionsRes.out).toContain("OPERATIONS READINESS");
    expect(sessionsRes.out).toContain("AUTH ALERT: 1 expired");
    expect(sessionsRes.out).toContain("Heavy swarm window open now");
    expect(sessionsRes.out).toContain("Auto-Calibrate: ON");
    expect(sessionsRes.out).toContain("alerts-30m");
    expect(sessionsRes.out).toContain("every 30m");

    // 2. Tab 3 (`burn`) renders compact 1-line `24h Prompt-Cache Efficiency` strip
    const burnRes = await execCli(
      ["watch", "--once", "--tab", "burn", "--home", home, "--plist-dir", plistDir],
      deps,
    );
    expect(burnRes.code).toBe(0);
    expect(burnRes.out).not.toContain("\x1b");
    expect(burnRes.out).toContain("24h Prompt-Cache Efficiency:");
    expect(burnRes.out).toContain("hit ");

    // 3. JSON snapshot contains `operations` and color rendering enforces strict SGR closure across narrow widths
    const jsonRes = await execCli(
      ["watch", "--once", "--json", "--home", home, "--plist-dir", plistDir],
      deps,
    );
    expect(jsonRes.code).toBe(0);
    const snap = JSON.parse(jsonRes.out) as WatchSnapshot;
    expect(snap.operations?.authHealth?.authExpired).toBe(1);
    expect(snap.operations?.autopilot?.autoCalibrateEnabled).toBe(true);
    expect(snap.operations?.schedules?.[0]?.id).toBe("alerts-30m");
    expect(snap.operations?.efficiency?.hours).toBe(24);

    for (const width of [60, 72, 80, 104]) {
      assertStrictSgrClosure(
        renderWatchFrame(snap, { color: true, width, tab: "sessions", interactive: true }),
      );
      assertStrictSgrClosure(
        renderWatchFrame(snap, { color: true, width, tab: "burn", interactive: true }),
      );
    }
  });

  it("supports gateway operations fetches on sessions & burn tabs, preserves exact 6 hitPaths on default --once --json, and degrades silently on 404", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });
    const vaultSecret = "k".repeat(64);
    fs.writeFileSync(path.join(home, "vault", "gateway-auth.token"), `${vaultSecret}\n`, {
      mode: 0o600,
    });

    let opsReturn404 = false;
    const hitPaths = new Set<string>();
    const dynLeak = ["sk", "ant", "gwleak998877"].join("-");

    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${vaultSecret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      hitPaths.add(pathname);

      if (pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", version: "1.9.0" }));
        return;
      }
      if (pathname === "/api/pool/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accounts: [] }));
        return;
      }
      if (pathname === "/api/usage") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            totals: { localEstimatedCostUsd: 1.5 },
            byModel: [],
            byRepo: [],
            activeSessions: [],
            stalledSessions: [],
          }),
        );
        return;
      }
      if (pathname === "/api/infra") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(makeInfra(Date.parse("2026-12-29T18:00:00.000Z"))));
        return;
      }
      if (pathname === "/api/swarms") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ swarms: [] }));
        return;
      }
      if (pathname === "/api/audit") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ entries: [] }));
        return;
      }
      if (opsReturn404) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      if (pathname === "/api/auth/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: 1,
            capturedAt: "2026-12-29T18:00:00.000Z",
            summary: {
              total: 3,
              healthy: 1,
              expiring_soon: 0,
              auth_expired: 1,
              degraded: 1,
              no_models: 0,
              offline: 0,
              actionRequiredCount: 2,
            },
            entries: [],
            advisories: [`Check /Users/alice/vault ${dynLeak}`],
          }),
        );
        return;
      }
      if (pathname === "/api/autopilot") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            config: { autoCalibrateEnabled: false, resetAlertsEnabled: true },
            state: { recentResetTransitions: [] },
            recommendations: [{ action: "wait_for_reset", waitMinutes: 35, message: "Wait" }],
          }),
        );
        return;
      }
      if (pathname === "/api/schedules") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schedules: [
              {
                schemaVersion: 1,
                id: "nightly-diag",
                kind: "diagnostic_snapshot",
                enabled: true,
                utcHour: 4,
                utcMinute: 0,
                nextRunAt: "2026-12-30T04:00:00.000Z",
                lastRunAt: "2026-12-29T04:00:00.000Z",
                lastStatus: "ok",
                runCount: 7,
                recentRuns: [],
              },
            ],
          }),
        );
        return;
      }
      if (pathname === "/api/efficiency") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: 1,
            hours: 24,
            totals: {
              turns: 20,
              totalPromptInputTokens: 300_000,
              cacheReadTokens: 240_000,
              cacheHitPct: 80.0,
              netCacheSavingsUsd: 1.95,
              cacheCreationOverheadUsd: 0.1,
              estimatedUncachedWasteUsd: 0.05,
            },
            stickyRouting: { hitRatePct: 91.2, stickySwitches: 1 },
            hotspots: [],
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
      // 1. Default `--once --gateway <url> --json` preserves EXACT 6 hitPaths!
      hitPaths.clear();
      const defaultRes = await execCli(
        ["watch", "--once", "--gateway", gwUrl, "--home", home, "--json"],
        { nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"), watchEnv: {} },
      );
      expect(defaultRes.code).toBe(0);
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

      // 2. `--once --tab sessions --gateway <url>` fetches all 4 ops endpoints & renders OPERATIONS READINESS (zero PII/secrets)
      hitPaths.clear();
      const sessionsGw = await execCli(
        ["watch", "--once", "--tab", "sessions", "--gateway", gwUrl, "--home", home, "--no-color"],
        { nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"), watchEnv: {} },
      );
      expect(sessionsGw.code).toBe(0);
      expect(hitPaths.has("/api/auth/health")).toBe(true);
      expect(hitPaths.has("/api/autopilot")).toBe(true);
      expect(hitPaths.has("/api/schedules")).toBe(true);
      expect(hitPaths.has("/api/efficiency")).toBe(true);
      expect(sessionsGw.out).toContain("OPERATIONS READINESS");
      expect(sessionsGw.out).toContain("AUTH ALERT: 1 expired · 1 degraded");
      expect(sessionsGw.out).toContain("Wait 35m for quota reset");
      expect(sessionsGw.out).toContain("nightly-diag");
      expect(sessionsGw.out).toContain("daily 04:00 UTC");
      expect(sessionsGw.out).not.toContain("/Users/alice");
      expect(sessionsGw.out).not.toContain(dynLeak);
      expect(sessionsGw.out).not.toContain(vaultSecret);

      // 3. `--once --tab burn --gateway <url>` renders `24h Prompt-Cache Efficiency` strip
      const burnGw = await execCli(
        ["watch", "--once", "--tab", "burn", "--gateway", gwUrl, "--home", home, "--no-color"],
        { nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"), watchEnv: {} },
      );
      expect(burnGw.code).toBe(0);
      expect(burnGw.out).toContain("24h Prompt-Cache Efficiency:");
      expect(burnGw.out).toContain("80.0%");
      expect(burnGw.out).toContain("$1.95");

      // 4. Full silent 404 degradation when all ops endpoints are absent on gateway
      opsReturn404 = true;
      const degradedRes = await execCli(
        ["watch", "--once", "--tab", "sessions", "--gateway", gwUrl, "--home", home, "--json"],
        { nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"), watchEnv: {} },
      );
      expect(degradedRes.code).toBe(0);
      const degradedSnap = JSON.parse(degradedRes.out) as WatchSnapshot;
      expect(degradedSnap.warnings).toEqual([]);
      expect(degradedSnap.operations).toBeUndefined();

      // 6. Partial 404 degradation: only /api/schedules succeeds while other 3 ops endpoints 404
      const partialRes = await execCli(
        ["watch", "--once", "--tab", "sessions", "--gateway", gwUrl, "--home", home, "--no-color"],
        {
          nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"),
          watchEnv: {},
          fetch: async (input) => {
            const u = new URL(String(input));
            if (u.pathname === "/health") {
              return new Response(JSON.stringify({ status: "ok", version: "1.9.0" }), {
                status: 200,
              });
            }
            if (u.pathname === "/api/pool/status") {
              return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
            }
            if (u.pathname === "/api/usage") {
              return new Response(
                JSON.stringify({
                  totals: {},
                  byModel: [],
                  byRepo: [],
                  activeSessions: [],
                  stalledSessions: [],
                }),
                { status: 200 },
              );
            }
            if (u.pathname === "/api/infra") {
              return new Response(
                JSON.stringify(makeInfra(Date.parse("2026-12-29T18:00:00.000Z"))),
                { status: 200 },
              );
            }
            if (u.pathname === "/api/swarms") {
              return new Response(JSON.stringify({ swarms: [] }), { status: 200 });
            }
            if (u.pathname === "/api/audit") {
              return new Response(JSON.stringify({ entries: [] }), { status: 200 });
            }
            if (u.pathname === "/api/schedules") {
              return new Response(
                JSON.stringify({
                  schedules: [
                    {
                      schemaVersion: 1,
                      id: "partial-sched",
                      kind: "alerts_evaluate",
                      enabled: true,
                      intervalMinutes: 15,
                      nextRunAt: "2026-12-29T18:15:00.000Z",
                      lastRunAt: null,
                      lastStatus: null,
                      runCount: 0,
                      recentRuns: [],
                    },
                  ],
                }),
                { status: 200 },
              );
            }
            return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
          },
        },
      );
      expect(partialRes.code).toBe(0);
      expect(partialRes.out).toContain("OPERATIONS READINESS");
      expect(partialRes.out).toContain("partial-sched");
      expect(partialRes.out).toContain("every 15m");
      expect(partialRes.out).not.toContain("Warnings:");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses --auth-token-file and --admin-token-file on non-loopback --gateway BEFORE reading disk or making any fetch", async () => {
    const home = makeTempDir();
    const store = new HeadraceStore(home);
    let readCalls = 0;
    let fetchCalls = 0;

    const stubHelpers: CliCommandHelpers = {
      validProviders: new Set(),
      validPresets: new Set(["balanced"]),
      validTrustTiers: new Set(),
      parseStrictIntFlag: (_raw, _name, min) => ({ ok: true, value: min }),
      validateEnumFlag: <T extends string>(
        _raw: string | boolean | undefined,
        _v: ReadonlySet<T>,
        _n: string,
        fallback: T,
      ) => ({ ok: true, value: fallback }),
      readGatewayTokenFile: () => {
        readCalls += 1;
        throw new Error("MUST NEVER READ DISK FOR NON-LOOPBACK URL");
      },
      withSigintAbort: async (fn) => fn(new AbortController().signal),
      loadHydratedPoolContext: () => {
        throw new Error("should not load pool");
      },
      resolveCliWorkspace: () => home,
    };

    const countingFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200 });
    };

    for (const [flagKey, expectedRe] of [
      ["auth-token-file", /refusing.*vault auth token.*non-loopback/i],
      ["admin-token-file", /refusing.*vault admin token.*non-loopback/i],
    ] as const) {
      const errs: string[] = [];
      const code = await runWatchCommand({
        flags: {
          once: true,
          gateway: "https://remote.headrace.example.com",
          [flagKey]: "/tmp/external-secret.token",
        },
        store,
        homeOverride: home,
        io: { stdout: () => {}, stderr: (line) => errs.push(line) },
        helpers: stubHelpers,
        deps: { fetch: countingFetch, watchEnv: {} },
      });
      expect(code).toBe(1);
      expect(errs.join("\n")).toMatch(expectedRe);
      expect(readCalls).toBe(0);
      expect(fetchCalls).toBe(0);
    }

    // Direct collectWatchSnapshot also refuses BEFORE reading disk or fetching
    await expect(
      collectWatchSnapshot({
        store,
        helpers: stubHelpers,
        gatewayUrl: "https://remote.headrace.example.com",
        authTokenFile: "/tmp/external-secret.token",
        preset: "balanced",
        windowHours: 24,
        deps: { fetch: countingFetch, watchEnv: {} },
      }),
    ).rejects.toThrow(/refusing.*vault auth token.*non-loopback/i);
    expect(readCalls).toBe(0);
    expect(fetchCalls).toBe(0);
  });

  it("forwards --hours 168 to /api/efficiency?hours=168 and degrades silently on legacy v1.6.0 gateways returning 404 on ops endpoints", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });
    const vaultSecret = "w".repeat(64);
    fs.writeFileSync(path.join(home, "vault", "gateway-auth.token"), `${vaultSecret}\n`, {
      mode: 0o600,
    });

    type GwMode = "v190" | "legacy_160" | "legacy_unversioned_404";
    let gwMode: GwMode = "v190";
    const hitFullUrls: string[] = [];
    const hitPaths = new Set<string>();

    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${vaultSecret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const fullPath = `${parsed.pathname}${parsed.search}`;
      hitFullUrls.push(fullPath);
      hitPaths.add(parsed.pathname);

      if (parsed.pathname === "/health") {
        const healthPayload =
          gwMode === "v190"
            ? { status: "ok", version: "1.9.0" }
            : gwMode === "legacy_160"
              ? { status: "ok", version: "1.6.0" }
              : { status: "ok" };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(healthPayload));
        return;
      }
      if (parsed.pathname === "/api/pool/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accounts: [] }));
        return;
      }
      if (parsed.pathname === "/api/usage") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            totals: { localEstimatedCostUsd: 2.5 },
            byModel: [],
            byRepo: [],
            activeSessions: [],
            stalledSessions: [],
          }),
        );
        return;
      }
      if (parsed.pathname === "/api/infra") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(makeInfra(Date.parse("2026-12-29T18:00:00.000Z"))));
        return;
      }
      if (parsed.pathname === "/api/swarms") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ swarms: [] }));
        return;
      }
      if (parsed.pathname === "/api/audit") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ entries: [] }));
        return;
      }

      if (gwMode !== "v190") {
        // Legacy v1.6.0 gateway does not implement /api/auth/health, /api/autopilot, /api/schedules, or /api/efficiency
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      if (parsed.pathname === "/api/efficiency") {
        const reqHours = Number.parseInt(parsed.searchParams.get("hours") ?? "24", 10);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: 1,
            hours: Number.isInteger(reqHours) ? reqHours : 24,
            totals: {
              turns: 90,
              totalPromptInputTokens: 1_200_000,
              cacheReadTokens: 990_000,
              cacheHitPct: 82.5,
              netCacheSavingsUsd: 6.4,
              cacheCreationOverheadUsd: 0.3,
              estimatedUncachedWasteUsd: 0.15,
            },
            stickyRouting: { hitRatePct: 94.0, stickySwitches: 2 },
            hotspots: [],
          }),
        );
        return;
      }
      if (parsed.pathname === "/api/auth/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: 1,
            summary: { total: 1, healthy: 1, expiring_soon: 0, auth_expired: 0, degraded: 0 },
            entries: [],
            advisories: [],
          }),
        );
        return;
      }
      if (parsed.pathname === "/api/autopilot") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            config: { autoCalibrateEnabled: true, resetAlertsEnabled: true },
            recommendations: [],
          }),
        );
        return;
      }
      if (parsed.pathname === "/api/schedules") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ schedules: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp address");
    const gwUrl = `http://127.0.0.1:${addr.port}`;
    const fixedNow = () => Date.parse("2026-12-29T18:00:00.000Z");

    try {
      // 1. `--hours 168` forwards to `/api/efficiency?hours=168` and renders `168h Prompt-Cache Efficiency`
      hitFullUrls.length = 0;
      hitPaths.clear();
      const burn168Res = await execCli(
        [
          "watch",
          "--once",
          "--tab",
          "burn",
          "--hours",
          "168",
          "--gateway",
          gwUrl,
          "--home",
          home,
          "--no-color",
        ],
        { nowMs: fixedNow, watchEnv: {} },
      );
      expect(burn168Res.code).toBe(0);
      expect(hitFullUrls).toContain("/api/efficiency?hours=168");
      expect(hitFullUrls).toContain("/api/usage?windowHours=168");
      expect(burn168Res.out).toContain("168h Prompt-Cache Efficiency:");
      expect(burn168Res.out).toContain("82.5%");
      expect(burn168Res.out).toContain("$6.40");

      const json168Res = await execCli(
        [
          "watch",
          "--once",
          "--tab",
          "burn",
          "--hours",
          "168",
          "--gateway",
          gwUrl,
          "--home",
          home,
          "--json",
        ],
        { nowMs: fixedNow, watchEnv: {} },
      );
      expect(json168Res.code).toBe(0);
      const snap168 = JSON.parse(json168Res.out) as WatchSnapshot;
      expect(snap168.windowHours).toBe(168);
      expect(snap168.operations?.efficiency?.hours).toBe(168);

      // 2. Legacy v1.6.0 gateway (`/health` advertises version `1.6.0` and ops routes return 404):
      //    gracefully skips v1.7+ ops endpoints with zero warnings and clean TUI output
      gwMode = "legacy_160";
      hitFullUrls.length = 0;
      hitPaths.clear();
      const legacyJsonRes = await execCli(
        ["watch", "--once", "--tab", "sessions", "--gateway", gwUrl, "--home", home, "--json"],
        { nowMs: fixedNow, watchEnv: {} },
      );
      expect(legacyJsonRes.code).toBe(0);
      const legacySnap = JSON.parse(legacyJsonRes.out) as WatchSnapshot;
      expect(legacySnap.daemon.gatewayVersion).toBe("1.6.0");
      expect(legacySnap.warnings).toEqual([]);
      expect(legacySnap.operations).toBeUndefined();
      expect(hitPaths.has("/api/auth/health")).toBe(false);
      expect(hitPaths.has("/api/autopilot")).toBe(false);
      expect(hitPaths.has("/api/schedules")).toBe(false);
      expect(hitPaths.has("/api/efficiency")).toBe(false);

      const legacyTuiRes = await execCli(
        ["watch", "--once", "--tab", "sessions", "--gateway", gwUrl, "--home", home, "--no-color"],
        { nowMs: fixedNow, watchEnv: {} },
      );
      expect(legacyTuiRes.code).toBe(0);
      expect(legacyTuiRes.out).not.toContain("Warnings:");
      expect(legacyTuiRes.out).not.toContain("404");

      // 3. Unversioned legacy gateway where all 4 ops endpoints are probed and return 404:
      //    degrades silently with zero warnings and undefined operations
      gwMode = "legacy_unversioned_404";
      hitFullUrls.length = 0;
      hitPaths.clear();
      const unversionedRes = await execCli(
        [
          "watch",
          "--once",
          "--tab",
          "sessions",
          "--hours",
          "168",
          "--gateway",
          gwUrl,
          "--home",
          home,
          "--json",
        ],
        { nowMs: fixedNow, watchEnv: {} },
      );
      expect(unversionedRes.code).toBe(0);
      expect(hitPaths.has("/api/auth/health")).toBe(true);
      expect(hitPaths.has("/api/autopilot")).toBe(true);
      expect(hitPaths.has("/api/schedules")).toBe(true);
      expect(hitFullUrls).toContain("/api/efficiency?hours=168");
      const unversionedSnap = JSON.parse(unversionedRes.out) as WatchSnapshot;
      expect(unversionedSnap.warnings).toEqual([]);
      expect(unversionedSnap.operations).toBeUndefined();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
