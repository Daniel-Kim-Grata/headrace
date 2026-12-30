import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  HeadraceStore,
  type ModelCatalogEntry,
  type ModelCatalogMatrix,
  type PersistedAuthState,
  type RoutingProfile,
} from "@headrace/core";
import { type ProfilesHttpHelpers, createProfilesService } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { runModelsCommand, runProfilesCommand } from "../src/profilesCommand.js";

const HOUR_MS = 3_600_000;
const BASE_NOW = Date.parse("2026-12-29T22:00:00.000Z");

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempDir(prefix = "headrace-v18-profiles-cli-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function makePool(nowMs = BASE_NOW): AccountRecord[] {
  const capturedAt = new Date(nowMs).toISOString();
  return [
    {
      id: "claude-1",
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
            remainingFraction: 0.88,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: new Date(nowMs + 48 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "codex-1",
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
            remainingFraction: 0.75,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(nowMs + 4 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
  ];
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

async function startMockGatewayServer(opts: {
  store: HeadraceStore;
  accounts: AccountRecord[];
  authToken: string;
  adminToken: string;
}): Promise<{
  url: string;
  seenAuthHeaders: string[];
  seenAdminHeaders: string[];
}> {
  const service = createProfilesService({
    store: opts.store,
    getAccounts: () => opts.accounts,
    homeDir: opts.store.homeDir,
    nowMs: () => BASE_NOW,
  });
  const seenAuthHeaders: string[] = [];
  const seenAdminHeaders: string[] = [];

  const sendJson: ProfilesHttpHelpers["sendJson"] = (res, statusCode, body, extraHeaders) => {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload),
      ...extraHeaders,
    });
    res.end(payload);
  };

  const helpers: ProfilesHttpHelpers = {
    sendJson,
    readJsonBody: async (req) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    },
    assertAdminAuthorized: (req) => {
      const supplied =
        typeof req.headers["x-headrace-admin-token"] === "string"
          ? req.headers["x-headrace-admin-token"].trim()
          : "";
      if (supplied !== opts.adminToken) {
        throw Object.assign(new Error("Admin authorization required."), { statusCode: 403 });
      }
    },
  };

  const server = http.createServer(async (req, res) => {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    seenAuthHeaders.push(auth);
    const admin =
      typeof req.headers["x-headrace-admin-token"] === "string"
        ? req.headers["x-headrace-admin-token"]
        : "";
    if (admin) seenAdminHeaders.push(admin);
    if (auth !== `Bearer ${opts.authToken}`) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await service.handleHttpRequest(req, res, url, helpers);
    if (!handled) sendJson(res, 404, { error: "Not found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    seenAuthHeaders,
    seenAdminHeaders,
  };
}

describe("v1.8.0 Pillar 1 CLI — `headrace models` & `headrace profiles`", () => {
  it("runs `headrace models` offline without synthesizing demo pool, hydrates auth-state.json, and supports list/show/--available/--json/--help", async () => {
    // 1. Empty store -> NEVER synthesizes demo pool!
    const emptyHome = makeTempDir("headrace-v18-empty-");
    const emptyStore = new HeadraceStore(emptyHome);
    const emptyIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: ["list"],
        flags: { json: true },
        store: emptyStore,
        nowMs: BASE_NOW,
        io: emptyIo.io,
      }),
    ).toBe(0);
    const emptyMatrix = JSON.parse(emptyIo.out.join("\n")) as ModelCatalogMatrix;
    expect(emptyMatrix.summary.availableModels).toBe(0);
    expect(fs.existsSync(emptyStore.poolPath)).toBe(false);

    // 2. Populated store + auth-state.json hydration marking codex-1 throttled
    const home = makeTempDir("headrace-v18-models-offline-");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makePool());
    const authState: PersistedAuthState = {
      schemaVersion: 1,
      updatedAt: new Date(BASE_NOW).toISOString(),
      accounts: {
        "codex-1": {
          health: "throttled_burst",
          cooldownUntil: new Date(BASE_NOW + HOUR_MS).toISOString(),
          consecutiveFailures: 2,
          consecutiveSuccesses: 0,
          circuitHalfOpen: false,
        },
      },
      providerOutages: {},
    };
    store.saveAuthState(authState);

    const listIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: [],
        flags: { available: true, class: "backend_implementation", json: true },
        store,
        nowMs: BASE_NOW,
        io: listIo.io,
      }),
    ).toBe(0);
    const availMatrix = JSON.parse(listIo.out.join("\n")) as ModelCatalogMatrix;
    expect(availMatrix.entries.map((e) => e.modelId)).toEqual([
      "claude-opus-4-6",
      "claude-sonnet-4-6",
    ]);

    // Human table output
    const tableIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: ["list"],
        flags: { provider: "anthropic" },
        store,
        nowMs: BASE_NOW,
        io: tableIo.io,
      }),
    ).toBe(0);
    expect(tableIo.out.join("\n")).toContain("HEADRACE MODEL CATALOG");
    expect(tableIo.out.join("\n")).toContain("claude-opus-4-6");

    // Show detail (text & json) + missing model exit 1
    const showIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: ["show", "gpt-5.3-codex"],
        flags: { json: true },
        store,
        nowMs: BASE_NOW,
        io: showIo.io,
      }),
    ).toBe(0);
    const detail = JSON.parse(showIo.out.join("\n")) as ModelCatalogEntry;
    expect(detail.modelId).toBe("gpt-5.3-codex");
    expect(detail.available).toBe(false);
    expect(detail.accounts[0]?.reason).toBe("health_throttled_burst");

    const showTextIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: ["show", "claude-opus-4-6"],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: showTextIo.io,
      }),
    ).toBe(0);
    expect(showTextIo.out.join("\n")).toContain("MODEL CATALOG ENTRY: claude-opus-4-6");

    const missIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: ["show", "nonexistent-model-xyz"],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: missIo.io,
      }),
    ).toBe(1);

    // Help & bad flags
    const helpIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: [],
        flags: { help: true },
        store,
        io: helpIo.io,
      }),
    ).toBe(0);
    expect(helpIo.out.join("\n")).toContain("headrace models");

    const badFlagIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: [],
        flags: { bogus: true },
        store,
        io: badFlagIo.io,
      }),
    ).toBe(1);
  });

  it("runs `headrace profiles` offline across list, show, save, delete, built-in conflict rejection, and validation errors", async () => {
    const home = makeTempDir("headrace-v18-profiles-offline-");
    const store = new HeadraceStore(home);
    store.initDirs();

    // List default 4 built-ins
    const listIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: [],
        flags: { json: true },
        store,
        nowMs: BASE_NOW,
        io: listIo.io,
      }),
    ).toBe(0);
    const listJson = JSON.parse(listIo.out.join("\n")) as {
      profiles: RoutingProfile[];
      builtinCount: number;
      userCount: number;
    };
    expect(listJson.builtinCount).toBe(4);
    expect(listJson.userCount).toBe(0);

    // Show built-in text
    const showIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["show", "regulated-zdr"],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: showIo.io,
      }),
    ).toBe(0);
    expect(showIo.out.join("\n")).toContain("ROUTING PROFILE: regulated-zdr");
    expect(showIo.out.join("\n")).toContain("Zero Data Retention:  required");

    // Save custom profile
    const saveIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["save", "review-strict"],
        flags: {
          preset: "quality_first",
          class: "adversarial_code_review",
          weight: "heavy",
          trust: "regulated",
          "zero-retention": true,
          providers: "anthropic,openai",
          "exclude-providers": "custom",
          "exclude-families": "open_weights",
          "traffic-class": "interactive",
          description: "Strict cross-family code review",
          json: true,
        },
        store,
        nowMs: BASE_NOW,
        io: saveIo.io,
      }),
    ).toBe(0);
    const saved = (JSON.parse(saveIo.out.join("\n")) as { profile: RoutingProfile }).profile;
    expect(saved.id).toBe("review-strict");
    expect(saved.preset).toBe("quality_first");
    expect(saved.requireZeroDataRetention).toBe(true);
    expect(saved.preferredProviders).toEqual(["anthropic", "openai"]);
    expect(saved.excludedProviders).toEqual(["custom"]);
    expect(saved.excludedFamilies).toEqual(["open_weights"]);

    // Built-in overwrite & delete fail cleanly with exit 1
    const conflictSaveIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["save", "default-balanced"],
        flags: { preset: "drain_first" },
        store,
        nowMs: BASE_NOW,
        io: conflictSaveIo.io,
      }),
    ).toBe(1);

    const conflictDelIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["delete", "surplus-drain"],
        flags: {},
        store,
        nowMs: BASE_NOW,
        io: conflictDelIo.io,
      }),
    ).toBe(1);

    // Delete custom profile
    const delIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["delete", "review-strict"],
        flags: { json: true },
        store,
        nowMs: BASE_NOW,
        io: delIo.io,
      }),
    ).toBe(0);
    expect(JSON.parse(delIo.out.join("\n"))).toEqual({ deleted: true, id: "review-strict" });

    // Invalid flags & help
    const helpIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: [],
        flags: { help: true },
        store,
        io: helpIo.io,
      }),
    ).toBe(0);
    expect(helpIo.out.join("\n")).toContain("headrace profiles");

    const saveFlagOnListIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["list"],
        flags: { preset: "balanced" },
        store,
        io: saveFlagOnListIo.io,
      }),
    ).toBe(1);
  });

  it("supports live --gateway mode with loopback tokens, redirect:error, fail-closed non-loopback token refusal, plain-object JSON check, and output/error scrubbing", async () => {
    const home = makeTempDir("headrace-v18-cli-gw-");
    const store = new HeadraceStore(home);
    store.initDirs();
    const authToken = ["hr", "v18", "cli", "auth", "111111"].join("_");
    const adminToken = ["hr", "v18", "cli", "admin", "222222"].join("_");

    const authFile = path.join(store.homeDir, "vault", "gateway-auth.token");
    const adminFile = path.join(store.homeDir, "vault", "gateway-admin.token");
    fs.writeFileSync(authFile, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(adminFile, `${adminToken}\n`, { mode: 0o600 });

    const gw = await startMockGatewayServer({
      store,
      accounts: makePool(),
      authToken,
      adminToken,
    });

    // 1. Live models list & show via --gateway
    const modelsIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: ["list"],
        flags: {
          gateway: gw.url,
          "auth-token-file": authFile,
          provider: "anthropic",
          available: true,
          json: true,
        },
        store,
        io: modelsIo.io,
      }),
    ).toBe(0);
    const gwCatalog = JSON.parse(modelsIo.out.join("\n")) as ModelCatalogMatrix;
    expect(gwCatalog.entries.map((e) => e.modelId)).toEqual([
      "claude-opus-4-6",
      "claude-sonnet-4-6",
    ]);

    const showModelIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: ["show", "gpt-5.3-codex"],
        flags: { gateway: gw.url, "auth-token-file": authFile, json: true },
        store,
        io: showModelIo.io,
      }),
    ).toBe(0);
    expect((JSON.parse(showModelIo.out.join("\n")) as ModelCatalogEntry).modelId).toBe(
      "gpt-5.3-codex",
    );

    // 2. Live profiles save, show, list, delete via --gateway
    const gwSaveIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["save", "gw-drain"],
        flags: {
          gateway: gw.url,
          "auth-token-file": authFile,
          "admin-token-file": adminFile,
          preset: "drain_first",
          providers: "openai",
          json: true,
        },
        store,
        io: gwSaveIo.io,
      }),
    ).toBe(0);
    expect((JSON.parse(gwSaveIo.out.join("\n")) as { profile: RoutingProfile }).profile.id).toBe(
      "gw-drain",
    );

    const gwShowIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["show", "gw-drain"],
        flags: { gateway: gw.url, "auth-token-file": authFile, json: true },
        store,
        io: gwShowIo.io,
      }),
    ).toBe(0);
    expect(
      (JSON.parse(gwShowIo.out.join("\n")) as { profile: RoutingProfile }).profile.preset,
    ).toBe("drain_first");

    const gwDelIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["delete", "gw-drain"],
        flags: {
          gateway: gw.url,
          "auth-token-file": authFile,
          "admin-token-file": adminFile,
          json: true,
        },
        store,
        io: gwDelIo.io,
      }),
    ).toBe(0);
    expect(JSON.parse(gwDelIo.out.join("\n"))).toEqual({ deleted: true, id: "gw-drain" });

    // 3. Non-loopback gateway with --auth-token-file or --admin-token-file fails closed WITHOUT calling fetch
    let fetchCalled = false;
    const neverFetch: typeof fetch = async () => {
      fetchCalled = true;
      throw new Error("Should not be called");
    };

    const nonLoopModelsIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: ["list"],
        flags: { gateway: "https://remote.example.com", "auth-token-file": authFile },
        store,
        io: nonLoopModelsIo.io,
        deps: { fetch: neverFetch },
      }),
    ).toBe(1);
    expect(fetchCalled).toBe(false);

    const nonLoopProfilesIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["save", "blocked-prof"],
        flags: {
          gateway: "https://remote.example.com",
          "auth-token-file": authFile,
          "admin-token-file": adminFile,
          preset: "balanced",
        },
        store,
        io: nonLoopProfilesIo.io,
        deps: { fetch: neverFetch },
      }),
    ).toBe(1);
    expect(fetchCalled).toBe(false);

    // 4. Null JSON payload & redirect:"error" check + secret/path error scrubbing
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const nullJsonFetch: typeof fetch = async (_input, init) => {
      seenRedirects.push(init?.redirect);
      return new Response("null", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const nullResIo = makeIo();
    expect(
      await runProfilesCommand({
        positionals: ["list"],
        flags: { gateway: "http://127.0.0.1:9999" },
        store,
        io: nullResIo.io,
        deps: { fetch: nullJsonFetch },
      }),
    ).toBe(1);
    expect(seenRedirects).toEqual(["error"]);
    expect(nullResIo.err.join("\n")).toContain("invalid");

    // 5. Gateway error containing auth token + synthetic secret + host path is scrubbed
    const syntheticSk = ["sk", "ant", "SyntheticErrorLeak123456"].join("-");
    const leakyErrFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: `Denied ${authToken} ${syntheticSk} at /Users/bobsmith/secret \u001b[31mboom\u001b[0m`,
        }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    const leakyIo = makeIo();
    expect(
      await runModelsCommand({
        positionals: ["list"],
        flags: { gateway: "http://127.0.0.1:9999", "auth-token-file": authFile },
        store,
        io: leakyIo.io,
        deps: { fetch: leakyErrFetch },
      }),
    ).toBe(1);
    const errOut = leakyIo.err.join("\n");
    expect(errOut).not.toContain(authToken);
    expect(errOut).not.toContain(syntheticSk);
    expect(errOut).not.toContain("/Users/bobsmith");
    expect(errOut).not.toContain("\u001b");
  });
});
