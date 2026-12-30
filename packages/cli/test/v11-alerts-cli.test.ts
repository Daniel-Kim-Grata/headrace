import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@headrace/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@headrace/core")>();
  const alerts = await import("../../core/src/alerts.js");
  return { ...core, ...alerts };
});

import {
  type AccountRecord,
  GUARDRAIL_DAILY_EPISODE_KEY,
  GUARDRAIL_MONTHLY_EPISODE_KEY,
  HeadraceStore,
  saveGuardrailsConfig,
} from "@headrace/core";
import {
  type AlertService,
  createAlertService,
  handleAlertsHttpRequest,
} from "../../gateway/src/alertService.js";
import { httpError } from "../../gateway/src/httpError.js";
import { runAlertsCommand } from "../src/alertsCommand.js";

const BASE_NOW = Date.parse("2026-12-29T20:00:00.000Z");
const HOUR_MS = 3_600_000;
const tempDirs: string[] = [];
const openServices: AlertService[] = [];
const openServers: http.Server[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v11-alerts-cli-"));
  tempDirs.push(dir);
  return dir;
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

function makeSamplePool(nowMs = BASE_NOW, remainingA = 0.14, remainingB = 0.03): AccountRecord[] {
  return [
    {
      id: "claude-primary",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "Max 20x",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-sonnet-4-6", "claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: remainingA,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: new Date(nowMs + 36 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "codex-pro",
      label: "Codex Pro",
      provider: "openai",
      planName: "Pro",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: remainingB,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(nowMs + 2 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
  ];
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

describe("v1.1.0 Pillar 2 — CLI `headrace alerts` Command", () => {
  it("evaluates local pool, renders formatted table & JSON, filters severity, and persists --ack / --ack-all / --resolved", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makeSamplePool(BASE_NOW, 0.14, 0.03));

    // 1. Evaluate + formatted table output
    const evalIo = makeIo();
    const evalCode = await runAlertsCommand({ evaluate: true }, [], store, evalIo.io, {
      nowMs: () => BASE_NOW,
    });
    expect(evalCode).toBe(0);
    const tableOutput = evalIo.out.join("\n");
    expect(tableOutput).toContain("Quota Alerts");
    expect(tableOutput).toContain("Claude Max #1");
    expect(tableOutput).toContain("Codex Pro");
    expect(tableOutput).toContain("CRITICAL");
    expect(tableOutput).toContain("WARNING");

    // 2. Filter by severity=critical + JSON
    const critIo = makeIo();
    const critCode = await runAlertsCommand(
      { severity: "critical", json: true },
      [],
      store,
      critIo.io,
      { nowMs: () => BASE_NOW },
    );
    expect(critCode).toBe(0);
    const critPayload = JSON.parse(critIo.out.join("\n")) as {
      alerts: Array<{ id: string; accountId: string; kind: string }>;
    };
    expect(critPayload.alerts).toHaveLength(1);
    expect(critPayload.alerts[0]?.accountId).toBe("codex-pro");
    expect(critPayload.alerts[0]?.kind).toBe("low_quota_critical");
    const critId = critPayload.alerts[0]?.id ?? "";

    // 3. Filter by severity=warn alias
    const warnIo = makeIo();
    expect(
      await runAlertsCommand({ severity: "warn", json: true }, [], store, warnIo.io, {
        nowMs: () => BASE_NOW,
      }),
    ).toBe(0);
    const warnPayload = JSON.parse(warnIo.out.join("\n")) as {
      alerts: Array<{ accountId: string; severity: string }>;
    };
    expect(warnPayload.alerts).toHaveLength(1);
    expect(warnPayload.alerts[0]?.severity).toBe("warning");

    // 4. Ack single alert
    const ackIo = makeIo();
    expect(
      await runAlertsCommand({ ack: critId }, [], store, ackIo.io, {
        nowMs: () => BASE_NOW + 60_000,
      }),
    ).toBe(0);
    expect(ackIo.out.join("\n")).toContain(`Acknowledged alert ${critId}`);

    // 5. Ack-all remaining
    const ackAllIo = makeIo();
    expect(
      await runAlertsCommand({ "ack-all": true, json: true }, [], store, ackAllIo.io, {
        nowMs: () => BASE_NOW + 120_000,
      }),
    ).toBe(0);
    const ackAllPayload = JSON.parse(ackAllIo.out.join("\n")) as { acknowledgedCount: number };
    expect(ackAllPayload.acknowledgedCount).toBe(1);

    // 6. Recover pool & re-evaluate -> check --resolved history
    store.savePool(makeSamplePool(BASE_NOW + 3 * HOUR_MS, 0.9, 0.95));
    const recIo = makeIo();
    expect(
      await runAlertsCommand({ evaluate: true, resolved: true, json: true }, [], store, recIo.io, {
        nowMs: () => BASE_NOW + 3 * HOUR_MS,
      }),
    ).toBe(0);
    const recPayload = JSON.parse(recIo.out.join("\n")) as {
      alerts: Array<{ status: string }>;
      summary: { resolvedHistory: number };
    };
    expect(recPayload.summary.resolvedHistory).toBeGreaterThanOrEqual(2);
    expect(recPayload.alerts.every((a) => a.status === "resolved")).toBe(true);
  });

  it("validates custom thresholds and rejects conflicting or malformed CLI flags cleanly", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makeSamplePool(BASE_NOW, 0.28, 0.5));

    // Custom --warn 30 --critical 10 --surplus-hours 12 triggers warning at 28%
    const customIo = makeIo();
    expect(
      await runAlertsCommand(
        { evaluate: true, warn: "30", critical: "10", "surplus-hours": "12", json: true },
        [],
        store,
        customIo.io,
        { nowMs: () => BASE_NOW },
      ),
    ).toBe(0);
    const customJson = JSON.parse(customIo.out.join("\n")) as {
      alerts: Array<{ kind: string }>;
      thresholds: {
        warnRemainingPercent: number;
        criticalRemainingPercent: number;
        surplusHoursThreshold: number;
      };
    };
    expect(customJson.thresholds.warnRemainingPercent).toBe(30);
    expect(customJson.thresholds.criticalRemainingPercent).toBe(10);
    expect(customJson.thresholds.surplusHoursThreshold).toBe(12);
    expect(customJson.alerts).toHaveLength(1);
    expect(customJson.alerts[0]?.kind).toBe("low_quota_warning");

    // Invalid flag combos return exit code 1 with clear stderr messages
    for (const badFlags of [
      { ack: "alrt_1", "ack-all": true },
      { all: true, resolved: true },
      { ack: "../evil" },
      { severity: "bogus" },
      { warn: "10", critical: "15" },
      { "surplus-hours": "999" },
      { gateway: "http://remote.example.com:7842" },
    ]) {
      const ioWrap = makeIo();
      const code = await runAlertsCommand(badFlags, [], store, ioWrap.io);
      expect(code).toBe(1);
      expect(ioWrap.err.length).toBeGreaterThan(0);
    }
  });

  it("communicates with a live --gateway with least-privilege auth/admin token separation and token scrubbing", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makeSamplePool(BASE_NOW, 0.15, 0.04));

    const authToken = "gw_bearer_tok_1234567890";
    const adminToken = "gw_admin_tok_0987654321";
    const authFile = path.join(home, "auth.token");
    const adminFile = path.join(home, "admin.token");
    fs.writeFileSync(authFile, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(adminFile, `${adminToken}\n`, { mode: 0o600 });

    const service = createAlertService({
      store,
      nowMs: () => BASE_NOW,
      env: {},
    });
    openServices.push(service);

    const seenRequests: Array<{
      method: string;
      path: string;
      hasAuth: boolean;
      hasAdmin: boolean;
    }> = [];
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      seenRequests.push({
        method: req.method ?? "GET",
        path: url.pathname,
        hasAuth: req.headers.authorization === `Bearer ${authToken}`,
        hasAdmin: req.headers["x-headrace-admin-token"] === adminToken,
      });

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

      try {
        if (req.headers.authorization !== `Bearer ${authToken}`) {
          throw httpError(401, `Unauthorized bearer ${String(req.headers.authorization ?? "")}`);
        }
        const handled = await handleAlertsHttpRequest(service, req, res, url, {
          sendJson,
          readJsonBody,
          assertAdminAuthorized: (r) => {
            if (r.headers["x-headrace-admin-token"] !== adminToken) {
              throw httpError(
                403,
                `Forbidden bearer=${authToken} admin=${String(r.headers["x-headrace-admin-token"] ?? "")}`,
              );
            }
          },
        });
        if (!handled) sendJson(res, 404, { error: "Not found" });
      } catch (err) {
        const code =
          err &&
          typeof err === "object" &&
          "statusCode" in err &&
          typeof err.statusCode === "number"
            ? err.statusCode
            : 500;
        sendJson(res, code, { error: err instanceof Error ? err.message : String(err) });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    openServers.push(server);
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    // 1. Evaluate + list over --gateway
    const evalIo = makeIo();
    const code1 = await runAlertsCommand(
      {
        gateway: baseUrl,
        "auth-token-file": authFile,
        "admin-token-file": adminFile,
        evaluate: true,
        json: true,
      },
      [],
      store,
      evalIo.io,
    );
    expect(code1).toBe(0);
    const payload = JSON.parse(evalIo.out.join("\n")) as { alerts: Array<{ id: string }> };
    expect(payload.alerts).toHaveLength(2);

    // Least privilege: POST /evaluate had admin token, GET /api/alerts did NOT send admin token!
    const postEvalReq = seenRequests.find(
      (r) => r.method === "POST" && r.path === "/api/alerts/evaluate",
    );
    const getListReq = seenRequests.find((r) => r.method === "GET" && r.path === "/api/alerts");
    expect(postEvalReq?.hasAuth).toBe(true);
    expect(postEvalReq?.hasAdmin).toBe(true);
    expect(getListReq?.hasAuth).toBe(true);
    expect(getListReq?.hasAdmin).toBe(false);

    // 2. Ack single alert over --gateway
    const ackIo = makeIo();
    const code2 = await runAlertsCommand(
      {
        gateway: baseUrl,
        "auth-token-file": authFile,
        "admin-token-file": adminFile,
        ack: payload.alerts[0]?.id ?? "",
      },
      [],
      store,
      ackIo.io,
    );
    expect(code2).toBe(0);
    expect(ackIo.out.join("\n")).toContain("Acknowledged alert");

    // 3. Error echoing supplied tokens must scrub BOTH bearer and admin tokens before printing to stderr
    const wrongAdminToken = "gw_wrong_admin_tok_5555555555";
    const wrongAdminFile = path.join(home, "wrong-admin.token");
    fs.writeFileSync(wrongAdminFile, `${wrongAdminToken}\n`, { mode: 0o600 });

    const errIo = makeIo();
    const code3 = await runAlertsCommand(
      {
        gateway: baseUrl,
        "auth-token-file": authFile,
        "admin-token-file": wrongAdminFile,
        "ack-all": true,
      },
      [],
      store,
      errIo.io,
    );
    expect(code3).toBe(1);
    const errText = errIo.err.join("\n");
    expect(errText).not.toContain(authToken);
    expect(errText).not.toContain(wrongAdminToken);
    expect(errText).toContain("[REDACTED]");
  });

  it("refuses sending local vault tokens to non-loopback --gateway URLs and restricts vault auto-discovery to loopback", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();

    const vaultDir = path.join(home, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const vaultAuthToken = "vault_auth_secret_999999";
    const vaultAdminToken = "vault_admin_secret_888888";
    const vaultAuthFile = path.join(vaultDir, "gateway-auth.token");
    const vaultAdminFile = path.join(vaultDir, "gateway-admin.token");
    fs.writeFileSync(vaultAuthFile, `${vaultAuthToken}\n`, { mode: 0o600 });
    fs.writeFileSync(vaultAdminFile, `${vaultAdminToken}\n`, { mode: 0o600 });

    const seenCalls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers,
      });
      if (String(input).includes("/ack-all")) {
        return new Response(JSON.stringify({ acknowledgedCount: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          capturedAt: new Date(BASE_NOW).toISOString(),
          thresholds: {
            warnRemainingPercent: 20,
            criticalRemainingPercent: 5,
            surplusHoursThreshold: 18,
            surplusMinRemainingPercent: 25,
            reemitCooldownMs: 3_600_000,
          },
          alerts: [],
          summary: {
            totalActive: 0,
            unacknowledged: 0,
            critical: 0,
            warning: 0,
            info: 0,
            acknowledged: 0,
            resolvedHistory: 0,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    // 1. Non-loopback + vault --auth-token-file -> refused before any fetch
    const authRefuseIo = makeIo();
    const authRefuseCode = await runAlertsCommand(
      {
        gateway: "https://remote.example.com",
        "auth-token-file": vaultAuthFile,
      },
      [],
      store,
      authRefuseIo.io,
      { fetch: mockFetch, watchEnv: {} },
    );
    expect(authRefuseCode).toBe(1);
    expect(seenCalls).toHaveLength(0);
    expect(authRefuseIo.err.join("\n")).toMatch(/non-loopback/i);
    expect(authRefuseIo.err.join("\n")).not.toContain(vaultAuthToken);

    // 2. Non-loopback + vault --admin-token-file -> refused before any fetch
    const adminRefuseIo = makeIo();
    const adminRefuseCode = await runAlertsCommand(
      {
        gateway: "https://remote.example.com",
        "admin-token-file": vaultAdminFile,
        evaluate: true,
      },
      [],
      store,
      adminRefuseIo.io,
      { fetch: mockFetch, watchEnv: {} },
    );
    expect(adminRefuseCode).toBe(1);
    expect(seenCalls).toHaveLength(0);
    expect(adminRefuseIo.err.join("\n")).toMatch(/non-loopback/i);
    expect(adminRefuseIo.err.join("\n")).not.toContain(vaultAdminToken);

    // 3. Non-loopback without explicit token flags NEVER auto-discovers vault tokens
    const remoteIo = makeIo();
    const remoteCode = await runAlertsCommand(
      { gateway: "https://remote.example.com", json: true },
      [],
      store,
      remoteIo.io,
      { fetch: mockFetch, watchEnv: {} },
    );
    expect(remoteCode).toBe(0);
    expect(seenCalls).toHaveLength(1);
    expect(seenCalls[0]?.headers.authorization).toBeUndefined();
    expect(seenCalls[0]?.headers["x-headrace-admin-token"]).toBeUndefined();

    // 4. Loopback auto-discovers auth token for read-only GET (no admin token) and attaches admin token only on mutating POST
    seenCalls.length = 0;
    const loopbackReadIo = makeIo();
    expect(
      await runAlertsCommand(
        { gateway: "http://127.0.0.1:7842", json: true },
        [],
        store,
        loopbackReadIo.io,
        { fetch: mockFetch, watchEnv: {} },
      ),
    ).toBe(0);
    expect(seenCalls).toHaveLength(1);
    expect(seenCalls[0]?.headers.authorization).toBe(`Bearer ${vaultAuthToken}`);
    expect(seenCalls[0]?.headers["x-headrace-admin-token"]).toBeUndefined();

    seenCalls.length = 0;
    const loopbackAckAllIo = makeIo();
    expect(
      await runAlertsCommand(
        { gateway: "http://127.0.0.1:7842", "ack-all": true, json: true },
        [],
        store,
        loopbackAckAllIo.io,
        { fetch: mockFetch, watchEnv: {} },
      ),
    ).toBe(0);
    expect(seenCalls).toHaveLength(1);
    expect(seenCalls[0]?.headers.authorization).toBe(`Bearer ${vaultAuthToken}`);
    expect(seenCalls[0]?.headers["x-headrace-admin-token"]).toBe(vaultAdminToken);
  });

  it("forwards partial --critical, --warn, and --surplus-hours overrides directly to --gateway without merging or rejecting against local defaults", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();

    const evalBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const urlStr = String(input);
      if (urlStr.endsWith("/api/alerts/evaluate")) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        evalBodies.push(body);
        return new Response(
          JSON.stringify({
            evaluatedAt: new Date(BASE_NOW).toISOString(),
            transitionsCount: 0,
            transitions: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          capturedAt: new Date(BASE_NOW).toISOString(),
          thresholds: {
            warnRemainingPercent: 35,
            criticalRemainingPercent: 25,
            surplusHoursThreshold: 12,
            surplusMinRemainingPercent: 25,
            reemitCooldownMs: 3_600_000,
          },
          alerts: [],
          summary: {
            totalActive: 0,
            unacknowledged: 0,
            critical: 0,
            warning: 0,
            info: 0,
            acknowledged: 0,
            resolvedHistory: 0,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    // 1. Partial --critical 25 (> default warn 20) must NOT fail locally and must send only criticalRemainingPercent
    const critIo = makeIo();
    const critCode = await runAlertsCommand(
      {
        gateway: "http://127.0.0.1:7842",
        evaluate: true,
        critical: "25",
        json: true,
      },
      [],
      store,
      critIo.io,
      { fetch: mockFetch, watchEnv: {} },
    );
    expect(critCode).toBe(0);
    expect(evalBodies[0]).toEqual({ thresholds: { criticalRemainingPercent: 25 } });

    // 2. Partial --warn 3 (< default critical 5) must NOT fail locally and must send only warnRemainingPercent
    const warnIo = makeIo();
    const warnCode = await runAlertsCommand(
      {
        gateway: "http://127.0.0.1:7842",
        evaluate: true,
        warn: "3",
        json: true,
      },
      [],
      store,
      warnIo.io,
      { fetch: mockFetch, watchEnv: {} },
    );
    expect(warnCode).toBe(0);
    expect(evalBodies[1]).toEqual({ thresholds: { warnRemainingPercent: 3 } });

    // 3. Partial --surplus-hours 12 sends only surplusHoursThreshold
    const surplusIo = makeIo();
    const surplusCode = await runAlertsCommand(
      {
        gateway: "http://127.0.0.1:7842",
        evaluate: true,
        "surplus-hours": "12",
        json: true,
      },
      [],
      store,
      surplusIo.io,
      { fetch: mockFetch, watchEnv: {} },
    );
    expect(surplusCode).toBe(0);
    expect(evalBodies[2]).toEqual({ thresholds: { surplusHoursThreshold: 12 } });

    // 4. Local mode (without --gateway) still validates partial --critical 25 against local defaults (warn=20)
    const localFailIo = makeIo();
    const localFailCode = await runAlertsCommand(
      { evaluate: true, critical: "25" },
      [],
      store,
      localFailIo.io,
    );
    expect(localFailCode).toBe(1);
    expect(localFailIo.err.join("\n")).toMatch(/strictly less/i);
  });

  it("emits guardrail budget alerts in offline --evaluate mode when enabled and does NOT clobber persisted guardrail alerts", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();
    // Healthy pool (high remaining quota) so only guardrail budget alerts fire
    store.savePool(makeSamplePool(BASE_NOW, 0.85, 0.9));

    // Seed $15 daily spend in ledger
    store.appendLedgerEntry({
      timestamp: new Date(BASE_NOW - 1_800_000).toISOString(),
      accountId: "claude-primary",
      accountLabel: "Claude Max #1",
      provider: "anthropic",
      billingKind: "subscription",
      modelId: "claude-opus-4-6",
      taskClass: "backend_implementation",
      promptTokens: 500_000,
      completionTokens: 500_000,
      totalTokens: 1_000_000,
      spilloverUrgency: 0.2,
      paceRatio: 0.9,
      rescuedSpillover: false,
      estimatedAvoidedPaygUsd: 15,
    });

    await saveGuardrailsConfig(store, {
      mode: "replace",
      enabled: true,
      softDailyUsd: 10,
      hardDailyUsd: 25,
      softMonthlyUsd: 12,
      hardMonthlyUsd: 100,
      onBudgetExceeded: "downgrade_local",
      nowMs: BASE_NOW,
    });

    // 1. Offline `headrace alerts --evaluate` emits persisted soft daily + soft monthly guardrail alerts
    const eval1Io = makeIo();
    const eval1Code = await runAlertsCommand(
      { evaluate: true, json: true },
      [],
      store,
      eval1Io.io,
      { nowMs: () => BASE_NOW },
    );
    expect(eval1Code).toBe(0);
    const eval1Payload = JSON.parse(eval1Io.out.join("\n")) as {
      alerts: Array<{
        id: string;
        episodeKey: string;
        kind: string;
        status: string;
        severity: string;
      }>;
    };
    const dailySoft = eval1Payload.alerts.find((a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY);
    const monthlySoft = eval1Payload.alerts.find(
      (a) => a.episodeKey === GUARDRAIL_MONTHLY_EPISODE_KEY,
    );
    expect(dailySoft?.kind).toBe("guardrail_soft_budget");
    expect(dailySoft?.severity).toBe("warning");
    expect(monthlySoft?.kind).toBe("guardrail_soft_budget");

    // 2. Acknowledge daily guardrail alert, then re-run offline `--evaluate`:
    // MUST preserve the persisted guardrail alert & its acknowledged status (never clobber!)
    const ackIo = makeIo();
    expect(
      await runAlertsCommand({ ack: dailySoft?.id ?? "" }, [], store, ackIo.io, {
        nowMs: () => BASE_NOW + 60_000,
      }),
    ).toBe(0);

    const eval2Io = makeIo();
    expect(
      await runAlertsCommand({ evaluate: true, json: true }, [], store, eval2Io.io, {
        nowMs: () => BASE_NOW + 120_000,
      }),
    ).toBe(0);
    const eval2Payload = JSON.parse(eval2Io.out.join("\n")) as {
      alerts: Array<{
        id: string;
        episodeKey: string;
        kind: string;
        status: string;
        occurrenceCount: number;
      }>;
    };
    const preservedDaily = eval2Payload.alerts.find(
      (a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY,
    );
    expect(preservedDaily?.id).toBe(dailySoft?.id);
    expect(preservedDaily?.kind).toBe("guardrail_soft_budget");
    expect(preservedDaily?.status).toBe("acknowledged");
    expect(preservedDaily?.occurrenceCount).toBe(2);

    // 3. Additional spend crosses hardDailyUsd ($25) -> offline `--evaluate` escalates to guardrail_hard_budget
    store.appendLedgerEntry({
      timestamp: new Date(BASE_NOW + 150_000).toISOString(),
      accountId: "claude-primary",
      accountLabel: "Claude Max #1",
      provider: "anthropic",
      billingKind: "subscription",
      modelId: "claude-opus-4-6",
      taskClass: "backend_implementation",
      promptTokens: 500_000,
      completionTokens: 500_000,
      totalTokens: 1_000_000,
      spilloverUrgency: 0.2,
      paceRatio: 0.9,
      rescuedSpillover: false,
      estimatedAvoidedPaygUsd: 15,
    });

    const eval3Io = makeIo();
    expect(
      await runAlertsCommand({ evaluate: true, json: true }, [], store, eval3Io.io, {
        nowMs: () => BASE_NOW + 180_000,
      }),
    ).toBe(0);
    const eval3Payload = JSON.parse(eval3Io.out.join("\n")) as {
      alerts: Array<{ id: string; episodeKey: string; kind: string; status: string }>;
    };
    const dailyHard = eval3Payload.alerts.find((a) => a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY);
    expect(dailyHard?.kind).toBe("guardrail_hard_budget");
    expect(dailyHard?.status).toBe("active");
    expect(dailyHard?.id).not.toBe(dailySoft?.id);

    // 4. Disabling guardrails -> offline `--evaluate` resolves guardrail alerts cleanly
    await saveGuardrailsConfig(store, {
      mode: "merge",
      enabled: false,
      nowMs: BASE_NOW + 240_000,
    });
    const eval4Io = makeIo();
    expect(
      await runAlertsCommand({ evaluate: true, json: true }, [], store, eval4Io.io, {
        nowMs: () => BASE_NOW + 240_000,
      }),
    ).toBe(0);
    const eval4Payload = JSON.parse(eval4Io.out.join("\n")) as {
      alerts: Array<{ episodeKey: string }>;
    };
    expect(
      eval4Payload.alerts.filter(
        (a) =>
          a.episodeKey === GUARDRAIL_DAILY_EPISODE_KEY ||
          a.episodeKey === GUARDRAIL_MONTHLY_EPISODE_KEY,
      ),
    ).toHaveLength(0);
  });
});
