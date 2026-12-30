import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  HeadraceStore,
  type ScheduledTaskRecord,
  getSchedule,
  saveGuardrailsConfig,
} from "@headrace/core";
import { type SchedulerService, createSchedulerService } from "@headrace/gateway";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runScheduleCommand } from "../src/scheduleCommand.js";

const MINUTE_MS = 60_000;
const BASE_NOW = Date.parse("2026-12-29T12:00:00.000Z");

const tempDirs: string[] = [];
const services: SchedulerService[] = [];
const servers: http.Server[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v18-schedule-cli-"));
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

describe("v1.8.0 Pillar 2 — CLI `headrace schedule` Command", () => {
  it("supports offline CRUD, strict --daily-utc validation, --json, --help, and offline --dry-run admission", async () => {
    const store = makeTempStore();

    // 1. Help
    const helpIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: [],
        flags: { help: true },
        store,
        nowMs: BASE_NOW,
        io: helpIo.io,
      }),
    ).toBe(0);
    expect(helpIo.out.join("\n")).toContain("headrace schedule");

    // 2. Empty list
    const emptyIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: [],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: emptyIo.io,
      }),
    ).toBe(0);
    expect(emptyIo.out.join("\n")).toContain("No schedules configured.");

    // 3. Create interval schedule (defaults disabled)
    const createIntIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["create", "alerts-30m"],
        flags: {
          kind: "alerts_evaluate",
          every: "30",
          description: "Quota alert sweep",
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: createIntIo.io,
      }),
    ).toBe(0);
    const createdInt = JSON.parse(createIntIo.out.join("\n")) as { schedule: ScheduledTaskRecord };
    expect(createdInt.schedule.id).toBe("alerts-30m");
    expect(createdInt.schedule.enabled).toBe(false);
    expect(createdInt.schedule.intervalMinutes).toBe(30);

    // 4. Create daily UTC recipe_live schedule with --allow-live
    const createDailyIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["create", "nightly-sec"],
        flags: {
          kind: "recipe_live",
          "daily-utc": "02:30",
          recipe: "security-audit",
          goal: "Nightly security scan",
          "allow-live": true,
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: createDailyIo.io,
      }),
    ).toBe(0);
    const createdDaily = JSON.parse(createDailyIo.out.join("\n")) as {
      schedule: ScheduledTaskRecord;
    };
    expect(createdDaily.schedule.utcHour).toBe(2);
    expect(createdDaily.schedule.utcMinute).toBe(30);
    expect(createdDaily.schedule.allowLiveExecution).toBe(true);

    // 5. Enable & show & list
    const enableIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["enable", "alerts-30m"],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: enableIo.io,
      }),
    ).toBe(0);
    expect(enableIo.out.join("\n")).toContain("State:       enabled");

    const showIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["show", "nightly-sec"],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: showIo.io,
      }),
    ).toBe(0);
    expect(showIo.out.join("\n")).toContain("daily 02:30 UTC");

    const listJsonIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["list"],
        flags: { json: true },
        store,
        nowMs: BASE_NOW,
        io: listJsonIo.io,
      }),
    ).toBe(0);
    const listJson = JSON.parse(listJsonIo.out.join("\n")) as {
      schedules: ScheduledTaskRecord[];
      totalCount: number;
      enabledCount: number;
    };
    expect(listJson.totalCount).toBe(2);
    expect(listJson.enabledCount).toBe(1);

    // 6. Offline live run refused cleanly without --dry-run or --gateway
    const offlineLiveIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["run", "alerts-30m"],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: offlineLiveIo.io,
      }),
    ).toBe(1);
    expect(offlineLiveIo.err.join("\n")).toContain("--gateway");
    expect(offlineLiveIo.err.join("\n")).toContain("--dry-run");

    // 7. Offline --dry-run admission (admitted, headroom-skipped, guardrail-skipped, zero disk mutation)
    const dryOkIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["run", "alerts-30m"],
        flags: { "dry-run": true, json: true },
        store,
        nowMs: BASE_NOW,
        io: dryOkIo.io,
        deps: { probeHostHeadroom: () => ({ admitted: true, reasons: [] }) },
      }),
    ).toBe(0);
    const dryOkJson = JSON.parse(dryOkIo.out.join("\n")) as {
      dryRun: boolean;
      admission: { admitted: boolean };
    };
    expect(dryOkJson.dryRun).toBe(true);
    expect(dryOkJson.admission.admitted).toBe(true);
    expect(getSchedule(store, "alerts-30m")?.runCount).toBe(0);

    const dryHeadroomIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["run", "alerts-30m"],
        flags: { "dry-run": true, json: true },
        store,
        nowMs: BASE_NOW,
        io: dryHeadroomIo.io,
        deps: {
          probeHostHeadroom: () => ({
            admitted: false,
            reasons: ["freeDiskGb 0.50 GB < min 2 GB"],
          }),
        },
      }),
    ).toBe(0);
    const dryHeadroomJson = JSON.parse(dryHeadroomIo.out.join("\n")) as {
      admission: { admitted: boolean; status: string };
    };
    expect(dryHeadroomJson.admission.admitted).toBe(false);
    expect(dryHeadroomJson.admission.status).toBe("skipped_headroom");

    // Configure hard budget guardrail breach -> offline dry-run of recipe_live reports skipped_guardrail
    await saveGuardrailsConfig(store, {
      enabled: true,
      hardDailyUsd: 1,
      onBudgetExceeded: "block_non_free",
      nowMs: BASE_NOW,
    });
    store.appendLedgerEntry({
      timestamp: new Date(BASE_NOW - MINUTE_MS).toISOString(),
      accountId: "claude-1",
      accountLabel: "Claude Max",
      provider: "anthropic",
      billingKind: "subscription",
      modelId: "claude-opus-4-6",
      taskClass: "backend_implementation",
      promptTokens: 50_000,
      completionTokens: 20_000,
      totalTokens: 70_000,
      spilloverUrgency: 0.1,
      paceRatio: 1.0,
      rescuedSpillover: false,
      estimatedAvoidedPaygUsd: 2.5,
    });

    const dryGuardrailIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["run", "nightly-sec"],
        flags: { "dry-run": true, json: true },
        store,
        nowMs: BASE_NOW,
        io: dryGuardrailIo.io,
        deps: { probeHostHeadroom: () => ({ admitted: true, reasons: [] }) },
      }),
    ).toBe(0);
    const dryGuardrailJson = JSON.parse(dryGuardrailIo.out.join("\n")) as {
      admission: { admitted: boolean; status: string };
    };
    expect(dryGuardrailJson.admission.admitted).toBe(false);
    expect(dryGuardrailJson.admission.status).toBe("skipped_guardrail");

    // 8. Disable & delete
    const disableIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["disable", "alerts-30m"],
        flags: { json: true },
        store,
        nowMs: BASE_NOW,
        io: disableIo.io,
      }),
    ).toBe(0);
    expect(
      (JSON.parse(disableIo.out.join("\n")) as { schedule: ScheduledTaskRecord }).schedule.enabled,
    ).toBe(false);

    const deleteIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["delete", "alerts-30m"],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: deleteIo.io,
      }),
    ).toBe(0);
    expect(deleteIo.out.join("\n")).toContain("Deleted schedule 'alerts-30m'.");

    // 9. Strict validation errors return exit code 1
    const badCases: Array<{ positionals: string[]; flags: Record<string, string | boolean> }> = [
      { positionals: ["bogus"], flags: {} },
      { positionals: ["show"], flags: {} },
      {
        positionals: ["create", "bad-utc"],
        flags: { kind: "alerts_evaluate", "daily-utc": "9:00" },
      },
      {
        positionals: ["create", "bad-utc2"],
        flags: { kind: "alerts_evaluate", "daily-utc": "24:00" },
      },
      {
        positionals: ["create", "bad-utc3"],
        flags: { kind: "alerts_evaluate", "daily-utc": "12:60" },
      },
      {
        positionals: ["create", "both-cad"],
        flags: { kind: "alerts_evaluate", every: "30", "daily-utc": "09:00" },
      },
      {
        positionals: ["create", "low-every"],
        flags: { kind: "alerts_evaluate", every: "10" },
      },
      {
        positionals: ["create", "live-no-flag"],
        flags: { kind: "recipe_live", every: "60", recipe: "security-audit" },
      },
      {
        positionals: ["create", "non-recipe-with-recipe"],
        flags: { kind: "alerts_evaluate", every: "60", recipe: "security-audit" },
      },
      {
        positionals: ["list"],
        flags: { every: "30" },
      },
      {
        positionals: ["list"],
        flags: { "unknown-flag": true },
      },
    ];
    for (const c of badCases) {
      const badIo = makeIo();
      expect(
        await runScheduleCommand({
          positionals: c.positionals,
          flags: c.flags,
          store,
          nowMs: BASE_NOW,
          io: badIo.io,
        }),
        JSON.stringify(c),
      ).toBe(1);
      expect(badIo.err.length).toBeGreaterThan(0);
    }
  });

  it("communicates with a live --gateway server using loopback auth/admin tokens, rejects non-loopback token leaks, and handles malformed JSON", async () => {
    const gwStore = makeTempStore();
    const cliStore = makeTempStore();
    const authToken = ["hr", "v18", "cli", "auth", "77777"].join("_");
    const adminToken = ["hr", "v18", "cli", "admin", "88888"].join("_");

    const authTokenFile = path.join(cliStore.homeDir, "vault", "gateway-auth.token");
    const adminTokenFile = path.join(cliStore.homeDir, "vault", "gateway-admin.token");
    fs.writeFileSync(authTokenFile, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(adminTokenFile, `${adminToken}\n`, { mode: 0o600 });

    const alertsSpy = vi.fn(async () => ({ summary: "Gateway alerts ok" }));
    const svc = createSchedulerService({
      store: gwStore,
      nowMs: () => BASE_NOW,
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      evaluateAlerts: alertsSpy,
    });
    services.push(svc);

    const seenAdminHeaderOn: Array<{ method: string; path: string; hasAdmin: boolean }> = [];
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.headers.authorization !== `Bearer ${authToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      seenAdminHeaderOn.push({
        method: req.method ?? "GET",
        path: url.pathname,
        hasAdmin: Boolean(req.headers["x-headrace-admin-token"]),
      });
      await svc.handleHttpRequest(req, res, url, {
        sendJson(r, status, body, extra) {
          const payload = JSON.stringify(body);
          r.writeHead(status, {
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            ...extra,
          });
          r.end(payload);
        },
        async readJsonBody(r) {
          const chunks: Buffer[] = [];
          for await (const c of r) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          const text = Buffer.concat(chunks).toString("utf8").trim();
          return text ? (JSON.parse(text) as Record<string, unknown>) : {};
        },
        assertAdminAuthorized(r) {
          if (r.headers["x-headrace-admin-token"] !== adminToken) {
            throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
          }
        },
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock gateway.");
    servers.push(server);
    const gwUrl = `http://127.0.0.1:${addr.port}`;

    const baseFlags = {
      gateway: gwUrl,
      "auth-token-file": authTokenFile,
      "admin-token-file": adminTokenFile,
    };

    // Create via gateway
    const createIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["create", "gw-alerts"],
        flags: { ...baseFlags, kind: "alerts_evaluate", "daily-utc": "08:15", json: true },
        store: cliStore,
        io: createIo.io,
      }),
    ).toBe(0);

    // Enable via gateway
    const enableIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["enable", "gw-alerts"],
        flags: { ...baseFlags, json: true },
        store: cliStore,
        io: enableIo.io,
      }),
    ).toBe(0);

    // List via gateway (should NOT attach admin token on read-only list)
    const listIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["list"],
        flags: { gateway: gwUrl, "auth-token-file": authTokenFile },
        store: cliStore,
        io: listIo.io,
      }),
    ).toBe(0);
    expect(listIo.out.join("\n")).toContain("gw-alerts");
    expect(listIo.out.join("\n")).toContain("daily 08:15 UTC");

    const listReq = seenAdminHeaderOn.find(
      (e) => e.method === "GET" && e.path === "/api/schedules",
    );
    expect(listReq?.hasAdmin).toBe(false);

    // Run live via gateway
    const runIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["run", "gw-alerts"],
        flags: { ...baseFlags },
        store: cliStore,
        io: runIo.io,
      }),
    ).toBe(0);
    expect(alertsSpy).toHaveBeenCalledTimes(1);
    expect(runIo.out.join("\n")).toContain("Gateway alerts ok");

    // Delete via gateway
    const delIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["delete", "gw-alerts"],
        flags: { ...baseFlags, json: true },
        store: cliStore,
        io: delIo.io,
      }),
    ).toBe(0);
    expect(JSON.parse(delIo.out.join("\n"))).toEqual({ deleted: true, id: "gw-alerts" });

    // Fail closed when attaching token files to a non-loopback gateway URL
    const externalTokenFile = path.join(cliStore.homeDir, "ext-token.txt");
    fs.writeFileSync(externalTokenFile, "external-token-value\n", { mode: 0o600 });
    const fetchSpy = vi.fn();
    const nonLoopbackIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["list"],
        flags: {
          gateway: "https://remote.example.com",
          "auth-token-file": externalTokenFile,
        },
        store: cliStore,
        io: nonLoopbackIo.io,
        deps: { fetch: fetchSpy as unknown as typeof fetch },
      }),
    ).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(nonLoopbackIo.err.join("\n")).toMatch(/non-loopback|refusing/i);

    // Malformed `null` JSON body from gateway returns exit code 1 cleanly (no TypeError)
    const nullJsonIo = makeIo();
    expect(
      await runScheduleCommand({
        positionals: ["list"],
        flags: { gateway: gwUrl, "auth-token-file": authTokenFile },
        store: cliStore,
        io: nullJsonIo.io,
        deps: {
          fetch: (async () =>
            new Response("null", {
              status: 200,
              headers: { "content-type": "application/json" },
            })) as unknown as typeof fetch,
        },
      }),
    ).toBe(1);
    expect(nullJsonIo.err.join("\n")).toContain("invalid or empty schedule response");
  });
});
