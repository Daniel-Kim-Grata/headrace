import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  type AccountRecord,
  type ArenaRunRecord,
  type CalibrationReport,
  HeadraceStore,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { renderDashboardHtml } from "../src/dashboard.js";
import {
  renderCalibrationCardHtml,
  renderCalibrationScriptJs,
  renderCalibrationStylesCss,
} from "../src/dashboardCalibration.js";
import { type RunningGateway, startGateway } from "../src/server.js";

const BASE_NOW = Date.parse("2026-12-29T19:30:00.000Z");
const DAY_MS = 86_400_000;

const tempDirs: string[] = [];
const gateways: RunningGateway[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v14-cal-gw-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (gateways.length > 0) {
    const gw = gateways.pop();
    if (gw) await gw.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeAccounts(nowMs = BASE_NOW): AccountRecord[] {
  const resetsAt = new Date(nowMs + 4 * DAY_MS).toISOString();
  const capturedAt = new Date(nowMs).toISOString();
  return [
    {
      id: "openai-1",
      label: "OpenAI Pro alice@example.com",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      models: ["gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          { kind: "weekly", remainingFraction: 0.75, windowDurationMs: 7 * DAY_MS, resetsAt },
        ],
      },
    },
    {
      id: "google-1",
      label: "Gemini Ultra",
      provider: "google",
      planName: "gemini-ultra",
      billingKind: "subscription",
      models: ["gemini-2.5-pro"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          { kind: "weekly", remainingFraction: 0.75, windowDurationMs: 7 * DAY_MS, resetsAt },
        ],
      },
    },
  ];
}

function seedArenaOutcomes(homeDir: string): void {
  const store = new HeadraceStore(homeDir);
  store.initDirs();
  const runs: ArenaRunRecord[] = Array.from({ length: 6 }, (_, i) => {
    const ts = BASE_NOW - (6 - i) * 10_000;
    const iso = new Date(ts).toISOString();
    return {
      schemaVersion: 1,
      arenaId: `gw-arena-${i}`,
      createdAt: iso,
      completedAt: iso,
      status: "completed",
      dryRun: false,
      prompt: "PRIVATE_PROMPT alice@example.com /Users/alice/repo sk-proj-1234567890abcdefghij",
      promptHash: `hash-${i}`,
      taskClass: "backend_implementation",
      preset: "balanced",
      weight: "medium",
      trustTier: "private",
      requireZeroDataRetention: false,
      plan: [],
      contestants: [
        {
          slotIndex: 0,
          accountId: "openai-1",
          accountLabel: "OpenAI Pro alice@example.com",
          provider: "openai",
          family: "openai",
          modelId: "gpt-5.4",
          billingKind: "subscription",
          status: "failed",
          error: "FAILED /Users/alice/secret",
          startedAt: iso,
          completedAt: iso,
          durationMs: 2800,
          ttftMs: 200,
          queueWaitMs: 0,
          streamingNative: true,
          tokensPerSec: 20,
          usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 },
          estimatedApiEquivalentUsd: 0.01,
          estimatedAvoidedPaygUsd: 0.01,
          quotaImpact: {
            beforeRemainingPercent: 76,
            afterRemainingPercent: 75,
            deltaPercent: -1,
            spilloverUrgency: 0.5,
            paceRatio: 1,
            rescuedSpillover: false,
            billingKind: "subscription",
          },
        },
        {
          slotIndex: 1,
          accountId: "google-1",
          accountLabel: "Gemini Ultra",
          provider: "google",
          family: "google",
          modelId: "gemini-2.5-pro",
          billingKind: "subscription",
          status: "completed",
          output: "PRIVATE_OUTPUT sk-ant-1234567890abcdefghij",
          startedAt: iso,
          completedAt: iso,
          durationMs: 1100 + i * 50,
          ttftMs: 120,
          queueWaitMs: 0,
          streamingNative: true,
          tokensPerSec: 65,
          usage: { promptTokens: 400, completionTokens: 400, totalTokens: 800 },
          estimatedApiEquivalentUsd: 0.01,
          estimatedAvoidedPaygUsd: 0.01,
          quotaImpact: {
            beforeRemainingPercent: 76,
            afterRemainingPercent: 75,
            deltaPercent: -1,
            spilloverUrgency: 0.5,
            paceRatio: 1,
            rescuedSpillover: false,
            billingKind: "subscription",
          },
        },
      ],
      judge: {
        status: "completed",
        judgeCrossFamily: true,
        blindOrder: [],
        scores: [
          {
            label: "A",
            contestantIndex: 0,
            accountId: "openai-1",
            modelId: "gpt-5.4",
            accuracy: 0,
            completeness: 0,
            clarity: 0,
            conciseness: 0,
            overallScore: 0,
            rationale: "LEAKY_RATIONALE alice@example.com",
          },
          {
            label: "B",
            contestantIndex: 1,
            accountId: "google-1",
            modelId: "gemini-2.5-pro",
            accuracy: 10,
            completeness: 10,
            clarity: 10,
            conciseness: 9,
            overallScore: 9.8,
            rationale: "LEAKY_RATIONALE /Users/alice",
          },
        ],
        winnerContestantIndex: 1,
        verdictSummary: "LEAKY_SUMMARY",
      },
      winners: {},
      advisories: [],
      totalDurationMs: 2800,
      totalEstimatedApiEquivalentUsd: 0.02,
      totalEstimatedAvoidedPaygUsd: 0.02,
    };
  });
  fs.writeFileSync(
    store.arenasPath,
    JSON.stringify(
      { schemaVersion: 1, updatedAt: new Date(BASE_NOW).toISOString(), runs },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

describe("v1.4.0 Pillar 2 — Gateway /api/calibration & Cockpit Panel", () => {
  it("enforces Bearer auth, fail-closed 403 admin guards, 400 validation, 405 method guard, zero-PII, and live /api/route/explain shift", async () => {
    const authToken = "hr_v14_cal_auth_secret_11111";
    const adminToken = "hr_v14_cal_admin_secret_22222";

    // 1. cli_only mode (authToken without adminToken): GET works with Bearer, all POSTs fail closed with 403
    const cliOnlyHome = makeTempHome();
    seedArenaOutcomes(cliOnlyHome);
    const cliOnlyGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: cliOnlyHome,
      accounts: makeAccounts(),
      authToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(cliOnlyGw);

    expect((await fetch(`${cliOnlyGw.url}/api/calibration`)).status).toBe(401);

    const cliGetRes = await fetch(`${cliOnlyGw.url}/api/calibration`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(cliGetRes.status).toBe(200);
    const cliReport = (await cliGetRes.json()) as CalibrationReport;
    expect(cliReport.summary.arenaRunsScanned).toBe(6);
    expect(cliReport.entries).toHaveLength(2);
    const cliRaw = JSON.stringify(cliReport);
    expect(cliRaw).not.toContain("alice@example.com");
    expect(cliRaw).not.toContain("/Users/alice");
    expect(cliRaw).not.toContain("PRIVATE_PROMPT");
    expect(cliRaw).not.toContain("sk-proj-");

    for (const ep of ["/api/calibration", "/api/calibration/apply", "/api/calibration/reset"]) {
      const blocked = await fetch(`${cliOnlyGw.url}${ep}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(blocked.status, `cli_only must block POST ${ep} with 403`).toBe(403);
    }

    // 2. admin_token mode
    const adminHome = makeTempHome();
    seedArenaOutcomes(adminHome);
    const adminGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: adminHome,
      accounts: makeAccounts(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    gateways.push(adminGw);

    // Invalid query params -> 400
    for (const badQs of [
      "?minSamples=0",
      "?minSamples=101",
      "?minSamples=abc",
      "?minSamples=3&minSamples=5",
      "?windowDays=0",
      "?windowDays=400",
      "?taskClass=invalid_class",
      "?model=alice@example.com",
      "?model=/Users/alice/foo",
      "?model=gpt-5.4&modelId=gemini-2.5-pro",
    ]) {
      const badGet = await fetch(`${adminGw.url}/api/calibration${badQs}`, {
        headers: { authorization: `Bearer ${authToken}` },
      });
      expect(badGet.status, `expected 400 for GET ${badQs}`).toBe(400);
    }

    // Fail-closed 403 BEFORE body parsing when missing or wrong admin token
    const noAdminPlain = await fetch(`${adminGw.url}/api/calibration/apply`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "content-type": "text/plain",
      },
      body: "not json at all",
    });
    expect(noAdminPlain.status).toBe(403);

    const wrongAdmin = await fetch(`${adminGw.url}/api/calibration/reset`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": "wrong-admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(wrongAdmin.status).toBe(403);

    // Unsupported HTTP methods -> 405
    expect(
      (
        await fetch(`${adminGw.url}/api/calibration`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${authToken}` },
        })
      ).status,
    ).toBe(405);
    expect(
      (
        await fetch(`${adminGw.url}/api/calibration/apply`, {
          method: "GET",
          headers: { authorization: `Bearer ${authToken}` },
        })
      ).status,
    ).toBe(405);
    expect(
      (
        await fetch(`${adminGw.url}/api/calibration/reset`, {
          method: "PUT",
          headers: { authorization: `Bearer ${authToken}` },
        })
      ).status,
    ).toBe(405);

    // Strict body validation -> 400 on unknown, prototype, and host path keys
    const badBodies = [
      '{"unknownKey": true}',
      '{"__proto__": {"polluted": true}}',
      '{"constructor": {}}',
      '{"cwd": "/Users/alice"}',
      '{"home": "/Users/alice"}',
      '{"path": "/etc/passwd"}',
      '{"workspacePath": "/tmp/ws"}',
      '{"action": "drop_table"}',
      '{"mode": "overwrite"}',
      '{"dryRun": "yes"}',
      '{"minSamples": 0}',
      '{"windowDays": 999}',
      '{"modelId": "alice@example.com"}',
      '{"taskClass": "bogus"}',
    ];
    for (const rawBody of badBodies) {
      const badPost = await fetch(`${adminGw.url}/api/calibration`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
          "content-type": "application/json",
        },
        body: rawBody,
      });
      expect(badPost.status, `expected 400 for POST body ${rawBody}`).toBe(400);
    }

    // Baseline /api/route/explain picks gpt-5.4
    const explainBefore = (await (
      await fetch(`${adminGw.url}/api/route/explain`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          promptSummary: "Implement handler",
          taskClass: "backend_implementation",
          preset: "quality_first",
        }),
      })
    ).json()) as { selected?: { modelId?: string } };
    expect(explainBefore.selected?.modelId).toBe("gpt-5.4");

    // Preview does not persist overrides
    const previewRes = await fetch(`${adminGw.url}/api/calibration`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "preview", mode: "merge" }),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as {
      applied: boolean;
      dryRun: boolean;
      appliedCount: number;
    };
    expect(previewBody.applied).toBe(false);
    expect(previewBody.dryRun).toBe(true);
    expect(previewBody.appliedCount).toBe(2);
    expect(new HeadraceStore(adminHome).loadObservations()).toHaveLength(0);

    // Apply via POST /api/calibration/apply persists overrides and shifts /api/route/explain winner
    const applyRes = await fetch(`${adminGw.url}/api/calibration/apply`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ mode: "merge", minSamples: 3, windowDays: 30 }),
    });
    expect(applyRes.status).toBe(200);
    const applyBody = (await applyRes.json()) as {
      action: string;
      applied: boolean;
      appliedCount: number;
      report: CalibrationReport;
    };
    expect(applyBody.action).toBe("apply");
    expect(applyBody.applied).toBe(true);
    expect(applyBody.appliedCount).toBe(2);
    expect(applyBody.report.summary.proposedUpdates).toBe(0);
    expect(applyBody.report.summary.appliedOverridesCount).toBe(2);

    const explainAfter = (await (
      await fetch(`${adminGw.url}/api/route/explain`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          promptSummary: "Implement handler",
          taskClass: "backend_implementation",
          preset: "quality_first",
        }),
      })
    ).json()) as { selected?: { modelId?: string } };
    expect(explainAfter.selected?.modelId).toBe("gemini-2.5-pro");

    // Reset via POST /api/calibration/reset restores baseline gpt-5.4 winner
    const resetRes = await fetch(`${adminGw.url}/api/calibration/reset`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {
      action: string;
      removedCount: number;
      remainingCount: number;
      report: CalibrationReport;
    };
    expect(resetBody.action).toBe("reset");
    expect(resetBody.removedCount).toBe(2);
    expect(resetBody.remainingCount).toBe(0);
    expect(resetBody.report.summary.appliedOverridesCount).toBe(0);

    const explainRestored = (await (
      await fetch(`${adminGw.url}/api/route/explain`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          promptSummary: "Implement handler",
          taskClass: "backend_implementation",
          preset: "quality_first",
        }),
      })
    ).json()) as { selected?: { modelId?: string } };
    expect(explainRestored.selected?.modelId).toBe("gpt-5.4");
  });

  it("enforces zero-XSS & node:vm invariants on dashboardCalibration and exercises render, filter, apply, reset, triggerRouteRefresh, and Lock wipe", async () => {
    const dashboardHtml = renderDashboardHtml();
    const calHtml = renderCalibrationCardHtml();
    const calCss = renderCalibrationStylesCss();
    const calJs = renderCalibrationScriptJs();

    expect(calHtml).toContain('id="calibration-card"');
    expect(calHtml).toContain('id="cal-apply-btn"');
    expect(calHtml).toContain('id="cal-reset-btn"');
    expect(calCss).toContain(".cal-table");
    expect(calJs).toContain("__headraceCalibrationUi");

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
      "querySelectorAll",
      "classList",
    ]) {
      expect(calHtml).not.toContain(forbidden);
      expect(calCss).not.toContain(forbidden);
      expect(calJs).not.toContain(forbidden);
      expect(dashboardHtml).not.toContain(forbidden);
    }
    expect(calJs).not.toMatch(/\beval\s*\(/);
    expect(dashboardHtml).not.toMatch(/\beval\s*\(/);

    const inlineScript = dashboardHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(inlineScript).toBeTruthy();
    expect(
      () => new vm.Script(inlineScript, { filename: "v14-cockpit-calibration.js" }),
    ).not.toThrow();

    interface MockEl {
      id: string;
      tag: string;
      tagName: string;
      className: string;
      title: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      style: Record<string, string>;
      attrs: Record<string, string>;
      options: MockEl[];
      children: MockEl[];
      listeners: Record<string, Array<(ev?: unknown) => void>>;
      setAttribute: (k: string, v: string) => void;
      append: (...nodes: MockEl[]) => void;
      replaceChildren: (...nodes: MockEl[]) => void;
      addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
      scrollIntoView: () => void;
      focus: () => void;
    }

    const elements = new Map<string, MockEl>();
    const makeEl = (tag = "div", id = ""): MockEl => {
      const node: MockEl = {
        id,
        tag,
        tagName: tag.toUpperCase(),
        className: "",
        title: "",
        value:
          id === "cal-min-samples-select"
            ? "3"
            : id === "cal-window-days-select"
              ? "30"
              : id === "history-days-select"
                ? "7"
                : "",
        checked: false,
        disabled: false,
        textContent: "",
        style: {},
        attrs: {},
        options: [],
        children: [],
        listeners: {},
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
          if (k === "class") this.className = v;
        },
        append(...nodes: MockEl[]) {
          for (const n of nodes) {
            this.children.push(n);
            this.options.push(n);
            if (n.id) elements.set(n.id, n);
          }
        },
        replaceChildren(...nodes: MockEl[]) {
          this.children.length = 0;
          this.options.length = 0;
          this.append(...nodes);
        },
        addEventListener(ev: string, fn: (e?: unknown) => void) {
          this.listeners[ev] ??= [];
          this.listeners[ev].push(fn);
        },
        scrollIntoView() {},
        focus() {},
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);

    let currentAdminMode: "open_loopback" | "cli_only" = "open_loopback";
    let routeExplainCalls = 0;
    const calGetUrls: string[] = [];
    const calPostCalls: Array<{ url: string; body: unknown }> = [];
    let holdNextCalGet = false;
    const heldCalGets: Array<() => void> = [];
    let holdNextCalPost = false;
    const heldCalPosts: Array<() => void> = [];
    let nextCalGetStatus = 200;
    let nextCalPostStatus = 200;

    let sampleReport: CalibrationReport = {
      schemaVersion: 1,
      generatedAt: new Date(BASE_NOW).toISOString(),
      minSamples: 3,
      windowDays: 30,
      entries: [
        {
          modelId: "gemini-2.5-pro",
          taskClass: "backend_implementation",
          totalSamples: 6,
          effectiveTrials: 6,
          effectiveSuccesses: 5.88,
          empiricalSuccessRate: 0.98,
          arenaWinRate: 1,
          failureRate: 0,
          latencySamples: 6,
          avgLatencyMs: 1225,
          p50LatencyMs: 1225,
          p95LatencyMs: 1340,
          avgTokensPerTask: 800,
          priorScore: 0.88,
          currentScore: 0.88,
          calibratedScore: 0.9229,
          qualityDelta: 0.0429,
          deltaFromCurrent: 0.0429,
          eligible: true,
          alreadyApplied: false,
          lastObservedAt: new Date(BASE_NOW).toISOString(),
          sources: {
            arenaTrials: 6,
            arenaJudgedTrials: 6,
            arenaWins: 6,
            arenaAvgJudgeScore: 9.8,
            swarmTrials: 0,
            swarmSuccesses: 0,
            swarmFailures: 0,
            ledgerCompletions: 0,
          },
        },
      ],
      proposedObservations: [
        {
          modelId: "gemini-2.5-pro",
          taskClass: "backend_implementation",
          trials: 6,
          successes: 5.88,
          updatedAt: new Date(BASE_NOW).toISOString(),
          avgLatencyMs: 1225,
          avgTokensPerTask: 800,
        },
      ],
      summary: {
        totalPairs: 1,
        eligiblePairs: 1,
        proposedUpdates: 1,
        appliedOverridesCount: 0,
        arenaRunsScanned: 6,
        swarmRunsScanned: 0,
        ledgerEntriesScanned: 0,
        largestPositiveDelta: {
          modelId: "gemini-2.5-pro",
          taskClass: "backend_implementation",
          qualityDelta: 0.0429,
        },
        largestNegativeDelta: null,
      },
    };

    const mockFetch = async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pool/status") {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            summary: {
              totalAccounts: 2,
              healthyAccounts: 2,
              throttledAccounts: 0,
              authExpiredAccounts: 0,
              urgentDrainAccounts: [],
            },
            authDiagnostics: [],
            accounts: [],
            hive: { activeBlackboardCount: 0, activeMemoryCount: 0, workspaces: [] },
            poolAdminMode: currentAdminMode,
          }),
        };
      }
      if (url === "/api/route/explain") {
        routeExplainCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            explanation: "Routed",
            selected: null,
            rankedCandidates: [],
            disqualified: [],
          }),
        };
      }
      if (url === "/api/compose") {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            packId: "default",
            packName: "Default",
            inventory: { hasCrossFamilyDiversity: false },
            nodes: [],
          }),
        };
      }
      if (url.startsWith("/api/calibration/apply")) {
        const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calPostCalls.push({ url, body: parsedBody });
        const buildApplyResp = () => {
          if (nextCalPostStatus === 401) {
            nextCalPostStatus = 200;
            return {
              ok: false,
              status: 401,
              headers: new Headers(),
              json: async () => ({ error: "Unauthorized" }),
            };
          }
          sampleReport = {
            ...sampleReport,
            entries: sampleReport.entries.map((e) => ({
              ...e,
              currentScore: e.calibratedScore,
              deltaFromCurrent: 0,
              alreadyApplied: true,
            })),
            summary: {
              ...sampleReport.summary,
              proposedUpdates: 0,
              appliedOverridesCount: 1,
            },
          };
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
              action: "apply",
              applied: true,
              dryRun: false,
              mode: "merge",
              appliedCount: 1,
              totalObservationsCount: 1,
              report: sampleReport,
            }),
          };
        };
        if (holdNextCalPost) {
          holdNextCalPost = false;
          return new Promise((resolve) => {
            heldCalPosts.push(() => resolve(buildApplyResp()));
          });
        }
        return buildApplyResp();
      }
      if (url.startsWith("/api/calibration/reset")) {
        const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calPostCalls.push({ url, body: parsedBody });
        const buildResetResp = () => {
          if (nextCalPostStatus === 401) {
            nextCalPostStatus = 200;
            return {
              ok: false,
              status: 401,
              headers: new Headers(),
              json: async () => ({ error: "Unauthorized" }),
            };
          }
          sampleReport = {
            ...sampleReport,
            entries: sampleReport.entries.map((e) => ({
              ...e,
              currentScore: e.priorScore,
              deltaFromCurrent: e.qualityDelta,
              alreadyApplied: false,
            })),
            summary: {
              ...sampleReport.summary,
              proposedUpdates: 1,
              appliedOverridesCount: 0,
            },
          };
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
              action: "reset",
              removedCount: 1,
              remainingCount: 0,
              resetAt: new Date(BASE_NOW).toISOString(),
              report: sampleReport,
            }),
          };
        };
        if (holdNextCalPost) {
          holdNextCalPost = false;
          return new Promise((resolve) => {
            heldCalPosts.push(() => resolve(buildResetResp()));
          });
        }
        return buildResetResp();
      }
      if (url.startsWith("/api/calibration")) {
        calGetUrls.push(url);
        if (nextCalGetStatus === 401) {
          nextCalGetStatus = 200;
          return {
            ok: false,
            status: 401,
            headers: new Headers(),
            json: async () => ({ error: "Unauthorized" }),
          };
        }
        if (holdNextCalGet) {
          holdNextCalGet = false;
          return new Promise((resolve) => {
            heldCalGets.push(() =>
              resolve({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                  ...sampleReport,
                  summary: { ...sampleReport.summary, appliedOverridesCount: 99 },
                }),
              }),
            );
          });
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => sampleReport,
        };
      }
      if (url.startsWith("/api/alerts/events")) {
        return { ok: false, status: 503, headers: new Headers() };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({}),
      };
    };

    const sandbox: Record<string, unknown> = {
      console,
      URL,
      URLSearchParams,
      Headers,
      AbortController,
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => {},
      fetch: mockFetch,
      location: { origin: "http://127.0.0.1:8787" },
      window: {
        location: { origin: "http://127.0.0.1:8787" },
        addEventListener: () => {},
      },
      navigator: { clipboard: { writeText: async () => {} } },
      document: {
        getElementById: getEl,
        createElement: (tag: string) => makeEl(tag),
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        addEventListener: () => {},
      },
    };
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(inlineScript, ctx);
    await new Promise((r) => setTimeout(r, 30));

    const calUi = sandbox.__headraceCalibrationUi as {
      loadCalibration: () => Promise<boolean>;
      clearCalibrationView: () => void;
      syncAdminState: () => void;
      applyCalibration: () => Promise<boolean>;
      resetCalibration: () => Promise<boolean>;
    };
    expect(calUi).toBeDefined();
    expect(getEl("cal-kpi-scanned").textContent).toBe("6");
    expect(getEl("cal-kpi-ready").textContent).toBe("1/1");
    expect(getEl("cal-kpi-max-delta").textContent).toBe("+0.0429");
    expect(getEl("cal-table-wrap").children).toHaveLength(1);
    expect(getEl("cal-apply-btn").disabled).toBe(false);

    // Filter change triggers new GET /api/calibration?minSamples=5&windowDays=30&taskClass=backend_implementation
    getEl("cal-task-class-select").value = "backend_implementation";
    getEl("cal-min-samples-select").value = "5";
    getEl("cal-task-class-select").listeners.change?.[0]?.();
    await new Promise((r) => setTimeout(r, 15));
    expect(calGetUrls.at(-1)).toContain("taskClass=backend_implementation");
    expect(calGetUrls.at(-1)).toContain("minSamples=5");

    // Apply triggers POST /api/calibration/apply AND calls triggerRouteRefresh -> /api/route/explain
    const routeBeforeApply = routeExplainCalls;
    expect(await calUi.applyCalibration()).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(calPostCalls[0]?.url).toBe("/api/calibration/apply");
    expect(getEl("cal-kpi-overrides").textContent).toBe("1");
    expect(routeExplainCalls).toBeGreaterThan(routeBeforeApply);

    // Reset triggers POST /api/calibration/reset AND calls triggerRouteRefresh
    const routeBeforeReset = routeExplainCalls;
    expect(await calUi.resetCalibration()).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(calPostCalls[1]?.url).toBe("/api/calibration/reset");
    expect(getEl("cal-kpi-overrides").textContent).toBe("0");
    expect(routeExplainCalls).toBeGreaterThan(routeBeforeReset);

    // Concurrent loadCalibration() (simulating `r` refresh or filter change during in-flight POST)
    // must NOT cancel applyCalibration() or skip triggerRouteRefresh(), and selects must stay disabled while busy
    holdNextCalPost = true;
    const getsBeforeConcurrentApply = calGetUrls.length;
    const routeBeforeConcurrentApply = routeExplainCalls;
    const inFlightApply = calUi.applyCalibration();
    expect(getEl("cal-apply-btn").disabled).toBe(true);
    expect(getEl("cal-reset-btn").disabled).toBe(true);
    expect(getEl("cal-refresh-btn").disabled).toBe(true);
    expect(getEl("cal-task-class-select").disabled).toBe(true);
    expect(getEl("cal-min-samples-select").disabled).toBe(true);
    expect(getEl("cal-window-days-select").disabled).toBe(true);

    // Concurrent refresh during POST defers instead of firing a competing GET or cancelling the mutation
    expect(await calUi.loadCalibration()).toBe(false);
    expect(calGetUrls.length).toBe(getsBeforeConcurrentApply);

    heldCalPosts.shift()?.();
    expect(await inFlightApply).toBe(true);
    expect(getEl("cal-kpi-overrides").textContent).toBe("1");
    expect(getEl("cal-status-out").textContent).toContain("Applied empirical calibration");
    expect(routeExplainCalls).toBeGreaterThan(routeBeforeConcurrentApply);
    expect(getEl("cal-apply-btn").disabled).toBe(false);
    expect(getEl("cal-reset-btn").disabled).toBe(false);
    expect(getEl("cal-refresh-btn").disabled).toBe(false);
    expect(getEl("cal-task-class-select").disabled).toBe(false);
    expect(getEl("cal-min-samples-select").disabled).toBe(false);
    expect(getEl("cal-window-days-select").disabled).toBe(false);

    // Deferred reload executes after apply clears calActionBusy, preserving committed report & status
    await new Promise((r) => setTimeout(r, 15));
    expect(calGetUrls.length).toBe(getsBeforeConcurrentApply + 1);
    expect(getEl("cal-kpi-overrides").textContent).toBe("1");
    expect(getEl("cal-status-out").textContent).toContain("Applied empirical calibration");

    // Same concurrency guard for resetCalibration() + concurrent loadCalibration()
    holdNextCalPost = true;
    const getsBeforeConcurrentReset = calGetUrls.length;
    const routeBeforeConcurrentReset = routeExplainCalls;
    const inFlightReset = calUi.resetCalibration();
    expect(getEl("cal-task-class-select").disabled).toBe(true);
    expect(await calUi.loadCalibration()).toBe(false);
    expect(calGetUrls.length).toBe(getsBeforeConcurrentReset);
    heldCalPosts.shift()?.();
    expect(await inFlightReset).toBe(true);
    expect(getEl("cal-kpi-overrides").textContent).toBe("0");
    expect(getEl("cal-status-out").textContent).toContain("Reset calibration overrides");
    expect(routeExplainCalls).toBeGreaterThan(routeBeforeConcurrentReset);
    await new Promise((r) => setTimeout(r, 15));
    expect(calGetUrls.length).toBe(getsBeforeConcurrentReset + 1);
    expect(getEl("cal-task-class-select").disabled).toBe(false);

    // HTTP 401 on GET /api/calibration triggers handleAuthExpired and leaves #calibration-card cleared
    nextCalGetStatus = 401;
    expect(await calUi.loadCalibration()).toBe(false);
    expect(getEl("auth-banner").style.display).toBe("block");
    expect(getEl("auth-banner-msg").textContent).toContain("HTTP 401");
    expect(getEl("cal-status-badge").textContent).toBe("locked");
    expect(getEl("cal-kpi-scanned").textContent).toBe("—");
    expect(getEl("cal-kpi-ready").textContent).toBe("—");
    expect(getEl("cal-kpi-overrides").textContent).toBe("—");
    expect(getEl("cal-kpi-max-delta").textContent).toBe("—");
    expect(getEl("cal-table-wrap").children).toHaveLength(0);
    expect(getEl("cal-admin-note").style.display).toBe("none");
    expect(getEl("cal-status-out").textContent).toBe("");
    expect(getEl("cal-status-out").style.display).toBe("none");
    expect(getEl("cal-apply-btn").disabled).toBe(true);
    expect(getEl("cal-reset-btn").disabled).toBe(true);

    // Re-unlock into open_loopback and verify HTTP 401 on POST /api/calibration/apply calls
    // handleAuthExpired, clears #calibration-card, re-enables selects, and skips deferred reload
    currentAdminMode = "open_loopback";
    getEl("auth-token-input").value = "hr_test_reunlock_token";
    getEl("auth-unlock-btn").listeners.click?.[0]?.();
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("cal-apply-btn").disabled).toBe(false);

    holdNextCalPost = true;
    nextCalPostStatus = 401;
    const getsBefore401Apply = calGetUrls.length;
    const apply401Promise = calUi.applyCalibration();
    expect(await calUi.loadCalibration()).toBe(false);
    heldCalPosts.shift()?.();
    expect(await apply401Promise).toBe(false);
    await new Promise((r) => setTimeout(r, 15));
    expect(calGetUrls.length).toBe(getsBefore401Apply);
    expect(getEl("auth-banner").style.display).toBe("block");
    expect(getEl("auth-banner-msg").textContent).toContain("HTTP 401");
    expect(getEl("cal-status-badge").textContent).toBe("locked");
    expect(getEl("cal-table-wrap").children).toHaveLength(0);
    expect(getEl("cal-admin-note").style.display).toBe("none");
    expect(getEl("cal-status-out").textContent).toBe("");
    expect(getEl("cal-status-out").style.display).toBe("none");
    expect(getEl("cal-apply-btn").disabled).toBe(true);
    expect(getEl("cal-reset-btn").disabled).toBe(true);
    expect(getEl("cal-task-class-select").disabled).toBe(false);
    expect(getEl("cal-min-samples-select").disabled).toBe(false);
    expect(getEl("cal-window-days-select").disabled).toBe(false);

    // Lock / clearCalibrationView wipes DOM, disables buttons, and discards stale in-flight GET
    currentAdminMode = "open_loopback";
    getEl("auth-token-input").value = "hr_test_reunlock_token_2";
    getEl("auth-unlock-btn").listeners.click?.[0]?.();
    await new Promise((r) => setTimeout(r, 30));
    holdNextCalGet = true;
    const staleReq = calUi.loadCalibration();
    calUi.clearCalibrationView();
    expect(getEl("cal-status-badge").textContent).toBe("locked");
    expect(getEl("cal-table-wrap").children).toHaveLength(0);
    expect(getEl("cal-apply-btn").disabled).toBe(true);
    expect(getEl("cal-reset-btn").disabled).toBe(true);
    heldCalGets.shift()?.();
    expect(await staleReq).toBe(false);
    expect(getEl("cal-kpi-overrides").textContent).toBe("—");

    // cli_only read-only gating disables Apply & Reset cleanly, shows cli_only note, and blocks POSTs
    currentAdminMode = "cli_only";
    getEl("auth-token-input").value = "hr_test_cli_only_token";
    getEl("auth-unlock-btn").listeners.click?.[0]?.();
    await new Promise((r) => setTimeout(r, 30));
    expect(getEl("cal-admin-note").style.display).toBe("block");
    expect(getEl("cal-admin-note").textContent).toContain("cli_only");
    expect(getEl("cal-apply-btn").disabled).toBe(true);
    expect(getEl("cal-reset-btn").disabled).toBe(true);
    const postsBeforeCliOnly = calPostCalls.length;
    expect(await calUi.applyCalibration()).toBe(false);
    expect(await calUi.resetCalibration()).toBe(false);
    expect(calPostCalls.length).toBe(postsBeforeCliOnly);
    expect(getEl("cal-status-out").textContent).toMatch(/Admin authorization required/i);
  });
});
