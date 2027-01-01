import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { HeadraceStore, loadNotificationsConfig } from "@headrace/core";
import { type NotificationsService, createNotificationsService } from "@headrace/gateway";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/index.js";
import { runNotifyCommand } from "../src/notifyCommand.js";

const BASE_NOW = Date.parse("2026-12-30T12:00:00.000Z");
const tempDirs: string[] = [];
const services: NotificationsService[] = [];
const servers: http.Server[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v20-notify-cli-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

function makeIo(signal?: AbortSignal) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
      ...(signal ? { signal } : {}),
    },
    out,
    err,
  };
}

async function startTestNotifyGateway(
  service: NotificationsService,
  opts: { authToken?: string; adminToken?: string } = {},
): Promise<{ url: string }> {
  const sendJson = (
    res: http.ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload),
      ...extraHeaders,
    });
    res.end(payload);
  };

  const readJsonBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  };

  const assertAdminAuthorized = (req: http.IncomingMessage): void => {
    if (!opts.adminToken) return;
    const supplied =
      typeof req.headers["x-headrace-admin-token"] === "string"
        ? req.headers["x-headrace-admin-token"].trim()
        : "";
    if (supplied !== opts.adminToken) {
      throw Object.assign(new Error("Admin token required."), { statusCode: 403 });
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (opts.authToken) {
        const auth = req.headers.authorization;
        if (auth !== `Bearer ${opts.authToken}`) {
          sendJson(res, 401, { error: "Unauthorized." });
          return;
        }
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await service.handleHttpRequest(req, res, url, {
        sendJson,
        readJsonBody,
        assertAdminAuthorized,
      });
      if (!handled) {
        sendJson(res, 404, { error: "Not found." });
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
    throw new Error("Failed to bind test gateway.");
  }
  servers.push(server);
  return { url: `http://127.0.0.1:${addr.port}` };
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

describe("v2.0.0 Pillar 2 — CLI `headrace notify` Command", () => {
  it("supports offline CRUD, never prints raw webhookUrl, enforces strict flags, and supports offline --dry-run", async () => {
    const store = makeTempStore();
    const secretWebhook = [
      "https://hooks.slack.com/services",
      "T100",
      "B200",
      "neverPrintThisSecret99",
    ].join("/");

    // 1. Help
    const help = makeIo();
    expect(
      await runNotifyCommand({
        positionals: [],
        flags: { help: true },
        store,
        nowMs: BASE_NOW,
        io: help.io,
      }),
    ).toBe(0);
    expect(help.out.join("\n")).toContain("headrace notify");

    // 2. Reject unknown flags and boolean-assigned value flags
    const badFlag = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["status"],
        flags: { "bogus-flag": true },
        store,
        nowMs: BASE_NOW,
        io: badFlag.io,
      }),
    ).toBe(1);

    const boolValFlag = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["add"],
        flags: { id: true as unknown as string },
        store,
        nowMs: BASE_NOW,
        io: boolValFlag.io,
      }),
    ).toBe(1);

    // 3. Reject disallowed HTTPS host (fail closed) without leaking raw webhook path
    const disallowed = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["add"],
        flags: {
          id: "slack-ops",
          channel: "webhook",
          events: "quota_exhausted,auth_expired",
          "webhook-url": secretWebhook,
        },
        store,
        nowMs: BASE_NOW,
        io: disallowed.io,
      }),
    ).toBe(1);
    expect(disallowed.err.join("\n")).toContain("allowedWebhookHosts");
    expect(disallowed.err.join("\n")).not.toContain("neverPrintThisSecret99");

    // 4. Add webhook rule with --allow-host and --format slack_text
    const addWebhook = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["add"],
        flags: {
          id: "slack-ops",
          channel: "webhook",
          events: "quota_exhausted,auth_expired",
          "min-severity": "warning",
          cooldown: "15",
          "allow-host": "hooks.slack.com",
          "webhook-url": secretWebhook,
          format: "slack_text",
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: addWebhook.io,
      }),
    ).toBe(0);
    const addOut = addWebhook.out.join("\n");
    expect(addOut).not.toContain("neverPrintThisSecret99");
    expect(addOut).toContain("https://hooks.slack.com/[REDACTED_PATH]");

    // Verify stored on disk with full URL
    expect(loadNotificationsConfig(store).rules[0]?.webhookUrl).toBe(secretWebhook);

    // 5. Rules table & status & dry-run NEVER print raw webhookUrl
    const rulesIo = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["rules"],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: rulesIo.io,
      }),
    ).toBe(0);
    expect(rulesIo.out.join("\n")).toContain("https://hooks.slack.com/[REDACTED_PATH]");
    expect(rulesIo.out.join("\n")).not.toContain("neverPrintThisSecret99");

    const dryIo = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["test"],
        flags: { id: "slack-ops", "dry-run": true, json: true },
        store,
        nowMs: BASE_NOW,
        io: dryIo.io,
      }),
    ).toBe(0);
    expect(dryIo.out.join("\n")).not.toContain("neverPrintThisSecret99");
    expect(JSON.parse(dryIo.out.join("\n")).receipt.outcome).toBe("dry_run");

    // 6. Live test offline fails clearly
    const liveOffline = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["test"],
        flags: { id: "slack-ops" },
        store,
        nowMs: BASE_NOW,
        io: liveOffline.io,
      }),
    ).toBe(1);
    expect(liveOffline.err.join("\n")).toContain("--gateway");

    // 7. Enable global, disable rule, remove rule
    const enGlobal = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["enable"],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: enGlobal.io,
      }),
    ).toBe(0);
    expect(loadNotificationsConfig(store).enabled).toBe(true);

    const disRule = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["disable"],
        flags: { id: "slack-ops" },
        store,
        nowMs: BASE_NOW,
        io: disRule.io,
      }),
    ).toBe(0);
    expect(loadNotificationsConfig(store).rules[0]?.enabled).toBe(false);

    const remRule = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["remove"],
        flags: { id: "slack-ops" },
        store,
        nowMs: BASE_NOW,
        io: remRule.io,
      }),
    ).toBe(0);
    expect(loadNotificationsConfig(store).rules.length).toBe(0);
  });

  it("refuses non-loopback gateway token attachment BEFORE reading token files and executes live gateway flows", async () => {
    const store = makeTempStore();
    const authToken = ["gw", "auth", "tok", "112233"].join("-");
    const adminToken = ["gw", "adm", "tok", "445566"].join("-");
    const authTokenPath = path.join(store.homeDir, "auth.token");
    const adminTokenPath = path.join(store.homeDir, "admin.token");
    fs.writeFileSync(authTokenPath, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(adminTokenPath, `${adminToken}\n`, { mode: 0o600 });

    // 1. Pre-read refusal on non-loopback --gateway URL (ZERO disk reads!)
    const readSpy = vi.fn(() => authToken);
    const nonLoopIo = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["status"],
        flags: {
          gateway: "https://remote.example.com",
          "auth-token-file": authTokenPath,
        },
        store,
        nowMs: BASE_NOW,
        io: nonLoopIo.io,
        helpers: { readGatewayTokenFile: readSpy },
      }),
    ).toBe(1);
    expect(readSpy).not.toHaveBeenCalled();
    expect(nonLoopIo.err.join("\n")).toContain("non-loopback");

    const nonLoopAdminIo = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["enable"],
        flags: {
          gateway: "https://remote.example.com",
          "admin-token-file": adminTokenPath,
        },
        store,
        nowMs: BASE_NOW,
        io: nonLoopAdminIo.io,
        helpers: { readGatewayTokenFile: readSpy },
      }),
    ).toBe(1);
    expect(readSpy).not.toHaveBeenCalled();

    // 2. Scrub-before-truncate on raw non-JSON HTTP error response
    const leakySecret = ["hrgw", "errbody", "secret", "9999"].join("_");
    const leakyBody = `${"x".repeat(250)} ${leakySecret} /Users/alexrivera/secrets.txt`;
    const errFetch = vi.fn().mockResolvedValue(new Response(leakyBody, { status: 502 }));
    const errIo = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["status"],
        flags: { gateway: "http://127.0.0.1:7842" },
        store,
        homeOverride: "/Users/alexrivera",
        nowMs: BASE_NOW,
        io: errIo.io,
        deps: { fetch: errFetch as unknown as typeof fetch },
      }),
    ).toBe(1);
    expect(errIo.err.join("\n")).not.toContain(leakySecret);
    expect(errIo.err.join("\n")).not.toContain("alexrivera");
    expect((errFetch.mock.calls[0]?.[1] as RequestInit).redirect).toBe("error");

    // 3. Full gateway CRUD + live test + history with local loopback gateway & macOS mock
    const execCalls: string[] = [];
    const svc = createNotificationsService({
      store,
      nowMs: () => BASE_NOW,
      platform: "darwin",
      execFileImpl: (file, _args, _opts, cb) => {
        execCalls.push(file);
        cb(null, "", "");
      },
    });
    services.push(svc);
    const gw = await startTestNotifyGateway(svc, { authToken, adminToken });

    const gwAdd = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["add"],
        flags: {
          id: "mac-critical",
          channel: "macos",
          events: "quota_exhausted,test",
          "min-severity": "info",
          gateway: gw.url,
          "auth-token-file": authTokenPath,
          "admin-token-file": adminTokenPath,
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: gwAdd.io,
      }),
    ).toBe(0);

    const gwTest = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["test"],
        flags: {
          id: "mac-critical",
          gateway: gw.url,
          "auth-token-file": authTokenPath,
          "admin-token-file": adminTokenPath,
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: gwTest.io,
      }),
    ).toBe(0);
    expect(execCalls).toEqual(["/usr/bin/osascript"]);
    expect(JSON.parse(gwTest.out.join("\n")).deliveredCount).toBe(1);

    const gwHist = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["history"],
        flags: {
          gateway: gw.url,
          "auth-token-file": authTokenPath,
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: gwHist.io,
      }),
    ).toBe(0);
    const histJson = JSON.parse(gwHist.out.join("\n")) as {
      recentDeliveries: Array<{ ruleId: string; outcome: string }>;
    };
    expect(histJson.recentDeliveries.length).toBe(1);
    expect(histJson.recentDeliveries[0]?.outcome).toBe("sent");

    // 4. Adding a second rule via gateway preserves the first webhook rule's secret URL
    const webhookOne = ["https://hooks.slack.com/services", "T1", "B1", "firstSecretPath11"].join(
      "/",
    );
    const webhookTwo = ["https://discord.com/api/webhooks", "99", "secondSecretPath22"].join("/");

    const gwAddW1 = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["add"],
        flags: {
          id: "wh-one",
          channel: "webhook",
          events: "quota_exhausted",
          "allow-host": "hooks.slack.com",
          "webhook-url": webhookOne,
          gateway: gw.url,
          "auth-token-file": authTokenPath,
          "admin-token-file": adminTokenPath,
        },
        store,
        nowMs: BASE_NOW,
        io: gwAddW1.io,
      }),
    ).toBe(0);
    expect(gwAddW1.out.join("\n")).not.toContain("firstSecretPath11");

    const gwAddW2 = makeIo();
    expect(
      await runNotifyCommand({
        positionals: ["add"],
        flags: {
          id: "wh-two",
          channel: "webhook",
          events: "auth_expired",
          "allow-host": "discord.com",
          "webhook-url": webhookTwo,
          gateway: gw.url,
          "auth-token-file": authTokenPath,
          "admin-token-file": adminTokenPath,
        },
        store,
        nowMs: BASE_NOW,
        io: gwAddW2.io,
      }),
    ).toBe(0);
    expect(gwAddW2.out.join("\n")).not.toContain("secondSecretPath22");

    // Verify BOTH secret URLs remain intact on disk while CLI never printed either!
    const persistedCfg = loadNotificationsConfig(store);
    expect(persistedCfg.rules.find((r) => r.id === "wh-one")?.webhookUrl).toBe(webhookOne);
    expect(persistedCfg.rules.find((r) => r.id === "wh-two")?.webhookUrl).toBe(webhookTwo);

    // 5. Caller io.signal abort fails cleanly
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const abortIo = makeIo(abortCtrl.signal);
    expect(
      await runNotifyCommand({
        positionals: ["status"],
        flags: {
          gateway: gw.url,
          "auth-token-file": authTokenPath,
        },
        store,
        nowMs: BASE_NOW,
        io: abortIo.io,
      }),
    ).toBe(1);
  });

  it("executes end-to-end through runCli(['notify', ...]) without leaking webhook secrets", async () => {
    const store = makeTempStore();
    const webhookUrl = [
      "https://discord.com/api/webhooks",
      "1234567890",
      "endToEndSecretTokenPart88",
    ].join("/");

    const addIo = makeIo();
    const addCode = await runCli(
      [
        "notify",
        "add",
        "--id",
        "discord-alerts",
        "--channel",
        "webhook",
        "--events",
        "quota_exhausted,auth_expired",
        "--min-severity",
        "critical",
        "--cooldown",
        "20",
        "--allow-host",
        "discord.com",
        "--webhook-url",
        webhookUrl,
        "--format",
        "discord_content",
        "--home",
        store.homeDir,
        "--json",
      ],
      addIo.io,
    );
    expect(addCode).toBe(0);
    expect(addIo.out.join("\n")).not.toContain("endToEndSecretTokenPart88");
    expect(addIo.out.join("\n")).toContain("https://discord.com/[REDACTED_PATH]");

    const enableIo = makeIo();
    expect(await runCli(["notify", "enable", "--home", store.homeDir], enableIo.io)).toBe(0);

    const statusIo = makeIo();
    expect(await runCli(["notify", "status", "--home", store.homeDir, "--json"], statusIo.io)).toBe(
      0,
    );
    const statusJson = JSON.parse(statusIo.out.join("\n")) as {
      config: { enabled: boolean; rules: Array<{ id: string; maskedWebhookUrl?: string }> };
      summary: { enabled: boolean; ruleCount: number };
    };
    expect(statusJson.config.enabled).toBe(true);
    expect(statusJson.summary.ruleCount).toBe(1);
    expect(statusJson.config.rules[0]?.maskedWebhookUrl).toBe(
      "https://discord.com/[REDACTED_PATH]",
    );
    expect(statusIo.out.join("\n")).not.toContain("endToEndSecretTokenPart88");

    const dryIo = makeIo();
    expect(
      await runCli(
        [
          "notify",
          "test",
          "--id",
          "discord-alerts",
          "--dry-run",
          "--home",
          store.homeDir,
          "--json",
        ],
        dryIo.io,
      ),
    ).toBe(0);
    expect(JSON.parse(dryIo.out.join("\n")).receipt.outcome).toBe("dry_run");
    expect(dryIo.out.join("\n")).not.toContain("endToEndSecretTokenPart88");

    const removeIo = makeIo();
    expect(
      await runCli(
        ["notify", "remove", "--id", "discord-alerts", "--home", store.homeDir],
        removeIo.io,
      ),
    ).toBe(0);
    expect(loadNotificationsConfig(store).rules).toEqual([]);
  });
});
