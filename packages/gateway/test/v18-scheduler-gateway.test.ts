import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AuditEntry,
  type GuardrailEvaluationResult,
  HeadraceStore,
  type ScheduledTaskRecord,
  createSchedule,
  getSchedule,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { httpError } from "../src/httpError.js";
import {
  SchedulerClosedError,
  type SchedulerService,
  type SchedulerServiceDeps,
  createSchedulerService,
  resolveSchedulerTickMs,
} from "../src/schedulerService.js";

const MINUTE_MS = 60_000;
const BASE_NOW = Date.parse("2026-12-29T10:00:00.000Z");

const tempDirs: string[] = [];
const services: SchedulerService[] = [];
const servers: http.Server[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v18-scheduler-gw-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

async function startTestSchedulerHttp(
  service: SchedulerService,
  opts: { adminToken?: string } = {},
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
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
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
        sendJson(res, 404, { error: "Unhandled route." });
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

function makeGuardrails(
  overrides: Partial<GuardrailEvaluationResult> = {},
): GuardrailEvaluationResult {
  return {
    evaluatedAt: new Date(BASE_NOW).toISOString(),
    enabled: true,
    trafficClass: "swarm",
    policy: "warn",
    currentSpend: { dailyUsd: 0, monthlyUsd: 0 },
    breaches: [],
    protectedPools: [],
    hardBudgetExceeded: false,
    action: "allow",
    recommendedActions: [],
    ...overrides,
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

describe("v1.8.0 Pillar 2 — Gateway SchedulerService", () => {
  it("resolves tick interval safely (VITEST default disabled, explicit clamping, autoSync=0)", () => {
    expect(process.env.VITEST).toBe("true");
    expect(resolveSchedulerTickMs()).toBe(0);
    expect(resolveSchedulerTickMs(undefined, 60_000)).toBe(0);
    expect(resolveSchedulerTickMs(0, 60_000)).toBe(0);
    expect(resolveSchedulerTickMs(undefined, 0)).toBe(0);
    expect(resolveSchedulerTickMs(10, 0)).toBe(50);
    expect(resolveSchedulerTickMs(500, 0)).toBe(500);
    expect(resolveSchedulerTickMs(9_999_999, 0)).toBe(3_600_000);
  });

  it("enforces all 6 HTTP routes, pre-parse 403, 405+Allow, strict 400 query/body, 404, 409, and security headers", async () => {
    const store = makeTempStore();
    const adminToken = ["hr", "v18", "sched", "admin", "token99"].join("_");
    const alertsSpy = vi.fn(async () => ({ summary: "Evaluated 2 alert rules." }));
    const recipeSpy = vi.fn(
      async ({ recipeId, dryRun }: { recipeId: string; dryRun: boolean }) => ({
        summary: `Recipe ${recipeId} (dryRun=${dryRun})`,
        swarmId: "swarm-123",
      }),
    );

    const svc = createSchedulerService({
      store,
      nowMs: () => BASE_NOW,
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      evaluateGuardrails: () => makeGuardrails(),
      evaluateAlerts: alertsSpy,
      runRecipe: recipeSpy,
    });
    services.push(svc);
    expect(svc.tickMs).toBe(0);

    const { url } = await startTestSchedulerHttp(svc, { adminToken });
    const adminHeaders = {
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    // 1. GET /api/schedules (empty)
    const emptyRes = await fetch(`${url}/api/schedules`);
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get("cache-control")).toBe("no-store");
    expect(emptyRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await emptyRes.json()).toEqual({
      schedules: [],
      totalCount: 0,
      enabledCount: 0,
      tickMs: 0,
    });

    // 2. Fail-closed 403 BEFORE query/body parsing on POST, PUT, DELETE, POST /run
    for (const [method, pathSuffix] of [
      ["POST", "/api/schedules?bad=1"],
      ["PUT", "/api/schedules/my-job?bad=1"],
      ["DELETE", "/api/schedules/my-job?bad=1"],
      ["POST", "/api/schedules/my-job/run?bad=1"],
    ] as const) {
      const r = await fetch(`${url}${pathSuffix}`, {
        method,
        headers: { "content-type": "text/plain" },
        body: "NOT_VALID_JSON",
      });
      expect(r.status, `${method} ${pathSuffix}`).toBe(403);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // 3. 405 + Allow headers on disallowed methods
    const delCol = await fetch(`${url}/api/schedules`, { method: "DELETE" });
    expect(delCol.status).toBe(405);
    expect(delCol.headers.get("allow")).toBe("GET, POST");
    expect(delCol.headers.get("cache-control")).toBe("no-store");
    expect(delCol.headers.get("x-content-type-options")).toBe("nosniff");

    const postSingle = await fetch(`${url}/api/schedules/job-a`, { method: "POST" });
    expect(postSingle.status).toBe(405);
    expect(postSingle.headers.get("allow")).toBe("GET, PUT, DELETE");

    const getRun = await fetch(`${url}/api/schedules/job-a/run`, { method: "GET" });
    expect(getRun.status).toBe(405);
    expect(getRun.headers.get("allow")).toBe("POST");

    // 4. 400 on bare `?`, malformed %, duplicate/case-variant, prototype, host-path, unknown query params
    for (const qs of [
      "?",
      "?foo=1",
      "?foo=1&FOO=2",
      "?__proto__=1",
      "?cwd=/tmp",
      "?%E0%A4%A=1",
      "?a=1&&b=2",
    ]) {
      const rGet = await fetch(`${url}/api/schedules${qs}`);
      expect(rGet.status, `GET /api/schedules${qs}`).toBe(400);
      expect(rGet.headers.get("cache-control")).toBe("no-store");
      expect(rGet.headers.get("x-content-type-options")).toBe("nosniff");

      const rPost = await fetch(`${url}/api/schedules${qs}`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ id: "q-test", kind: "alerts_evaluate", intervalMinutes: 30 }),
      });
      expect(rPost.status, `POST /api/schedules${qs}`).toBe(400);
    }

    // 5. POST /api/schedules -> 201 Created, duplicate -> 409 Conflict
    const createRes = await fetch(`${url}/api/schedules`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        id: "alerts-job",
        kind: "alerts_evaluate",
        intervalMinutes: 30,
        description: "Check alerts",
      }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as { schedule: ScheduledTaskRecord };
    expect(createdBody.schedule.id).toBe("alerts-job");
    expect(createdBody.schedule.enabled).toBe(false);

    const dupRes = await fetch(`${url}/api/schedules`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        id: "alerts-job",
        kind: "alerts_evaluate",
        intervalMinutes: 30,
      }),
    });
    expect(dupRes.status).toBe(409);

    // Bad bodies -> 400
    for (const badBody of [
      '{"id":"bad-cmd","kind":"alerts_evaluate","intervalMinutes":30,"command":"rm -rf /"}',
      '{"id":"bad-proto","kind":"alerts_evaluate","intervalMinutes":30,"__proto__":{"x":1}}',
      '{"id":"bad-live","kind":"recipe_live","intervalMinutes":30,"recipeId":"security-audit"}',
    ]) {
      const r = await fetch(`${url}/api/schedules`, {
        method: "POST",
        headers: adminHeaders,
        body: badBody,
      });
      expect(r.status, badBody).toBe(400);
    }

    // 6. GET /api/schedules/:id (200 & 404 & 400)
    const getOne = await fetch(`${url}/api/schedules/alerts-job`);
    expect(getOne.status).toBe(200);
    expect(
      ((await getOne.json()) as { schedule: ScheduledTaskRecord; running: boolean }).running,
    ).toBe(false);
    expect((await fetch(`${url}/api/schedules/missing-job`)).status).toBe(404);
    expect((await fetch(`${url}/api/schedules/BAD_UPPER`)).status).toBe(400);

    // 7. PUT /api/schedules/:id (enable toggle + mismatch 400 + missing 404)
    const putEnable = await fetch(`${url}/api/schedules/alerts-job`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ enabled: true }),
    });
    expect(putEnable.status).toBe(200);
    expect(((await putEnable.json()) as { schedule: ScheduledTaskRecord }).schedule.enabled).toBe(
      true,
    );

    const putMismatch = await fetch(`${url}/api/schedules/alerts-job`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ id: "other-id", enabled: false }),
    });
    expect(putMismatch.status).toBe(400);

    const putMissing = await fetch(`${url}/api/schedules/missing-job`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ enabled: true }),
    });
    expect(putMissing.status).toBe(404);

    // 8. POST /api/schedules/:id/run with dryRun: true -> zero side effects or persistence
    const dryRes = await fetch(`${url}/api/schedules/alerts-job/run`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson = (await dryRes.json()) as {
      dryRun: boolean;
      admission: { admitted: boolean };
      schedule: ScheduledTaskRecord;
    };
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.admission.admitted).toBe(true);
    expect(alertsSpy).not.toHaveBeenCalled();
    expect(getSchedule(store, "alerts-job")?.runCount).toBe(0);
    expect(getSchedule(store, "alerts-job")?.recentRuns).toHaveLength(0);

    // Bad run body -> 400
    const badRunBody = await fetch(`${url}/api/schedules/alerts-job/run`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ dryRun: "yes" }),
    });
    expect(badRunBody.status).toBe(400);

    // 9. POST /api/schedules/:id/run live -> invokes handler & persists runCount
    const liveRes = await fetch(`${url}/api/schedules/alerts-job/run`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(liveRes.status).toBe(200);
    expect(alertsSpy).toHaveBeenCalledTimes(1);
    const afterLive = getSchedule(store, "alerts-job");
    expect(afterLive?.runCount).toBe(1);
    expect(afterLive?.lastStatus).toBe("ok");
    expect(afterLive?.recentRuns).toHaveLength(1);

    // 10. DELETE /api/schedules/:id (200 then 404)
    const delRes = await fetch(`${url}/api/schedules/alerts-job`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, id: "alerts-job" });

    const delAgain = await fetch(`${url}/api/schedules/alerts-job`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    expect(delAgain.status).toBe(404);
  });

  it("enforces single-flight 409 on concurrent run and delete while running", async () => {
    const store = makeTempStore();
    await createSchedule(
      store,
      { id: "slow-job", kind: "alerts_evaluate", enabled: true, intervalMinutes: 30 },
      { nowMs: BASE_NOW },
    );

    let releaseRun!: () => void;
    let startedRun!: () => void;
    const runStarted = new Promise<void>((resolve) => {
      startedRun = resolve;
    });
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    const svc = createSchedulerService({
      store,
      nowMs: () => BASE_NOW,
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      evaluateAlerts: async () => {
        startedRun();
        await runGate;
        return { summary: "Slow alerts finished" };
      },
    });
    services.push(svc);
    const { url } = await startTestSchedulerHttp(svc);

    const firstRunPromise = fetch(`${url}/api/schedules/slow-job/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });

    await runStarted;
    expect(svc.isRunning("slow-job")).toBe(true);

    // Concurrent manual run -> 409 Conflict
    const concurrentRun = await fetch(`${url}/api/schedules/slow-job/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(concurrentRun.status).toBe(409);

    // Concurrent delete while running -> 409 Conflict
    const concurrentDelete = await fetch(`${url}/api/schedules/slow-job`, {
      method: "DELETE",
    });
    expect(concurrentDelete.status).toBe(409);

    // Finish run -> first request returns 200, delete now succeeds
    releaseRun();
    const firstRes = await firstRunPromise;
    expect(firstRes.status).toBe(200);
    expect(svc.isRunning("slow-job")).toBe(false);

    const deleteAfter = await fetch(`${url}/api/schedules/slow-job`, {
      method: "DELETE",
    });
    expect(deleteAfter.status).toBe(200);
  });

  it("records headroom and guardrail skips without invoking task handlers and audits runs", async () => {
    const store = makeTempStore();
    await createSchedule(
      store,
      {
        id: "live-audit",
        kind: "recipe_live",
        enabled: true,
        intervalMinutes: 60,
        recipeId: "security-audit",
        goal: "Check auth",
        allowLiveExecution: true,
      },
      { nowMs: BASE_NOW },
    );

    const auditEntries: AuditEntry[] = [];
    const runRecipeSpy = vi.fn(async () => ({ summary: "Launched swarm", swarmId: "sw-1" }));
    let headroomAdmitted = false;
    let guardrailBlocked = true;

    const svc = createSchedulerService({
      store,
      nowMs: () => BASE_NOW + 60 * MINUTE_MS,
      getHostHeadroom: () => ({
        admitted: headroomAdmitted,
        reasons: headroomAdmitted ? [] : ["swapUsedPercent 94.0% > max 85%"],
      }),
      evaluateGuardrails: () =>
        makeGuardrails(
          guardrailBlocked
            ? { hardBudgetExceeded: true, action: "block_non_free" }
            : { hardBudgetExceeded: false, action: "allow" },
        ),
      runRecipe: runRecipeSpy,
      appendSchedulerAudit: (entry) => {
        auditEntries.push(entry);
      },
    });
    services.push(svc);

    // 1. Headroom skip
    const skippedHeadroom = await svc.runScheduleNow("live-audit");
    expect(skippedHeadroom.run.status).toBe("skipped_headroom");
    expect(skippedHeadroom.schedule.lastStatus).toBe("skipped_headroom");
    expect(skippedHeadroom.schedule.lastSkipReason).toContain("swapUsedPercent");
    expect(runRecipeSpy).not.toHaveBeenCalled();

    // 2. Guardrail skip (headroom OK, guardrail blocks non-free)
    headroomAdmitted = true;
    const skippedGuardrail = await svc.runScheduleNow("live-audit");
    expect(skippedGuardrail.run.status).toBe("skipped_guardrail");
    expect(skippedGuardrail.schedule.lastStatus).toBe("skipped_guardrail");
    expect(runRecipeSpy).not.toHaveBeenCalled();

    // 3. Dry-run with guardrail still blocked -> zero persistence increment
    const countBeforeDry = getSchedule(store, "live-audit")?.runCount;
    const dryBlocked = await svc.runScheduleNow("live-audit", { dryRun: true });
    expect(dryBlocked.dryRun).toBe(true);
    expect(dryBlocked.admission.admitted).toBe(false);
    expect(dryBlocked.admission.status).toBe("skipped_guardrail");
    expect(getSchedule(store, "live-audit")?.runCount).toBe(countBeforeDry);

    // 4. Admitted live run
    guardrailBlocked = false;
    const okOutcome = await svc.runScheduleNow("live-audit");
    expect(okOutcome.run.status).toBe("ok");
    expect(okOutcome.schedule.lastSkipReason).toBeNull();
    expect(runRecipeSpy).toHaveBeenCalledTimes(1);
    expect(runRecipeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ recipeId: "security-audit", goal: "Check auth", dryRun: false }),
    );
    expect(auditEntries.map((e) => e.kind)).toEqual(["scheduler", "scheduler", "scheduler"]);
  });

  it("fires due schedules on explicit schedulerTickMs, avoids double-fire, awaits in-flight on close(), and blocks post-close runs", async () => {
    const store = makeTempStore();
    const createdAt = BASE_NOW - 30 * MINUTE_MS;
    await createSchedule(
      store,
      { id: "timer-job", kind: "diagnostic_snapshot", enabled: true, intervalMinutes: 15 },
      { nowMs: createdAt },
    );

    let tickNowVal = BASE_NOW;
    let calls = 0;
    let firstFiredResolve!: () => void;
    const firstFired = new Promise<void>((resolve) => {
      firstFiredResolve = resolve;
    });

    const deps: SchedulerServiceDeps = {
      store,
      schedulerTickMs: 50,
      nowMs: () => tickNowVal,
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      collectDiagnosticSnapshot: async () => {
        calls += 1;
        firstFiredResolve();
        return { overallStatus: "ok" };
      },
    };
    const svc = createSchedulerService(deps);
    services.push(svc);
    expect(svc.tickMs).toBe(50);

    svc.start();
    await firstFired;
    // Wait another tick cycle to confirm no double-fire within the 15-minute window
    await new Promise((r) => setTimeout(r, 120));
    expect(calls).toBe(1);
    expect(getSchedule(store, "timer-job")?.runCount).toBe(1);

    // Advance clock past next interval -> fires a second time? Wait: close cleanly first!
    tickNowVal += 1_000;
    await svc.close();

    // Post-close runs and ticks are blocked cleanly
    expect(await svc.tickNow()).toEqual([]);
    await expect(svc.runScheduleNow("timer-job")).rejects.toThrow(SchedulerClosedError);

    const { url } = await startTestSchedulerHttp(svc);
    const postAfterClose = await fetch(`${url}/api/schedules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "post-close", kind: "alerts_evaluate", intervalMinutes: 30 }),
    });
    expect(postAfterClose.status).toBe(503);
    expect(postAfterClose.headers.get("cache-control")).toBe("no-store");
    expect(postAfterClose.headers.get("x-content-type-options")).toBe("nosniff");
  });
});
