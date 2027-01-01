import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  HeadraceStore,
  type ModelCatalogMatrix,
  type RoutingProfile,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { httpError } from "../src/httpError.js";
import {
  type ProfilesHttpHelpers,
  type ProfilesService,
  createProfilesService,
} from "../src/profilesService.js";

const HOUR_MS = 3_600_000;
const BASE_NOW = Date.parse("2026-12-29T21:30:00.000Z");

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v18-profiles-gw-"));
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
  const capturedAt = new Date(nowMs).toISOString();
  return [
    {
      id: "claude-max",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: new Date(nowMs + 48 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "codex-pro",
      label: "Codex Pro",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.72,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(nowMs + 3 * HOUR_MS).toISOString(),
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

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const ct = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "";
  if (ct && ct.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw httpError(415, "Content-Type must be application/json.");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw httpError(400, "Invalid JSON body.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw httpError(400, "Expected JSON object payload.");
  }
  return parsed as Record<string, unknown>;
}

async function startProfilesTestServer(opts: {
  homeDir: string;
  osHomeDir?: string;
  accounts: AccountRecord[];
  adminToken?: string;
}): Promise<{
  url: string;
  service: ProfilesService;
  getReadBodyCalls: () => number;
}> {
  const store = new HeadraceStore(opts.homeDir);
  store.initDirs();
  const service = createProfilesService({
    store,
    getAccounts: () => opts.accounts,
    homeDir: opts.osHomeDir ?? opts.homeDir,
    nowMs: () => BASE_NOW,
  });

  let readBodyCalls = 0;

  const helpers: ProfilesHttpHelpers = {
    sendJson,
    readJsonBody: async (req) => {
      readBodyCalls += 1;
      return readJsonBody(req);
    },
    assertAdminAuthorized: (req) => {
      const supplied =
        typeof req.headers["x-headrace-admin-token"] === "string"
          ? req.headers["x-headrace-admin-token"].trim()
          : "";
      if (!opts.adminToken || supplied !== opts.adminToken) {
        throw httpError(403, "Admin authorization required.");
      }
    },
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await service.handleHttpRequest(req, res, url, helpers);
    if (!handled) {
      sendJson(res, 404, { error: "Unhandled route" });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    service,
    getReadBodyCalls: () => readBodyCalls,
  };
}

function expectSafeHeaders(res: Response): void {
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
}

describe("v1.8.0 Pillar 1 Gateway — /api/models/catalog & /api/profiles*", () => {
  it("serves GET /api/models/catalog with strict query allowlist, 400 on bare ?/hostile queries, and 405+Allow", async () => {
    const homeDir = makeTempHome();
    const { url } = await startProfilesTestServer({
      homeDir,
      accounts: makePool(),
    });

    // 200 default
    const resAll = await fetch(`${url}/api/models/catalog`);
    expect(resAll.status).toBe(200);
    expectSafeHeaders(resAll);
    const catalog = (await resAll.json()) as ModelCatalogMatrix;
    expect(catalog.schemaVersion).toBe(1);
    expect(catalog.summary.availableModels).toBe(3);

    // 200 filtered
    const resFiltered = await fetch(
      `${url}/api/models/catalog?taskClass=backend_implementation&provider=openai&availableOnly=true`,
    );
    expect(resFiltered.status).toBe(200);
    expectSafeHeaders(resFiltered);
    const filtered = (await resFiltered.json()) as ModelCatalogMatrix;
    expect(filtered.filter).toEqual({
      taskClass: "backend_implementation",
      provider: "openai",
      availableOnly: true,
    });
    expect(filtered.entries.map((e) => e.modelId)).toEqual(["gpt-5.3-codex"]);

    // 200 availableOnly=false
    const resAvailFalse = await fetch(
      `${url}/api/models/catalog?provider=openai&availableOnly=false`,
    );
    expect(resAvailFalse.status).toBe(200);
    expectSafeHeaders(resAvailFalse);

    // 405 + Allow: GET
    for (const method of ["POST", "PUT", "DELETE", "PATCH"] as const) {
      const mRes = await fetch(`${url}/api/models/catalog`, { method });
      expect(mRes.status).toBe(405);
      expect(mRes.headers.get("allow")).toBe("GET");
      expectSafeHeaders(mRes);
    }

    // 400 on bare ?, empty segments, malformed %, duplicate/case-variant keys, proto/host-path/unknown keys, invalid enum values
    const badQueries = [
      "?",
      "?&provider=openai",
      "?provider=openai&",
      "?provider=openai&&availableOnly=true",
      "?provider=%ZZ",
      "?%ZZ=1",
      "?provider=openai&provider=anthropic",
      "?provider=openai&PROVIDER=anthropic",
      "?%70rovider=openai&provider=anthropic",
      "?__proto__=1",
      "?constructor=1",
      "?prototype=1",
      "?cwd=/tmp",
      "?home=/Users/alice",
      "?path=/etc/passwd",
      "?unknown=1",
      "?taskClass=not_a_real_class",
      "?provider=invalid_provider",
      "?availableOnly=1",
      "?availableOnly=yes",
      "?availableOnly=TRUE",
      "?availableOnly=",
    ];
    for (const q of badQueries) {
      const badRes = await fetch(`${url}/api/models/catalog${q}`);
      expect(badRes.status, `expected 400 for ${q}`).toBe(400);
      expectSafeHeaders(badRes);
    }
  });

  it("enforces fail-closed 403 admin gating BEFORE body/query/ID parsing, 409 built-in protection, 404/405+Allow, and full CRUD lifecycle on /api/profiles*", async () => {
    const adminToken = ["hr", "v18", "profiles", "admin", "99999"].join("_");
    const homeDir = makeTempHome();
    const { url, getReadBodyCalls } = await startProfilesTestServer({
      homeDir,
      accounts: makePool(),
      adminToken,
    });

    const adminHeaders = {
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    // GET /api/profiles -> 200 with 4 built-ins
    const listRes = await fetch(`${url}/api/profiles`);
    expect(listRes.status).toBe(200);
    expectSafeHeaders(listRes);
    const listBody = (await listRes.json()) as {
      profiles: RoutingProfile[];
      builtinCount: number;
      userCount: number;
    };
    expect(listBody.builtinCount).toBe(4);
    expect(listBody.userCount).toBe(0);
    expect(listBody.profiles.map((p) => p.id)).toContain("regulated-zdr");

    // GET /api/profiles with bare ? or any query -> 400
    for (const q of ["?", "?foo=1", "?__proto__=1", "?cwd=/tmp", "?%ZZ=1"]) {
      const badList = await fetch(`${url}/api/profiles${q}`);
      expect(badList.status, `GET /api/profiles${q}`).toBe(400);
      expectSafeHeaders(badList);
    }

    // 405 on POST /api/profiles
    const postColl = await fetch(`${url}/api/profiles`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ id: "x", preset: "balanced" }),
    });
    expect(postColl.status).toBe(405);
    expect(postColl.headers.get("allow")).toBe("GET");
    expectSafeHeaders(postColl);

    // GET /api/profiles/:id -> 200, 404, 400
    const getBuiltin = await fetch(`${url}/api/profiles/regulated-zdr`);
    expect(getBuiltin.status).toBe(200);
    expectSafeHeaders(getBuiltin);
    const builtinJson = (await getBuiltin.json()) as { profile: RoutingProfile };
    expect(builtinJson.profile.id).toBe("regulated-zdr");
    expect(builtinJson.profile.requireZeroDataRetention).toBe(true);

    const getMissing = await fetch(`${url}/api/profiles/does-not-exist`);
    expect(getMissing.status).toBe(404);
    expectSafeHeaders(getMissing);

    const getBadId = await fetch(`${url}/api/profiles/Invalid_UPPER`);
    expect(getBadId.status).toBe(400);
    expectSafeHeaders(getBadId);

    const getBareQ = await fetch(`${url}/api/profiles/regulated-zdr?`);
    expect(getBareQ.status).toBe(400);
    expectSafeHeaders(getBareQ);

    // Fail-closed 403 on PUT & DELETE BEFORE reading body or validating query/ID!
    const beforeCalls = getReadBodyCalls();
    const unauthPut = await fetch(`${url}/api/profiles/BAD_ID?hostile=1`, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: "NOT_EVEN_JSON",
    });
    expect(unauthPut.status).toBe(403);
    expectSafeHeaders(unauthPut);
    expect(getReadBodyCalls()).toBe(beforeCalls);

    const wrongAdminDel = await fetch(`${url}/api/profiles/BAD_ID?`, {
      method: "DELETE",
      headers: { "x-headrace-admin-token": "wrong-token" },
    });
    expect(wrongAdminDel.status).toBe(403);
    expectSafeHeaders(wrongAdminDel);

    // 405 + Allow: GET, PUT, DELETE on /api/profiles/:id
    const postItem = await fetch(`${url}/api/profiles/custom-one`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ preset: "balanced" }),
    });
    expect(postItem.status).toBe(405);
    expect(postItem.headers.get("allow")).toBe("GET, PUT, DELETE");
    expectSafeHeaders(postItem);

    // 409 on built-in mutation & deletion
    const putBuiltin = await fetch(`${url}/api/profiles/default-balanced`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ preset: "drain_first" }),
    });
    expect(putBuiltin.status).toBe(409);
    expectSafeHeaders(putBuiltin);

    const delBuiltin = await fetch(`${url}/api/profiles/regulated-zdr`, {
      method: "DELETE",
      headers: { "x-headrace-admin-token": adminToken },
    });
    expect(delBuiltin.status).toBe(409);
    expectSafeHeaders(delBuiltin);

    // 400 on body ID mismatch, bare ?, prototype/host-path/exec/unknown keys
    const mismatchRes = await fetch(`${url}/api/profiles/custom-one`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ id: "other-id", preset: "balanced" }),
    });
    expect(mismatchRes.status).toBe(400);
    expectSafeHeaders(mismatchRes);

    const putBareQ = await fetch(`${url}/api/profiles/custom-one?`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ preset: "balanced" }),
    });
    expect(putBareQ.status).toBe(400);
    expectSafeHeaders(putBareQ);

    for (const rawBadBody of [
      '{"__proto__":{"a":1},"preset":"balanced"}',
      '{"cwd":"/tmp","preset":"balanced"}',
      '{"command":"sh","preset":"balanced"}',
      '{"unknownKey":true,"preset":"balanced"}',
      '{"preset":"bogus"}',
    ]) {
      const badPut = await fetch(`${url}/api/profiles/custom-one`, {
        method: "PUT",
        headers: adminHeaders,
        body: rawBadBody,
      });
      expect(badPut.status, `PUT body ${rawBadBody}`).toBe(400);
      expectSafeHeaders(badPut);
    }

    // Valid PUT creates user profile (and scrubs secrets/ANSI in description)
    const glpatSynthetic = ["glpat", "SyntheticGatewayTest1234"].join("-");
    const putOk = await fetch(`${url}/api/profiles/team-drain`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        preset: "drain_first",
        taskClass: "backend_implementation",
        trustTier: "private",
        preferredProviders: ["anthropic", "openai"],
        excludedProviders: ["custom"],
        excludedFamilies: ["open_weights"],
        description: `Drain team quota \u001b[31m${glpatSynthetic}\u001b[0m /Users/secretuser/cfg`,
      }),
    });
    expect(putOk.status).toBe(200);
    expectSafeHeaders(putOk);
    const putJson = (await putOk.json()) as { profile: RoutingProfile };
    expect(putJson.profile.id).toBe("team-drain");
    expect(putJson.profile.source).toBe("user");
    expect(putJson.profile.preset).toBe("drain_first");
    expect(putJson.profile.description).not.toContain(glpatSynthetic);
    expect(putJson.profile.description).not.toContain("/Users/secretuser");
    expect(putJson.profile.description).not.toContain("\u001b");

    // GET /api/profiles reflects userCount=1
    const listAfter = await fetch(`${url}/api/profiles`);
    const listAfterJson = (await listAfter.json()) as { builtinCount: number; userCount: number };
    expect(listAfterJson.builtinCount).toBe(4);
    expect(listAfterJson.userCount).toBe(1);

    // DELETE /api/profiles/team-drain -> 200, second DELETE -> 404
    const delOk = await fetch(`${url}/api/profiles/team-drain`, {
      method: "DELETE",
      headers: { "x-headrace-admin-token": adminToken },
    });
    expect(delOk.status).toBe(200);
    expectSafeHeaders(delOk);
    expect(await delOk.json()).toEqual({ deleted: true, id: "team-drain" });

    const delAgain = await fetch(`${url}/api/profiles/team-drain`, {
      method: "DELETE",
      headers: { "x-headrace-admin-token": adminToken },
    });
    expect(delAgain.status).toBe(404);
    expectSafeHeaders(delAgain);

    // Unrelated route falls through cleanly (returns false -> outer 404)
    const other = await fetch(`${url}/api/unrelated`);
    expect(other.status).toBe(404);
  });

  it("forwards homeDir into assertSafeProfileId to reject host OS usernames, embedded secrets, and embedded 32-hex IDs across GET/PUT/DELETE", async () => {
    const adminToken = ["hr", "v18", "profiles", "sec", "77777"].join("_");
    const storeDir = makeTempHome();
    const { url } = await startProfilesTestServer({
      homeDir: storeDir,
      osHomeDir: "/Users/alicedev",
      accounts: makePool(),
      adminToken,
    });

    const adminHeaders = {
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    const rejectedIds = [
      "alicedev",
      "team-alicedev",
      ["p-hr", "secret123456"].join("_"),
      ["p-glpat", "secret123456"].join("-"),
      ["p-acct", "12345"].join("_"),
      `p-${"0123456789abcdef".repeat(2)}`,
    ];

    for (const badId of rejectedIds) {
      const getRes = await fetch(`${url}/api/profiles/${encodeURIComponent(badId)}`);
      expect(getRes.status, `GET ${badId}`).toBe(400);
      expectSafeHeaders(getRes);

      const putRes = await fetch(`${url}/api/profiles/${encodeURIComponent(badId)}`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ preset: "balanced" }),
      });
      expect(putRes.status, `PUT ${badId}`).toBe(400);
      expectSafeHeaders(putRes);

      const delRes = await fetch(`${url}/api/profiles/${encodeURIComponent(badId)}`, {
        method: "DELETE",
        headers: { "x-headrace-admin-token": adminToken },
      });
      expect(delRes.status, `DELETE ${badId}`).toBe(400);
      expectSafeHeaders(delRes);
    }
  });

  it("masks and scrubs secret, PII, UUID, 32-hex, path, and OS-username reflections across HTTP 400/404 profile errors", async () => {
    const adminToken = ["hr", "v18", "profiles", "mask", "88888"].join("_");
    const storeDir = makeTempHome();
    const osUser = "alicedev";
    const { url } = await startProfilesTestServer({
      homeDir: storeDir,
      osHomeDir: `/Users/${osUser}`,
      accounts: makePool(),
      adminToken,
    });

    const adminHeaders = {
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    const synSkProj = ["sk", "proj", "secret123456"].join("-");
    const synHrgw = ["hrgw", "secret999999"].join("_");
    const synSkAnt = ["sk", "ant", "secret12345678"].join("-");
    const synShortSk = ["sk", "custom", "1234"].join("_");
    const synShortGh = ["ghp", "1234"].join("_");
    const synUuid = "550e8400-e29b-41d4-a716-446655440000";
    const synHex32 = "0123456789abcdef".repeat(2);

    // 1. Secret / OS-username / UUID / 32-hex query keys across all 5 endpoints
    const badQueryCases: Array<{
      method: string;
      path: string;
      secret: string;
      headers?: Record<string, string>;
      body?: string;
    }> = [
      { method: "GET", path: `/api/profiles?${synSkProj}=1`, secret: synSkProj },
      { method: "GET", path: `/api/models/catalog?${synHrgw}=1`, secret: synHrgw },
      { method: "GET", path: `/api/profiles?${osUser}=1`, secret: osUser },
      { method: "GET", path: `/api/profiles/default-balanced?${synUuid}=1`, secret: synUuid },
      { method: "GET", path: `/api/profiles/default-balanced?${synHex32}=1`, secret: synHex32 },
      {
        method: "PUT",
        path: `/api/profiles/custom-one?${synSkProj}=1`,
        secret: synSkProj,
        headers: adminHeaders,
        body: JSON.stringify({ preset: "balanced" }),
      },
      {
        method: "DELETE",
        path: `/api/profiles/custom-one?${osUser}=1`,
        secret: osUser,
        headers: { "x-headrace-admin-token": adminToken },
      },
    ];

    for (const tc of badQueryCases) {
      const res = await fetch(`${url}${tc.path}`, {
        method: tc.method,
        headers: tc.headers,
        body: tc.body,
      });
      expect(res.status, `${tc.method} ${tc.path}`).toBe(400);
      expectSafeHeaders(res);
      const text = await res.text();
      expect(text).not.toContain(tc.secret);
    }

    // 2. Multi-segment 404 pathnames scrub OS usernames, secrets, and emails
    const bad404Paths = [
      { path: `/api/profiles/Users/${osUser}/secrets.txt`, forbidden: osUser },
      { path: `/api/profiles/${synSkAnt}/extra`, forbidden: synSkAnt },
      { path: "/api/profiles/alice@example.com/extra", forbidden: "alice@example.com" },
    ];
    for (const tc of bad404Paths) {
      const res = await fetch(`${url}${tc.path}`);
      expect(res.status, `404 ${tc.path}`).toBe(404);
      expectSafeHeaders(res);
      const text = await res.text();
      expect(text).not.toContain(tc.forbidden);
    }

    // 3. Unknown body key & invalid enum values never reflect short secret prefixes, ANSI, or OS usernames
    const badBodyCases: Array<{ body: Record<string, unknown>; forbidden: string }> = [
      { body: { preset: "balanced", [synSkProj]: true }, forbidden: synSkProj },
      { body: { preset: "balanced", [osUser]: true }, forbidden: osUser },
      { body: { preset: "balanced", taskClass: synShortSk }, forbidden: synShortSk },
      { body: { preset: "balanced", weight: synShortGh }, forbidden: synShortGh },
      { body: { preset: "balanced", trustTier: `${osUser}-tier` }, forbidden: osUser },
      {
        body: { preset: "balanced", trafficClass: `\u001b[31m${synShortSk}\u001b[0m` },
        forbidden: synShortSk,
      },
      { body: { preset: "balanced", preferredProviders: [synShortSk] }, forbidden: synShortSk },
      { body: { preset: "balanced", excludedFamilies: [synShortGh] }, forbidden: synShortGh },
    ];
    for (const tc of badBodyCases) {
      const res = await fetch(`${url}/api/profiles/custom-mask-test`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify(tc.body),
      });
      expect(res.status).toBe(400);
      expectSafeHeaders(res);
      const text = await res.text();
      expect(text).not.toContain(tc.forbidden);
      expect(text).not.toContain("\u001b");
    }
  });
});
