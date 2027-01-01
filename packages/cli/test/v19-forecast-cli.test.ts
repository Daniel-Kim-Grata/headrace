import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type ForecastReport,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  appendTelemetryHistoryPoint,
  buildTelemetryHistoryPoint,
  createDemoPool,
} from "@headrace/core";
import { type RunningGateway, startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { runForecastCommand } from "../src/forecastCommand.js";
import { type CliIo, runCli } from "../src/index.js";

const NOW = Date.parse("2026-12-29T20:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();

const tempDirs: string[] = [];
const openGateways: RunningGateway[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openGateways.length > 0) {
    const gw = openGateways.pop();
    if (gw) await gw.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createCapturingIo(signal?: AbortSignal): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      ...(signal ? { signal } : {}),
    },
  };
}

function makeCliTelemetry(): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(NOW),
    providers: [],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        model: "claude-opus-4-6",
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 600_000,
        cacheCreationTokens: 50_000,
        estimatedCostUsd: 14,
        turns: 16,
        windowHours: 24,
      },
    ],
    usageByRepo: [],
    totalEstimatedCostUsd: 14,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("v1.9.0 Pillar 1 CLI: headrace forecast", () => {
  it("supports --help, offline human output, and --days 7/30/90 --json reading history + pool + telemetry", async () => {
    const tmpRoot = makeTempDir("headrace-v19-fc-cli-offline-");
    const home = path.join(tmpRoot, "headrace-home");
    const store = new HeadraceStore(home);
    store.initDirs();
    const accounts = createDemoPool(NOW);
    store.savePool(accounts);

    for (let d = 4; d >= 0; d -= 1) {
      const pt = buildTelemetryHistoryPoint({
        accounts,
        telemetry: makeCliTelemetry(),
        source: "auto_sync",
        nowMs: NOW - d * DAY_MS,
        homeDir: tmpRoot,
      });
      await appendTelemetryHistoryPoint(store, pt);
    }

    const deps = {
      nowMs: () => NOW,
      watchEnv: { HOME: tmpRoot },
      collectLocalTelemetry: async () => makeCliTelemetry(),
    };

    // 1. --help
    const helpCap = createCapturingIo();
    expect(await runCli(["forecast", "--help"], helpCap.io, deps)).toBe(0);
    expect(helpCap.out.join("\n")).toContain("headrace forecast");

    // 2. Offline human output (default 30d)
    const humanCap = createCapturingIo();
    const humanCode = await runCli(["forecast", "--home", home], humanCap.io, deps);
    expect(humanCode).toBe(0);
    const humanText = humanCap.out.join("\n");
    expect(humanText).toContain(
      "Headrace Burn-Rate Forecast & Tier-Sizing Optimizer (30d horizon)",
    );
    expect(humanText).toContain("30d Proj. API Value:");
    expect(humanText).toContain("Monthly Sub Cost:");
    expect(humanText).toContain("Blended ROI:");
    expect(humanText).toContain("Proj. Rollover Waste:");
    expect(humanText).not.toContain("\u001b");
    expect(humanText).not.toContain("\u009b");
    expect(humanText).not.toContain(tmpRoot);

    // 3. Offline --days 90 --json
    const jsonCap = createCapturingIo();
    const jsonCode = await runCli(
      ["forecast", "--days", "90", "--json", "--home", home],
      jsonCap.io,
      deps,
    );
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(jsonCap.out.join("\n")) as ForecastReport;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.days).toBe(90);
    expect(parsed.dataSources.hasHistory).toBe(true);
    expect(parsed.billingUnits.length).toBeGreaterThan(0);
  });

  it("supports --gateway loopback mode, enforces pre-read non-loopback token refusal, redirect:error, bounded read, and scrub-before-truncate errors", async () => {
    const tmpRoot = makeTempDir("headrace-v19-fc-cli-gw-");
    const home = path.join(tmpRoot, "headrace-home");
    const vaultDir = path.join(home, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const authToken = "e".repeat(64);
    const tokenFile = path.join(vaultDir, "gateway-auth.token");
    fs.writeFileSync(tokenFile, `${authToken}\n`, { mode: 0o600 });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      setupHomeDir: tmpRoot,
      accounts: createDemoPool(NOW),
      authToken,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeCliTelemetry(),
    });
    openGateways.push(gw);

    // 1. Live loopback gateway with --days 7 --json
    const gwCap = createCapturingIo();
    const gwCode = await runCli(
      [
        "forecast",
        "--days",
        "7",
        "--json",
        "--gateway",
        gw.url,
        "--auth-token-file",
        tokenFile,
        "--home",
        home,
      ],
      gwCap.io,
      { watchEnv: { HOME: tmpRoot } },
    );
    expect(gwCode).toBe(0);
    const gwJson = JSON.parse(gwCap.out.join("\n")) as ForecastReport;
    expect(gwJson.schemaVersion).toBe(1);
    expect(gwJson.days).toBe(7);
    expect(gwJson.billingUnits.length).toBeGreaterThan(0);

    // 2. PRE-READ non-loopback refusal: MUST reject BEFORE reading any token file from disk!
    let tokenReaderCalled = false;
    let fetchCalled = false;
    const store = new HeadraceStore(home);
    const preReadCap = createCapturingIo();
    const preReadCode = await runForecastCommand({
      positionals: [],
      flags: {
        gateway: "https://remote.example.com",
        "auth-token-file": path.join(tmpRoot, "does-not-even-exist.token"),
      },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: preReadCap.io,
      helpers: {
        readGatewayTokenFile: () => {
          tokenReaderCalled = true;
          return "should-never-read";
        },
      },
      deps: {
        watchEnv: { HOME: tmpRoot },
        fetch: (async () => {
          fetchCalled = true;
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    });
    expect(preReadCode).toBe(1);
    expect(tokenReaderCalled).toBe(false);
    expect(fetchCalled).toBe(false);
    expect(preReadCap.err.join("\n")).toContain("non-loopback");
    expect(preReadCap.err.join("\n")).not.toContain(tmpRoot);

    // 3. Non-loopback gateway without --auth-token-file: NEVER attaches env token, enforces
    //    redirect: "error", attaches timeout+caller signal, and scrubs BEFORE truncating long raw error bodies!
    let capturedHeaders: Record<string, string> | undefined;
    let capturedRedirect: string | undefined;
    let capturedSignal: AbortSignal | null | undefined;
    const synSecret = ["hrgw", "LongTailSecretLeak987654"].join("_");
    const longRawErr = `${"A".repeat(220)} ${synSecret} \u001b[31m${tmpRoot}/vault\u001b[0m`;
    const callerController = new AbortController();
    const remoteCap = createCapturingIo(callerController.signal);
    const remoteCode = await runCli(
      ["forecast", "--days", "30", "--gateway", "https://remote.example.com", "--home", home],
      remoteCap.io,
      {
        watchEnv: { HOME: tmpRoot, HEADRACE_GATEWAY_TOKEN: authToken },
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          capturedHeaders = init?.headers as Record<string, string> | undefined;
          capturedRedirect = init?.redirect;
          capturedSignal = init?.signal;
          return new Response(longRawErr, {
            status: 500,
            headers: { "content-type": "text/plain" },
          });
        }) as typeof fetch,
      },
    );
    expect(remoteCode).toBe(1);
    expect(capturedHeaders?.authorization).toBeUndefined();
    expect(capturedRedirect).toBe("error");
    expect(capturedSignal).toBeDefined();
    const remoteErrText = remoteCap.err.join("\n");
    expect(remoteErrText).not.toContain(synSecret);
    expect(remoteErrText).not.toContain(authToken);
    expect(remoteErrText).not.toContain(tmpRoot);
    expect(remoteErrText).not.toContain("\u001b");

    // 4. Oversized gateway response (> 8 MiB) rejected cleanly
    const hugeCap = createCapturingIo();
    const hugeCode = await runCli(
      ["forecast", "--gateway", "http://127.0.0.1:7842", "--home", home],
      hugeCap.io,
      {
        watchEnv: { HOME: tmpRoot },
        fetch: (async () =>
          new Response("x".repeat(8 * 1024 * 1024 + 128), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    );
    expect(hugeCode).toBe(1);
    expect(hugeCap.err.join("\n")).toContain("limit");
  });

  it("exits 1 with scrubbed errors on invalid flags, out-of-range --days, extra positionals, or invalid --gateway URLs", async () => {
    const tmpRoot = makeTempDir("headrace-v19-fc-cli-invalid-");
    const home = path.join(tmpRoot, "headrace-home");

    const invalidInvocations: string[][] = [
      ["forecast", "--days", "6", "--home", home],
      ["forecast", "--days", "91", "--home", home],
      ["forecast", "--days", "30.5", "--home", home],
      ["forecast", "--days", "-10", "--home", home],
      ["forecast", "--days", "abc", "--home", home],
      ["forecast", "--unknown-flag", "--home", home],
      ["forecast", "extra-positional", "--home", home],
      ["forecast", "--gateway", "javascript:alert(1)", "--home", home],
      ["forecast", "--json=yes", "--home", home],
    ];

    for (const argv of invalidInvocations) {
      const cap = createCapturingIo();
      const code = await runCli(argv, cap.io, { watchEnv: { HOME: tmpRoot } });
      expect(code, `expected exit 1 for argv ${JSON.stringify(argv)}`).toBe(1);
      expect(cap.err.join("\n").length).toBeGreaterThan(0);
    }
  });
});
