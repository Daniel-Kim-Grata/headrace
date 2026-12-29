import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  HeadraceStore,
  SPARKLINE_BARS,
  type TelemetryHistoryPoint,
  type TelemetryHistoryReport,
  appendTelemetryHistoryPoint,
} from "@headrace/core";
import { createHistoryService, handleHistoryHttpRequest } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { runHistoryCommand } from "../src/historyCommand.js";

const BASE_NOW = Date.parse("2026-12-29T20:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v12-history-cli-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
    out,
    err,
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function seedStoreHistory(store: HeadraceStore): Promise<void> {
  const points: TelemetryHistoryPoint[] = [
    {
      schemaVersion: 1,
      timestamp: new Date(BASE_NOW - 26 * HOUR_MS).toISOString(),
      source: "auto_sync",
      pools: [
        {
          key: "claude-1",
          accountId: "claude-1",
          label: "Claude Max #1",
          provider: "anthropic",
          planName: "claude-max-20x",
          billingKind: "subscription",
          remainingPercent: 80,
          weeklyRemainingPercent: 80,
          resetsAt: new Date(BASE_NOW + 4 * DAY_MS).toISOString(),
          burnUsd24h: 22,
          turns24h: 18,
        },
        {
          key: "codex-1",
          accountId: "codex-1",
          label: "Codex Pro",
          provider: "openai",
          planName: "chatgpt-pro",
          billingKind: "subscription",
          remainingPercent: 90,
          weeklyRemainingPercent: 90,
          resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
          burnUsd24h: 12,
          turns24h: 10,
        },
      ],
      totalBurnUsd24h: 34,
      totalTurns24h: 28,
      totalTokens24h: 300_000,
      ledgerAvoidedPaygUsd: 15,
      ledgerRescuedSpilloverUsd: 6,
      activeSessions: 2,
      stalledSessions: 0,
    },
    {
      schemaVersion: 1,
      timestamp: new Date(BASE_NOW - 1 * HOUR_MS).toISOString(),
      source: "auto_sync",
      pools: [
        {
          key: "claude-1",
          accountId: "claude-1",
          label: "Claude Max #1",
          provider: "anthropic",
          planName: "claude-max-20x",
          billingKind: "subscription",
          remainingPercent: 52,
          weeklyRemainingPercent: 52,
          resetsAt: new Date(BASE_NOW + 4 * DAY_MS).toISOString(),
          burnUsd24h: 38,
          turns24h: 30,
        },
        {
          key: "codex-1",
          accountId: "codex-1",
          label: "Codex Pro",
          provider: "openai",
          planName: "chatgpt-pro",
          billingKind: "subscription",
          remainingPercent: 74,
          weeklyRemainingPercent: 74,
          resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
          burnUsd24h: 16,
          turns24h: 14,
        },
      ],
      totalBurnUsd24h: 54,
      totalTurns24h: 44,
      totalTokens24h: 480_000,
      ledgerAvoidedPaygUsd: 29,
      ledgerRescuedSpilloverUsd: 12,
      activeSessions: 1,
      stalledSessions: 0,
    },
  ];
  for (const pt of points) {
    await appendTelemetryHistoryPoint(store, pt);
  }
}

describe("v1.2.0 Pillar 2 — CLI `headrace history` Command", () => {
  it("prints a friendly message on empty history and renders formatted sparkline table, provider filters, and JSON locally", async () => {
    const store = makeTempStore();

    // 1. Empty store
    const emptyIo = makeIo();
    const emptyCode = await runHistoryCommand({
      flags: {},
      store,
      io: emptyIo.io,
      deps: { nowMs: () => BASE_NOW },
    });
    expect(emptyCode).toBe(0);
    expect(emptyIo.out.join("\n")).toContain("No telemetry history recorded yet");

    // 2. Seeded store formatted report with Unicode sparkline bars
    await seedStoreHistory(store);
    const tableIo = makeIo();
    const tableCode = await runHistoryCommand({
      flags: { days: "7" },
      store,
      io: tableIo.io,
      deps: { nowMs: () => BASE_NOW },
    });
    expect(tableCode).toBe(0);
    const output = tableIo.out.join("\n");
    expect(output).toContain("Headrace Telemetry History & Subscription ROI (7d window");
    expect(output).toContain("Claude Max #1");
    expect(output).toContain("Codex Pro");
    expect(output).toContain("Peak Burn Hours (UTC):");
    expect([...SPARKLINE_BARS].some((ch) => output.includes(ch))).toBe(true);

    // 3. Provider filter + JSON output
    const jsonIo = makeIo();
    const jsonCode = await runHistoryCommand({
      flags: { days: "7", provider: "anthropic", json: true },
      store,
      io: jsonIo.io,
      deps: { nowMs: () => BASE_NOW },
    });
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(jsonIo.out.join("\n")) as TelemetryHistoryReport;
    expect(parsed.days).toBe(7);
    expect(parsed.sampleCount).toBe(2);
    expect(parsed.byAccount).toHaveLength(1);
    expect(parsed.byAccount[0]?.accountId).toBe("claude-1");
    expect(parsed.roi.estimatedApiValueUsd).toBe(60); // 22 (day 1) + 38 (day 2)

    // 4. Invalid CLI flags fail cleanly with exit code 1
    const badFlagCases: Array<Record<string, string | boolean>> = [
      { days: "0" },
      { days: "31" },
      { days: "abc" },
      { provider: "invalid_vendor" },
      { account: "../etc" },
    ];
    for (const badFlags of badFlagCases) {
      const badIo = makeIo();
      const code = await runHistoryCommand({
        flags: badFlags,
        store,
        io: badIo.io,
        deps: { nowMs: () => BASE_NOW },
      });
      expect(code, `expected failure for ${JSON.stringify(badFlags)}`).toBe(1);
      expect(badIo.err.length).toBeGreaterThan(0);
    }
  });

  it("queries --gateway via resolveLocalGatewayBridgeTarget with loopback vault token, scrubs tokens from errors, and enforces non-loopback vault-token guard", async () => {
    const store = makeTempStore();
    await seedStoreHistory(store);

    // Write a 0600 vault gateway auth token inside $HEADRACE_HOME/vault/gateway-auth.token
    const vaultToken = "hr_live_secret_vault_token_9876543210";
    const vaultTokenPath = path.join(store.homeDir, "vault", "gateway-auth.token");
    fs.writeFileSync(vaultTokenPath, `${vaultToken}\n`, { mode: 0o600 });

    const service = createHistoryService({
      store,
      getAccounts: (): AccountRecord[] => [],
      nowMs: () => BASE_NOW,
    });

    const receivedAuthHeaders: Array<string | undefined> = [];
    const receivedAdminHeaders: Array<string | undefined> = [];

    const server = http.createServer(async (req, res) => {
      receivedAuthHeaders.push(req.headers.authorization);
      receivedAdminHeaders.push(
        typeof req.headers["x-headrace-admin-token"] === "string"
          ? req.headers["x-headrace-admin-token"]
          : undefined,
      );
      if (req.headers.authorization !== `Bearer ${vaultToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: `Unauthorized header ${String(req.headers.authorization ?? "")} (expected Bearer ${vaultToken})`,
          }),
        );
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const sendJson = (r: http.ServerResponse, code: number, body: unknown) => {
        r.writeHead(code, { "content-type": "application/json; charset=utf-8" });
        r.end(JSON.stringify(body));
      };
      const handled = await handleHistoryHttpRequest(service, req, res, url, { sendJson });
      if (!handled) sendJson(res, 404, { error: "Not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    openServers.push(server);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Loopback gateway auto-discovers vault token, never sends admin token, returns report
    const gwIo = makeIo();
    const gwCode = await runHistoryCommand({
      flags: { gateway: baseUrl, days: "14", provider: "openai", json: true },
      store,
      io: gwIo.io,
      deps: { nowMs: () => BASE_NOW, watchEnv: {} },
    });
    expect(gwCode).toBe(0);
    expect(receivedAuthHeaders[0]).toBe(`Bearer ${vaultToken}`);
    expect(receivedAdminHeaders[0]).toBeUndefined();
    const gwReport = JSON.parse(gwIo.out.join("\n")) as TelemetryHistoryReport;
    expect(gwReport.days).toBe(14);
    expect(gwReport.byAccount).toHaveLength(1);
    expect(gwReport.byAccount[0]?.provider).toBe("openai");
    expect(gwIo.out.join("\n")).not.toContain(vaultToken);

    // 2. Non-loopback gateway MUST refuse local vault token (non-loopback vault-token guard!)
    let remoteFetchCalled = false;
    const nonLoopbackIo = makeIo();
    const nonLoopbackCode = await runHistoryCommand({
      flags: {
        gateway: "https://remote.headrace.example.com",
        "auth-token-file": vaultTokenPath,
      },
      store,
      io: nonLoopbackIo.io,
      deps: {
        nowMs: () => BASE_NOW,
        watchEnv: {},
        fetch: (async () => {
          remoteFetchCalled = true;
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    });
    expect(nonLoopbackCode).toBe(1);
    expect(remoteFetchCalled).toBe(false);
    const errText = nonLoopbackIo.err.join("\n");
    expect(errText).not.toContain(vaultToken);
    expect(errText.toLowerCase()).toMatch(/vault|loopback|refus/);

    // 3. Token scrubbing on HTTP error responses
    const badTokenPath = path.join(store.homeDir, "other-token.txt");
    const otherToken = "hr_wrong_token_secret_11223344";
    fs.writeFileSync(badTokenPath, `${otherToken}\n`, { mode: 0o600 });
    const errIo = makeIo();
    const errCode = await runHistoryCommand({
      flags: { gateway: baseUrl, "auth-token-file": badTokenPath },
      store,
      io: errIo.io,
      deps: { nowMs: () => BASE_NOW, watchEnv: {} },
    });
    expect(errCode).toBe(1);
    expect(errIo.err.join("\n")).not.toContain(vaultToken);
    expect(errIo.err.join("\n")).not.toContain(otherToken);
  });
});
