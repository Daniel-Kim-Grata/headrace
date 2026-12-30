import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@headrace/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@headrace/core")>();
  const alerts = await import("../../core/src/alerts.js");
  return { ...core, ...alerts };
});

import {
  type AccountRecord,
  type AccountRunwayForecast,
  HeadraceStore,
  type PoolRunwayReport,
  type QuotaWindowRunway,
} from "@headrace/core";
import {
  type AlertService,
  HEADRACE_ALERTS_MCP_TOOL,
  MACOS_OSASCRIPT_PATH,
  createAlertService,
  handleAlertsHttpRequest,
  handleAlertsMcpCall,
  sanitizeMacOsNotificationArg,
  validateAlertWebhookUrl,
} from "../src/alertService.js";
import {
  renderAlertsBannerHtml,
  renderAlertsCardHtml,
  renderAlertsScriptJs,
  renderAlertsStylesCss,
} from "../src/dashboardAlerts.js";
import { httpError } from "../src/httpError.js";

const BASE_NOW = Date.parse("2026-12-29T19:00:00.000Z");
const HOUR_MS = 3_600_000;
const tempDirs: string[] = [];
const openServices: AlertService[] = [];
const openServers: http.Server[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v11-alerts-gw-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

afterEach(async () => {
  while (openServices.length > 0) {
    openServices.pop()?.close();
  }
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

function makeRunway(
  items: Array<{
    accountId: string;
    label: string;
    remainingFraction: number;
    hoursUntilReset?: number;
    paceStatus?: QuotaWindowRunway["paceStatus"];
    health?: AccountRunwayForecast["health"];
    kind?: QuotaWindowRunway["kind"];
    resetsAt?: string;
  }>,
  nowMs = BASE_NOW,
): PoolRunwayReport {
  const entries: AccountRunwayForecast[] = items.map((item) => {
    const hoursUntilReset = item.hoursUntilReset ?? 12;
    const kind = item.kind ?? "weekly";
    const paceStatus =
      item.paceStatus ?? (item.remainingFraction <= 0.02 ? "exhausted" : "on_pace");
    const win: QuotaWindowRunway = {
      kind,
      remainingFraction: item.remainingFraction,
      remainingPercent: Math.round(item.remainingFraction * 100),
      resetsAt: item.resetsAt ?? new Date(nowMs + hoursUntilReset * HOUR_MS).toISOString(),
      hoursUntilReset,
      windowDurationHours: kind === "burst_5h" ? 5 : 168,
      burnRateFractionPerHour: 0.02,
      burnRateSource: "trajectory",
      projectedHoursToExhaustion: item.remainingFraction <= 0.02 ? 0 : null,
      projectedRemainingAtReset: item.remainingFraction,
      paceRatio: 1,
      paceStatus,
    };
    return {
      accountId: item.accountId,
      label: item.label,
      provider: "anthropic",
      billingKind: "subscription",
      health: item.health ?? "healthy",
      primaryWindowKind: kind,
      remainingFraction: item.remainingFraction,
      hoursUntilReset,
      projectedHoursToExhaustion: win.projectedHoursToExhaustion,
      projectedRemainingAtReset: win.projectedRemainingAtReset,
      burnRateFractionPerHour: 0.02,
      paceStatus,
      recentUsage: {
        windowHours: 24,
        turns: 5,
        totalTokens: 50_000,
        estimatedCostUsd: 0.5,
        tokensPerHour: 2_000,
        usdPerHour: 0.02,
      },
      windows: [win],
      recommendedAction: "Shift work to fallback pool.",
    };
  });
  return {
    capturedAt: new Date(nowMs).toISOString(),
    windowHours: 24,
    entries,
    summary: {
      surplusExpiringCount: entries.filter((e) => e.paceStatus === "surplus_expiring").length,
      onPaceCount: entries.filter((e) => e.paceStatus === "on_pace").length,
      burningFastCount: entries.filter((e) => e.paceStatus === "burning_fast").length,
      exhaustedCount: entries.filter((e) => e.paceStatus === "exhausted").length,
      topAction: null,
    },
  };
}

async function startAlertsHttpServer(
  service: AlertService,
  adminToken?: string,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const sendJson = (r: http.ServerResponse, code: number, body: unknown) => {
      r.writeHead(code, { "content-type": "application/json; charset=utf-8" });
      r.end(JSON.stringify(body));
    };
    const readJsonBody = async (r: http.IncomingMessage): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const chunk of r) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const text = Buffer.concat(chunks).toString("utf8").trim();
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    };
    const assertAdminAuthorized = (r: http.IncomingMessage) => {
      if (!adminToken) return;
      if (r.headers["x-headrace-admin-token"] !== adminToken) {
        throw httpError(403, "Admin token required.");
      }
    };
    try {
      const handled = await handleAlertsHttpRequest(service, req, res, url, {
        sendJson,
        readJsonBody,
        assertAdminAuthorized,
      });
      if (!handled) {
        sendJson(res, 404, { error: "Not found." });
      }
    } catch (err) {
      const code =
        err && typeof err === "object" && "statusCode" in err && typeof err.statusCode === "number"
          ? err.statusCode
          : 500;
      sendJson(res, code, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}`, server };
}

async function readSseChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (acc: string) => boolean,
  timeoutMs = 3_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let acc = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining),
      ),
    ]);
    if (result.value) {
      acc += decoder.decode(result.value, { stream: true });
      if (predicate(acc)) return acc;
    }
    if (result.done) break;
  }
  return acc;
}

describe("v1.1.0 Pillar 2 — Gateway Alert Service, SSE, Notifiers, MCP & Cockpit UI", () => {
  it("handles HTTP routes (/api/alerts, evaluate, ack, ack-all) with admin gating and validation", async () => {
    const store = makeTempStore();
    let currentRunway = makeRunway([
      { accountId: "claude-1", label: "Claude #1", remainingFraction: 0.14 },
      { accountId: "claude-2", label: "Claude #2", remainingFraction: 0.03 },
    ]);

    const service = createAlertService({
      store,
      getRunwayReport: () => currentRunway,
      nowMs: () => BASE_NOW,
      env: {},
    });
    openServices.push(service);
    const { baseUrl } = await startAlertsHttpServer(service, "secret-admin-tok");

    // POST /api/alerts/evaluate without admin token -> 403
    const unauthEval = await fetch(`${baseUrl}/api/alerts/evaluate`, { method: "POST" });
    expect(unauthEval.status).toBe(403);

    // POST /api/alerts/evaluate with admin token -> 200 and creates 2 alerts
    const evalRes = await fetch(`${baseUrl}/api/alerts/evaluate`, {
      method: "POST",
      headers: { "x-headrace-admin-token": "secret-admin-tok", "content-type": "application/json" },
      body: "{}",
    });
    expect(evalRes.status).toBe(200);
    const evalJson = (await evalRes.json()) as {
      transitionsCount: number;
      summary: { unacknowledged: number };
    };
    expect(evalJson.transitionsCount).toBe(2);
    expect(evalJson.summary.unacknowledged).toBe(2);

    // GET /api/alerts with severity filter (both "critical" and "warn" alias)
    const critRes = await fetch(`${baseUrl}/api/alerts?severity=critical`);
    expect(critRes.status).toBe(200);
    const critJson = (await critRes.json()) as { alerts: Array<{ id: string; severity: string }> };
    expect(critJson.alerts).toHaveLength(1);
    expect(critJson.alerts[0]?.severity).toBe("critical");

    const warnRes = await fetch(`${baseUrl}/api/alerts?severity=warn`);
    expect(warnRes.status).toBe(200);
    const warnJson = (await warnRes.json()) as { alerts: Array<{ id: string; severity: string }> };
    expect(warnJson.alerts).toHaveLength(1);
    expect(warnJson.alerts[0]?.severity).toBe("warning");

    // Invalid query params -> 400
    expect((await fetch(`${baseUrl}/api/alerts?status=bogus`)).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/alerts?limit=999`)).status).toBe(400);

    // Ack single alert (403 without admin, 404 unknown, 400 unsafe id, 200 valid)
    const critId = critJson.alerts[0]?.id ?? "";
    expect((await fetch(`${baseUrl}/api/alerts/${critId}/ack`, { method: "POST" })).status).toBe(
      403,
    );
    expect(
      (
        await fetch(`${baseUrl}/api/alerts/alrt_doesnotexist/ack`, {
          method: "POST",
          headers: { "x-headrace-admin-token": "secret-admin-tok" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/api/alerts/${encodeURIComponent("../bad")}/ack`, {
          method: "POST",
          headers: { "x-headrace-admin-token": "secret-admin-tok" },
        })
      ).status,
    ).toBe(400);

    const ackRes = await fetch(`${baseUrl}/api/alerts/${critId}/ack`, {
      method: "POST",
      headers: { "x-headrace-admin-token": "secret-admin-tok" },
    });
    expect(ackRes.status).toBe(200);
    const ackJson = (await ackRes.json()) as {
      acknowledged: boolean;
      changed: boolean;
      summary: { acknowledged: number };
    };
    expect(ackJson.acknowledged).toBe(true);
    expect(ackJson.changed).toBe(true);
    expect(ackJson.summary.acknowledged).toBe(1);

    // Ack-all remaining
    const ackAllRes = await fetch(`${baseUrl}/api/alerts/ack-all`, {
      method: "POST",
      headers: { "x-headrace-admin-token": "secret-admin-tok" },
    });
    expect(ackAllRes.status).toBe(200);
    const ackAllJson = (await ackAllRes.json()) as {
      acknowledgedCount: number;
      summary: { unacknowledged: number };
    };
    expect(ackAllJson.acknowledgedCount).toBe(1);
    expect(ackAllJson.summary.unacknowledged).toBe(0);

    // Simulate recovery so history has resolved alerts
    currentRunway = makeRunway([
      { accountId: "claude-1", label: "Claude #1", remainingFraction: 0.9 },
      { accountId: "claude-2", label: "Claude #2", remainingFraction: 0.95 },
    ]);
    await service.evaluateNow();
    const resolvedRes = await fetch(`${baseUrl}/api/alerts?status=resolved`);
    const resolvedJson = (await resolvedRes.json()) as { alerts: unknown[] };
    expect(resolvedJson.alerts.length).toBeGreaterThanOrEqual(2);
  });

  it("streams SSE live events, supports Last-Event-ID replay, enforces subscriber cap & backpressure eviction", async () => {
    const store = makeTempStore();
    const service = createAlertService({
      store,
      nowMs: () => BASE_NOW,
      env: {},
      maxSseSubscribers: 2,
      sseHeartbeatMs: 60_000,
    });
    openServices.push(service);
    const { baseUrl } = await startAlertsHttpServer(service);

    // Connect subscriber 1
    const ctrl1 = new AbortController();
    const sse1 = await fetch(`${baseUrl}/api/alerts/events`, { signal: ctrl1.signal });
    expect(sse1.status).toBe(200);
    expect(sse1.headers.get("content-type")).toContain("text/event-stream");
    const reader1 = sse1.body?.getReader();
    expect(reader1).toBeDefined();
    if (!reader1) return;

    const snapChunk = await readSseChunk(reader1, (s) => s.includes("event: alert_snapshot"));
    expect(snapChunk).toContain("event: alert_snapshot");

    // Fire 2 transitions while subscriber 1 is connected
    await service.evaluateNow(
      makeRunway([{ accountId: "claude-1", label: "Claude #1", remainingFraction: 0.15 }]),
    );
    const trigChunk = await readSseChunk(reader1, (s) => s.includes("event: alert_triggered"));
    expect(trigChunk).toContain("id: 1");
    expect(trigChunk).toContain("event: alert_triggered");

    await service.evaluateNow(
      makeRunway([{ accountId: "claude-1", label: "Claude #1", remainingFraction: 0.03 }]),
    );
    const escChunk = await readSseChunk(reader1, (s) => s.includes("event: alert_escalated"));
    expect(escChunk).toContain("id: 2");
    expect(escChunk).toContain("event: alert_escalated");

    // Connect subscriber 2 with Last-Event-ID: 1 -> must replay ONLY seq 2!
    const ctrl2 = new AbortController();
    const sse2 = await fetch(`${baseUrl}/api/alerts/events`, {
      headers: { "last-event-id": "1" },
      signal: ctrl2.signal,
    });
    expect(sse2.status).toBe(200);
    const reader2 = sse2.body?.getReader();
    expect(reader2).toBeDefined();
    if (!reader2) return;
    const replayText = await readSseChunk(reader2, (s) => s.includes("id: 2"));
    expect(replayText).toContain("event: alert_snapshot");
    expect(replayText).toContain("id: 2");
    expect(replayText).not.toContain("id: 1\n");

    // Subscriber 3 exceeds maxSseSubscribers=2 -> 429
    const sse3 = await fetch(`${baseUrl}/api/alerts/events`);
    expect(sse3.status).toBe(429);

    // Invalid Last-Event-ID -> 400
    ctrl2.abort();
    await new Promise((r) => setTimeout(r, 30));
    const badCursor = await fetch(`${baseUrl}/api/alerts/events`, {
      headers: { "last-event-id": "not-a-number" },
    });
    expect(badCursor.status).toBe(400);

    // Direct backpressure eviction check with a synthetic slow ServerResponse
    ctrl1.abort();
    await new Promise((r) => setTimeout(r, 30));
    let destroyed = false;
    let writableLength = 0;
    const fakeReq = new (
      await import("node:events")
    ).EventEmitter() as unknown as http.IncomingMessage;
    fakeReq.headers = {};
    const fakeResEmitter = new (await import("node:events")).EventEmitter();
    const fakeRes = Object.assign(fakeResEmitter, {
      writableEnded: false,
      destroyed: false,
      writeHead: () => fakeRes,
      write: () => true,
      end: () => {},
      destroy: () => {
        destroyed = true;
        fakeRes.destroyed = true;
      },
    }) as unknown as http.ServerResponse;
    Object.defineProperty(fakeRes, "writableLength", {
      get: () => writableLength,
      configurable: true,
    });

    service.handleSseRequest(fakeReq, fakeRes, new URL("http://127.0.0.1/api/alerts/events"));
    expect(service.getSubscriberCount()).toBe(1);
    writableLength = 300 * 1024; // exceeds 256 KiB MAX_ALERT_SSE_BUFFER_BYTES
    await service.evaluateNow(
      makeRunway([{ accountId: "claude-1", label: "Claude #1", remainingFraction: 0.0 }]),
    );
    expect(destroyed).toBe(true);
    expect(service.getSubscriberCount()).toBe(0);

    // Close service -> subsequent SSE returns 503
    service.close();
    const closedRes = await fetch(`${baseUrl}/api/alerts/events`);
    expect(closedRes.status).toBe(503);
  });

  it("keeps macOS notifications OFF by default and passes injection-proof sanitized argv when explicitly enabled", async () => {
    const store = makeTempStore();
    const calls: Array<{
      file: string;
      args: readonly string[];
      opts: { shell?: boolean; timeout?: number };
    }> = [];
    const mockExecFile = (
      file: string,
      args: readonly string[],
      opts: { shell?: boolean; timeout?: number },
      cb: (err: Error | null) => void,
    ) => {
      calls.push({ file, args: [...args], opts });
      cb(null);
    };

    // 1. Default (HEADRACE_NOTIFY_MACOS unset) AND under VITEST=true -> must NOT fire
    const offService = createAlertService({
      store,
      platform: "darwin",
      env: { HEADRACE_NOTIFY_MACOS: "1", VITEST: "true" },
      execFileImpl: mockExecFile,
    });
    openServices.push(offService);
    await offService.evaluateNow(
      makeRunway([{ accountId: "c1", label: "Claude", remainingFraction: 0.1 }]),
    );
    await offService.flushNotifications();
    expect(calls).toHaveLength(0);

    // 2. Explicitly enabled on darwin with hostile injection payload in label
    const store2 = makeTempStore();
    const onService = createAlertService({
      store: store2,
      platform: "darwin",
      enableMacOsNotifications: true,
      execFileImpl: mockExecFile,
    });
    openServices.push(onService);

    const hostileLabel = `"; do shell script "whoami" & $(id) \`rm -rf /\`\n\x00\x07 bob@corp.com sk-ant-api03-1234567890abcdefghijklmnop /Users/bob/private ${"X".repeat(250)}`;
    await onService.evaluateNow(
      makeRunway([{ accountId: "c-hostile", label: hostileLabel, remainingFraction: 0.04 }]),
    );
    await onService.flushNotifications();

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call).toBeDefined();
    if (!call) return;
    expect(call.file).toBe(MACOS_OSASCRIPT_PATH);
    expect(call.opts.shell).toBe(false);
    // Script lines before `--` MUST be strictly static with ZERO interpolation
    const sepIndex = call.args.indexOf("--");
    expect(sepIndex).toBeGreaterThan(0);
    const scriptPart = call.args.slice(0, sepIndex).join(" ");
    expect(scriptPart).toContain("on run argv");
    expect(scriptPart).toContain("item 1 of argv");
    expect(scriptPart).not.toContain("whoami");
    expect(scriptPart).not.toContain("do shell script");

    const argvPart = call.args.slice(sepIndex + 1);
    expect(argvPart).toHaveLength(3);
    for (const arg of argvPart) {
      expect(arg.length).toBeLessThanOrEqual(160);
      expect([...arg].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)).toBe(
        false,
      );
      expect(arg).not.toContain("bob@corp.com");
      expect(arg).not.toContain("sk-ant-api03");
      expect(arg).not.toContain("/Users/bob");
    }

    // Direct helper verification
    expect(sanitizeMacOsNotificationArg("hi\n\r\0\x1bthere")).toBe("hi there");
  });

  it("enforces webhook SSRF validation, secret redaction, redirect:error, rate limit, and non-blocking error handling", async () => {
    // SSRF & protocol checks
    expect(validateAlertWebhookUrl("https://hooks.example.com/headrace").hostname).toBe(
      "hooks.example.com",
    );
    expect(validateAlertWebhookUrl("http://127.0.0.1:8787/hook").hostname).toBe("127.0.0.1");
    expect(validateAlertWebhookUrl("http://localhost:8787/hook").hostname).toBe("localhost");

    for (const bad of [
      "http://hooks.example.com/insecure",
      "https://user:pass@hooks.example.com/hook",
      "http://169.254.169.254/latest/meta-data/",
      "https://169.254.169.254/latest/meta-data/",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://[fd00:ec2::254]/latest/meta-data/",
      "https://10.0.0.5/internal",
      "https://172.16.0.10/internal",
      "https://192.168.1.20/internal",
      "https://[::ffff:169.254.169.254]/meta",
      "https://[::ffff:10.0.0.1]/priv",
      "https://[fe80::1]/ll",
      "https://0.0.0.0/zero",
    ]) {
      expect(() => validateAlertWebhookUrl(bad), `expected SSRF block for ${bad}`).toThrow();
    }

    // Delivery, redirect:error, body cancellation, rate limit (10/min), non-blocking errors
    const store = makeTempStore();
    const sent: Array<{ url: string; init: RequestInit }> = [];
    const errors: Array<{ channel: string; message: string }> = [];
    let bodyCancelledCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      sent.push({ url: String(input), init: init ?? {} });
      if (sent.length === 1) {
        return {
          ok: false,
          status: 500,
          body: {
            cancel: async () => {
              bodyCancelledCount += 1;
            },
          },
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        body: {
          cancel: async () => {
            bodyCancelledCount += 1;
          },
        },
      } as unknown as Response;
    };

    const service = createAlertService({
      store,
      webhookUrl: "https://hooks.example.com/alerts",
      fetchImpl: mockFetch,
      nowMs: () => BASE_NOW,
      onNotifierError: (channel, message) => errors.push({ channel, message }),
    });
    openServices.push(service);

    // Trigger 12 distinct alerts in the same minute -> max 10 delivered, 2 rate-limited
    const twelveAccounts = Array.from({ length: 12 }, (_, i) => ({
      accountId: `acc-${i}`,
      label: `Acct ${i} secret-user@corp.com sk-ant-api03-1234567890abcdefghijklmnop`,
      remainingFraction: 0.1,
    }));
    await service.evaluateNow(makeRunway(twelveAccounts));
    await service.flushNotifications();

    expect(sent).toHaveLength(10);
    expect(bodyCancelledCount).toBe(10);
    expect(sent[0]?.init.redirect).toBe("error");
    const firstBody = String(sent[0]?.init.body ?? "");
    expect(firstBody).not.toContain("secret-user@corp.com");
    expect(firstBody).not.toContain("sk-ant-api03");
    // 1 HTTP 500 error + 2 rate-limit errors, none threw or crashed evaluateNow
    expect(errors.some((e) => e.channel === "webhook" && e.message.includes("HTTP 500"))).toBe(
      true,
    );
    expect(errors.filter((e) => e.message.includes("rate-limited")).length).toBe(2);
  });

  it("supports MCP headrace_alerts in both live gateway mode and offline direct stdio mode", async () => {
    expect(HEADRACE_ALERTS_MCP_TOOL.name).toBe("headrace_alerts");

    // 1. Live gateway mode
    const store = makeTempStore();
    const service = createAlertService({
      store,
      getRunwayReport: () =>
        makeRunway([{ accountId: "claude-live", label: "Claude Live", remainingFraction: 0.04 }]),
      nowMs: () => BASE_NOW,
    });
    openServices.push(service);

    const evalRes = await handleAlertsMcpCall(
      { action: "evaluate" },
      { alertService: service, nowMs: BASE_NOW },
    );
    expect(evalRes.action).toBe("evaluate");
    const alerts = evalRes.alerts as Array<{ id: string; kind: string }>;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe("low_quota_critical");

    // Shorthand ackAlertId without explicit action
    const ackRes = await handleAlertsMcpCall(
      { ackAlertId: alerts[0]?.id },
      { alertService: service, nowMs: BASE_NOW + 1000 },
    );
    expect(ackRes.acknowledged).toBe(true);

    // Invalid params rejected cleanly
    await expect(
      handleAlertsMcpCall({ action: "invalid" }, { alertService: service }),
    ).rejects.toThrow(/action/i);
    await expect(handleAlertsMcpCall({ limit: 500 }, { alertService: service })).rejects.toThrow(
      /limit/i,
    );

    // 2. Offline direct stdio mode (no alertService, reads local store pool & persists alerts.json)
    const offlineStore = makeTempStore();
    const offlineAccounts: AccountRecord[] = [
      {
        id: "codex-offline",
        label: "Codex Offline",
        provider: "openai",
        planName: "Pro",
        billingKind: "subscription",
        adapterKind: "codex_cli",
        models: ["gpt-5.3-codex"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: {
          capturedAt: new Date(BASE_NOW).toISOString(),
          source: "local_telemetry",
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.12,
              windowDurationMs: 7 * 24 * HOUR_MS,
              resetsAt: new Date(BASE_NOW + 40 * HOUR_MS).toISOString(),
            },
          ],
        },
      },
    ];
    offlineStore.savePool(offlineAccounts);

    const offlineEval = await handleAlertsMcpCall(
      { evaluate: true },
      { store: offlineStore, nowMs: BASE_NOW },
    );
    const offlineAlerts = offlineEval.alerts as Array<{ id: string; kind: string }>;
    expect(offlineAlerts).toHaveLength(1);
    expect(offlineAlerts[0]?.kind).toBe("low_quota_warning");

    const offlineList = await handleAlertsMcpCall({ status: "active" }, { store: offlineStore });
    expect((offlineList.alerts as unknown[]).length).toBe(1);

    const offlineAckAll = await handleAlertsMcpCall(
      { action: "ack_all" },
      { store: offlineStore, nowMs: BASE_NOW + 5000 },
    );
    expect(offlineAckAll.acknowledgedCount).toBe(1);
  });

  it("renders CSP-safe Cockpit alerts banner, card, and script compatible with minimal node:vm DOM", async () => {
    const css = renderAlertsStylesCss();
    const banner = renderAlertsBannerHtml();
    const card = renderAlertsCardHtml();
    const script = renderAlertsScriptJs();
    const combined = `${css}\n${banner}\n${card}\n${script}`;

    // Strictly zero unsafe DOM/storage/eval/querySelector/classList usage
    for (const forbidden of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "new Function",
      "localStorage",
      "sessionStorage",
      "document.cookie",
      "querySelector",
      "classList",
    ]) {
      expect(combined).not.toContain(forbidden);
    }
    expect(combined).not.toMatch(/\beval\s*\(/);
    expect(banner).toContain('id="alerts-banner"');
    expect(card).toContain('id="alerts-card"');
    expect(css).toMatch(/#alerts-summary-strip:empty\s*\{\s*display:\s*none;\s*\}/);
    expect(card).toMatch(/<div\b[^>]*\bid="alerts-summary-strip"[^>]*><\/div>/);

    // Execute script cleanly inside minimal node:vm DOM and verify rendering + ack click
    interface MiniEl {
      id: string;
      tag: string;
      className: string;
      textContent: string;
      value: string;
      disabled: boolean;
      style: Record<string, string>;
      children: MiniEl[];
      listeners: Record<string, Array<() => void>>;
      append: (...nodes: MiniEl[]) => void;
      replaceChildren: () => void;
      addEventListener: (ev: string, fn: () => void) => void;
    }

    const elements = new Map<string, MiniEl>();
    const makeEl = (tag: string, id = ""): MiniEl => {
      const node: MiniEl = {
        id,
        tag,
        className: "",
        textContent: "",
        value: "",
        disabled: false,
        style: {},
        children: [],
        listeners: {},
        append(...nodes) {
          this.children.push(...nodes);
        },
        replaceChildren() {
          this.children = [];
        },
        addEventListener(ev, fn) {
          this.listeners[ev] = this.listeners[ev] ?? [];
          this.listeners[ev].push(fn);
        },
      };
      if (id) elements.set(id, node);
      return node;
    };

    for (const id of [
      "alerts-banner",
      "alerts-banner-badge",
      "alerts-banner-msg",
      "alerts-banner-view-btn",
      "alerts-banner-ack-all-btn",
      "alerts-card",
      "alerts-count-badge",
      "alerts-sse-pill",
      "alerts-evaluate-btn",
      "alerts-ack-all-btn",
      "alerts-refresh-btn",
      "alerts-status-filter",
      "alerts-severity-filter",
      "alerts-summary-strip",
      "alerts-list",
      "alerts-action-out",
    ]) {
      makeEl("div", id);
    }

    const ackedUrls: string[] = [];
    const mockFetch = async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        ackedUrls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({ acknowledged: true, acknowledgedCount: 1 }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          capturedAt: new Date(BASE_NOW).toISOString(),
          thresholds: {
            warnRemainingPercent: 20,
            criticalRemainingPercent: 5,
            surplusHoursThreshold: 18,
          },
          alerts: [
            {
              id: "alrt_vm123456",
              kind: "quota_exhausted",
              severity: "critical",
              status: "active",
              accountId: "claude-1",
              accountLabel: "Claude #1",
              windowKind: "burst_5h",
              remainingPercent: 0,
              hoursUntilReset: 2,
              title: "Quota exhausted: Claude #1",
              message: "5h burst exhausted.",
              recommendedAction: "Shift to Claude #2.",
              occurrenceCount: 1,
            },
          ],
          summary: {
            totalActive: 1,
            unacknowledged: 1,
            critical: 1,
            warning: 0,
            info: 0,
            acknowledged: 0,
            resolvedHistory: 0,
          },
        }),
      };
    };

    const sandbox = {
      document: {
        getElementById: (id: string) => elements.get(id) ?? null,
        createElement: (tag: string) => makeEl(tag),
      },
      fetch: mockFetch,
      URLSearchParams,
      TextDecoder,
      AbortController,
      encodeURIComponent,
      JSON,
      Object,
      Array,
      String,
    };

    const wrapped = `${script}\nthis.__testApi = { loadAlerts, renderAlertsPayload, ackAlertById, clearAlertsView };`;
    const ctx = vm.createContext(sandbox);
    new vm.Script(wrapped, { filename: "v11-alerts-cockpit.js" }).runInContext(ctx);
    const api = (ctx as { __testApi: { loadAlerts: () => Promise<boolean> } }).__testApi;

    expect(await api.loadAlerts()).toBe(true);
    expect(elements.get("alerts-banner")?.style.display).toBe("flex");
    expect(elements.get("alerts-banner-badge")?.textContent).toBe("1 Alert");
    expect(elements.get("alerts-count-badge")?.textContent).toBe("1 unacked");
    expect(elements.get("alerts-list")?.children).toHaveLength(1);

    // Click the dynamically rendered Ack button inside the alert row
    const row = elements.get("alerts-list")?.children[0];
    const head = row?.children[0];
    const ackBtn = head?.children[1];
    expect(ackBtn?.textContent).toBe("Ack");
    ackBtn?.listeners.click?.[0]?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(ackedUrls).toContain("/api/alerts/alrt_vm123456/ack");

    // P3 regression: filtering Alerts card to status=resolved while active unacked alerts exist
    // must keep showing the active unacked alert (never a resolved historical alert) in #alerts-banner
    const fullApi = (
      ctx as {
        __testApi: {
          renderAlertsPayload: (payload: unknown, meta?: unknown) => void;
        };
      }
    ).__testApi;
    fullApi.renderAlertsPayload(
      {
        capturedAt: new Date(BASE_NOW).toISOString(),
        alerts: [
          {
            id: "alrt_resolved_old",
            kind: "reset_recovered",
            severity: "info",
            status: "resolved",
            accountId: "codex-1",
            accountLabel: "Codex #1",
            windowKind: "weekly",
            title: "RESOLVED HISTORICAL ALERT SHOULD NOT APPEAR IN BANNER",
            message: "Old resolved message.",
          },
        ],
        summary: {
          totalActive: 1,
          unacknowledged: 1,
          critical: 1,
          warning: 0,
          info: 0,
          acknowledged: 0,
          resolvedHistory: 1,
        },
      },
      { status: "resolved", severity: "" },
    );
    expect(elements.get("alerts-banner")?.style.display).toBe("flex");
    expect(elements.get("alerts-banner-msg")?.textContent).toContain("Quota exhausted: Claude #1");
    expect(elements.get("alerts-banner-msg")?.textContent).not.toContain(
      "RESOLVED HISTORICAL ALERT",
    );

    // Lock Session via clearAlertsView() must empty #alerts-summary-strip so :empty hides it
    expect(elements.get("alerts-summary-strip")?.children.length).toBeGreaterThan(0);
    (
      ctx as {
        __testApi: {
          clearAlertsView: () => void;
        };
      }
    ).__testApi.clearAlertsView();
    expect(elements.get("alerts-summary-strip")?.children).toHaveLength(0);
  });

  it("blocks trailing-dot metadata/local hostnames, extended IPv6 transition literals, DNS-resolved private IPs, and scrubs webhook tokens from error logs", async () => {
    // 1. Trailing-dot metadata/.internal/.local + IPv6 NAT64/6to4/IPv4-translated/IPv4-compatible/discard
    for (const bad of [
      "https://metadata.google.internal./computeMetadata/v1/",
      "https://metadata.goog./hook",
      "https://custom.internal./hook",
      "https://nas.local/hook",
      "https://nas.local./hook",
      "https://[::ffff:0:169.254.169.254]/v4-translated",
      "https://[::ffff:0:a9fe:a9fe]/v4-translated-hex",
      "https://[::169.254.169.254]/v4-compat",
      "https://[::a9fe:a9fe]/v4-compat-hex",
      "https://[64:ff9b::169.254.169.254]/nat64",
      "https://[64:ff9b:1::10.0.0.1]/nat64-local",
      "https://[2002:a9fe:a9fe::1]/6to4",
      "https://[100::1]/discard",
    ]) {
      expect(() => validateAlertWebhookUrl(bad), `expected SSRF block for ${bad}`).toThrow();
    }

    // 2. DNS-resolved private / loopback / metadata IP refusal (and public IP allowance)
    const blockedCases: Array<{
      name: string;
      resolved: Array<{ address: string; family: number }>;
    }> = [
      { name: "IMDSv1 IPv4", resolved: [{ address: "169.254.169.254", family: 4 }] },
      { name: "loopback IPv4", resolved: [{ address: "127.0.0.1", family: 4 }] },
      {
        name: "mixed public + RFC1918",
        resolved: [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ],
      },
      { name: "loopback IPv6", resolved: [{ address: "::1", family: 6 }] },
      { name: "AWS IMDS IPv6 ULA", resolved: [{ address: "fd00:ec2::254", family: 6 }] },
      { name: "NAT64 IPv6", resolved: [{ address: "64:ff9b::a9fe:a9fe", family: 6 }] },
    ];

    for (const tc of blockedCases) {
      const store = makeTempStore();
      let fetchCalled = 0;
      const errors: string[] = [];
      const svc = createAlertService({
        store,
        webhookUrl: "https://rebind.example.com/services/T1/B2/secret-path-token",
        fetchImpl: async () => {
          fetchCalled += 1;
          return { ok: true, status: 200 } as Response;
        },
        lookupImpl: async () => tc.resolved,
        nowMs: () => BASE_NOW,
        onNotifierError: (_ch, msg) => errors.push(msg),
      });
      openServices.push(svc);
      await svc.evaluateNow(
        makeRunway([{ accountId: "c1", label: "Claude", remainingFraction: 0.04 }]),
      );
      await svc.flushNotifications();
      expect(fetchCalled, `expected fetch blocked for ${tc.name}`).toBe(0);
      expect(errors.some((m) => m.includes("blocked private, loopback"))).toBe(true);
    }

    // 3. Public DNS resolution succeeds & webhook URL/path/query tokens are scrubbed from fetch error logs
    const storePublic = makeTempStore();
    const secretUrl =
      "https://hooks.slack.com/services/T000111/B000222/VerySecretWebhookToken999?sig=QuerySecret888";
    const scrubbedErrors: string[] = [];
    let attempt = 0;
    const svcScrub = createAlertService({
      store: storePublic,
      webhookUrl: secretUrl,
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error(`request to ${secretUrl} failed: ECONNREFUSED`);
        }
        throw new Error(
          "socket closed on /services/T000111/B000222/VerySecretWebhookToken999?sig=QuerySecret888",
        );
      },
      nowMs: () => BASE_NOW,
      onNotifierError: (_ch, msg) => scrubbedErrors.push(msg),
    });
    openServices.push(svcScrub);
    await svcScrub.evaluateNow(
      makeRunway([
        { accountId: "c1", label: "Claude #1", remainingFraction: 0.04 },
        { accountId: "c2", label: "Claude #2", remainingFraction: 0.1 },
      ]),
    );
    await svcScrub.flushNotifications();
    expect(attempt).toBe(2);
    expect(scrubbedErrors).toHaveLength(2);
    for (const msg of scrubbedErrors) {
      expect(msg).not.toContain("VerySecretWebhookToken999");
      expect(msg).not.toContain("QuerySecret888");
      expect(msg).not.toContain("T000111/B000222");
    }
  });

  it("merges partial threshold overrides onto custom service thresholds and rejects array/non-object thresholds with HTTP 400", async () => {
    const store = makeTempStore();
    const service = createAlertService({
      store,
      thresholds: {
        warnRemainingPercent: 35,
        criticalRemainingPercent: 10,
        surplusHoursThreshold: 24,
      },
      getRunwayReport: () =>
        makeRunway([{ accountId: "claude-1", label: "Claude #1", remainingFraction: 0.22 }]),
      nowMs: () => BASE_NOW,
      env: {},
    });
    openServices.push(service);
    const { baseUrl } = await startAlertsHttpServer(service, "admin-tok");
    const headers = {
      "content-type": "application/json",
      "x-headrace-admin-token": "admin-tok",
    };

    // Rejects array, null, primitive, and non-numeric threshold fields with HTTP 400
    for (const badBody of [
      { thresholds: [] },
      { thresholds: [20, 5] },
      { thresholds: null },
      { thresholds: "bad" },
      { thresholds: { criticalRemainingPercent: null } },
      { thresholds: { criticalRemainingPercent: 40 } }, // >= custom warnRemainingPercent (35)
    ]) {
      const badRes = await fetch(`${baseUrl}/api/alerts/evaluate`, {
        method: "POST",
        headers,
        body: JSON.stringify(badBody),
      });
      expect(badRes.status, `expected 400 for ${JSON.stringify(badBody)}`).toBe(400);
    }

    // Valid partial override criticalRemainingPercent: 25 (< custom warn 35) succeeds and preserves custom warn=35 & surplus=24
    const partialRes = await fetch(`${baseUrl}/api/alerts/evaluate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ thresholds: { criticalRemainingPercent: 25 } }),
    });
    expect(partialRes.status).toBe(200);
    const partialJson = (await partialRes.json()) as {
      thresholds: {
        warnRemainingPercent: number;
        criticalRemainingPercent: number;
        surplusHoursThreshold: number;
      };
      alerts: Array<{ kind: string }>;
    };
    expect(partialJson.thresholds.warnRemainingPercent).toBe(35);
    expect(partialJson.thresholds.criticalRemainingPercent).toBe(25);
    expect(partialJson.thresholds.surplusHoursThreshold).toBe(24);
    expect(partialJson.alerts[0]?.kind).toBe("low_quota_critical");

    // Partial short-alias override (warnPercent) overrides custom warnRemainingPercent cleanly
    const aliasRes = await fetch(`${baseUrl}/api/alerts/evaluate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ thresholds: { warnPercent: 40 } }),
    });
    expect(aliasRes.status).toBe(200);
    const aliasJson = (await aliasRes.json()) as {
      thresholds: {
        warnRemainingPercent: number;
        criticalRemainingPercent: number;
        surplusHoursThreshold: number;
      };
    };
    expect(aliasJson.thresholds.warnRemainingPercent).toBe(40);
    expect(aliasJson.thresholds.criticalRemainingPercent).toBe(10);
    expect(aliasJson.thresholds.surplusHoursThreshold).toBe(24);
  });

  it("emits non-notifying SSE refresh on critical -> warning de-escalation so subscribers get the new alert ID without notifier spam", async () => {
    const store = makeTempStore();
    let webhookCount = 0;
    let macOsCount = 0;

    const service = createAlertService({
      store,
      nowMs: () => BASE_NOW,
      env: {},
      platform: "darwin",
      enableMacOsNotifications: true,
      execFileImpl: (_f, _a, _o, cb) => {
        macOsCount += 1;
        cb(null);
      },
      webhookUrl: "https://hooks.example.com/deescalation",
      fetchImpl: async () => {
        webhookCount += 1;
        return { ok: true, status: 200 } as Response;
      },
      sseHeartbeatMs: 60_000,
    });
    openServices.push(service);
    const { baseUrl } = await startAlertsHttpServer(service, "admin-tok");

    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/alerts/events`, { signal: sseCtrl.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) return;

    try {
      await readSseChunk(reader, (s) => s.includes("event: alert_snapshot"));

      // Step 1: trigger low_quota_critical (3% remaining)
      const sameReset = new Date(BASE_NOW + 12 * HOUR_MS).toISOString();
      const firstEval = await service.evaluateNow(
        makeRunway([
          {
            accountId: "claude-deesc",
            label: "Claude DeEsc",
            remainingFraction: 0.03,
            resetsAt: sameReset,
          },
        ]),
      );
      await service.flushNotifications();
      const critId = firstEval.activeAlerts[0]?.id ?? "";
      expect(firstEval.activeAlerts[0]?.kind).toBe("low_quota_critical");
      expect(webhookCount).toBe(1);
      expect(macOsCount).toBe(1);

      const firstChunk = await readSseChunk(reader, (s) => s.includes(critId));
      expect(firstChunk).toContain("event: alert_triggered");

      // Step 2: de-escalate from low_quota_critical -> low_quota_warning (12% remaining, same window)
      const secondEval = await service.evaluateNow(
        makeRunway([
          {
            accountId: "claude-deesc",
            label: "Claude DeEsc",
            remainingFraction: 0.12,
            resetsAt: sameReset,
          },
        ]),
        undefined,
        { nowMs: BASE_NOW + 60_000 },
      );
      await service.flushNotifications();
      const warnId = secondEval.activeAlerts[0]?.id ?? "";
      expect(secondEval.activeAlerts[0]?.kind).toBe("low_quota_warning");
      expect(warnId).not.toBe(critId);

      // SSE must deliver the refresh event(s) with the new warning alert ID
      const deescChunk = await readSseChunk(reader, (s) => s.includes(warnId));
      expect(deescChunk).toContain(warnId);
      expect(deescChunk).toMatch(/event: alert_(?:resolved|triggered)/);

      // Zero extra webhook or macOS notifications on partial de-escalation
      expect(webhookCount).toBe(1);
      expect(macOsCount).toBe(1);

      // Acking the new downgraded warning alert ID succeeds with HTTP 200
      const ackRes = await fetch(`${baseUrl}/api/alerts/${encodeURIComponent(warnId)}/ack`, {
        method: "POST",
        headers: { "x-headrace-admin-token": "admin-tok" },
      });
      expect(ackRes.status).toBe(200);
    } finally {
      sseCtrl.abort();
      await reader.cancel().catch(() => {});
    }
  });
});
