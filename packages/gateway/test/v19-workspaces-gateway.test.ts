import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  type LocalTelemetrySnapshot,
  type WorkspaceHandoffDossier,
  type WorkspacesReport,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type WorkspaceDetailResponse,
  type WorkspacesHttpHelpers,
  type WorkspacesService,
  createWorkspacesService,
} from "../src/workspacesService.js";

const BASE_NOW = Date.parse("2026-12-29T22:15:00.000Z");
const HOUR_MS = 3_600_000;
const TEST_HOME = "/Users/alice";

const SYNTH_HR_KEY = ["hr", "secret", "key9988"].join("_");
const SYNTH_SK_KEY = ["sk", "live", "secret9988"].join("_");
const SYNTH_HEX40 = "deadbeef".repeat(5);
const SYNTH_UUID = ["123e4567", "e89b", "12d3", "a456", "426614174000"].join("-");
const SYNTH_PREFIX_AIZA = `prefix${["AIza", "SyAbc", "12345"].join("")}`;
const SYNTH_PREFIX_HRGW = `prefix${["hrgw", "tok", "12345"].join("_")}`;
const SYNTH_PREFIX_GLPAT = `prefix${["glpat", "tok", "12345"].join("-")}`;
const SYNTH_PREFIX_HEX32 = `g${"ab12cd34".repeat(4)}`;
const SYNTH_SUB_ID = ["sub", "12345678"].join("_");

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v19-workspaces-gw-"));
  tempDirs.push(dir);
  return dir;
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

function makePool(nowMs = BASE_NOW): AccountRecord[] {
  const iso = new Date(nowMs).toISOString();
  return [
    {
      id: "claude-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      models: ["claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso,
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.82,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: new Date(nowMs + 48 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
  ];
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function startTestServer(service: WorkspacesService): Promise<{ baseUrl: string }> {
  const helpers: WorkspacesHttpHelpers = { sendJson };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await service.handleHttpRequest(req, res, url, helpers);
    if (!handled) {
      sendJson(res, 404, { error: "Unmatched route" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind test HTTP server");
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}` };
}

function rawHttpRequest(
  baseUrl: string,
  rawPath: string,
  method = "GET",
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const parsed = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: rawPath,
        method,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function seedFixture() {
  const store = new HeadraceStore(makeTempHome());
  const hiveStore = new HiveMemoryStore(store);
  const coordStore = new HiveCoordinationStore(store);

  await hiveStore.post(
    {
      workspaceId: "headrace-a1b2c3d4",
      kind: "decision",
      title: "Gateway routes enforce strict allowlists",
      summary: "Reject bare question marks and mask secret query keys.",
      relatedFiles: ["packages/gateway/src/workspacesService.ts"],
      trustTier: "private",
      verificationStatus: "verified",
      provenance: { origin: "human" },
    },
    BASE_NOW - 10 * 60_000,
  );
  await hiveStore.post(
    {
      workspaceId: "headrace-a1b2c3d4",
      kind: "fact",
      title: "REGULATED_GW_CANARY_SECRET",
      summary: "REGULATED_GW_BODY_SECRET",
      trustTier: "regulated",
      requireZeroDataRetention: true,
      provenance: { origin: "human" },
    },
    BASE_NOW - 5 * 60_000,
  );
  await hiveStore.post(
    {
      workspaceId: "headrace-a1b2c3d4",
      kind: "fact",
      title: "QUARANTINED_GW_CANARY",
      summary: "QUARANTINED_GW_BODY",
      trustTier: "private",
      provenance: { origin: "sandbox", agentId: "rogue-box" },
    },
    BASE_NOW - 5 * 60_000,
  );
  await hiveStore.post(
    {
      workspaceId: "hiddenreg-cafebabe",
      kind: "fact",
      title: "HIDDEN_REGULATED_ONLY_CANARY",
      summary: "Must return 404",
      trustTier: "regulated",
      provenance: { origin: "human" },
    },
    BASE_NOW - 5 * 60_000,
  );
  await coordStore.claimLease(
    {
      workspaceId: "headrace-a1b2c3d4",
      agentId: "claude-agent",
      scopePaths: ["packages/core/src/workspaces.ts"],
      intent: "Build core workspaces module",
      trustTier: "private",
    },
    BASE_NOW - 3 * 60_000,
  );
  await hiveStore.post(
    {
      workspaceId: "acme-web-11223344",
      kind: "architecture_invariant",
      title: "Pure DOM rendering",
      summary: "Never touch innerHTML in cockpit views.",
      relatedFiles: ["src/ui.ts"],
      trustTier: "private",
      verificationStatus: "verified",
      provenance: { origin: "human" },
    },
    BASE_NOW - 15 * 60_000,
  );

  const telemetry: LocalTelemetrySnapshot = {
    capturedAt: new Date(BASE_NOW).toISOString(),
    providers: [],
    activeSessions: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        sessionId: "claude-gw-1",
        cwd: "/Users/alice/projects/headrace",
        model: "claude-opus-4-6",
        status: "active",
        updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
        source: "claude-code",
      },
    ],
    stalledSessions: [],
    usageByModel: [],
    usageByRepo: [
      {
        repo: "headrace",
        inputTokens: 50_000,
        outputTokens: 10_000,
        cacheReadTokens: 150_000,
        cacheCreationTokens: 0,
        totalTokens: 210_000,
        estimatedCostUsd: 1.25,
        turns: 20,
        sessions: 2,
        activeSessions: 1,
        stalledSessions: 0,
        providers: ["anthropic"],
        topModels: ["claude-opus-4-6"],
        byProvider: [],
      },
    ],
    totalEstimatedCostUsd: 1.25,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };

  const service = createWorkspacesService({
    store,
    hiveStore,
    coordStore,
    getAccounts: () => makePool(),
    getLocalTelemetry: async () => telemetry,
    homeDir: TEST_HOME,
    radarScanRoots: [],
    antigravityBrainRoots: [],
    nowMs: () => BASE_NOW,
  });

  return { service, store, hiveStore, coordStore };
}

describe("v1.9.0 workspaces gateway HTTP service", () => {
  it("serves GET /api/workspaces, GET /api/workspaces/:repo, and GET /api/workspaces/:repo/handoff (json & markdown) with safe headers", async () => {
    const { service } = await seedFixture();
    const { baseUrl } = await startTestServer(service);

    // 1. List with defaults
    const listRes = await rawHttpRequest(baseUrl, "/api/workspaces");
    expect(listRes.status).toBe(200);
    expect(listRes.headers["cache-control"]).toBe("no-store");
    expect(listRes.headers["x-content-type-options"]).toBe("nosniff");
    const listJson = JSON.parse(listRes.body) as WorkspacesReport;
    expect(listJson.schemaVersion).toBe(1);
    expect(listJson.hours).toBe(24);
    expect(listJson.limit).toBe(20);
    expect(listJson.totalCount).toBe(2);
    expect(listJson.workspaces.map((w) => w.repo)).toEqual(["headrace", "acme-web"]);
    expect(listRes.body).not.toContain("REGULATED_GW_CANARY");
    expect(listRes.body).not.toContain("QUARANTINED_GW_CANARY");
    expect(listRes.body).not.toContain("hiddenreg");

    // 2. List with hours & limit
    const pagedRes = await rawHttpRequest(baseUrl, "/api/workspaces?hours=48&limit=1");
    expect(pagedRes.status).toBe(200);
    const pagedJson = JSON.parse(pagedRes.body) as WorkspacesReport;
    expect(pagedJson.hours).toBe(48);
    expect(pagedJson.limit).toBe(1);
    expect(pagedJson.totalCount).toBe(2);
    expect(pagedJson.workspaces).toHaveLength(1);
    expect(pagedJson.workspaces[0]?.repo).toBe("headrace");

    // 3. Detail GET /api/workspaces/:repo
    const detailRes = await rawHttpRequest(baseUrl, "/api/workspaces/headrace?hours=72");
    expect(detailRes.status).toBe(200);
    expect(detailRes.headers["cache-control"]).toBe("no-store");
    expect(detailRes.headers["x-content-type-options"]).toBe("nosniff");
    const detailJson = JSON.parse(detailRes.body) as WorkspaceDetailResponse;
    expect(detailJson.schemaVersion).toBe(1);
    expect(detailJson.hours).toBe(72);
    expect(detailJson.workspace.repo).toBe("headrace");
    expect(detailJson.workspace.usage.cacheHitPct).toBe(75);
    expect(detailJson.workspace.hive.blackboardCount).toBe(1);

    // 4. Handoff JSON (default)
    const handoffJsonRes = await rawHttpRequest(baseUrl, "/api/workspaces/headrace/handoff");
    expect(handoffJsonRes.status).toBe(200);
    expect(handoffJsonRes.headers["content-type"]).toContain("application/json");
    expect(handoffJsonRes.headers["cache-control"]).toBe("no-store");
    expect(handoffJsonRes.headers["x-content-type-options"]).toBe("nosniff");
    const dossier = JSON.parse(handoffJsonRes.body) as WorkspaceHandoffDossier;
    expect(dossier.schemaVersion).toBe(1);
    expect(dossier.repo).toBe("headrace");
    expect(dossier.markdown).toContain("# Workspace Handoff Dossier: headrace");
    expect(handoffJsonRes.body).not.toContain("REGULATED_GW_CANARY");
    expect(handoffJsonRes.body).not.toContain("QUARANTINED_GW_CANARY");
    expect(handoffJsonRes.body).not.toContain("alice");

    // 5. Handoff Markdown (`text/markdown; charset=utf-8`)
    const handoffMdRes = await rawHttpRequest(
      baseUrl,
      "/api/workspaces/headrace/handoff?format=markdown&hours=48",
    );
    expect(handoffMdRes.status).toBe(200);
    expect(handoffMdRes.headers["content-type"]).toBe("text/markdown; charset=utf-8");
    expect(handoffMdRes.headers["cache-control"]).toBe("no-store");
    expect(handoffMdRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(handoffMdRes.body).toContain("# Workspace Handoff Dossier: headrace");
    expect(handoffMdRes.body).toContain("Last 48h");
    expect(handoffMdRes.body).not.toContain("REGULATED_GW_CANARY");
    expect(handoffMdRes.body).not.toContain("QUARANTINED_GW_CANARY");
    expect(handoffMdRes.body).not.toContain("alice");
  });

  it("enforces strict query allowlists, bare ? rejection, key masking, and zero raw reflection on 400 errors", async () => {
    const { service } = await seedFixture();
    const { baseUrl } = await startTestServer(service);

    const badQueries: Array<{ path: string; mustNotContain?: string }> = [
      { path: "/api/workspaces?" },
      { path: "/api/workspaces/headrace?" },
      { path: "/api/workspaces/headrace/handoff?" },
      { path: "/api/workspaces?hours=24&" },
      { path: "/api/workspaces?&hours=24" },
      { path: "/api/workspaces?hours=24&&limit=5" },
      { path: "/api/workspaces?hours=%ZZ" },
      { path: "/api/workspaces?hours=24&hours=48" },
      { path: "/api/workspaces?hours=24&HOURS=48" },
      { path: "/api/workspaces?__proto__=1" },
      { path: "/api/workspaces?constructor=1" },
      { path: "/api/workspaces?prototype=1" },
      { path: "/api/workspaces?cwd=/tmp" },
      { path: "/api/workspaces?homeDir=/Users/alice", mustNotContain: "alice" },
      { path: "/api/workspaces?workspacePath=/Users/alice/headrace", mustNotContain: "alice" },
      { path: "/api/workspaces?hours=0" },
      { path: "/api/workspaces?hours=721" },
      { path: "/api/workspaces?hours=24.5" },
      { path: "/api/workspaces?limit=0" },
      { path: "/api/workspaces?limit=101" },
      { path: "/api/workspaces/headrace?limit=5" },
      { path: "/api/workspaces/headrace?format=markdown" },
      { path: "/api/workspaces/headrace/handoff?format=yaml" },
      { path: "/api/workspaces/headrace/handoff?format=JSON" },
      { path: "/api/workspaces/headrace/handoff?limit=10" },
      // Masked sensitive / secret / OS-username / UUID / 32-hex / unanchored prefixed keys!
      { path: `/api/workspaces?${SYNTH_HR_KEY}=1`, mustNotContain: SYNTH_HR_KEY },
      { path: `/api/workspaces?${SYNTH_SK_KEY}=1`, mustNotContain: SYNTH_SK_KEY },
      { path: `/api/workspaces?${SYNTH_PREFIX_AIZA}=1`, mustNotContain: SYNTH_PREFIX_AIZA },
      { path: `/api/workspaces?${SYNTH_PREFIX_HRGW}=1`, mustNotContain: SYNTH_PREFIX_HRGW },
      { path: `/api/workspaces?${SYNTH_PREFIX_GLPAT}=1`, mustNotContain: SYNTH_PREFIX_GLPAT },
      { path: `/api/workspaces?${SYNTH_PREFIX_HEX32}=1`, mustNotContain: SYNTH_PREFIX_HEX32 },
      { path: `/api/workspaces?${SYNTH_SUB_ID}=1`, mustNotContain: SYNTH_SUB_ID },
      { path: "/api/workspaces?alice=1", mustNotContain: "alice" },
      { path: `/api/workspaces?${SYNTH_UUID}=1`, mustNotContain: SYNTH_UUID },
      { path: `/api/workspaces?${SYNTH_HEX40}=1`, mustNotContain: SYNTH_HEX40 },
      { path: "/api/workspaces?api_token=1", mustNotContain: "api_token" },
    ];

    for (const tc of badQueries) {
      const res = await rawHttpRequest(baseUrl, tc.path);
      expect(res.status, `expected 400 for ${tc.path}`).toBe(400);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      if (tc.mustNotContain) {
        expect(res.body).not.toContain(tc.mustNotContain);
      }
    }

    // Bad :repo slugs -> 400 with ZERO reflection
    const badSlugs = [
      { seg: "unknown", leak: "unknown" },
      { seg: "~home", leak: "~home" },
      { seg: "%20headrace", leak: " headrace" },
      { seg: "__proto__", leak: "__proto__" },
      { seg: "alice", leak: "alice" },
      { seg: SYNTH_SK_KEY, leak: SYNTH_SK_KEY },
      { seg: SYNTH_PREFIX_AIZA, leak: SYNTH_PREFIX_AIZA },
      { seg: SYNTH_PREFIX_HRGW, leak: SYNTH_PREFIX_HRGW },
      { seg: SYNTH_PREFIX_GLPAT, leak: SYNTH_PREFIX_GLPAT },
      { seg: SYNTH_PREFIX_HEX32, leak: SYNTH_PREFIX_HEX32 },
      { seg: SYNTH_SUB_ID, leak: SYNTH_SUB_ID },
      { seg: SYNTH_UUID, leak: SYNTH_UUID },
      { seg: SYNTH_HEX40, leak: SYNTH_HEX40 },
      { seg: "foo%2Fbar", leak: "foo/bar" },
      { seg: "..%2Fetc", leak: "../etc" },
      { seg: "%ZZ", leak: "%ZZ" },
    ];

    for (const s of badSlugs) {
      for (const suffix of ["", "/handoff"]) {
        const res = await rawHttpRequest(baseUrl, `/api/workspaces/${s.seg}${suffix}`);
        expect(res.status, `expected 400 for slug ${s.seg}${suffix}`).toBe(400);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
        if (s.leak !== "unknown") {
          expect(res.body).not.toContain(s.leak);
        }
      }
    }
  });

  it("returns scrubbed 404 for unknown repos, regulated-only repos, and multi-segment paths, and 405 + Allow: GET on wrong methods", async () => {
    const { service } = await seedFixture();
    const { baseUrl } = await startTestServer(service);

    // Unknown valid repo -> 404
    const notFoundDetail = await rawHttpRequest(baseUrl, "/api/workspaces/does-not-exist");
    expect(notFoundDetail.status).toBe(404);
    expect(notFoundDetail.headers["cache-control"]).toBe("no-store");
    expect(notFoundDetail.headers["x-content-type-options"]).toBe("nosniff");

    // Regulated-only workspace -> 404 (no existence leak)
    const regOnlyRes = await rawHttpRequest(baseUrl, "/api/workspaces/hiddenreg/handoff");
    expect(regOnlyRes.status).toBe(404);
    expect(regOnlyRes.body).not.toContain("HIDDEN_REGULATED_ONLY_CANARY");

    // Multi-segment unknown paths under /api/workspaces/... -> scrubbed 404 (no reflection!)
    const multiSegPaths = [
      "/api/workspaces/",
      "/api/workspaces/headrace/unknown-action",
      "/api/workspaces/headrace/handoff/extra",
      `/api/workspaces/alice/${SYNTH_HR_KEY}/extra`,
    ];
    for (const p of multiSegPaths) {
      const res = await rawHttpRequest(baseUrl, p);
      expect(res.status, `expected 404 for ${p}`).toBe(404);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.body).not.toContain("alice");
      expect(res.body).not.toContain(SYNTH_HR_KEY);
    }

    // Wrong methods -> 405 + Allow: GET + SAFE_HEADERS
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      for (const route of [
        "/api/workspaces",
        "/api/workspaces/headrace",
        "/api/workspaces/headrace/handoff",
      ]) {
        const res = await rawHttpRequest(baseUrl, route, method);
        expect(res.status, `expected 405 for ${method} ${route}`).toBe(405);
        expect(res.headers.allow).toBe("GET");
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
      }
    }

    // Unrelated path passes through (returns false -> outer server 404)
    const otherRes = await rawHttpRequest(baseUrl, "/api/other-endpoint");
    expect(otherRes.status).toBe(404);
    expect(JSON.parse(otherRes.body)).toEqual({ error: "Unmatched route" });
  });

  it("unifies mixed-case MyApp (session + usage) with myapp-a1b2c3d4 (Hive) and serves both /api/workspaces/MyApp and /api/workspaces/myapp", async () => {
    const store = new HeadraceStore(makeTempHome());
    const hiveStore = new HiveMemoryStore(store);
    const coordStore = new HiveCoordinationStore(store);
    const wsId = "myapp-a1b2c3d4";

    await hiveStore.post(
      {
        workspaceId: wsId,
        kind: "architecture_invariant",
        title: "Mixed case route lookup",
        summary: "Both MyApp and myapp resolve the unified workspace.",
        trustTier: "private",
        verificationStatus: "verified",
        provenance: { origin: "human" },
      },
      BASE_NOW - 10 * 60_000,
    );
    await coordStore.claimLease(
      {
        workspaceId: wsId,
        agentId: "claude-myapp",
        scopePaths: ["src/index.ts"],
        intent: "Active MyApp refactor",
        trustTier: "private",
      },
      BASE_NOW - 2 * 60_000,
    );

    const telemetry: LocalTelemetrySnapshot = {
      capturedAt: new Date(BASE_NOW).toISOString(),
      providers: [],
      activeSessions: [
        {
          provider: "anthropic",
          accountLabel: "Claude Max #1",
          sessionId: "claude-myapp-gw",
          cwd: "/Users/alice/projects/MyApp",
          model: "claude-opus-4-6",
          status: "active",
          updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
          source: "claude-code",
        },
      ],
      stalledSessions: [],
      usageByModel: [],
      usageByRepo: [
        {
          repo: "MyApp",
          inputTokens: 10_000,
          outputTokens: 5_000,
          cacheReadTokens: 30_000,
          cacheCreationTokens: 0,
          totalTokens: 45_000,
          estimatedCostUsd: 0.4,
          turns: 8,
          sessions: 1,
          activeSessions: 1,
          stalledSessions: 0,
          providers: ["anthropic"],
          topModels: ["claude-opus-4-6"],
          byProvider: [],
        },
      ],
      totalEstimatedCostUsd: 0.4,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    };

    const service = createWorkspacesService({
      store,
      hiveStore,
      coordStore,
      getAccounts: () => makePool(),
      getLocalTelemetry: async () => telemetry,
      homeDir: TEST_HOME,
      radarScanRoots: [],
      antigravityBrainRoots: [],
      nowMs: () => BASE_NOW,
    });
    const { baseUrl } = await startTestServer(service);

    const listRes = await rawHttpRequest(baseUrl, "/api/workspaces");
    expect(listRes.status).toBe(200);
    const listJson = JSON.parse(listRes.body) as WorkspacesReport;
    expect(listJson.workspaces).toHaveLength(1);
    expect(listJson.workspaces[0]?.repo).toBe("MyApp");
    expect(listJson.workspaces[0]?.hive.workspaceIds).toEqual([wsId]);

    for (const slug of ["MyApp", "myapp"]) {
      const detailRes = await rawHttpRequest(baseUrl, `/api/workspaces/${slug}`);
      expect(detailRes.status, `detail status for ${slug}`).toBe(200);
      const detail = JSON.parse(detailRes.body) as WorkspaceDetailResponse;
      expect(detail.workspace.repo).toBe("MyApp");
      expect(detail.workspace.hive.workspaceIds).toEqual([wsId]);
      expect(detail.workspace.hive.memoryCount).toBe(1);
      expect(detail.workspace.hive.activeClaimCount).toBe(1);
      expect(detail.workspace.activeSessions).toBe(1);

      const handoffRes = await rawHttpRequest(baseUrl, `/api/workspaces/${slug}/handoff`);
      expect(handoffRes.status, `handoff status for ${slug}`).toBe(200);
      const dossier = JSON.parse(handoffRes.body) as WorkspaceHandoffDossier;
      expect(dossier.repo).toBe("MyApp");
      expect(dossier.verifiedInvariants).toHaveLength(1);
    }

    // Unanchored secret prefixes on multi-segment 404 routes also have zero reflection
    for (const secret of [
      SYNTH_PREFIX_AIZA,
      SYNTH_PREFIX_HRGW,
      SYNTH_PREFIX_GLPAT,
      SYNTH_PREFIX_HEX32,
      SYNTH_SUB_ID,
    ]) {
      const res404 = await rawHttpRequest(baseUrl, `/api/workspaces/${secret}/extra/path`);
      expect(res404.status).toBe(404);
      expect(res404.body).not.toContain(secret);
    }
  });

  it("degrades gracefully when getLocalTelemetry, loadCustomModels, or loadObservations throw", async () => {
    const store = new HeadraceStore(makeTempHome());
    const hiveStore = new HiveMemoryStore(store);
    const coordStore = new HiveCoordinationStore(store);

    await hiveStore.post(
      {
        workspaceId: "headrace-a1b2c3d4",
        kind: "decision",
        title: "Fallback still serves Hive context",
        summary: "Telemetry or corrupt store file failures never break workspaces endpoints.",
        trustTier: "private",
        verificationStatus: "verified",
        provenance: { origin: "human" },
      },
      BASE_NOW - 10 * 60_000,
    );

    // Write corrupt JSON into observations file + simulate throwing loadCustomModels & getLocalTelemetry
    fs.writeFileSync(store.observationsPath, "{corrupt-json", "utf8");
    const throwingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      loadCustomModels: () => {
        throw new Error("corrupt models.json");
      },
    }) as HeadraceStore;

    const service = createWorkspacesService({
      store: throwingStore,
      hiveStore,
      coordStore,
      getAccounts: () => makePool(),
      getLocalTelemetry: async () => {
        throw new Error("telemetry unavailable");
      },
      homeDir: TEST_HOME,
      radarScanRoots: [],
      antigravityBrainRoots: [],
      nowMs: () => BASE_NOW,
    });
    const { baseUrl } = await startTestServer(service);

    const listRes = await rawHttpRequest(baseUrl, "/api/workspaces");
    expect(listRes.status).toBe(200);
    const listJson = JSON.parse(listRes.body) as WorkspacesReport;
    expect(listJson.workspaces).toHaveLength(1);
    expect(listJson.workspaces[0]?.repo).toBe("headrace");
    expect(listJson.workspaces[0]?.hive.blackboardCount).toBe(1);

    const detailRes = await rawHttpRequest(baseUrl, "/api/workspaces/headrace");
    expect(detailRes.status).toBe(200);

    const handoffRes = await rawHttpRequest(baseUrl, "/api/workspaces/headrace/handoff");
    expect(handoffRes.status).toBe(200);
  });
});
