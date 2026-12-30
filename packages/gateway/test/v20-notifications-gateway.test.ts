import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type https from "node:https";
import os from "node:os";
import path from "node:path";
import {
  type AuthHealthSupervisorReport,
  type AutopilotTickResult,
  HeadraceStore,
  type QuotaAlertTransitionEvent,
  saveNotificationsConfig,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { httpError } from "../src/httpError.js";
import {
  type NotificationsService,
  type NotificationsServiceDeps,
  createNotificationsService,
} from "../src/notificationsService.js";

const BASE_NOW = Date.parse("2026-12-30T10:00:00.000Z");
const tempDirs: string[] = [];
const services: NotificationsService[] = [];
const servers: http.Server[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v20-notif-gw-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

async function startTestNotificationsHttp(
  service: NotificationsService,
  opts: {
    adminToken?: string;
    onReadJsonBody?: () => void;
    readJsonBodyImpl?: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
  } = {},
): Promise<{ url: string; server: http.Server }> {
  const adminToken = opts.adminToken;
  const sendJson = (
    res: http.ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => {
    if (res.headersSent || res.writableEnded) return;
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload),
      ...extraHeaders,
    });
    res.end(payload);
  };

  const readJsonBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    opts.onReadJsonBody?.();
    if (opts.readJsonBodyImpl) {
      return opts.readJsonBodyImpl(req);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return {};
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw httpError(400, "Invalid JSON body.");
    }
  };

  const assertAdminAuthorized = (req: http.IncomingMessage): void => {
    if (!adminToken) return;
    const supplied =
      typeof req.headers["x-headrace-admin-token"] === "string"
        ? req.headers["x-headrace-admin-token"].trim()
        : "";
    if (supplied !== adminToken) {
      throw httpError(403, "Admin token required.");
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await service.handleHttpRequest(req, res, url, {
        sendJson,
        readJsonBody,
        assertAdminAuthorized,
      });
      if (!handled) {
        sendJson(res, 404, { error: "Unhandled fallback route." });
      }
    } catch (err) {
      const status =
        typeof (err as { statusCode?: unknown }).statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind test HTTP server.");
  }
  servers.push(server);
  return { url: `http://127.0.0.1:${addr.port}`, server };
}

async function startLocalWebhookReceiver(): Promise<{
  url: string;
  received: Array<{ path: string; body: Record<string, unknown> }>;
}> {
  const received: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8");
    received.push({
      path: req.url ?? "/",
      body: JSON.parse(text) as Record<string, unknown>,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind webhook receiver.");
  }
  servers.push(server);
  return { url: `http://127.0.0.1:${addr.port}/hooks/secretPathSegment99`, received };
}

function makeService(deps: NotificationsServiceDeps): NotificationsService {
  const svc = createNotificationsService(deps);
  services.push(svc);
  return svc;
}

function makeAlertTransition(
  overrides: Partial<QuotaAlertTransitionEvent["alert"]> & { shouldNotify?: boolean } = {},
): QuotaAlertTransitionEvent {
  const { shouldNotify = true, ...alertOverrides } = overrides;
  return {
    type: "alert_triggered",
    timestamp: new Date(BASE_NOW).toISOString(),
    shouldNotify,
    alert: {
      id: "alert-1",
      episodeKey: "claude-max:default:burst_5h",
      kind: "low_quota_warning",
      severity: "warning",
      status: "active",
      accountId: "claude-max",
      accountLabel: "Claude Max",
      provider: "anthropic",
      poolId: "default",
      windowKind: "burst_5h",
      remainingPercent: 14,
      hoursUntilReset: 2.5,
      projectedHoursToExhaustion: 1.2,
      projectedRemainingAtResetPercent: 0,
      paceStatus: "burning_fast",
      title: "Low quota",
      message: "Remaining quota is 14%",
      recommendedAction: "Switch account",
      firstTriggeredAt: new Date(BASE_NOW).toISOString(),
      lastSeenAt: new Date(BASE_NOW).toISOString(),
      occurrenceCount: 1,
      ...alertOverrides,
    },
  };
}

afterEach(async () => {
  while (services.length > 0) {
    const svc = services.pop();
    if (svc) await svc.close();
  }
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2.0.0 Pillar 2 — Gateway Notifications Service", () => {
  it("enforces subpath 404 interception, strict empty query allowlist, 405+Allow, SAFE_HEADERS, pre-parse 403, and generic 500 on symlink fault", async () => {
    const store = makeTempStore();
    const adminToken = ["adm", "test", "token", "98765"].join("-");
    const readBodySpy = vi.fn();
    const svc = makeService({
      store,
      homeDir: "/Users/alexrivera",
      nowMs: () => BASE_NOW,
      legacyEnvActive: false,
    });
    const { url } = await startTestNotificationsHttp(svc, {
      adminToken,
      onReadJsonBody: readBodySpy,
    });

    // 1. Unknown subpath returns static scrubbed 404 + SAFE_HEADERS (never falls through)
    const unknownRes = await fetch(`${url}/api/notifications/unknown-path/alexrivera`);
    expect(unknownRes.status).toBe(404);
    expect(unknownRes.headers.get("cache-control")).toBe("no-store");
    expect(unknownRes.headers.get("x-content-type-options")).toBe("nosniff");
    const unknownBody = (await unknownRes.json()) as { error: string };
    expect(unknownBody.error).toBe("Not found.");
    expect(unknownBody.error).not.toContain("alexrivera");

    // 2. Wrong HTTP methods return 405 + Allow + SAFE_HEADERS
    const badMethod1 = await fetch(`${url}/api/notifications`, { method: "DELETE" });
    expect(badMethod1.status).toBe(405);
    expect(badMethod1.headers.get("allow")).toBe("GET, PUT");
    expect(badMethod1.headers.get("cache-control")).toBe("no-store");

    const badMethod2 = await fetch(`${url}/api/notifications/test`, { method: "GET" });
    expect(badMethod2.status).toBe(405);
    expect(badMethod2.headers.get("allow")).toBe("POST");

    // 3. Strict empty query allowlist rejects bare `?`, empty segments, bad `%`, and masks sensitive/secret/OS-username keys
    const bareQ = await fetch(`${url}/api/notifications?`);
    expect(bareQ.status).toBe(400);
    expect(bareQ.headers.get("cache-control")).toBe("no-store");

    const badPct = await fetch(`${url}/api/notifications?foo=%E0%A4%A`);
    expect(badPct.status).toBe(400);

    const secretKey = ["hrgw", "leak", "secret", "key99"].join("_");
    const maskedKeyRes = await fetch(`${url}/api/notifications?${secretKey}=1`);
    expect(maskedKeyRes.status).toBe(400);
    const maskedKeyBody = (await maskedKeyRes.json()) as { error: string };
    expect(maskedKeyBody.error).toContain("supplied");
    expect(maskedKeyBody.error).not.toContain(secretKey);

    const apiKeyParam = await fetch(`${url}/api/notifications?api_key=1`);
    expect(apiKeyParam.status).toBe(400);
    expect(((await apiKeyParam.json()) as { error: string }).error).not.toContain("api_key");

    const userKeyParam = await fetch(`${url}/api/notifications?alexrivera=1`);
    expect(userKeyParam.status).toBe(400);
    expect(((await userKeyParam.json()) as { error: string }).error).not.toContain("alexrivera");

    // 4. PRE-PARSE 403 on PUT /api/notifications and POST /api/notifications/test BEFORE query/body parsing (with SAFE_HEADERS)
    const unauthPut = await fetch(`${url}/api/notifications?bad=1`, {
      method: "PUT",
      body: "{not-json",
    });
    expect(unauthPut.status).toBe(403);
    expect(unauthPut.headers.get("cache-control")).toBe("no-store");
    expect(unauthPut.headers.get("x-content-type-options")).toBe("nosniff");
    expect(readBodySpy).not.toHaveBeenCalled();

    const unauthTest = await fetch(`${url}/api/notifications/test?bad=1`, {
      method: "POST",
      body: "{not-json",
    });
    expect(unauthTest.status).toBe(403);
    expect(unauthTest.headers.get("cache-control")).toBe("no-store");
    expect(unauthTest.headers.get("x-content-type-options")).toBe("nosniff");
    expect(readBodySpy).not.toHaveBeenCalled();

    // 4b. Thrown admin auth errors containing host paths or secrets are scrubbed cleanly with SAFE_HEADERS on both PUT and POST /test
    const leakyAdminToken = ["hrgw", "admin", "leak", "9876"].join("_");
    for (const check of [
      { method: "PUT", pathname: "/api/notifications" },
      { method: "POST", pathname: "/api/notifications/test" },
    ]) {
      const directResHeaders: Record<string, string> = {};
      let directStatus = 0;
      let directBody: unknown;
      const fakeReq = {
        method: check.method,
        url: check.pathname,
        headers: {},
      } as http.IncomingMessage;
      const fakeRes = {} as http.ServerResponse;
      await svc.handleHttpRequest(fakeReq, fakeRes, new URL(`http://127.0.0.1${check.pathname}`), {
        sendJson: (_res, statusCode, body, extraHeaders) => {
          directStatus = statusCode;
          directBody = body;
          if (extraHeaders) Object.assign(directResHeaders, extraHeaders);
        },
        readJsonBody: async () => {
          throw new Error("should not parse body");
        },
        assertAdminAuthorized: () => {
          throw httpError(
            403,
            `Admin check failed at /Users/alexrivera/secrets for ${leakyAdminToken}`,
          );
        },
      });
      expect(directStatus).toBe(403);
      expect(directResHeaders["cache-control"]).toBe("no-store");
      expect(directResHeaders["x-content-type-options"]).toBe("nosniff");
      expect(JSON.stringify(directBody)).not.toContain("alexrivera");
      expect(JSON.stringify(directBody)).not.toContain(leakyAdminToken);
    }

    // 5. readJsonBody 400 error is scrubbed cleanly
    const badJsonPut = await fetch(`${url}/api/notifications`, {
      method: "PUT",
      headers: { "x-headrace-admin-token": adminToken },
      body: "{not-json",
    });
    expect(badJsonPut.status).toBe(400);
    expect(badJsonPut.headers.get("cache-control")).toBe("no-store");

    // 6. Symlink planted at notifications.json -> generic 500 with ZERO leaked path
    const symStore = makeTempStore();
    const decoy = path.join(symStore.homeDir, "decoy.json");
    fs.writeFileSync(decoy, "{}\n", { mode: 0o600 });
    fs.symlinkSync(decoy, symStore.notificationsPath);
    const symSvc = makeService({ store: symStore, nowMs: () => BASE_NOW });
    const symHttp = await startTestNotificationsHttp(symSvc);

    const symGet = await fetch(`${symHttp.url}/api/notifications`);
    expect(symGet.status).toBe(500);
    expect(symGet.headers.get("cache-control")).toBe("no-store");
    expect(symGet.headers.get("x-content-type-options")).toBe("nosniff");
    const symBody = (await symGet.json()) as { error: string };
    expect(symBody.error).toBe("Internal server error.");
    expect(symBody.error).not.toContain(symStore.homeDir);
  });

  it("supports GET/PUT config masking, preserves webhookUrl on masked merge, and delivers loopback + dryRun tests", async () => {
    const store = makeTempStore();
    const adminToken = ["adm", "gw", "tok", "54321"].join("-");
    const receiver = await startLocalWebhookReceiver();
    const svc = makeService({ store, nowMs: () => BASE_NOW });
    const { url } = await startTestNotificationsHttp(svc, { adminToken });

    // PUT rule with local loopback receiver
    const putRes = await fetch(`${url}/api/notifications`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": adminToken,
      },
      body: JSON.stringify({
        mode: "replace",
        enabled: true,
        rateLimitPerMinute: 10,
        defaultCooldownMinutes: 30,
        allowedWebhookHosts: [],
        rules: [
          {
            id: "local-hook",
            enabled: true,
            channel: "webhook",
            events: ["quota_exhausted", "test"],
            minSeverity: "info",
            webhookUrl: receiver.url,
            webhookFormat: "headrace_v1",
          },
        ],
      }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      config: { rules: Array<{ maskedWebhookUrl?: string; webhookUrl?: string }> };
    };
    // Raw webhook path must NEVER appear in PUT or GET responses
    expect(JSON.stringify(putJson)).not.toContain("secretPathSegment99");
    expect(putJson.config.rules[0]?.webhookUrl).toBeUndefined();
    expect(putJson.config.rules[0]?.maskedWebhookUrl).toMatch(/\/\[REDACTED_PATH\]$/);

    // Merge update submitting masked placeholder preserves underlying webhookUrl
    const mergeRes = await fetch(`${url}/api/notifications`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": adminToken,
      },
      body: JSON.stringify({
        mode: "merge",
        rules: [
          {
            id: "local-hook",
            enabled: true,
            channel: "webhook",
            events: ["quota_exhausted", "test"],
            minSeverity: "info",
            maskedWebhookUrl: putJson.config.rules[0]?.maskedWebhookUrl,
            webhookFormat: "slack_text",
          },
        ],
      }),
    });
    expect(mergeRes.status).toBe(200);

    // Dry-run test does NOT invoke receiver and does NOT persist delivery receipt
    const dryRes = await fetch(`${url}/api/notifications/test`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": adminToken,
      },
      body: JSON.stringify({ ruleId: "local-hook", dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson = (await dryRes.json()) as { dryRun: boolean; receipt: { outcome: string } };
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.receipt.outcome).toBe("dry_run");
    expect(receiver.received.length).toBe(0);

    const afterDryGet = (await (await fetch(`${url}/api/notifications`)).json()) as {
      recentDeliveries: unknown[];
    };
    expect(afterDryGet.recentDeliveries.length).toBe(0);

    // Live test delivers closed-template slack_text payload to preserved secret path
    const liveRes = await fetch(`${url}/api/notifications/test`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": adminToken,
      },
      body: JSON.stringify({ ruleId: "local-hook", dryRun: false }),
    });
    expect(liveRes.status).toBe(200);
    const liveJson = (await liveRes.json()) as {
      deliveredCount: number;
      receipt: { outcome: string; maskedWebhookUrl?: string; httpStatus?: number };
    };
    expect(liveJson.deliveredCount).toBe(1);
    expect(liveJson.receipt.outcome).toBe("sent");
    expect(liveJson.receipt.httpStatus).toBe(200);
    expect(JSON.stringify(liveJson)).not.toContain("secretPathSegment99");
    expect(receiver.received.length).toBe(1);
    expect(receiver.received[0]?.path).toBe("/hooks/secretPathSegment99");
    expect(String(receiver.received[0]?.body.text)).toContain("Test Notification");

    // GET reflects recorded delivery and summary.sent24h
    const getJson = (await (await fetch(`${url}/api/notifications`)).json()) as {
      recentDeliveries: Array<{ outcome: string; maskedWebhookUrl?: string }>;
      summary: { sent24h: number; enabled: boolean; ruleCount: number };
    };
    expect(getJson.recentDeliveries.length).toBe(1);
    expect(getJson.summary.sent24h).toBe(1);
    expect(JSON.stringify(getJson)).not.toContain("secretPathSegment99");
  });

  it("blocks DNS-rebinding SSRF IPs on non-loopback HTTPS webhooks and allows verified public IPs with redirect:error", async () => {
    const store = makeTempStore();
    const webhookUrl = [
      "https://hooks.example.test/services",
      "T1",
      "B2",
      "ultraSecretWebhookToken",
    ].join("/");

    await saveNotificationsConfig(
      store,
      {
        enabled: true,
        allowedWebhookHosts: ["hooks.example.test"],
        rules: [
          {
            id: "remote-hook",
            enabled: true,
            channel: "webhook",
            events: ["test"],
            minSeverity: "info",
            webhookUrl,
          },
        ],
      },
      { mode: "replace", nowMs: BASE_NOW },
    );

    // Test every blocked resolved IP class (RFC1918, IMDS, loopback, IPv4-mapped, ULA, Teredo, mixed public+private)
    for (const addresses of [
      [{ address: "10.0.0.5", family: 4 }],
      [{ address: "169.254.169.254", family: 4 }],
      [{ address: "127.0.0.1", family: 4 }],
      [{ address: "::ffff:169.254.169.254", family: 6 }],
      [{ address: "fd00:ec2::254", family: 6 }],
      [{ address: "2001:0::1", family: 6 }],
      [
        { address: "93.184.216.34", family: 4 },
        { address: "192.168.1.5", family: 4 },
      ],
    ]) {
      const fetchSpy = vi.fn();
      const lookupSpy = vi.fn().mockResolvedValue(addresses);
      const svc = makeService({
        store,
        nowMs: () => BASE_NOW,
        fetchImpl: fetchSpy as unknown as typeof fetch,
        lookupImpl: lookupSpy,
      });
      const { url } = await startTestNotificationsHttp(svc);

      const res = await fetch(`${url}/api/notifications/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ruleId: "remote-hook" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        failedCount: number;
        receipt: { outcome: string; reason?: string; maskedWebhookUrl?: string };
      };
      expect(lookupSpy).toHaveBeenCalledWith("hooks.example.test", { all: true, verbatim: true });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(body.failedCount).toBe(1);
      expect(body.receipt.outcome).toBe("failed");
      expect(body.receipt.reason).toMatch(/blocked/i);
      expect(JSON.stringify(body)).not.toContain("ultraSecretWebhookToken");
    }

    // Verified public IP succeeds and passes redirect: "error"; fetch errors scrub raw webhook URL
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const okFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 204,
      body: { cancel: cancelSpy },
    });
    const okSvc = makeService({
      store,
      nowMs: () => BASE_NOW,
      fetchImpl: okFetch as unknown as typeof fetch,
      lookupImpl: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]),
    });
    const okHttp = await startTestNotificationsHttp(okSvc);
    const okRes = await fetch(`${okHttp.url}/api/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ruleId: "remote-hook" }),
    });
    expect(okRes.status).toBe(200);
    expect(okFetch).toHaveBeenCalledTimes(1);
    const fetchOpts = okFetch.mock.calls[0]?.[1] as RequestInit;
    expect(fetchOpts.redirect).toBe("error");
    expect(cancelSpy).toHaveBeenCalled();

    // Error thrown by fetch containing the full webhook URL is redacted cleanly
    const errFetch = vi.fn().mockRejectedValue(new Error(`ECONNREFUSED ${webhookUrl}`));
    const errSvc = makeService({
      store,
      nowMs: () => BASE_NOW,
      fetchImpl: errFetch as unknown as typeof fetch,
      lookupImpl: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]),
    });
    const errHttp = await startTestNotificationsHttp(errSvc);
    const errRes = await fetch(`${errHttp.url}/api/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ruleId: "remote-hook" }),
    });
    const errJson = (await errRes.json()) as { receipt: { outcome: string; reason?: string } };
    expect(errJson.receipt.outcome).toBe("failed");
    expect(JSON.stringify(errJson)).not.toContain("ultraSecretWebhookToken");
  });

  it("invokes macOS osascript safely via on run argv with shell:false and timeout:3000", async () => {
    const store = makeTempStore();
    const execCalls: Array<{
      file: string;
      args: readonly string[];
      opts: Record<string, unknown>;
    }> = [];
    const svc = makeService({
      store,
      nowMs: () => BASE_NOW,
      platform: "darwin",
      execFileImpl: (file, args, opts, cb) => {
        execCalls.push({ file, args, opts });
        cb(null, "", "");
      },
    });
    const { url } = await startTestNotificationsHttp(svc);

    const res = await fetch(`${url}/api/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "macos" }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { deliveredCount: number; receipt: { outcome: string } };
    expect(json.deliveredCount).toBe(1);
    expect(json.receipt.outcome).toBe("sent");

    expect(execCalls.length).toBe(1);
    expect(execCalls[0]?.file).toBe("/usr/bin/osascript");
    expect(execCalls[0]?.opts.shell).toBe(false);
    expect(execCalls[0]?.opts.timeout).toBe(3000);
    const dashIdx = execCalls[0]?.args.indexOf("--") ?? -1;
    expect(dashIdx).toBeGreaterThan(0);
    expect(execCalls[0]?.args.slice(0, dashIdx)).toContain("on run argv");
    expect(execCalls[0]?.args.length).toBe(dashIdx + 4);
  });

  it("enforces cooldown, global rate limit, UTC quiet hours, and transition dedup on auth & autopilot ticks", async () => {
    const store = makeTempStore();
    let clockMs = Date.parse("2026-12-30T23:15:00.000Z"); // Inside 22..06 UTC quiet hours
    const delivered: Array<{ url: string; body: Record<string, unknown> }> = [];

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      delivered.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return {
        ok: true,
        status: 200,
        body: { cancel: async () => {} },
      } as unknown as Response;
    });

    await saveNotificationsConfig(
      store,
      {
        enabled: true,
        rateLimitPerMinute: 2,
        defaultCooldownMinutes: 30,
        quietHoursUtc: {
          enabled: true,
          startHour: 22,
          endHour: 6,
          bypassCritical: true,
        },
        allowedWebhookHosts: [],
        rules: [
          {
            id: "all-events",
            enabled: true,
            channel: "webhook",
            events: [
              "low_quota_warning",
              "quota_exhausted",
              "auth_expired",
              "auth_expiring_soon",
              "autopilot_window_open",
            ],
            minSeverity: "info",
            cooldownMinutes: 30,
            webhookUrl: "http://127.0.0.1:9999/hook",
          },
        ],
      },
      { mode: "replace", nowMs: clockMs },
    );

    const svc = makeService({
      store,
      nowMs: () => clockMs,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    // 1. Quiet hours suppresses warning at 23:15 UTC, lets critical bypass
    await svc.onAlertTransitions(
      [
        makeAlertTransition({ kind: "low_quota_warning", severity: "warning" }),
        makeAlertTransition({
          kind: "quota_exhausted",
          severity: "critical",
          episodeKey: "claude-max:default:burst_5h",
        }),
      ],
      clockMs,
    );
    expect(delivered.length).toBe(1);
    expect(delivered[0]?.body.eventType).toBe("quota_exhausted");

    // 2. Move outside quiet hours (10:00 UTC) and test cooldown + global rate limit (2/min)
    clockMs = Date.parse("2026-12-31T10:00:00.000Z");
    await svc.onAlertTransitions(
      [
        makeAlertTransition({
          kind: "low_quota_warning",
          severity: "warning",
          episodeKey: "ep-1",
        }),
      ],
      clockMs,
    );
    // Repeated same episode inside 30m cooldown -> suppressed!
    await svc.onAlertTransitions(
      [
        makeAlertTransition({
          kind: "low_quota_warning",
          severity: "warning",
          episodeKey: "ep-1",
        }),
      ],
      clockMs + 5 * 60_000,
    );
    expect(delivered.length).toBe(2);

    // Rate limit (2/min): ep-2 fires (2nd in this minute), ep-3 suppressed!
    await svc.onAlertTransitions(
      [
        makeAlertTransition({
          kind: "low_quota_warning",
          severity: "warning",
          episodeKey: "ep-2",
        }),
        makeAlertTransition({
          kind: "low_quota_warning",
          severity: "warning",
          episodeKey: "ep-3",
        }),
      ],
      clockMs + 10_000,
    );
    expect(delivered.length).toBe(3); // ep-1 at 10:00:00 + ep-2 at 10:00:10; ep-3 rate-limited!

    // Advance past 1-minute window + 30-minute cooldown -> auth snapshot transition dedup
    clockMs += 35 * 60_000;
    const authReportExpired: AuthHealthSupervisorReport = {
      schemaVersion: 1,
      capturedAt: new Date(clockMs).toISOString(),
      summary: {
        total: 1,
        healthy: 0,
        expiring_soon: 0,
        auth_expired: 1,
        degraded: 0,
        no_models: 0,
        offline: 0,
        actionRequiredCount: 1,
      },
      entries: [
        {
          accountId: "codex-pro",
          label: "Codex Pro",
          provider: "openai",
          billingKind: "subscription",
          status: "auth_expired",
          urgencyRank: 0,
          effectiveHealth: "auth_expired",
          authenticated: false,
          modelCount: 1,
          reliabilityScore: 0.2,
          consecutiveFailures: 2,
          cooldownRemainingMs: 0,
          needsProactiveRefresh: true,
          tokenTtlFractionRemaining: 0,
          summary: "Expired",
          recoveryActions: [],
        },
      ],
      advisories: [],
    };
    await svc.onAuthHealthSnapshot(authReportExpired, clockMs);
    expect(delivered.length).toBe(4);
    expect(delivered[3]?.body.eventType).toBe("auth_expired");

    // Repeated 30s/5m auth health ticks with SAME auth_expired status MUST NOT alert-storm!
    clockMs += 40 * 60_000;
    await svc.onAuthHealthSnapshot(authReportExpired, clockMs);
    await svc.onAuthHealthSnapshot(authReportExpired, clockMs + 60_000);
    expect(delivered.length).toBe(4);

    // Recover to healthy, then expire again -> fires once on genuine transition!
    clockMs += 120_000;
    const firstEntry = authReportExpired.entries[0];
    expect(firstEntry).toBeDefined();
    await svc.onAuthHealthSnapshot(
      {
        ...authReportExpired,
        entries: firstEntry ? [{ ...firstEntry, status: "healthy" }] : [],
      },
      clockMs,
    );
    await svc.onAuthHealthSnapshot(authReportExpired, clockMs + 60_000);
    expect(delivered.length).toBe(5);

    // Autopilot tick transition dedup (overlapping resetTransition + heavy_swarm_open recommendation)
    clockMs += 40 * 60_000;
    const autopilotTick: AutopilotTickResult = {
      capturedAt: new Date(clockMs).toISOString(),
      dryRun: false,
      config: {
        schemaVersion: 1,
        autoCalibrateEnabled: false,
        resetAlertsEnabled: true,
        minNewLedgerSamples: 10,
        calibrateCooldownHours: 24,
        maxAutoDriftPct: 15,
      },
      state: {
        schemaVersion: 1,
        lastTickAt: new Date(clockMs).toISOString(),
        lastCalibratedAt: null,
        lastCalibratedLedgerCount: 0,
        lastCalibrationAppliedCount: 0,
        lastCalibrationOutcome: "never",
        recentResetTransitions: [],
        lastWindowSnapshot: [],
      },
      resetTransitions: [
        {
          key: "claude-max:default:burst_5h",
          accountId: "claude-max",
          label: "Claude Max",
          provider: "anthropic",
          poolId: "default",
          kind: "burst_5h",
          previousRemainingPct: 10,
          currentRemainingPct: 100,
          deltaPct: 90,
          previousResetsAt: new Date(clockMs - 3_600_000).toISOString(),
          currentResetsAt: new Date(clockMs + 5 * 3_600_000).toISOString(),
          detectedAt: new Date(clockMs).toISOString(),
          reason: "reset_window_advanced",
          recommendation: "Heavy swarm window open",
        },
      ],
      recommendations: [
        {
          accountId: "claude-max",
          label: "Claude Max",
          provider: "anthropic",
          poolId: "default",
          windowKind: "burst_5h",
          action: "heavy_swarm_open",
          waitMinutes: null,
          remainingPct: 100,
          message: "Window open",
        },
      ],
      calibrationOutcome: "skipped_disabled",
      newLedgerSamples: 0,
      appliedCount: 0,
    };
    await svc.onAutopilotTick(autopilotTick, clockMs);
    expect(delivered.length).toBe(6);
    expect(delivered[5]?.body.eventType).toBe("autopilot_window_open");

    // Repeated autopilot tick with same transition & heavy_swarm_open MUST NOT double-fire
    clockMs += 40 * 60_000;
    await svc.onAutopilotTick(autopilotTick, clockMs);
    expect(delivered.length).toBe(6);
  });

  it("handles PUT reset mode, readJsonBody >=500 scrubbing, and aborts in-flight webhook fetches on close()", async () => {
    const store = makeTempStore();
    let aborted = false;
    let fetchStartedResolve: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });

    const slowFetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      fetchStartedResolve?.();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    });

    await saveNotificationsConfig(
      store,
      {
        enabled: true,
        rules: [
          {
            id: "slow-hook",
            enabled: true,
            channel: "webhook",
            events: ["test"],
            minSeverity: "info",
            webhookUrl: "http://127.0.0.1:9998/hook",
          },
        ],
      },
      { mode: "replace", nowMs: BASE_NOW },
    );

    const svc = makeService({
      store,
      nowMs: () => BASE_NOW,
      fetchImpl: slowFetch as unknown as typeof fetch,
    });
    const { url } = await startTestNotificationsHttp(svc);

    // Reject mode: "reset" combined with extra fields
    const badReset = await fetch(`${url}/api/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "reset", enabled: true }),
    });
    expect(badReset.status).toBe(400);

    // Launch slow test fetch and abort via close()
    const inFlightReq = fetch(`${url}/api/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ruleId: "slow-hook" }),
    }).catch(() => null);
    await fetchStarted;
    await svc.close();
    await inFlightReq;
    expect(aborted).toBe(true);

    // Valid mode: "reset" restores defaults cleanly & >=500 readJsonBody returns generic message
    const svc2 = makeService({ store, nowMs: () => BASE_NOW });
    const http2 = await startTestNotificationsHttp(svc2);
    const resetRes = await fetch(`${http2.url}/api/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "reset" }),
    });
    expect(resetRes.status).toBe(200);
    const resetJson = (await resetRes.json()) as {
      config: { enabled: boolean; rules: unknown[]; allowedWebhookHosts: unknown[] };
    };
    expect(resetJson.config.enabled).toBe(false);
    expect(resetJson.config.rules).toEqual([]);
    expect(resetJson.config.allowedWebhookHosts).toEqual([]);

    const svc500 = makeService({ store, nowMs: () => BASE_NOW });
    const http500 = await startTestNotificationsHttp(svc500, {
      readJsonBodyImpl: async () => {
        throw httpError(500, "secret /Users/alexrivera internal failure");
      },
    });
    const r500 = await fetch(`${http500.url}/api/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(r500.status).toBe(500);
    const j500 = (await r500.json()) as { error: string };
    expect(j500.error).toBe("Internal server error.");
  });

  it("enforces pre-flight DNS even with custom fetchImpl, pins sockets via node:https when fetchImpl is unset, and rejects 3xx redirects", async () => {
    const store = makeTempStore();
    const secretTok = ["Pinned", "Sec", "Tok42"].join("-");
    const secretPart = ["T999", "B888", secretTok].join("/");

    // 1. Custom fetchImpl WITHOUT lookupImpl MUST still run pre-flight DNS lookup (never silently skipped!)
    await saveNotificationsConfig(
      store,
      {
        enabled: true,
        allowedWebhookHosts: ["hooks.nonexistent.invalid", "hooks.example.test"],
        rules: [
          {
            id: "no-lookup-hook",
            enabled: true,
            channel: "webhook",
            events: ["test"],
            minSeverity: "info",
            webhookUrl: `https://hooks.nonexistent.invalid/services/${secretPart}`,
          },
          {
            id: "pinned-hook",
            enabled: true,
            channel: "webhook",
            events: ["test"],
            minSeverity: "info",
            webhookUrl: `https://hooks.example.test/services/${secretPart}`,
          },
        ],
      },
      { mode: "replace", nowMs: BASE_NOW },
    );

    const customFetchSpy = vi.fn();
    const dnsRequiredSvc = makeService({
      store,
      nowMs: () => BASE_NOW,
      fetchImpl: customFetchSpy as unknown as typeof fetch,
    });
    const dnsRequiredHttp = await startTestNotificationsHttp(dnsRequiredSvc);
    const dnsFailRes = await fetch(`${dnsRequiredHttp.url}/api/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ruleId: "no-lookup-hook" }),
    });
    expect(dnsFailRes.status).toBe(200);
    const dnsFailJson = (await dnsFailRes.json()) as {
      failedCount: number;
      receipt: { outcome: string; reason?: string };
    };
    expect(customFetchSpy).not.toHaveBeenCalled();
    expect(dnsFailJson.failedCount).toBe(1);
    expect(dnsFailJson.receipt.outcome).toBe("failed");
    expect(JSON.stringify(dnsFailJson)).not.toContain(secretTok);

    // 2. Default non-loopback HTTPS (no fetchImpl) uses socket-level IP pinning via node:https
    const capturedOpts: https.RequestOptions[] = [];
    const resumedResponses: number[] = [];
    const destroyedResponses: number[] = [];

    const makeMockHttpsRequest = (statusCode: number) =>
      vi.fn((opts: https.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
        capturedOpts.push(opts);
        const req = new EventEmitter() as unknown as http.ClientRequest;
        req.end = (() => {
          queueMicrotask(() => {
            const res = new EventEmitter() as unknown as http.IncomingMessage;
            res.statusCode = statusCode;
            res.resume = (() => {
              resumedResponses.push(statusCode);
              return res;
            }) as typeof res.resume;
            res.destroy = (() => {
              destroyedResponses.push(statusCode);
              return res;
            }) as typeof res.destroy;
            cb?.(res);
          });
          return req;
        }) as typeof req.end;
        req.destroy = (() => req) as typeof req.destroy;
        return req;
      });

    // IPv4 pinning + 204 success + response body discarded via res.resume()
    const pinnedOkHttps = makeMockHttpsRequest(204);
    const pinnedOkSvc = makeService({
      store,
      nowMs: () => BASE_NOW,
      lookupImpl: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]),
      httpsRequestImpl: pinnedOkHttps,
    });
    const pinnedOkHttp = await startTestNotificationsHttp(pinnedOkSvc);
    const pinnedOkRes = await fetch(`${pinnedOkHttp.url}/api/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ruleId: "pinned-hook" }),
    });
    expect(pinnedOkRes.status).toBe(200);
    const pinnedOkJson = (await pinnedOkRes.json()) as {
      deliveredCount: number;
      receipt: { outcome: string; httpStatus?: number; maskedWebhookUrl?: string };
    };
    expect(pinnedOkJson.deliveredCount).toBe(1);
    expect(pinnedOkJson.receipt.outcome).toBe("sent");
    expect(pinnedOkJson.receipt.httpStatus).toBe(204);
    expect(pinnedOkJson.receipt.maskedWebhookUrl).toBe(
      "https://hooks.example.test/[REDACTED_PATH]",
    );
    expect(JSON.stringify(pinnedOkJson)).not.toContain(secretTok);
    expect(resumedResponses).toContain(204);

    const firstOpts = capturedOpts[0];
    expect(firstOpts?.hostname).toBe("hooks.example.test");
    expect(firstOpts?.servername).toBe("hooks.example.test");
    expect(firstOpts?.agent).toBe(false);
    expect(firstOpts?.method).toBe("POST");
    expect(typeof firstOpts?.lookup).toBe("function");

    // Verify custom lookup handles BOTH { all: true } and single-address callback forms
    let allResult: unknown;
    firstOpts?.lookup?.("hooks.example.test", { all: true }, (_err, addr) => {
      allResult = addr;
    });
    expect(allResult).toEqual([{ address: "93.184.216.34", family: 4 }]);

    let singleAddr: unknown;
    let singleFamily: unknown;
    firstOpts?.lookup?.("hooks.example.test", {}, (_err, addr, family) => {
      singleAddr = addr;
      singleFamily = family;
    });
    expect(singleAddr).toBe("93.184.216.34");
    expect(singleFamily).toBe(4);

    // 3. 3xx redirect response MUST be rejected (never followed!) with body discarded
    const redirectHttps = makeMockHttpsRequest(302);
    const redirectSvc = makeService({
      store,
      nowMs: () => BASE_NOW,
      lookupImpl: vi
        .fn()
        .mockResolvedValue([{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }]),
      httpsRequestImpl: redirectHttps,
    });
    const redirectHttp = await startTestNotificationsHttp(redirectSvc);
    const redirectRes = await fetch(`${redirectHttp.url}/api/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ruleId: "pinned-hook" }),
    });
    expect(redirectRes.status).toBe(200);
    const redirectJson = (await redirectRes.json()) as {
      failedCount: number;
      receipt: { outcome: string; httpStatus?: number; reason?: string };
    };
    expect(redirectJson.failedCount).toBe(1);
    expect(redirectJson.receipt.outcome).toBe("failed");
    expect(redirectJson.receipt.httpStatus).toBe(302);
    expect(redirectJson.receipt.reason).toMatch(/redirect/i);
    expect(resumedResponses).toContain(302);
    expect(destroyedResponses).toContain(302);
    expect(JSON.stringify(redirectJson)).not.toContain(secretTok);

    // Verify IPv6 pinned lookup on the redirect call
    const ipv6Opts = capturedOpts[1];
    let v6AllResult: unknown;
    ipv6Opts?.lookup?.("hooks.example.test", { all: true }, (_err, addr) => {
      v6AllResult = addr;
    });
    expect(v6AllResult).toEqual([{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }]);

    // 4. close() aborts in-flight pinned HTTPS request cleanly via AbortSignal
    let destroyedOnAbort = false;
    let reqStartedResolve: (() => void) | undefined;
    const reqStarted = new Promise<void>((resolve) => {
      reqStartedResolve = resolve;
    });
    const slowPinnedSvc = makeService({
      store,
      nowMs: () => BASE_NOW,
      lookupImpl: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]),
      httpsRequestImpl: vi.fn(() => {
        const req = new EventEmitter() as unknown as http.ClientRequest;
        req.end = (() => {
          reqStartedResolve?.();
          return req;
        }) as typeof req.end;
        req.destroy = (() => {
          destroyedOnAbort = true;
          return req;
        }) as typeof req.destroy;
        return req;
      }),
    });
    const slowPinnedHttp = await startTestNotificationsHttp(slowPinnedSvc);
    const pendingReq = fetch(`${slowPinnedHttp.url}/api/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ruleId: "pinned-hook" }),
    }).catch(() => null);
    await reqStarted;
    await slowPinnedSvc.close();
    await pendingReq;
    expect(destroyedOnAbort).toBe(true);
  });
});
